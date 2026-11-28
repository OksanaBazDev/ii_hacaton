# PoC вариант A2: отдельный браузер с включённым Chrome DevTools Protocol,
# открывающий веб-клиент Контур.Толк. Используется, т.к. десктоп-Electron Толка
# отказывается стартовать с флагом отладки (анти-отладка в продакшн-сборке).
#
# Профиль изолированный (--user-data-dir во временной папке) — основной профиль
# браузера и твои сессии не затрагиваются. В этом окне нужно будет один раз
# залогиниться в Толк.
#
# Запуск:  powershell -ExecutionPolicy Bypass -File tools\ktalk\launch-debug-browser.ps1
param(
    [int]$Port = 9222,
    [string]$Url = $(if ($env:KTALK_SPACE) { $env:KTALK_SPACE } else { 'https://your-company.ktalk.ru/' })
)
$ErrorActionPreference = 'Stop'

$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw "Не найден ни Chrome, ни Edge" }

$profileDir = Join-Path $env:TEMP 'ktalk-cdp-profile'
$ext = Resolve-Path (Join-Path $PSScriptRoot '..\..\clients\ktalk-extension')
Write-Host "Браузер:     $chrome"
Write-Host "Профиль:     $profileDir (изолированный)"
Write-Host "Расширение:  $ext"
Write-Host "Порт CDP:    $Port"

# --remote-allow-origins=* обязателен с Chromium 111+, иначе CDP-websocket -> 403.
# Отдельный --user-data-dir обязателен: иначе флаг порта игнорируется, если уже
# запущен основной Chrome с профилем по умолчанию.
$args = @(
    "--remote-debugging-port=$Port",
    "--remote-allow-origins=*",
    "--user-data-dir=$profileDir",
    "--disable-extensions-except=$ext",
    "--load-extension=$ext",
    "--no-first-run",
    "--no-default-browser-check",
    "--new-window",
    $Url
)
$p = Start-Process -FilePath $chrome -ArgumentList $args -PassThru
Start-Sleep -Seconds 3

try {
    $v = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5
    Write-Host "`nCDP поднялся:" -ForegroundColor Green
    Write-Host "  $($v.Browser)"
    Write-Host "`nДальше:" -ForegroundColor Cyan
    Write-Host "  1) в открывшемся окне залогинься в Толк и зайди в тестовую встречу (2-3 человека)"
    Write-Host "  2) node tools\ktalk\cdp-inspect.mjs hook"
    Write-Host "  3) ПЕРЕЗАЙДИ во встречу (чтобы хук поймал RTCPeerConnection)"
    Write-Host "  4) node tools\ktalk\cdp-inspect.mjs dump"
} catch {
    Write-Warning "CDP на :$Port не ответил (PID=$($p.Id), HasExited=$($p.HasExited))."
    Write-Warning $_.Exception.Message
}
