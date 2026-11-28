# Portable layout (MeetingRecorder-portable/) per tech_task.md section 18.
# Requires: cargo build --release; python-worker/, templates/builtin/, config.yaml.example.
# Existing user data in dist (config.yaml, data/meetings, data/models) is preserved.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

$out = Join-Path $root "dist\MeetingRecorder-portable"
New-Item -ItemType Directory -Path $out -Force | Out-Null

$exes = @(
  "meeting-recorder.exe",
  "meeting-recorder-cli.exe",
  "meeting-recorder-service.exe"
)
$release = Join-Path $root "target\release"
foreach ($exe in $exes) {
  $src = Join-Path $release $exe
  if (Test-Path $src) {
    Copy-Item $src $out -Force
  } else {
    throw "$exe missing - run: cargo build --release"
  }
}

# Phase-RW: Python capture-helper and debug probes are gone (capture is in-process WASAPI).
@("capture-helper", "audio-test-harness.exe", "cpal-probe.exe", "handy_mic_test.exe", "handy_mic_test.exe.backup") |
  ForEach-Object {
    $p = Join-Path $out $_
    if (Test-Path $p) {
      Remove-Item -Recurse -Force $p
      Write-Host "removed obsolete: $_"
    }
  }

$pwDest = Join-Path $out "python-worker"
if (Test-Path $pwDest) { Remove-Item -Recurse -Force $pwDest }
New-Item -ItemType Directory -Path $pwDest | Out-Null
Copy-Item -Recurse (Join-Path $root "python-worker\meeting_recorder") $pwDest
Copy-Item (Join-Path $root "python-worker\requirements.txt") $pwDest
Get-ChildItem $pwDest -Recurse -Directory -Filter "__pycache__" | Remove-Item -Recurse -Force
$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) { throw "python not found - needed to build python-worker\.venv" }
Push-Location $pwDest
& $py.Source -m venv .venv
& ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r requirements.txt
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "pip install failed" }
Pop-Location
Write-Host "python-worker venv ready" -ForegroundColor Green

Copy-Item (Join-Path $root "config.yaml.example") $out -Force
New-Item -ItemType Directory -Path (Join-Path $out "data\templates\builtin") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $out "data\models") -Force | Out-Null
Copy-Item (Join-Path $root "templates\builtin\*.yaml") (Join-Path $out "data\templates\builtin") -Force

$configPath = Join-Path $out "config.yaml"
if (-not (Test-Path $configPath)) {
  Copy-Item (Join-Path $out "config.yaml.example") $configPath
}

$vbs = @"
Set sh = CreateObject("WScript.Shell")
dir = Left(WScript.ScriptFullName, Len(WScript.ScriptFullName) - Len(WScript.ScriptName))
sh.CurrentDirectory = dir
sh.Environment("Process")("MEETING_RECORDER_HOME") = dir
sh.Run Chr(34) & dir & "meeting-recorder.exe" & Chr(34), 0, False
"@
Set-Content -Path (Join-Path $out "Запуск Meeting Recorder.vbs") -Value $vbs -Encoding ASCII

$readme = @'
Meeting Recorder — portable

Запуск: двойной клик по meeting-recorder.exe (иконка появится в трее).
Не запускайте exe из окна cmd: при закрытии окна приложение завершится.

Первый запуск
  1. Трей → «Настройки…» → «Модели» → «Скачать модель» (~230 МБ, один раз).
  2. «Аудио» → «Проверить микрофон».
     Если появляется «Windows отказал программе в захвате…» — антивирус блокирует
     доступ к звуку (например, «Защита аудиопотока» в Kaspersky Endpoint Security).
     Добавьте meeting-recorder.exe в доверенные программы антивируса (часто это делает IT).

Запись
  Трей → «Начать запись» … «Остановить». После остановки запись склеивается и
  распознаётся в фоне (подсказка трея показывает прогресс). Результат:
  data\meetings\<дата>_<id>\meeting.md — «Вы» (микрофон) и «Собеседник» (звук компьютера).

config.yaml — рядом с exe. CLI: meeting-recorder-cli.exe --help.
'@
[System.IO.File]::WriteAllText((Join-Path $out "README.txt"), $readme, [System.Text.UTF8Encoding]::new($true))

Write-Host "Portable layout: $out" -ForegroundColor Green
