// alchemy-probe.mjs — READ-ONLY. Uji endpoint Alchemy user (key DIMASK di output).
// Host-direct + bisa dipipe ke container. Fokus: method yang bikin publicnode gagal.
const KEY = process.env.ALCHEMY_TEST_URL || process.env.ALCHEMY_TEST_URL || 'https://robinhood-mainnet.g.alchemy.com/v2/ALCHEMY_KEY_REQUIRED';
const URL_ = KEY;
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0x000000000000000000000000000000000000dEaD';
const label = URL_.replace(/\/v2\/.*$/, '/v2/***');
async function t(method, params, timeout = 20000) {
  const s = performance.now();
  try {
    const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) });
    const txt = await r.text();
    const ms = Math.round(performance.now() - s);
    let j; try { j = JSON.parse(txt); } catch { return { ms, tag: `HTTP ${r.status} ${txt.slice(0, 50)}` }; }
    if (j.error) return { ms, tag: `ERR ${String(j.error.message).slice(0, 70)}` };
    const res = j.result;
    return { ms, tag: Array.isArray(res) ? `OK rows=${res.length}` : (res && typeof res === 'object' ? `OK ${Object.keys(res).slice(0, 4).join(',')}` : `OK ${String(res).slice(0, 20)}`) };
  } catch (e) { return { ms: Math.round(performance.now() - s), tag: `FAIL ${String(e.cause?.code || e.message).slice(0, 35)}` }; }
}
console.log('endpoint =', label, '\n');
const headR = await t('eth_blockNumber', []);
console.log('eth_blockNumber       ', headR.ms + 'ms', headR.tag);
const head = parseInt((await (await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()).result, 16);
const cases = [
  ['eth_chainId', [], []],
  ['eth_call', [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest'], 'eth_call'],
  ['eth_getBalance', [HOT, 'latest'], 'eth_getBalance'],
  ['eth_getLogs 250blk', [{ fromBlock: '0x' + (head - 250).toString(16), toBlock: 'latest', address: POSM }], 'eth_getLogs'],
  ['eth_getLogs 5000blk', [{ fromBlock: '0x' + (head - 5000).toString(16), toBlock: 'latest', address: POSM }], 'eth_getLogs'],
  ['eth_getLogs 50kblk', [{ fromBlock: '0x' + Math.max(0, head - 50000).toString(16), toBlock: 'latest', address: POSM }], 'eth_getLogs'],
  ['eth_getTransactionCount', [HOT, 'latest'], 'eth_getTransactionCount'],
  ['alchemy_getAssetTransfers', [{ fromBlock: '0x0', toBlock: 'latest', contractAddresses: [POSM], category: ['erc721'], withMetadata: false, excludeZeroValue: false, maxCount: '0x3e8', toAddress: HOT }], 'alchemy_getAssetTransfers'],
  ['eth_feeHistory', ['0x4', 'latest', []], 'eth_feeHistory'],
  ['eth_getBlockByNumber', ['latest', false], 'eth_getBlockByNumber'],
  ['eth_getTransactionReceipt', ['0x' + '1'.repeat(64)], 'eth_getTransactionReceipt'],
];
for (const [lbl, p, m] of cases) { const r = await t(m || lbl, p); console.log(lbl.padEnd(24), String(r.ms).padStart(6) + 'ms', r.tag); await new Promise((s) => setTimeout(s, 250)); }
// burst
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest'] });
const s0 = performance.now(); let ok = 0, bad = 0, e0 = '';
await Promise.all(Array.from({ length: 20 }, async () => {
  try { const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); const x = JSON.parse(await r.text()); if (x.error) { bad++; e0 = String(x.error.message).slice(0, 50); } else ok++; }
  catch (e) { bad++; e0 = String(e.message).slice(0, 50); }
}));
console.log(`\nburst 20 paralel: ok=${ok} bad=${bad} wall=${Math.round(performance.now() - s0)}ms ${bad ? e0 : ''}`);
