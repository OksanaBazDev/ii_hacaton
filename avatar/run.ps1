$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if (-not (Test-Path ".pylibs")) {
    Write-Host "Зависимости не установлены. Сначала запустите .\setup.ps1" -ForegroundColor Yellow
    exit 1
}
if (-not (Test-Path ".env")) { Copy-Item ".env.example" ".env" }

$env:PYTHONPATH = "$root\.pylibs"
& python -m avatar_app.cli serve
