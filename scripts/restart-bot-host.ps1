# restart-bot-host.ps1 — restart bot unicrit di HOST (kill instance lama, start via watchdog).
# Jalankan: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-bot-host.ps1
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dist[\\/]index\.js' }
foreach ($p in $procs) { Write-Output "kill pid $($p.ProcessId)"; Stop-Process -Id $p.ProcessId -Force }
Start-Sleep -Seconds 3
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'host-watchdog.ps1') -AlertTelegram
