#!/usr/bin/env bash
# Cek gate MINT MANUAL (opsi a) pada container unicrit-bot.
# Pakai:  bash scripts/check-manual-mint-gate.sh          -> cek pasif (tanpa panggilan jaringan)
#         bash scripts/check-manual-mint-gate.sh --live   -> + E2E: panggil GMGN asli 1x
# Ambang/kode = dari image LIVE (/app/dist), bukan dari sumber lokal.
set -u
C=unicrit-bot
pass=0; fail=0
ok(){ echo "  [OK]   $1"; pass=$((pass+1)); }
no(){ echo "  [FAIL] $1"; fail=$((fail+1)); }

echo "== 1) Gerbang ada di binary container =="
g=$(docker exec $C sh -lc 'grep -c "mint:unsafe:go" /app/dist/bot/bot.js' 2>/dev/null | tr -d '\r')
h=$(docker exec $C sh -lc 'grep -c manualMintGate /app/dist/chain/copyFarm.js' 2>/dev/null | tr -d '\r')
[ "$g" = "2" ] && ok "bot.js  mint:unsafe:go   = $g" || no "bot.js  mint:unsafe:go   = ${g:-error} (harus 2)"
[ "$h" = "1" ] && ok "copyFarm.js manualMintGate = $h" || no "copyFarm.js manualMintGate = ${h:-error} (harus 1)"

echo "== 2) Boot sehat (200 baris log terakhir) =="
docker logs --tail 200 $C 2>&1 | grep -E "prewarm|lp truth|id-index trim|Bot online" | tail -4 | sed 's/^/  . /'
e=$(docker logs --tail 200 $C 2>&1 | grep -ciE "(^|[^a-z])(error|exception)" || true)
[ "$e" -le 2 ] && ok "err/exception di 200 baris = $e" || no "err/exception = $e"

echo "== 3) Keputusan gerbang atas alasan JURNAL nyata (block/warn, no-transient/transient) =="
docker exec -i $C node - <<'JS'
(async()=>{
const fs=require('fs'); const cf=require('/app/dist/chain/copyFarm.js');
const lines=fs.readFileSync('/app/data/copy-farm-log.jsonl','utf8').trim().split('\n');
const m=new Map();
for(const l of lines){let o;try{o=JSON.parse(l)}catch{continue}
 if(o.securityOk===false){const r=o.securityReason||'';m.set(r,(m.get(r)||0)+1)}}
for(const [r,n] of m.entries())
 console.log(`  n=${String(n).padStart(3)}  ${cf.manualMintGate({ok:false,reason:r}).action}/${cf.manualMintGate({ok:false,reason:r,transient:true}).action}  ${r.slice(0,58)}`);
})().catch(e=>console.log('  ERR',e.message))
JS

if [ "${1:-}" = "--live" ]; then
echo "== 4) E2E hidup (panggil GMGN asli via checkMemeSecurity) =="
docker exec -i $C node - <<'JS'
(async()=>{
const fs=require('fs'); const cf=require('/app/dist/chain/copyFarm.js');
const s=JSON.parse(fs.readFileSync('/app/data/bot.json','utf8'));
const USDG='0x5fc5360d0400a0fd4f2af552add042d716f1d168'; // token kuotasi -> pilih meme-nya
const open=(s.positions||[]).filter(x=>x&&x.status!=='closed'&&x.token0&&x.token1);
const p=open.find(x=>x.token0.toLowerCase()!==USDG && x.token1.toLowerCase()===USDG)
     || open.find(x=>x.token0.toLowerCase()!==USDG) || open[0];
if(!p){console.log('  tak ada posisi terbuka');return}
const v=await cf.checkMemeSecurity(4663,p.token0,p.token1,10,{maxTop10Pct:60});
console.log('  token  :',p.token0);
console.log('  verdict:',JSON.stringify({ok:v.ok,reason:v.reason,transient:v.transient}));
console.log('  gate   :',JSON.stringify(cf.manualMintGate(v)));
})().catch(e=>console.log('  ERR',e.message))
JS
fi
echo "== hasil: PASS=$pass FAIL=$fail =="
