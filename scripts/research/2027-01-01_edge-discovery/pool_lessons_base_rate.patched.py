#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
POOL LESSONS — atribusi menang/kalah + antisipasi (unicrit v5).
Input : data/pool_forensics/pool_close.jsonl (dari pool_forensics_logger.py)
Output: data/pool_forensics/LEARNINGS.md (rewrite) + digest stdout DETERMINISTIK
        (untuk cron monitor_script: output berubah HANYA saat data berubah).
Klasifikasi: WIN pnl>=+$0.5 | LOSS pnl<=-$0.5 | BE di antaranya | FEE-STAR total fee>=+$2.
Atribusi: bandingkan atribut entry/exit kelompok vs base-rate semua posisi.
Semua rule output berstatus KANDIDAT — wajib uji OOS sebelum jadi gate (aturan user).
"""
import json
from pathlib import Path

HERE = Path(__file__).parent            # scripts/
PF_DIR = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/pool_forensics")
SRC = PF_DIR / "pool_close.jsonl"
OUT = PF_DIR / "LEARNINGS.md"
WIN_T, LOSS_T, FEE_T = 0.5, -0.5, 2.0

def pct(part, whole):
    return f"{100*part/whole:.0f}%" if whole else "-"

def attr_of(r):
    e = r.get("entry") or {}
    a = r.get("entry_advisor") or {}
    g = e.get("gmvn") or {}
    d = r.get("exit_dex") or {}
    vl = a.get("vol_over_tvl") if a.get("vol_over_tvl") is not None else g.get("vol_over_tvl")
    px24 = a.get("px_24h") if a.get("px_24h") is not None else g.get("px_24h_pct")
    dump = e.get("dump_pct")
    return {
        "sym": r.get("symbol"), "tid": r.get("token_id"),
        "pnl": r["realized_pnl_usd"], "fee": max(r.get("fee_claim_usd") or 0, r.get("fee_snapshot_peak_usd") or 0),
        "mode": e.get("mode") or ("ladder" if "ladder" in (r.get("entry_copyfarm") or {}) else "lain"),
        "side": e.get("side") or (r.get("entry_copyfarm") or {}).get("side"),
        "vl": vl, "px24": px24, "dump": dump,
        "exit_vl": d.get("vol_over_liq"), "exit_px24": d.get("px_24h_pct"),
        "exit_vol1h": d.get("vol1h_usd"), "hold": r.get("hold_h") or 0,
        "tier": r.get("fee_tier"), "proto": r.get("protocol"),
    }

def main():
    rows = [json.loads(l) for l in SRC.read_text(encoding="utf-8").splitlines() if l.strip()]
    A = [attr_of(r) for r in rows]
    wins = [x for x in A if x["pnl"] >= WIN_T]
    loss = [x for x in A if x["pnl"] <= LOSS_T]
    be   = [x for x in A if LOSS_T < x["pnl"] < WIN_T]
    stars = [x for x in A if x["fee"] >= FEE_T]
    n = len(A)

    L = ["# LEARNINGS — atribusi menang/kalah posisi LP unicrit", "",
         f"Dibuat otomatis dari pool_close.jsonl (n={n}). Rule = KANDIDAT, wajib OOS sebelum gate.", ""]
    L.append(f"## Distribusi: WIN {len(wins)} | BE {len(be)} | LOSS {len(loss)} | fee-star(≥$2) {len(stars)}")
    L.append("")
    L.append("| # | simbol | tid | pnl | fee | mode/side | VL entry | px24h entry | dump% | VL exit | px24h exit | hold j |")
    L.append("|---|--------|-----|-----|-----|-----------|----------|-------------|-------|---------|------------|--------|")
    for tag, grp in (("WIN", wins), ("LOSS", loss)):
        for x in sorted(grp, key=lambda x: -x["pnl"] * (1 if tag == "WIN" else -1)):
            L.append(f"| {tag} | {x['sym']} | {x['tid']} | {x['pnl']:+.2f} | {x['fee']:.2f} | {x['mode']}/{x['side']} | "
                     f"{round(x['vl'],2) if x['vl'] is not None else '-'} | {round(x['px24'],1) if x['px24'] is not None else '-'} | "
                     f"{round(x['dump'],1) if x['dump'] is not None else '-'} | {round(x['exit_vl'],2) if x['exit_vl'] is not None else '-'} | "
                     f"{round(x['exit_px24'],1) if x['exit_px24'] is not None else '-'} | {x['hold']:.1f} |")
    L.append("")

    def rate(grp, fn):
        return sum(1 for x in grp if fn(x)) / len(grp) if grp else None

    checks = [
        ("VL entry ≥1", lambda x: (x["vl"] or 0) >= 1),
        ("entry px24h turun (<-5%)", lambda x: (x["px24"] is not None and x["px24"] < -5)),
        ("dump ke range ≥30%", lambda x: x["dump"] is not None and abs(x["dump"]) >= 30),
        ("exit pool sekarat (VL<0.15)", lambda x: x["exit_vl"] is not None and x["exit_vl"] < 0.15),
        ("exit px24h jatuh (<-10%)", lambda x: x["exit_px24"] is not None and x["exit_px24"] < -10),
        ("hold <12j", lambda x: x["hold"] < 12),
        ("single-sided", lambda x: x["side"] == "bid" or x["side"] == "ask" or "single" in (x["mode"] or "")),
    ]
    L.append("## Atribusi (share atribut per kelompok)")
    L.append("| atribut | WIN | BE | LOSS | semua |")
    L.append("|---------|-----|----|------|-------|")
    for name, fn in checks:
        L.append(f"| {name} | {pct(sum(1 for x in wins if fn(x)),len(wins))} | {pct(sum(1 for x in be if fn(x)),len(be))} | "
                 f"{pct(sum(1 for x in loss if fn(x)),len(loss))} | {pct(sum(1 for x in A if fn(x)),n)} |")
    L.append("")
    L.append("## Antisipasi (kandidat rule — dikoreksi base-rate)")
    L.append("")
    # Koreksi 01/01 (audit pseudo-replikasi): rule lama memakai gap WIN-vs-LOSS, tanpa
    # base-rate → "VL entry>=1 WIN-driver" ternyata artefak (win-rate dalam grup VL>=1
    # 7% ≈ base-rate 8%). Sekarang: rate KONDISIONAL dalam grup atribut dibandingkan ke
    # base-rate-nya sendiri; lift = kondisional/base; grup <5 posisi di-skip.
    base_win = len(wins) / n if n else 0.0
    base_loss = len(loss) / n if n else 0.0
    MARGIN, MIN_N = 0.10, 5
    for name, fn in checks:
        grp = [x for x in A if fn(x)]
        na = len(grp)
        if na < MIN_N:
            continue
        nw = sum(1 for x in grp if x["pnl"] >= WIN_T)
        nl = sum(1 for x in grp if x["pnl"] <= LOSS_T)
        wl, ll = nw / na, nl / na
        if wl >= base_win + MARGIN:
            lift_w = (wl / base_win) if base_win else 0.0
            L.append(f"- WIN-driver: **{name}** — win-rate dalam grup {pct(nw,na)} vs base {pct(len(wins),n)} "
                     f"(lift {lift_w:.1f}x, n grup={na}) → pertahankan/prioritaskan. (KANDIDAT, wajib OOS)")
        if ll >= base_loss + MARGIN:
            lift_l = (ll / base_loss) if base_loss else 0.0
            L.append(f"- LOSS-magnet: **{name}** — loss-rate dalam grup {pct(nl,na)} vs base {pct(len(loss),n)} "
                     f"(lift {lift_l:.1f}x, n grup={na}) → pertimbangkan skip/sistem awas saat entry memenuhi ini. (KANDIDAT, wajib OOS)")
    L.append("")
    L.append("Catatan: n masih kecil — angka atribusi = hipotesis terukur, bukan keputusan.")

    OUT.write_text("\n".join(L) + "\n", encoding="utf-8")

    # digest deterministik (monitor cron: berubah hanya saat data berubah)
    print(f"POOL-LESSONS n={n} win={len(wins)} be={len(be)} loss={len(loss)} stars={len(stars)}")
    for x in sorted(wins, key=lambda x: -x["pnl"])[:5]:
        print(f"W|{x['sym']}|{x['tid']}|{x['pnl']:+.2f}|fee {x['fee']:.2f}")
    for x in sorted(loss, key=lambda x: x["pnl"])[:5]:
        print(f"L|{x['sym']}|{x['tid']}|{x['pnl']:+.2f}|fee {x['fee']:.2f}")

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"pool-lessons ERROR: {type(e).__name__}: {e}")
        raise SystemExit(1)
