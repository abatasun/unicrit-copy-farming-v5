#!/usr/bin/env python3
"""Siapkan enrollment TP/SL untuk SEMUA posisi open (sekali, saat container berhenti).

Kenapa perlu file ini: enrollment massal dilakukan IN-PROCESS oleh
`migrateTpSlEnrollmentOnce()` (src/db/index.ts) yang dijalankan saat boot — dan hanya
sekali karena tag `tp_sl_backfill_2026_10_05` sudah terpakai. Enrollment in-process
disengaja: `persist()` menulis ulang seluruh store dari memori, jadi penulis eksternal
akan ditimpa oleh tulisan bot berikutnya. Karena itu urutannya WAJIB:

    1. docker stop unicrit-bot          (bot tak boleh menulis sementara kita menyunting)
    2. python scripts/enroll-all-tpsl.py [--check]
    3. docker start unicrit-bot         (boot → migrasi in-process meng-enroll semua open)

Yang diubah (dua hal saja):
  a. prefs[<uid>].tpSlEnabled = true   → tanpa ini watcher early-return ("Global off")
  b. hapus tag migrations[tp_sl_backfill_2026_10_05] → agar migrasi jalan sekali lagi
  c. prefs[<uid>].slAlertOnly = true   → SL hanya peringatan (kecuali --auto-sl-close)

Level yang dipakai migrasi = env CF_TPSL_TP_PERCENT / CF_TPSL_SL_PERCENT
(docker-compose: -10 / -20 bila tak di-set). SL sendiri TIDAK menutup posisi selama
saklar `slAlertOnly` di /settings ON (patch tpsl-sl-alert-only, 2026-10-10).

Pemakaian:
    python scripts/enroll-all-tpsl.py --check     # laporan saja, tidak menulis
    python scripts/enroll-all-tpsl.py             # tulis (container harus STOPPED)
    python scripts/enroll-all-tpsl.py --undo      # pulihkan pre-image terbaru + tag

Saklar: default skrip ikut menyalakan `prefs.slAlertOnly=true` (SL hanya memberi
peringatan). Pakai `--auto-sl-close` bila ingin SL -20% tetap menutup posisi.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data", "bot.json")
TAG = "tp_sl_backfill_2026_10_05"
CONTAINER = "unicrit-bot"
BKROOT = os.path.join(ROOT, "backups")


def container_running() -> bool:
    try:
        out = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER],
            capture_output=True, text=True, timeout=60,
        )
        return out.stdout.strip() == "true"
    except Exception:
        return False


def load(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def counts(d):
    pos = d.get("positions") or []
    op = [p for p in pos if p.get("status") == "open"]
    enr = [p for p in op if p.get("tp_sl_enabled")]
    return len(pos), len(op), len(enr)


def report(tag_ok, prefs_on, d):
    n, op, enr = counts(d)
    alert = [
        bool((d.get("prefs", {}).get(k) or {}).get("slAlertOnly"))
        for k in users(d)
    ]
    print(f"  posisi total        : {n}")
    print(f"  posisi open         : {op}")
    print(f"  sudah ter-enroll    : {enr}")
    print(f"  akan di-enroll      : {op - enr}")
    print(f"  prefs tpSlEnabled   : {prefs_on}")
    print(f"  SL mode alert-saja  : {all(alert) if alert else False}")
    print(f"  tag migrasi ada     : {tag_ok}")


def users(d):
    return [k for k in (d.get("prefs") or {}).keys()]


def main() -> int:
    check = "--check" in sys.argv
    undo = "--undo" in sys.argv
    force = "--force" in sys.argv

    if not os.path.exists(DATA):
        print(f"[x] tidak ada {DATA}")
        return 1

    if undo:
        pres = sorted(glob.glob(os.path.join(BKROOT, "tpsl-enroll-*", "bot.json.pre")))
        if not pres:
            print("[x] tak ada pre-image di backups/tpsl-enroll-*")
            return 1
        pre = pres[-1]
        if container_running() and not force:
            print(f"[x] container {CONTAINER} sedang RUNNING — stop dulu (bot bisa menimpa file)")
            return 1
        shutil.copy2(pre, DATA)
        print(f"[ok] pulihkan {pre} -> {DATA} (md5 {__import__('hashlib').md5(open(DATA,'rb').read()).hexdigest()})")
        print("[i] start ulang: docker start " + CONTAINER)
        return 0

    d = load(DATA)
    pref_keys = users(d)
    prefs_on = all(bool((d["prefs"][k] or {}).get("tpSlEnabled")) for k in pref_keys) if pref_keys else False
    tag_ok = TAG in ((d.get("migrations") or {}))

    print(f"[i] {DATA}")
    report(tag_ok, prefs_on, d)

    if check:
        need = (not prefs_on) or tag_ok
        print(f"[i] CHECK saja — {'ADA yang perlu diubah' if need else 'sudah siap'}")
        return 0

    if container_running() and not force:
        print(f"[x] container {CONTAINER} sedang RUNNING — stop dulu: docker stop {CONTAINER}")
        print("    (kalau dibiarkan, tulisan berikutnya dari bot akan menimpa perubahan ini)")
        return 1

    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    bk = os.path.join(BKROOT, f"tpsl-enroll-{stamp}")
    os.makedirs(bk, exist_ok=True)
    shutil.copy2(DATA, os.path.join(bk, "bot.json.pre"))
    print(f"[ok] pre-image: {os.path.join(bk, 'bot.json.pre')}")

    touched = []
    force_alert = "--auto-sl-close" not in sys.argv  # default: SL hanya alert (jangan auto-close)
    for k in pref_keys:
        p = d["prefs"][k] or {}
        if not p.get("tpSlEnabled"):
            p["tpSlEnabled"] = True
            d["prefs"][k] = p
            touched.append(f"prefs[{k}].tpSlEnabled=true")
        if force_alert and not p.get("slAlertOnly"):
            p["slAlertOnly"] = True
            d["prefs"][k] = p
            touched.append(f"prefs[{k}].slAlertOnly=true (SL peringatan, TIDAK menutup)")
    if tag_ok:
        d.setdefault("migrations", {}).pop(TAG, None)
        touched.append(f"migrations['{TAG}'] dihapus (agar migrasi jalan sekali lagi)")

    if not touched:
        print("[i] tidak ada yang perlu diubah — sudah siap")
        return 0

    tmp = DATA + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    os.replace(tmp, DATA)
    for t in touched:
        print(f"  ubah: {t}")
    print("[ok] tersimpan. Boot berikutnya akan meng-enroll semua posisi open (in-process).")
    print("[i] start ulang: docker start " + CONTAINER)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
