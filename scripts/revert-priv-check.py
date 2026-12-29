#!/usr/bin/env python3
"""Revert byte-exact untuk opsi #3 (cek hak istimewa ON-CHAIN) — 2026-10-10.

Mengembalikan `src/bot/bot.ts` ke PRE-IMAGE asli (salinan sebelum patch, bukan `git show`
— proyek ini BUKAN git repo) lalu MENGHAPUS file baru `src/chain/priv.ts`.

Pakai:
  python scripts/revert-priv-check.py --check     # hanya lapor status (tidak mengubah apa pun)
  python scripts/revert-priv-check.py             # kembalikan bot.ts + hapus priv.ts
  python scripts/revert-priv-check.py --drop-new-files   # + hapus tes/E2E baru

Setelah revert: `npx tsc` lalu `bash scripts/recreate-bot.sh` (atau saklar instan
CF_PRIV_CHECK=off + recreate tanpa revert kode sama sekali).
"""
import argparse
import hashlib
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(ROOT, "backups", "priv-check-20261010", "pre")
TARGET = os.path.join(ROOT, "src", "bot", "bot.ts")
NEW_FILE = os.path.join(ROOT, "src", "chain", "priv.ts")
NEW_FILES = [
    os.path.join(ROOT, "scripts", "priv-check.test.mjs"),
    os.path.join(ROOT, "scripts", "priv-e2e.mjs"),
    os.path.join(ROOT, "scripts", "priv-probe.mjs"),
]

MD5_PRE = "96154aba5a855d13a831ec91829d5cf2"       # bot.ts sebelum patch
MD5_POST = "3580ffb2903f1bcf19569d730b6720a8"      # bot.ts sesudah patch (LIVE)


def md5(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="lapor status saja")
    ap.add_argument("--drop-new-files", action="store_true", help="hapus juga tes/E2E baru")
    a = ap.parse_args()

    if not os.path.exists(TARGET):
        print(f"FATAL: {TARGET} tidak ada")
        return 2
    cur = md5(TARGET)
    state = {MD5_PRE: "SUDAH-REVERT", MD5_POST: "TERPATCH (LIVE)"}.get(cur, "TIDAK-DIKENAL")
    print(f"bot.ts  md5={cur}  → {state}")
    print(f"priv.ts ada: {os.path.exists(NEW_FILE)}")

    if a.check:
        return 0 if state != "TIDAK-DIKENAL" else 3
    if state == "TIDAK-DIKENAL":
        print("FATAL: bot.ts bukan pre maupun post image — berhenti (jangan menimpa kerja lain)")
        return 3

    src = os.path.join(PRE, "bot.ts")
    if not os.path.exists(src):
        print(f"FATAL: pre-image hilang: {src}")
        return 2
    if md5(src) != MD5_PRE:
        print(f"FATAL: pre-image rusak (md5 {md5(src)} != {MD5_PRE})")
        return 2
    with open(src, "rb") as f:
        data = f.read()
    with open(TARGET, "wb") as f:
        f.write(data)
    ok = md5(TARGET) == MD5_PRE
    print(f"bot.ts dipulihkan: md5={md5(TARGET)} byte-exact={ok} (harus {MD5_PRE})")

    if os.path.exists(NEW_FILE):
        os.remove(NEW_FILE)
        print("priv.ts dihapus")

    if a.drop_new_files:
        for p in NEW_FILES:
            if os.path.exists(p):
                os.remove(p)
                print("hapus:", os.path.relpath(p, ROOT))

    print("\nLangkah berikut: npx tsc && bash scripts/recreate-bot.sh")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
