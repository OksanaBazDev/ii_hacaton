# Разведка Яндекс Телемоста (telemost.yandex.ru): отдельный Chrome с CDP и изолированным профилем.
# Порт 9224 (Толк — 9222, Dion — 9223).
# Запуск:  powershell -ExecutionPolicy Bypass -File tools\telemost\launch-debug-browser.ps1
param(
    [int]$Port = 9224,
    [string]$Url = 'https://telemost.yandex.ru/'
)
$ErrorActionPreference = 'Stop'
$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw "Не найден ни Chrome, ни Edge" }
$profileDir = Join-Path $env:TEMP 'telemost-cdp-profile'
$a = @(
    "--remote-debugging-port=$Port", "--remote-allow-origins=*",
    "--user-data-dir=$profileDir", "--no-first-run", "--no-default-browser-check",
    "--new-window", $Url
)
$p = Start-Process -FilePath $chrome -ArgumentList $a -PassThru
Start-Sleep -Seconds 3
try {
    $v = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5
    Write-Host "CDP :$Port OK — $($v.Browser)"
} catch { Write-Warning "CDP на :$Port не ответил (PID=$($p.Id))" }
