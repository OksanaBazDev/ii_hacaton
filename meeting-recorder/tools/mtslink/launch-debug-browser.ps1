# Разведка MTS Link: отдельный Chrome с CDP и изолированным профилем (не трогает личный Chrome).
# Порт 9224 — отдельно от Толка (9222) и Dion (9223).
param(
    [int]$Port = 9224,
    [string]$Url = 'https://my.mts-link.ru/'
)
$ErrorActionPreference = 'Stop'
$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw 'Не найден Chrome' }
$profileDir = Join-Path $env:TEMP 'mtslink-cdp-profile'
$a = @(
    "--remote-debugging-port=$Port", "--remote-allow-origins=*",
    "--user-data-dir=$profileDir", "--no-first-run", "--no-default-browser-check",
    '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    # Только этот изолированный CDP-профиль: разрешить наш blob-worklet на MTS.
    '--disable-features=BlockInsecurePrivateNetworkRequests,ContentSecurityPolicy',
    '--disable-web-security', '--mute-audio', '--new-window', $Url
)
$p = Start-Process -FilePath $chrome -ArgumentList $a -PassThru
Start-Sleep -Seconds 3
try {
    $v = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 5
    Write-Host "CDP :$Port OK - $($v.Browser)"
} catch { Write-Warning "CDP :$Port did not respond (PID=$($p.Id))" }
