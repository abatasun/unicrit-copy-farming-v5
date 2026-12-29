// rpcenv.mjs — READ-ONLY. Baca .env, uji RPC_4663 yang SUDAH dikonfigurasi bot.
// Key TIDAK pernah dicetak (URL dimask). Host-direct, tanpa ubah config.
import { readFileSync } from 'node:fs';
const env = {};
for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
}
const mask = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}/…(key ${x.pathname.length - 1} ch)`; } catch { return '(invalid)'; } };
const urls = { RPC_4663: env.RPC_4663, ROBINHOOD_FALLBACK_RPCS: env.ROBINHOOD_FALLBACK_RPCS, RPC_56: env.RPC_56, RPC_8453: env.RPC_8453 };
for (const [k, v] of Object.entries(urls)) console.log(`${k} = ${v ? mask(v) : '(unset)'}`);
console.log('--- .env keys terkait RPC:', Object.keys(env).filter((k) => /RPC|ALCHEMY|QUICK|DRPC|KEY/i.test(k)).join(', '), '\n');

const target = env.RPC_4663;
if (!target) { console.log('RPC_4663 unset'); process.exit(0); }
async function t(method, params) {
  const s = performance.now();
  const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const ms = Math.round(performance.now() - s);
  const txt = await r.text();
  let tag = `HTTP ${r.status}`;
  try { const j = JSON.parse(txt); tag = j.error ? `ERR ${String(j.error.message).slice(0, 60)}` : (Array.isArray(j.result) ? `OK rows=${j.result.length}` : 'OK'); } catch { tag = txt.slice(0, 60); }
  return `${String(ms).padStart(5)}ms  ${tag}`;
}
console.log('eth_blockNumber       ', await t('eth_blockNumber', []));
console.log('eth_call balanceOf    ', await t('eth_call', [{ to: '0x58daec3116aae6d93017baaea7749052e8a04fa7', data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest']));
console.log('eth_getLogs 250blk    ', await t('eth_getLogs', [{ fromBlock: '0x4ab3200', toBlock: '0x4ab32fa', address: '0x58daec3116aae6d93017baaea7749052e8a04fa7' }]));
console.log('eth_getLogs 2k blk    ', await t('eth_getLogs', [{ fromBlock: '0x4ab2600', toBlock: '0x4ab32fa', address: '0x58daec3116aae6d93017baaea7749052e8a04fa7' }]));
console.log('alchemy_getAssetTransfers', await t('alchemy_getAssetTransfers', [{ fromBlock: '0x0', toBlock: 'latest', contractAddresses: ['0x58daec3116aae6d93017baaea7749052e8a04fa7'], category: ['erc721'], withMetadata: false, excludeZeroValue: false, maxCount: '0x3e8', toAddress: '0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }]));
console.log('eth_getBalance        ', await t('eth_getBalance', ['0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2', 'latest']));
