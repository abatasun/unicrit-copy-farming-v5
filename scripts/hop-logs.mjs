// hop-logs.mjs — DI DALAM container. Pilih hop terbaik utk getLogs 250blk + cek eth_chainId.
const K = process.env.AKEY || 'https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY ?? 'ALCHEMY_KEY_REQUIRED'}';
const H = { drpc: 'https://robinhood.drpc.org', alchemy: K, blockmachine: 'https://rpc-robinhood.blockmachine.io', official: 'https://rpc.mainnet.chain.robinhood.com' };
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
async function t(url, method, params, timeout = 15000) {
  const s = performance.now();
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) });
    const j = JSON.parse(await r.text());
    const ms = Math.round(performance.now() - s);
    return j.error ? { ms, tag: `ERR ${String(j.error.message).slice(0, 45)}` } : { ms, tag: Array.isArray(j.result) ? `OK rows=${j.result.length}` : 'OK' };
  } catch (e) { return { ms: Math.round(performance.now() - s), tag: `FAIL ${String(e.message).slice(0, 25)}` }; }
}
const headJ = await (await fetch(H.drpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json();
const head = parseInt(headJ.result, 16);
const from250 = '0x' + (head - 250).toString(16);
for (const [name, url] of Object.entries(H)) {
  const logs = [];
  for (let i = 0; i < 3; i++) logs.push(await t(url, 'eth_getLogs', [{ fromBlock: from250, toBlock: 'latest', address: POSM }]));
  console.log(`${name.padEnd(13)} getLogs250 x3: ` + logs.map((x) => `${x.ms}ms ${x.tag.startsWith('OK') ? 'OK' : x.tag.slice(0, 26)}`).join(' | '));
  const cid = [];
  for (let i = 0; i < 3; i++) cid.push(await t(url, 'eth_chainId', []));
  console.log(`${' '.repeat(13)} eth_chainId x3: ` + cid.map((x) => `${x.ms}ms ${x.tag}`).join(' | '));
}
