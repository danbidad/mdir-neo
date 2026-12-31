import { displayWidth, fitText } from '../layout.js';

const noTarget = '선택된 대상이 없습니다.';
const needsEntry = '파일 또는 폴더를 선택한 뒤 사용할 수 있습니다.';
const needsFile = '파일 항목을 선택한 뒤 사용할 수 있습니다.';

function menuItem(type, label, shortcut, disabled = false, disabledReason) {
  const item = { id: type, label, shortcut, action: { type } };
  return disabled ? { ...item, disabled: true, disabledReason } : item;
}

function workspaceItem(slot, label, shortcut) {
  return { id: `workspace-slot-${slot}`, label, shortcut, action: { type: 'workspace-slot', slot } };
}

export function buildPulldownCategories(context = {}) {
  const { hasTarget, hasSelectableCursor, isFileCursor, hasClipboard, hasSearchBuffer,
    showHidden, columns, scheme } = context;
  const archive = scheme === 'archive';

  return [
    { id: 'file', label: '파일', items: [
      menuItem('open', '열기 / 실행', 'Enter'),
      menuItem('view', '보기 (뷰어)', 'F3 / Any+P', !isFileCursor, needsFile),
      menuItem('edit', '편집 (에디터)', 'F4 / Any+E', !isFileCursor || archive,
        archive ? '압축 파일 내부에서는 편집할 수 없습니다.' : needsFile),
      { separator: true },
      menuItem('copy', '복사...', 'F5', !hasTarget, noTarget),
      menuItem('move', '이동...', 'F6 / Any+M', !hasTarget, noTarget),
      menuItem('rename', '이름 변경...', 'F2 / Any+R', !hasSelectableCursor, needsEntry),
      menuItem('mkdir', '폴더 생성...', 'F7 / Any+K'),
      menuItem('delete', '삭제...', 'F8 / Del', !hasTarget, noTarget),
      { separator: true },
      menuItem('clipboard-copy', '클립보드 복사', 'Any+C / Ctrl+Ins', !hasTarget, noTarget),
      menuItem('clipboard-cut', '클립보드 잘라내기', 'Any+X / Shift+Del', !hasTarget, noTarget),
      menuItem('clipboard-paste', '클립보드 붙여넣기', 'Any+V / Shift+Ins', !hasClipboard, '클립보드가 비어 있습니다.'),
      { separator: true },
      menuItem('attributes', '속성 / 정보...', 'Any+I', !hasSelectableCursor, needsEntry),
      menuItem('insert-filename', '파일명 명령줄 삽입', ',', !hasTarget, noTarget),
    ] },
    { id: 'select', label: '선택', items: [
      menuItem('toggle-selection', '현재 항목 선택/해제', 'Space / Ins', !hasSelectableCursor, '선택할 수 있는 항목이 아닙니다.'),
      menuItem('toggle-all', '전체 선택 / 해제', 'Any+U'),
      menuItem('invert-selection', '선택 반전', '* / ='),
      menuItem('select-same-ext', '같은 확장자 선택', '-', !isFileCursor, '파일 항목 위에서 사용할 수 있습니다.'),
      { separator: true },
      menuItem('select-pattern', '패턴으로 선택...', '+'),
      menuItem('deselect-pattern', '패턴으로 선택 해제...', '-'),
      { separator: true },
      menuItem('find', '파일명 찾기...', 'Any+F / /'),
      menuItem('next-match', '다음 검색 일치', '] / }', !hasSearchBuffer, '진행 중인 검색어가 없습니다.'),
    ] },
    { id: 'nav', label: '탐색', items: [
      menuItem('parent', '상위 폴더로 이동', 'Bksp'),
      menuItem('root', '루트 폴더로 이동', '\\'),
      menuItem('start-dir', '시작 폴더로 이동', '.'),
      menuItem('dir-picker', '경로 직접 이동...', 'Any+G'),
      menuItem('drive-menu', '드라이브 선택...', 'Any+D'),
      menuItem('history', '방문 히스토리...', 'Any+H'),
      { separator: true },
      menuItem('mcd', 'MCD 공간 지도', 'F10 / Any+T'),
      menuItem('bookmarks', '북마크...', 'F11 / Any+B'),
      menuItem('sftp', 'SFTP 원격 연결...', 'Any+N'),
      { separator: true },
      workspaceItem('~', '임시 슬롯 (~) 전환', '~'),
      workspaceItem('9', '압축 슬롯 (9) 전환', 'Any+9'),
      workspaceItem('0', 'SFTP 슬롯 (0) 전환', 'Any+0'),
    ] },
    { id: 'view', label: '보기', items: [
      menuItem('sort-menu', '정렬 기준 메뉴...', 'Any+S'),
      menuItem('columns-cycle', `단수 순환 [${columns ? `${columns}단` : '자동'}]`, 'Any+W'),
      menuItem('toggle-hidden', `숨김 파일 표시 [${showHidden ? '켜짐' : '꺼짐'}]`, 'Any+Z'),
      { separator: true },
      menuItem('force-redraw', '화면 새로고침', ''),
    ] },
    { id: 'tools', label: '도구', items: [
      menuItem('archive-menu', '압축 / 해제 메뉴...', 'Any+A'),
      menuItem('link-menu', '링크 만들기 / 수정...', 'Shift+L', archive || scheme === 'sftp',
        archive ? '압축 파일 내부에서는 링크를 만들 수 없습니다.' : 'SFTP 원격 경로에서는 아직 링크 기능을 지원하지 않습니다.'),
      { separator: true },
      menuItem('toggle-cmdline', '명령줄 포커스 전환', 'Tab'),
      menuItem('job-menu', 'Job 메뉴...', 'Any+J'),
      menuItem('my-menu', 'mY 사용자 메뉴...', 'Any+Y'),
    ] },
    { id: 'system', label: '시스템', items: [
      menuItem('setup', '환경 설정 (Setup)...', 'Any+O'),
      menuItem('help', '단축키 도움말...', 'F1 / ?'),
      { separator: true },
      menuItem('quit', '종료', 'F12 / Any+Q'),
    ] },
  ];
}

function selectCategory(state, categoryIndex) {
  state.categoryIndex = categoryIndex;
  state.itemIndex = state.categories[categoryIndex]?.items.findIndex(item => !item.separator) ?? -1;
  state.scrollOffset = 0;
}

export function buildMcdPulldownCategories(context = {}) {
  const { isRoot = false, isEllipsis = false, isSftp = false, showHidden = false, isMiller = false } = context;
  const rootReason = '루트 폴더에서는 사용할 수 없습니다.';
  const ellipsisReason = '폴더를 선택한 뒤 사용할 수 있습니다.';
  const sftpReason = 'SFTP에서는 파일 목록에서 사용해 주세요.';
  const noModDir = isRoot || isEllipsis || isSftp;
  const noModReason = isSftp ? sftpReason : (isEllipsis ? ellipsisReason : rootReason);
  const noTreeOp = isMiller || isSftp;
  const treeReason = '공간 지도 화면에서 사용할 수 있습니다.';

  return [
    { id: 'folder', label: '폴더', items: [
      menuItem('mcd-open', '현재 폴더로 이동', 'Enter'),
      menuItem('mcd-size', '현재 폴더 크기 계산', 'F3', isEllipsis || isSftp, isSftp ? sftpReason : ellipsisReason),
      menuItem('mcd-size-recursive', '하위 포함 전체 크기', 'Any+F3', isEllipsis || isSftp, isSftp ? sftpReason : ellipsisReason),
      { separator: true },
      menuItem('mcd-copy', '폴더 복사...', 'F5', noModDir, noModReason),
      menuItem('mcd-move', '폴더 이동...', 'F6', noModDir, noModReason),
      menuItem('mcd-rename', '폴더 이름 변경...', 'F2', noModDir, noModReason),
      menuItem('mcd-mkdir', '새 하위 폴더...', 'F7 / Ins / Any+K', isEllipsis || isSftp, isSftp ? sftpReason : ellipsisReason),
      menuItem('mcd-delete', '폴더 삭제...', 'F8 / Del', noModDir, noModReason),
    ] },
    { id: 'tree', label: '트리', items: [
      menuItem('mcd-toggle-expand', '하위 폴더 열기/접기 토글', 'F4', noTreeOp, treeReason),
      menuItem('mcd-expand', '하위 폴더 펼치기', '+', noTreeOp, treeReason),
      menuItem('mcd-collapse', '하위 폴더 접기', '-', noTreeOp || isEllipsis, isEllipsis ? ellipsisReason : treeReason),
      { separator: true },
      menuItem('mcd-toggle-hidden', `숨김/시스템 폴더 [${showHidden ? '켜짐' : '꺼짐'}]`, 'Any+Z', noTreeOp, treeReason),
      menuItem('mcd-rescan', '디스크 재스캔', 'Any+R', noTreeOp, treeReason),
    ] },
    { id: 'nav', label: '이동', items: [
      menuItem('mcd-drive', '드라이브 선택...', 'Any+D'),
      menuItem('mcd-bookmark', '북마크...', 'F11 / Any+B'),
      { separator: true },
      menuItem('mcd-home', '맨 위로', 'Home'),
      menuItem('mcd-end', '맨 아래로', 'End'),
      menuItem('mcd-pageup', '이전 페이지', 'PgUp'),
      menuItem('mcd-pagedown', '다음 페이지', 'PgDn'),
      { separator: true },
      menuItem('mcd-diag-up', '대각선 위쪽 이동', 'Any+↑', noTreeOp, treeReason),
      menuItem('mcd-diag-right', '대각선 오른쪽 이동', 'Any+→', noTreeOp, treeReason),
    ] },
    { id: 'system', label: '시스템', items: [
      menuItem('mcd-help', 'MCD 단축키 도움말', 'F1'),
      { separator: true },
      menuItem('mcd-cancel', 'MCD 취소', 'F10 / Esc'),
      menuItem('mcd-quit', '프로그램 종료', 'F12 / Any+Q'),
    ] },
  ];
}

export function createPulldownMenuState(categories, { categoryIndex = 0 } = {}) {
  const state = { type: 'pulldown', categories };
  selectCategory(state, categoryIndex);
  return state;
}

export function handlePulldownMenuKey(state, ev) {
  const { key, shift, ctrl, alt } = ev;
  if (key === 'escape' || key === 'f9') return { type: 'close' };

  const { categories, categoryIndex, itemIndex } = state;
  if (!categories.length) return { type: 'noop' };
  if (key === 'left' || key === 'right' || key === 'tab') {
    const step = key === 'left' || (key === 'tab' && shift) ? -1 : 1;
    selectCategory(state, (categoryIndex + step + categories.length) % categories.length);
    return { type: 'update' };
  }
  if (!ctrl && !alt && !shift && /^[1-9]$/.test(key) && Number(key) <= categories.length) {
    selectCategory(state, Number(key) - 1);
    return { type: 'update' };
  }

  const items = categories[categoryIndex]?.items ?? [];
  if (key === 'enter' || key === 'space') {
    const item = items[itemIndex];
    return item && !item.separator ? { type: 'select', item } : { type: 'noop' };
  }

  const indices = [];
  items.forEach((item, index) => { if (!item.separator) indices.push(index); });
  const count = indices.length;
  if (!count) return { type: 'noop' };
  const current = indices.indexOf(itemIndex);
  let next;
  switch (key) {
    case 'up': next = (current + count - 1) % count; break;
    case 'down': next = (current + 1) % count; break;
    case 'home': next = 0; break;
    case 'end': next = count - 1; break;
    case 'pageup': next = Math.max(0, current - 5); break;
    case 'pagedown': next = Math.min(count - 1, current + 5); break;
    default: return { type: 'noop' };
  }
  state.itemIndex = indices[next];
  return { type: 'update' };
}

export function renderPulldownMenu(buffer, state, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const { categories, categoryIndex, itemIndex } = state;
  const fill = { fg: theme.modalFg, bg: theme.modalBg };
  const border = { fg: theme.modalBorder, bg: theme.modalBg };
  const sel = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };
  const disabled = { fg: theme.hidden ?? theme.modalBorder, bg: theme.modalBg, dim: true };
  const boxOptions = { boxType: 'single', ascii };
  buffer.fillRect(0, 0, width, 1, fill);

  const active = categories[categoryIndex];
  if (!active || width <= 0 || height <= 0) return null;
  const numbered = categories.map((category, index) => ` ${index + 1}:${category.label} `);
  const tabs = numbered.reduce((sum, tab) => sum + displayWidth(tab), 0) <= width
    ? numbered : categories.map(category => ` ${category.label} `);
  const tabWidths = tabs.map(displayWidth);
  let first = categoryIndex;
  let visibleWidth = tabWidths[categoryIndex];
  while (first > 0 && visibleWidth + tabWidths[first - 1] <= width) {
    visibleWidth += tabWidths[--first];
  }
  let x = 0;
  let tabX = 0;
  for (let index = first; index < tabs.length && x < width; index += 1) {
    if (index === categoryIndex) {
      tabX = x;
      buffer.fillRect(x, 0, Math.min(tabWidths[index], width - x), 1, sel);
    }
    buffer.drawText(x, 0, tabs[index], index === categoryIndex ? sel : fill, width - x);
    x += tabWidths[index];
  }

  const { items } = active;
  const contentWidth = items.reduce((max, item) => item.separator ? max :
    Math.max(max, displayWidth(item.label) + 2 + displayWidth(item.shortcut)), 0);
  const boxW = Math.min(50, width, Math.max(30, contentWidth + 6));
  const boxH = Math.min(Math.max(5, height - 1), items.length + 4);
  const bx = Math.max(0, Math.min(tabX, width - boxW));
  const by = 1;
  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: fill, borderStyle: border, ...boxOptions, shadow: true,
  });

  const listH = Math.max(1, boxH - 4);
  const maxOffset = Math.max(0, items.length - listH);
  state.scrollOffset = Math.max(0, Math.min(maxOffset, itemIndex,
    Math.max(state.scrollOffset, itemIndex - listH + 1)));
  const rowWidth = Math.max(0, boxW - 4);
  for (let row = 0; row < listH; row += 1) {
    const index = state.scrollOffset + row;
    const item = items[index];
    if (!item) break;
    const y = by + 1 + row;
    if (item.separator) {
      buffer.drawBoxDivider(bx, y, boxW, border, boxOptions);
      continue;
    }
    const selected = index === itemIndex;
    const style = selected ? sel : item.disabled ? disabled : fill;
    if (selected) buffer.fillRect(bx + 1, y, Math.max(0, boxW - 2), 1, sel);
    const shortcutWidth = displayWidth(item.shortcut);
    const showShortcut = shortcutWidth + 2 < rowWidth;
    const labelWidth = showShortcut ? rowWidth - shortcutWidth - 2 : rowWidth;
    buffer.drawText(bx + 2, y, fitText(item.label, labelWidth).text, style, labelWidth);
    if (showShortcut) {
      buffer.drawText(bx + 2 + rowWidth - shortcutWidth, y, item.shortcut, style, shortcutWidth);
    }
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, border, boxOptions);
  const hint = fitText('←→ 메뉴  ↑↓ 이동  Enter 실행  Esc 닫기', rowWidth);
  buffer.drawText(bx + 2, by + boxH - 2, hint.text, { fg: theme.footerHighlight, bg: theme.modalBg }, rowWidth);
  return null;
}
