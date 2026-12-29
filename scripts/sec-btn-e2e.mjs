// E2E v2 — tombol "🔍 Cek keamanan": pakai pasangan token ASLI dari ledger + ambang LIVE
// (maxTaxPct=10, maxTop10Pct=60) supaya sama persis dengan securityGateForTokens().
const fs = await import('node:fs');
const cf = await import('/app/dist/chain/copyFarm.js');

const CH = 4663;
const DATA = '/app/data/bot.json';
const db = JSON.parse(fs.readFileSync(DATA, 'utf8'));
const positions = Array.isArray(db) ? db : db.positions ?? [];
console.log('posisi di ledger =', positions.length);

const pick = (sym) =>
  positions
    .filter((p) => (p.label ?? '').includes(sym) || (p.symbol0 ?? '').includes(sym) || (p.symbol1 ?? '').includes(sym))
    .slice(-1)[0];

const targets = [
  ['BORRO/USDG (sehat — dari ledger)', pick('BORRO')],
  ['SHIT (kontrol block)', { token0: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', token1: '0x22Eb9f1C5385eD74257Da42d8021916C2d837135' }],
];

for (const [name, p] of targets) {
  if (!p) {
    console.log(`\n--- ${name}: TIDAK ADA di ledger ---`);
    continue;
  }
  const t0 = p.token0, t1 = p.token1;
  console.log(`\n--- ${name} ---`);
  console.log('token0 =', t0);
  console.log('token1 =', t1);
  const verdict = await cf.checkMemeSecurity(CH, t0, t1, 10, { maxTop10Pct: 60 });
  console.log('verdict.lines =', JSON.stringify(verdict.lines ?? [verdict.reason]).slice(0, 300));
  const res = cf.manualMintGate({ ok: verdict.ok, reason: verdict.reason, transient: verdict.transient });
  // PERSIS securityGateForTokens(): SecGateResult membawa `stats` dari verdict.
  const sec = { action: res.action, reason: res.reason, lines: verdict.lines ?? [], stats: verdict.stats };
  const line = cf.securityLineFromVerdict(sec);
  console.log('stats    =', JSON.stringify(sec.stats));
  const shown =
    line ??
    (res.action === 'block'
      ? `⛔ Cek token GAGAL: ${res.reason ?? 'tidak lolos cek keamanan'} — Confirm akan MENAHAN mint`
      : '🔍 Cek token: tak ada data (pasangan core/core) — tak dipindai');
  console.log('action   =', res.action, res.reason ? `(${res.reason})` : '');
  console.log('KARTU    :', shown);
  console.log('KEYBOARD :', res.action === 'block' ? '⚠️ Mint anyway (bypass) + ❌ Cancel' : '✅ Confirm mint / ⚙️ Width / 💱 Asset / 🔍 Cek keamanan');
}
