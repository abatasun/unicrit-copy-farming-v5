#!/usr/bin/env python3
"""Rollback byte-exact fee-harvest TP (2026-10-15).
Pulihkan pre-image dari backups/fee-tp-20261015/pre/ + compose + .env, lalu build ulang.
Jalankan: python scripts/revert-fee-tp.py [--check]
"""
import hashlib, shutil, sys, os, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(BASE, "backups", "fee-tp-20261015", "pre")
FILES = ["tpslWatcher.ts", "tpslPolicy.ts", "docker-compose.yml"]

def md5(p):
    return hashlib.md5(open(p, "rb").read()).hexdigest()[:8]

check = "--check" in sys.argv
fail = False
for f in FILES:
    pre = os.path.join(PRE, f)
    cur = os.path.join(BASE, f.replace("/", os.sep) if "/" in f else f)
    # watcher & policy ada di src/bot/, compose di root
    if f == "docker-compose.yml":
        cur = os.path.join(BASE, "docker-compose.yml")
    else:
        cur = os.path.join(BASE, "src", "bot", f)
    if not os.path.exists(pre):
        print(f"MISSING pre-image: {pre}"); fail = True; continue
    same = md5(pre) == md5(cur)
    print(f"{'SAMA' if same else 'BEDA'}  {f}  pre={md5(pre)} cur={md5(cur)}")
    if not same and not check:
        shutil.copy2(pre, cur)
        print(f"  → dipulihkan dari pre-image")
# feeTpPolicy.ts + tes = file baru; opsi --drop-new-files menghapusnya
if "--drop-new-files" in sys.argv:
    for f in ["src/bot/feeTpPolicy.ts", "scripts/fee-tp-policy.test.mjs"]:
        p = os.path.join(BASE, f.replace("/", os.sep))
        if os.path.exists(p):
            os.remove(p); print(f"hapus file baru: {f}")
# .env: buang baris CF_FEE_TP*
env = os.path.join(BASE, ".env")
if os.path.exists(env):
    lines = open(env, encoding="utf-8").read().splitlines(keepends=True)
    kept = [l for l in lines if not l.startswith("CF_FEE_TP")]
    if len(kept) != len(lines) and not check:
        open(env, "w", encoding="utf-8", newline="").write("".join(kept))
        print(".env: baris CF_FEE_TP dibuang")
    elif len(kept) != len(lines):
        print(".env: ada baris CF_FEE_TP (akan dibuang tanpa --check)")
print("rollback selesai — jalankan: npm run build && recreate container")
