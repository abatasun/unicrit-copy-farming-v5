# TODO rotasi secret (history git lama pernah memuatnya — kini repo PUBLIC, rotasi MENJADI WAJIB)

Status per 2026-12-29: unicrit + trenches-solana + trenches-playbook-bot = PUBLIC.
Repo sudah dibersihkan (filter-repo / HEAD-push), TAPI history lama trenches-solana
sebelum rewrite sempat memuat .env (BIRDEYE/FOMOSCAN/KRYSTAL/HELIUS key) — SHA lama
reachable by-SHA sampai GC GitHub. Maka:

## Keputusan operator (2026-12-29): ROTASI DITUNDA
Catatan risiko: key yang bocor = API key layanan (BUKAN private key wallet — wallet keys tidak pernah masuk git).
Worst case: kuota API dibakar orang → bot kehilangan feed data (Birdeye/FomoScan/Krystal/Helius), bukan dana hilang.
Bisa dirotasi kapan saja nanti via dashboard masing-masing.

## Wajib rotasi (urutan prioritas):
1. BIRDEYE_API_KEY (59a475bb…) → regenerate di birdeye.so/dashboard, update .env trenches-solana
2. FOMOSCAN_API_KEY (fsk_live_LyPq…) → LIVE KEY paid; regenerate di fomo scanner dashboard
3. KRYSTAL_API_KEY (a7a365d7…) → regenerate
4. HELIUS api-key (di K216_SOL_RPC_URL) → regenerate di dev.helius.xyz, update RPC env
5. TELEGRAM_BOT_TOKEN contolodon22_bot (unicrit .env.bak lama) → /revoke via @BotFather
6. Alchemy key EwuAfHSm… (unicrit .mjs lama) → regenerate di dashboard alchemy
7. NORDVPNTOKEN (unicrit .env.bak lama) → regenerate akun NordVPN
Cara update: edit .env lokal → restart bot terkait (tg_bot single-instance restart via _restart_tgbot.py / recreate container unicrit).

## Yang SUDAH dilakukan 2026-12-29:
- unicrit: filter .env.bak keluar (90d9ac6), dehardcode Alchemy 6 file, public
- trenches-solana: filter-repo hapus .env+.env.bak dari history (force push 1ef914e→2078a0f), deaddr 2 file, public
- trenches-playbook-bot: deaddr 1 file (6e19c48), public
- Pre-commit hook terpasang: unicrit, trenches-solana, trenches-playbook-bot (blok .env*/wallets/secret-pattern/alamat pribadi)
