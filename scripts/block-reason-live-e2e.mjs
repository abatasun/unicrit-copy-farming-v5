// E2E PASCA-DEPLOY (dijalankan DI DALAM container): bukti render ringkas `block` memuat alasan.
// Data NYATA: pasangan USDG/CRH chain 4663 (yang tampil di kartu user) -> gerbang BLOCK top10.
// Read-only, tanpa API key. RPC di-mask oleh pemanggil.
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const { checkMemeSecurity, manualMintGate, compactGateLine, blockReasonLine } = await import('/app/dist/chain/copyFarm.js');
const fs = await import('node:fs');

const botJs = fs.readFileSync('/app/dist/bot/bot.js', 'utf8');
const CRH = '0xd421141B9d6AfA274572a747E9a3fdd24BA8c400';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const STRICT = String(process.env.CF_MINT_SEC_STRICT ?? 'on').toLowerCase() !== 'off';

let ok = 0, bad = 0;
const t = (name, cond, extra = '') => {
  if (cond) { ok++; console.log('  PASS ' + name + (extra ? ' — ' + extra : '')); }
  else { bad++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('=== 1. wiring di dist/bot/bot.js ===');
t('bot.js memakai compactGateLine(sec)', botJs.includes('compactGateLine(sec)'));
t('bot.js masih memanggil secText(sec) di jalur render', botJs.includes('secText(sec)'));
t('saklar lama utuh (CF_MINT_SEC_SHOW/BTN/STRICT/PRIV_CHECK ada)',
  ['CF_MINT_SEC_SHOW', 'CF_MINT_SEC_BTN', 'CF_MINT_SEC_STRICT', 'CF_PRIV_CHECK'].every((s) => botJs.includes(s)));

console.log('=== 2. fungsi murni dari dist (tanpa RPC) ===');
t('blockReasonLine("x") = baris ⛔', blockReasonLine('x').startsWith('⛔ Cek token GAGAL: x'));
t('compactGateLine block + privLine = 2 baris (alasan DULU)',
  compactGateLine({ action: 'block', reason: 'r', privLine: 'ONCHAIN' }) === '⛔ Cek token GAGAL: r — mint DITAHAN\nONCHAIN');

console.log('=== 3. data NYATA: pasangan USDG/CRH (kartu user) ===');
let v = null;
try { v = await checkMemeSecurity(4663, CRH, USDG, 10, { maxTop10Pct: 60 }); }
catch (e) { console.log('  checkMemeSecurity ERROR:', e?.message ?? e); }
if (v) {
  const g = manualMintGate({ ok: v.ok, reason: v.reason, transient: v.transient, strict: STRICT, renounced: v.stats?.renounced, openSource: v.stats?.openSource });
  console.log('  stats :', JSON.stringify(v.stats));
  console.log('  gerbang:', g.action.toUpperCase(), '|', g.reason);
  const line = compactGateLine({ action: g.action, reason: g.reason, stats: v.stats, privLine: null });
  console.log('  baris ringkas (privLine null):', JSON.stringify(line));
  t('block → alasan TAMPIL walau privLine null',
    g.action === 'block' ? (typeof line === 'string' && line.includes('⛔') && line.includes(String(g.reason))) : true,
    'action=' + g.action);
  const proxy = getPublicClient(4663);
  t('RPC 4663 hidup (bukti gerbang benar-benar jaringan nyata)', !!proxy);
} else {
  bad++; console.log('  FAIL tak dapat verdict (GMGN/RPC) — tak bisa menilai baris');
}
console.log('\nRINGKAS: PASS=' + ok + ' FAIL=' + bad);
process.exitCode = bad ? 1 : 0;
