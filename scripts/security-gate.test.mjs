// Deterministik (tanpa RPC): gerbang keamanan token WAJIB lebih dulu dari bentuk range.
// Regresi: bug 2026-10-09 — 5 copy lolos dgn securityOk=false (1 honeypot $SHIT).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateFailure } from '../dist/chain/copyFarm.js';

const base = {
  securityOk: true,
  securityReason: undefined,
  side: 'below',
  isEthDeposit: false,
  isCoreAsset: true,
  depositSymbol: 'USDG',
  sideRangePct: -60,
  widthPercent: 70,
  minSideRangePct: 50,
  copyHuman: 100,
};

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { console.log('FAIL', name, '→', e.message); process.exitCode = 1; } };

// 1-2. Kasus historis $SHIT 2026-09-23 (honeypot) — dump dalam + range lebar.
t('honeypot + below/dump-76.8/width76.3 → SKIP honeypot', () => {
  const r = gateFailure({ ...base, securityOk: false, securityReason: 'honeypot', sideRangePct: -76.8, widthPercent: 76.3 });
  assert.equal(r, 'honeypot');
});
t('GMGN rate-limit (transient) + below/dump/width → SKIP dgn alasan GMGN', () => {
  const r = gateFailure({ ...base, securityOk: false, securityReason: 'GMGN security failed: gmgn-cli rate limited (token security)' });
  assert.match(r, /GMGN security failed/);
});
t('securityOk=false tanpa reason → tetap SKIP (fail-closed)', () => {
  assert.match(gateFailure({ ...base, securityOk: false }), /security check failed/);
});
t('security gagal + side=above → SKIP (bukan lolos krn bentuk range)', () => {
  const r = gateFailure({ ...base, securityOk: false, securityReason: 'blacklist', side: 'above', sideRangePct: 55 });
  assert.equal(r, 'blacklist');
});
// 5-7. Jalur normal tetap sama seperti sebelumnya.
t('security OK + below/dump-60/width70 → layak copy (undefined)', () => {
  assert.equal(gateFailure(base), undefined);
});
t('security OK + in-range → SKIP in-range', () => {
  assert.match(gateFailure({ ...base, side: 'in-range' }), /^in-range/);
});
t('security OK + deposit ETH → SKIP ETH', () => {
  assert.match(gateFailure({ ...base, isEthDeposit: true, depositSymbol: 'WETH' }), /ETH LP copies disabled/);
});
t('security OK + deposit meme → SKIP meme', () => {
  assert.match(gateFailure({ ...base, isCoreAsset: false, depositSymbol: 'SHIT' }), /deposit is meme SHIT/);
});
t('dump terlalu dangkal -34.1 (min -50) → SKIP too shallow', () => {
  assert.match(gateFailure({ ...base, sideRangePct: -34.1 }), /bid dump -34\.1% too shallow \(min −50%\)/);
});
t('range sempit 40% (min 50) → SKIP too narrow', () => {
  assert.match(gateFailure({ ...base, widthPercent: 40 }), /range width 40\.0% too narrow \(min 50%\)/);
});
t('tidak bisa pricing (copyHuman 0) → SKIP', () => {
  assert.match(gateFailure({ ...base, copyHuman: 0 }), /could not price/);
});
// 12-13. Kunci struktur: urutan cek + pagar mint.
const src = readFileSync(new URL('../dist/chain/copyFarm.js', import.meta.url), 'utf8');
t('urutan: cek securityOk lebih awal dari cek in-range (source lock)', () => {
  const i = src.indexOf('function gateFailure');
  const body = src.slice(i, src.indexOf('export type CopyAnalysis', i) > -1 ? undefined : i + 2500);
  const sec = body.indexOf('securityOk');
  const inr = body.indexOf('in-range');
  assert.ok(sec > -1 && inr > -1 && sec < inr, `sec=${sec} inr=${inr}`);
});
t('pagar mint: executeCopy menolak security not ok', () => {
  assert.match(src, /security not ok/);
  assert.match(src, /refuse copy/);
});
console.log(`\n${pass} lulus / ${pass === 13 ? 0 : 13 - pass} gagal`);
