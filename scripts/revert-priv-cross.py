#!/usr/bin/env python3
"""Rollback BYTE-EXACT patch 'baris silang GMGN x on-chain' (opsi #1, 2026-10-10).

Proyek ini BUKAN git repo -> pre-image disimpan sebagai salinan ASLI pra-patch.
Skrip memulihkan src/bot/bot.ts + src/chain/priv.ts, memverifikasi md5 pre-image,
lalu rebuild dist (npx tsc). Tanpa restart container (lihat --recreate).

Pakai:
  python scripts/revert-priv-cross.py            # pulihkan sumber + verifikasi md5
  python scripts/revert-priv-cross.py --recreate # + bash scripts/recreate-bot.sh
"""
import hashlib, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRE = os.path.join(ROOT, 'backups', 'priv-cross-20261010', 'pre')
FILES = {'bot.ts': 'src/bot/bot.ts', 'priv.ts': 'src/chain/priv.ts'}
PRE_MD5 = {'bot': '3580ffb2903f1bcf19569d730b6720a8', 'priv': 'f7f36a82abe30f29b3d715bd5fde54b8'}
POST_MD5 = {'bot': 'c50b33687c079aa1d74723a11b50c575', 'priv': '081d185053f9506d6af69ec069a20fa3'}
DIST_MD5 = {'bot': '26a5da4c65c1009b01da76b54b20426e', 'priv': 'e839ef7322cae8c1a7950de5ba28a6b4'}

def md5(p):
    return hashlib.md5(open(p, 'rb').read()).hexdigest()

def main():
    ok = True
    for name, rel in FILES.items():
        src = os.path.join(PRE, name)
        dst = os.path.join(ROOT, *rel.split('/'))
        if not os.path.exists(src):
            print(f'PRE HILANG: {src}'); ok = False; continue
        if md5(src) != PRE_MD5[name]:
            print(f'PRE md5 TIDAK COCOK: {name}'); ok = False; continue
        with open(src, 'r', encoding='utf-8', newline='') as f:
            data = f.read()
        with open(dst, 'w', encoding='utf-8', newline='') as f:
            f.write(data)
        print(f'restored {rel}  md5 {md5(dst)}  (pra-patch {PRE_MD5[name]})')
    if not ok:
        print('BATAL: pre-image bermasalah.'); return 2
    print('\nrebuild: npx tsc …')
    r = subprocess.run(['npx', 'tsc'], cwd=ROOT, shell=(os.name == 'nt'))
    print('TSC_EXIT=', r.returncode)
    for name, rel in [('bot.ts', 'dist/bot/bot.js'), ('priv.ts', 'dist/chain/priv.js')]:
        print(f'  {rel} md5 {md5(os.path.join(ROOT, *rel.split("/")))}')
    if '--recreate' in sys.argv:
        subprocess.run(['bash', 'scripts/recreate-bot.sh'], cwd=ROOT)
    return 0

if __name__ == '__main__':
    sys.exit(main())
