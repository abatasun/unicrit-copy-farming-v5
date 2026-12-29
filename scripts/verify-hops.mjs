// verify-hops.mjs — READ-ONLY. Cetak urutan hop yang AKAN dipakai bot setelah edit .env.
import { readFileSync } from 'node:fs';
for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
}
const mod = await import('../dist/config.js');
const hops = mod.rpcUrlsForChain(4663);
console.log(`rpcUrlsForChain(4663) -> ${hops.length} hop:`);
hops.forEach((h, i) => console.log(`  ${i + 1}. ${h}`));
