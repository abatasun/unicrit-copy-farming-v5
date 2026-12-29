// drpc-logs.mjs — dijalankan DI DALAM container. Uji batas range getLogs dRPC (dynamic window).
const url = 'https://robinhood.drpc.org';
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
async function call(m, p) {
  const s = performance.now();
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }), signal: AbortSignal.timeout(15000) });
  const ms = Math.round(performance.now() - s);
  const j = JSON.parse(await r.text());
  return { ms, j };
}
const b = await call('eth_blockNumber', []);
const head = parseInt(b.j.result, 16);
console.log('head =', head, `(${b.ms}ms)`);
for (const span of [50, 100, 250, 500, 1000, 2000]) {
  const from = '0x' + (head - span).toString(16);
  const r = await call('eth_getLogs', [{ fromBlock: from, toBlock: 'latest', address: POSM }]);
  const tag = r.j.error ? `ERR ${String(r.j.error.message).slice(0, 60)}` : `OK rows=${r.j.result.length}`;
  console.log(`span=${String(span).padStart(4)}blk  ${String(r.ms).padStart(5)}ms  ${tag}`);
  await new Promise((s) => setTimeout(s, 400));
}
