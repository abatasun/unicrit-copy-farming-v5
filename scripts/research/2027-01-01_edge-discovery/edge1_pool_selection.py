#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
EDGE 1 — POOL SELECTION EDGE DISCOVERY (read-only, exploratory).
Unit analisis = POOL EVENT (pool_address), bukan posisi. n≈11 → hypothesis generation.
Semua fitur yang terekam diuji SEMUA (all-run-all-report). Verdict per kandidat:
ACCEPT-AS-HYPOTHESIS / REJECT / INSUFFICIENT-EVIDENCE.
Output (data/pool_forensics/): EDGE1_POOL_SELECTION_AUDIT.md,
EDGE1_ALL_FEATURE_RESULTS.csv, EDGE1_LOO_RESULTS.csv, EDGE1_STABLE_BENCHMARK.csv
"""
import csv, hashlib, json, math
from pathlib import Path

PF = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/pool_forensics")
SRC = PF / "pool_close.jsonl"
WIN_T, LOSS_T = 0.5, -0.5
STABLE_APR = 0.05

def sha256_file(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()[:16]

def spearman(xs, ys):
    """rho + n, tahan tie."""
    pairs = [(x, y) for x, y in zip(xs, ys) if x is not None and y is not None]
    n = len(pairs)
    if n < 4:
        return None, n
    def ranks(v):
        order = sorted(range(n), key=lambda i: v[i])
        r = [0.0] * n; i = 0
        while i < n:
            j = i
            while j + 1 < n and v[order[j + 1]] == v[order[i]]:
                j += 1
            avg = (i + j) / 2 + 1
            for k in range(i, j + 1):
                r[order[k]] = avg
            i = j + 1
        return r
    rx, ry = ranks([p[0] for p in pairs]), ranks([p[1] for p in pairs])
    mx, my = sum(rx) / n, sum(ry) / n
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den = math.sqrt(sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry))
    return (num / den if den else 0.0), n

rows = [json.loads(l) for l in SRC.read_text(encoding="utf-8").splitlines() if l.strip()]

# ---------- agregasi pool ----------
pools = {}
for r in rows:
    pa = r["pool_address"]
    P = pools.setdefault(pa, {"addr": pa, "sym": r.get("symbol") or "?", "rows": []})
    P["rows"].append(r)

NUM_FEATS = [  # (key, label, getter dari SATU posisi row)
    ("vl", "VL entry", lambda r: (r.get("entry_advisor") or {}).get("vol_over_tvl")),
    ("tvl", "TVL entry $", lambda r: (r.get("entry_advisor") or {}).get("tvl_usd")),
    ("vol24", "Vol24h entry $", lambda r: (r.get("entry_advisor") or {}).get("vol24h_usd")),
    ("buyr", "Buy ratio 1h", lambda r: (r.get("entry_advisor") or {}).get("buy_ratio_1h")),
    ("px1h", "Px 1h entry %", lambda r: (r.get("entry_advisor") or {}).get("px_1h")),
    ("px24", "Px 24h entry %", lambda r: (r.get("entry_advisor") or {}).get("px_24h")),
    ("width", "Width %", lambda r: (r.get("entry") or {}).get("width_pct")),
    ("dump", "Dump % (pre-entry)", lambda r: (r.get("entry") or {}).get("dump_pct")),
    ("x_liq", "Exit liq $", lambda r: (r.get("exit_dex") or {}).get("liq_usd")),
    ("x_vol1h", "Exit vol1h $", lambda r: (r.get("exit_dex") or {}).get("vol1h_usd")),
    ("x_vl", "Exit vol/liq", lambda r: (r.get("exit_dex") or {}).get("vol_over_liq")),
    ("x_px6", "Exit px6h %", lambda r: (r.get("exit_dex") or {}).get("px_6h_pct")),
    ("x_px24", "Exit px24h %", lambda r: (r.get("exit_dex") or {}).get("px_24h_pct")),
    ("bs_imb", "Exit buy/sell imbalance", lambda r: (
        lambda b, s: ((b - s) / (b + s) if (b or 0) + (s or 0) > 0 else None))(
        (r.get("exit_dex") or {}).get("buys_24h"), (r.get("exit_dex") or {}).get("sells_24h"))),
]
CAT_FEATS = [
    ("mode", lambda r: (r.get("entry") or {}).get("mode")),
    ("side", lambda r: (r.get("entry") or {}).get("side")),
    ("protocol", lambda r: r.get("protocol")),
    ("fee_tier", lambda r: r.get("fee_tier")),
    ("advice_key", lambda r: (r.get("entry_advisor") or {}).get("advice_key")),
    ("direction", lambda r: (r.get("entry_advisor") or {}).get("direction")),
]

A = []  # satu baris per pool
for pa, P in pools.items():
    rs = sorted(P["rows"], key=lambda r: (r.get("opened_at") or 0))
    first, last = rs[0], rs[-1]
    pnl = sum(r.get("realized_pnl_usd") or 0 for r in rs)
    fee = sum(max(r.get("fee_claim_usd") or 0, r.get("fee_snapshot_peak_usd") or 0) for r in rs)
    dep = sum(r.get("dep_usd") or 0 for r in rs)
    dep_days = sum((r.get("dep_usd") or 0) * (r.get("hold_h") or 0) / 24 for r in rs)
    hold_tot = sum(r.get("hold_h") or 0 for r in rs)
    outcome = "WIN" if pnl >= WIN_T else ("LOSS" if pnl <= LOSS_T else "BE")
    d = {"addr": pa, "sym": P["sym"], "n": len(rs), "outcome": outcome,
         "pnl": round(pnl, 2), "fee": round(fee, 2), "dep": round(dep, 2),
         "dep_days": round(dep_days, 2),
         "pnl_per100day": round(100 * pnl / dep_days, 3) if dep_days > 0 else None,
         "fee_per100day": round(100 * fee / dep_days, 3) if dep_days > 0 else None,
         "hold_tot_h": round(hold_tot, 1)}
    for k, _, g in NUM_FEATS:
        d[k] = g(first)
    for k, g in CAT_FEATS:
        v = g(first)
        d[k] = v if (v is not None and v != "") else None
    # exit = posisi TERAKHIR tertutup
    for k in ("x_liq", "x_vol1h", "x_vl", "x_px6", "x_px24", "bs_imb"):
        d[k] = dict((kk, _, gg) for kk, _, gg in NUM_FEATS)[k] if False else next(gg for kk, _, gg in NUM_FEATS if kk == k)(last)
    A.append(d)
A.sort(key=lambda d: d["addr"])
n_pool = len(A)

hash_in = sha256_file(SRC)

# ---------- CSV 1: all-feature per pool ----------
with open(PF / "EDGE1_ALL_FEATURE_RESULTS.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["pool", "sym", "n_pos", "outcome", "pnl_sum", "fee_sum", "dep_sum", "dep_days",
                "pnl_per100day", "fee_per100day", "hold_tot_h"] + [k for k, _, _ in NUM_FEATS]
               + [k for k, _ in CAT_FEATS])
    for d in A:
        w.writerow([d["addr"][:10], d["sym"], d["n"], d["outcome"], d["pnl"], d["fee"], d["dep"],
                    d["dep_days"], d["pnl_per100day"], d["fee_per100day"], d["hold_tot_h"]]
                   + [d[k] for k, _, _ in NUM_FEATS] + [d[k] for k, _ in CAT_FEATS])

# ---------- korelasi fitur vs outcome ----------
Y1 = [d["pnl_per100day"] for d in A]
Y2 = [d["pnl"] for d in A]
feats_res = []
for k, label, _ in NUM_FEATS:
    xs = [d[k] for d in A]
    rho1, n1 = spearman(xs, Y1)
    rho2, n2 = spearman(xs, Y2)
    missing = sum(1 for x in xs if x is None)
    feats_res.append({"k": k, "label": label, "rho": rho1, "n": n1, "missing": missing, "rho_pnl": rho2})
feats_res.sort(key=lambda f: -(abs(f["rho"]) if f["rho"] is not None else -1))

# ---------- LOO ----------
loo_rows = []
for f in feats_res:
    if f["rho"] is None or f["n"] < 8:
        continue
    xs = [(d[f["k"]], d["pnl_per100day"], d["sym"]) for d in A if d[f["k"]] is not None]
    for i in range(len(xs)):
        sub = xs[:i] + xs[i + 1:]
        rho_wo, _ = spearman([s[0] for s in sub], [s[1] for s in sub])
        loo_rows.append({"k": f["k"], "label": f["label"], "out": xs[i][2][:10],
                         "rho_full": round(f["rho"], 3), "rho_wo": round(rho_wo, 3) if rho_wo is not None else None})
with open(PF / "EDGE1_LOO_RESULTS.csv", "w", newline="", encoding="utf-8") as fo:
    w = csv.writer(fo)
    w.writerow(["feature", "label", "removed_pool", "rho_full", "rho_without"])
    for r in loo_rows:
        w.writerow([r["k"], r["label"], r["out"], r["rho_full"], r["rho_wo"]])

# verdict per fitur
def verdict(f):
    if f["rho"] is None or f["missing"] > n_pool / 2 or f["n"] < 8:
        return "INSUFFICIENT EVIDENCE (data tipis)"
    ar = abs(f["rho"])
    same = [r for r in loo_rows if r["k"] == f["k"] and r["rho_wo"] is not None]
    if not same:
        return "INSUFFICIENT EVIDENCE"
    cons = sum(1 for r in same if (r["rho_wo"] > 0) == (f["rho"] > 0)) / len(same)
    med = sorted(abs(r["rho_wo"]) for r in same)[len(same) // 2]
    if ar >= 0.5 and cons >= 0.7 and med >= 0.35:
        return "ACCEPT AS HYPOTHESIS"
    if ar < 0.3 and cons >= 0.7:
        return "REJECT (tidak ada sinyal)"
    return "INSUFFICIENT EVIDENCE"

for f in feats_res:
    f["verdict"] = verdict(f)

# ---------- CSV stable benchmark ----------
bench_rows = []
for d in A:
    opp = d["dep_days"] * STABLE_APR / 365
    bench_rows.append({"pool": d["addr"][:10], "sym": d["sym"], "dep_days": d["dep_days"],
                       "opp_5apr": round(opp, 2), "pnl": d["pnl"],
                       "pnl_minus_opp": round(d["pnl"] - opp, 2),
                       "beat_stable": d["pnl"] - opp > 0})
with open(PF / "EDGE1_STABLE_BENCHMARK.csv", "w", newline="", encoding="utf-8") as fo:
    w = csv.writer(fo)
    w.writerow(["pool", "sym", "dep_days", "opp_cost_5apr", "pnl_sum", "pnl_minus_opp", "beat_stable"])
    for r in sorted(bench_rows, key=lambda r: r["pnl_minus_opp"]):
        w.writerow([r["pool"], r["sym"], r["dep_days"], r["opp_5apr"], r["pnl"], r["pnl_minus_opp"], r["beat_stable"]])

# ---------- kategorik ----------
cat_res = []
for k, _ in CAT_FEATS:
    groups = {}
    for d in A:
        v = d[k] if d[k] is not None else "MISSING"
        groups.setdefault(v, []).append(d["pnl_per100day"])
    cat_res.append((k, {g: (len(v), round(sum(v) / len(v), 2)) for g, v in sorted(groups.items())}))

# ---------- MD ----------
tot_dep_days = sum(b["dep_days"] for b in bench_rows)
tot_opp = sum(b["opp_5apr"] for b in bench_rows)
tot_pnl = sum(b["pnl"] for b in bench_rows)
beat = sum(1 for b in bench_rows if b["beat_stable"])

L = ["# EDGE 1 — POOL SELECTION EDGE DISCOVERY (READ-ONLY, EXPLORATORY)", "",
     f"Input: pool_close.jsonl sha256:{hash_in} · unit = POOL EVENT · **n={n_pool} pool** dari {len(rows)} posisi.",
     "Status: **hypothesis generation** — BUKAN proof, BUKAN gate. Semua fitur terekam diuji (all-run-all-report).", "",
     "## A. Atribusi pool-level", "",
     "| pool | n pos | outcome | pnl $ | fee $ | dep $ | dep-days | pnl/$100/hari | fee/$100/hari | hold tot (j) |",
     "|-------|-------|---------|-------|-------|-------|----------|----------------|----------------|--------------|"]
for d in sorted(A, key=lambda d: d["pnl"]):
    L.append(f"| {d['sym']}_{d['addr'][-4:]} | {d['n']} | {d['outcome']} | {d['pnl']:+.2f} | {d['fee']:.2f} | "
             f"{d['dep']:.0f} | {d['dep_days']:.0f} | {d['pnl_per100day']} | {d['fee_per100day']} | {d['hold_tot_h']} |")
L += ["", f"### Benchmark stable 5% APR (asumsi konstan, didisklosikan)",
      f"- Total dep-days {tot_dep_days:.0f} · opportunity cost ${tot_opp:.2f} · total pnl ${tot_pnl:+.2f}",
      f"- Pool yang kalah dari stable: {n_pool - beat}/{n_pool} · pool yang mengalahkan stable: **{beat}/{n_pool}**", "",
     "## B. All-feature results (Spearman vs pnl/$100/hari)", "",
     "| fitur | rho | n | missing | rho vs pnl$ | verdict |", "|-------|-----|---|---------|-------------|---------|"]
for f in feats_res:
    L.append(f"| {f['label']} | {round(f['rho'],2) if f['rho'] is not None else '-'} | {f['n']} | {f['missing']} | "
             f"{round(f['rho_pnl'],2) if f['rho_pnl'] is not None else '-'} | **{f['verdict']}** |")
L += ["", "Catatan fitur MISSING: fee/TVL entry proxy, pool age, unique traders, holder concentration,",
      "fee decay, vol acceleration — tidak terekam pada data historis; TIDAK diimprovisasi.", "",
     "## Kategorik (mean pnl/$100/hari per kelompok)", ""]
for k, groups in cat_res:
    L.append(f"- **{k}**: " + " · ".join(f"{g}={m}(n={c})" for g, (c, m) in groups.items()))
L += ["", "## C. Leave-one-pool-out (fitur dengan sinyal)", "",
      "| fitur | rho full | rentang rho tanpa-1-pool | flip tanda |", "|-------|----------|---------------------------|------------|"]
for f in feats_res:
    same = [r for r in loo_rows if r["k"] == f["k"] and r["rho_wo"] is not None]
    if not same or abs(f["rho"] or 0) < 0.3:
        continue
    vals = [r["rho_wo"] for r in same]
    cons = sum(1 for v in vals if (v > 0) == (f["rho"] > 0)) / len(vals)
    L.append(f"| {f['label']} | {f['rho']:.2f} | {min(vals):.2f} .. {max(vals):.2f} | {100 - 100*cons:.0f}% dari {len(vals)} LOO |")
L += ["", "## Verdict kandidat (konsolidasi)", ""]
hyp = [f for f in feats_res if f["verdict"].startswith("ACCEPT")]
rej = [f for f in feats_res if f["verdict"].startswith("REJECT")]
ins = [f for f in feats_res if f["verdict"].startswith("INSUFFICIENT")]
L.append(f"- ACCEPT AS HYPOTHESIS: {', '.join(f['label'] for f in hyp) if hyp else 'TIDAK ADA — dengan n=11 ini hasil yang JUJUR'}")
L.append(f"- REJECT (tidak ada sinyal): {', '.join(f['label'] for f in rej) if rej else '-'}")
L.append(f"- INSUFFICIENT EVIDENCE: {len(ins)} fitur (zona abu-abu / data tipis)")
L += ["", "## Limitations (wajib)", "",
      "- n=11 pool — pseudo-replikasi telah dikoreksi (unit pool), tapi sampel tetap kecil.",
      "- Survivorship/selection bias: data hanya pool yang DI-copy bot, bukan populasi pool.",
      "- Entry = posisi pertama, exit = posisi terakhir per pool (pilihan metodologis, didisklosikan).",
      "- Benchmark stable = asumsi 5% APR konstan, bukan data.",
      "- Tanpa kausalitas — semua korelasi deskriptif.", "",
      "TIDAK ada perubahan live. TIDAK ada gate baru. Lanjut ke Edge 2 HANYA setelah review operator."]
(PF / "EDGE1_POOL_SELECTION_AUDIT.md").write_text("\n".join(L) + "\n", encoding="utf-8")

print(f"EDGE1-OK sha:{hash_in} pools={n_pool} features_tested={len(feats_res)} "
      f"hyp={len(hyp)} rej={len(rej)} ins={len(ins)} beat_stable={beat}/{n_pool}")
for f in feats_res[:5]:
    print(f"  {f['label']}: rho={round(f['rho'],2) if f['rho'] is not None else '-'} → {f['verdict']}")
