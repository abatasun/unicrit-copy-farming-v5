# vpn-watchdog.ps1 — Unicrit copy-farm egress/VPN watchdog (host-side, Windows)
# Deteksi NordVPN mati/hang di container unicrit-bot -> pulihkan egress -> verifikasi -> log.
# Jalan: powershell -ExecutionPolicy Bypass -NoProfile -File vpn-watchdog.ps1 [-AlertTelegram]
# Idempotent. Exit 0 = sehat / berhasil pulih, 1 = masih rusak.
# Script shell yang dieksekusi di dalam container dikirim via stdin (docker exec -i ... sh)
# sehingga tidak ada masalah quoting PowerShell -> sh.

param(
  [string]$Container = "unicrit-bot",
  [string]$Country   = "Singapore",
  [string]$RecoverSh = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\scripts\vpn-recover.sh",
  [string]$LogFile   = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\data\vpn-watchdog.log",
  [switch]$AlertTelegram,
  [string]$EnvFile   = "D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\.env"
)

$ErrorActionPreference = "Continue"

function Log([string]$m) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m
  try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch { }
  Write-Output $line
}

function SendAlert([string]$msg) {
  try {
    if (-not (Test-Path $EnvFile)) { return }
    $tok = (Select-String -Path $EnvFile -Pattern '^TELEGRAM_BOT_TOKEN=(.+)$').Matches.Groups[1].Value.Trim()
    $ids = (Select-String -Path $EnvFile -Pattern '^TELEGRAM_USER_IDS=(.+)$').Matches.Groups[1].Value.Trim()
    if (-not $tok -or -not $ids) { return }
    foreach ($id in ($ids -split ',')) {
      $body = @{ chat_id = $id.Trim(); text = $msg; disable_web_page_preview = $true }
      Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$tok/sendMessage" -Body $body -TimeoutSec 25 | Out-Null
    }
  } catch { }
}

$running = (& docker inspect -f '{{.State.Running}}' $Container 2>$null)
if ("$running".Trim() -ne "true") {
  Log "[STOPPED] container $Container tidak jalan (running=$running) -> fix+start"
  # STEP 0 (WAJIB): NordVPN mengunci /etc/resolv.conf container dengan chattr +i.
  # Akibatnya `docker start` GAGAL permanen: "open .../resolv.conf: operation not permitted".
  # Lepas flag dulu di distro docker-desktop, baru start (tanpa ini pulih-setelah-reboot MUSTAHIL).
  try {
    $cleared = (& wsl.exe -d docker-desktop -u root -e sh -c 'for CD in /mnt/docker-desktop-disk/data/docker/containers /var/lib/docker/containers; do [ -d "$CD" ] || continue; for f in $CD/*/resolv.conf; do chattr -i "$f" 2>/dev/null; done; done; echo flag-cleared' 2>&1 | Out-String).Trim()
    Log "[FIX] lepas flag immutable resolv.conf: $cleared"
  } catch { Log "[WARN] gagal lepas flag immutable: $_" }

  & docker start $Container 2>&1 | Out-Null
  Start-Sleep -Seconds 8
  $after = (& docker inspect -f '{{.State.Running}}' $Container 2>$null)
  if ("$after".Trim() -eq "true") {
    Log "[RECOVERED] container $Container jalan kembali (fix flag resolv.conf)"
    if ($AlertTelegram) { SendAlert "Unicrit: container mati -> watchdog nyalakan ulang (fix flag resolv.conf)." }
    exit 0
  }
  Log "[FAIL] container tetap tidak jalan setelah fix+start"
  if ($AlertTelegram) { SendAlert "Unicrit: container mati & watchdog GAGAL menyalakan ulang." }
  exit 1
}

$out  = (Get-Content -Raw -Path $RecoverSh | & docker exec -i -e "NORDVPN_COUNTRY=$Country" $Container sh) 2>&1
$rc   = $LASTEXITCODE
$text = ($out | Out-String).Trim() -replace "\s+", " "

# Anti false-alert: satu FAIL boleh jadi blip transient. Alert Telegram hanya
# kalau 2 tick beruntun gagal (state file; tick berikut OK -> reset).
$FAILSTATE = "D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/vpn-watchdog.failstate"

if ($text -match "RESULT=OK") {
  if (Test-Path $FAILSTATE) { Remove-Item $FAILSTATE -Force -ErrorAction SilentlyContinue }
  Log "[OK] $text"
  exit 0
}

if ($text -match "RESULT=RECOVERED") {
  if (Test-Path $FAILSTATE) { Remove-Item $FAILSTATE -Force -ErrorAction SilentlyContinue }
  Log "[RECOVERED] $text"
  if ($AlertTelegram) { SendAlert "Unicrit: VPN drop terdeteksi & pulih otomatis. $text" }
  exit 0
}

if (Test-Path $FAILSTATE) {
  Log "[FAIL-2x] rc=$rc $text"
  if ($AlertTelegram) { SendAlert "Unicrit: VPN/egress RUSAK & gagal pulih otomatis (2 tick beruntun). $text" }
  exit 1
}
"FAIL $(Get-Date -Format o)" | Set-Content -Path $FAILSTATE -Encoding UTF8
Log "[FAIL-1x] rc=$rc $text  (tahan alert; konfirmasi di tick berikutnya)"
exit 1
