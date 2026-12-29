// hop-attrib.mjs — DI DALAM container. Atribusi sisa 2-3s: mana hop yang lambat utk pola list-fast.
const H = { drpc: 'https://robinhood.drpc.org', blockmachine: 'https://rpc-robinhood.blockmachine.io', official: 'https://rpc.mainnet.chain.robinhood.com' };
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2';
async function t(url, method, params) {
  const s = performance.now();
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
    const txt = await r.text();
    const ms = Math.round(performance.now() - s);
    const j = JSON.parse(txt);
    return { ms, tag: j.error ? `ERR ${String(j.error.message).slice(0, 45)}` : (Array.isArray(j.result) ? `OK rows=${j.result.length}` : 'OK') };
  } catch (e) { return { ms: Math.round(performance.now() - s), tag: `FAIL ${String(e.message).slice(0, 30)}` }; }
}
const b = await t(H.drpc, 'eth_blockNumber', []);
const head = parseInt((await (await fetch(H.drpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()).result, 16);
console.log('head', head);
for (const [name, url] of Object.entries(H)) {
  // getLogs 250blk (pola list-fast)
  const g = await t(url, 'eth_getLogs', [{ fromBlock: '0x' + (head - 250).toString(16), toBlock: 'latest', address: POSM }]);
  console.log(`${name.padEnd(13)} getLogs250 ${String(g.ms).padStart(6)}ms ${g.tag}`);
  // 10x eth_call berurutan (pola enumerasi)
  const s = performance.now(); let ok = 0, err = '';
  for (let i = 0; i < 10; i++) { const r = await t(url, 'eth_call', [{ to: POSM, data: '0x70a08231' + HOT.slice(2).toLowerCase().padStart(64, '0') }, 'latest']); if (r.tag.startsWith('OK')) ok++; else err = r.tag; }
  console.log(`${name.padEnd(13)} 10x eth_call ${String(Math.round(performance.now() - s)).padStart(6)}ms ok=${ok} ${err}`);
}
