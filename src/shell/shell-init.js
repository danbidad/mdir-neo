const unixInit = `m() {
  local cwd_file target exit_status
  cwd_file=$(mktemp) || return $?
  if command m --print-cwd-file "$cwd_file" "$@"; then
    exit_status=0
    if [ -s "$cwd_file" ]; then
      IFS= read -r -d '' target < "$cwd_file" || :
      CDPATH= builtin cd -- "$target" || exit_status=$?
    fi
  else
    exit_status=$?
  fi
  command rm -f -- "$cwd_file"
  return "$exit_status"
}
mcd() {
  local cwd_file target exit_status
  cwd_file=$(mktemp) || return $?
  if command m --mcd-only --print-cwd-file "$cwd_file" "$@"; then
    exit_status=0
    if [ -s "$cwd_file" ]; then
      IFS= read -r -d '' target < "$cwd_file" || :
      CDPATH= builtin cd -- "$target" || exit_status=$?
    fi
  else
    exit_status=$?
  fi
  command rm -f -- "$cwd_file"
  return "$exit_status"
}
`;

const powershellInit = `function global:m {
  $cwdFile = [System.IO.Path]::GetTempFileName()
  try {
    $mdir = Get-Command m -CommandType Application,ExternalScript -ErrorAction Stop |
      Select-Object -First 1
    & $mdir --print-cwd-file $cwdFile @args
    if ($LASTEXITCODE -eq 0) {
      $target = [System.IO.File]::ReadAllText($cwdFile, [System.Text.Encoding]::UTF8)
      if ($target.Length -gt 0) {
        Set-Location -LiteralPath $target
      }
    }
  } finally {
    Remove-Item -LiteralPath $cwdFile -Force
  }
}
function global:mcd {
  $cwdFile = [System.IO.Path]::GetTempFileName()
  try {
    $mdir = Get-Command m -CommandType Application,ExternalScript -ErrorAction Stop |
      Select-Object -First 1
    & $mdir --mcd-only --print-cwd-file $cwdFile @args
    if ($LASTEXITCODE -eq 0) {
      $target = [System.IO.File]::ReadAllText($cwdFile, [System.Text.Encoding]::UTF8)
      if ($target.Length -gt 0) {
        Set-Location -LiteralPath $target
      }
    }
  } finally {
    Remove-Item -LiteralPath $cwdFile -Force
  }
}
`;

export function renderShellInit(shell) {
  switch (shell) {
    case 'bash':
    case 'zsh':
      return unixInit;
    case 'pwsh':
    case 'powershell':
      return powershellInit;
    default:
      throw new Error('Unsupported shell: ' + shell + '. Expected bash, zsh, pwsh, or powershell.');
  }
}
