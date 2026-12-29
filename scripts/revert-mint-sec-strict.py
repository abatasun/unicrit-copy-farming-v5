#!/usr/bin/env python3
"""
revert-mint-sec-strict.py — kembalikan patch opsi #1 (renounce/open-source → WARN) ke
keadaan PRA-PATCH, byte-exact, dari salinan PRE asli (proyek ini BUKAN git repo →
`git checkout` tidak ada).

Pakai:
    python scripts/revert-mint-sec-strict.py           # revert + verifikasi md5
    python scripts/revert-mint-sec-strict.py --check   # hanya cek status (tidak menulis)

Catatan: kalau hanya ingin MEMATIKAN perilakunya (tanpa ubah kode), cukup
`CF_MINT_SEC_STRICT=off` di .env lalu recreate bot → kembali persis ke perilaku lama.
Sesudah revert penuh: rebuild (`npx tsc` + `docker compose build bot`) + recreate bot.
"""
import hashlib
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(ROOT, "backups", "mint-sec-strict-20261010", "pre")
# (pre-image, target di src)
FILES = [
    ("copyFarm.ts", os.path.join("src", "chain", "copyFarm.ts")),
    ("bot.ts", os.path.join("src", "bot", "bot.ts")),
]


def md5(path: str) -> str:
    with open(path, "rb") as fh:
        return hashlib.md5(fh.read()).hexdigest()


def main() -> int:
    check_only = "--check" in sys.argv
    rc = 0
    for name, rel in FILES:
        pre = os.path.join(PRE, name)
        dst = os.path.join(ROOT, rel)
        if not os.path.exists(pre):
            print(f"FATAL: pre-image hilang: {pre}")
            return 2
        want, have = md5(pre), md5(dst)
        state = "SAMA (sudah pra-patch)" if want == have else "BERBEDA (patch aktif)"
        print(f"{rel}: pre={want[:12]}… now={have[:12]}… → {state}")
        if check_only:
            continue
        # byte-exact copy (mode biner — jaga CRLF di bot.ts vs LF di copyFarm.ts)
        with open(pre, "rb") as a, open(dst, "wb") as b:
            shutil.copyfileobj(a, b)
        got = md5(dst)
        ok = got == want
        rc |= 0 if ok else 1
        print(f"  revert → {got[:12]}… {'OK (byte-exact)' if ok else 'MISMATCH!'}")
    if not check_only:
        print("\nSelesai. Langkah berikut: `npx tsc` + `docker compose build bot` + `scripts/recreate-bot.sh`.")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
