#!/usr/bin/env bash
set -euo pipefail

TOKEN="${NORDVPNTOKEN:-}"
COUNTRY="${NORDVPN_COUNTRY:-Singapore}"
SKIP_VPN="${SKIP_VPN:-0}"

if [[ "$SKIP_VPN" != "1" && -z "$TOKEN" ]]; then
  echo "ERROR: NORDVPNTOKEN is empty. Set it in .env (atau SKIP_VPN=1 untuk jalan tanpa VPN)"
  exit 1
fi

if [[ "$SKIP_VPN" == "1" ]]; then
  echo "[vpn] SKIP_VPN=1 -> bot jalan TANPA NordVPN (egress lewat NAT Docker)."
fi

# NordVPN first-run asks analytics consent with yes/no (not y/n).
# Container has no TTY — always answer via stdin.
nv() {
  printf 'no\n' | nordvpn "$@"
}

# TUN device (needed for NordLynx / WireGuard)
mkdir -p /dev/net
if [[ ! -c /dev/net/tun ]]; then
  mknod /dev/net/tun c 10 200 || true
fi

if [[ "$SKIP_VPN" == "1" ]]; then
  echo "[vpn] dilewati (SKIP_VPN=1). DNS tetap resolver Docker; killswitch/autoconnect tidak diubah."
else
# Clean stale runtime state from an unclean stop. A leftover socket file makes the
# CLI report "We couldn't reach System Daemon" while the daemon is still booting.
pkill -x nordvpnd 2>/dev/null || true
rm -f /run/nordvpn/nordvpnd.sock /run/nordvpn/nordvpnd.pid 2>/dev/null || true
mkdir -p /run/nordvpn

echo "[vpn] starting nordvpn daemon..."
/etc/init.d/nordvpn start || true

# Wait until the CLI can actually TALK to the daemon. The socket file appears
# ~1s before nordvpnd finishes initialising telio/wireguard, and hitting it too
# early is what caused the old "couldn't reach System Daemon" restart loop.
echo "[vpn] waiting for daemon to answer..."
ready=0
for _ in $(seq 1 45); do
  if nv status >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "$ready" != "1" ]]; then
  echo "[vpn] WARN: nordvpnd unreachable after 90s — continuing WITHOUT guaranteed tunnel"
else
  echo "[vpn] daemon ready"
fi

if [[ "$ready" == "1" ]]; then
  echo "[vpn] declining analytics (non-interactive)..."
  nv set analytics off 2>/dev/null || true

  # Non-fatal settings — older CLI versions may differ
  # killswitch WAJIB off: kalau ON sementara tunnel tak naik, SEMUA trafik diblok
  #   -> bot.start() gagal -> polling Telegram mati (insiden 2026-10-14).
  # firewall TETAP on: itu yang memasang rute fwmark 0xe1f1 -> table 205 (steering ke tunnel).
  nv set technology NordLynx 2>/dev/null || true
  nv set killswitch off 2>/dev/null || true
  nv set firewall on 2>/dev/null || true
  nv set autoconnect off 2>/dev/null || true

  if ! nv account >/dev/null 2>&1; then
    echo "[vpn] logging in with token..."
    for i in 1 2 3; do
      out="$(nv login --token "$TOKEN" 2>&1 || true)"
      if grep -qiE 'welcome|already logged in|logged in' <<<"$out"; then
        echo "[vpn] login ok (attempt $i)"
        break
      fi
      echo "[vpn] login attempt $i failed — retry in 10s"
      sleep 10
    done
  else
    echo "[vpn] already logged in"
  fi

  ip_before="$(curl -s -m 10 https://api.ipify.org 2>/dev/null || true)"
  echo "[vpn] pre-connect egress IP: ${ip_before:-unknown}"

  echo "[vpn] connecting to ${COUNTRY}..."
  for i in 1 2 3; do
    out="$(nv connect "$COUNTRY" 2>&1 || true)"
    if grep -qiE 'connected|already connected' <<<"$out"; then
      echo "[vpn] connect ok (attempt $i)"
      break
    fi
    echo "[vpn] connect attempt $i failed — retry in 10s"
    sleep 10
  done

  # Verifikasi tunnel BENAR-BENAR melewatkan trafik (bukan cuma "Status: Connected").
  # Kalau gagal: JANGAN blok bot — laporkan lalu lanjut.
  ip_after="$(curl -s -m 12 https://api.ipify.org 2>/dev/null || true)"
  echo "[vpn] post-connect egress IP: ${ip_after:-unknown}"
  if [[ -z "$ip_after" ]]; then
    echo "[vpn] WARN: egress mati setelah connect — bot tetap jalan tanpa jaminan tunnel"
  elif [[ -n "$ip_before" && "$ip_after" == "$ip_before" ]]; then
    echo "[vpn] WARN: egress IP tidak berubah — tunnel tak melewatkan trafik; bot lanjut"
  else
    echo "[vpn] egress lewat tunnel OK ($ip_before -> $ip_after)"
  fi

  echo "[vpn] status:"
  nv status || true
fi
fi

# Never let VPN trouble keep the bot down: the LP/copy-farm work must keep running.
echo "[app] starting bot..."
cd /app
exec node dist/index.js
