// Repro gerbang GENERIK untuk pasangan token NYATA di chain 4663 (read-only).
// Pakai: docker exec unicrit-bot node /app/_grep.mjs <TOK0> <TOK1> [chainId]
// Mencetak: stats GMGN, action gerbang, alasan, baris ringkas (compactGateLine), baris on-chain, catatan silang.
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { checkMemeSecurity, manualMintGate, securityLineFromVerdict, compactGateLine } = await import('/app/dist/chain/copyFarm.js');
const { crossCheckNote, privilegeReport, privilegeLine } = await import('/app/dist/chain/priv.js');

const [t0, t1, chainArg] = process.argv.slice(2);
const chain = Number(chainArg || 4663);
const MAXTAX = 10, MAXTOP10 = 60;
const STRICT = String(process.env.CF_MINT_SEC_STRICT ?? 'on').toLowerCase() !== 'off';
const readFor = (c) => { const cl = getPublicClient(c); return {
  getCode: (a) => cl.getCode({ address: a }),
  getStorageAt: (a, s) => cl.getStorageAt({ address: a, slot: s }),
  call: async (a, d) => (await cl.call({ to: a, data: d }))?.data,
}; };

console.log('chain', chain, '| strict', STRICT, '| pair', t0, 'x', t1);
const v = await checkMemeSecurity(chain, t0, t1, MAXTAX, { maxTop10Pct: MAXTOP10 });
console.log('meme yg dinilai :', v.meme);
console.log('ok/transient    :', v.ok, '/', v.transient);
console.log('reason          :', JSON.stringify(v.reason));
console.log('stats           :', JSON.stringify(v.stats));
const g = manualMintGate({ ok: v.ok, reason: v.reason, transient: v.transient, strict: STRICT, renounced: v.stats?.renounced, openSource: v.stats?.openSource });
console.log('>> GERBANG      :', g.action.toUpperCase(), '|', g.reason ?? '-');
console.log('>> baris GMGN   :', securityLineFromVerdict({ action: g.action, reason: v.reason, stats: v.stats }) ?? '(null)');
const r = await privilegeReport(readFor(chain), v.meme);
console.log('>> baris on-chain:', privilegeLine(r));
console.log('>> catatan silang:', crossCheckNote(v.stats, r) ?? '(tidak ada)');
console.log('>> bytecode      :', JSON.stringify({ bytes: r.bytecodeBytes, shape: r.shape, owner: r.owner, dangerous: r.dangerous }));
console.log('>> baris RINGKAS :', JSON.stringify(compactGateLine({ action: g.action, reason: g.reason, stats: v.stats, privLine: privilegeLine(r) })));
console.log('SELESAI');
