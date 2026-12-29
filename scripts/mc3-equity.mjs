// mc3-equity.mjs — READ-ONLY. Uji ekuivalensi: getV4Position (read individual)
// vs getV4PositionsBatch (Multicall3 aggregate3). Harus identik per field.
import fs from 'node:fs';
for (const line of fs.readFileSync('.env','utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const db = JSON.parse(fs.readFileSync('data/bot.json','utf8'));
const ids = db.positions.filter(p => p.status === 'open' && String(p.chain_id) === '4663').map(p => p.token_id || p.tokenId);
const { getV4Position } = await import('../dist/chain/v4.js');
const { getV4PositionsBatch } = await import('../dist/chain/v4Batch.js');
const s = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() + 'n' : x));
console.log('posisi open =', ids.length);

const t1 = Date.now();
const single = new Map();
for (const id of ids) {
  const p = await getV4Position(4663, BigInt(id));
  single.set(String(id), p ? s(p) : 'null');
}
const t2 = Date.now();
const batch = await getV4PositionsBatch(4663, ids.map((i) => BigInt(i)));
const t3 = Date.now();

let diff = 0;
for (const id of ids) {
  const pa = single.get(String(id)) ?? 'MISSING';
  const pbRaw = batch.get(String(id));
  const pb = pbRaw ? s(pbRaw) : 'null';
  if (pa !== pb) {
    diff++;
    console.log('DIFF id=' + id);
    if (typeof pa === 'string' && typeof pb === 'string' && pa.startsWith('{')) {
      // field-level diff — beda karena state chain berubah (fee/liquidity) vs bug batch
      const A = JSON.parse(pa);
      const B = JSON.parse(pb);
      const keys = new Set([...Object.keys(A), ...Object.keys(B)]);
      for (const k of keys) {
        if (A[k] !== B[k]) console.log(`  field ${k}: single=${A[k]} batch=${B[k]}`);
      }
    } else {
      console.log('  single:', String(pa).slice(0, 240));
      console.log('  batch :', String(pb).slice(0, 240));
    }
  }
}
console.log('single=' + (t2 - t1) + 'ms batch=' + (t3 - t2) + 'ms beda=' + diff);
const first = batch.get(String(ids[0]));
if (first) console.log('contoh id ' + ids[0] + ': ' + s(first).slice(0, 300));
process.exit(diff === 0 ? 0 : 1);
