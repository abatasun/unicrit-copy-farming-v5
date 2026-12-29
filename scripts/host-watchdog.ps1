# host-watchdog.ps1 — jaga bot Unicrit tetap jalan di HOST (pengganti watchdog container).
#
# Ganti peran scripts/vpn-watchdog.ps1 (yang mengurus NordVPN + container unicrit-bot).
# Idempotent: exit 0 = bot jalan (atau berhasil distart), 1 = masih rusak / ada bentrok.
#
# Pakai:
#   powershell -ExecutionPolicy Bypass -NoProfile -File scripts\host-watchdog.ps1 -AlertTelegram
#
# Aman dari dobel instance:
#   - kalau node dist/index.js sudah jalan -> keluar (tidak start lagi)
#   - kalau container unicrit-bot masih jalan -> TIDAK start host (alert)

param(
  [string]$Repo = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5",
  [string]$EnvFile = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\.env",
  [string]$LogFile = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\data\host-watchdog.log",
  [string]$OutLog = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\data\bot-host.out.log",
  [switch]$AlertTelegram
)

$ErrorActionPreference = "Continue"

function Log([string]$m) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m
  try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch { }
  Write-Output $line
}

function SendAlert([string]$msg) {
  if (-not $AlertTelegram) { return }
  try {
    $tok = (Select-String -Path $EnvFile -Pattern '^TELEGRAM_BOT_TOKEN=(.+)$').Matches.Groups[1].Value.Trim()
    $ids = (Select-String -Path $EnvFile -Pattern '^TELEGRAM_USER_IDS=(.+)$').Matches.Groups[1].Value.Trim()
    if (-not $tok -or -not $ids) { Log "ALERT-SKIP token/ids kosong"; return }
    foreach ($id in ($ids -split ',')) {
      $chat = $id.Trim()
      if (-not $chat) { continue }
      $body = @{ chat_id = $chat; text = $msg; disable_web_page_preview = $true }
      Invoke-RestMethod -Uri "https://api.telegram.org/bot$tok/sendMessage" -Method Post -Body $body -TimeoutSec 20 | Out-Null
    }
  } catch { Log ("ALERT-FAIL " + $_.Exception.Message) }
}

function Get-BotProc {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine -match 'dist[\\/]index\.js') }
}

# 1) sudah jalan?
$running = Get-BotProc
if ($running) {
  Log ("OK bot jalan (pid " + (($running | ForEach-Object { $_.ProcessId }) -join ',') + ")")
  exit 0
}

# 2) jangan sampai dobel dengan container
$cont = $null
try { $cont = (& docker ps --filter "name=unicrit-bot" --format "{{.Names}}" 2>$null) } catch { }
if ($cont) {
  Log "WARN container unicrit-bot masih jalan -> host TIDAK distart (hindari dobel instance)"
  SendAlert "[WARN] Unicrit: container unicrit-bot masih jalan - host bot TIDAK distart (hindari dobel instance)."
  exit 1
}

# 3) muat .env ke environment proses ini (anak Start-Process mewarisi)
if (-not (Test-Path $EnvFile)) { Log "FATAL .env tidak ada: $EnvFile"; SendAlert "[FAIL] Unicrit host watchdog: .env tidak ditemukan."; exit 1 }
Get-Content $EnvFile | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' } | ForEach-Object {
  $i = $_.IndexOf('=')
  if ($i -gt 0) { [Environment]::SetEnvironmentVariable($_.Substring(0, $i), $_.Substring($i + 1), 'Process') }
}
if (-not $env:GMGN_CLI_PATH) { $env:GMGN_CLI_PATH = 'gmgn-cli' }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Log "FATAL node tidak ada di PATH"; SendAlert "[FAIL] Unicrit host watchdog: node tidak ditemukan di PATH."; exit 1 }

Log "bot tidak jalan -> start ($node dist/index.js)"
try {
  Start-Process -FilePath $node -ArgumentList 'dist/index.js' -WorkingDirectory $Repo -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog -RedirectStandardError "$OutLog.err"
} catch { Log ("START-FAIL " + $_.Exception.Message); SendAlert "[FAIL] Unicrit host watchdog: gagal start bot."; exit 1 }

Start-Sleep -Seconds 6
$now = Get-BotProc
if ($now) {
  $pids = ($now | ForEach-Object { $_.ProcessId }) -join ','
  Log ("RECOVERED bot jalan (pid $pids)")
  SendAlert "[RECOVER] Unicrit host: bot distart ulang (pid $pids)."
  exit 0
}
Log "GAGAL: setelah start, proses tidak terdeteksi (cek data\bot-host.out.log.err)"
SendAlert "[FAIL] Unicrit host watchdog: bot gagal start - cek data\bot-host.out.log.err"
exit 1
