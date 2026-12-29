// alim.mjs — cari batas range getLogs pada Alchemy free tier.
const U = 'https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY ?? 'ALCHEMY_KEY_REQUIRED'}';
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const h = parseInt((await (await fetch(U, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()).result, 16);
for (const span of [1, 2, 5, 10, 50, 100, 250]) {
  const r = await fetch(U, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: '0x' + (h - span).toString(16), toBlock: 'latest', address: POSM }] }) });
  const j = await r.json();
  console.log('span=' + String(span).padStart(4), j.error ? 'ERR ' + j.error.message : 'OK rows=' + j.result.length);
  await new Promise((s) => setTimeout(s, 200));
}
