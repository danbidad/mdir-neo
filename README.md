# mdir-neo

DOS용 **MDIR III**에서 영감을 받은 비공식 현대화 터미널 파일 관리자입니다.
Node.js 22 이상이 설치된 Windows·Linux·macOS의 대화형 터미널에서 동작하며, 직접 ANSI 차분 렌더러로 빠르게 화면을 그립니다.

## 설치 및 실행

```sh
npm install -g mdir-neo
```

설치 후 `mm` 또는 `m` 명령어로 실행합니다.
(Windows 등에서 `m`이 다른 프로그램과 연결되어 있다면 `mm`을 사용하세요.)

```sh
mm                  # 현재 폴더 파일 목록 열기
mm [경로]           # 지정한 경로 열기
mm --mcd [경로]     # MCD 공간 지도부터 시작 (선택 시 파일 목록 열기)
mm --mcd-only [경로] # MCD만 열어 폴더 선택 후 종료 (cd 역할)
mm --theme nc       # NC 스타일 테마로 실행 (기본: mdir)
mm --help           # 전체 옵션 보기
```

### 셸 연동 (`m` · `mcd` 자동 폴더 이동, 선택)

`m`과 `mcd` 종료 시 실제 셸의 현재 폴더가 함께 바뀌도록 하려면 아래 명령어로 현재 셸 프로필에 등록/제거할 수 있습니다. (Windows에서는 `cmd.exe`용 `mcd.cmd`도 함께 관리됩니다.)

```sh
mm --install-shell      # 현재 셸 프로필에 m·mcd 함수 등록
mm --uninstall-shell    # 등록한 m·mcd 함수 제거
```

## 주요 옵션

| 옵션 | 설명 |
| --- | --- |
| `--mcd` | MCD 공간 지도부터 시작 (선택 시 파일 목록 열기) |
| `--mcd-only` | MCD만 열어 폴더 선택 후 바로 종료 |
| `--install-shell` | 현재 셸 프로필에 `m`·`mcd` 함수 자동 등록 |
| `--uninstall-shell` | 셸 프로필에서 `m`·`mcd` 함수 제거 |
| `--theme mdir\|nc` | 테마 지정 (기본: `mdir`) |
| `--color-mode auto\|ansi16\|vga` | 색상 출력 모드 지정 (기본: `auto`) |
| `--no-animation` | 시작·종료 개폐 연출 1회 생략 |
| `--print-cwd-file <경로>` | 종료 시 마지막 로컬 폴더 경로 기록 |
| `--help` / `--version` | 도움말 / 버전 확인 |

## 로컬 실행

```sh
npm install
npm start
npm start -- --mcd
```

## 참고

- Linux·macOS 환경에 `mtools`가 설치되어 있으면 기존 `mdir` 명령어와 충돌할 수 있어, 실행 명령어는 `mm`과 `m`으로 제공합니다.
