// E2E read-only: modul priv.ts vs TOKEN NYATA di chain 4663 (tanpa API key, tanpa tulis).
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { privilegeReport, privilegeLine, privilegeDetail } = await import('/app/dist/chain/priv.js');

function readFor(chainId) {
  const c = getPublicClient(chainId);
  return {
    getCode: (a) => c.getCode({ address: a }),
    getStorageAt: (a, slot) => c.getStorageAt({ address: a, slot }),
    call: async (a, data) => (await c.call({ to: a, data }))?.data,
  };
}

const T = [
  ['SHIT (GMGN: honeypot, renounced=false)', '0x22Eb9f1C5385eD74257Da42d8021916C2d837135'],
  ['BORRO (GMGN: pass, renounced=true)', '0x89B76DCDDa801f2e456765742C64950eB2A0c93C'],
  ['USDG (stable/proxy, bukan meme)', '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'],
  ['V4 pool-manager-ish (kontrol besar)', '0x18E6DB0EB2F5A83add921c04c2e66de4b980e7154'],
];

for (const [label, tk] of T) {
  const t0 = Date.now();
  const r = await privilegeReport(readFor(4663), tk);
  console.log(`\n${label}\n  ${tk}`);
  console.log(`  VERDICT=${r.verdict}  (${Date.now() - t0} ms)`);
  console.log(`  LINE: ${privilegeLine(r)}`);
  console.log(`  DETAIL: ${privilegeDetail(r)}`);
  console.log(`  dangerous=[${r.dangerous.join(', ')}]`);
}
console.log('\nSELESAI');
