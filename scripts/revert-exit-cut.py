#!/usr/bin/env python3
"""Rollback exit-cut (hot/sleepy). Byte-exact dari backups/exit-cut-20261015/pre/.
Jalankan: python scripts/revert-exit-cut.py [--check] [--drop-new-files]
"""
import hashlib, shutil, sys, os, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(BASE, "backups", "exit-cut-20261015", "pre")

def md5(p):
    return hashlib.md5(open(p, "rb").read()).hexdigest()[:8]

check = "--check" in sys.argv
for f in ["tpslWatcher.ts", "docker-compose.yml"]:
    pre = os.path.join(PRE, f)
    cur = os.path.join(BASE, "src", "bot", f) if f.endswith(".ts") else os.path.join(BASE, f)
    if not os.path.exists(pre):
        print(f"MISSING pre: {pre}"); continue
    same = md5(pre) == md5(cur)
    print(f"{'SAMA' if same else 'BEDA'}  {f}  pre={md5(pre)} cur={md5(cur)}")
    if not same and not check:
        shutil.copy2(pre, cur); print("  → dipulihkan")
if "--drop-new-files" in sys.argv:
    p = os.path.join(BASE, "src", "bot", "exitCutPolicy.ts")
    if os.path.exists(p): os.remove(p); print("hapus exitCutPolicy.ts")
    p = os.path.join(BASE, "scripts", "exit-cut-policy.test.mjs")
    if os.path.exists(p): os.remove(p); print("hapus exit-cut-policy.test.mjs")
env = os.path.join(BASE, ".env")
if os.path.exists(env):
    lines = open(env, encoding="utf-8").read().splitlines(keepends=True)
    kept = [l for l in lines if not (l.startswith("CF_HOT_CUT") or l.startswith("CF_SLEEPY_CUT") or l.startswith("CF_EXIT_SHADOW"))]
    if len(kept) != len(lines) and not check:
        open(env, "w", encoding="utf-8", newline="").write("".join(kept))
        print(".env: baris hot/sleepy/shadow dibuang")
    elif len(kept) != len(lines):
        print(".env: ada baris hot/sleepy (dibuang tanpa --check)")
print("selesai — jalankan: npm run build && recreate container")
