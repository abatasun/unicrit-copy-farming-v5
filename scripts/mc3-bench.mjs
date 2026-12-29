import fs from 'node:fs';
for (const l of fs.readFileSync('.env','utf8').split(/\r?\n/)) { const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }
const db = JSON.parse(fs.readFileSync('data/bot.json','utf8'));
const ids = db.positions.filter(p => p.status === 'open' && String(p.chain_id) === '4663').map(p => BigInt(p.token_id || p.tokenId));
const { getV4PositionsBatch } = await import('../dist/chain/v4Batch.js');
const t = [];
for (let i = 0; i < 12; i++) { const a = Date.now(); await getV4PositionsBatch(4663, ids); t.push(Date.now() - a); }
const s = [...t].sort((x, y) => x - y);
console.log('n=' + t.length, 'median=' + s[Math.floor(s.length / 2)], 'min=' + s[0], 'max=' + s[s.length - 1]);
console.log(t.join(' '));
