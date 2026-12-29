#!/usr/bin/env python3
"""Backtest OOS zombie reaper — replay siklus fee-dead historis (read-only).

Metodologi (jujur soal asumsi):
- Kohort: siklus closed di 4663 dengan fee akumulasi <$1 (proxy fee-dead, sama dgn reaper).
- Asumsi LINEAR DRIFT: loss(t) ~= loss_aktual * (t/umur_close). Dilabel eksplisit,
  bukan klaim presisi — dipakai hanya utk membandingkan skenario threshold.
- Sweep H (jam sejak open saat reaper close): 24/48/72/96/120/168.
  saved(loss) = loss_aktual * (1 - H/U) utk U >= H; posisi profit-maker fee-dead
  yang terpotong dihitung sebagai COST (profit * (1 - H/U)).
- OOS event nyata: mass-close 10/12 (posisi tua 326-806h) — loss aktual pembanding.
"""
import json
from datetime import datetime, timezone

BOT = "data/bot.json"
HOURS = [24, 48, 72, 96, 120, 168]
CHAIN = 4663

b = json.load(open(BOT, encoding="utf-8"))
pos = [p for p in b["positions"] if p.get("chain_id") == CHAIN and p.get("status") == "closed"]

# ledger per token
led = {}
for l in b["ledger"]:
    if l.get("chain_id") != CHAIN or l.get("internal"):
        continue
    led.setdefault(str(l.get("token_id")), []).append(l)

cycles = []
for p in pos:
    tid = str(p["token_id"])
    rows = led.get(tid, [])
    dep = sum(x["usd"] for x in rows if x["kind"] == "deposit")
    if dep <= 1:
        continue
    wd = sum(x["usd"] for x in rows if x["kind"] == "withdrawal")
    fe = sum(x["usd"] for x in rows if x["kind"] == "fee_claim")
    opened, closed = p["opened_at"], p["closed_at"]
    if not closed:
        continue
    age_h = (closed - opened) / 3.6e6
    if age_h < 24:
        continue  # terlalu pendek utk simulasi threshold mana pun
    cycles.append({
        "tid": tid, "dep": dep, "wd": wd, "fee": fe,
        "pnl": wd + fe - dep, "age": age_h,
        "opened": opened, "closed": closed,
        "fee_dead": fe < 1.0,
        "closed_iso": datetime.fromtimestamp(closed / 1000, timezone.utc).strftime("%Y-%m-%d"),
    })

fd = [c for c in cycles if c["fee_dead"]]
print(f"total closed siklus dgn dep>=$1 & umur>=24h: n={len(cycles)}")
print(f"fee-dead (fee<$1): n={len(fd)}  dep-total=${sum(c['dep'] for c in fd):,.0f}  pnl-total=${sum(c['pnl'] for c in fd):,.0f}")

# ---- Kohort umur (fee-dead) ----
print("\n=== KOHORT UMUR-CLOSE fee-dead ===")
buckets = [(0, 72), (72, 120), (120, 240), (240, 10000)]
for lo, hi in buckets:
    g = [c for c in fd if lo <= c["age"] < hi]
    if not g:
        continue
    ml = sum(-c["pnl"] / c["dep"] for c in g) / len(g) * 100
    loss = sum(c["pnl"] for c in g)
    print(f"umur {lo:>3}-{hi:>5}h: n={len(g):4d}  mean-loss%={ml:7.1f}  pnl=${loss:,.0f}")

# ---- Sweep threshold ----
print("\n=== SWEEP THRESHOLD H (asumsi drift linear) ===")
print("H(jam) | n_diselamatkan | saved_loss | cut_profit | NET")
for H in HOURS:
    saved = cut = 0.0
    n_save = n_cut = 0
    for c in fd:
        U = c["age"]
        if U < H:
            continue  # reaper tidak menyentuh (close aktual lebih awal)
        frac = 1 - H / U
        if c["pnl"] < 0:
            saved += -c["pnl"] * frac
            n_save += 1
        elif c["pnl"] > 0:
            cut += c["pnl"] * frac  # profit fee-dead yang terpotong
            n_cut += 1
    print(f"{H:6d} | {n_save:15d} | ${saved:10,.0f} | ${cut:10,.0f} | ${saved - cut:,.0f}")

# ---- OOS event 10/12 ----
print("\n=== OOS: mass-close 10/12 (purge tua) ===")
oos = [c for c in fd if c["closed_iso"] == "2026-12-10" and c["age"] > 300]
act = sum(c["pnl"] for c in oos)
print(f"n={len(oos)}  loss aktual=${act:,.0f}  (umur {min(c['age'] for c in oos):.0f}-{max(c['age'] for c in oos):.0f}h)")
for H in (48, 72, 96):
    sim = 0.0
    for c in oos:
        if c["age"] >= H:
            # close di umur H → loss proporsional (linear), skenario reaper sejak posisi dibuka
            sim += c["pnl"] * H / c["age"]
    print(f"  H={H}h → estimasi loss=${sim:,.0f} (hemat ~${act - sim:,.0f} = {(1 - sim / act) * 100:.0f}%)" if act else "")

# ---- Sanity: posisi fee-hidup TIDAK disentuh reaper ----
fh = [c for c in cycles if not c["fee_dead"]]
fh_profit = sum(c["pnl"] for c in fh if c["pnl"] > 0)
print(f"\nfee-hidup: n={len(fh)}  pnl-total=${sum(c['pnl'] for c in fh):,.0f}  (reaper TIDAK menyentuh — aman)")
