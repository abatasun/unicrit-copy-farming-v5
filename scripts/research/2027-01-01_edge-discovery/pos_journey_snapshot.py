#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
POSITION JOURNEY SNAPSHOT v2 — hourly, READ-ONLY (LSED Phase-2, GPT ronde-8/9).
Isi "rekaman perjalanan" tiap posisi OPEN: value/fee/inRange (on-chain via bot)
+ kondisi pasar pool (DexScreener HOST-side, jalur terbukti pool_forensics_logger
— fetchTokenPairs bot utk meme 4663 terbukti return kosong).
- Append-only JSONL: data/pool_forensics/position_journey.jsonl (max 1 baris/jam).
- Field gagal/missing = null + ds_fail dicatat; TIDAK pernah diisi asumsi.
- Silent saat sukses (stdout kosong); error singkat -> cron no_agent mengirimnya.
- TIDAK menyentuh bot live: docker exec node read-only + baca bot.json.
"""
import json, subprocess, sys, tempfile, os, datetime, time, urllib.request
from pathlib import Path

PF = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/pool_forensics")
OUT = PF / "position_journey.jsonl"
CONTAINER = "unicrit-bot"
WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73"

NODE = r"""
const {listPositionsFast}=require('/app/dist/chain/positions.js');
const {isStableAddr}=require('/app/dist/chain/tokens.js');
(async()=>{
  const out={pos:[],meme_addrs:[],errors:[]};
  try{
    const all=await listPositionsFast(4663);
    const open=all.filter(p=>Number(p.valueUsd||0)>0.01||Number(p.unclaimedFeesUsd||0)>0.01);
    const bj=JSON.parse(require('fs').readFileSync('/app/data/bot.json','utf8'));
    const meta={};
    for(const p of bj.positions){
      if(String(p.status||'')!=='closed')meta[String(p.token_id)]=p;
    }
    const memeSet=new Set();
    for(const p of open){
      const m=meta[String(p.tokenId)]||{};
      const t0=(m.token0||'').toLowerCase(),t1=(m.token1||'').toLowerCase();
      let meme=null;
      if(t0&&t0!==WETH&&!isStableAddr(4663,t0))meme=t0;
      else if(t1&&t1!==WETH&&!isStableAddr(4663,t1))meme=t1;
      out.pos.push({tid:String(p.tokenId),pool:(m.pool_address||'').toLowerCase(),
        sym:m.label||m.symbol||null,proto:m.protocol||null,opened_at:m.opened_at||null,
        val:Number(p.valueUsd||0),fees:Number(p.unclaimedFeesUsd||0),
        inRange:(p.inRange===undefined)?null:!!p.inRange,meme});
      if(meme)memeSet.add(meme);
    }
    out.meme_addrs=Array.from(memeSet).sort();
  }catch(e){out.errors.push(String(e).slice(0,200));}
  console.log(JSON.stringify(out));
})().catch(e=>{console.error(String(e).slice(0,300));process.exit(3);});
"""


def ds_fetch(base_ca):
    """Jalur terbukti pool_forensics_logger.ds_fetch (host-side)."""
    url = f"https://api.dexscreener.com/latest/dex/tokens/{base_ca}"
    for attempt in range(2):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "pool-forensics/1"})
            with urllib.request.urlopen(req, timeout=15) as r:
                d = json.loads(r.read().decode())
            pairs = [p for p in (d.get("pairs") or [])
                     if p.get("chainId") in ("robinhood", "ronin")]
            if not pairs:
                return None
            p = max(pairs, key=lambda x: (x.get("liquidity") or {}).get("usd", 0) or 0)
            pc, vol, tx = p.get("priceChange") or {}, p.get("volume") or {}, (p.get("txns") or {}).get("h24") or {}
            liq = (p.get("liquidity") or {}).get("usd") or None
            v24 = vol.get("h24") or None
            return {"liq": liq, "vol24": v24, "vol1h": vol.get("h1"),
                    "px24": pc.get("h24"), "px1h": pc.get("h1"),
                    "buys24": tx.get("buys"), "sells24": tx.get("sells"),
                    "vl": (v24 / liq) if (v24 and liq) else None}
        except Exception:
            if attempt == 0:
                time.sleep(5)
    return None


def main():
    now = datetime.datetime.now(datetime.timezone.utc)
    hour_key = now.strftime("%Y-%m-%dT%H")
    # idempotensi: 1 snapshot maksimal per jam (cek baris terakhir)
    if OUT.exists():
        try:
            last = OUT.read_text(encoding="utf-8").strip().splitlines()[-1]
            if last and json.loads(last).get("hour") == hour_key:
                return  # silent
        except Exception:
            pass  # file korup -> buat baseline baru

    tmp = os.path.join(tempfile.gettempdir(), "pos_journey_probe.js")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(NODE.replace("WETH", WETH))
    subprocess.run(["docker", "cp", tmp, f"{CONTAINER}:/tmp/pos_journey_probe.js"],
                   check=True, capture_output=True, timeout=60)
    r = subprocess.run(["docker", "exec", CONTAINER, "node", "/tmp/pos_journey_probe.js"],
                       capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        print(f"JOURNEY ERROR node rc={r.returncode}: {(r.stderr or '').strip()[:200]}")
        sys.exit(1)
    data = json.loads(r.stdout.strip().splitlines()[-1])
    if data.get("errors"):
        print(f"JOURNEY ERROR: {'; '.join(data['errors'])[:200]}")
        sys.exit(1)

    # --- DexScreener host-side per meme address ---
    ds_fail = []
    by_meme = {}
    for p in data["pos"]:
        if p.get("meme"):
            by_meme.setdefault(p["meme"], []).append(p)
    for ca in data.get("meme_addrs", []):
        snap = ds_fetch(ca)
        if not snap:
            ds_fail.append(ca)
            continue
        for p in by_meme.get(ca, []):
            p.update(snap)
    for p in data["pos"]:  # posisi non-meme / tanpa pool: field pasar = null eksplisit
        for f in ("liq", "vol24", "vol1h", "px24", "px1h", "buys24", "sells24", "vl"):
            p.setdefault(f, None)

    n_ok = sum(1 for p in data["pos"] if p.get("liq") is not None)
    row = {
        "hour": hour_key, "ts": now.isoformat(timespec="seconds"),
        "n_pos": len(data["pos"]), "ds_ok": n_ok, "ds_fail": ds_fail,
        "q_note": "ds_fail=pool tanpa snapshot pasar jam ini (null, bukan imputasi)",
        "positions": data["pos"],
    }
    with OUT.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")
    # sukses = senyap total


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"JOURNEY ERROR: {type(e).__name__}: {str(e)[:200]}")
        sys.exit(1)
