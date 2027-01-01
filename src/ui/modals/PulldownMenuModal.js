import { displayWidth, fitText } from '../layout.js';

const noTarget = '선택된 대상이 없습니다.';
const needsEntry = '파일 또는 폴더를 선택한 뒤 사용할 수 있습니다.';
const needsFile = '파일 항목을 선택한 뒤 사용할 수 있습니다.';

function menuItem(type, label, shortcut, {
  disabled = false,
  disabledReason,
  enTitle = '',
  hotkeyChar = '',
  description = '',
  action = { type },
} = {}) {
  const item = {
    id: type,
    label,
    shortcut,
    enTitle,
    hotkeyChar,
    description,
    action,
  };
  return disabled ? { ...item, disabled: true, disabledReason } : item;
}

function workspaceItem(slot, label, shortcut, { enTitle = '', description = '' } = {}) {
  return {
    id: `workspace-slot-${slot}`,
    label,
    shortcut,
    enTitle,
    hotkeyChar: '',
    description,
    action: { type: 'workspace-slot', slot },
  };
}

export function buildPulldownCategories(context = {}) {
  const { hasTarget, hasSelectableCursor, isFileCursor, hasClipboard, hasSearchBuffer,
    showHidden, columns, scheme } = context;
  const archive = scheme === 'archive';

  return [
    { id: 'file', label: '파일', items: [
      menuItem('open', '열기 / 실행 (Open)', 'Enter', {
        enTitle: 'Open',
        description: '현재 커서의 폴더로 들어가거나, 압축 파일 내부를 열거나, 실행 가능한 파일을 엽니다.',
      }),
      menuItem('view', '보기 (Preview)', 'F3 / Any+P', {
        disabled: !isFileCursor,
        disabledReason: needsFile,
        enTitle: 'Preview',
        hotkeyChar: 'P',
        description: '선택한 파일을 내장 뷰어(텍스트/16진수)로 읽기 전용으로 봅니다.',
      }),
      menuItem('edit', '편집 (Edit)', 'F4 / Any+E', {
        disabled: !isFileCursor || archive,
        disabledReason: archive ? '압축 파일 내부에서는 편집할 수 없습니다.' : needsFile,
        enTitle: 'Edit',
        hotkeyChar: 'E',
        description: '선택한 파일을 내장 에디터 또는 설정된 외부 에디터로 열어 편집합니다.',
      }),
      { separator: true },
      menuItem('copy', '복사 (Copy)...', 'F5 / Any+Y', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Copy',
        hotkeyChar: 'Y',
        description: '선택한 파일이나 폴더를 지정한 대상 경로로 복사합니다.',
      }),
      menuItem('move', '이동 (Move)...', 'F6 / Any+M', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Move',
        hotkeyChar: 'M',
        description: '선택한 파일이나 폴더를 지정한 대상 경로로 이동합니다.',
      }),
      menuItem('rename', '이름 변경 (Rename)...', 'F2 / Any+R', {
        disabled: !hasSelectableCursor,
        disabledReason: needsEntry,
        enTitle: 'Rename',
        hotkeyChar: 'R',
        description: '현재 커서의 파일 또는 폴더 이름을 변경합니다.',
      }),
      menuItem('mkdir', '폴더 생성 (Make Dir)...', 'F7 / Any+K', {
        enTitle: 'Make Directory',
        hotkeyChar: 'K',
        description: '현재 경로에 새 폴더를 만듭니다.',
      }),
      menuItem('delete', '삭제 (Delete)...', 'F8 / Del', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Delete',
        description: '선택한 파일이나 폴더를 확인 후 삭제합니다.',
      }),
      { separator: true },
      menuItem('clipboard-copy', '클립보드 복사 (Copy)', 'Any+C / Ctrl+Ins', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Clipboard Copy',
        hotkeyChar: 'C',
        description: '선택한 항목을 내부 클립보드에 복사 모드로 등록합니다. 다른 폴더에서 붙여넣기(Any+V)할 수 있습니다.',
      }),
      menuItem('clipboard-cut', '클립보드 잘라내기 (Cut)', 'Any+X / Shift+Del', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Clipboard Cut',
        hotkeyChar: 'X',
        description: '선택한 항목을 내부 클립보드에 이동(잘라내기) 모드로 등록합니다.',
      }),
      menuItem('clipboard-paste', '클립보드 붙여넣기 (Paste)', 'Any+V / Shift+Ins', {
        disabled: !hasClipboard,
        disabledReason: '클립보드가 비어 있습니다.',
        enTitle: 'Clipboard Paste',
        hotkeyChar: 'V',
        description: '클립보드에 복사하거나 잘라낸 파일·폴더를 현재 폴더에 붙여넣습니다.',
      }),
      { separator: true },
      menuItem('attributes', '속성 / 정보 (Info)...', 'Any+I', {
        disabled: !hasSelectableCursor,
        disabledReason: needsEntry,
        enTitle: 'File Info',
        hotkeyChar: 'I',
        description: '선택한 항목의 크기, 수정 시각, 권한, 심볼릭 링크 대상 등 상세 정보를 확인합니다.',
      }),
    ] },
    { id: 'select', label: '선택', items: [
      menuItem('toggle-selection', '현재 항목 선택/해제', 'Space / Ins', {
        disabled: !hasSelectableCursor,
        disabledReason: '선택할 수 있는 항목이 아닙니다.',
        enTitle: 'Toggle Selection',
        description: '현재 커서의 항목을 선택하거나 선택 해제하고 다음 항목으로 이동합니다.',
      }),
      menuItem('invert-selection', '선택 반전', '*', {
        enTitle: 'Invert Selection',
        description: '선택된 항목과 선택되지 않은 항목의 선택 상태를 서로 뒤바꿉니다. (+의 디렉터리 포함 옵션을 따릅니다.)',
      }),
      menuItem('invert-selection-all', '전체 선택 반전 (디렉터리 포함)', '=', {
        action: { type: 'invert-selection', includeDirs: true },
        enTitle: 'Invert All (with Dirs)',
        description: '+의 디렉터리 포함 옵션과 무관하게 디렉터리를 포함한 모든 항목의 선택 상태를 반전합니다.',
      }),
      { separator: true },
      menuItem('select-pattern', '패턴으로 선택...', '+', {
        enTitle: 'Select Pattern',
        description: '와일드카드 패턴(예: *.js, test*)에 일치하는 항목을 선택합니다. 디렉터리 포함 여부를 대화상자에서 고를 수 있습니다.',
      }),
      menuItem('deselect-pattern', '패턴으로 선택 해제...', '-', {
        enTitle: 'Deselect Pattern',
        description: '와일드카드 패턴에 일치하는 항목의 선택을 해제합니다.',
      }),
      { separator: true },
      menuItem('find', '파일명 찾기 (Find)...', 'Any+F / /', {
        enTitle: 'Find',
        hotkeyChar: 'F',
        description: '현재 폴더와 하위 폴더에서 와일드카드 또는 키워드로 파일을 검색합니다.',
      }),
      menuItem('prev-match', '이전 검색 일치', '[', {
        disabled: !hasSearchBuffer,
        disabledReason: '진행 중인 검색어가 없습니다.',
        enTitle: 'Previous Match',
        description: '진행 중인 빠른 검색어와 일치하는 이전 항목으로 커서를 이동합니다. ([ / {)',
      }),
      menuItem('next-match', '다음 검색 일치', ']', {
        disabled: !hasSearchBuffer,
        disabledReason: '진행 중인 검색어가 없습니다.',
        enTitle: 'Next Match',
        description: '진행 중인 빠른 검색어와 일치하는 다음 항목으로 커서를 이동합니다. (] / })',
      }),
    ] },
    { id: 'nav', label: '탐색', items: [
      menuItem('parent', '상위 폴더로 이동', 'Bksp', {
        enTitle: 'Parent Directory',
        description: '현재 폴더의 상위 디렉터리로 이동합니다.',
      }),
      menuItem('root', '루트 폴더로 이동', '\\', {
        enTitle: 'Root Directory',
        description: '현재 드라이브 또는 파일시스템의 최상위 루트 폴더로 이동합니다.',
      }),
      menuItem('start-dir', '시작 폴더로 이동', '.', {
        enTitle: 'Launch Directory',
        description: 'Mdir를 처음 실행했던 시작 디렉터리로 돌아갑니다.',
      }),
      menuItem('history-back', '이전 방문 폴더로 뒤로', '< / Alt/Ctrl+←', {
        enTitle: 'History Back',
        description: '방문 기록에서 직전에 머물렀던 폴더로 뒤로 이동합니다.',
      }),
      menuItem('history-forward', '다음 방문 폴더로 앞으로', '> / Alt/Ctrl+→', {
        enTitle: 'History Forward',
        description: '뒤로 이동한 방문 기록에서 다시 앞으로 이동합니다.',
      }),
      { separator: true },
      menuItem('dir-picker', '경로 직접 이동 (Go)...', 'Any+G', {
        enTitle: 'Go to Path',
        hotkeyChar: 'G',
        description: '경로 입력 대화상자를 열어 원하는 디렉터리로 직접 이동합니다.',
      }),
      menuItem('drive-menu', '드라이브 선택 (Drive)...', 'Any+D', {
        enTitle: 'Drive',
        hotkeyChar: 'D',
        description: '사용 가능한 로컬 드라이브 목록을 열고 다른 드라이브로 전환합니다.',
      }),
      menuItem('history', '명령 히스토리 (History)...', 'Any+H', {
        enTitle: 'History',
        hotkeyChar: 'H',
        description: '셸 명령 히스토리 목록을 열어 선택한 명령을 명령줄에 채웁니다. 명령어 입력 모드에서도 Alt+H로 열 수 있습니다.',
      }),
      { separator: true },
      menuItem('mcd', 'MCD 공간 지도 (Tree)', 'F10 / Any+T', {
        enTitle: 'Tree (MCD)',
        hotkeyChar: 'T',
        description: 'MdirNEO Change Directory 2D 트리 지도를 열어 폴더 구조를 탐색합니다.',
      }),
      menuItem('bookmarks', '북마크 (Bookmarks)...', 'F11 / Any+B', {
        enTitle: 'Bookmarks',
        hotkeyChar: 'B',
        description: '1~7번 북마크 작업공간을 열거나 현재 경로를 북마크로 등록·관리합니다.',
      }),
      menuItem('sftp', '네트워크 원격 연결 (Network)...', 'Any+N', {
        enTitle: 'Network Connect',
        hotkeyChar: 'N',
        description: '원격 네트워크 서버(현재 SFTP 지원, 추후 FTP·NFS·SMB 지원 예정)에 접속해 로컬처럼 파일을 탐색하고 전송합니다.',
      }),
      { separator: true },
      workspaceItem('~', '임시 슬롯 (~) 전환', '~', {
        enTitle: 'Home Slot (~)',
        description: '임시/홈 작업공간 슬롯(~)으로 전환합니다. 다시 누르면 홈 경로로 돌아갑니다.',
      }),
      workspaceItem('9', '압축 슬롯 (9) 전환', 'Any+9', {
        enTitle: 'Archive Slot (9)',
        description: '압축 파일 전용 작업공간 슬롯(9)으로 전환합니다.',
      }),
      workspaceItem('0', '네트워크 슬롯 (0) 전환', 'Any+0', {
        enTitle: 'Network Slot (0)',
        description: '네트워크 원격 작업공간 슬롯(0)으로 전환합니다.',
      }),
    ] },
    { id: 'view', label: '보기', items: [
      menuItem('sort-menu', '정렬 기준 (Sort)...', 'Any+S', {
        enTitle: 'Sort',
        hotkeyChar: 'S',
        description: '이름, 확장자, 크기, 수정일시 등 파일 목록 정렬 기준과 순서를 변경합니다.',
      }),
      menuItem('columns-cycle', `단수 순환 (Width) [${columns ? `${columns}단` : '자동'}]`, 'Any+W', {
        enTitle: 'Column Width',
        hotkeyChar: 'W',
        description: '파일 목록의 열 단수를 자동 및 1~6단 사이에서 순환 전환합니다.',
      }),
      menuItem('toggle-hidden', `숨김 파일 표시 [${showHidden ? '켜짐' : '꺼짐'}]`, 'Any+Z', {
        enTitle: 'Toggle Hidden',
        hotkeyChar: 'Z',
        description: '숨김 파일 및 시스템 항목 표시 여부를 켜거나 끕니다.',
      }),
      { separator: true },
      menuItem('force-redraw', '화면 새로고침', '', {
        enTitle: 'Redraw Screen',
        description: '터미널 화면 전체를 강제로 다시 그립니다.',
      }),
    ] },
    { id: 'tools', label: '도구', items: [
      menuItem('archive-menu', '압축 / 해제 (Archive)...', 'Any+A', {
        enTitle: 'Archive',
        hotkeyChar: 'A',
        description: '선택한 파일·폴더를 압축하거나 압축 파일을 원하는 경로에 해제합니다.',
      }),
      menuItem('link-menu', '링크 만들기 / 수정 (Link)...', 'Any+L', {
        disabled: archive || scheme === 'sftp',
        disabledReason: archive ? '압축 파일 내부에서는 링크를 만들 수 없습니다.' : 'SFTP 원격 경로에서는 아직 링크 기능을 지원하지 않습니다.',
        enTitle: 'Link',
        hotkeyChar: 'L',
        description: '심볼릭 링크·하드 링크·정션을 생성하거나 기존 링크의 대상을 수정합니다.',
      }),
      { separator: true },
      menuItem('toggle-cmdline', '명령줄 입력 모드', 'Tab', {
        enTitle: 'Command Line',
        description: '하단 셸 명령줄 입력 모드로 전환합니다. Tab으로 입력 내용을 유지한 채 파일 목록과 오갈 수 있고, Esc로 내용을 지우고 빠져나갑니다. "로 파일명 새 명령 입력, ,로 파일명 삽입이 가능합니다.',
      }),
      menuItem('cmdline-filename', '파일명으로 새 명령 입력', '"', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'New Command with Filename',
        description: '기존 명령줄 내용을 모두 지우고 선택된 파일 이름으로 새 명령어 입력 모드로 전환합니다.',
      }),
      menuItem('insert-filename', '파일명 명령줄 삽입', ', / Any+Enter', {
        disabled: !hasTarget,
        disabledReason: noTarget,
        enTitle: 'Insert Filename',
        description: '현재 커서 또는 선택된 파일 이름을 명령줄 커서 위치에 삽입하고 명령어 입력 모드로 전환합니다.',
      }),
      menuItem('job-menu', '내 작업 템플릿 (Job)...', 'Any+J', {
        enTitle: 'My Job Templates',
        hotkeyChar: 'J',
        description: '자주 쓰는 명령 템플릿을 폴더별로 관리하고, {{file}}/{{files}}/{{dir}} 치환으로 바로 실행하거나 명령줄로 불러 편집·저장합니다.',
      }),
    ] },
    { id: 'system', label: '시스템', items: [
      menuItem('setup', '환경 설정 (Options)...', 'Any+O', {
        enTitle: 'Options',
        hotkeyChar: 'O',
        description: '테마, 에디터, 정렬, 단축키, MCD 옵션 등 전체 환경 설정 화면을 엽니다.',
      }),
      menuItem('help', '도움말 (Help)...', 'F1 / ?', {
        enTitle: 'Help',
        description: 'Mdir 도움말 안내를 표시합니다. 풀다운 메뉴에서 F1을 누르면 각 항목의 상세 설명을 볼 수 있습니다.',
      }),
      { separator: true },
      menuItem('quit', '종료 (Quit)', 'F12 / Any+Q', {
        enTitle: 'Quit',
        hotkeyChar: 'Q',
        description: 'Mdir NEO를 종료하고 현재 작업 경로를 셸로 반환합니다.',
      }),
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
      menuItem('mcd-open', '현재 폴더로 이동 (Open)', 'Enter', {
        enTitle: 'Open Directory',
        description: '현재 커서가 위치한 폴더로 이동하고 파일 목록 화면으로 돌아갑니다.',
      }),
      menuItem('mcd-size', '현재 폴더 크기 계산', 'F3', {
        disabled: isEllipsis || isSftp,
        disabledReason: isSftp ? sftpReason : ellipsisReason,
        enTitle: 'Directory Size',
        description: '현재 폴더 직속 파일들의 크기와 개수를 계산해 상태 표시줄에 표시합니다.',
      }),
      menuItem('mcd-size-recursive', '하위 포함 전체 크기', 'Any+F3', {
        disabled: isEllipsis || isSftp,
        disabledReason: isSftp ? sftpReason : ellipsisReason,
        enTitle: 'Recursive Size',
        description: '하위 폴더를 모두 포함한 전체 용량과 파일·폴더 수를 계산합니다.',
      }),
      { separator: true },
      menuItem('mcd-copy', '폴더 복사 (Copy)...', 'F5', {
        disabled: noModDir,
        disabledReason: noModReason,
        enTitle: 'Copy',
        description: '현재 선택한 폴더를 다른 경로로 복사합니다.',
      }),
      menuItem('mcd-move', '폴더 이동 (Move)...', 'F6', {
        disabled: noModDir,
        disabledReason: noModReason,
        enTitle: 'Move',
        description: '현재 선택한 폴더를 다른 경로로 이동합니다.',
      }),
      menuItem('mcd-rename', '폴더 이름 변경 (Rename)...', 'F2', {
        disabled: noModDir,
        disabledReason: noModReason,
        enTitle: 'Rename',
        description: '현재 선택한 폴더의 이름을 변경합니다.',
      }),
      menuItem('mcd-mkdir', '새 하위 폴더 (Make Dir)...', 'F7 / Ins / Any+K', {
        disabled: isEllipsis || isSftp,
        disabledReason: isSftp ? sftpReason : ellipsisReason,
        enTitle: 'Make Directory',
        hotkeyChar: 'K',
        description: '현재 폴더 아래에 새로운 하위 폴더를 생성합니다.',
      }),
      menuItem('mcd-delete', '폴더 삭제 (Delete)...', 'F8 / Del', {
        disabled: noModDir,
        disabledReason: noModReason,
        enTitle: 'Delete',
        description: '현재 선택한 폴더를 확인 후 삭제합니다.',
      }),
    ] },
    { id: 'tree', label: '트리', items: [
      menuItem('mcd-toggle-expand', '하위 폴더 열기/접기 토글', 'F4', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Toggle Branch',
        description: '현재 폴더의 하위 트리를 펼치거나 접습니다.',
      }),
      menuItem('mcd-expand', '하위 폴더 펼치기', '+', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Expand Branch',
        description: '접혀 있거나 생략(...)된 하위 폴더를 트리 화면에 펼칩니다.',
      }),
      menuItem('mcd-collapse', '하위 폴더 접기', '-', {
        disabled: noTreeOp || isEllipsis,
        disabledReason: isEllipsis ? ellipsisReason : treeReason,
        enTitle: 'Collapse Branch',
        description: '현재 폴더의 하위 트리를 접어 화면을 간결하게 표시합니다.',
      }),
      { separator: true },
      menuItem('mcd-toggle-hidden', `숨김/시스템 폴더 [${showHidden ? '켜짐' : '꺼짐'}]`, 'Any+Z', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Toggle Hidden',
        hotkeyChar: 'Z',
        description: '숨김 및 시스템 폴더 표시 여부를 전환합니다(파일 목록 설정과 즉시 동기화됩니다).',
      }),
      menuItem('mcd-rescan', '디스크 재스캔 (Rescan)', 'Any+R', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Rescan',
        hotkeyChar: 'R',
        description: '현재 드라이브의 디렉터리 트리를 디스크에서 다시 스캔해 갱신합니다.',
      }),
    ] },
    { id: 'nav', label: '이동', items: [
      menuItem('mcd-drive', '드라이브 선택 (Drive)...', 'Any+D', {
        enTitle: 'Drive',
        hotkeyChar: 'D',
        description: '다른 드라이브를 선택해 해당 드라이브의 MCD 지도를 엽니다.',
      }),
      menuItem('mcd-bookmark', '북마크 (Bookmarks)...', 'F11 / Any+B', {
        enTitle: 'Bookmarks',
        hotkeyChar: 'B',
        description: '저장된 북마크 작업공간 경로로 바로 이동합니다.',
      }),
      { separator: true },
      menuItem('mcd-home', '맨 위로', 'Home', {
        enTitle: 'Home',
        description: '현재 깊이(열)의 맨 첫 번째 폴더로 이동합니다.',
      }),
      menuItem('mcd-end', '맨 아래로', 'End', {
        enTitle: 'End',
        description: '현재 깊이(열)의 맨 마지막 폴더로 이동합니다.',
      }),
      menuItem('mcd-pageup', '이전 페이지', 'PgUp', {
        enTitle: 'Page Up',
        description: '같은 깊이에서 한 화면 위로 이동합니다.',
      }),
      menuItem('mcd-pagedown', '다음 페이지', 'PgDn', {
        enTitle: 'Page Down',
        description: '같은 깊이에서 한 화면 아래로 이동합니다.',
      }),
      { separator: true },
      menuItem('mcd-diag-up', '대각선 위쪽 이동', 'Any+↑', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Diagonal Up',
        description: '같은 열 바로 위 또는 화면 내 가장 가까운 우상단 폴더로 점프합니다.',
      }),
      menuItem('mcd-diag-right', '대각선 오른쪽 이동', 'Any+→', {
        disabled: noTreeOp,
        disabledReason: treeReason,
        enTitle: 'Diagonal Right',
        description: '오른쪽 깊이 열에서 현재 행과 가장 가까운 위쪽 폴더로 점프합니다.',
      }),
    ] },
    { id: 'system', label: '시스템', items: [
      menuItem('mcd-help', 'MCD 도움말 (Help)', 'F1', {
        enTitle: 'MCD Help',
        description: 'MCD 도움말 안내를 표시합니다.',
      }),
      { separator: true },
      menuItem('mcd-cancel', 'MCD 취소', 'F10 / Esc', {
        enTitle: 'Cancel MCD',
        description: 'MCD 화면을 닫고 원래 파일 목록으로 돌아갑니다.',
      }),
      menuItem('mcd-quit', '프로그램 종료 (Quit)', 'F12 / Any+Q', {
        enTitle: 'Quit',
        hotkeyChar: 'Q',
        description: 'Mdir NEO를 종료합니다.',
      }),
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
  if (key === 'f1' || key === '?') {
    const item = items[itemIndex];
    return item && !item.separator ? { type: 'help', item } : { type: 'noop' };
  }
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
    case 'home':
    case 'pageup':
      next = 0; break;
    case 'end':
    case 'pagedown':
      next = count - 1; break;
    default: return { type: 'noop' };
  }
  state.itemIndex = indices[next];
  return { type: 'update' };
}

function findLabelHotkeyIndex(text, hotkeyChar) {
  if (!hotkeyChar || hotkeyChar.length !== 1) return -1;
  // Prefer matching inside parenthetical English name "(Move)" / "(Make Dir)" when present.
  const parenStart = text.indexOf('(');
  const parenEnd = parenStart >= 0 ? text.indexOf(')', parenStart) : -1;
  if (parenStart >= 0 && parenEnd > parenStart) {
    const inner = text.slice(parenStart + 1, parenEnd);
    const upperIdx = inner.indexOf(hotkeyChar.toUpperCase());
    if (upperIdx >= 0) return parenStart + 1 + upperIdx;
    const lowerIdx = inner.toLowerCase().indexOf(hotkeyChar.toLowerCase());
    if (lowerIdx >= 0) return parenStart + 1 + lowerIdx;
  }
  const upperIdx = text.indexOf(hotkeyChar.toUpperCase());
  if (upperIdx >= 0) return upperIdx;
  return text.toLowerCase().indexOf(hotkeyChar.toLowerCase());
}

export function renderPulldownMenu(buffer, state, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const { categories, categoryIndex, itemIndex } = state;
  const menuBg = theme.functionKeyLabelBg ?? theme.footerBg ?? theme.modalBg;
  const menuFg = theme.functionKeyLabelFg ?? theme.footerFg ?? theme.modalFg;
  const menuBorder = theme.functionKeyLabelFg ?? theme.modalBorder;
  const fill = { fg: menuFg, bg: menuBg };
  const border = { fg: menuBorder, bg: menuBg };
  const sel = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };
  const disabled = { fg: theme.hidden ?? menuBorder, bg: menuBg, dim: true };
  const hotkeyNormal = { fg: theme.functionKeyNumFg ?? theme.footerHighlight ?? 'yellowBright', bg: menuBg, bold: true };
  const hotkeySel = { fg: 'red', bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };
  const hotkeyDisabled = { fg: theme.hidden ?? menuBorder, bg: menuBg, dim: true };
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
  const boxW = Math.min(60, width, Math.max(36, contentWidth + 6));
  const boxH = Math.min(Math.max(3, height - 1), items.length + 2);
  const bx = Math.max(0, Math.min(tabX, width - boxW));
  const by = 1;
  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: fill, borderStyle: border, ...boxOptions, shadow: true,
  });

  const listH = Math.max(1, boxH - 2);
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
    const hkStyle = selected ? hotkeySel : item.disabled ? hotkeyDisabled : hotkeyNormal;
    if (selected) buffer.fillRect(bx + 1, y, Math.max(0, boxW - 2), 1, sel);
    const shortcutWidth = displayWidth(item.shortcut);
    const showShortcut = shortcutWidth + 2 < rowWidth;
    const labelWidth = showShortcut ? rowWidth - shortcutWidth - 2 : rowWidth;
    const labelText = fitText(item.label, labelWidth).text;
    const hkIdx = findLabelHotkeyIndex(labelText, item.hotkeyChar);
    if (hkIdx >= 0) {
      let curX = bx + 2;
      let rem = labelWidth;
      const before = labelText.slice(0, hkIdx);
      if (before && rem > 0) {
        const used = buffer.drawText(curX, y, before, style, rem);
        curX += used;
        rem -= used;
      }
      if (rem > 0) {
        const used = buffer.drawText(curX, y, labelText[hkIdx], hkStyle, rem);
        curX += used;
        rem -= used;
      }
      const after = labelText.slice(hkIdx + 1);
      if (after && rem > 0) {
        buffer.drawText(curX, y, after, style, rem);
      }
    } else {
      buffer.drawText(bx + 2, y, labelText, style, labelWidth);
    }
    if (showShortcut) {
      buffer.drawText(bx + 2 + rowWidth - shortcutWidth, y, item.shortcut, style, shortcutWidth);
    }
  }
  return null;
}
