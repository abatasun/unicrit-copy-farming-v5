/**
 * Diagnostik read-only: berapa posisi & berapa "pool" (grup) yang sedang terbuka,
 * dan berapa yang TERLIHAT oleh menu lama (cap 20 di /close, 15 di /list).
 *   node scripts/close-menu-count.mjs
 */
const CHAIN = 4663;

const pos = await import('../dist/chain/positions.js');
const db = await import('../dist/db/index.js');

const positions = await pos.listPositionsFast(CHAIN);
const groups = new Map(); // key: ladderId atau tokenId
for (const p of positions) {
  let ladder = null;
  try {
    ladder = db.getLadderIdFor(CHAIN, p.tokenId.toString());
  } catch (e) {
    ladder = null;
  }
  const key = ladder ? `ladder:${ladder}` : `solo:${p.tokenId}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(p.tokenId.toString());
}

const g = [...groups.entries()];
const ladders = g.filter(([k]) => k.startsWith('ladder:'));
console.log(`posisi terbuka   : ${positions.length}`);
console.log(`grup ("pool")    : ${g.length}  (solo=${g.length - ladders.length}, ladder=${ladders.length})`);
for (const [k, ids] of ladders) console.log(`   ${k} ×${ids.length} rungs: ${ids.join(',')}`);
console.log('');
console.log(`menu /close sekarang menampilkan : ${Math.min(g.length, 20)} dari ${g.length}  (cap .slice(0,20))`);
console.log(`menu /list  sekarang menampilkan : ${Math.min(g.length, 15)} dari ${g.length}  (cap .slice(0,15))`);
console.log(`hilang dari /close : ${Math.max(0, g.length - 20)} grup`);
console.log(`hilang dari /list  : ${Math.max(0, g.length - 15)} grup`);
