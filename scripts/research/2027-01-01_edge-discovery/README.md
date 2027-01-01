# Edge Discovery & NAV Measurement — 01/01/2027

Alat pengukuran read-only untuk unicrit v5. Sumber live: `~/AppData/Local/hermes/scripts/`
(cron-cron menjalankan DARI sana); salinan di folder ini = arsip git.

## Daftar alat & jadwal (cron Hermes, semua no_agent + silent kecuali berita)
| Script | Jadwal | Fungsi |
|---|---|---|
| `nav_digest.py` | harian 04:00 (`dece2b851698`) | NAV = Wallet+LP+fees; util, fee7d, FCR proxy (PARTIAL), dry powder, MDD; rekonsiliasi bot.json vs on-chain; history `data/pool_forensics/nav_daily.jsonl` |
| `audit_be_and_replication.py` | manual | Audit BE economics + pseudo-replikasi (unit analisis = pool, bukan posisi) |
| `edge1_pool_selection.py` | manual | Edge 1: 14 fitur × 11 pool event, all-run-all-report, Spearman + LOO + bench stable 5% |
| `edge1_weekly_rerun.py` | Min 08:00 (`5f30d02d1cd0`) | Rerun Edge 1 + delta lama→baru + arsip `EDGE1_HISTORY/<tanggal>/`; signature material-only (anti-noise) |
| `pos_journey_snapshot.py` | jam-an :40 (`0366364af864`) | Snapshot posisi open (value/fees/inRange + DexScreener host-side) → `position_journey.jsonl` |
| `journey_quality_report.py` | Min 08:10 (`64c621bd5af3`) | Coverage/completeness/pool-independen/exit-proximity/gap-dup |
| `gas_probe.js` | manual | Probe gas via receipt (RPC_4663 = daftar koma; drpc Orbit tolak eth_getTransaction lama) |
| `pool_lessons_base_rate.patched.py` | (live: `hermes/scripts/pool_lessons.py`, cron 03:30) | Atribusi rule kini kondisional-vs-base-rate + lift + skip grup <5 |

## Temuan kunci hari ini (bukti di data/pool_forensics/*.md/csv, tidak di-commit — data/**)
- 74 posisi = hanya 11 pool independen; klaim "VL entry≥1 WIN-driver" = artefak base-rate (gugur).
- BE drag TIDAK material (36% dollar-jam); beban real = cluster LOSS (BONER satu pool −$30,9 ≈ 88% loss).
- Satu-satunya hipotesis hidup: exit liquidity rendah (rho −0,6) — arah exit, bukan entry.
- 9/11 pool kalah dari stable 5% APR. Gas 7d = $1,07 (efektif nol). PnL all-time indikasi −$8,5k.
- 11 posisi open = 3 pool independen.

## Aturan yang dipegang
Rule = KANDIDAT sampai lolos OOS split-waktu. Laporan wajib ACCEPT/REJECT/INSUFFICIENT + LOO +
SHA input + arsip versi. MISSING ≠ imputasi. Bot live TIDAK disentuh (item candidate log = proposal).
