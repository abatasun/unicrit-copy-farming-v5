#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Refresh cookie Cloudflare (cf_clearance) LP Agent → data/lpagent-auth.json
#
# Dipakai command /portfolio di bot unicrit (bot menyimpan cookie ini di bind-mount
# ./data, jadi container langsung membacanya tanpa restart). Dijalankan cron tiap
# 20 menit supaya data live tetap bisa ditarik.
#
# Perilaku: SUKSES = exit 0 dan DIAM (kecuali argumen --verbose).
#           GAGAL  = exit != 0 + pesan singkat ke stderr.
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AUTH="$ROOT/data/lpagent-auth.json"
SNIP="$ROOT/scripts/lpagent-cookie-snippet.py"
ADDR="${LPA_ADDRESS:-0x000000000000000000000000000000000000dEaD}"
VERBOSE=""
[ "${1:-}" = "--verbose" ] && VERBOSE=1

log() { [ -n "$VERBOSE" ] && echo "$@" >&2; return 0; }

[ -f "$SNIP" ] || { echo "snippet tidak ada: $SNIP" >&2; exit 2; }

CLI="$(ls -1 "$LOCALAPPDATA"/uv/cache/archive-v0/*/Scripts/browser-use.exe 2>/dev/null | head -1)"
[ -n "$CLI" ] || { echo "browser-use CLI tidak ditemukan" >&2; exit 2; }

# Python native (di dalam browser-use) tidak paham path MSYS `/d/...` → konversi dulu.
to_win() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else echo "$1" | sed -E 's|^/([a-zA-Z])/|\1:/|'; fi
}
AUTH_WIN="$(to_win "$AUTH")"

# 1) Ambil cookie lewat browser (stdin redirect → aman untuk exe native di MSYS).
OUTF="$LOCALAPPDATA/Temp/lpa_refresh_out.txt"
LPAUTH="$AUTH_WIN" LPA_ADDRESS="$ADDR" "$CLI" < "$SNIP" > "$OUTF" 2>&1
rc=$?
[ $rc -eq 0 ] || { echo "browser gagal (rc=$rc): $(tr -d '\r' < "$OUTF" | tail -3 | tr '\n' ' ')" >&2; exit 1; }
log "browser ok: $(tr -d '\r' < "$OUTF" | tail -1)"

# 2) Verifikasi cookie barunya benar-benar lolos Cloudflare (HTTP 200).
read_clr() { python -c "import json,sys;print(json.load(open(sys.argv[1]))['cf_clearance'])" "$1" 2>/dev/null; }
read_ua() { python -c "import json,sys;print(json.load(open(sys.argv[1]))['user_agent'])" "$1" 2>/dev/null; }
CLR="$(read_clr "$AUTH_WIN")"
UA="$(read_ua "$AUTH_WIN")"
[ -n "$CLR" ] || { echo "cookie kosong di $AUTH" >&2; exit 1; }

CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 \
  -H "accept: application/json" -H "user-agent: $UA" -H "cookie: cf_clearance=$CLR" \
  "https://api.lpagent.io/api/v1/token/balance?owner=$ADDR&chain=ROBINHOOD")"
if [ "$CODE" != "200" ]; then
  echo "verifikasi gagal: API balas HTTP $CODE (cookie belum valid)" >&2
  exit 1
fi

log "OK · cookie valid (HTTP $CODE) · $(date '+%Y-%m-%d %H:%M:%S')"
exit 0
