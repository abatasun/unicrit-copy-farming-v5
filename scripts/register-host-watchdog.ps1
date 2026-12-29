# register-host-watchdog.ps1 — daftarkan task "Unicrit Host Watchdog" (tiap 1 menit).
# Jalankan: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-host-watchdog.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$watch = Join-Path $root 'scripts\host-watchdog.ps1'
$name = 'Unicrit Host Watchdog'

if (-not (Test-Path $watch)) { throw "watchdog script tidak ada: $watch" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}" -AlertTelegram' -f $watch)

$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 1)

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -StartWhenAvailable

$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger `
  -Settings $settings -Description 'Watchdog bot unicrit di HOST (jalur tanpa docker).' | Out-Null

$t = Get-ScheduledTask -TaskName $name
Write-Output ("task={0} state={1}" -f $t.TaskName, $t.State)
Get-ScheduledTaskInfo -TaskName $name | Select-Object LastRunTime, LastTaskResult, NextRunTime | Format-List
