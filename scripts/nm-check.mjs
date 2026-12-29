// nm-check.mjs — READ-ONLY, cross-check kepemilikan POSM NFT via drpc + official (raw eth_call).
const HOPS = { drpc: 'https://robinhood.drpc.org', official: 'https://rpc.mainnet.chain.robinhood.com' };
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0x000000000000000000000000000000000000dEaD';
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const padId = (n) => BigInt(n).toString(16).padStart(64, '0');
async function call(url, to, data) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }) });
  const j = JSON.parse(await r.text());
  if (j.error) return { err: String(j.error.message).slice(0, 70) };
  return { data: j.result };
}
const IDS = [1811726, 2266939, 2320516, 3036722, 3520547, 3520598, 3538773, 3539367, 3540760];
for (const [name, url] of Object.entries(HOPS)) {
  console.log(`=== ${name} (${url}) ===`);
  const bal = await call(url, POSM, '0x70a08231' + pad(HOT));
  console.log('  balanceOf(hot) =', bal.err ? `ERR ${bal.err}` : BigInt(bal.data).toString());
  const owned = [];
  for (const id of IDS) {
    const r = await call(url, POSM, '0x6352211e' + padId(id));
    if (r.err) console.log(`  id=${id}  ownerOf: REVERT (${r.err.slice(0, 40)})`);
    else { const o = '0x' + r.data.slice(26).toLowerCase(); const mine = o === HOT.toLowerCase(); if (mine) owned.push(id); console.log(`  id=${id}  owner=${o}${mine ? '  <= MILIK KITA' : ''}`); }
  }
  console.log(`  -> dimiliki wallet: ${owned.length} dari ${IDS.length} id dicek\n`);
}
