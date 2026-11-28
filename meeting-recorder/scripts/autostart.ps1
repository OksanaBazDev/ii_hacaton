# START_MODULE_CONTRACT
#   PURPOSE: Автозапуск recorder при входе пользователя (Планировщик задач, без прав администратора).
#   SCOPE: регистрация/удаление задачи "MeetingRecorder"; рабочая папка = корень репо (там data/ и config.yaml).
#   DEPENDS: собранный meeting-recorder.exe (трей) или meeting-recorder-service.exe
#   LINKS: M-APP, docs: docker/README.md
# END_MODULE_CONTRACT
#
# Задача в сессии пользователя, а не Windows-сервис: токен Толка и куки ВКС зашифрованы DPAPI
# под учёткой пользователя — сервис под LocalSystem их не расшифрует.
#
#   .\scripts\autostart.ps1                 # трей-приложение из target\release
#   .\scripts\autostart.ps1 -Service        # без трея
#   .\scripts\autostart.ps1 -Remove

param(
  [switch]$Service,
  [switch]$Remove,
  [string]$Exe
)

$ErrorActionPreference = "Stop"
$TaskName = "MeetingRecorder"
$Root = Split-Path -Parent $PSScriptRoot

if ($Remove) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Задача $TaskName удалена"
  return
}

if (-not $Exe) {
  $name = if ($Service) { "meeting-recorder-service.exe" } else { "meeting-recorder.exe" }
  $Exe = Join-Path $Root "target\release\$name"
}
if (-not (Test-Path $Exe)) { throw "Не найден $Exe — сначала cargo build --release" }

# Рядом с exe в target\release нет config.yaml → home = рабочая папка (корень репо).
$action = New-ScheduledTaskAction -Execute $Exe -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
# 30 с после входа: Docker Desktop успевает поднять mr-worker (если api.external_worker: true)
$trigger.Delay = "PT30S"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description "Meeting Recorder: приём звука из браузера, боты, расшифровка" -Force | Out-Null
Write-Host "Задача ${TaskName}: $Exe (папка $Root), старт через 30 с после входа"
