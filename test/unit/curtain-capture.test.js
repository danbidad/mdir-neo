import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { WIN_COLORS, captureShellScreen, parseCapturedConsole, winAttrToStyle } from '../../src/renderer/console-capture.js';
import { buildCurtainFrame, easeInOpen, playCloseCurtain, playOpenCurtain, playOpenCurtainOverlay } from '../../src/renderer/curtain-animation.js';
import { ScreenBuffer, charCellWidth } from '../../src/renderer/screen-buffer.js';

// 계약: C안 하이브리드 시작 애니메이션.
// 근거: captureShellScreen 성공 시 대체 스크린 분할(B안), 실패 시 메인 스크린
// 오버레이(A안)라는 두 갈래 모두 "원래 쉘 화면 그대로 쪼개진다"는 사용자 요구를
// 만족해야 하며, 캐처·차단·훼손은 전각 2셀 경계와 경로 게이트에서만 발생하면 안 된다.
// 이 파일은 제품 소스를 만지지 않고 순수 함수/프레임 생성/가짜 renderer·stdin·stdout
// 경계만 검증한다. 표준 ANSI moveTo는 1-based ESC[{row};{col}H 형식을 쓰므로,
// 오버레이 열 검증은 그 형식으로 파싱해 기대 구간 안에만 커서가 닿았는지 본다.

const WHITE_ON_BLACK = { fg: 'white', bg: 'black' };

function rowBuffer(width, line, style = WHITE_ON_BLACK) {
  const buffer = new ScreenBuffer(width, 1);
  [...line].forEach((char, x) => buffer.setCell(x, 0, char, 1, style));
  return buffer;
}

function fakeRenderer({ noColor = false } = {}) {
  return {
    noColor,
    loaded: [],
    flushes: 0,
    loadBuffer(buffer) { this.loaded.push(buffer); },
    // 계약: curtain-animation.js는 loadBuffer 뒤 flush() 반환값을 쓰지 않는다.
    // 근거: playOpen/playCloseCurtain은 flush() 호출 횟수와 마지막 loadBuffer만
    // 만든다. 여기서 0을 고정하면 실제 stdout 바이트와 무관하게 스킵·복원
    // 순서만 검증할 수 있다.
    flush() { this.flushes += 1; return 0; },
  };
}

class FakeStdin extends EventEmitter {
  constructor() {
    super();
    this.isTTY = true;
    this.isRaw = false;
    this.readableFlowing = false;
    this.rawCalls = [];
  }

  setRawMode(value) {
    this.rawCalls.push(value);
    this.isRaw = value;
  }

  resume() { this.readableFlowing = true; }
  pause() { this.readableFlowing = false; }
}

function parseMoveTo(chunk) {
  return [...chunk.matchAll(/\x1b\[(\d+);(\d+)H/g)].map(match => ({
    row: Number(match[1]),
    column: Number(match[2]),
  }));
}

function stripAnsi(chunk) {
  return chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

test('WIN_COLORS와 winAttrToStyle은 Windows 속성 BGR 순서를 그대로 ANSI 색 이름으로 바꾼다', () => {
  // 계약: 4비트 fg/bg 닙블이 WIN_COLORS 순서(검정·파랑·초록·시안·빨강·마젠타·노랑·흰색,
  // 이어서 밝은 8색)로 매핑되고 bold는 항상 false다.
  // 근거: ReadConsoleOutputW 속성은 Windows 콘솔의 BGR 비트 순서이며, bright 비트
  // (0x08)는 4비트 nibble 안에 포함된다. bold를 켜면 캡처한 셀이 원본과 달라진다.
  assert.deepEqual(WIN_COLORS, [
    'black', 'blue', 'green', 'cyan', 'red', 'magenta', 'yellow', 'white',
    'blackBright', 'blueBright', 'greenBright', 'cyanBright',
    'redBright', 'magentaBright', 'yellowBright', 'whiteBright',
  ]);
  assert.deepEqual(winAttrToStyle(0x07), {
    fg: 'white', bg: 'black', bold: false, inverse: false, underline: false,
  });
  assert.deepEqual(winAttrToStyle(0x1f), {
    fg: 'whiteBright', bg: 'blue', bold: false, inverse: false, underline: false,
  });
  assert.deepEqual(winAttrToStyle(0x72), {
    fg: 'green', bg: 'white', bold: false, inverse: false, underline: false,
  });
});

test('winAttrToStyle은 reverse 0x4000과 underline 0x8000만 변수 속성에 반영한다', () => {
  // 계약: 비표준 속성 비트(common attributes 0x00ff 마스크 이후)는 무시되고,
  // COMMON attributes의 reverse/underline만 inverse/underline으로 승격된다.
  // 근거: Windows 속성의 상위 비트에는 리드/트레일링 바이트 표시자가 섞여 있어,
  // 이를 색 결정을 오염시키면 안 된다.
  assert.deepEqual(winAttrToStyle(0x4007), {
    fg: 'white', bg: 'black', bold: false, inverse: true, underline: false,
  });
  assert.deepEqual(winAttrToStyle(0x8007), {
    fg: 'white', bg: 'black', bold: false, inverse: false, underline: true,
  });
  assert.deepEqual(winAttrToStyle(0xc007), {
    fg: 'white', bg: 'black', bold: false, inverse: true, underline: true,
  });
  assert.deepEqual(winAttrToStyle(0x0307), {
    fg: 'white', bg: 'black', bold: false, inverse: false, underline: false,
  });
});

function capturedJson(width, height, cells) {
  return JSON.stringify({ width, height, cells });
}

test('parseCapturedConsole은 일반 문자와 제어문자를 공백으로 정규화한다', () => {
  // 계약: '\0'과 C0/C1·DEL 제어문자는 1셀 공백이 되고, 일반 문자는 그대로 보존된다.
  // 근거: 헬퍼는 널 문자를 이미 공백으로 송출하지만, 파서도 방어적으로 같은
  // 규약을 지켜 rawCharInfo가 무엇을 돌려주든 ScreenBuffer가 1셀과 맞지 않는
  // 글리프로 오염되지 않는다.
  const parsed = parseCapturedConsole(capturedJson(5, 1, [
    { c: 'A', a: 0x07 },
    { c: '\0', a: 0x07 },
    { c: '\x1b', a: 0x07 },
    { c: '\x7f', a: 0x07 },
    { c: 'B', a: 0x07 },
  ]), { targetWidth: 5, targetHeight: 1 });
  assert.deepEqual(parsed.toPlainLines(), ['A   B']);
  assert.deepEqual(parsed.getCell(1, 0), { char: ' ', width: 1, ...WHITE_ON_BLACK, bold: false, inverse: false, underline: false, strikethrough: false });
  assert.deepEqual(parsed.getCell(2, 0), { char: ' ', width: 1, ...WHITE_ON_BLACK, bold: false, inverse: false, underline: false, strikethrough: false });
});

test('parseCapturedConsole은 전각 LEADING/TRAILING 표시와 고립 서러게이트 쌍을 안전하게 합친다', () => {
  // 계약: LEADING_BYTE 셀이 실제로 점유하는 2셀 너비가 그대로 복원되고,
  // TRAILING_BYTE 셀은 독립 셀이 아니라 width 0으로 유지되며, 헬퍼가 \uXXXX로
  // 송출한 고립 서러게이트 쌍은 하나의 코드포인트 글리프로 재조립된다.
  // 근거: Windows 콘솔은 전각 문자를 리드 셀+트레일 셀의 쌍으로 보고한다. 쌍을
  // 풀면 한글·이모지가 깨지고, 서러게이트를 쪼개면 JSON 파싱 직후 lone surrogate
  // 셀(너비 0)이 화면에 남는다. C(리드)와 D(트레일)의 전체 0x0107/0x0207 쌍도
  // 같은 너비 2를 만든다.
  const parsed = parseCapturedConsole(capturedJson(8, 1, [
    { c: '한', a: 0x0107 },
    { c: 'X', a: 0x0207 },
    { c: 'A', a: 0x07 },
    { c: '\ud83d', a: 0x07 },
    { c: '\ude00', a: 0x07 },
    { c: 'B', a: 0x07 },
    { c: 'C', a: 0x0107 },
    { c: 'D', a: 0x0207 },
  ]), { targetWidth: 8, targetHeight: 1 });
  assert.deepEqual(parsed.toPlainLines(), ['한A😀BC']);
  assert.equal(parsed.getCell(0, 0).char, '한');
  assert.equal(parsed.getCell(0, 0).width, 2);
  assert.equal(parsed.getCell(1, 0).width, 0);
  assert.equal(parsed.getCell(3, 0).char, '😀');
  assert.equal(parsed.getCell(3, 0).width, 2);
  assert.equal(parsed.getCell(4, 0).width, 0);
  assert.equal(parsed.getCell(6, 0).char, 'C');
  assert.equal(parsed.getCell(6, 0).width, 2);
  assert.equal(parsed.getCell(7, 0).width, 0);
});

test('parseCapturedConsole은 길이가 어긋난 복원 결과를 null로 거부한다', () => {
  // 계약: targetWidth/targetHeight와 어긋나거나 width*height와 cells 길이가
  // 어긋난 경우 null을 돌려준다.
  // 근거: 캡처가 터미널 리사이즈 등으로 찢기면 어긋난 색·문자를 단색으로 폴백해
  // 화면이 반쯤 깨진 상태로 넘어가는 것보다, 차라리 A안(메인 스크린 오버레이)
  // 로 폴백하는 편이 안전하다. 파서는 절대 추측 채우기를 하지 않는다.
  const goodDims = [
    { c: 'A', a: 0x07 },
    { c: 'B', a: 0x07 },
    { c: 'C', a: 0x07 },
    { c: 'D', a: 0x07 },
  ];
  assert.equal(parseCapturedConsole(capturedJson(2, 2, goodDims), { targetWidth: 3, targetHeight: 2 }), null);
  assert.equal(parseCapturedConsole(capturedJson(2, 2, goodDims), { targetWidth: 2, targetHeight: 3 }), null);
  assert.equal(parseCapturedConsole(capturedJson(2, 2, goodDims.slice(0, 3)), { targetWidth: 2, targetHeight: 2 }), null);
  assert.equal(parseCapturedConsole(capturedJson(2, 2, [...goodDims, { c: 'E', a: 0x07 }]), { targetWidth: 2, targetHeight: 2 }), null);
});

test('parseCapturedConsole은 손상된 JSON과 잘못된 셀 모양을 null로 거부한다', () => {
  // 계약: JSON 파싱 실패, width/height < 1, cells 배열 아님, 셀의 c/a 타입
  // 불일치는 모두 null이다.
  // 근거: 헬퍼 출력이 잘리거나 콘솔 드라이버가 엉뚱한 값을 돌려줘도 빈 화면이나
  // 절반만 채운 ScreenBuffer를 만들면 안 된다. 호출자는 null을 보고 A안 경로를
  // 타야 하며, 예외를 던지면 시작 애니메이션 전체가 죽는다.
  assert.equal(parseCapturedConsole('{broken', { targetWidth: 2, targetHeight: 1 }), null);
  assert.equal(parseCapturedConsole(capturedJson(0, 1, []), { targetWidth: 0, targetHeight: 1 }), null);
  assert.equal(parseCapturedConsole(JSON.stringify({ width: 1, height: 1, cells: 'AB' }), { targetWidth: 1, targetHeight: 1 }), null);
  assert.equal(parseCapturedConsole(capturedJson(1, 1, [{ c: 65, a: 0x07 }]), { targetWidth: 1, targetHeight: 1 }), null);
  assert.equal(parseCapturedConsole(capturedJson(1, 1, [{ c: 'A', a: 7.5 }]), { targetWidth: 1, targetHeight: 1 }), null);
});

test('captureShellScreen은 플랫폼·TERM·TTY 게이트에서 헬퍼를 띄우지 않고 null을 돌려준다', async () => {
  // 계약: win32가 아니거나 TERM=dumb이거나 stdout이 TTY가 아니면 즉시 null.
  // 근거: 헬퍼는 CONOUT$/ReadConsoleOutputW 전담이라 다른 환경에서는 어차피
  // 읽을 수 없고, TERM=dumb/파이프 환경에서는 캡처 자체가 무의미하다. 게이트를
  // 통과하지 못한 채 csc 컴파일이나 자식 프로세스 실행으로 들어가면 시작 지연과
  // 콘솔 오염만 생긴다.
  assert.equal(await captureShellScreen({ platform: 'linux', env: {}, width: 4, height: 2 }), null);
  assert.equal(await captureShellScreen({ platform: 'win32', env: { TERM: 'dumb' }, width: 4, height: 2 }), null);

  const originalIsTTY = process.stdout.isTTY;
  process.stdout.isTTY = false;
  try {
    assert.equal(await captureShellScreen({ platform: 'win32', env: {}, width: 4, height: 2 }), null);
  } finally {
    if (originalIsTTY === undefined) delete process.stdout.isTTY;
    else process.stdout.isTTY = originalIsTTY;
  }
});

test('buildCurtainFrame은 splitBackdrop=true에서 좌우 절반을 바깥으로 밀어낸다', () => {
  // 계약: backdrop가 있으면 revealed 구간 밖 좌우가 중심(center) 기준으로
  // 바깥쪽으로 이동한다. 너비 10, 절반 열림(fraction 0.5)에서는 [2..7]이 열리고
  // 왼쪽은 backdrop[3..4]('34'), 오른쪽은 backdrop[5]('5')가 된다.
  // 근거: B안 대체 스크린 분할에서 "쉘 화면이 그대로 쪼개진다"는 요구의 핵심은
  // 바깥쪽 셀이 제자리에 머물지 않고 커튼과 함께 밀려야 한다는 점이며, 중심은
  // floor(width/2)로 정의된다(curtainBounds).
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  const backdrop = rowBuffer(10, '0123456789');
  const frame = buildCurtainFrame(target, 0.5, { ascii: true, backdrop });
  assert.deepEqual(frame.toPlainLines(), ['34CDEFGHI5']);
  assert.equal(frame.getCell(0, 0).char, '3');
  assert.equal(frame.getCell(1, 0).char, '4');
  assert.equal(frame.getCell(2, 0).char, 'C');
  assert.equal(frame.getCell(9, 0).char, '5');
});

test('buildCurtainFrame은 홀수 너비에서 center=floor(width/2) 기준으로 분할한다', () => {
  // 계약: 너비 9에서는 중심이 4이고, fraction 0.5에서 [2..6]이 열리며 왼쪽은
  // backdrop[3]('3'), 오른쪽은 backdrop[4]('4')가 된다.
  // 근거: 짝수 너비만 짚으면 정수 나눗셈의 버림이 자릿수 경계에서 어긋나
  // 오른쪽 절반이 한 칸 덜 밀리는 회귀를 놓친다.
  const target = rowBuffer(9, 'ABCDEFGHI');
  const backdrop = rowBuffer(9, '012345678');
  assert.deepEqual(
    buildCurtainFrame(target, 0.5, { ascii: true, backdrop }).toPlainLines(),
    ['3BCDEFGH4'],
  );
});

test('buildCurtainFrame은 splitBackdrop=false에서 backdrop를 제자리에 덮고 fraction 0에서는 전폭을 덮는다', () => {
  // 계약: splitBackdrop=false면 열린 구간 밖 backdrop 셀이 같은 열에 그대로
  // 남고(커튼이 덮기만 한다), fraction 0에서는 중심 열 하나만 열리며 나머지는
  // 분할 규칙대로 채워진다. fraction 1에서는 backdrop가 완전히 사라진다.
  // 근거: app.js의 두 경로(대체 스크린 분할 vs 단색 배경)는 이 플래그 하나로
  // 갈린다. fraction 0 경계는 커튼이 닫힌 상태에서도 backdrop가 한 줄로 온전히
  // 보이는지, fraction 1은 열린 직후 backdrop 잔상이 없는지 보장한다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  const backdrop = rowBuffer(10, '0123456789');
  assert.deepEqual(
    buildCurtainFrame(target, 0.5, { ascii: true, backdrop, splitBackdrop: false }).toPlainLines(),
    ['01CDEFGHI9'],
  );
  assert.deepEqual(
    buildCurtainFrame(target, 0, { ascii: true, backdrop }).toPlainLines(),
    ['0123456789'],
  );
  assert.deepEqual(
    buildCurtainFrame(target, 1, { ascii: true, backdrop }).toPlainLines(),
    ['ABCDEFGHIJ'],
  );
});

test('buildCurtainFrame은 backdrop가 없을 때 단색 bg로 폴백하고 splitBackdrop를 무시한다', () => {
  // 계약: backdrop=null이면 기존 단색 배경 동작이 그대로 유지되고,
  // splitBackdrop 값에 따라 결과가 달라지지 않는다.
  // 근거: 캡처 실패 시 A안 경로가 여전히 단색 커튼으로 동작해야 하며,
  // 하위 호환을 깨면 폴백 경로가 오히려 배경 없는 프레임으로 오염된다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  assert.deepEqual(
    buildCurtainFrame(target, 0.5, { ascii: true, backdrop: null, bg: 'blue' }).toPlainLines(),
    ['  CDEFGHI '],
  );
  assert.deepEqual(
    buildCurtainFrame(target, 0.5, { ascii: true, bg: 'blue' }).toPlainLines(),
    ['  CDEFGHI '],
  );
  assert.deepEqual(
    buildCurtainFrame(target, 0.5, { ascii: true, splitBackdrop: false, bg: 'blue' }).toPlainLines(),
    ['  CDEFGHI '],
  );
  assert.equal(buildCurtainFrame(target, 0.5, { ascii: true, bg: 'blue' }).getCell(0, 0).bg, 'blue');
});

test('buildCurtainFrame은 backdrop 복사 구간 경계에 걸치는 전각 글자를 공백으로 접는다', () => {
  // 계약: 복사 구간 끝에서 오른쪽 절반이 잘리는 전각 셀(leading만 들어오고
  // trailing이 구간 밖인 경우)은 스타일을 유지한 1셀 공백으로 접힌다. 왼쪽과
  // 오른쪽 복사 구간 모두 마찬가지다.
  // 근거: 전각 셀 하나를 반쪽만 찍으면 터미널이 뒤 셀을 밀어내거나 깨진 글리프를
  // 렌더링한다. copyBackdropRow는 "잘린 전각"을 공백으로 접어 경계 안전성을
  // 보장하는 계약을 갖고 있다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');

  const leftBackdrop = rowBuffer(10, '0123456789');
  leftBackdrop.setCell(4, 0, '한', 2, { fg: 'red', bg: 'blue' });
  const leftFrame = buildCurtainFrame(target, 0.5, { ascii: true, backdrop: leftBackdrop });
  assert.deepEqual(leftFrame.getCell(1, 0), {
    char: ' ', width: 1, fg: 'red', bg: 'blue', bold: false, inverse: false, underline: false, strikethrough: false,
  });
  assert.equal(leftFrame.getCell(0, 0).char, '3');

  const rightBackdrop = rowBuffer(10, '0123456789');
  rightBackdrop.setCell(5, 0, '한', 2, { fg: 'red', bg: 'blue' });
  const rightFrame = buildCurtainFrame(target, 0.5, { ascii: true, backdrop: rightBackdrop });
  assert.deepEqual(rightFrame.getCell(9, 0), {
    char: ' ', width: 1, fg: 'red', bg: 'blue', bold: false, inverse: false, underline: false, strikethrough: false,
  });
  assert.equal(rightFrame.getCell(8, 0).char, 'I');
});

test('buildCurtainFrame은 구간 안에 온전히 들어가는 전각 셀은 보존한다', () => {
  // 계약: source 구간 안에 완전히 들어가는 전각 셀과, backdrop 복사 구간 안에
  // 완전히 들어가는 전각 셀은 너비 2 그대로 유지된다. source 전각이 오른쪽
  // 경계에 절반만 걸치면 버려져 막대 뒤 공백 셀이 된다.
  // 근거: 경계 안전은 "전각을 모두 지운다"가 아니라 "잘리는 쌍만 접는다"는
  // 계약이다. 안쪽 전각까지 지우면 분할된 쉘 화면에서 한글이 사라진다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  const backdrop = rowBuffer(10, '0123456789');
  backdrop.setCell(3, 0, '한', 2, { fg: 'red', bg: 'blue' });
  const frame = buildCurtainFrame(target, 0.5, { ascii: true, backdrop });
  assert.equal(frame.getCell(0, 0).char, '한');
  assert.equal(frame.getCell(0, 0).width, 2);
  assert.equal(frame.getCell(1, 0).width, 0);
  assert.deepEqual(frame.toPlainLines(), ['한CDEFGHI5']);

  const wideSource = rowBuffer(10, 'ABCDEFGHIJ');
  wideSource.setCell(8, 0, '한', 2, WHITE_ON_BLACK);
  const wideFrame = buildCurtainFrame(wideSource, 0.5, { ascii: true, bg: 'blue' });
  assert.deepEqual(wideFrame.toPlainLines(), ['  CDEFGH  ']);
  assert.deepEqual(wideFrame.getCell(9, 0), {
    char: ' ', width: 1, fg: 'white', bg: 'blue', bold: false, inverse: false, underline: false, strikethrough: false,
  });
});

test('playOpenCurtain은 backdrop를 초기 프레임으로 먼저 출력해 무깜박임으로 열고 키 입력 시 즉시 스킵한다', async () => {
  // 계약: backdrop가 있으면 첫 번째 loadBuffer가 backdrop 자체이고, 그 직후
  // 첫 커튼 프레임이 이어지며, 키 입력이 들어오면 남은 프레임을 건너뛰고
  // 마지막에 targetBuffer를 그대로 로드한 뒤 입력 chunk를 반환한다.
  // 근거: 대체 스크린에 막 진입한 직후 빈 화면이 한 프레임이라도 보이면
  // "쪼개진 쉘 화면"이 아니라 검은 화면이 먼저 보이는 셈이다. runOpening은
  // drawInitial을 첫 프레임 전에 동기 호출하므로, 이 순서가 계약이다. 키
  // 스킵은 사용자가 애니메이션을 기다리지 않게 하며, 스킵된 chunk는 호출자가
  // 버리지 않고 다음 입력으로 처리해야 한다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  const backdrop = rowBuffer(10, '0123456789');
  const renderer = fakeRenderer();
  const stdin = new FakeStdin();

  const opening = playOpenCurtain(renderer, target, {
    stdin, durationMs: 150, frames: 7, backdrop, ascii: true,
  });

  // 동기 구간: playOpenCurtain 호출 직후 backdrop와 첫 공백 프레임이 이미 로드돼야 한다.
  // 근거: 열림 연출 중 가운데는 MDIR 내용 대신 공백으로 비워 두고(사용자 요청),
  // 다 열린 뒤에만 targetBuffer를 표시한다.
  assert.equal(renderer.loaded.length, 2);
  assert.equal(renderer.loaded[0], backdrop);
  assert.deepEqual(renderer.loaded[1].toPlainLines(), ['1234   567']);
  assert.equal(stdin.listenerCount('data'), 1);

  const key = Buffer.from('q');
  stdin.emit('data', key);
  const skipped = await opening;

  assert.equal(skipped, key);
  assert.equal(renderer.loaded.length, 3);
  assert.equal(renderer.loaded[2], target);
  assert.equal(renderer.flushes, 3);
  assert.deepEqual(stdin.rawCalls, [true, false]);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('playOpenCurtain은 flushFinal=false일 때 최종 targetBuffer를 출력하지 않는다', async () => {
  // 계약: 커튼이 열리는 동안 백그라운드에서 목록·드라이브를 병렬 준비한 뒤
  // 호출자가 단 한 번 최종 화면을 그리므로, flushFinal=false면 커튼 프레임만 출력한다.
  const renderer = fakeRenderer();
  const backdrop = rowBuffer(10, '0123456789');
  await playOpenCurtain(renderer, { width: 10, height: 1 }, {
    durationMs: 24, frames: 3, backdrop, ascii: true, flushFinal: false,
  });
  assert.equal(renderer.loaded.length, 4);
  assert.equal(renderer.loaded[0], backdrop);
  assert.deepEqual(renderer.loaded[3].toPlainLines(), ['          ']);
});

test('playOpenCurtain은 backdrop가 없으면 초기 프레임을 출력하지 않는다', async () => {
  // 계약: backdrop=null이면 drawInitial이 아무것도 로드하지 않으며, 커튼
  // 프레임만 순서대로 로드된 뒤 targetBuffer로 끝난다.
  // 근거: A안 폴백(캡처 실패)에서는 그릴 backdrop가 없으므로, 가짜 초기
  // 프레임이 끼면 flush 횟수·순서가 어긋나고 불필요한 깜박임이 생긴다.
  const target = rowBuffer(10, 'ABCDEFGHIJ');
  const renderer = fakeRenderer();
  await playOpenCurtain(renderer, target, { durationMs: 24, frames: 3, ascii: true });
  assert.equal(renderer.loaded.length, 4);
  assert.equal(renderer.loaded[0] === target, false);
  assert.equal(renderer.loaded[3], target);
  assert.equal(renderer.flushes, 4);
});

test('playCloseCurtain은 크기가 맞는 backdrop를 i===0에서 원본 그대로 복원한다', async () => {
  // 계약: backdrop 크기가 currentBuffer와 일치하면 마지막 프레임(i===0)이
  // buildCurtainFrame 결과가 아니라 backdrop 객체 자체다.
  // 근거: 종료 시 대체 스크린이 풀리기 전에 "원래 쉘 화면"이 한 프레임도
  // 제대로 보이지 않으면 합쳐지는 연출이 끊긴다. 배경을 단색으로 끝내면
  // 사용자는 쉘 화면이 사라졌다 다시 나타나는 것처럼 느낀다.
  const current = rowBuffer(10, 'ABCDEFGHIJ');
  const backdrop = rowBuffer(10, '0123456789');
  const renderer = fakeRenderer();
  await playCloseCurtain(renderer, current, { durationMs: 24, frames: 3, backdrop, ascii: true });
  assert.equal(renderer.loaded.length, 3);
  assert.deepEqual(renderer.loaded[0].toPlainLines(), ['4BCDEFGHIJ']);
  assert.equal(renderer.loaded[2], backdrop);
  assert.equal(renderer.flushes, 3);
});

test('playCloseCurtain은 크기가 어긋난 backdrop를 무시하고 단색 bg로 폴백한다', async () => {
  // 계약: backdrop 너비·높이 중 하나라도 어긋나면 i===0 프레임도
  // buildCurtainFrame(..., backdrop: null)의 단색 결과를 쓴다.
  // 근거: 화면 크기가 바뀐 채로 다른 크기의 스냅샷을 그대로 복원하면
  // 셀이 밀리거나 잘려 원래 쉘 화면이 깨진다. 크기 불일치는 "백드롭 없음"과
  // 동등하게 취급해 단색 폴백으로 안전하게 닫는 것이 계약이다.
  const current = rowBuffer(10, 'ABCDEFGHIJ');
  const renderer = fakeRenderer();
  const undersized = rowBuffer(4, '0123');
  await playCloseCurtain(renderer, current, {
    durationMs: 24, frames: 3, backdrop: undersized, ascii: true, bg: 'blue',
  });
  assert.equal(renderer.loaded.length, 3);
  assert.equal(renderer.loaded[2] === undersized, false);
  assert.deepEqual(renderer.loaded[2].toPlainLines(), ['     F    ']);
  assert.equal(renderer.loaded[2].getCell(0, 0).bg, 'blue');

  const heightRenderer = fakeRenderer();
  const wrongHeight = new ScreenBuffer(10, 2);
  wrongHeight.drawText(0, 0, '0123456789', WHITE_ON_BLACK);
  await playCloseCurtain(heightRenderer, current, {
    durationMs: 24, frames: 3, backdrop: wrongHeight, ascii: true, bg: 'blue',
  });
  assert.equal(heightRenderer.loaded[2] === wrongHeight, false);
  assert.deepEqual(heightRenderer.loaded[2].toPlainLines(), ['     F    ']);
});

function overlayTarget() {
  const buffer = new ScreenBuffer(10, 2);
  buffer.drawText(0, 0, 'ABCD', WHITE_ON_BLACK);
  buffer.setCell(4, 0, '한', 2, WHITE_ON_BLACK);
  buffer.drawText(6, 0, 'GHIJ', WHITE_ON_BLACK);
  buffer.drawText(0, 1, 'abcdefg', WHITE_ON_BLACK);
  buffer.setCell(7, 1, '글', 2, WHITE_ON_BLACK);
  buffer.setCell(9, 1, 'z', 1, WHITE_ON_BLACK);
  return buffer;
}

function assertOverlayWritesStayInside(chunk, target) {
  // 계약: 오버레이는 [left..right] 구간 밖 열([0..left-1], [right+1..width-1])에
  // 커서 이동도 출력도 하지 않는다. 이 검사는 프레임의 모든 moveTo(1-based)를
  // 파싱한 뒤, 각 행 시작 열부터 그 행에서 실제로 출력된 셀 너비의 합을 더해
  // 마지막 열이 width를 넘지 않고, 행_segment가 구간 기대 텍스트와 정확히
  // 일치해 바깥 열을 건드리지 않았는지까지 본다.
  // 근거: moveTo 자체는 구간 시작점(left+1)만 찍으므로, 커서 이동만 파싱하면
  // 구간 오른쪽으로 선형 출력이 새어나가는 회귀를 놓친다. moveTo 이후 다음
  // moveTo(또는 SYNC_END) 사이의 ANSI 제거 텍스트를 셀 너비로 합산하면 실제
  // 마지막 열을 복원할 수 있다.
  const moves = [...chunk.matchAll(/\x1b\[(\d+);(\d+)H/g)].map(match => ({
    row: Number(match[1]),
    column: Number(match[2]),
    index: match.index,
  }));
  assert.equal(moves.length, target.height);
  moves.forEach((move, index) => {
    const end = index + 1 < moves.length ? moves[index + 1].index : chunk.indexOf('\x1b[0m');
    assert.ok(end > move.index);
    const segment = stripAnsi(chunk.slice(move.index, end));
    const segmentWidth = [...segment].reduce((sum, char) => sum + charCellWidth(char), 0);
    const left = move.column - 1;
    assert.ok(left >= 0 && left < target.width, `moveTo column ${move.column} is outside the screen`);
    assert.ok(left + segmentWidth - 1 < target.width, `row ${move.row} runs past the last column`);
    assert.ok(left + segmentWidth - 1 >= left);
  });
}

test('playOpenCurtainOverlay는 구간 밖 열에 커서를 이동하지 않고 전각 경계를 지킨다', async () => {
  // 계약: 오버레이 프레임마다 moveTo가 정확히 [left..right] 구간 시작 열에서만
  // 발생하며, 구간 오른쪽 끝의 전각 글자는 공백으로 접힌다.
  // 근거: 메인 스크린 오버레이는 renderer 상태를 건드리지 않고 바깥 쉘 화면을
  // 그대로 둬야 한다(사용자 요구 "원래의 쉘 화면이 그대로 쪼개진다"). 바깥 열에
  // moveTo나 문자를 찍으면 쉘 텍스트가 덮이고, 전각 절반 셀이 찍히면 그 뒤
  // 쉘 셀이 밀려 깨진다.
  const target = overlayTarget();
  const writes = [];
  const stdout = { write: chunk => writes.push(chunk) };
  await playOpenCurtainOverlay({ noColor: false }, target, {
    stdout, durationMs: 32, frames: 4, easing: t => t,
  });
  assert.equal(writes.length, 4);

  // 계약: 기본 열림 오버레이(revealSource=false)는 가운데를 배경 공백으로만 비운다.
  const expectedColumns = [4, 3, 2, 1];
  const expectedText = [
    '          ',
    '              ',
    '                  ',
    '                    ',
  ];
  writes.forEach((chunk, frameIndex) => {
    const moves = parseMoveTo(chunk);
    assert.deepEqual(moves, [
      { row: 1, column: expectedColumns[frameIndex] },
      { row: 2, column: expectedColumns[frameIndex] },
    ], `frame ${frameIndex} must only move cursor at the opening strip start`);
    assert.equal(stripAnsi(chunk), expectedText[frameIndex]);
    assertOverlayWritesStayInside(chunk, target);
  });
});

test('playOpenCurtainOverlay는 revealSource=true일 때 전각 경계를 지키며 내용을 드러낸다', async () => {
  // 계약: revealSource=true를 명시한 오버레이는 구간 오른쪽 끝의 전각 글자를 공백으로 접는다.
  const target = overlayTarget();
  const writes = [];
  const stdout = { write: chunk => writes.push(chunk) };
  await playOpenCurtainOverlay({ noColor: false }, target, {
    stdout, durationMs: 32, frames: 4, easing: t => t, revealSource: true,
  });
  assert.equal(writes.length, 4);
  const expectedText = [
    'D한GHdefg ',
    'CD한GHIcdefg글',
    'BCD한GHIJbcdefg글z',
    'ABCD한GHIJabcdefg글z',
  ];
  writes.forEach((chunk, frameIndex) => {
    assert.equal(stripAnsi(chunk), expectedText[frameIndex]);
    assertOverlayWritesStayInside(chunk, target);
  });
});

test('easeInOpen은 처음에 천천히 열리고 후반으로 갈수록 가속한다', () => {
  // 계약: easeInOpen은 0→1 구간에서 단조 증가하며, 전반부 변화량보다
  // 후반부 변화량이 크게 커진다.
  // 근거: 사용자 피드백("열리는 속도가 너무 빠르다... 첨엔 천천히 그러다가
  // 빨라져야 해")에 따라 선형 진행 대신 가속 곡선을 기본 열림 연출로 쓴다.
  assert.equal(easeInOpen(0), 0);
  assert.equal(easeInOpen(1), 1);
  const firstStep = easeInOpen(0.25) - easeInOpen(0);
  const midStep = easeInOpen(0.5) - easeInOpen(0.25);
  const lateStep = easeInOpen(0.75) - easeInOpen(0.5);
  const lastStep = easeInOpen(1) - easeInOpen(0.75);
  assert.ok(firstStep < midStep && midStep < lateStep && lateStep < lastStep);
  assert.ok(lastStep > firstStep * 4);
});

test('playOpenCurtainOverlay는 키 입력 시 즉시 스킵하고 리스너·raw mode를 정리한다', async () => {
  // 계약: 키 입력이 들어오면 더 이상 프레임을 그리지 않고, 스킵된 chunk를
  // 반환하며, data 리스너와 raw mode를 finally에서 정리한다.
  // 근거: 오버레이는 메인 스크린 위에 얹히는 임시 출력이므로, 스킵 후에도
  // raw mode가 남으면 셸 입력이 깨지고, 리스너가 남으면 다음 입력이 이중으로
  // 소비된다.
  const target = overlayTarget();
  const writes = [];
  const stdout = { write: chunk => writes.push(chunk) };
  const stdin = new FakeStdin();

  const opening = playOpenCurtainOverlay({ noColor: false }, target, {
    stdout, stdin, durationMs: 150, frames: 7,
  });
  assert.equal(writes.length, 1);
  assert.equal(stdin.listenerCount('data'), 1);

  const key = 'x';
  stdin.emit('data', key);
  const skipped = await opening;

  assert.equal(skipped, key);
  assert.equal(writes.length, 1);
  assert.deepEqual(stdin.rawCalls, [true, false]);
  assert.equal(stdin.listenerCount('data'), 0);
});

test('playOpenCurtainOverlay는 noColor를 존중해 SGR에 색 코드를 넣지 않는다', async () => {
  // 계약: renderer.noColor가 true면 오버레이의 SGR 전환에 fg/bg 색 코드가
  // 없어야 하고, false면 명시적 fg/bg 코드가 들어간다.
  // 근거: NO_COLOR 환경에서는 색을 찍으면 안 되고, 일반 TTY에서는 오버레이가
  // 캡처 셸 화면의 색을 그대로 재현해야 한다. 커튼 막대 스타일도 같은 규칙을
  // 따라야 일관된다.
  const target = overlayTarget();

  const noColorWrites = [];
  await playOpenCurtainOverlay({ noColor: true }, target, {
    stdout: { write: chunk => noColorWrites.push(chunk) },
    durationMs: 32, frames: 4, easing: t => t,
  });
  assert.equal(noColorWrites.length, 4);
  for (const chunk of noColorWrites) {
    const sgrs = [...chunk.matchAll(/\x1b\[([0-9;]*)m/g)].map(match => match[1]);
    for (const sgr of sgrs) {
      const codes = sgr === '' ? [] : sgr.split(';').filter(Boolean).map(Number);
      assert.equal(codes.some(code => (code >= 30 && code <= 37) || (code >= 40 && code <= 47)
        || (code >= 90 && code <= 97) || (code >= 100 && code <= 107)), false);
    }
  }

  const coloredWrites = [];
  await playOpenCurtainOverlay({ noColor: false }, target, {
    stdout: { write: chunk => coloredWrites.push(chunk) },
    durationMs: 32, frames: 4, easing: t => t,
  });
  assert.equal(coloredWrites.length, 4);
  assert.ok(coloredWrites[0].includes('\x1b[0;37;40m'));
});
