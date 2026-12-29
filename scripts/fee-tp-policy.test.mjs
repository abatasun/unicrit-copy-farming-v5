// Deterministik (tanpa RPC) — fee-harvest take-profit (perilaku operator, 2026-10-15).
//   A. FUNGSI MURNI dist/bot/feeTpPolicy.js: keputusan fire (fee% target / umur maks),
//      parsing env, dan default off.
//   B. WIRING statis atas hasil build: watcher menghitung fee-TP SETELAH tp/sl harga
//      klasik, memakai TriggerKind 'fee', dan TIDAK mengubah jalur tp/sl lama.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pol from '../dist/bot/feeTpPolicy.js';

const { feeTpDecision, feeTpBaseFromEnv, defaultFeeTpBase } = pol;

let pass = 0;
let total = 0;
function t(name, fn) {
  total++;
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.log(`  ✗ ${name}\n    ${e.message}`);
    process.exitCode = 1;
  }
}

const ON = { enabled: true, feePercent: 1.2, maxHours: 24 };

// ── A. fungsi murni ───────────────────────────────────────────────────────────
t('default: OFF (perilaku pra-patch)', () => {
  assert.equal(defaultFeeTpBase().enabled, false);
  assert.equal(defaultFeeTpBase().feePercent, 1.2);
  assert.equal(defaultFeeTpBase().maxHours, 24);
});

t('env: default off; on/1/true menyalakan; pct & jam di-honori', () => {
  assert.equal(feeTpBaseFromEnv({}).enabled, false);
  assert.deepEqual(feeTpBaseFromEnv({ CF_FEE_TP: 'on' }), { enabled: true, feePercent: 1.2, maxHours: 24 });
  assert.deepEqual(feeTpBaseFromEnv({ CF_FEE_TP: '1', CF_FEE_TP_PCT: '1.5', CF_FEE_TP_MAX_H: '30' }), {
    enabled: true, feePercent: 1.5, maxHours: 30,
  });
  assert.equal(feeTpBaseFromEnv({ CF_FEE_TP: 'yes' }).enabled, false);
  // nilai jelek → jatuh ke default, bukan NaN
  assert.equal(feeTpBaseFromEnv({ CF_FEE_TP: 'on', CF_FEE_TP_PCT: 'abc' }).feePercent, 1.2);
  assert.equal(feeTpBaseFromEnv({ CF_FEE_TP: 'on', CF_FEE_TP_PCT: '-3' }).feePercent, 1.2);
});

t('fee-TP OFF → tidak pernah fire (identitas pra-patch)', () => {
  const r = feeTpDecision({ ...ON, enabled: false }, { feesClaimedUsd: 99, unclaimedFeesUsd: 0, depositsUsd: 1, ageMs: 9e9 });
  assert.equal(r.fire, false);
});

t('fire fee: claimed+unclaimed >= 1,2% deposit', () => {
  // 1,2 + 0,1 = 1,3 USD dari 100 → 1,3% >= 1,2% → fire reason 'fee'
  const r = feeTpDecision(ON, { feesClaimedUsd: 1.2, unclaimedFeesUsd: 0.1, depositsUsd: 100, ageMs: 3.6e6 });
  assert.deepEqual({ fire: r.fire, reason: r.reason }, { fire: true, reason: 'fee' });
  assert.ok(Math.abs(r.feePct - 1.3) < 1e-9);
});

t('belum fire: fee di bawah target, umur aman', () => {
  const r = feeTpDecision(ON, { feesClaimedUsd: 0.5, unclaimedFeesUsd: 0.4, depositsUsd: 100, ageMs: 3.6e6 });
  assert.equal(r.fire, false);
});

t('fire age: umur >= maxHours walau fee kecil', () => {
  const r = feeTpDecision(ON, { feesClaimedUsd: 0.1, unclaimedFeesUsd: 0, depositsUsd: 100, ageMs: 24 * 3.6e6 });
  assert.deepEqual({ fire: r.fire, reason: r.reason }, { fire: true, reason: 'age' });
});

t('age tepat di bawah ambang → tidak fire', () => {
  const r = feeTpDecision(ON, { feesClaimedUsd: 0, unclaimedFeesUsd: 0, depositsUsd: 100, ageMs: 23.9 * 3.6e6 });
  assert.equal(r.fire, false);
});

t('ageMs null → hanya jalur fee yang bisa fire', () => {
  assert.equal(feeTpDecision(ON, { feesClaimedUsd: 0, unclaimedFeesUsd: 0, depositsUsd: 100, ageMs: null }).fire, false);
  assert.equal(feeTpDecision(ON, { feesClaimedUsd: 5, unclaimedFeesUsd: 0, depositsUsd: 100, ageMs: null }).fire, true);
});

t('guard: deposit 0/jelek → tidak fire (anti div-by-zero)', () => {
  assert.equal(feeTpDecision(ON, { feesClaimedUsd: 5, unclaimedFeesUsd: 0, depositsUsd: 0, ageMs: 9e9 }).fire, false);
  assert.equal(feeTpDecision(ON, { feesClaimedUsd: 5, unclaimedFeesUsd: 0, depositsUsd: -1, ageMs: 9e9 }).fire, false);
});

t('unclaimed negatif (harga fekor jelek) di-clamp ke 0, tak membatalkan claimed', () => {
  const r = feeTpDecision(ON, { feesClaimedUsd: 1.3, unclaimedFeesUsd: -4, depositsUsd: 100, ageMs: null });
  assert.deepEqual({ fire: r.fire, reason: r.reason }, { fire: true, reason: 'fee' });
});

t('feePct konsisten: 2,4% dari 50 → 2,4', () => {
  const r = feeTpDecision(ON, { feesClaimedUsd: 0.6, unclaimedFeesUsd: 0.6, depositsUsd: 50, ageMs: null });
  assert.ok(Math.abs(r.feePct - 2.4) < 1e-9);
});

// ── B. wiring statis (dist hasil build) ───────────────────────────────────────
const w = readFileSync(new URL('../dist/bot/tpslWatcher.js', import.meta.url), 'utf8');
const p = readFileSync(new URL('../dist/bot/tpslPolicy.js', import.meta.url), 'utf8');

t('watcher: TriggerKind diperluas dengan "fee"', () => {
  const d = readFileSync(new URL('../dist/bot/tpslPolicy.d.ts', import.meta.url), 'utf8');
  assert.ok(/TriggerKind\s*=\s*['"]tp['"]\s*\|\s*['"]sl['"]\s*\|\s*['"]fee['"]/.test(d), 'tpslPolicy.d.ts TriggerKind harus memuat fee');
});

t('watcher: fee-TP dievaluasi via feeTpDecision', () => {
  assert.ok(w.includes('feeTpDecision'), 'watcher harus memanggil feeTpDecision');
});

t('watcher: kind fee DIHITUNG SETELAH tp/sl klasik (fee tidak menyalip harga)', () => {
  const iHit = Math.min(
    ...['classify(m.pnlPct', 'priceHit = classify('].map((a) => {
      const i = w.indexOf(a);
      return i < 0 ? Infinity : i;
    }),
  );
  const iFee = w.indexOf('feeTpDecision(');
  assert.ok(Number.isFinite(iHit) && iFee > iHit, 'feeTpDecision harus setelah classify');
});

t('watcher: fee-TP hanya untuk link copy-farm (guard source)', () => {
  assert.ok(/isCopyFarmPosition|copyFarmLinkFor/.test(w), 'watcher harus menyaring asal copy-farm');
});

t('watcher: flag CF_FEE_TP dibaca dan diteruskan ke policy', () => {
  assert.ok(/CF_FEE_TP/.test(w), 'watcher harus membaca env CF_FEE_TP');
});

t('tpslPolicy lama tak berubah semantik: classify tetap tp/sl saja', () => {
  assert.ok(p.includes("pnlPct >= lv.tp") && p.includes("pnlPct <= -lv.sl"));
  assert.ok(!/classify\(.*fee/i.test(p));
});

console.log(`\n${pass}/${total} passed, ${total - pass} failed`);
