#!/usr/bin/env bash
# run-bot-host.sh — jalankan bot Unicrit copy-farm di HOST (jalur biasa, tanpa docker).
#
# Pakai:  bash scripts/run-bot-host.sh        (foreground; Ctrl-C = stop)
#         bash scripts/run-bot-host.sh &       (background manual)
# Watchdog otomatis: Scheduled Task "Unicrit Host Watchdog" -> scripts/host-watchdog.ps1
#
# Catatan penting:
#  - JANGAN jalankan ini selama container unicrit-bot masih hidup (dobel mint/close).
#  - Tanpa VPN: traffic keluar dari IP asli host (container sebelumnya lewat NordVPN).
set -euo pipefail

cd "$(dirname "$0")/.."

# Muat .env ke environment (container dulu pakai env_file dari docker compose).
set -a
# shellcheck disable=SC1091
. ./.env
set +a

export GMGN_CLI_PATH="${GMGN_CLI_PATH:-gmgn-cli}"

echo "[host] starting bot (cwd=$(pwd), node=$(node -v))"
exec node dist/index.js
