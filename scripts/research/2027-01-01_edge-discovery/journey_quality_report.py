#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
JOURNEY QUALITY REPORT — mingguan, READ-ONLY (GPT ronde-9 requirement).
Audit kualitas data position_journey.jsonl: coverage, completeness per field,
ds_fail, gap/duplikasi jam, jumlah POOL INDEPENDEN (bukan jumlah posisi),
flips inRange, top value-drop antar snapshot. Nol imputasi; semuanya diukur.
Output: 1 blok ringkas (cron no_agent mengirim verbatim tiap Minggu 08:10).
"""
import json, datetime
from pathlib import Path

PF = Path("D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/data/pool_forensics")
SRC = PF / "position_journey.jsonl"
FIELDS = ["val", "fees", "inRange", "liq", "vol24", "vol1h", "px24", "px1h"]


def hr(s):
    return datetime.datetime.strptime(s, "%Y-%m-%dT%H")


def main():
    if not SRC.exists():
        print("JOURNEY-QUALITY: belum ada data (position_journey.jsonl kosong)")
        return
    rows = [json.loads(l) for l in SRC.read_text(encoding="utf-8").splitlines() if l.strip()]
    if not rows:
        print("JOURNEY-QUALITY: belum ada data (0 baris)")
        return

    # --- coverage jam ---
    hours = [r["hour"] for r in rows]
    dup_hours = len(hours) - len(set(hours))
    h0, h1 = hr(min(hours)), hr(max(hours))
    expected = int((h1 - h0).total_seconds() // 3600) + 1
    missing = expected - len(set(hours))
    span = f"{min(hours)}..{max(hours)}"

    # --- posisi & POOL INDEPENDEN (catatan GPT: 11 posisi != 11 pool) ---
    latest = rows[-1]
    tids_last = {p["tid"] for p in latest["positions"]}
    pools_last = {p.get("pool") for p in latest["positions"] if p.get("pool")}
    tids_first = {p["tid"] for p in rows[0]["positions"]}
    closed_in_window = len(tids_first - tids_last)
    sym_of = {}
    for r in rows:
        for p in r["positions"]:
            if p.get("sym"):
                sym_of[p["tid"]] = p["sym"]

    # --- completeness per field (semua snapshot posisi digabung) ---
    comp = {}
    for f in FIELDS:
        seen = tot = 0
        for r in rows:
            for p in r["positions"]:
                tot += 1
                if p.get(f) is not None:
                    seen += 1
        comp[f] = f"{100*seen/tot:.0f}%" if tot else "-"

    # --- ds_fail ---
    fail_events = sum(len(r.get("ds_fail") or []) for r in rows)
    fail_pools = {a for r in rows for a in (r.get("ds_fail") or [])}

    # --- flips inRange & top value drop (per tid, antar snapshot berurutan) ---
    flips = 0
    drops = []  # (delta_val, tid, hour, sym)
    by_tid = {}
    for r in rows:
        for p in r["positions"]:
            by_tid.setdefault(p["tid"], []).append((r["hour"], p))
    for tid, seq in by_tid.items():
        for (h1_, p1), (h2_, p2) in zip(seq, seq[1:]):
            if p1.get("inRange") is not None and p2.get("inRange") is not None \
                    and p1["inRange"] != p2["inRange"]:
                flips += 1
            if p1.get("val") is not None and p2.get("val") is not None:
                d = p2["val"] - p1["val"]
                drops.append((d, tid, h2_, sym_of.get(tid, "?")))
    drops.sort()

    # --- exit proximity (GPT ronde-10): posisi hilang dari snapshot terakhir = keluar ---
    # ukur jarak jam antara snapshot terakhir posisi dan snapshot terakhir file.
    last_hour = max(hours)
    exits = []
    seen_tids = set()
    for r in rows:
        for p in r["positions"]:
            seen_tids.add(p["tid"])
    for tid in (tids_first - tids_last):
        # cari snapshot terakhir posisi ini
        last_seen = None
        sym = sym_of.get(tid, "?")
        for r in rows:
            if any(p["tid"] == tid for p in r["positions"]):
                last_seen = r["hour"]
        if last_seen:
            gap = int((hr(last_hour) - hr(last_seen)).total_seconds() // 3600)
            exits.append((tid, sym, last_seen, gap))
    exit_note = f"exit-in-window={len(exits)}" + (
        f" (gap-max {max(e[3] for e in exits)}j)" if exits else "")

    # --- anomali ---
    notes = []
    if dup_hours:
        notes.append(f"DUP {dup_hours} jam")
    if missing > 0:
        notes.append(f"GAP {missing} jam")
    if not notes:
        notes.append("tanpa gap/dup")

    print(f"JOURNEY-QUALITY rows={len(rows)} jam={span} ({notes[0]}) | "
          f"pos-now={len(tids_last)} POOL-INDEPENDEN={len(pools_last)} "
          f"closed-in-window={closed_in_window} {exit_note} | ds_fail={fail_events} ev/"
          f"{len(fail_pools)} pool | flips-inRange={flips}")
    print("  completeness: " + " ".join(f"{k}={v}" for k, v in comp.items()))
    for d, tid, h, sym in drops[:3]:
        if d >= -0.01:
            break
        print(f"  topdrop {sym}|{tid} {h}: {d:+.2f} USD antar-snapshot")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"JOURNEY-QUALITY ERROR: {type(e).__name__}: {str(e)[:200]}")
        raise SystemExit(1)
