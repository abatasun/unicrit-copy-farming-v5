// E2E LIVE (jalankan di dalam container, setelah recreate):
//  1) wiring di image: saklar + helper + titik enrich
//  2) baris on-chain nyata untuk token posisi yang SEDANG terbuka
import fs from 'node:fs';

const botjs = fs.readFileSync('/app/dist/bot/bot.js', 'utf8');
const refs = (re) => (botjs.match(re) || []).length;
console.log('== WIRING DI IMAGE ==');
console.log('  CF_PRIV_CHECK refs     :', refs(/CF_PRIV_CHECK/g), '(harap 1)');
console.log('  privLineForToken refs  :', refs(/privLineForToken/g), '(harap 3 = 1 def + gate + flip)');
console.log('  secText( refs          :', refs(/secText\(/g), '(harap 4 = 1 def + 3 render)');
console.log('  priv.ts ada di image   :', fs.existsSync('/app/dist/chain/priv.js'));

(async () => {
  const { getPublicClient } = await import('/app/dist/chain/clients.js');
  const { privilegeReport, privilegeLine } = await import('/app/dist/chain/priv.js');
  const c = getPublicClient(4663);
  const read = {
    getCode: (a) => c.getCode({ address: a }),
    getStorageAt: (a, slot) => c.getStorageAt({ address: a, slot }),
    call: async (a, d) => (await c.call({ to: a, data: d }))?.data,
  };

  const store = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
  const items = store.items || store.positions || Object.values(store)[0] || [];
  const set = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    for (const side of ['token0', 'token1']) {
      const a = it?.[side]?.address || it?.[side];
      const sym = it?.[side]?.symbol || '';
      if (typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)) set.set(a.toLowerCase(), sym);
    }
  }
  console.log('\n== BARIS ON-CHAIN (token posisi terbuka, n=%d) ==', set.size);
  let warn = 0, pass = 0, unk = 0;
  for (const [a, sym] of [...set].slice(0, 8)) {
    try {
      const r = await privilegeReport(read, a);
      if (r.verdict === 'warn') warn++; else if (r.verdict === 'pass') pass++; else unk++;
      console.log(`  ${(sym || '?').padEnd(10)} ${a}  → ${privilegeLine(r)}`);
    } catch (e) {
      console.log(`  ${(sym || '?').padEnd(10)} ${a}  → ERROR ${e.message}`);
    }
  }
  console.log(`\nRINGKAS: pass=${pass} warn=${warn} unknown=${unk}`);
})();
