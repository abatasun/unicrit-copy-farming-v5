// Tes panel Auto-exit TG (fee-TP / hot-cut / sleepy-cut / shadow override).
// A. fungsi murni resolved (dist). B. wiring statis: watcher & watcher-policy pakai resolved, bukan env-only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { feeTpBaseResolved, feeTpBaseFromEnv } from '../dist/bot/feeTpPolicy.js';
import { cutBaseResolved, cutBaseFromEnv } from '../dist/bot/exitCutPolicy.js';

let pass = 0, total = 0;
function t(name, fn) {
  total++;
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

// ── A. resolved helpers ──────────────────────────────────────────────────────
const ENV_OFF = {}; // tanpa env apa pun → semua off

t('feeTp: tanpa override → persis env (off default)', () => {
  const b = feeTpBaseResolved(ENV_OFF, null);
  assert.equal(b.enabled, false);
  assert.equal(b.feePercent, 1.2);
  assert.equal(b.maxHours, 24);
});

t('feeTp: env on + tanpa override → env', () => {
  const b = feeTpBaseResolved({ CF_FEE_TP: 'on', CF_FEE_TP_PCT: '1.5' }, undefined);
  assert.equal(b.enabled, true);
  assert.equal(b.feePercent, 1.5);
});

t('feeTp: override on menimpa env off', () => {
  const b = feeTpBaseResolved(ENV_OFF, { on: true });
  assert.equal(b.enabled, true);
  assert.equal(b.feePercent, 1.2, 'ambang tetap default');
});

t('feeTp: override off eksplisit menimpa env on', () => {
  const b = feeTpBaseResolved({ CF_FEE_TP: 'on' }, { on: false });
  assert.equal(b.enabled, false);
});

t('feeTp: override angka menimpa ambang; guard <= 0 dibuang', () => {
  const b = feeTpBaseResolved(ENV_OFF, { on: true, feePercent: 0.8, maxHours: 12 });
  assert.equal(b.feePercent, 0.8);
  assert.equal(b.maxHours, 12);
  const bad = feeTpBaseResolved(ENV_OFF, { feePercent: -3, maxHours: 0 });
  assert.equal(bad.feePercent, 1.2, 'angka jelek → env/default');
});

t('cut: override hot/sleepy terpisah; enabled = hot || sleepy', () => {
  const onlyHot = cutBaseResolved(ENV_OFF, { hot: true });
  assert.equal(onlyHot.enabled, true);
  const onlySleepy = cutBaseResolved(ENV_OFF, { sleepy: true });
  assert.equal(onlySleepy.enabled, true);
  const both = cutBaseResolved(ENV_OFF, { hot: true, sleepy: true });
  assert.equal(both.enabled, true);
  const none = cutBaseResolved(ENV_OFF, { hot: false, sleepy: false });
  assert.equal(none.enabled, false);
});

t('cut: tanpa override → env (off default, on saat env on)', () => {
  assert.equal(cutBaseResolved(ENV_OFF, null).enabled, false);
  const envOn = cutBaseResolved({ CF_HOT_CUT: 'on' }, undefined);
  assert.equal(envOn.enabled, true);
});

t('cut: override off menimpa env on', () => {
  const b = cutBaseResolved({ CF_HOT_CUT: 'on', CF_SLEEPY_CUT: 'on' }, { hot: false, sleepy: false });
  assert.equal(b.enabled, false);
});

t('cut: ambang tetap dari env saat override saklar saja', () => {
  const b = cutBaseResolved({ CF_HOT_CUT_YIELD: '45' }, { hot: true });
  assert.equal(b.hotYieldPct, 45);
});

// ── B. wiring statis (dist) ──────────────────────────────────────────────────
const w = readFileSync(new URL('../dist/bot/tpslWatcher.js', import.meta.url), 'utf8');
const cw = readFileSync(new URL('../dist/bot/copyFarmWatcher.js', import.meta.url), 'utf8');

t('watcher: keputusan memakai resolved (bukan env-only konst)', () => {
  assert.ok(w.includes('feeTpBaseResolved'), 'feeTpBaseResolved dipakai');
  assert.ok(w.includes('cutBaseResolved'), 'cutBaseResolved dipakai');
  assert.ok(!/const FEE_TP_BASE/.test(w), 'konst env-only FEE_TP_BASE dihapus');
  assert.ok(!/const CUT_BASE/.test(w), 'konst env-only CUT_BASE dihapus');
  assert.ok(!/const EXIT_SHADOW/.test(w), 'konst env-only EXIT_SHADOW dihapus');
});

t('watcher: shadow override TG dihormati di semua 3 site', () => {
  assert.ok(w.includes('shadowOn()'), 'shadowOn() dipakai');
  assert.equal((w.match(/shadowOn\(\)/g) || []).length >= 3, true, '>=3 pemakaian');
});

t('watcher: exitPanel dibaca dari getCopyFarm (per keputusan, bukan per proses)', () => {
  assert.ok(/exitOvr\(\)/.test(w));
  assert.ok(/getCopyFarm\(\)\.exitPanel/.test(w));
});

t('panel: tombol cf:exit + 4 toggle terdaftar', () => {
  assert.ok(cw.includes('"cf:exit"'), 'handler panel ada');
  for (const k of ['cf:exit:feetp:', 'cf:exit:shadow:', 'cf:exit:hot:', 'cf:exit:sleepy:']) {
    assert.ok(cw.includes(k), k);
  }
  assert.ok(cw.includes('exitPanelText'), 'teks panel ada');
  assert.ok(cw.includes('feeTpBaseResolved') && cw.includes('cutBaseResolved'), 'panel baca resolved');
});

t('panel: setCopyFarm({ exitPanel }) dipanggil saat toggle', () => {
  assert.ok(/setCopyFarm\(\{ exitPanel: next \}\)/.test(cw));
});

t('panel: preset daily stop (300/150/50/off) terpasang & wiring resolved', () => {
  for (const k of ['cf:exit:stop:300', 'cf:exit:stop:150', 'cf:exit:stop:50', 'cf:exit:stop:0']) {
    assert.ok(cw.includes(k), k);
  }
  assert.ok(cw.includes('dailyLossStopUsdResolved'), 'panel baca resolved');
  assert.ok(/dailyStopUsd: n\b/.test(cw), 'handler menulis dailyStopUsd');
  const g = readFileSync(new URL('../dist/chain/copyRiskGate.js', import.meta.url), 'utf8');
  assert.ok(g.includes('dailyLossStopUsdResolved'), 'resolved helper ada di dist');
});

console.log(`\n${pass}/${total} passed, ${total - pass} failed`);
