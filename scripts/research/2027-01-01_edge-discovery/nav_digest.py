#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
NAV DIGEST HARIAN (opsi A — GPT round 4, adopsi terukur) — unicrit v5. READ-ONLY.
Komponen NAV = Wallet(priced) + LP(valueUsd) + LP(unclaimedFeesUsd) — field terpisah
di listPositionsFast, TIDAK double counting (diverifikasi positions.js:888-905).
KPI: NAV, NAV 1d, utilisasi modal (LP/NAV), fee 7d/hari, fee/$100 NAV/hari,
     PnL all-time (NAV - netflow ledger), benchmark stable 5% APR, max drawdown (dari history).
Integritas: rekonciliasi n-posisi bot.json vs on-chain, label VERIFIED/PARTIAL/UNKNOWN.
Output: 1 baris stdout (KPI, utk cron no_agent) + append history nav_daily.jsonl
        (1 baris/hari, replace bila tanggal sama). Tidak menyentuh bot/parameter apa pun.
"""
import json, subprocess, sys
from datetime import datetime, timezone
from pathlib import Path

BOT_DATA = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data")
PF_DIR = BOT_DATA / "pool_forensics"
HIST = PF_DIR / "nav_daily.jsonl"
WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73"
USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"
STABLE_APR = 0.05  # asumsi benchmark (parameter, bukan data on-chain)

NODE = (
    "const m=require('/app/dist/chain/positions.js');"
    "const w=require('/app/dist/chain/wrap.js');"
    "const t=require('/app/dist/chain/tokens.js');"
    "const px=require('/app/dist/price/dexscreener.js');"
    "(async()=>{try{const pos=await m.listPositionsFast(4663);"
    "const nat=await w.getNativeBalance(4663);"
    "const weth=await t.getTokenBalance(4663,'" + WETH + "');"
    "const usdg=await t.getTokenBalance(4663,'" + USDG + "');"
    "const wp=await px.getTokenPriceUsd(4663,'" + WETH + "');"
    "const o=pos.map(p=>({tid:String(p.tokenId),v:Number(p.valueUsd||0),"
    "f:Number(p.unclaimedFeesUsd||0),ir:!!p.inRange}));"
    "console.log(JSON.stringify({ok:1,pos:o,nat:Number(nat)/1e18,"
    "weth:Number(weth)/1e18,usdg:Number(usdg)/1e18,wethPx:Number(wp||0)}));"
    "}catch(e){console.log(JSON.stringify({ok:0,err:String(e).slice(0,200)}));process.exit(1)}})()"
)


def onchain():
    cmd = ["docker", "exec", "unicrit-bot", "sh", "-c", f"node -e \"{NODE}\""]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        raise RuntimeError(f"docker exec rc={r.returncode}: {(r.stderr or r.stdout or '')[:200]}")
    line = next((l for l in (r.stdout or "").splitlines() if l.strip().startswith("{")), None)
    if not line:
        raise RuntimeError("tidak ada JSON dari container")
    d = json.loads(line)
    if not d.get("ok"):
        raise RuntimeError(f"node gagal: {d.get('err')}")
    return d


def main():
    oc = onchain()
    st = json.loads((BOT_DATA / "bot.json").read_text(encoding="utf-8"))
    positions, ledger = st.get("positions", []), st.get("ledger", [])
    now = max((l.get("created_at") or 0) for l in ledger)

    # --- NAV komponen (fail-open per komponen sudah di node; di sini murni aritmetika) ---
    lp_value = sum(p["v"] for p in oc["pos"])
    lp_fees = sum(p["f"] for p in oc["pos"])
    wallet_usd = oc["nat"] * oc["wethPx"] + oc["weth"] * oc["wethPx"] + oc["usdg"]  # USDG=$1
    nav = wallet_usd + lp_value + lp_fees

    # --- ledger all-time ---
    dep = sum(l.get("usd") or 0 for l in ledger if (l.get("kind") or "").lower() == "deposit")
    wd = sum(l.get("usd") or 0 for l in ledger if (l.get("kind") or "").lower() == "withdrawal")
    fee = sum(l.get("usd") or 0 for l in ledger if (l.get("kind") or "").lower() == "fee_claim")
    netflow = dep - wd - fee  # modal yang sedang "ditanam" menurut ledger
    fee7 = sum(l.get("usd") or 0 for l in ledger
               if (l.get("kind") or "").lower() == "fee_claim" and (now - (l.get("created_at") or 0)) <= 7 * 86400 * 1000)

    # Realized PnL 7d dari pool_close (fail-open; gas TIDAK tercatat di ledger mana pun)
    realized7 = None
    try:
        pc = [json.loads(l) for l in (PF_DIR / "pool_close.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        realized7 = sum(r.get("realized_pnl_usd") or 0 for r in pc
                        if (now - (r.get("closed_at") or 0)) <= 7 * 86400 * 1000)
    except Exception:
        pass

    # --- integritas: bot.json open vs on-chain ---
    open_bot = {str(p.get("token_id")) for p in positions if p.get("status") != "closed"}
    open_oc = {p["tid"] for p in oc["pos"]}
    only_bot, only_oc = open_bot - open_oc, open_oc - open_bot
    shells = len(st.get("v4_empty_shells") or [])
    reconcile = "VERIFIED" if not only_bot and not only_oc else "PARTIAL"
    wallet_lbl = "PARTIAL"  # hanya native+WETH+USDG yang dihargai (label jujur)

    # --- history & drawdown ---
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    hist = []
    if HIST.exists():
        for line in HIST.read_text(encoding="utf-8").splitlines():
            if line.strip():
                try:
                    r = json.loads(line)
                    if r.get("date") != today:
                        hist.append(r)
                except Exception:
                    pass
    prev = hist[-1] if hist else None
    nav_1d = (nav - prev["nav"]) if prev else None
    peak = max([r["nav"] for r in hist] + [nav])
    mdd = (nav - peak) / peak if peak > 0 else 0.0

    row = {
        "date": today, "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "nav": round(nav, 2), "wallet_usd": round(wallet_usd, 2), "lp_value_usd": round(lp_value, 2),
        "lp_fees_usd": round(lp_fees, 2), "nav_1d": round(nav_1d, 2) if nav_1d is not None else None,
        "util_pct": round(100 * (lp_value + lp_fees) / nav, 1) if nav > 0 else None,
        "fee7d_per_day": round(fee7 / 7, 2), "fee_per_100nav_day": round(100 * (fee7 / 7) / nav, 3) if nav > 0 else None,
        "pnl_all_time": round(nav - netflow, 2), "bench_5apr_day": round(nav * STABLE_APR / 365, 2),
        "dry_powder_usd": round(wallet_usd, 2), "dry_powder_pct": round(100 * wallet_usd / nav, 1) if nav > 0 else None,
        "realized_pnl_7d": round(realized7, 2) if realized7 is not None else None,
        # FCR proxy = net fees 7d vs |realized loss 7d| — PARTIAL: IL tak terpisah, gas tak tercatat
        "fee_coverage_ratio": (round(fee7 / abs(realized7), 2) if (realized7 is not None and realized7 < -0.5) else
                               ("INF" if (realized7 is not None and realized7 >= -0.5) else None)),
        "fcr_label": "PARTIAL",
        "mdd_pct": round(100 * mdd, 2), "open_bot": len(open_bot), "open_onchain": len(open_oc),
        "only_bot": sorted(only_bot), "only_onchain": sorted(only_oc), "v4_empty_shells": shells,
        "reconcile": reconcile, "wallet_label": wallet_lbl, "weth_px": round(oc["wethPx"], 4),
    }
    hist.append(row)
    tmp = HIST.with_suffix(".tmp")
    tmp.write_text("\n".join(json.dumps(r) for r in hist) + "\n", encoding="utf-8")
    tmp.replace(HIST)

    # --- stdout 1 baris (cron no_agent delivers verbatim) ---
    d1 = f"{row['nav_1d']:+.2f}" if row["nav_1d"] is not None else "n/a"
    flag = "" if reconcile == "VERIFIED" else f" ⚠️recon={reconcile}(bot-only={len(only_bot)},oc-only={len(only_oc)})"
    dp = row["dry_powder_pct"]
    dpflag = " ⚠️drypowder rendah" if (dp is not None and dp < 10) else ""
    fcr = f" | FCR(proxy) {row['fee_coverage_ratio']}" if row["fee_coverage_ratio"] is not None else ""
    print(f"NAV {today}: ${nav:,.0f} ({d1} 1d) | LP ${lp_value:,.0f}+fee ${lp_fees:,.0f} | "
          f"wallet ${wallet_usd:,.0f} ({dp}% NAV) | util {row['util_pct']}% | fee7d {row['fee7d_per_day']}/h "
          f"({row['fee_per_100nav_day']}/$100/h){fcr} | PnL all-time {row['pnl_all_time']:+,.2f} | "
          f"mdd {row['mdd_pct']}% | bench5% {row['bench_5apr_day']}/h{dpflag}{flag}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"nav-digest ERROR: {type(e).__name__}: {e}")
        sys.exit(1)
