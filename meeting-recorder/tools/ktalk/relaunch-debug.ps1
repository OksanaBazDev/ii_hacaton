# PoC: перезапуск десктоп-клиента Контур.Толк с включённым Chrome DevTools Protocol.
# Нужно, чтобы снять живые WebRTC-дорожки участников (вариант A, пер-участниковый тап).
#
# ВАЖНО: Electron включает отладку только если флаг передан главному процессу при
# старте, поэтому сначала полностью гасим текущий инстанс (иначе single-instance lock
# просто перекинет запуск в уже работающий процесс без отладки).
#
# Запуск:  powershell -ExecutionPolicy Bypass -File tools\ktalk\relaunch-debug.ps1
param(
    [int]$Port = 9222
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\ktalk\ktalk.exe'
if (-not (Test-Path $exe)) { throw "ktalk.exe не найден: $exe" }

Write-Host "Гашу текущий ktalk..." -ForegroundColor Yellow
Get-Process ktalk -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2

# --remote-allow-origins=* обязателен с Chromium 111+, иначе CDP-websocket отдаёт 403.
Write-Host "Запускаю ktalk с --remote-debugging-port=$Port ..." -ForegroundColor Green
Start-Process -FilePath $exe -ArgumentList @(
    "--remote-debugging-port=$Port",
    "--remote-allow-origins=*"
)
Start-Sleep -Seconds 3

try {
    $v = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5
    Write-Host "CDP поднялся:" -ForegroundColor Green
    Write-Host "  $($v.Browser)"
    Write-Host "  webSocketDebuggerUrl = $($v.webSocketDebuggerUrl)"
} catch {
    Write-Warning "CDP на порту $Port не ответил. Возможно, клиент блокирует отладку или ещё грузится."
    Write-Warning $_.Exception.Message
}
