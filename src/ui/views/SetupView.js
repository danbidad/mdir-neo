import { fitText } from '../layout.js';
import { getBoxChars } from '../../renderer/ansi.js';
import { resolveCommandLetter } from '../../input/keymap.js';

export const SETUP_CATEGORIES = Object.freeze([
  { id: 'general', label: '일반' },
  { id: 'theme', label: '화면·테마' },
  { id: 'list', label: '목록·정렬' },
  { id: 'associations', label: '확장자 연결' },
  { id: 'tools', label: '도구 감지·설치 안내' },
  { id: 'shortcuts', label: '단축키' },
  { id: 'mcd', label: 'MCD·히스토리' },
]);

/**
 * MSET-style full-screen Setup controller (Spec 2 D8 / Spec 8 R2).
 * Only place where tool detection diagnostics and install recommendations appear.
 */
export class SetupController {
  constructor({ config, envInfo }) {
    this.draft = structuredClone(config);
    this.envInfo = envInfo;
    this.categoryIndex = 0;
    this.itemIndex = 0;
    this.focusPane = 'categories'; // 'categories' | 'items'
  }

  get currentCategory() {
    return SETUP_CATEGORIES[this.categoryIndex];
  }

  getItemsForCategory(catId = this.currentCategory.id) {
    switch (catId) {
      case 'general':
        return [
          {
            label: '내장 에디터 / 외부 에디터',
            value: this.draft.editor === 'internal' ? '내장 에디터 (internal)' : this.draft.editor,
            toggle: () => {
              this.draft.editor = this.draft.editor === 'internal' ? (this.envInfo?.tools?.vim ? 'vim' : 'nano') : 'internal';
            },
          },
          {
            label: '명령 실행 후 키 입력 대기',
            value: this.draft.pauseAfterCommand ? '켜짐' : '꺼짐',
            toggle: () => { this.draft.pauseAfterCommand = !this.draft.pauseAfterCommand; },
          },
          {
            label: '에디터 파일 크기 상한',
            value: `${Math.round(this.draft.viewerEditLimitBytes / (1024 * 1024))} MB`,
            toggle: () => {
              const mb = Math.round(this.draft.viewerEditLimitBytes / (1024 * 1024));
              const next = mb === 10 ? 20 : mb === 20 ? 50 : 10;
              this.draft.viewerEditLimitBytes = next * 1024 * 1024;
            },
          },
        ];
      case 'theme':
        return [
          {
            label: '테마 프리셋',
            value: this.draft.theme === 'nc' ? 'nc (Norton Commander)' : 'mdir (MDIR III 기본)',
            toggle: () => { this.draft.theme = this.draft.theme === 'mdir' ? 'nc' : 'mdir'; },
          },
          {
            label: '색상 출력 모드',
            value: this.draft.colorMode === 'vga'
              ? 'vga (DOS/VGA 정확한 RGB)'
              : this.draft.colorMode === 'ansi16'
              ? 'ansi16 (표준 ANSI 16색)'
              : 'auto (Windows: VGA RGB, 그 외: 표준 16색)',
            toggle: () => {
              this.draft.colorMode = this.draft.colorMode === 'auto' ? 'ansi16' : this.draft.colorMode === 'ansi16' ? 'vga' : 'auto';
            },
          },
          {
            label: 'VS Code cyan 바 대비 자동 보정',
            value: this.draft.vscodeHighContrast ? '켜짐 (배경 #007d7d, 노랑/흰색 유지)' : '꺼짐 (원본 #00aaaa)',
            toggle: () => { this.draft.vscodeHighContrast = !this.draft.vscodeHighContrast; },
          },
          {
            label: '시작·종료 개폐 연출 (이야기 스타일)',
            value: this.draft.openCloseAnimation ? '켜짐' : '꺼짐',
            toggle: () => { this.draft.openCloseAnimation = !this.draft.openCloseAnimation; },
          },
          {
            label: 'ASCII 테두리 폴백 (+-|)',
            value: this.draft.asciiBorders ? '켜짐' : '꺼짐 (유니코드)',
            toggle: () => { this.draft.asciiBorders = !this.draft.asciiBorders; },
          },
        ];
      case 'list':
        return [
          {
            label: '기본 목록 단수 (auto / 1~6단)',
            value: this.draft.columns === 0 ? 'auto' : `${this.draft.columns}단`,
            toggle: () => { this.draft.columns = (this.draft.columns + 1) % 7; },
          },
          {
            label: '숨김 파일 표시',
            value: this.draft.showHidden ? '표시' : '숨김',
            toggle: () => { this.draft.showHidden = !this.draft.showHidden; },
          },
        ];
      case 'associations': {
        const merged = { ...(this.envInfo?.defaultAssociations ?? {}), ...(this.draft.associations ?? {}) };
        const entries = Object.entries(merged);
        if (!entries.length) return [{ label: '(등록된 확장자 연결 없음)', value: '' }];
        return entries.map(([ext, runners]) => ({
          label: ext,
          value: runners.map(r => `${r.name}(${r.mode})`).join(' / '),
        }));
      }
      case 'tools': {
        const rows = [
          {
            label: '실행 환경 감지',
            value: `OS=${this.envInfo?.platform ?? process.platform} · GUI=${this.envInfo?.hasGui ? '가능' : '없음'} · Sound=${this.envInfo?.hasSound ? '가능' : '없음'} · GFX=${this.envInfo?.graphicsProtocol ?? 'ansi-block'}`,
          },
        ];
        for (const t of this.envInfo?.recommendedTools ?? []) {
          rows.push({
            label: `${t.installed ? '[설치됨]' : '[미설치]'} ${t.name} (${t.purpose})`,
            value: t.installed ? t.path : `권장 설치: ${t.installHint}`,
          });
        }
        return rows;
      }
      case 'shortcuts':
        return [
          { label: '파일 작업', value: 'Shift+C 복사 · X 잘라내기 · V 붙여넣기 · M 이동 · D 삭제 · R 이름변경 · K 폴더생성' },
          { label: '보기·편집·압축', value: 'Shift+P/F3 보기 · Shift+E/F4 편집 · Shift+A 압축  F9 풀다운 메뉴 · Shift+I 속성' },
          { label: '탐색·작업공간', value: 'Shift+T/F10 MCD · Shift+G 경로 · ~ 홈 · Shift+1~7 북마크 · Shift+9 압축 · Shift+0 SFTP' },
          { label: '명령·메뉴', value: 'Tab 명령어모드 · , 파일명삽입 · Shift+J Job · Shift+Y mY menu · Shift+O 셋업 · F12/Shift+Q 종료' },
        ];
      case 'mcd':
        return [
          {
            label: 'MCD 고정 공간 지도 깊이',
            value: `${this.draft.mcdDepth}단계 (2~5)`,
            toggle: () => { this.draft.mcdDepth = this.draft.mcdDepth >= 5 ? 2 : this.draft.mcdDepth + 1; },
          },
          {
            label: '2단계 이하 자동 제외 폴더',
            value: (this.draft.mcdExclude ?? []).join(', '),
          },
        ];
      default:
        return [];
    }
  }

  /**
   * Handle key event. Returns `{ action: 'none' | 'save' | 'cancel', config? }`.
   */
  handleKey(ev) {
    if (!ev) return { action: 'none' };
    if (ev.key === 'escape') return { action: 'cancel' };
    const cmdLetter = resolveCommandLetter(ev, { allowAllCtrl: true });
    if (cmdLetter === 's' || ev.key === 'f2') {
      return { action: 'save', config: this.draft };
    }
    if (cmdLetter === 'q' || ev.key === 'f12') {
      return { action: 'cancel' };
    }
    if (ev.key === 'tab' || ev.key === 'left' || ev.key === 'right') {
      this.focusPane = this.focusPane === 'categories' ? 'items' : 'categories';
      return { action: 'none' };
    }
    if (this.focusPane === 'categories') {
      if (ev.key === 'up') {
        this.categoryIndex = (this.categoryIndex - 1 + SETUP_CATEGORIES.length) % SETUP_CATEGORIES.length;
        this.itemIndex = 0;
      } else if (ev.key === 'down') {
        this.categoryIndex = (this.categoryIndex + 1) % SETUP_CATEGORIES.length;
        this.itemIndex = 0;
      } else if (ev.key === 'enter') {
        this.focusPane = 'items';
      }
      return { action: 'none' };
    }
    const items = this.getItemsForCategory();
    if (ev.key === 'up' && items.length) {
      this.itemIndex = (this.itemIndex - 1 + items.length) % items.length;
    } else if (ev.key === 'down' && items.length) {
      this.itemIndex = (this.itemIndex + 1) % items.length;
    } else if ((ev.key === 'enter' || ev.key === 'space') && items[this.itemIndex]?.toggle) {
      items[this.itemIndex].toggle();
    }
    return { action: 'none' };
  }
}

export function renderSetupView(buffer, setup, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const box = getBoxChars('single', ascii);
  const bgStyle = { fg: theme.text, bg: theme.background };
  buffer.fillRect(0, 0, width, height, bgStyle);

  // Header
  const headerStyle = { fg: theme.headerFg, bg: theme.headerBg, bold: true };
  buffer.fillRect(0, 0, width, 1, headerStyle);
  buffer.drawText(0, 0, ' MSET · MDIR 상세 셋업 (Shift/Alt/Ctrl+S · F2 저장 · Esc 취소)', headerStyle, width);

  const bodyTop = 1;
  const bodyH = Math.max(3, height - 2);
  const catW = Math.min(24, Math.max(16, Math.floor(width * 0.28)));
  const itemX = catW + 1;
  const itemW = Math.max(10, width - itemX);

  // Categories pane
  for (let i = 0; i < SETUP_CATEGORIES.length && i < bodyH; i++) {
    const cat = SETUP_CATEGORIES[i];
    const y = bodyTop + i;
    const isSel = i === setup.categoryIndex;
    const st = isSel
      ? (setup.focusPane === 'categories'
        ? { fg: theme.cursorFg, bg: theme.cursorBg, bold: true, inverse: Boolean(noColor) }
        : { fg: theme.selection, bg: theme.background, bold: true })
      : { fg: theme.text, bg: theme.background };
    if (isSel && setup.focusPane === 'categories') buffer.fillRect(0, y, catW, 1, st);
    buffer.drawText(1, y, fitText(`${i + 1}. ${cat.label}`, catW - 2).text, st, catW - 2);
  }

  buffer.drawVLine(catW, bodyTop, bodyH, { fg: theme.separator, bg: theme.background }, box.v);

  // Items pane
  const items = setup.getItemsForCategory();
  for (let i = 0; i < items.length && i * 2 + 1 < bodyH; i++) {
    const item = items[i];
    const y = bodyTop + i * 2;
    const isSel = setup.focusPane === 'items' && i === setup.itemIndex;
    const labelSt = isSel
      ? { fg: theme.cursorFg, bg: theme.cursorBg, bold: true, inverse: Boolean(noColor) }
      : { fg: theme.directory, bg: theme.background, bold: true };
    const valSt = { fg: theme.selection, bg: theme.background };
    if (isSel) buffer.fillRect(itemX, y, itemW, 1, labelSt);
    buffer.drawText(itemX + 1, y, fitText(item.label, itemW - 2).text, labelSt, itemW - 2);
    if (item.value) {
      buffer.drawText(itemX + 3, y + 1, fitText(item.value, itemW - 4).text, valSt, itemW - 4);
    }
  }

  // Footer
  const footerStyle = { fg: theme.footerFg, bg: theme.footerBg };
  buffer.fillRect(0, height - 1, width, 1, footerStyle);
  buffer.drawText(0, height - 1, fitText(' ↑↓ 선택  Tab/←→ 영역 전환  Enter/Space 값 변경  Shift+S/F2 저장  Esc 취소', width).text, footerStyle, width);
}
