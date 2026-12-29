// E2E — mode KETAT (opsi #1: renounce/open-source → WARN), data NYATA dari ledger + ambang LIVE.
// Meniru persis konstruksi securityGateForTokens() (termasuk `stats` + flag strict).
const fs = await import('node:fs');
const cf = await import('/app/dist/chain/copyFarm.js');

const CH = 4663;
const raw = (process.env.CF_MINT_SEC_STRICT ?? '').trim().toLowerCase();
const STRICT = !['off', '0', 'false', 'no'].includes(raw);
console.log(`CF_MINT_SEC_STRICT=[${raw}] → strict aktif = ${STRICT}`);

const db = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
const positions = Array.isArray(db) ? db : db.positions ?? [];
console.log('posisi di ledger =', positions.length);

const pick = (sym) =>
  positions
    .filter((p) => `${p.label ?? ''}${p.symbol0 ?? ''}${p.symbol1 ?? ''}`.includes(sym))
    .slice(-1)[0];

const targets = [
  ['BORRO/USDG (sehat, dari ledger)', pick('BORRO')],
  [
    'SHIT (kontrol BLOCK)',
    { token0: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', token1: '0x22Eb9f1C5385eD74257Da42d8021916C2d837135' },
  ],
];

const run = async (name, p) => {
  if (!p) return console.log(`\n--- ${name}: TIDAK ADA di ledger ---`);
  console.log(`\n--- ${name} ---`);
  const verdict = await cf.checkMemeSecurity(CH, p.token0, p.token1, 10, { maxTop10Pct: 60 });
  const st = verdict.stats;
  console.log('stats  =', JSON.stringify(st ?? null).slice(0, 260));
  for (const strict of [false, true]) {
    const g = cf.manualMintGate({
      ok: verdict.ok,
      reason: verdict.reason,
      transient: verdict.transient,
      strict,
      renounced: st?.renounced,
      openSource: st?.openSource,
    });
    const sec = { action: g.action, reason: g.reason, lines: verdict.lines ?? [], stats: st };
    const line =
      cf.securityLineFromVerdict(sec) ??
      (g.action === 'block'
        ? `⛔ Cek token GAGAL: ${g.reason ?? 'tidak lolos'} — Confirm akan MENAHAN mint`
        : '🔍 Cek token: pasangan token belum lengkap — tak dipindai');
    console.log(`  strict=${String(strict).padEnd(5)} action=${g.action.padEnd(5)} KARTU: ${line.slice(0, 200)}`);
  }
};

for (const [name, p] of targets) await run(name, p);

// Cari token NYATA dengan renounced/openSource = false untuk membuktikan baris ⚠️ muncul di LIVE.
console.log('\n--- cari token nyata dgn renounced=false / openSource=false (maks 4 kandidat) ---');
const seen = new Set();
let shown = 0;
for (const p of [...positions].reverse()) {
  if (!p?.token0 || !p?.token1 || seen.has(p.token0)) continue;
  seen.add(p.token0);
  if (shown >= 4) break;
  shown++;
  const v = await cf.checkMemeSecurity(CH, p.token0, p.token1, 10, { maxTop10Pct: 60 });
  const s = v.stats;
  const g = cf.manualMintGate({
    ok: v.ok,
    reason: v.reason,
    transient: v.transient,
    strict: STRICT,
    renounced: s?.renounced,
    openSource: s?.openSource,
  });
  const tag = `${(p.label ?? p.symbol1 ?? '?').slice(0, 18)} | ren=${s?.renounced} os=${s?.openSource} | ${g.action}`;
  const line = cf.securityLineFromVerdict({ action: g.action, reason: g.reason, lines: v.lines ?? [], stats: s });
  console.log(`  ${tag} → ${(line ?? `[${v.reason ?? 'no-data'}]`).slice(0, 190)}`);
}
