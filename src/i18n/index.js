export const SUPPORTED_LANGS = Object.freeze(['en', 'ko', 'ja', 'zh', 'es', 'fr', 'de']);
export const DEFAULT_LANG = 'en';

export function normalizeLang(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const base = value.trim().toLowerCase().split(/[._\-@]/)[0];
  return SUPPORTED_LANGS.includes(base) ? base : null;
}

export function detectSystemLocale({ env = process.env, fallbackLocale = null, useIntl = true } = {}) {
  const candidates = [
    env?.MDIR_LANG,
    env?.LC_ALL,
    env?.LC_MESSAGES,
    env?.LANG,
    fallbackLocale,
    useIntl
      ? (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().locale;
        } catch {
          return null;
        }
      })()
      : null,
  ];
  for (const candidate of candidates) {
    const lang = normalizeLang(candidate);
    if (lang) return lang;
  }
  return DEFAULT_LANG;
}

const HELP_TEXT = Object.freeze({
  en: `Usage:
  mm [path]                          Open file browser
  mm --mcd [path]                    Start in MCD spatial map (opens file list on select)
  mm --mcd-only [path]               Open MCD only, output/save selected path and exit (for cd)
  mm --install-shell                 Install m and mcd shell functions into your shell profile
  mm --uninstall-shell               Remove m and mcd shell functions from your shell profile
  mm --theme mdir|nc                 Set color theme (default: mdir)
  mm --color-mode auto|ansi16|vga    Set color mode (default: auto; VGA RGB on modern/Windows terminals, ansi16 fallback)
  mm --lang en|ko|ja|zh|es|fr|de     Set display language (default: auto-detect)
  mm --no-animation                  Disable open/close curtain and MCD scroll animations
  mm --print-cwd-file <path>         Write the final local directory path to a file on exit
  mm -- <path>                       Treat everything after -- as a literal path (for names starting with -)
  mm --help                          Show this help message
  mm --version                       Show version`,

  ko: `사용법:
  mm [경로]                          파일 목록 열기
  mm --mcd [경로]                    MCD 공간 지도부터 시작 (선택 시 파일 목록 열기)
  mm --mcd-only [경로]               MCD만 열어 폴더 선택 후 종료 (cd 역할)
  mm --install-shell                 현재 셸 프로필에 m·mcd 함수 등록
  mm --uninstall-shell               셸 프로필에서 m·mcd 함수 제거
  mm --theme mdir|nc                 테마 지정 (기본: mdir)
  mm --color-mode auto|ansi16|vga    색상 출력 모드 (기본: auto — 현대/Windows 터미널은 VGA RGB, 구형 터미널은 ansi16)
  mm --lang en|ko|ja|zh|es|fr|de     표시 언어 지정 (기본: 시스템 언어 자동 감지)
  mm --no-animation                  시작·종료 개폐 연출 및 MCD 스크롤 애니메이션 생략
  mm --print-cwd-file <경로>         종료 시 마지막 로컬 폴더 경로 기록
  mm -- <경로>                       -- 뒤를 옵션이 아닌 실제 경로로 취급 (-로 시작하는 이름 등)
  mm --help                          도움말 보기
  mm --version                       버전 확인`,

  ja: `使い方:
  mm [パス]                          ファイル一覧を開く
  mm --mcd [パス]                    MCD 空間マップから開始（選択するとファイル一覧へ）
  mm --mcd-only [パス]               MCD のみ開いて選択後に終了（cd 用）
  mm --install-shell                 シェルプロファイルに m・mcd 関数を登録
  mm --uninstall-shell               シェルプロファイルから m・mcd 関数を削除
  mm --theme mdir|nc                 カラーテーマを指定（既定: mdir）
  mm --color-mode auto|ansi16|vga    カラーモードを指定（既定: auto）
  mm --lang en|ko|ja|zh|es|fr|de     表示言語を指定（既定: 自動検出）
  mm --no-animation                  開閉演出および MCD スクロールアニメーションを無効化
  mm --print-cwd-file <パス>         終了時のローカルディレクトリをファイルに書き出す
  mm -- <パス>                       -- 以降をオプションではなくリテラルパスとして扱う
  mm --help                          このヘルプを表示
  mm --version                       バージョンを表示`,

  zh: `用法:
  mm [路径]                          打开文件列表
  mm --mcd [路径]                    从 MCD 空间地图启动（选择后打开文件列表）
  mm --mcd-only [路径]               仅打开 MCD，选择目录后直接退出（用于 cd）
  mm --install-shell                 将 m 和 mcd 函数安装到当前 Shell 配置
  mm --uninstall-shell               从当前 Shell 配置中移除 m 和 mcd 函数
  mm --theme mdir|nc                 设置配色主题（默认: mdir）
  mm --color-mode auto|ansi16|vga    设置颜色模式（默认: auto）
  mm --lang en|ko|ja|zh|es|fr|de     设置显示语言（默认: 自动检测）
  mm --no-animation                  禁用开合与 MCD 滚动动画
  mm --print-cwd-file <路径>         退出时将最终本地目录写入文件
  mm -- <路径>                       将 -- 之后的内容视为字面路径（支持以 - 开头的名称）
  mm --help                          显示帮助信息
  mm --version                       显示版本号`,

  es: `Uso:
  mm [ruta]                          Abrir el explorador de archivos
  mm --mcd [ruta]                    Iniciar en el mapa espacial MCD (abre la lista al elegir)
  mm --mcd-only [ruta]               Abrir solo MCD, devolver la ruta elegida y salir (para cd)
  mm --install-shell                 Instalar las funciones m y mcd en tu perfil de shell
  mm --uninstall-shell               Eliminar las funciones m y mcd de tu perfil de shell
  mm --theme mdir|nc                 Definir tema de color (por defecto: mdir)
  mm --color-mode auto|ansi16|vga    Definir modo de color (por defecto: auto)
  mm --lang en|ko|ja|zh|es|fr|de     Definir idioma (por defecto: detección automática)
  mm --no-animation                  Desactivar animaciones de apertura/cierre y scroll en MCD
  mm --print-cwd-file <ruta>         Escribir el directorio local final en un archivo al salir
  mm -- <ruta>                       Tratar lo que sigue a -- como ruta literal (nombres con -)
  mm --help                          Mostrar esta ayuda
  mm --version                       Mostrar versión`,

  fr: `Utilisation :
  mm [chemin]                        Ouvrir l'explorateur de fichiers
  mm --mcd [chemin]                  Démarrer sur la carte spatiale MCD (ouvre la liste au choix)
  mm --mcd-only [chemin]             Ouvrir uniquement MCD, renvoyer le chemin choisi et quitter (cd)
  mm --install-shell                 Installer les fonctions m et mcd dans votre profil shell
  mm --uninstall-shell               Supprimer les fonctions m et mcd de votre profil shell
  mm --theme mdir|nc                 Choisir le thème de couleurs (défaut : mdir)
  mm --color-mode auto|ansi16|vga    Choisir le mode couleur (défaut : auto)
  mm --lang en|ko|ja|zh|es|fr|de     Choisir la langue d'affichage (défaut : détection auto)
  mm --no-animation                  Désactiver les animations d'ouverture/fermeture et MCD
  mm --print-cwd-file <chemin>       Écrire le répertoire local final dans un fichier à la sortie
  mm -- <chemin>                     Traiter ce qui suit -- comme chemin littéral (noms avec -)
  mm --help                          Afficher cette aide
  mm --version                       Afficher la version`,

  de: `Verwendung:
  mm [Pfad]                          Dateimanager öffnen
  mm --mcd [Pfad]                    In der MCD-Raumkarte starten (öffnet Dateiliste bei Auswahl)
  mm --mcd-only [Pfad]               Nur MCD öffnen, gewählten Pfad ausgeben und beenden (für cd)
  mm --install-shell                 m- und mcd-Funktionen im Shell-Profil installieren
  mm --uninstall-shell               m- und mcd-Funktionen aus dem Shell-Profil entfernen
  mm --theme mdir|nc                 Farbthema festlegen (Standard: mdir)
  mm --color-mode auto|ansi16|vga    Farbmodus festlegen (Standard: auto)
  mm --lang en|ko|ja|zh|es|fr|de     Sprache festlegen (Standard: automatische Erkennung)
  mm --no-animation                  Öffnen-/Schließen- und MCD-Scroll-Animationen deaktivieren
  mm --print-cwd-file <Pfad>         Letztes lokales Verzeichnis beim Beenden in Datei schreiben
  mm -- <Pfad>                       Alles nach -- als wörtlichen Pfad behandeln (Namen mit -)
  mm --help                          Diese Hilfe anzeigen
  mm --version                       Version anzeigen`,
});

const MESSAGES = Object.freeze({
  en: {
    'cli.invalidArgs': 'Invalid path or option value.',
    'cli.ttyRequired': 'Please run mm in an interactive terminal.',
    'cli.shellInstalled': 'Installed shell functions (m, mcd) for {shell}: {profilePath}',
    'cli.shellCmdInstalled': 'Created Windows cmd wrapper: {cmdWrapperPath}',
    'cli.shellRestartHint': 'Open a new terminal or reload your profile to use m and mcd.',
    'cli.shellRemoved': 'Removed shell functions (m, mcd) for {shell}: {profilePath}',
    'cli.shellCmdRemoved': 'Removed Windows cmd wrapper: {cmdWrapperPath}',
    'cli.shellNotFound': 'No installed shell functions found for {shell}: {profilePath}',
  },
  ko: {
    'cli.invalidArgs': '경로 또는 옵션 값을 확인해 주세요.',
    'cli.ttyRequired': 'mm은 대화형 터미널에서 실행해 주세요.',
    'cli.shellInstalled': '셸 연동 함수(m, mcd)를 등록했습니다 ({shell}): {profilePath}',
    'cli.shellCmdInstalled': 'Windows cmd용 래퍼를 생성했습니다: {cmdWrapperPath}',
    'cli.shellRestartHint': '새 터미널을 열거나 프로필을 다시 불러온 뒤 m / mcd를 사용하세요.',
    'cli.shellRemoved': '셸 연동 함수(m, mcd)를 제거했습니다 ({shell}): {profilePath}',
    'cli.shellCmdRemoved': 'Windows cmd용 래퍼를 제거했습니다: {cmdWrapperPath}',
    'cli.shellNotFound': '등록된 셸 연동 함수가 없습니다 ({shell}): {profilePath}',
  },
  ja: {
    'cli.invalidArgs': 'パスまたはオプションの値を確認してください。',
    'cli.ttyRequired': 'mm は対話型ターミナルで実行してください。',
    'cli.shellInstalled': 'シェル関数 (m, mcd) を登録しました ({shell}): {profilePath}',
    'cli.shellCmdInstalled': 'Windows cmd ラッパーを作成しました: {cmdWrapperPath}',
    'cli.shellRestartHint': '新しいターミナルを開くかプロファイルを再読み込みして使用してください。',
    'cli.shellRemoved': 'シェル関数 (m, mcd) を削除しました ({shell}): {profilePath}',
    'cli.shellCmdRemoved': 'Windows cmd ラッパーを削除しました: {cmdWrapperPath}',
    'cli.shellNotFound': '登録されたシェル関数は見つかりませんでした ({shell}): {profilePath}',
  },
  zh: {
    'cli.invalidArgs': '请检查路径或选项值。',
    'cli.ttyRequired': '请在交互式终端中运行 mm。',
    'cli.shellInstalled': '已安装 Shell 函数 (m, mcd) ({shell}): {profilePath}',
    'cli.shellCmdInstalled': '已创建 Windows cmd 包装脚本: {cmdWrapperPath}',
    'cli.shellRestartHint': '请重新打开终端或重新加载配置文件后使用 m / mcd。',
    'cli.shellRemoved': '已移除 Shell 函数 (m, mcd) ({shell}): {profilePath}',
    'cli.shellCmdRemoved': '已移除 Windows cmd 包装脚本: {cmdWrapperPath}',
    'cli.shellNotFound': '未找到已安装的 Shell 函数 ({shell}): {profilePath}',
  },
  es: {
    'cli.invalidArgs': 'Ruta o valor de opción no válido.',
    'cli.ttyRequired': 'Ejecuta mm en una terminal interactiva.',
    'cli.shellInstalled': 'Funciones de shell (m, mcd) instaladas ({shell}): {profilePath}',
    'cli.shellCmdInstalled': 'Wrapper de Windows cmd creado: {cmdWrapperPath}',
    'cli.shellRestartHint': 'Abre una nueva terminal o recarga tu perfil para usar m y mcd.',
    'cli.shellRemoved': 'Funciones de shell (m, mcd) eliminadas ({shell}): {profilePath}',
    'cli.shellCmdRemoved': 'Wrapper de Windows cmd eliminado: {cmdWrapperPath}',
    'cli.shellNotFound': 'No se encontraron funciones de shell instaladas ({shell}): {profilePath}',
  },
  fr: {
    'cli.invalidArgs': 'Chemin ou valeur d’option invalide.',
    'cli.ttyRequired': 'Veuillez exécuter mm dans un terminal interactif.',
    'cli.shellInstalled': 'Fonctions shell (m, mcd) installées ({shell}) : {profilePath}',
    'cli.shellCmdInstalled': 'Wrapper Windows cmd créé : {cmdWrapperPath}',
    'cli.shellRestartHint': 'Ouvrez un nouveau terminal ou rechargez votre profil pour utiliser m et mcd.',
    'cli.shellRemoved': 'Fonctions shell (m, mcd) supprimées ({shell}) : {profilePath}',
    'cli.shellCmdRemoved': 'Wrapper Windows cmd supprimé : {cmdWrapperPath}',
    'cli.shellNotFound': 'Aucune fonction shell installée trouvée ({shell}) : {profilePath}',
  },
  de: {
    'cli.invalidArgs': 'Ungültiger Pfad oder Optionswert.',
    'cli.ttyRequired': 'Bitte führe mm in einem interaktiven Terminal aus.',
    'cli.shellInstalled': 'Shell-Funktionen (m, mcd) installiert ({shell}): {profilePath}',
    'cli.shellCmdInstalled': 'Windows-cmd-Wrapper erstellt: {cmdWrapperPath}',
    'cli.shellRestartHint': 'Öffne ein neues Terminal oder lade dein Profil neu, um m und mcd zu nutzen.',
    'cli.shellRemoved': 'Shell-Funktionen (m, mcd) entfernt ({shell}): {profilePath}',
    'cli.shellCmdRemoved': 'Windows-cmd-Wrapper entfernt: {cmdWrapperPath}',
    'cli.shellNotFound': 'Keine installierten Shell-Funktionen gefunden ({shell}): {profilePath}',
  },
});

export function getHelpText(lang = detectSystemLocale()) {
  const code = normalizeLang(lang) ?? DEFAULT_LANG;
  return HELP_TEXT[code] ?? HELP_TEXT[DEFAULT_LANG];
}

export function t(key, params = {}, lang = detectSystemLocale()) {
  const code = normalizeLang(lang) ?? DEFAULT_LANG;
  const template = MESSAGES[code]?.[key] ?? MESSAGES[DEFAULT_LANG]?.[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] !== undefined ? String(params[name]) : `{${name}}`));
}
