// hopdrpc2.mjs — READ-ONLY. Diagnosa detail dRPC: error penuh + header rate-limit + chunk getLogs.
const URL_ = 'https://robinhood.drpc.org';
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
async function raw(method, params) {
  const t0 = performance.now();
  const r = await fetch(URL_, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const ms = Math.round(performance.now() - t0);
  const txt = await r.text();
  const hdrs = {};
  for (const k of ['x-ratelimit-limit', 'x-ratelimit-remaining', 'retry-after', 'x-drpc-chain', 'server']) {
    const v = r.headers.get(k); if (v) hdrs[k] = v;
  }
  return { ms, status: r.status, body: txt.slice(0, 220), hdrs };
}
const _h = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) });
const head = JSON.parse(await _h.text());
console.log('eth_blockNumber raw:', JSON.stringify(head).slice(0, 200), '\n');

for (const m of ['eth_blockNumber', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getBalance', 'eth_call', 'eth_getTransactionCount', 'eth_getLogs', 'eth_feeHistory']) {
  const params = {
    eth_blockNumber: [], eth_chainId: [],
    eth_getBlockByNumber: ['latest', false],
    eth_getBalance: ['0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2', 'latest'],
    eth_call: [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest'],
    eth_getTransactionCount: ['0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2', 'latest'],
    eth_getLogs: [{ fromBlock: '0x4ab0000', toBlock: '0x4ab0001', address: POSM }],
    eth_feeHistory: ['0x4', 'latest', []],
  }[m];
  const r = await raw(m, params);
  console.log(`${m.padEnd(24)} ${r.status} ${r.ms}ms  ${JSON.stringify(r.hdrs)}  ${r.status === 200 ? 'OK' : r.body}`);
  await new Promise((s) => setTimeout(s, 700));
}
