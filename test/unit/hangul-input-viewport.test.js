import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandLineController } from '../../src/core/cmdline-controller.js';
import { TextEditorBuffer } from '../../src/core/text-editor-buffer.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { resolveTheme } from '../../src/config/themes/index.js';
import { displayWidth, layoutLineViewport } from '../../src/ui/layout.js';
import { renderInputModal } from '../../src/ui/modals/CommonModals.js';
import { DirPickerController, renderDirPickerModal } from '../../src/ui/modals/DirPickerModal.js';

/**
 * 한글(2셀 전각 문자) 입력 뷰포트 회귀 테스트.
 *
 * 배경: Tab으로 진입한 명령어 모드에서 한글을 입력하면 커서 위치·가로 스크롤·선택 강조가
 * 어긋나 화면이 꼬이던 문제. 이전에는 UTF-16 코드유닛 인덱스(col)를 그대로 셀 좌표로 써서
 * 전각 문자마다 1칸씩 밀렸고, 긴 줄은 스크롤 없이 오른쪽에서 잘렸다.
 *
 * 계약 출처:
 * - src/ui/layout.js:26 layoutLineViewport — col→셀 변환(:45-53), 자동 스크롤(:54-57),
 *   cursorX 클램프(:59), 좌경계 분할 시 ' ' 1칸 패딩(:62-70), 가시 범위 선택 반환(:72-81)
 * - src/core/cmdline-controller.js:193-210 render — promptW + vp.cursorX가 하드웨어 커서 x
 * - src/ui/modals/CommonModals.js:109-116 renderInputModal
 * - src/ui/modals/DirPickerModal.js:324-327,352-354 renderDirPickerModal
 */

const vp = (line, width, opts) => layoutLineViewport(line, width, opts);
const theme = resolveTheme('mdir');
const ZERO_VP = { text: '', startCell: 0, cursorCell: 0, cursorX: 0, selection: null };

// ---------------------------------------------------------------------------
// layoutLineViewport: 폭 정규화와 빈 입력
// ---------------------------------------------------------------------------

test('layoutLineViewport normalizes degenerate widths and empty input to an empty viewport', () => {
  // 계약: budget이 0이면 어떤 입력에도 빈 뷰포트를 반환한다 (layout.js:27-28).
  // 호출처는 width - promptW처럼 음수가 될 수 있는 값을 넘기므로 폭발하지 않아야 한다.
  assert.deepEqual(vp('한글', 0, { cursorCol: 2 }), ZERO_VP);
  assert.deepEqual(vp('한글', -3, { cursorCol: 2 }), ZERO_VP);
  assert.deepEqual(vp('한글', NaN), ZERO_VP);
  // 소수 폭은 내림(floor)한다 (layout.js:23 cells). 폭 4.9 → budget 4:
  // margin 2라 커서(4셀)에서 startCell 2가 되고 마지막 음절만 보인다.
  assert.deepEqual(vp('한글', 4.9, { cursorCol: 2 }),
    { text: '글', startCell: 2, cursorCell: 4, cursorX: 2, selection: null });
  // 빈 문자열/null 입력도 빈 뷰포트 (layout.js:32 String(line ?? '')).
  assert.deepEqual(vp('', 10), ZERO_VP);
  assert.deepEqual(vp(null, 10), ZERO_VP);
});

// ---------------------------------------------------------------------------
// layoutLineViewport: UTF-16 col → 터미널 셀 변환
// ---------------------------------------------------------------------------

test('layoutLineViewport maps UTF-16 cursor columns to terminal cells for Hangul syllables', () => {
  // 계약: cursorCol은 코드유닛 인덱스지만 반환 좌표는 셀이어야 한다 (layout.js:45-53).
  // 한글 음절 1자는 코드유닛 1개·셀 2개라 col과 cell이 2배 차이 난다.
  // 이 변환이 없으면 옛날처럼 "한글" 끝에 커서가 셀 2(글 위)에 찍히는 꼬임이 재발한다.
  assert.deepEqual(vp('한글', 10, { cursorCol: 0 }),
    { text: '한글', startCell: 0, cursorCell: 0, cursorX: 0, selection: null });
  assert.deepEqual(vp('한글', 10, { cursorCol: 1 }),
    { text: '한글', startCell: 0, cursorCell: 2, cursorX: 2, selection: null });
  assert.deepEqual(vp('한글', 10, { cursorCol: 2 }),
    { text: '한글', startCell: 0, cursorCell: 4, cursorX: 4, selection: null });
});

test('layoutLineViewport accumulates cell offsets across mixed ASCII and Hangul text', () => {
  // 계약: ASCII 1셀과 한글 2셀이 섞여도 누적 셀 오프셋으로 변환한다 (layout.js:30-43).
  // 'ab한글cd': a0 b1 한2-3 글4-5 c6 d7 (셀 기준), col 기준 경계는 0,2,3,4,6,8... 이 아니다.
  assert.equal(vp('ab한글cd', 20, { cursorCol: 2 }).cursorCell, 2); // '한' 앞 경계
  assert.equal(vp('ab한글cd', 20, { cursorCol: 3 }).cursorCell, 4); // '글' 앞 경계
  assert.equal(vp('ab한글cd', 20, { cursorCol: 4 }).cursorCell, 6); // 'c' 앞 경계
  assert.equal(vp('ab한글cd', 20, { cursorCol: 6 }).cursorCell, 8); // 줄 끝
  assert.equal(vp('ab한글cd', 20, { cursorCol: 6 }).cursorX, 8);
});

test('layoutLineViewport snaps mid-grapheme columns to the grapheme start cell', () => {
  // 계약: col이 그래핌 중간(결합 문자, 서로게이트 쌍, ZWJ 수열)을 가리키면
  // 그 그래핌의 시작 셀로 스냅한다 (layout.js:47-49 col < segment.end).
  // 그래핌을 쪼개서 셀을 세면 커서가 문자 중간 셀에 찍혀 렌더러가 깨진 셀을 만든다.
  const line = 'e\u0301\u{1F469}\u200d\u{1F4BB}x'; // 'é' + '👩‍💻' + 'x', 전체 8 코드유닛
  assert.equal(line.length, 8);
  assert.equal(vp(line, 20, { cursorCol: 1 }).cursorCell, 0); // 결합 문자 중간 → 'é' 시작
  assert.equal(vp(line, 20, { cursorCol: 2 }).cursorCell, 1); // 이모지 시작
  assert.equal(vp(line, 20, { cursorCol: 3 }).cursorCell, 1); // 서로게이트 쌍 중간
  assert.equal(vp(line, 20, { cursorCol: 7 }).cursorCell, 3); // 'x' 시작
  assert.equal(vp(line, 20, { cursorCol: 8 }).cursorCell, 4); // 줄 끝
  // 서로게이트 쌍 하나짜리 이모지도 같은 규칙: 중간 col(1)은 시작 셀 0.
  assert.equal(vp('\u{1F600}a', 20, { cursorCol: 1 }).cursorCell, 0);
  assert.equal(vp('\u{1F600}a', 20, { cursorCol: 2 }).cursorCell, 2);
});

// ---------------------------------------------------------------------------
// layoutLineViewport: 자동 가로 스크롤 (scrollCells 없음)
// ---------------------------------------------------------------------------

test('layoutLineViewport auto-scrolls in cells so the Hangul cursor keeps a right margin', () => {
  // 계약: scrollCells가 없으면 startCell = cursorCell - (budget - margin)으로 스크롤한다
  // (layout.js:54-57, margin은 budget>=4면 2). 코드유닛 기준 스크롤이면 한글에서
  // 커서가 오른쪽 끝에서 밀려 잘리거나 역행한다.
  assert.deepEqual(vp('한글한글한글', 6, { cursorCol: 6 }),
    { text: '한글', startCell: 8, cursorCell: 12, cursorX: 4, selection: null });
  // 폭 8이면 margin 2 덕분에 마지막 음절 뒤에 2칸 여유가 남는다.
  assert.deepEqual(vp('한글한글한글', 8, { cursorCol: 6 }),
    { text: '글한글', startCell: 6, cursorCell: 12, cursorX: 6, selection: null });
});

test('layoutLineViewport auto-scroll follows the same cell rule for plain ASCII (regression)', () => {
  // 계약: 자동 스크롤은 폭 단위 규칙이라 ASCII도 같은 마진 규칙을 따른다 (layout.js:54-57).
  // 한글 전용 분기가 생겨 ASCII 스크롤이 회귀하면 안 되므로 함께 고정한다.
  assert.deepEqual(vp('abcdefghij', 6, { cursorCol: 10 }),
    { text: 'ghij', startCell: 6, cursorCell: 10, cursorX: 4, selection: null });
});

test('layoutLineViewport keeps cursorX clamped inside narrow Hangul viewports', () => {
  // 계약: budget이 1~3칸뿐이어도 margin 규칙(budget>=2면 1, 아니면 0)으로 스크롤하고
  // cursorX는 budget-1 이하로 클램프한다 (layout.js:54,59).
  // 폭 3: 마지막 음절이 통째로 보이고 커서는 그 뒤 셀에 있다.
  assert.deepEqual(vp('한글글', 3, { cursorCol: 3 }),
    { text: '글', startCell: 4, cursorCell: 6, cursorX: 2, selection: null });
  // 폭 1~2: 커서 앞 음절이 좌경계에서 잘려 ' ' 패딩 한 칸만 보인다 (layout.js:64-66).
  // 호출처는 이 패딩 셀 위에 하드웨어 커서를 찍어 전각 문자 반쪽을 그리지 않는다.
  assert.deepEqual(vp('한글', 1, { cursorCol: 2 }),
    { text: ' ', startCell: 3, cursorCell: 4, cursorX: 0, selection: null });
  assert.deepEqual(vp('한글', 2, { cursorCol: 2 }),
    { text: ' ', startCell: 3, cursorCell: 4, cursorX: 1, selection: null });
});

test('layoutLineViewport clamps cursorX when an explicit scroll leaves the cursor off-screen', () => {
  // 계약: scrollCells를 명시하면 그 값을 쓰되 cursorX는 budget-1로 클램프한다 (layout.js:57-59).
  // CommandLineController는 커서가 아닌 행에 scrollCells: 0을 넘기므로 이 경로가 실제로 쓰인다.
  assert.deepEqual(vp('한글한글', 4, { cursorCol: 4, scrollCells: 0 }),
    { text: '한글', startCell: 0, cursorCell: 8, cursorX: 3, selection: null });
});

// ---------------------------------------------------------------------------
// layoutLineViewport: 명시 스크롤과 경계 분할 패딩
// ---------------------------------------------------------------------------

test('layoutLineViewport pads one blank cell when the left boundary splits a wide grapheme', () => {
  // 계약: startCell이 전각 문자의 중간이면 그 문자를 ' ' 1칸으로 대체한다 (layout.js:64-66).
  // 반쪽 문자(2셀 중 1셀)를 그대로 찍으면 ScreenBuffer 규약상 이웃 셀이 지워져 글자가 깨진다.
  assert.equal(vp('한글한글', 10, { scrollCells: 1 }).text, ' 글한글');
  assert.equal(vp('한글한글', 10, { scrollCells: 3 }).text, ' 한글');
  // 음절 경계에서 시작하면 패딩 없이 그대로 보인다.
  assert.equal(vp('한글한글', 10, { scrollCells: 0 }).text, '한글한글');
  assert.equal(vp('한글한글', 10, { scrollCells: 2 }).text, '글한글');
  // 명시 스크롤 값은 음수면 0으로, 소수면 내림한다 (layout.js:23,57).
  assert.equal(vp('한글한글', 10, { scrollCells: -5 }).startCell, 0);
  assert.equal(vp('한글한글', 10, { scrollCells: 1.9 }).startCell, 1);
});

test('layoutLineViewport combines auto-scroll with left-boundary padding', () => {
  // 계약: 자동 스크롤이 하필 전각 문자의 중간에서 시작돼도 패딩 규칙이 적용된다 (layout.js:55+64).
  // 'a한글한글' 끝 커서(9셀), 폭 5: startCell 6은 '글'(셀5-7)의 중간이라 ' 글'로 보인다.
  // 패딩이 없으면 '글'이 1칸 밀린 채 찍혀 커서가 실제 글자 위치와 어긋난다.
  const r = vp('a한글한글', 5, { cursorCol: 5 });
  assert.deepEqual(r, { text: ' 글', startCell: 6, cursorCell: 9, cursorX: 3, selection: null });
  assert.equal(displayWidth(r.text), 3); // 패딩 포함 실제 표시 폭이 budget(5)을 넘지 않는다
});

test('layoutLineViewport never draws half of a wide grapheme at the right boundary', () => {
  // 계약: 우경계에 다 들어가지 않는 전각 문자는 말줄임 없이 생략한다 (layout.js:68).
  // 반쪽 문자를 찍으면 다음 행/열 셀이 깨지고 커서가 문자 위에 겹친다.
  assert.equal(vp('한글한글', 5, { scrollCells: 0 }).text, '한글');
  assert.equal(vp('한글한글', 4, { scrollCells: 0 }).text, '한글');
  assert.equal(vp('한글한글', 3, { scrollCells: 0 }).text, '한');
  assert.equal(vp('한글한글', 1, { scrollCells: 0 }).text, '');
  // ZWJ 이모지 그래핌도 통째로만 들어간다.
  const zwj = 'a\u{1F469}\u200d\u{1F4BB}b';
  assert.equal(vp(zwj, 2, { scrollCells: 0 }).text, 'a');
  assert.equal(vp(zwj, 3, { scrollCells: 0 }).text, 'a\u{1F469}\u200d\u{1F4BB}');
  // 이모지가 좌경계에서 잘리면 1칸 패딩 + 나머지 텍스트.
  assert.equal(vp(zwj, 10, { scrollCells: 2 }).text, ' b');
});

test('layoutLineViewport adds no padding for ASCII at an explicit scroll boundary (regression)', () => {
  // 계약: 분할 패딩은 전각 문자가 셀 경계를 걸칠 때만 생긴다 (layout.js:64).
  // ASCII는 모든 셀 경계가 글자 경계라 패딩이 생기면 한 칸씩 밀리는 회귀가 된다.
  const r = vp('abcdefghij', 6, { scrollCells: 3 });
  assert.equal(r.text, 'defghi');
  assert.equal(r.text[0], 'd');
});

// ---------------------------------------------------------------------------
// layoutLineViewport: 선택 영역
// ---------------------------------------------------------------------------

test('layoutLineViewport returns the visible selection in cell coordinates', () => {
  // 계약: selStart/selEnd(코드유닛)를 가시 범위 내 그래핌만 골라 {x, text, width} 셀로 돌려준다
  // (layout.js:72-81). 호출처가 이 x/width로 강조를 다시 찍으므로 셀 기준이어야 한다.
  assert.deepEqual(vp('ab한글cd', 20, { selStart: 2, selEnd: 4 }).selection,
    { x: 2, text: '한글', width: 4 });
  assert.deepEqual(vp('ab한글cd', 20, { selStart: 0, selEnd: 2 }).selection,
    { x: 0, text: 'ab', width: 2 });
});

test('layoutLineViewport clips selection to the viewport without half-grapheme highlights', () => {
  // 계약: 좌경계에서 잘린 그래핌은 선택 강조에서도 제외하고, 우경계 밖 선택도 버린다
  // (layout.js:76). 반쪽만 강조되면 ScreenBuffer가 이웃 셀을 지워 글자가 깨진다.
  // 좌클립: scroll 3이면 '한'(셀2-4)이 경계에 걸려 제외되고 '글'만 x=1에 강조된다.
  assert.deepEqual(vp('ab한글cd', 20, { scrollCells: 3, selStart: 2, selEnd: 4 }).selection,
    { x: 1, text: '글', width: 2 });
  // 우클립: 폭 5에서는 '한'까지만 보인다.
  assert.deepEqual(vp('ab한글cd', 5, { scrollCells: 0, selStart: 2, selEnd: 4 }).selection,
    { x: 2, text: '한', width: 2 });
  // 선택 전체가 뷰포트 왼쪽 밖에 있으면 강조 없음(null).
  assert.equal(vp('ab한글cd', 20, { scrollCells: 6, selStart: 2, selEnd: 4 }).selection, null);
});

test('layoutLineViewport treats empty or reversed selections as no selection', () => {
  // 계약: selEnd > selStart일 때만 선택을 만든다 (layout.js:73).
  // 호출처가 항상 유효한 범위를 넘기더라도 방어적으로 null을 보장한다.
  assert.equal(vp('ab한글cd', 20, { selStart: 2, selEnd: 2 }).selection, null);
  assert.equal(vp('ab한글cd', 20, { selStart: 4, selEnd: 2 }).selection, null);
  assert.equal(vp('ab한글cd', 20, {}).selection, null);
});

test('layoutLineViewport includes a whole grapheme when the selection ends mid-grapheme', () => {
  // 계약: 선택 끝이 그래핌 중간이면 그 그래핌 전체를 포함한다 (layout.js:74-76 segment.end <= selStart 조건의 반대쪽).
  // 드래그 선택은 그래핌 단위로 반올림돼야 반쪽 문자가 강조되는 일이 없다.
  assert.deepEqual(vp('e\u0301x', 20, { selStart: 0, selEnd: 1 }).selection,
    { x: 0, text: 'e\u0301', width: 1 });
});

test('layoutLineViewport keeps text width and cursor within the cell budget across inputs', () => {
  // 계약(불변식): 어떤 입력이든 표시 폭 ≤ budget, 0 ≤ cursorX ≤ budget-1,
  // 선택 강조는 뷰포트 안에 완전히 들어간다 (layout.js:59,62-81의 귀결).
  // 호출처가 이 값을 그대로 버퍼 좌표로 쓰므로 위반 시 화면 전체가 밀린다.
  const cases = [
    ['한글한글한글', 6, {}],
    ['한글한글한글', 6, { cursorCol: 6 }],
    ['a한글한글', 5, { cursorCol: 5 }],
    ['ab한글cd', 5, { scrollCells: 0, selStart: 2, selEnd: 4 }],
    ['ab한글cd', 20, { scrollCells: 3, selStart: 2, selEnd: 4 }],
    ['abcdefghij', 4, { cursorCol: 10 }],
    ['한글', 1, { cursorCol: 2 }],
    ['한글', 2, { cursorCol: 2 }],
    ['가나다라마바사아자차', 7, { cursorCol: 10, selStart: 0, selEnd: 10 }],
  ];
  for (const [line, width, opts] of cases) {
    const r = vp(line, width, opts);
    assert.ok(displayWidth(r.text) <= width, `text overflow: ${JSON.stringify(r)}`);
    assert.ok(r.cursorX >= 0 && r.cursorX <= width - 1, `cursorX out of range: ${JSON.stringify(r)}`);
    if (r.selection) {
      assert.ok(r.selection.x + r.selection.width <= width, `selection overflow: ${JSON.stringify(r)}`);
    }
  }
});

// ---------------------------------------------------------------------------
// CommandLineController.render 통합 (Tab 진입 명령어 모드)
// ---------------------------------------------------------------------------

test('CommandLineController wraps by cell width and expands up to three rows', () => {
  const cmd = new CommandLineController();
  for (const [text, expected] of [['abc', 1], ['abcd', 2], ['abcdefgh', 3], ['abcdefghijklmnop', 3]]) {
    cmd.prefill(text);
    assert.equal(cmd.visibleHeight(3, { width: 6 }), expected);
  }
  cmd.prefill('abcd');
  const buf = new ScreenBuffer(6, 3);
  assert.deepEqual(cmd.render(buf, theme, { y: 0, height: 2 }), { visible: true, x: 2, y: 1 });
  assert.equal(buf.getCell(2, 0).char, 'a');
  assert.equal(buf.getCell(0, 1).char, ' ');
});

test('CommandLineController scrolls visual rows with the cursor and clamps after shrinking', () => {
  const cmd = new CommandLineController();
  cmd.prefill('abcdefghijklmnopq');
  const buf = new ScreenBuffer(6, 3);
  assert.deepEqual(cmd.render(buf, theme, { y: 0, height: 3 }), { visible: true, x: 3, y: 2 });
  assert.equal(buf.getCell(2, 0).char, 'i');
  cmd.editor.setCursor(0, 0);
  const top = new ScreenBuffer(6, 3);
  assert.deepEqual(cmd.render(top, theme, { y: 0, height: 3 }), { visible: true, x: 2, y: 0 });
  assert.equal(top.getCell(2, 0).char, 'a');
  cmd.prefill('x');
  assert.deepEqual(cmd.render(new ScreenBuffer(6, 3), theme, { y: 0, height: 3 }), { visible: true, x: 3, y: 0 });
});

test('CommandLineController.render maps a mid-text Hangul cursor to its cell position', () => {
  // 계약: 커서가 한글 중간에 있어도 promptW + 셀 오프셋으로 찍는다 (cmdline-controller.js:193-198).
  // 'ab한글cd' col 3('글' 앞)은 셀 4라 x = 2 + 4 = 6. 코드유닛 기준이면 x=5로 어긋난다.
  const cmd = new CommandLineController();
  cmd.prefill('ab한글cd', 3);
  const buf = new ScreenBuffer(80, 2);
  const pos = cmd.render(buf, theme, { y: 0, height: 1, prompt: '$ ' });
  assert.deepEqual(pos, { visible: true, x: 6, y: 0 });
  assert.equal(buf.getCell(4, 0).char, '한');
  assert.equal(buf.getCell(4, 0).width, 2);
});

test('CommandLineController.render highlights only the selected Hangul syllables', () => {
  // 계약: vp.selection을 promptW + x에 셀 폭으로 다시 그려 강조한다 (cmdline-controller.js:200-202).
  // 선택 셀만 modalSelectionBg가 되고 이웃 셀은 기본 배경을 유지해야 선택이 번지지 않는다.
  const cmd = new CommandLineController();
  cmd.prefill('ab한글cd');
  cmd.editor.setCursor(0, 2);
  cmd.editor.setCursor(0, 4, { select: true }); // '한글' 선택, 커서는 셀 6
  const buf = new ScreenBuffer(80, 2);
  const pos = cmd.render(buf, theme, { y: 0, height: 1, prompt: '$ ' });
  assert.equal(pos.x, 8); // prompt 2 + 선택 끝 셀 6
  for (const x of [4, 5, 6]) assert.equal(buf.getCell(x, 0).bg, theme.modalSelectionBg, `cell ${x}`);
  assert.equal(buf.getCell(2, 0).bg, theme.cmdBg); // 'a'
  assert.equal(buf.getCell(3, 0).bg, theme.cmdBg); // 'b'
});

test('CommandLineController wraps whole Hangul graphemes and preserves selection across rows', () => {
  const cmd = new CommandLineController();
  cmd.prefill('ab\uac00\ub098\ub2e4');
  cmd.editor.setCursor(0, 2);
  cmd.editor.setCursor(0, 5, { select: true });
  const buf = new ScreenBuffer(7, 3);
  assert.deepEqual(cmd.render(buf, theme, { y: 0, height: 2 }), { visible: true, x: 6, y: 1 });
  assert.equal(buf.getCell(4, 0).char, '\uac00');
  assert.equal(buf.getCell(6, 0).char, ' ');
  assert.equal(buf.getCell(2, 1).char, '\ub098');
  assert.equal(buf.getCell(3, 1).width, 0);
  for (const [x, y] of [[4, 0], [5, 0], [2, 1], [3, 1], [4, 1], [5, 1]]) {
    assert.equal(buf.getCell(x, y).bg, theme.modalSelectionBg);
  }
});

test('CommandLineController.render accounts for a wide (Hangul) prompt width', () => {
  // 계약: 프롬프트 폭도 displayWidth로 센다 (cmdline-controller.js:178).
  // '한> '는 코드유닛 3개지만 셀은 4칸이라, 길이로 재면 텍스트와 커서가 1칸씩 밀린다.
  const cmd = new CommandLineController();
  cmd.prefill('ab');
  const buf = new ScreenBuffer(12, 2);
  const pos = cmd.render(buf, theme, { y: 0, height: 1, prompt: '한> ' });
  assert.deepEqual(pos, { visible: true, x: 6, y: 0 }); // promptW 4 + 'ab' 2
  assert.equal(buf.getCell(0, 0).char, '한');
  assert.equal(buf.getCell(0, 0).width, 2);
  assert.equal(buf.getCell(2, 0).char, '>');
  assert.equal(buf.getCell(4, 0).char, 'a');
  assert.equal(buf.getCell(5, 0).char, 'b');
});

test('CommandLineController.render applies the viewport per line in multiline mode', () => {
  // 계약: 커서가 있는 행에만 자동 스크롤을 적용하고 나머지는 scrollCells: 0으로 그린다
  // (cmdline-controller.js:193-198). 둘째 행은 프롬프트 대신 '· ' 패딩이 오고 커서 y는 그 행이다.
  const cmd = new CommandLineController();
  cmd.prefill('ab\n한글cd'); // 커서는 둘째 행 끝
  const buf = new ScreenBuffer(80, 3);
  const pos = cmd.render(buf, theme, { y: 0, height: 2, prompt: '$ ' });
  assert.deepEqual(pos, { visible: true, x: 8, y: 1 }); // promptW 2 + 6셀
  assert.equal(buf.getCell(0, 1).char, '·');
  assert.equal(buf.getCell(2, 1).char, '한');
  assert.equal(buf.getCell(0, 0).char, '$');
});

test('CommandLineController.render returns no cursor when blurred and clamps it in a 1-cell viewport', () => {
  // 계약: 포커스가 없으면 커서 위치를 반환하지 않는다 (cmdline-controller.js:204).
  const blurred = new CommandLineController();
  blurred.prefill('한글');
  blurred.blur();
  const buf1 = new ScreenBuffer(80, 2);
  assert.equal(blurred.render(buf1, theme, { y: 0, height: 1, prompt: '$ ' }), null);
  // 폭 3 - promptW 2 = 텍스트 1칸: 커서는 min(width-1, promptW+cursorX)로 마지막 셀에 클램프된다
  // (cmdline-controller.js:207). 패딩 공백 ' '가 텍스트 셀에 그려진다.
  const narrow = new CommandLineController();
  narrow.prefill('한글');
  const buf2 = new ScreenBuffer(3, 2);
  const pos = narrow.render(buf2, theme, { y: 0, height: 1, prompt: '$ ' });
  assert.deepEqual(pos, { visible: true, x: 2, y: 0 });
  assert.equal(buf2.getCell(2, 0).char, ' ');
});

test('CommandLineController.render dims the prompt and text while blurred, then restores focused colors', () => {
  const cmd = new CommandLineController();
  cmd.prefill('abc');

  const focusedBuffer = new ScreenBuffer(20, 1);
  assert.deepEqual(cmd.render(focusedBuffer, theme, { y: 0, height: 1 }), { visible: true, x: 5, y: 0 });
  assert.equal(focusedBuffer.getCell(0, 0).fg, theme.cmdPromptFg);
  assert.equal(focusedBuffer.getCell(0, 0).bold, true);
  assert.equal(focusedBuffer.getCell(2, 0).fg, theme.cmdFg);

  cmd.blur();
  const blurredBuffer = new ScreenBuffer(20, 1);
  assert.equal(cmd.render(blurredBuffer, theme, { y: 0, height: 1 }), null);
  assert.equal(blurredBuffer.getCell(0, 0).fg, theme.cmdInactivePromptFg);
  assert.equal(blurredBuffer.getCell(0, 0).bold, false);
  assert.equal(blurredBuffer.getCell(1, 0).fg, theme.cmdInactivePromptFg);
  assert.equal(blurredBuffer.getCell(2, 0).fg, theme.cmdInactiveFg);

  cmd.focus();
  const refocusedBuffer = new ScreenBuffer(20, 1);
  assert.deepEqual(cmd.render(refocusedBuffer, theme, { y: 0, height: 1 }), { visible: true, x: 5, y: 0 });
  assert.equal(refocusedBuffer.getCell(0, 0).fg, theme.cmdPromptFg);
  assert.equal(refocusedBuffer.getCell(0, 0).bold, true);
  assert.equal(refocusedBuffer.getCell(2, 0).fg, theme.cmdFg);
});

test('CommandLineController.render inverts the blurred cursor block on a blank cell, text, and wide Hangul', () => {
  const cases = [
    { value: 'abc', offset: null, cursorX: 5, expectedChar: ' ', width: 1 },
    { value: 'abcd', offset: 1, cursorX: 3, expectedChar: 'b', width: 1 },
    { value: '한글', offset: 1, cursorX: 4, expectedChar: '글', width: 2 },
  ];

  for (const { value, offset, cursorX, expectedChar, width } of cases) {
    const cmd = new CommandLineController();
    cmd.prefill(value, offset);
    cmd.blur();
    const buf = new ScreenBuffer(20, 1);
    assert.equal(cmd.render(buf, theme, { y: 0, height: 1 }), null);
    assert.equal(buf.getCell(cursorX, 0).char, expectedChar);
    assert.equal(buf.getCell(cursorX, 0).width, width);
    assert.equal(buf.getCell(cursorX, 0).inverse, true);
    if (width === 2) assert.equal(buf.getCell(cursorX + 1, 0).inverse, true);

    const textStart = 2;
    for (let x = textStart; x < cursorX; x++) {
      assert.equal(buf.getCell(x, 0).inverse, false, `preceding cell ${x} for ${value}`);
    }
    for (let x = cursorX + width; x < textStart + (value === '한글' ? 4 : value.length); x++) {
      assert.equal(buf.getCell(x, 0).inverse, false, `following cell ${x} for ${value}`);
    }
  }
});

test('CommandLineController.render hides selection while blurred and restores it on focus', () => {
  const cmd = new CommandLineController();
  cmd.prefill('abcd');
  cmd.editor.setCursor(0, 1);
  cmd.editor.setCursor(0, 3, { select: true });

  const focusedBuffer = new ScreenBuffer(20, 1);
  cmd.render(focusedBuffer, theme, { y: 0, height: 1 });
  assert.equal(focusedBuffer.getCell(3, 0).bg, theme.modalSelectionBg);
  assert.equal(focusedBuffer.getCell(4, 0).bg, theme.modalSelectionBg);

  cmd.blur();
  const blurredBuffer = new ScreenBuffer(20, 1);
  assert.equal(cmd.render(blurredBuffer, theme, { y: 0, height: 1 }), null);
  assert.equal(blurredBuffer.getCell(3, 0).bg, theme.cmdBg);
  assert.equal(blurredBuffer.getCell(3, 0).fg, theme.cmdInactiveFg);
  assert.equal(blurredBuffer.getCell(5, 0).inverse, true);

  cmd.focus();
  const refocusedBuffer = new ScreenBuffer(20, 1);
  cmd.render(refocusedBuffer, theme, { y: 0, height: 1 });
  assert.equal(refocusedBuffer.getCell(3, 0).bg, theme.modalSelectionBg);
  assert.equal(refocusedBuffer.getCell(4, 0).bg, theme.modalSelectionBg);
});

// ---------------------------------------------------------------------------
// renderInputModal (단일 행 입력 모달)
// ---------------------------------------------------------------------------

test('renderInputModal auto-scrolls long Hangul input and keeps the cursor at the right margin', () => {
  // 계약: 모달 입력창도 layoutLineViewport로 텍스트와 커서 x를 구한다 (CommonModals.js:109-116).
  // 폭 80 버퍼에서 입력창은 bx=9, inputX=11, 폭 58. 한글 42자(84셀) 끝 커서는
  // margin 2 규칙으로 startCell 74 → cursorX 56 → x = 11 + 56 = 67에 찍힌다.
  // 코드유닛 기준이면 x가 42에 머물러 화면 밖 문자를 가리킨다.
  const buf = new ScreenBuffer(80, 24);
  const editor = new TextEditorBuffer('가나다라마바사아자차카타파하'.repeat(3), { multiline: false });
  const pos = renderInputModal(buf, { title: '입력', editor }, theme, {});
  assert.deepEqual(pos, { visible: true, x: 67, y: 11 });
  // 자동 스크롤 시작점이 음절 경계라 패딩 없이 첫 가시 음절('가')이 입력창 왼쪽에 온다.
  assert.equal(buf.getCell(11, 11).char, '가');
  assert.equal(buf.getCell(11, 11).width, 2);
});

test('renderInputModal maps a mid-text Hangul cursor to its cell column', () => {
  // 계약: editor.cursor.col(코드유닛)을 셀 좌표로 변환해 반환한다 (CommonModals.js:108-116).
  // 'ab한글cd' col 3은 셀 4 → x = (9+2) + 4 = 15. '한'은 셀 13-14에 온다.
  const buf = new ScreenBuffer(80, 24);
  const editor = new TextEditorBuffer('ab한글cd', { multiline: false });
  editor.setCursor(0, 3);
  const pos = renderInputModal(buf, { title: '입력', editor }, theme, {});
  assert.equal(pos.x, 15);
  assert.equal(buf.getCell(13, 11).char, '한');
  assert.equal(buf.getCell(13, 11).width, 2);
  assert.equal(buf.getCell(14, 11).width, 0); // 뒤집힘 셀
});

test('renderInputModal falls back to end-of-text cursor when no editor is given', () => {
  // 계약: editor가 없으면 value 문자열 끝을 커서로 본다 (CommonModals.js:107-108).
  // '한글'은 코드유닛 2개·셀 4개라 x = 11 + 4 = 15. 코드유닛 기준이면 13으로 밀린다.
  const buf = new ScreenBuffer(80, 24);
  const pos = renderInputModal(buf, { title: '입력', value: '한글' }, theme, {});
  assert.equal(pos.x, 15);
});

// ---------------------------------------------------------------------------
// renderDirPickerModal (경로 선택 모달)
// ---------------------------------------------------------------------------

test('renderDirPickerModal auto-scrolls a long Hangul path in input mode', () => {
  // 계약: DirPicker 입력창도 layoutLineViewport를 쓴다 (DirPickerModal.js:324-327).
  // 폭 80에서 boxX=6, inputX=8, 입력폭 64. 한글 경로 40자(80셀) 끝 커서:
  // margin 2 → startCell 18, cursorX 62 → x = 8 + 62 = 70. 코드유닛 기준이면 48에 머문다.
  const buf = new ScreenBuffer(80, 24);
  const picker = new DirPickerController({
    initialPath: '가나다라마바사아자차카타파하'.repeat(3).slice(0, 40),
  });
  picker.inputMode = true;
  const pos = renderDirPickerModal(buf, picker, theme, {});
  assert.deepEqual(pos, { visible: true, x: 70, y: 11 });
  assert.ok(pos.x < buf.width);
  // 첫 가시 음절은 셀 18 지점의 10번째 음절('차')이며 패딩 공백 없이 입력창 왼쪽에 온다.
  assert.equal(buf.getCell(8, 11).char, '차');
  assert.equal(buf.getCell(8, 11).width, 2);
});

test('renderDirPickerModal returns a cell-based cursor only in input mode', () => {
  // 계약: 입력 모드일 때만 셀 기준 커서를 반환하고 허브 모드에서는 null이다 (DirPickerModal.js:352-354).
  // 'ab한글cd' col 3은 셀 4 → x = (6+2) + 4 = 12.
  const buf = new ScreenBuffer(80, 24);
  const picker = new DirPickerController({ initialPath: 'ab한글cd' });
  picker.editor.setCursor(0, 3);
  picker.inputMode = true;
  assert.equal(renderDirPickerModal(buf, picker, theme, {}).x, 12);
  picker.inputMode = false;
  assert.equal(renderDirPickerModal(new ScreenBuffer(80, 24), picker, theme, {}), null);
});
