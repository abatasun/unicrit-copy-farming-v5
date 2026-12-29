// Reproduksi gerbang untuk pasangan NYATA di kartu mint user (USDG/CRH), chain 4663.
// Read-only. Mencetak: stats GMGN, action gerbang, alasan, baris on-chain + catatan silang.
import fs from 'node:fs';
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { checkMemeSecurity, manualMintGate, securityLineFromVerdict } = await import('/app/dist/chain/copyFarm.js');
const { crossCheckNote, privilegeReport, privilegeLine } = await import('/app/dist/chain/priv.js');
const readFor = (c) => { const cl = getPublicClient(c); return {
  getCode: (a) => cl.getCode({ address: a }),
  getStorageAt: (a, s) => cl.getStorageAt({ address: a, slot: s }),
  call: async (a, d) => (await cl.call({ to: a, data: d }))?.data,
}; };
const CRH = '0xd421141B9d6AfA274572a747E9a3fdd24BA8c400';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const MAXTAX = 10, MAXTOP10 = 60, STRICT = String(process.env.CF_MINT_SEC_STRICT ?? 'on').toLowerCase() !== 'off';

console.log('CF_MINT_SEC_STRICT =', process.env.CF_MINT_SEC_STRICT, '| CF_PRIV_CHECK =', process.env.CF_PRIV_CHECK);
for (const [label, t0, t1] of [['CRH vs USDG (spt di kartu)', CRH, USDG], ['USDG vs CRH (urutan balik)', USDG, CRH]]) {
  console.log(`\n=== ${label} ===`);
  let v = null;
  try { v = await checkMemeSecurity(4663, t0, t1, MAXTAX, { maxTop10Pct: MAXTOP10 }); }
  catch (e) { console.log('  checkMemeSecurity ERROR:', e?.message ?? e); }
  if (v) {
    console.log('  meme yg dinilai :', v.meme);
    console.log('  ok/transient    :', v.ok, '/', v.transient);
    console.log('  reason          :', JSON.stringify(v.reason));
    console.log('  stats           :', JSON.stringify(v.stats));
    const g = manualMintGate({ ok: v.ok, reason: v.reason, transient: v.transient, strict: STRICT, renounced: v.stats?.renounced, openSource: v.stats?.openSource });
    console.log('  >> GERBANG      :', g.action.toUpperCase(), '|', g.reason ?? '-');
    console.log('  >> baris GMGN   :', securityLineFromVerdict({ action: g.action, reason: v.reason, stats: v.stats }) ?? '(null)');
    const r = await privilegeReport(readFor(4663), v.meme);
    console.log('  >> baris on-chain:', privilegeLine(r));
    console.log('  >> catatan silang:', crossCheckNote(v.stats, r) ?? '(tidak ada)');
    console.log('  >> bytecode size :', r.bytecodeBytes, 'B | dangerous =', JSON.stringify(r.dangerous));
  }
}
console.log('\nSELESAI');
