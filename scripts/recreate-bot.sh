#!/usr/bin/env bash
# recreate-bot.sh — recreate container unicrit-bot dengan aman di WSL/Docker Desktop.
# Kenapa: NordVPN CLI mengunci /etc/resolv.conf container dengan chattr +i (anti DNS-leak),
# sehingga `docker rm` GAGAL ("unlinkat ... operation not permitted"). Script ini melepas
# flag immutable dulu, baru recreate. Kalau compose masih gagal hapus container lama,
# dipakai "rename dance": rename container lama, rename container temp jadi unicrit-bot, start.
#
# Pemakaian:  bash scripts/recreate-bot.sh            (recreate pakai .env terbaru)
#             bash scripts/recreate-bot.sh --check    (hanya cek status + hop RPC aktif)
set -u
cd "$(dirname "$0")/.." || exit 1

CD='/mnt/docker-desktop-disk/data/docker/containers'
clear_immutable() {
  wsl.exe -d docker-desktop -u root -e sh -c "CD=$CD; n=0; for f in \$CD/*/resolv.conf; do chattr -i \"\$f\" 2>/dev/null && n=\$((n+1)); done; echo \"[fix] immutable cleared=\$n\"" 2>&1 | tr -d '\0' | tail -1
}

show_state() {
  echo "[i] container:"; docker ps -a --format '  {{.Names}}\t{{.Status}}' | head -6
  echo "[i] hop RPC_4663 aktif:"
  docker inspect unicrit-bot --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
    | grep '^RPC_4663=' | sed -E 's#(alchemy\.com/v2/)[A-Za-z0-9_-]+#\1[REDACTED]#; s#https?://([^/,]+)#  \1#g'
}

if [ "${1:-}" = "--check" ]; then show_state; exit 0; fi

clear_immutable
echo "[1] recreate via compose..."
if docker compose up -d bot 2>&1 | tee /tmp/rc.log | tail -4 && ! grep -q 'Error response' /tmp/rc.log; then
  echo "[ok] compose recreate sukses"
else
  echo "[!] compose gagal (resolv.conf immutable) — pakai rename dance"
  cd /d/unicrit-copy-farming-v5/unicrit-copy-farming-v5 2>/dev/null || true
  TMP=$(docker ps -a --format '{{.Names}}' | grep -E '^[0-9a-f]{12}_unicrit-bot$' | head -1)
  if [ -z "$TMP" ]; then echo "[x] tidak ada container temp; jalankan compose manual"; exit 1; fi
  docker rename unicrit-bot "unicrit-bot-dead$(date +%s)" 2>&1 | head -2
  docker rename "$TMP" unicrit-bot 2>&1 | head -2
  docker start unicrit-bot >/dev/null 2>&1
  echo "[ok] rename dance selesai (live=$TMP)"
fi
sleep 25
show_state

# [2] backup kode ke GitHub (abaikan jika bukan repo git / tidak ada remote / tidak ada perubahan)
if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && git remote get-url origin >/dev/null 2>&1; then
  if ! git diff --quiet HEAD 2>/dev/null || [ -n "$(git ls-files --others --exclude-standard | head -1)" ]; then
    git add -A
    if git commit -q -m "Auto-backup: pasca-deploy $(date '+%Y-%m-%d %H:%M')" 2>/dev/null; then
      if git push -q origin HEAD 2>/dev/null; then
        echo "[backup] pushed → $(git rev-parse --short HEAD)"
      else
        echo "[backup] commit lokal OK, push GAGAL (cek kredensial/jaringan)"
      fi
    fi
  else
    echo "[backup] tidak ada perubahan sejak commit terakhir"
  fi
fi
