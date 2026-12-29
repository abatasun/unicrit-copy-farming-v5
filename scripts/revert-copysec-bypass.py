# Rollback CF_COPY_SEC_BYPASS — pulihkan pre-image byte-exact + hapus modul baru.
# Pakai: python scripts/revert-copysec-bypass.py [--check]
import hashlib, io, os, shutil, sys

ROOT = r"D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5"
PRE = os.path.join(ROOT, "backups/copysec-bypass-20261023/pre")
CHECK = "--check" in sys.argv

def md5f(p):
    with open(p, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()

# Pre-image md5 (direkam saat backup)
EXPECT = {
    "copyFarm.ts": "1cf14e7414deaceced6cd49c5ab004f0",
    "copyFarmWatcher.ts": "2f3507550e81edf2ad2ef91f9f327ef0",
    ".env": None,  # .env pre tidak punya hash tercatat — restore penuh tetap aman (belum ada perubahan lain sejak backup)
}
ok = True
for name, want in EXPECT.items():
    pre_path = os.path.join(PRE, name)
    cur = md5f(pre_path)
    if want and cur != want:
        print(f"TIDAK COCOK pre-image {name}: {cur} != {want} — ABORT")
        ok = False
if not ok:
    sys.exit(1)

if CHECK:
    print("pre-image diverifikasi, --check saja: tidak ada perubahan")
    sys.exit(0)

for name in EXPECT:
    shutil.copy2(os.path.join(PRE, name), os.path.join(ROOT, name))
    print(f"restore {name}")

mod = os.path.join(ROOT, "src/chain/copySecBypass.ts")
if os.path.exists(mod):
    os.remove(mod)
    print("hapus src/chain/copySecBypass.ts")
tes = os.path.join(ROOT, "scripts/copysec-bypass.test.mts")
if os.path.exists(tes):
    os.remove(tes)
    print("hapus scripts/copysec-bypass.test.mts")

print("OK — rollback selesai. Lanjut: docker compose build bot && bash scripts/recreate-bot.sh")
