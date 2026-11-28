# START_MODULE_CONTRACT
#   PURPOSE: Архив проекта для передачи коллеге: ТОЛЬКО файлы git, без записей/токенов/профилей/логов.
#   SCOPE: share-pack.ps1 → dist-share\meeting-recorder-share.zip + проверка содержимого на типичные секреты.
#   DEPENDS: git (источник истины о составе), PowerShell 5.1.
#   LINKS: docs/getting-started.md. Локальные данные НЕ включаются: data/, config.yaml, docker/.env,
#          clients/ktalk-bot/.profile, *.log, target/, .venv. DPAPI-секреты на другой машине бесполезны.
# END_MODULE_CONTRACT
#
# Использование:
#   .\scripts\share-pack.ps1                     # dist-share\meeting-recorder-share.zip
#   .\scripts\share-pack.ps1 -OutFile C:\Temp\mr.zip
# Проверка секретов эвристическая: найденное выводится с маской и ОСТАНАВЛИВАЕТ упаковку.

[CmdletBinding()]
param([string]$OutFile)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $files = @(git ls-files)
  if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { throw 'git ls-files не вернул файлы' }
  if ($files -match '(^|/)data/' -or $files -contains 'config.yaml') { throw 'В git попали данные/конфиг!' }

  $secretPatterns = @(
    '(?i)Bearer\s+[A-Za-z0-9._-]{20,}',
    'eyJ[A-Za-z0-9_-]{30,}',                              # JWT / conn_ticket
    '(?i)(api[_-]?key|session[_-]?token|password)\s*[:=]\s*["''][^"'']{16,}',
    '(?i)(sessionToken|conn_ticket)=[A-Za-z0-9._%-]{20,}'
  )
  $bad = @()
  foreach ($f in $files) {
    if ($f -match '\.(png|ico|icns|dll|exe|zip|onnx)$') { continue }
    $text = Get-Content -LiteralPath $f -Raw -ErrorAction SilentlyContinue
    if (-not $text) { continue }
    foreach ($pat in $secretPatterns) {
      if ($text -match $pat) { $bad += "${f}: совпадение '$pat' — проверьте вручную" }
    }
  }
  if ($bad.Count) { $bad | ForEach-Object { Write-Warning $_ }; throw 'Есть подозрение на секреты — архив НЕ создан.' }

  if (-not $OutFile) {
    $dir = Join-Path $root 'dist-share'
    New-Item -ItemType Directory -Force $dir | Out-Null
    $OutFile = Join-Path $dir 'meeting-recorder-share.zip'
  }
  if (Test-Path $OutFile) { Remove-Item $OutFile -Force }
  # Compress-Archive теряет относительные пути при списке файлов — пишем ZipFile сами.
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::Open($OutFile, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($f in $files) {
      $entry = $zip.CreateEntry($f, [System.IO.Compression.CompressionLevel]::Optimal)
      $out = $entry.Open()
      $bytes = [System.IO.File]::ReadAllBytes((Join-Path $root $f))
      $out.Write($bytes, 0, $bytes.Length)
      $out.Dispose()
    }
  } finally { $zip.Dispose() }
  $mb = [math]::Round((Get-Item $OutFile).Length / 1MB, 1)
  Write-Host "OK: $OutFile ($mb МБ, $($files.Count) файлов из git, без data/ и секретов)" -ForegroundColor Green
} finally { Pop-Location }
