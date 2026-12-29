// hopcall.mjs — READ-ONLY. Uji eth_call (yang paling sering dipakai bot) per hop
// dengan calldata VALID (ownerOf tokenId 3520547 = id live). Host-direct.
const HOPS = {
  publicnode: 'https://robinhood-rpc.publicnode.com',
  blockmachine: 'https://rpc-robinhood.blockmachine.io',
  pocket: 'https://robinhood.api.pocket.network',
  blxrbdn: 'https://robinhood.rpc.blxrbdn.com',
  official: 'https://rpc.mainnet.chain.robinhood.com',
};
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const REPS = 5;
// ownerOf(3520547) ; getPoolAndPositionInfo(3520547) ; balanceOf(hot)
const CALLS = {
  'ownerOf(3520547)': '0x6352211e000000000000000000000000000000000000000000000000000000000035b823',
  'balanceOf(hot)': '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2',
};

async function rpc(url, method, params, timeoutMs = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ac.signal,
    });
    const ms = performance.now() - t0;
    const txt = await r.text();
    if (!r.ok) return { ms, err: `HTTP ${r.status}` };
    const j = JSON.parse(txt);
    if (j.error) return { ms, err: `RPCcode${j.error.code}:${String(j.error.message).slice(0, 40)}` };
    return { ms, ok: true, data: j.result };
  } catch (e) {
    return { ms: performance.now() - t0, err: e.name === 'AbortError' ? `TIMEOUT>${timeoutMs}` : String(e.message).slice(0, 40) };
  } finally { clearTimeout(t); }
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[s.length >> 1]) : null; };
const w = (s, n) => String(s).padEnd(n);

console.log(w('CALL', 20) + w('HOP', 14) + w('OK', 7) + w('MED_ms', 8) + 'SAMPLE / ERR');
for (const [label, data] of Object.entries(CALLS)) {
  for (const [name, url] of Object.entries(HOPS)) {
    const times = []; let lastErr = null, okCount = 0, sample = '';
    for (let i = 0; i < REPS; i++) {
      const r = await rpc(url, 'eth_call', [{ to: POSM, data }, 'latest']);
      if (r.ok) { okCount++; times.push(r.ms); sample = String(r.data).slice(0, 20); } else lastErr = r.err;
    }
    console.log(w(label, 20) + w(name, 14) + w(`${okCount}/${REPS}`, 7) + w(med(times) ?? '-', 8) + (okCount ? sample : lastErr));
  }
  console.log('');
}
