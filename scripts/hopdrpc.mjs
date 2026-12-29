// hopdrpc.mjs — READ-ONLY. Uji robinhood.drpc.org (endpoint gratis yang BELUM dipakai bot).
// Fokus: eth_getLogs (yang bikin hop lain gagal) + eth_call + method murah.
const URL_ = 'https://robinhood.drpc.org';
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0x000000000000000000000000000000000000dEaD';
const REPS = 5;

async function rpc(method, params, timeoutMs = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(URL_, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ac.signal,
    });
    const ms = performance.now() - t0;
    const txt = await r.text();
    if (!r.ok) return { ms, err: `HTTP ${r.status} ${txt.slice(0, 60)}` };
    const j = JSON.parse(txt);
    if (j.error) return { ms, err: `RPCcode${j.error.code}:${String(j.error.message).slice(0, 50)}` };
    return { ms, ok: true, data: j.result };
  } catch (e) {
    return { ms: performance.now() - t0, err: e.name === 'AbortError' ? `TIMEOUT>${timeoutMs}` : String(e.message).slice(0, 40) };
  } finally { clearTimeout(t); }
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[s.length >> 1]) : null; };

const head = (await rpc('eth_blockNumber', [])).data;
const n = parseInt(head, 16);
console.log(`drpc head=${n}`);
const CASES = [
  ['eth_blockNumber', []],
  ['eth_chainId', []],
  ['eth_call balanceOf(POSM,hot)', ['eth_call', [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest']]],
  ['eth_getBalance(hot)', ['eth_getBalance', [HOT, 'latest']]],
  ['eth_getLogs 50blk POSM', ['eth_getLogs', [{ fromBlock: '0x' + (n - 50).toString(16), toBlock: 'latest', address: POSM }]]],
  ['eth_getLogs 2k blk POSM', ['eth_getLogs', [{ fromBlock: '0x' + (n - 2000).toString(16), toBlock: 'latest', address: POSM }]]],
];
for (const [label, c] of CASES) {
  const [m, p] = c.length === 2 ? c : c;
  const times = []; let okC = 0, err = '', info = '';
  for (let i = 0; i < REPS; i++) {
    const r = await rpc(...(c.length === 2 ? [c[0], c[1]] : [c[0], c[1]]));
    if (r.ok) { okC++; times.push(r.ms); info = Array.isArray(r.data) ? `rows=${r.data.length}` : String(r.data).slice(0, 18); }
    else err = r.err;
  }
  console.log(`${label.padEnd(28)} ${String(okC + '/' + REPS).padEnd(6)} ${String(med(times) ?? '-').padEnd(7)} ${okC ? info : err}`);
}
