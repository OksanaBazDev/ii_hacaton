# Локальная верификация (Python + Playwright UI; Rust — если cargo в PATH).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

Write-Host "=== Python worker tests ===" -ForegroundColor Cyan
Push-Location python-worker
$py = if (Test-Path ".venv\Scripts\python.exe") { ".venv\Scripts\python.exe" } else { "python" }
& $py -m pytest tests/ -q
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

if (Get-Command cargo -ErrorAction SilentlyContinue) {
  Write-Host "=== Rust workspace tests ===" -ForegroundColor Cyan
  Set-Location $root
  # -j 2: при нехватке виртуальной памяти полная параллельность роняет rustc
  cargo test --workspace --quiet -j 2
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  Write-Host "SKIP: cargo не найден в PATH — установите Rust toolchain для полной проверки." -ForegroundColor Yellow
}

Write-Host "=== Playwright UI (static HTML) ===" -ForegroundColor Cyan
if (Test-Path "node_modules\@playwright\test") {
  npx playwright test tests/e2e/ --reporter=line
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  Write-Host "SKIP: npm install для Playwright" -ForegroundColor Yellow
}

Write-Host "OK: verify complete" -ForegroundColor Green
