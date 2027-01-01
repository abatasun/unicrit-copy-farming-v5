#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
AUDIT READ-ONLY (opsi A): BE Capital Efficiency + Pseudo-Replication.
Input : data/pool_forensics/pool_close.jsonl
Output: BE_CAPITAL_EFFICIENCY_AUDIT.md + PSEUDO_REPLICATION_AUDIT.md (di folder yang sama).
TIDAK menyentuh LEARNINGS.md, bot, cron, config, atau parameter apapun.
Definisi klasifikasi DISAMAKAN dengan pool_lessons.py via import (sumber definisi tunggal).
Output deterministik: tanpa timestamp runtime, sort eksplisit, SHA256 input dicatat.
"""
import json
import sys
import hashlib
import statistics
from pathlib import Path
from collections import defaultdict

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import pool_lessons as PL  # WIN_T/LOSS_T/FEE_T + attr_of — definisi identik dgn lessons live

PF = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/pool_forensics")
SRC = PF / "pool_close.jsonl"
OUT_BE = PF / "BE_CAPITAL_EFFICIENCY_AUDIT.md"
OUT_PR = PF / "PSEUDO_REPLICATION_AUDIT.md"
APR_BASELINE = 0.05  # ASUMSI EKSPLISIT utk opportunity cost (yield stable ~5% APR) — parameter, bukan data


def load():
    raw = SRC.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()[:16]
    rows = [json.loads(l) for l in raw.decode("utf-8").splitlines() if l.strip()]
    return sha, rows


def f2(x):
    return "-" if x is None else f"{x:.2f}"


def money(x):
    return "-" if x is None else f"{x:+.2f}"


def days(h):
    return (h or 0) / 24.0


def main():
    sha, rows = load()
    by_tid = {r["token_id"]: r for r in rows}
    A = [PL.attr_of(r) for r in rows]
    wins = [x for x in A if x["pnl"] >= PL.WIN_T]
    loss = [x for x in A if x["pnl"] <= PL.LOSS_T]
    be = [x for x in A if PL.LOSS_T < x["pnl"] < PL.WIN_T]
    n = len(A)

    # ============ tambahkan metrik efisiensi ke tiap posisi ============
    def enrich(x):
        r = by_tid[x["tid"]]
        dep = r.get("dep_usd") or 0.0
        hold = x["hold"] or 0.0
        d = days(hold)
        fee_used = x["fee"]  # = max(claim, peak) — persis definisi lessons
        fee_day = (fee_used / d) if d > 0 else None
        fee100 = (100.0 * fee_used / dep) if dep > 0 else None           # $ per $100 modal (total)
        fee100_day = (fee100 / d) if (fee100 is not None and d > 0) else None  # $ per $100 per hari
        ret_day = (100.0 * x["pnl"] / dep / d) if (dep > 0 and d > 0) else None  # % per hari
        cap_hours = dep * hold  # dollar-jam: modal x lama terkunci
        opp = dep * APR_BASELINE * d  # opportunity cost vs hold stable (asumsi 5% APR)
        # cek integritas: fee_per_day_usd milik logger vs recompute
        logger_fpd = r.get("fee_per_day_usd")
        mismatch = (logger_fpd is not None and fee_day is not None
                    and abs(logger_fpd - fee_day) > 0.01 + 0.05 * max(abs(logger_fpd), abs(fee_day)))
        x.update(dep=dep, d=d, fee_day=fee_day, fee100=fee100, fee100_day=fee100_day,
                 ret_day=ret_day, cap_hours=cap_hours, opp=opp,
                 logger_fpd=logger_fpd, fpd_mismatch=mismatch, pool=r.get("pool_address", ""))
        return x

    A = [enrich(x) for x in A]
    wins = [x for x in A if x["pnl"] >= PL.WIN_T]
    loss = [x for x in A if x["pnl"] <= PL.LOSS_T]
    be = [x for x in A if PL.LOSS_T < x["pnl"] < PL.WIN_T]

    total_cap_hours = sum(x["cap_hours"] for x in A) or 1.0
    be_cap_hours = sum(x["cap_hours"] for x in be)
    be_share = 100.0 * be_cap_hours / total_cap_hours

    # fee-only income: fee >= $2 tapi pnl masih di band BE
    fee_star_be = [x for x in be if x["fee"] >= PL.FEE_T]

    mm = [x for x in A if x["fpd_mismatch"]]

    def med(grp, key):
        vals = [x[key] for x in grp if x[key] is not None]
        return statistics.median(vals) if vals else None

    # ================= LAPORAN 1: BE CAPITAL EFFICIENCY =================
    L = []
    L.append("# BE CAPITAL EFFICIENCY AUDIT — posisi impas unicrit (READ-ONLY)")
    L.append("")
    L.append(f"Input: pool_close.jsonl sha256:{sha} n={n}. Klasifikasi identik dgn pool_lessons.py")
    L.append(f"(WIN>=+${PL.WIN_T:.2f} | LOSS<=${PL.LOSS_T:.2f} | BE di antaranya). ASUMSI opportunity")
    L.append(f"cost = {APR_BASELINE*100:.0f}% APR stable (parameter audit, bukan data on-chain).")
    L.append("")
    L.append(f"## Ringkas: BE {len(be)}/{n} posisi = {100*len(be)/max(n,1):.0f}% jumlah, "
             f"**{be_share:.0f}% dari seluruh dollar-jam modal**")
    L.append("")
    L.append("| metrik | WIN | BE | LOSS |")
    L.append("|--------|-----|----|------|")
    L.append(f"| n posisi | {len(wins)} | {len(be)} | {len(loss)} |")
    L.append(f"| median hold (j) | {f2(med(wins,'hold'))} | {f2(med(be,'hold'))} | {f2(med(loss,'hold'))} |")
    L.append(f"| median dep ($) | {f2(med(wins,'dep'))} | {f2(med(be,'dep'))} | {f2(med(loss,'dep'))} |")
    L.append(f"| median fee/hari ($) | {f2(med(wins,'fee_day'))} | {f2(med(be,'fee_day'))} | {f2(med(loss,'fee_day'))} |")
    L.append(f"| median fee/$100/hari ($) | {f2(med(wins,'fee100_day'))} | {f2(med(be,'fee100_day'))} | {f2(med(loss,'fee100_day'))} |")
    L.append(f"| median return/hari (%) | {f2(med(wins,'ret_day'))} | {f2(med(be,'ret_day'))} | {f2(med(loss,'ret_day'))} |")
    L.append("")
    L.append(f"## BE capital drag (dollar-jam & opportunity cost @{APR_BASELINE*100:.0f}% APR)")
    L.append("")
    L.append(f"- Total dollar-jam semua posisi: {total_cap_hours:,.0f} $h; diserap cluster BE: "
             f"{be_cap_hours:,.0f} $h ({be_share:.0f}%).")
    be_opp = sum(x["opp"] for x in be)
    all_opp = sum(x["opp"] for x in A)
    L.append(f"- Opportunity cost cluster BE @{APR_BASELINE*100:.0f}% APR: **${be_opp:,.2f}** "
             f"(vs total seluruh posisi ${all_opp:,.2f}).")
    L.append(f"- Posisi BE ber-fee>=${PL.FEE_T:.2f} (fee satu2nya income, modal tetap nanggung): "
             f"{len(fee_star_be)} posisi.")
    L.append("")
    L.append("## Top 10 BE penyerap dollar-jam (modal-matian terbesar)")
    L.append("")
    L.append("| simbol | tid | hold j | dep $ | $h | fee $ | fee/hari $ | fee/$100/hr | opp cost $ |")
    L.append("|--------|-----|--------|-------|----|-------|------------|-------------|------------|")
    for x in sorted(be, key=lambda x: -x["cap_hours"])[:10]:
        L.append(f"| {x['sym']} | {x['tid']} | {x['hold']:.1f} | {x['dep']:.0f} | {x['cap_hours']:,.0f} | "
                 f"{f2(x['fee'])} | {f2(x['fee_day'])} | {f2(x['fee100_day'])} | {x['opp']:.2f} |")
    L.append("")
    L.append("## Integritas data")
    L.append("")
    L.append(f"- fee_per_day_usd logger vs recompute (fee_used/hold): {len(mm)} mismatch dari {n} baris"
             + (f" → {[x['tid'] for x in mm]}" if mm else " — konsisten."))
    L.append("- fee_snapshot_peak: posisi closed umumnya null (fee final = fee_claim) — sesuai pitfall")
    L.append("  tercatat: evaluasi pakai snapshot utk posisi open, ledger utk closed. Tidak ada imputasi.")
    L.append("")
    be_drag_material = be_share >= 50.0
    L.append("## Verdict")
    L.append("")
    if be_drag_material:
        L.append(f"- **ACCEPT (sebagai METRIK MONITOR, bukan gate):** cluster BE menyerap {be_share:.0f}% "
                 f"dollar-jam modal — drag material. Efisiensi modal wajib dilaporkan berkala.")
    else:
        L.append(f"- **INSUFFICIENT EVIDENCE:** BE hanya {be_share:.0f}% dollar-jam — drag belum material.")
    L.append("- TIDAK ada rekomendasi gate baru dari audit ini. Semua read-only.")
    OUT_BE.write_text("\n".join(L) + "\n", encoding="utf-8")

    # ================= LAPORAN 2: PSEUDO-REPLICATION =================
    pools = defaultdict(list)
    for r in rows:
        pools[(r.get("pool_address") or "UNKNOWN").lower()].append(r)

    def outcome(sum_pnl):
        if sum_pnl >= PL.WIN_T:
            return "WIN"
        if sum_pnl <= PL.LOSS_T:
            return "LOSS"
        return "BE"

    pool_rows = []
    for pa, rs in pools.items():
        rs_sorted = sorted(rs, key=lambda r: r.get("opened_at") or 0)
        sp = sum(r["realized_pnl_usd"] for r in rs)
        pool_rows.append({
            "pool": pa, "sym": rs_sorted[0].get("symbol"), "n": len(rs),
            "w": sum(1 for r in rs if r["realized_pnl_usd"] >= PL.WIN_T),
            "b": sum(1 for r in rs if PL.LOSS_T < r["realized_pnl_usd"] < PL.WIN_T),
            "l": sum(1 for r in rs if r["realized_pnl_usd"] <= PL.LOSS_T),
            "pnl": sp, "out": outcome(sp),
            "dep": sum(r.get("dep_usd") or 0 for r in rs),
            "hold_sum": sum(r.get("hold_h") or 0 for r in rs),
        })
    n_pools = len(pool_rows)
    dist = defaultdict(int)
    for p in pool_rows:
        dist[p["n"]] += 1

    # unit analisis: posisi vs pool
    def distinct_pools(grp):
        return len({x["pool"] for x in grp})

    # VL rule dgn unit pool: pool terpapar VL>=1 jika ADA posisi dgn VL>=1
    def vl_of_raw(r):
        a = r.get("entry_advisor") or {}
        g = (r.get("entry") or {}).get("gmvn") or {}
        return a.get("vol_over_tvl") if a.get("vol_over_tvl") is not None else g.get("vol_over_tvl")

    pool_vl1 = [p for p in pool_rows if any((vl_of_raw(r) or 0) >= 1 for r in pools[p["pool"]])]
    pv1_win = sum(1 for p in pool_vl1 if p["out"] == "WIN")
    pv1_loss = sum(1 for p in pool_vl1 if p["out"] == "LOSS")

    # posisi-level baseline (persis rumus lessons) utk pembanding
    vl1_pos = [x for x in A if (x["vl"] or 0) >= 1]
    pos_win_in_vl1 = sum(1 for x in vl1_pos if x["pnl"] >= PL.WIN_T)

    # leave-one-pool-out pada klaim WIN-driver (unit posisi, VL>=1)
    lolo = []
    for pa in sorted(pools):
        sub = [x for x in vl1_pos if x["pool"] != pa]
        sub_loss = [x for x in loss if x["pool"] != pa]
        w = sum(1 for x in sub if x["pnl"] >= PL.WIN_T)
        nw = len(sub)
        lolo.append({"pool": pa, "sym": pools[pa][0].get("symbol"),
                     "vl1_n": nw, "vl1_win": w,
                     "win_rate": (100.0 * w / nw) if nw else None,
                     "loss_n": len(sub_loss)})
    wr_full = (100.0 * pos_win_in_vl1 / len(vl1_pos)) if vl1_pos else None
    wrs = [x["win_rate"] for x in lolo if x["win_rate"] is not None]
    wr_min, wr_max = (min(wrs), max(wrs)) if wrs else (None, None)
    worst = min(lolo, key=lambda x: (x["win_rate"] is None, -(x["win_rate"] or 0)))

    P = []
    P.append("# PSEUDO-REPLICATION AUDIT — unit analisis pool vs posisi (READ-ONLY)")
    P.append("")
    P.append(f"Input: pool_close.jsonl sha256:{sha}. Unit replikasi sejati = pool_address, bukan token_id.")
    P.append("")
    P.append(f"## Ringkas: {n} posisi → **hanya {n_pools} pool independen** "
             f"(rasio {n/max(n_pools,1):.1f} posisi/pool)")
    P.append("")
    P.append("Distribusi posisi per pool: " + ", ".join(f"{k}x→{v} pool" for k, v in sorted(dist.items())))
    P.append("")
    P.append(f"| kelompok | n posisi | n pool independen |")
    P.append(f"|----------|----------|-------------------|")
    P.append(f"| WIN | {len(wins)} | {distinct_pools(wins)} |")
    P.append(f"| BE | {len(be)} | {distinct_pools(be)} |")
    P.append(f"| LOSS | {len(loss)} | {distinct_pools(loss)} |")
    P.append("")
    P.append("## Semua pool (sort pnl)")
    P.append("")
    P.append("| pool(sym) | n pos | W/B/L | pnl sum $ | dep sum $ | hold tot j | outcome pool |")
    P.append("|-----------|-------|-------|-----------|-----------|------------|--------------|")
    for p in sorted(pool_rows, key=lambda p: -p["pnl"]):
        P.append(f"| {p['sym']} | {p['n']} | {p['w']}/{p['b']}/{p['l']} | {money(p['pnl'])} | "
                 f"{p['dep']:.0f} | {p['hold_sum']:.1f} | {p['out']} |")
    P.append("")
    P.append("## Rule 'VL entry >=1 WIN-driver' — posisi-level vs pool-level")
    P.append("")
    P.append(f"- Posisi-level: {pos_win_in_vl1}/{len(vl1_pos)} WIN ({wr_full:.0f}%) di antara posisi VL>=1.")
    P.append(f"- Pool-level (pool dgn minimal 1 posisi VL>=1): {pv1_win}/{len(pool_vl1)} pool WIN, "
             f"{pv1_loss}/{len(pool_vl1)} pool LOSS.")
    P.append("")
    P.append("## Leave-one-pool-out (klaim WIN-driver, unit posisi VL>=1)")
    P.append("")
    P.append(f"- Win-rate VL>=1 full sample: {wr_full:.0f}% | rentang saat 1 pool dikeluarkan: "
             f"{wr_min:.0f}%–{wr_max:.0f}%")
    P.append(f"- Pool paling berpengaruh: **{worst['sym']}** (win-rate VL>=1 jatuh/menjadi "
             f"{worst['win_rate'] if worst['win_rate'] is not None else 0:.0f}% saat dikeluarkan, "
             f"n VL>=1 tersisa {worst['vl1_n']}).")
    P.append("")
    P.append("## Verdict")
    P.append("")
    strong = (pool_vl1 and pv1_win / len(pool_vl1) >= 0.5 and len(pool_vl1) >= 8
              and wr_min is not None and wr_min >= 40.0)
    if strong:
        P.append("- **ACCEPT utk lanjut OOS:** klaim VL>=1 bertahan di unit pool & leave-one-out.")
    else:
        P.append("- **INSUFFICIENT EVIDENCE:** klaim 'VL entry >=1 = WIN-driver' TIDAK robust terhadap")
        P.append("  pseudo-replikasi (n pool independen kecil / didominasi 1 pool). Status tetap KANDIDAT,")
        P.append("  memperkuat vonis: JANGAN jadi gate sebelum n pool independen membesar.")
    P.append("- Rule 'exit VL<0.15 LOSS-magnet': uji ulang serupa saat eval ronde 2 (n_closed>=20).")
    P.append("- TIDAK ada perubahan live. Read-only.")
    OUT_PR.write_text("\n".join(P) + "\n", encoding="utf-8")

    # stdout deterministik utk verifikasi
    print(f"AUDIT-OK sha:{sha} n={n} pools={n_pools} be_share={be_share:.0f}% "
          f"vl1_pos={pos_win_in_vl1}/{len(vl1_pos)} vl1_pool={pv1_win}/{len(pool_vl1)} "
          f"lolo_range={wr_min:.0f}-{wr_max:.0f}% mismatch_fpd={len(mm)}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"audit ERROR: {type(e).__name__}: {e}")
        raise SystemExit(1)
