#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
EDGE 1 WEEKLY RERUN v2 — silent watchdog + DELTA vs laporan sebelumnya (GPT ronde-7).
Tiap minggu:
  1. Arsipkan 4 file Edge1 saat ini ke EDGE1_HISTORY/<tanggal>/ (riwayat versi, tak dihapus).
  2. Rerun edge1_pool_selection.py (read-only, deterministik).
  3. Delta vs run sebelumnya: jumlah pool, verdict per fitur, coverage entry (crossing n>=5),
     |delta rho| >= 0.2, beat_stable, pool-loss terbesar. Berubah → cetak delta; sama → silent.
Error → print penyebab + exit 1 (alert otomatis via cron no_agent).
Catatan materiality: rho mentah (2dp) TIDAK masuk signature (mencegah noise mingguan);
yang masuk = verdict, counts, crossing coverage, perubahan sign rho, pool dominan.
"""
import csv, hashlib, json, shutil, subprocess, sys
from datetime import datetime, timezone
from pathlib import Path

EDGE1 = r"C:\Users\akunp\AppData\Local\hermes\scripts\edge1_pool_selection.py"
PF = Path(r"D:\unicrit-copy-farming-v5\unicrit-copy-farming-v5\data\pool_forensics")
FILES = ["EDGE1_POOL_SELECTION_AUDIT.md", "EDGE1_ALL_FEATURE_RESULTS.csv",
         "EDGE1_LOO_RESULTS.csv", "EDGE1_STABLE_BENCHMARK.csv"]
STATE = Path(__file__).with_name("edge1_weekly_state.json")
RHO_DELTA, COV_N = 0.2, 5

def load_features():
    # Ringkasan per-fitur ada di MD (tabel "## B. All-feature results"): | fitur | rho | n | missing | rho vs pnl$ | verdict |
    feats = {}
    md = (PF / "EDGE1_POOL_SELECTION_AUDIT.md").read_text(encoding="utf-8")
    i = md.find("## B. All-feature results")
    sec = md[i:md.find("\n## ", i + 4) if i >= 0 else -1]
    for line in sec.splitlines():
        if not line.startswith("| ") or "---" in line or "fitur" in line.split("|")[1]:
            continue
        c = [x.strip() for x in line.strip("|").split("|")]
        if len(c) < 6 or not c[0]:
            continue
        try:
            rho = float(c[1]) if c[1] not in ("-", "") else None
        except ValueError:
            rho = None
        try:
            n = int(float(c[2]))
        except ValueError:
            n = 0
        feats[c[0]] = {"n": n, "rho": rho, "verdict": c[5]}
    return feats

def count_indep(_unused):
    """Jumlah pool independen terakhir (sumber: PSEUDO_REPLICATION_AUDIT.md, baris 'hanya N pool')."""
    try:
        import re
        md = (PF / "PSEUDO_REPLICATION_AUDIT.md").read_text(encoding="utf-8")
        m = re.search(r"hanya (\d+) pool independen", md)
        return int(m.group(1)) if m else None
    except Exception:
        return None


def top_loss_pool():
    try:
        with (PF / "EDGE1_STABLE_BENCHMARK.csv").open(encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        w = min(rows, key=lambda r: float(r["pnl_sum"]))
        return f"{w['sym']}|{w['pool'][:10]}|{float(w['pnl_sum']):+.2f}"
    except Exception:
        return None

def main():
    # 1) arsip versi (sebelum rerun)
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    arc = PF / "EDGE1_HISTORY" / stamp
    arc.mkdir(parents=True, exist_ok=True)
    for fn in FILES:
        src = PF / fn
        if src.exists():
            shutil.copy2(src, arc / fn)

    # 2) rerun
    p = subprocess.run([sys.executable, EDGE1], capture_output=True, text=True, timeout=600)
    if p.returncode != 0 or "EDGE1-OK" not in p.stdout:
        print(f"edge1-weekly ERROR: rerun gagal rc={p.returncode} :: {(p.stderr or p.stdout)[-200:]}")
        sys.exit(1)
    digest = [l for l in p.stdout.splitlines() if l.startswith("EDGE1-OK")][0]

    feats = load_features()
    tl = top_loss_pool()

    # 3) delta vs state
    try:
        prev = json.loads(STATE.read_text())
    except Exception:
        prev = None
    cur = {"v": 2, "digest": digest, "top_loss": tl,
           "feats": {k: {"n": v["n"], "rho": v["rho"], "verdict": v["verdict"]}
                     for k, v in feats.items()}}
    # signature MATERIAL-only: rho mentah TIDAK masuk (anti-noise); yang masuk =
    # verdict, crossing n>=COV_N, sign rho, counts digest, pool dominan.
    mat = {"digest": digest, "top_loss": tl,
           "feats": {k: {"n5": v["n"] >= COV_N,
                         "rs": ((v["rho"] > 0) - (v["rho"] < 0)) if v["rho"] is not None else None,
                         "verdict": v["verdict"]} for k, v in feats.items()}}
    cur_sig = hashlib.sha256(json.dumps(mat, sort_keys=True).encode()).hexdigest()[:16]
    prev_sig = prev.get("sig") if prev else None

    if prev_sig == cur_sig:
        return  # silent — tidak ada perubahan material

    STATE.write_text(json.dumps({**cur, "sig": cur_sig}), encoding="utf-8")
    tag = "baseline awal" if prev is None else "PERUBAHAN MATERIAL"
    print(f"[EDGE1 weekly — {tag}] {digest}")
    if prev:
        pd, pf = prev.get("digest", ""), prev.get("feats", {})
        import re
        def num(d, k):
            m = re.search(rf"{k}=([-\d.]+)", d)
            return m.group(1) if m else "?"
        for k in ("pools", "hyp", "rej", "ins", "beat_stable"):
            a, b = num(pd, k), num(digest, k)
            if a != b:
                print(f"  {k}: {a} -> {b}")
        # pool independen (GPT ronde-10: wajib tampil di setiap laporan)
        np_prev, np_cur = count_indep(prev), count_indep(None)
        if np_prev is not None and np_prev != np_cur:
            print(f"  pool-independen: {np_prev} -> {np_cur}")
        if prev.get("top_loss") != tl and tl:
            print(f"  pool-loss terbesar: {prev.get('top_loss')} -> {tl}")
        for name, v in feats.items():
            o = pf.get(name)
            if not o:
                continue
            if o["verdict"] != v["verdict"]:
                print(f"  verdict {name}: {o['verdict'][:40]} -> {v['verdict'][:40]}")
            if o["n"] < COV_N <= v["n"]:
                print(f"  coverage {name}: n {o['n']} -> {v['n']} (kini >= {COV_N}, layak dinilai)")
            if o["rho"] is not None and v["rho"] is not None:
                dr = v["rho"] - o["rho"]
                if abs(dr) >= RHO_DELTA or (o["rho"] * v["rho"] < 0):
                    print(f"  rho {name}: {o['rho']:+.2f} -> {v['rho']:+.2f} (d{dr:+.2f})")
    else:
        for name, v in sorted(feats.items()):
            print(f"  {name}: n={v['n']} rho={v['rho']} {v['verdict'][:44]}")
        if tl:
            print(f"  pool-loss terbesar: {tl}")
    print(f"  arsip: {arc}")

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"edge1-weekly ERROR: {type(e).__name__}: {e}")
        sys.exit(1)
