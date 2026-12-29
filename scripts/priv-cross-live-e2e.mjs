// POST-DEPLOY check: (1) wiring baris SILANG ada di IMAGE LIVE, (2) modul LIVE dipakai data NYATA.
// Jalankan DI DALAM container: docker exec unicrit-bot node /app/_cx.mjs
import fs from 'node:fs';

const botJs = fs.readFileSync('/app/dist/bot/bot.js', 'utf8');
const privJs = fs.readFileSync('/app/dist/chain/priv.js', 'utf8');
const cnt = (s, re) => (s.match(re) ?? []).length;
console.log('--- WIRING IMAGE LIVE ---');
console.log(`bot.js  crossCheckNote        refs=${cnt(botJs, /crossCheckNote/g)}`);
console.log(`bot.js  privLineForToken      refs=${cnt(botJs, /privLineForToken/g)}`);
console.log(`bot.js  privLineForToken(...verdict.stats) refs=${cnt(botJs, /privLineForToken\([^)]*verdict\.stats\)/g)}`);
console.log(`bot.js  CF_PRIV_CHECK         refs=${cnt(botJs, /CF_PRIV_CHECK/g)}`);
console.log(`priv.js crossCheckNote        ada=${privJs.includes('crossCheckNote')}`);
console.log(`priv.js HARDCODED             ada=${privJs.includes('HARDCODED')}`);
console.log(`priv.js label GMGN SALAH      ada=${privJs.includes('SALAH')}`);

const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { crossCheckNote, privilegeReport, privilegeLine } = await import('/app/dist/chain/priv.js');
const { checkMemeSecurity } = await import('/app/dist/chain/copyFarm.js');
const readFor = (chainId) => {
  const c = getPublicClient(chainId);
  return {
    getCode: (a) => c.getCode({ address: a }),
    getStorageAt: (a, slot) => c.getStorageAt({ address: a, slot }),
    call: async (a, data) => (await c.call({ to: a, data }))?.data,
  };
};
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const T = [
  ['SHIT (harap: catatan HARDCODED)', '0x22Eb9f1C5385eD74257Da42d8021916C2d837135'],
  ['BORRO (harap: tanpa catatan)', '0x89B76DCDDa801f2e456765742C64950eB2A0c93C'],
];
console.log('\n--- MODUL LIVE × DATA NYATA (chain 4663) ---');
let hit = 0;
for (const [label, tk] of T) {
  let stats = null;
  try {
    const v = await checkMemeSecurity(4663, tk, USDG, 10, { maxTop10Pct: 60 });
    stats = v.stats ?? null;
  } catch (e) {
    console.log(`  ${label}: GMGN error ${e?.message ?? e}`);
  }
  const r = await privilegeReport(readFor(4663), tk);
  const note = crossCheckNote(stats, r);
  if (note) hit++;
  console.log(`  ${label}\n    GMGN honeypot=${stats?.honeypot} renounced=${stats?.renounced}`);
  console.log(`    ${privilegeLine(r)}`);
  console.log(`    SILANG: ${note ?? '(tidak ada catatan)'}`);
}
console.log(`\nRINGKAS: catatan silang muncul=${hit}/${T.length}`);
console.log('SELESAI');
