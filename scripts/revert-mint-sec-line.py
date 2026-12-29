#!/usr/bin/env python
# revert-mint-sec-line.py — ROLLBACK byte-exact untuk patch "baris cek keamanan selalu tampil".
#
# Patch 2026-10-10: hasil cek token jalur mint manual kini SELALU ditampilkan
# (termasuk `pass`) lewat securityLineFromVerdict() + saklar CF_MINT_SEC_SHOW.
#
# Cara kerja: salin PRE-IMAGE (md5 dicocokkan byte-exact) kembali ke src/.
# Aman: menolak jalan kalau file SEKARANG tidak persis sama dengan POST-image
# (jadi tidak akan menimpa perubahan lain yang mungkin sudah kita buat setelahnya).
#
# Pakai (dari root repo):
#   python scripts/revert-mint-sec-line.py            # revert source saja
#   python scripts/revert-mint-sec-line.py --build    # revert + npx tsc
#
# Setelah itu recreate container (WAJIB, kalau tidak patch tetap LIVE di image):
#   docker compose build bot && bash scripts/recreate-bot.sh
#
# Catatan newline: baca/tulis pakai newline="" supaya CRLF (bot.ts, session.ts) dan
# LF (copyFarm.ts) tidak ditranslasi — kalau tidak, md5 tidak akan cocok.
import hashlib
import io
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(ROOT, "backups", "mint-sec-line-20261010", "pre")

# (file src, nama pre-image, md5 PRE, md5 POST yang diharapkan sekarang)
FILES = [
    ("src/bot/bot.ts", "bot.ts", "19ea05a6c5e725b072b3e1513e306f28", "4558d7466ea92e5d1b9ffa2fc6068d42"),
    ("src/bot/session.ts", "session.ts", "30fe8d7396e490067ccc50b7eaa04571", "d56db7fcd5ad4ee0aa14240afbed48e9"),
    ("src/chain/copyFarm.ts", "copyFarm.ts", "b8ab3c50400dc284cc9ed4a0e90f8ed7", "04154684d4e406ce46bb705a0ee9a3a9"),
]


def read(path):
    with io.open(path, "r", encoding="utf-8", newline="") as f:
        return f.read()


def write(path, text):
    with io.open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def md5(text):
    return hashlib.md5(text.encode("utf-8")).hexdigest()


def main():
    for rel, pre_name, md5_pre, md5_post in FILES:
        cur_path = os.path.join(ROOT, rel)
        pre_path = os.path.join(PRE, pre_name)
        if not os.path.exists(pre_path):
            sys.exit(f"[x] pre-image hilang: {pre_path}")
        cur, pre = read(cur_path), read(pre_path)
        got_pre, got_cur = md5(pre), md5(cur)
        if got_pre != md5_pre:
            sys.exit(f"[x] pre-image rusak {pre_name}: md5={got_pre} != {md5_pre}")
        if got_cur not in (md5_post, md5_pre):
            sys.exit(
                f"[x] {rel} bukan POST-image yang diharapkan (md5={got_cur}).\n"
                f"    ada perubahan lain setelah patch — revert manual, jangan timpa."
            )
        if got_cur == md5_pre:
            print(f"[=] {rel} sudah PRE-image (md5 {md5_pre}) — lewati")
            continue
        write(cur_path, pre)
        back = md5(read(cur_path))
        if back != md5_pre:
            sys.exit(f"[x] revert GAGAL byte-exact {rel}: {back} != {md5_pre}")
        print(f"[ok] {rel} -> md5 {back} (PRE, byte-exact)")

    if "--build" in sys.argv:
        print("[i] npx tsc ...")
        rc = subprocess.call(["npx", "tsc"], cwd=ROOT, shell=(os.name == "nt"))
        print(f"[i] tsc exit={rc}")
        if rc != 0:
            sys.exit(rc)
    print("[done] revert selesai. Recreate container supaya image ikut turun:")
    print("       docker compose build bot && bash scripts/recreate-bot.sh")


if __name__ == "__main__":
    main()
