$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host "Устанавливаю зависимости в .pylibs…" -ForegroundColor Cyan
python -m pip install --no-cache-dir --target "$root\.pylibs" -r requirements.txt

if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Host "Создан .env — при необходимости впишите ключи (голос/липсинк)." -ForegroundColor Yellow
}

$env:PYTHONPATH = "$root\.pylibs"
& python -m avatar_app.cli doctor
& python -m avatar_app.cli prepare
Write-Host "Готово. Запуск: .\run.ps1" -ForegroundColor Green
