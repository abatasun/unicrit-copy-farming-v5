// batch-bench.mjs — DI DALAM container. Tiru beban list-fast: 12 posisi × (ownerOf + getPoolAndPositionInfo), paralel.
const K = process.env.AKEY || 'https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY ?? 'ALCHEMY_KEY_REQUIRED'}';
const H = { alchemy: K, drpc: 'https://robinhood.drpc.org' };
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const HOT = '0x000000000000000000000000000000000000dEaD';
const IDS = [1811874, 3520598, 3538773, 3540760, 3540771, 3540772, 3540773, 3540774, 3540775, 3540776, 3540777, 3540778];
const pad = (v) => BigInt(v).toString(16).padStart(64, '0');
async function one(url, method, params, timeout = 12000) {
  const s = performance.now();
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) });
    const j = JSON.parse(await r.text());
    return { ms: Math.round(performance.now() - s), ok: !j.error };
  } catch { return { ms: Math.round(performance.now() - s), ok: false }; }
}
for (const [name, url] of Object.entries(H)) {
  const s0 = performance.now();
  const res = await Promise.all(IDS.flatMap((id) => [one(url, 'eth_call', [{ to: POSM, data: '0x6352211e' + pad(id) }, 'latest']), one(url, 'eth_call', [{ to: POSM, data: '0x9e7a0c46' + pad(id) }, 'latest'])]));
  const wall = Math.round(performance.now() - s0);
  const ok = res.filter((r) => r.ok).length;
  const per = res.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`${name.padEnd(8)} 24 calls paralel: wall=${wall}ms ok=${ok}/24 median=${per[Math.floor(per.length / 2)]}ms max=${per[per.length - 1]}ms`);
}
