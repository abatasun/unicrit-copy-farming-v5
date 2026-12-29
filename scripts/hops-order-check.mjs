// test_hops_order.mjs — verifikasi urutan hop + alchemyRpcFor (output dimask, tanpa kredensial).
// Baca .env sendiri lalu dynamic import dist/config.js (env harus siap SEBELUM import).
import { readFileSync } from 'node:fs';

for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const { rpcUrlsForChain, alchemyRpcFor } = await import('./dist/config.js');
const mask = (u) => String(u || '(none)').replace(/(alchemy\.com\/v2\/)[A-Za-z0-9_-]+/, '$1[REDACTED]');

const list = rpcUrlsForChain(4663);
console.log('hop count =', list.length);
list.forEach((u, i) => console.log('  hop ' + (i + 1) + ' : ' + mask(u)));
const alc = alchemyRpcFor(4663);
console.log('alchemyRpcFor =', mask(alc));
console.log('hop1 = alchemy?', /alchemy/.test(list[0]));
console.log('alchemy masih ada di daftar?', !!alc);
