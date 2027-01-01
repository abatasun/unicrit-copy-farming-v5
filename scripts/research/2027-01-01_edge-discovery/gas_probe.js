// Gas probe v2 — raw JSON-RPC, comma-separated RPC list, Arbitrum-Orbit safe
const fs = require('fs');
const urls = (process.env.RPC_4663 || '').split(',').map(s => s.trim()).filter(Boolean);
const rpc = urls[0];
let idc = 0;
async function call(method, params) {
  const r = await fetch(rpc, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++idc, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
(async () => {
  const d = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
  const cutoff = Date.now() - 7 * 86400 * 1000;
  const rows = d.ledger.filter(r => r.tx_hash && (r.created_at || 0) >= cutoff);
  const byHash = {};
  for (const r of rows) byHash[r.tx_hash] = true;
  const hashes = Object.keys(byHash).slice(0, 40);
  let gasEth = 0, ok = 0, fail = 0, missing = 0;
  const perTx = [];
  for (const h of hashes) {
    try {
      const rc = await call('eth_getTransactionReceipt', [h]);
      if (!rc) { missing++; continue; }
      if (parseInt(rc.status, 16) !== 1) { fail++; continue; }
      const gasUsed = parseInt(rc.gasUsed, 16);
      const gpHex = rc.effectiveGasPrice || rc.gasPrice || '0x0';
      const gwei = parseInt(gpHex, 16) / 1e9;
      const feeEth = gasUsed * parseInt(gpHex, 16) / 1e18;
      gasEth += feeEth; ok++;
      perTx.push({ h: h.slice(0, 10), gasUsed, gwei: +gwei.toFixed(3), feeEth: +feeEth.toFixed(6) });
    } catch (e) { missing++; }
  }
  perTx.sort((a, b) => b.feeEth - a.feeEth);
  const wethPx = 1617.72; // harga verifikasi digest hari ini
  console.log(JSON.stringify({
    rpc: rpc.replace(/\/\/[^/]+/, '//<host>'), window_days: 7,
    unique_tx_sampled: hashes.length, ok, fail, missing,
    total_gas_eth: +gasEth.toFixed(6),
    total_gas_usd: +(gasEth * wethPx).toFixed(2),
    median_fee_eth: perTx.length ? perTx[Math.floor(perTx.length / 2)].feeEth : null,
    max_fee_eth: perTx.length ? perTx[0].feeEth : null,
    top3: perTx.slice(0, 3),
  }));
})().catch(e => { console.error('FATAL:', String(e).slice(0, 200)); process.exit(1); });
