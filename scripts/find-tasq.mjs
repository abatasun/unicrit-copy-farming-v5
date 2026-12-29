// Cari entri "TasQ" di data bot (read-only) -> ambil pool/pair/alamat token.
import fs from 'node:fs';
const dump = (label, obj) => {
  const s = JSON.stringify(obj);
  const i = s.toLowerCase().indexOf('tasq');
  if (i < 0) { console.log(label + ': tak ada TasQ'); return; }
  console.log('--- ' + label + ' ctx ---');
  console.log(s.slice(Math.max(0, i - 700), i + 700));
};
for (const f of ['/app/data/krystal-apr-snap-4663.json', '/app/data/bot.json']) {
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    console.log('=== ' + f + ' (top keys: ' + Object.keys(j).slice(0, 10).join(',') + ') ===');
    const pools = j.pools || j.pool || j.data;
    console.log('tipe pools:', Array.isArray(pools) ? 'array len=' + pools.length : typeof pools);
    if (Array.isArray(pools)) {
      const hit = pools.filter((p) => JSON.stringify(p).toLowerCase().includes('tasq'));
      console.log('hits:', hit.length, JSON.stringify(hit.slice(0, 3), null, 1));
    }
    dump(f, j);
  } catch (e) { console.log(f, 'ERR', e.message); }
}
// cari alamat token 0x…CFE2… di seluruh data (kalau ada)
import { execSync } from 'node:child_process';
try {
  console.log('--- grep 0x… (data) ---');
  console.log(execSync("grep -rhoiE '0x[0-9a-f]{40}' /app/data/bot.json | sort -u | tail -8").toString());
} catch {}
