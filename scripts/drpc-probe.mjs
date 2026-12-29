// drpc-probe.mjs — dijalankan DI DALAM container unicrit-bot (read-only).
// Mengukur: apakah dRPC + official RPC reachable dari container & berapa latensinya.
const targets = {
  drpc: 'https://robinhood.drpc.org',
  official: 'https://rpc.mainnet.chain.robinhood.com',
  publicnode: 'https://robinhood-rpc.publicnode.com',
};
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const body = (m, p) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p });
async function t(url, method, params) {
  const s = performance.now();
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(method, params), signal: AbortSignal.timeout(10000) });
    const ms = Math.round(performance.now() - s);
    const txt = await r.text();
    let tag = `HTTP ${r.status}`;
    try { const j = JSON.parse(txt); tag = j.error ? `ERR ${String(j.error.message).slice(0, 55)}` : (Array.isArray(j.result) ? `OK rows=${j.result.length}` : 'OK'); } catch { tag = txt.slice(0, 50); }
    return `${String(ms).padStart(5)}ms ${tag}`;
  } catch (e) { return `${String(Math.round(performance.now() - s)).padStart(5)}ms FETCH-FAIL ${String(e.name)} ${String(e.cause?.code || e.message).slice(0, 40)}`; }
}
const head = await t('https://robinhood.drpc.org', 'eth_blockNumber', []);
console.log('container -> drpc head:', head);
for (const [name, url] of Object.entries(targets)) {
  console.log(`${name.padEnd(11)} eth_call      `, await t(url, 'eth_call', [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest']));
  console.log(`${name.padEnd(11)} getLogs 250blk`, await t(url, 'eth_getLogs', [{ fromBlock: '0x4ab3200', toBlock: '0x4ab32fa', address: POSM }]));
  console.log(`${name.padEnd(11)} getBalance   `, await t(url, 'eth_getBalance', ['0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2', 'latest']));
}
