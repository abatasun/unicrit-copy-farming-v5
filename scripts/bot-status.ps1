# bot-status.ps1 — status bot unicrit di HOST: jumlah instance + pid + status container.
# Jalankan: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bot-status.ps1
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
         Where-Object { $_.CommandLine -match 'dist[\\/]index\.js' }
Write-Output ("host_bot_instances = {0}" -f @($procs).Count)
foreach ($p in @($procs)) {
  Write-Output ("  pid={0} start={1}" -f $p.ProcessId, $p.CreationDate)
}
$c = & docker ps -a --filter "name=unicrit-bot" --format "{{.Names}}|{{.Status}}"
if ($c) { Write-Output ("container: {0}" -f ($c -join ' ; ')) } else { Write-Output "container: (tidak ada)" }
