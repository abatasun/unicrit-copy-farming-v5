// Deterministik (tanpa RPC) — HOT-CUT & SLEEPY-CUT (exitCutPolicy.ts).
//   A. fungsi murni: keputusan hot/sleepy, parsing env, liveYieldPct.
//   B. wiring statis: watcher memakai keduanya SETELAH tp/sl & fee-TP, mode shadow didukung.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pol from '../dist/bot/exitCutPolicy.js';

const { hotCutDecision, sleepyCutDecision, cutBaseFromEnv, defaultCutBase, liveYieldPct } = pol;

let pass = 0, total = 0;
function t(name, fn) {
  total++;
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const ON = { ...defaultCutBase(), enabled: true };

// ── A. fungsi murni ──────────────────────────────────────────────────────────
t('default: semua OFF', () => {
  const d = defaultCutBase();
  assert.equal(d.enabled, false);
  assert.equal(d.hotYieldPct, 30);
  assert.equal(d.sleepyYieldPct, 0.5);
});

t('env parsing: on + angka; off default', () => {
  assert.equal(cutBaseFromEnv({}).enabled, false);
  const b = cutBaseFromEnv({ CF_HOT_CUT: 'on', CF_SLEEPY_CUT: '1', CF_HOT_CUT_YIELD: '25', CF_SLEEPY_CUT_MIN_H: '8' });
  assert.equal(b.enabled, true);
  assert.equal(b.hotYieldPct, 25);
  assert.equal(b.sleepyMinHours, 8);
  const bad = cutBaseFromEnv({ CF_HOT_CUT: 'on', CF_HOT_CUT_YIELD: 'abc' });
  assert.equal(bad.hotYieldPct, 30, 'angka jelek → default');
});

t('HOT-CUT: fire saat semua kondisi terpenuhi', () => {
  const r = hotCutDecision(ON, { liveYieldPct: 45, cumYieldPct: null, feePct: 0.6, ageHours: 1.5 });
  assert.deepEqual({ fire: r.fire, reason: r.reason }, { fire: true, reason: 'hot' });
  assert.match(r.detail, /45/);
});

t('HOT-CUT: gagal per kondisi (yield rendah / fee kecil / umur tua / null)', () => {
  const mk = (o) => hotCutDecision(ON, { liveYieldPct: 45, feePct: 0.6, ageHours: 1.5, ...o });
  assert.equal(mk({ liveYieldPct: 10 }).fire, false, 'yield < 30');
  assert.equal(mk({ feePct: 0.1 }).fire, false, 'fee < 0.4');
  assert.equal(mk({ ageHours: 5 }).fire, false, 'umur >= 4h');
  assert.equal(mk({ liveYieldPct: null }).fire, false, 'yield belum terukur');
  assert.equal(mk({ ageHours: null }).fire, false);
});

t('SLEEPY-CUT: fire saat tua + yield kumulatif rendah', () => {
  const r = sleepyCutDecision(ON, { liveYieldPct: null, cumYieldPct: 0.2, feePct: 0.1, ageHours: 8 });
  assert.deepEqual({ fire: r.fire, reason: r.reason }, { fire: true, reason: 'sleepy' });
});

t('SLEEPY-CUT: tidak fire saat muda / cukup ramai / yield null', () => {
  const mk = (o) => sleepyCutDecision(ON, { cumYieldPct: 0.2, ageHours: 8, ...o });
  assert.equal(mk({ ageHours: 5 }).fire, false, '< 6h');
  assert.equal(mk({ cumYieldPct: 1.0 }).fire, false, 'yield cukup');
  assert.equal(mk({ cumYieldPct: null }).fire, false);
});

t('liveYieldPct: hitungan benar + guard', () => {
  // $0.50 fee per jam dari $230 = 0.217%/jam → 5.217%/dep-hari
  const y = liveYieldPct(0.5, 230, 3.6e6);
  assert.ok(Math.abs(y - 5.2173913043) < 1e-6);
  assert.equal(liveYieldPct(0, 230, 3.6e6), 0);
  assert.equal(liveYieldPct(-1, 230, 3.6e6), null, 'delta negatif → null');
  assert.equal(liveYieldPct(1, 0, 3.6e6), null);
  assert.equal(liveYieldPct(1, 230, 0), null);
});

t('HOT-CUT tidak menyala saat enabled=false walau kondisi pas', () => {
  const off = { ...ON, enabled: false };
  assert.equal(hotCutDecision(off, { liveYieldPct: 90, cumYieldPct: 90, feePct: 5, ageHours: 1 }).fire, false);
  assert.equal(sleepyCutDecision(off, { liveYieldPct: 0, cumYieldPct: 0, feePct: 0, ageHours: 99 }).fire, false);
});

// ── B. wiring statis (dist) ──────────────────────────────────────────────────
const w = readFileSync(new URL('../dist/bot/tpslWatcher.js', import.meta.url), 'utf8');

t('watcher: memanggil hotCutDecision & sleepyCutDecision', () => {
  assert.ok(w.includes('hotCutDecision'), 'hotCutDecision dipakai');
  assert.ok(w.includes('sleepyCutDecision'), 'sleepyCutDecision dipakai');
});

t('watcher: cut-dievaluasi SETELAH fee-TP (urutan keputusan: harga → fee → cut)', () => {
  const iFee = w.indexOf('feeTpDecision(');
  const iHot = w.indexOf('hotCutDecision(');
  assert.ok(iFee > 0 && iHot > iFee, 'hot-cut setelah fee-TP');
});

t('watcher: live-yield diukur dari delta fee antar tick (yieldTrack)', () => {
  assert.ok(/yieldTrack/.test(w), 'tracker delta fee ada');
  assert.ok(/liveYieldPct/.test(w), 'liveYieldPct dipakai');
});

t('watcher: SHADOW mode — CF_EXIT_SHADOW=on hanya log, tidak close', () => {
  assert.ok(/CF_EXIT_SHADOW/.test(w), 'flag shadow dibaca');
  assert.ok(/SHADOW suppress close/.test(w), 'recheck men-suppress close utk cut saat shadow');
  assert.ok(/source: priceHit \? 'price' : feeDec \? 'fee' : 'cut'/.test(w), 'pending membawa source');
});

t('watcher: cut tidak memakai notifikasi Fee-TP (pesan shadow terpisah)', () => {
  assert.ok(/Hot-cut|Sleepy-cut/.test(w), 'pesan khusus hot/sleepy ada');
  const iPesan = w.indexOf('SHADOW — TIDAK ditutup');
  assert.ok(iPesan > 0, 'label shadow di pesan Telegram');
});

t('watcher: cut hanya utk posisi copy-farm (guard sama dgn fee-TP)', () => {
  const iGuard = w.indexOf('isCopyFarmPosition');
  const iHot = w.indexOf('hotCutDecision(');
  assert.ok(iGuard > 0 && iHot > iGuard, 'guard copy-farm sebelum cut');
});

console.log(`\n${pass}/${total} passed, ${total - pass} failed`);
