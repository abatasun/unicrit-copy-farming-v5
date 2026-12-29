#!/usr/bin/env python3
"""Revert byte-exact patch "alasan block di render ringkas" (2026-10-10).

Konteks: proyek ini BUKAN git repo -> rollback wajib salinan PRE-PATCH asli + md5 cocok.
Pre-image tersimpan di backups/priv-blockreason-20261010/pre/ (bukan `git show HEAD`).

Patch yang dibalik:
  1. src/chain/copyFarm.ts : blok fungsi `blockReasonLine` / `joinGateLines` / `compactGateLine`
                             (disisipkan tepat sebelum `export type CopyAnalysis`).
  2. src/bot/bot.ts        : impor `compactGateLine` + badan `secText` kembali ke versi lama.

Jalankan dari root repo:  python scripts/revert-priv-blockreason.py
Setelah itu WAJIB:        npx tsc && bash scripts/recreate-bot.sh   (izin operator)
"""
import hashlib
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BK = os.path.join(ROOT, "backups", "priv-blockreason-20261010")

# PRE-PATCH (diharapkan) / PATCHED (yang dibalik) -- md5 penuh
MD5_PRE = {
    "src/chain/copyFarm.ts": "19efe74b4e6687fc8c5453ce5508abea",
    "src/bot/bot.ts": "c50b33687c079aa1d74723a11b50c575",
}
MD5_CUR = {
    "src/chain/copyFarm.ts": "072328a474d8cd17adab702bea13527e",
    "src/bot/bot.ts": "f240e0a3c23ddde466ab3a03bf4212bf",
}

CF = os.path.join(ROOT, "src", "chain", "copyFarm.ts")
BO = os.path.join(ROOT, "src", "bot", "bot.ts")

BS = chr(92)  # backslash mentah untuk template literal JS
DEF = "function secText(sec: SecGateResult): string | null {"
IMP_NEW = "  securityLineFromVerdict,\r\n  compactGateLine,\r\n"
IMP_OLD = "  securityLineFromVerdict,\r\n"
ANCHOR_CF = "export type CopyAnalysis"


def md5(path):
    with open(path, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def read(path):
    """newline="" -> byte-exact, tak ada translasi CRLF."""
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def fail(msg):
    print("GAGAL: " + msg)
    sys.exit(1)


def main():
    if not os.path.isdir(BK):
        fail("folder backup tak ada: " + BK)

    md5_cur = {rel: md5(os.path.join(ROOT, rel)) for rel in MD5_CUR}
    if md5_cur == MD5_PRE:
        print("Sudah PRE-PATCH (tidak ada yang perlu dibalik).")
        print(" ", md5_cur)
        return
    if md5_cur != MD5_CUR:
        fail("md5 file tidak cocok dgn PATCHED yang diharapkan -> berhenti (jangan menebak).\n  dapat: %s\n  harap: %s"
             % (md5_cur, MD5_CUR))

    # --- copyFarm.ts: buang blok tambahan (byte-exact) ---
    cur_cf = read(CF)
    i = cur_cf.find("/** Baris alasan saat gerbang MENAHAN mint")
    j = cur_cf.find(ANCHOR_CF)
    if i <= 0 or j <= i:
        fail("anchor copyFarm.ts tak ketemu")
    pre_cf = cur_cf[:i] + cur_cf[j:]

    # --- bot.ts: balikkan impor + badan secText ---
    cur_bo = read(BO)
    if cur_bo.count(IMP_NEW) != 1:
        fail("impor `compactGateLine` tak unik di bot.ts")
    pre_bo = cur_bo.replace(IMP_NEW, IMP_OLD, 1)
    a = pre_bo.find(DEF)
    if a < 0:
        fail("definisi secText tak ketemu")
    b = pre_bo.find("}", a) + 1
    old_body = "\n".join([
        DEF,
        "  const base = securityLineFromVerdict(sec);",
        "  if (base && sec.privLine) return `$" + "{base}" + BS + "n$" + "{sec.privLine}`;",
        "  return base ?? sec.privLine ?? null;",
        "}",
    ])
    pre_bo2 = pre_bo[:a] + old_body + pre_bo[b:]

    h_cf = hashlib.md5(pre_cf.encode("utf-8")).hexdigest()
    h_bo = hashlib.md5(pre_bo2.encode("utf-8")).hexdigest()
    if h_cf != MD5_PRE["src/chain/copyFarm.ts"]:
        fail("hasil revert copyFarm.ts tak byte-exact: " + h_cf)
    if h_bo != MD5_PRE["src/bot/bot.ts"]:
        fail("hasil revert bot.ts tak byte-exact: " + h_bo)

    # simpan salinan PATCHED dulu (undo-able), lalu tulis hasil revert
    swapped = os.path.join(BK, "patched")
    os.makedirs(swapped, exist_ok=True)
    shutil.copyfile(CF, os.path.join(swapped, "copyFarm.ts"))
    shutil.copyfile(BO, os.path.join(swapped, "bot.ts"))
    write(CF, pre_cf)
    write(BO, pre_bo2)

    print("REVERT OK (byte-exact)")
    print("  src/chain/copyFarm.ts ->", md5(CF))
    print("  src/bot/bot.ts        ->", md5(BO))
    print("  salinan PATCHED       ->", swapped)
    print("Langkah lanjut: npx tsc && bash scripts/recreate-bot.sh  (izin operator)")


if __name__ == "__main__":
    main()
