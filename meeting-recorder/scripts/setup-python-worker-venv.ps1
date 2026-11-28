# Создаёт/обновляет .venv в python-worker (dev или portable).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$target = $args[0]
if (-not $target) {
  $target = Join-Path $root "python-worker"
} else {
  $target = Resolve-Path $target
}
$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) { throw "python not found in PATH" }
Push-Location $target
if (-not (Test-Path ".venv")) { & $py.Source -m venv .venv }
& (Join-Path ".venv\Scripts\pip.exe") install -r requirements.txt
Pop-Location
Write-Host "OK: $target\.venv" -ForegroundColor Green
