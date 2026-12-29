# TODO rotasi secret (history git lama pernah memuatnya — repo private, 0 fork, tapi prinsip: secret di history = rotasi)

Status per 2026-12-29: repo dibersihkan (force push b8513bc), .env.bak* keluar dari tracking,
key alchemy di-dehardcode dari 6 file .mjs. ROTASI BELUM DILAKUKAN (user: nanti dulu).

Daftar secret yang pernah masuk commit lama (fee7e30..17e657e):
- TELEGRAM_BOT_TOKEN bot `contolodon22_bot` (MASIH AKTIF saat audit) → revoke via @BotFather
- RPC_4663 / RPC_56 / RPC_8453 endpoints + key inline → regenerate key (drpc/publicnode/alchemy)
- GMGN_API_KEY → regenerate
- UNISWAP_API_KEY → regenerate
- NORDVPNTOKEN → ganti
- Alchemy key EwuAfH… (hardcoded 6 file .mjs, sudah didehardcode) → regenerate di dashboard

Catatan: file .env.bak* masih ada di disk D:/unicrit-copy-farming-v5/unicrit-copy-farming-v5/
(dikecualikan dari git sekarang). Setelah rotasi semua key: update .env lokal + restart unicrit-bot.
