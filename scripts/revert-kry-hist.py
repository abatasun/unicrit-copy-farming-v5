#!/usr/bin/env python3
"""Rollback krystal history snapshot. Jalankan: python scripts/revert-kry-hist.py [--check] [--drop-new-files]"""
import hashlib, shutil, sys, os, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(BASE, "backups", "kry-hist-20261015", "pre")
def md5(p): return hashlib.md5(open(p, "rb").read()).hexdigest()[:8]
check = "--check" in sys.argv
pre = os.path.join(PRE, "tpslWatcher.ts")
cur = os.path.join(BASE, "src", "bot", "tpslWatcher.ts")
if os.path.exists(pre):
    same = md5(pre) == md5(cur)
    print(f"{'SAMA' if same else 'BEDA'}  tpslWatcher.ts pre={md5(pre)} cur={md5(cur)}")
    if not same and not check:
        shutil.copy2(pre, cur); print("  → dipulihkan")
if "--drop-new-files" in sys.argv:
    for f in ["src/bot/krystalHistory.ts", "scripts/krystal-history.test.mjs"]:
        p = os.path.join(BASE, f.replace("/", os.sep))
        if os.path.exists(p): os.remove(p); print(f"hapus {f}")
print("selesai — npm run build && recreate container")
