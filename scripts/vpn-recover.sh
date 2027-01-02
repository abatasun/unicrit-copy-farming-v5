#!/bin/sh
# vpn-recover.sh — dijalankan DI DALAM container unicrit-bot (dikirim via stdin: docker exec -i unicrit-bot sh)
# Output akhir 1 baris: RESULT=OK | RECOVERED | RECOVERED_KS_OFF | FAIL ; exit 0 sehat/pulih, 1 gagal.
# Kebijakan: killswitch di-ON-kan kembali setelah pulih (privasi), tapi dilepas lagi
#           kalau ternyata mematikan egress (biar bot tetap jalan > privasi).
C="${NORDVPN_COUNTRY:-Singapore}"

egress() {
  # 2 endpoint (publicnode + RPC resmi RH), 2 percobaan per endpoint.
  # Satu blip jaringan tidak boleh langsung FAIL: probe single-shot pernah
  # false-alert 2x dalam sehari (FAIL diapit tick OK, pulih sendiri <2 menit).
  for ep in https://robinhood-rpc.publicnode.com https://rpc.mainnet.chain.robinhood.com; do
    for coba in 1 2; do
      r=$(timeout 25 node -e "fetch('$ep',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_blockNumber',params:[]})}).then(r=>r.text()).then(t=>{console.log('EGRESS_OK '+t);process.exit(0)}).catch(e=>{console.log('EGRESS_ERR '+e.message);process.exit(9)})" 2>&1)
      if echo "$r" | grep -q "EGRESS_OK"; then echo "$r"; return 0; fi
      echo "$r" | sed "s/^/[$ep coba$coba] /" >&2
      sleep 2
    done
  done
  echo "$r"  # EGRESS_ERR terakhir
  return 9
}

fix_resolv() {
  printf 'nameserver 127.0.0.11\noptions ndots:0\n' > /etc/resolv.conf 2>/dev/null || true
}

ks() { printf 'no\n' | timeout 30 nordvpn set killswitch "$1" >/dev/null 2>&1; }
fw() { printf 'no\n' | timeout 30 nordvpn set firewall  "$1" >/dev/null 2>&1; }

st=$(timeout 20 nordvpn status 2>&1)
e=$(egress)

# Mode tanpa VPN (SKIP_VPN=1 diset di env container): daemon NordVPN memang tidak ada,
# egress lewat NAT Docker. Kriteria sehat = egress saja; JANGAN coba reconnect (sock tidak ada).
if [ "${SKIP_VPN:-0}" = "1" ]; then
  if echo "$e" | grep -q "EGRESS_OK"; then
    echo "RESULT=OK skipvpn=1 egress=ok $(echo "$e" | tr -d '\n')"
    exit 0
  fi
  echo "RESULT=FAIL skipvpn=1 egress_gagal $(echo "$e" | tr '\n' ' ')"
  exit 1
fi

if echo "$st" | grep -q "Status: Connected" && echo "$e" | grep -q "EGRESS_OK"; then
  echo "RESULT=OK vpn=connected egress=ok $(echo "$e" | tr -d '\n')"
  exit 0
fi

echo "DETAIL status=$(echo "$st" | tr '\n' '|') egress=$(echo "$e" | tr '\n' ' ')"

# 1) killswitch/firewall OFF dulu — kalau ON, traffic utk reconnect ikut diblok (chicken-and-egg)
ks off; fw off
printf 'no\n' | timeout 30 nordvpn disconnect >/dev/null 2>&1
sleep 3
fix_resolv

# 2) reconnect
c=$(printf 'no\n' | timeout 120 nordvpn connect "$C" 2>&1)
sleep 8
st2=$(timeout 20 nordvpn status 2>&1)
if ! echo "$st2" | grep -q "Status: Connected"; then
  echo "RESULT=FAIL reconnect_gagal connect=$(echo "$c" | tr '\n' '|') status=$(echo "$st2" | tr '\n' '|')"
  exit 1
fi

# 3) egress setelah reconnect
e2=$(egress)
if ! echo "$e2" | grep -q "EGRESS_OK"; then
  echo "RESULT=FAIL vpn_connected_tapi_egress_gagal $(echo "$e2" | tr '\n' ' ')"
  exit 1
fi

# 4) restore killswitch ON (kebijakan privasi) lalu verifikasi egress masih jalan
ks on; fw on
sleep 5
e3=$(egress)
if echo "$e3" | grep -q "EGRESS_OK"; then
  echo "RESULT=RECOVERED vpn=$C egress=ok killswitch=on $(echo "$e3" | tr -d '\n')"
  exit 0
fi

# killswitch ternyata mematikan egress -> lepas lagi, prioritas bot tetap jalan
ks off; fw off
sleep 3
e4=$(egress)
echo "RESULT=RECOVERED_KS_OFF killswitch_on_break_egress vpn=$C egress=$(echo "$e4" | tr '\n' ' ')"
exit 0
