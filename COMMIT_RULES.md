# Aturan Commit (unicrit repo)

Repo ini PUBLIC. Setiap commit langsung terlihat dunia.

## Pre-commit hook aktif (.git/hooks/pre-commit)
Otomatis MENOLAK commit jika ada:
- Nama file: `.env*`, `*wallets.json*`, `*hot-wallet.json*`, `*.pem`, `*.key`, `*keypair*`
- Pola secret di diff: bot token, GitHub PAT (`ghp_`/`github_pat_`), `NORDVPNTOKEN=`, `TELEGRAM_BOT_TOKEN=`/`GMGN_API_KEY=`/`UNISWAP_API_KEY=`/`ALCHEMY_KEY=` dengan nilai
- Alamat wallet personal `0xCCE9…` (diganti burn addr `0x…dEaD`)

Bypass (kalau paham risiko): `git commit --no-verify`

## Checklist sebelum share file baru ke repo
1. File itu memang source/test/docs — bukan dump data lokal?
2. Tidak ada nilai API key / token yang di-hardcode (pakai `process.env`)?
3. Tidak ada alamat wallet pribadi / target copy di hardcode?
4. `git status` dicek sebelum `git add -A` — tidak ada file lokal liar?

## Kalau tak sengaja commit secret
1. Jangan panik: `git rm --cached <file>` + commit + push (menghapus dari main)
2. ROTASI secret-nya — ini yang menyelamatkan, bukan menghapus file
3. Riwayat commit lama masih reachable via SHA; untuk hapus total pakai `git filter-repo`
