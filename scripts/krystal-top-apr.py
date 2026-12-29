#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
krystal-top-apr.py — Scanner LP Robinhood (chain 4663) top APR dari Krystal.

ON-DEMAND saja: tidak ada cron, tidak menyentuh container/bot, tidak memanggil RPC.
Sumber: API internal Krystal (SPA) https://api.krystal.app/all/v2/lp_explorer/top_pools

PENTING (param yang benar-benar dihormati API):
  chainId   = TUNGGAL  -> kalau pakai `chainIds` (plural) filter DIABAIKAN (hasil campur chain 56/1/8453)
  limit     = page size -> `pageSize` DIABAIKAN (respons tetap full ~2.6 MB)
  sortBy=apr & orderBy=desc -> server sudah urut, script urut ulang lokal biar aman

Contoh pakai:
  python scripts/krystal-top-apr.py
  python scripts/krystal-top-apr.py --limit 50 --min-apr 1000 --min-tvl 5000
  python scripts/krystal-top-apr.py --free-only --max-dd -70      # hanya pool LP bebas, drawdown 24h > -70%
  python scripts/krystal-top-apr.py --new                          # hanya pool yang belum ada di snapshot
  python scripts/krystal-top-apr.py --json out.json --no-links
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from typing import Any

try:  # supaya emoji/ansi aman walau stdout Windows di-redirect
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
except Exception:
    pass

API = "https://api.krystal.app/all/v2/lp_explorer/top_pools"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) krystal-top-apr/1.0"
DEXSCREENER_CHAIN_SLUG = "robinhood"   # dibuktikan: api.dexscreener.com kembalikan chainId "robinhood" utk chain 4663
SNAP_DEFAULT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "krystal-apr-snap-4663.json")

# token yang dianggap bukan "meme CA" (quote/major)
QUOTES = {
    "usdg", "usdc", "usdt", "usd", "dai", "cusd", "usde", "usdce", "usdte",
    "weth", "eth", "wbnb", "bnb", "wbtc", "btc", "wsteth", "weeth", "steth", "wpol", "pol",
}
NATIVE_PSEUDO = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"


def fnum(v: Any) -> float:
    """Krystal kadang kirim angka sebagai string -> konversi aman."""
    if v is None or v == "":
        return 0.0
    if isinstance(v, (int, float)):
        return float(v)
    try:
        return float(str(v).replace(",", "").strip())
    except (TypeError, ValueError):
        return 0.0


def norm_sym(s: str) -> str:
    return "".join(ch for ch in (s or "").lower() if ch.isalnum())


def is_quote(tok: dict) -> bool:
    return norm_sym(tok.get("symbol", "")) in QUOTES or (tok.get("address", "").lower() == NATIVE_PSEUDO)


def fmt_usd(v: float) -> str:
    a = abs(v)
    if a >= 1e9:
        return f"${v/1e9:,.2f}B"
    if a >= 1e6:
        return f"${v/1e6:,.1f}M"
    if a >= 1e3:
        return f"${v/1e3:,.1f}k"
    return f"${v:,.0f}"


def fetch(chain_id: int, limit: int, timeout: int = 30) -> list[dict]:
    qs = urllib.parse.urlencode({"chainId": chain_id, "sortBy": "apr", "orderBy": "desc", "limit": limit})
    req = urllib.request.Request(API + "?" + qs, headers={"accept": "application/json", "user-agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        obj = json.loads(r.read().decode())
    rows = obj.get("result") if isinstance(obj, dict) else obj
    if not isinstance(rows, list):
        raise RuntimeError(f"bentuk respons tak terduga: {type(obj).__name__}")
    return rows


def parse(row: dict) -> dict:
    t0, t1 = row.get("token0") or {}, row.get("token1") or {}
    syms = [t0.get("symbol", "?"), t1.get("symbol", "?")]
    meme_tok = next((t for t in (t0, t1) if t and not is_quote(t)), None)
    hooks = str(row.get("hooks") or "").lower()
    free_lp = hooks in ("", "0x0000000000000000000000000000000000000000", "none", "0x0")
    addr = (meme_tok or {}).get("address", "")
    pool = row.get("poolAddress", "")
    return {
        "pool": pool,
        "protocol": row.get("protocol", ""),
        "fee": fnum(row.get("lpFee") or row.get("feeTier")),
        "tvl": fnum(row.get("tvlUsd")),
        "apr24": fnum((row.get("stat24h") or {}).get("apr")),
        "apr7d": fnum((row.get("stat7d") or {}).get("apr")),
        "apr30d": fnum((row.get("stat30d") or {}).get("apr")),
        "vol24": fnum((row.get("stat24h") or {}).get("volumeUsd")),
        "fee24": fnum((row.get("stat24h") or {}).get("feeUsd")),
        "dd24": fnum(row.get("drawdown24h")),
        "vol_vol": fnum(row.get("priceVolatility")),
        "hooks": hooks,
        "free_lp": free_lp,
        "pair": "/".join(syms),
        "meme_sym": (meme_tok or {}).get("symbol", "-") if meme_tok else "-",
        "meme_ca": addr if addr and addr.lower() != NATIVE_PSEUDO else "-",
        "link": f"https://dexscreener.com/{DEXSCREENER_CHAIN_SLUG}/{pool}" if pool else "",
    }


def load_snap(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_snap(path: str, rows: list[dict]) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({r["pool"]: {"apr": r["apr24"], "tvl": r["tvl"], "pair": r["pair"]} for r in rows if r["pool"]},
                  f, indent=1)
    os.replace(tmp, path)


def render(rows: list[dict], links: bool, title: str) -> str:
    out = [title, ""]
    out.append(f"{'#':>3} {'APR24h':>10} {'APR7d':>9} {'TVL':>10} {'VOL24h':>9} {'DD24h':>8} {'FEE':>5} "
               f"{'pair':<20} {'LP':<6} MEME CA")
    out.append("-" * 118)
    for i, r in enumerate(rows, 1):
        lp = "free" if r["free_lp"] else "HOOK"
        out.append(f"{i:>3} {r['apr24']:>10,.1f} {r['apr7d']:>9,.1f} {fmt_usd(r['tvl']):>10} "
                   f"{fmt_usd(r['vol24']):>9} {r['dd24']:>7,.1f}% {r['fee']:>5.2f} "
                   f"{r['pair'][:20]:<20} {lp:<6} {r['meme_ca']}")
    if links:
        out.append("")
        out.append("LINKS (copy-paste):")
        for i, r in enumerate(rows, 1):
            if r["meme_ca"] != "-":
                out.append(f"  {i:>3}. {r['meme_sym']:<12} {r['meme_ca']}  {r['link']}")
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser(description="Krystal top APR pool scanner — Robinhood chain 4663 (on-demand)")
    ap.add_argument("--chain", type=int, default=4663)
    ap.add_argument("--limit", type=int, default=20, help="page size (max yang dihormati server; default 20)")
    ap.add_argument("--min-apr", type=float, default=0.0, help="filter APR 24h minimum (%%)")
    ap.add_argument("--min-tvl", type=float, default=0.0, help="filter TVL minimum (USD)")
    ap.add_argument("--max-dd", type=float, default=None, help="filter drawdown24h: hanya yang >= nilai ini (mis. -70)")
    ap.add_argument("--free-only", action="store_true", help="hanya pool LP bebas (hooks = 0x0)")
    ap.add_argument("--hook-only", action="store_true", help="hanya pool permissioned (ada hook)")
    ap.add_argument("--new", action="store_true", help="tampilkan hanya pool yang BELUM ada di snapshot")
    ap.add_argument("--delta", action="store_true", help="tampilkan juga perubahan APR vs snapshot")
    ap.add_argument("--snapshot", default=SNAP_DEFAULT)
    ap.add_argument("--no-save", action="store_true", help="jangan tulis snapshot")
    ap.add_argument("--json", metavar="PATH", help="dump hasil mentah (hasil parse) ke file JSON")
    ap.add_argument("--no-links", action="store_true")
    ap.add_argument("--watch", type=int, metavar="SEC", help="opsional: ulang tiap SEC detik (Ctrl-C stop)")
    args = ap.parse_args()

    while True:
        t0 = time.time()
        try:
            parsed = [parse(r) for r in fetch(args.chain, args.limit)]
        except Exception as e:  # noqa: BLE001
            print(f"[!] gagal ambil data: {type(e).__name__}: {e}", file=sys.stderr)
            return 2
        parsed.sort(key=lambda r: r["apr24"], reverse=True)
        ms = (time.time() - t0) * 1000

        snap = load_snap(args.snapshot)
        new_pools, deltas = [], []
        for r in parsed:
            if r["pool"] in snap:
                old = fnum(snap[r["pool"]].get("apr"))
                if old:
                    deltas.append((r, r["apr24"] - old))
            else:
                new_pools.append(r)

        rows = parsed
        if args.min_apr:
            rows = [r for r in rows if r["apr24"] >= args.min_apr]
        if args.min_tvl:
            rows = [r for r in rows if r["tvl"] >= args.min_tvl]
        if args.max_dd is not None:
            rows = [r for r in rows if r["dd24"] >= args.max_dd]
        if args.free_only:
            rows = [r for r in rows if r["free_lp"]]
        if args.hook_only:
            rows = [r for r in rows if not r["free_lp"]]
        if args.new:
            rows = [r for r in rows if r in new_pools]

        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        title = (f"Krystal top APR — chain {args.chain} — {stamp} — "
                 f"fetched {len(parsed)}/{args.limit} pool in {ms:.0f}ms — "
                 f"showing {len(rows)} (new in this fetch: {len(new_pools)})")
        if not rows:
            print(title + "\n( tidak ada pool yang lolos filter )")
        else:
            print(render(rows, not args.no_links, title))
        if args.delta and deltas:
            print("\nΔ APR24h vs snapshot:")
            for r, d in sorted(deltas, key=lambda x: abs(x[1]), reverse=True)[:15]:
                print(f"  {r['pair'][:20]:<20} {fnum(snap[r['pool']].get('apr')):>10,.1f} -> {r['apr24']:>10,.1f}  ({d:+,.1f})")

        if args.json:
            with open(args.json, "w", encoding="utf-8") as f:
                json.dump(parsed, f, indent=1)
            print(f"\n[json] {args.json}")
        if not args.no_save:
            save_snap(args.snapshot, parsed)

        if not args.watch:
            return 0
        time.sleep(args.watch)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
