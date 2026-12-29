// bench-v4.mjs — READ-ONLY. Beban nyata list-fast: 12 posisi x getV4Position.
// Varian A: paralel penuh (seperti bot). Varian B: concurrency 4. Tidak menulis DB.
import fs from 'node:fs';
for (const line of fs.readFileSync('.env','utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const db = JSON.parse(fs.readFileSync('data/bot.json','utf8'));
const ids = db.positions.filter(p => p.status === 'open' && String(p.chain_id) === '4663').map(p => p.token_id || p.tokenId);
const { getV4Position } = await import('../dist/chain/v4.js');
console.log('posisi open =', ids.length);

async function run(label, conc, reps) {
  const walls = [];
  let errs = 0;
  for (let i = 0; i < reps; i++) {
    const t0 = Date.now();
    if (conc === 0) {
      const r = await Promise.all(ids.map(id => getV4Position(4663, BigInt(id)).catch(e => { errs++; return null; })));
      walls.push(Date.now() - t0);
      void r;
    } else {
      const queue = [...ids];
      const worker = async () => { while (queue.length) { const id = queue.shift(); try { await getV4Position(4663, BigInt(id)); } catch { errs++; } } };
      await Promise.all(Array.from({length: conc}, worker));
      walls.push(Date.now() - t0);
    }
  }
  walls.sort((a,b)=>a-b);
  const med = walls[Math.floor(walls.length/2)];
  console.log(`${label}: n=${reps} min=${walls[0]}ms med=${med}ms max=${walls[walls.length-1]}ms err=${errs}`);
}

await run('A paralel penuh ', 0, 8);
await run('B concurrency 4 ', 4, 8);
await run('A paralel penuh #2', 0, 8);
process.exit(0);
