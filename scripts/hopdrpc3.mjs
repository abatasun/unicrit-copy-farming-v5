// hopdrpc3.mjs — READ-ONLY. Uji BURST dRPC (bot polling cepat): berapa request/berapa 400.
const URL_ = 'https://robinhood.drpc.org';
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: POSM, data: '0x70a08231000000000000000000000000CCE921455F07b3C655d75B2db4A5a681ECbAb1B2' }, 'latest'] });

async function burst(n, concurrency) {
  let ok = 0, bad = 0, ms = [];
  const errs = {};
  const t0 = performance.now();
  const queue = [...Array(n).keys()];
  async function worker() {
    while (queue.length) {
      queue.shift();
      const s = performance.now();
      try {
        const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const txt = await r.text();
        ms.push(performance.now() - s);
        if (r.ok && !txt.includes('"error"')) ok++;
        else { bad++; const k = txt.slice(0, 90); errs[k] = (errs[k] || 0) + 1; }
      } catch (e) { bad++; const k = String(e.message).slice(0, 60); errs[k] = (errs[k] || 0) + 1; }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const wall = Math.round(performance.now() - t0);
  const sorted = ms.sort((a, b) => a - b);
  console.log(`n=${n} conc=${concurrency} wall=${wall}ms ok=${ok} bad=${bad} p50=${Math.round(sorted[sorted.length >> 1] ?? 0)}ms`);
  for (const [k, v] of Object.entries(errs)) console.log(`   x${v}: ${k}`);
}
console.log('--- sekuensial 10 (jeda 0) ---');
await burst(10, 1);
console.log('--- burst 20 paralel 5 ---');
await burst(20, 5);
console.log('--- burst 50 paralel 10 ---');
await burst(50, 10);
