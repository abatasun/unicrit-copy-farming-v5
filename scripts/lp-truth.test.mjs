// Deterministik, TANPA RPC: uji sumber angka LP (scan otoritatif vs keep-prev).
// Inti bug 2026-10-09: target 0x76450F… 0 posisi live tapi LP $19.977 ditahan.
import assert from 'node:assert/strict';
import { decideLp, lpTruthEnabled } from '../dist/db/portfolioCache.js';

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); pass++; console.log('ok   ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('FAIL ' + name + ': ' + e.message); }
}
const PREV = 19977;
const MAX = 100_000_000;

t('truth ON + otoritatif + scan 0 -> LP 0 (buang hantu)', () => {
  const r = decideLp({ snapLp: 0, prevLp: PREV, authoritative: true, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('otoritatif + prev 0 -> 0', () => {
  const r = decideLp({ snapLp: 0, prevLp: 0, authoritative: true, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('NON-otoritatif + scan 0 -> tahan prev (perilaku lama)', () => {
  const r = decideLp({ snapLp: 0, prevLp: PREV, authoritative: false, truthOn: true });
  assert.equal(r.lpUsd, PREV);
  assert.equal(r.keptPrev, true);
});

t('otoritas tak diketahui (undefined) + scan 0 -> tahan prev', () => {
  const r = decideLp({ snapLp: 0.4, prevLp: PREV, truthOn: true });
  assert.equal(r.lpUsd, PREV);
  assert.equal(r.keptPrev, true);
});

t('saklar OFF + otoritatif + scan 0 -> tahan prev (rollback)', () => {
  const r = decideLp({ snapLp: 0, prevLp: PREV, authoritative: true, truthOn: false });
  assert.equal(r.lpUsd, PREV);
  assert.equal(r.keptPrev, true);
});

t('scan positif -> pakai scan, tak peduli prev', () => {
  const r = decideLp({ snapLp: 4092, prevLp: PREV, authoritative: true, truthOn: true });
  assert.equal(r.lpUsd, 4092);
  assert.equal(r.keptPrev, false);
});

t('belum ada prev -> pakai scan', () => {
  const r = decideLp({ snapLp: 0, prevLp: null, authoritative: true, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('prev absurd (>$100M) -> tak sane -> pakai scan', () => {
  const r = decideLp({ snapLp: 0, prevLp: MAX + 1, authoritative: false, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('scan NaN/negatif di-clamp 0 lalu tetap otoritatif bila auth true', () => {
  const r = decideLp({ snapLp: Number.NaN, prevLp: PREV, authoritative: true, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('prev < $1 tak layak ditahan', () => {
  const r = decideLp({ snapLp: 0, prevLp: 0.5, authoritative: false, truthOn: true });
  assert.equal(r.lpUsd, 0);
  assert.equal(r.keptPrev, false);
});

t('lpTruthEnabled default ON', () => {
  const old = process.env.CF_LP_TRUTH;
  delete process.env.CF_LP_TRUTH;
  assert.equal(lpTruthEnabled(), true);
  process.env.CF_LP_TRUTH = 'off';
  assert.equal(lpTruthEnabled(), false);
  process.env.CF_LP_TRUTH = '0';
  assert.equal(lpTruthEnabled(), false);
  process.env.CF_LP_TRUTH = 'on';
  assert.equal(lpTruthEnabled(), true);
  if (old === undefined) delete process.env.CF_LP_TRUTH; else process.env.CF_LP_TRUTH = old;
});

console.log('\n' + pass + ' lulus / ' + fails.length + ' gagal');
if (fails.length) { for (const f of fails) console.log(' - ' + f); process.exit(1); }
