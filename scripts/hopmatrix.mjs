// hopmatrix.mjs — READ-ONLY benchmark. Menjawab: "apakah perlu key RPC?"
// Uji tiap hop fallback + official untuk method yang BENAR-BENAR dipakai bot.
// Tidak mengubah config/aturan bot. Jalankan dari HOST (bukan container).
const HOPS = {
  publicnode: 'https://robinhood-rpc.publicnode.com',
  blockmachine: 'https://rpc-robinhood.blockmachine.io',
  pocket: 'https://robinhood.api.pocket.network',
  blxrbdn: 'https://robinhood.rpc.blxrbdn.com',
  official: 'https://rpc.mainnet.chain.robinhood.com',
};
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0x000000000000000000000000000000000000dEaD';
const REPS = 5;

async function rpc(url, method, params, timeoutMs = 8000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: ac.signal,
    });
    const ms = performance.now() - t0;
    const txt = await r.text();
    if (!r.ok) return { ms, err: `HTTP ${r.status}`, body: txt.slice(0, 80) };
    const j = JSON.parse(txt);
    if (j.error) return { ms, err: `RPC ${j.error.code}`, body: String(j.error.message).slice(0, 60) };
    return { ms, ok: true, data: j.result };
  } catch (e) {
    return { ms: performance.now() - t0, err: e.name === 'AbortError' ? `TIMEOUT>${timeoutMs}` : e.message.slice(0, 40) };
  } finally {
    clearTimeout(t);
  }
}

const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(s.length / 2)]) : null; };

// ambil blockNumber dulu (official) untuk param getLogs/receipt
const head = (await rpc(HOPS.official, 'eth_blockNumber', [])).data;
const headNum = head ? parseInt(head, 16) : null;
const fromBlk = headNum ? '0x' + (headNum - 50).toString(16) : 'latest';

const CASES = [
  ['eth_blockNumber', []],
  ['eth_call ownerOf', [{ to: POSM, data: '0x6352211e000000000000000000000000000000000000000000000000000000000035ba8f' }, 'latest']],
  ['eth_getBalance', [HOT, 'latest']],
  ['eth_getLogs 50blk', [{ fromBlock: fromBlk, toBlock: 'latest', address: POSM }]],
  ['eth_getTransactionCount', [HOT, 'latest']],
  ['eth_chainId', []],
];

console.log(`head=${headNum} reps=${REPS} timeout=8s/hop\n`);
const rows = [];
for (const [label, params] of CASES) {
  for (const [name, url] of Object.entries(HOPS)) {
    const times = [];
    let lastErr = null, okCount = 0;
    for (let i = 0; i < REPS; i++) {
      const r = await rpc(url, label.split(' ')[0], params);
      if (r.ok) { okCount++; times.push(r.ms); } else { lastErr = r.err; }
    }
    rows.push({ method: label, hop: name, ok: `${okCount}/${REPS}`, median_ms: med(times) ?? '-', err: lastErr ?? '' });
  }
}
const w = (s, n) => String(s).padEnd(n);
console.log(w('METHOD', 30) + w('HOP', 14) + w('OK', 7) + w('MED_ms', 8) + 'ERR');
for (const r of rows) console.log(w(r.method, 30) + w(r.hop, 14) + w(r.ok, 7) + w(r.median_ms, 8) + r.err);
