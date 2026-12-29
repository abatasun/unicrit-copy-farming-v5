// E2E read-only baris SILANG (opsi #1): label GMGN NYATA vs bytecode NYATA, chain 4663.
// Dijalankan DI DALAM container (RPC + GMGN dari container). Tanpa API key, tanpa tulis.
// priv.js BARU di-push ke /app/_priv_new.js (build lokal) supaya crossCheckNote teruji pra-deploy.
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { crossCheckNote, privilegeReport, privilegeLine } = await import('/app/_priv_new.js');
const { checkMemeSecurity } = await import('/app/dist/chain/copyFarm.js');

function readFor(chainId) {
  const c = getPublicClient(chainId);
  return {
    getCode: (a) => c.getCode({ address: a }),
    getStorageAt: (a, slot) => c.getStorageAt({ address: a, slot }),
    call: async (a, data) => (await c.call({ to: a, data }))?.data,
  };
}

const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const T = [
  ['SHIT  (GMGN: honeypot)', '0x22Eb9f1C5385eD74257Da42d8021916C2d837135'],
  ['BORRO (GMGN: lolos)', '0x89B76DCDDa801f2e456765742C64950eB2A0c93C'],
  ['USDG  (proxy/stable)', USDG],
];

let hit = 0;
for (const [label, tk] of T) {
  let stats = null, err = null;
  try {
    const v = await checkMemeSecurity(4663, tk, USDG, 10, { maxTop10Pct: 60 });
    stats = v.stats;
    console.log(`\n${label}  ${tk}`);
    console.log(`  GMGN: honeypot=${stats?.honeypot} cantSell=${stats?.cantSell} renounced=${stats?.renounced} openSource=${stats?.openSource} · verdict=${v.ok === false ? 'GAGAL' : 'ok'} (${v.reason ?? '-'})`);
  } catch (e) {
    err = String(e?.message ?? e);
    console.log(`\n${label}  ${tk}\n  GMGN: ERROR ${err}`);
  }
  const r = await privilegeReport(readFor(4663), tk);
  const note = crossCheckNote(stats, r);
  if (note) hit++;
  console.log(`  ON-CHAIN: ${privilegeLine(r)}`);
  console.log(`  SILANG  : ${note ?? '(tidak ada catatan)'}`);
}
console.log(`\nRINGKAS: token dipindai=${T.length} · catatan silang muncul=${hit}`);
console.log('SELESAI');
