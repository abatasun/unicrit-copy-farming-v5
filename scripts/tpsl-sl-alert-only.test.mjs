// Deterministik (tanpa RPC) — DUA bagian:
//   A. FUNGSI MURNI `dist/bot/tpslPolicy.js`: level efektif, klasifikasi trigger, dan
//      keputusan close-vs-alert. Permintaan operator 2026-10-10: "Jangan auto close di
//      sl -20%" → SL harus jadi PERINGATAN saja, sementara TP tetap menutup otomatis.
//   B. WIRING statis atas hasil build: cabang alert benar-benar ada di watcher dan
//      benar-benar TIDAK memanggil executeClose (anti-regresi paling penting).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pol from '../dist/bot/tpslPolicy.js';

const { resolveLevels, classify, disposition } = pol;

let pass = 0;
let total = 0;
function t(name, fn) {
  total++;
  try {
    fn();
    pass++;
    console.log(`  \u2713 ${name}`);
  } catch (e) {
    console.log(`  \u2717 ${name}\n    ${e.message}`);
  }
}

const base = { tpPercent: 10, slPercent: 20, slAlertOnly: true };

// ── A. fungsi murni ───────────────────────────────────────────────────────────
t('resolveLevels: posisi tanpa nilai → pakai default global', () => {
  assert.deepEqual(resolveLevels(base, {}), { tp: 10, sl: 20, slAlertOnly: true });
  assert.deepEqual(resolveLevels(base, { tpPercent: null, slPercent: null }), {
    tp: 10,
    sl: 20,
    slAlertOnly: true,
  });
});

t('resolveLevels: nilai posisi > 0 menang (semantik lama dipertahankan)', () => {
  assert.deepEqual(resolveLevels(base, { tpPercent: 15, slPercent: 25 }), {
    tp: 15,
    sl: 25,
    slAlertOnly: true,
  });
});

t('resolveLevels: 0 / negatif BUKAN berarti "matikan" → jatuh ke default', () => {
  assert.equal(resolveLevels(base, { tpPercent: 0, slPercent: -5 }).tp, 10);
  assert.equal(resolveLevels(base, { tpPercent: 0, slPercent: -5 }).sl, 20);
});

t('resolveLevels: saklar alert-only hanya global (posisi tak bisa mematikannya)', () => {
  assert.equal(resolveLevels({ ...base, slAlertOnly: false }, { tpPercent: 10 }).slAlertOnly, false);
  assert.equal(resolveLevels({ ...base, slAlertOnly: true }, { tpPercent: 10 }).slAlertOnly, true);
  assert.equal(resolveLevels({ tpPercent: 10, slPercent: 20 }, {}).slAlertOnly, false, 'default aman = auto-close');
});

t('classify: TP kena di ≥ +tp, SL kena di ≤ -sl, di antaranya null', () => {
  const lv = { tp: 10, sl: 20 };
  assert.equal(classify(10, lv), 'tp');
  assert.equal(classify(10.01, lv), 'tp');
  assert.equal(classify(-20, lv), 'sl');
  assert.equal(classify(-20.01, lv), 'sl');
  assert.equal(classify(9.99, lv), null);
  assert.equal(classify(-19.99, lv), null);
  assert.equal(classify(0, lv), null);
});

t('classify: null / NaN / Infinity → null (tak pernah memicu)', () => {
  const lv = { tp: 10, sl: 20 };
  assert.equal(classify(null, lv), null);
  assert.equal(classify(Number.NaN, lv), null);
  assert.equal(classify(Number.POSITIVE_INFINITY, lv), null);
  assert.equal(classify(Number.NEGATIVE_INFINITY, lv), null);
});

t('disposition: SL alert-only → alert; TP TETAP close; moda off → close', () => {
  assert.equal(disposition('sl', true), 'alert');
  assert.equal(disposition('sl', false), 'close');
  assert.equal(disposition('tp', true), 'close', 'TP tak boleh ikut jadi alert');
  assert.equal(disposition('tp', false), 'close');
});

// ── B. wiring statis atas build ───────────────────────────────────────────────
const watcher = readFileSync(new URL('../dist/bot/tpslWatcher.js', import.meta.url), 'utf8');
const botJs = readFileSync(new URL('../dist/bot/bot.js', import.meta.url), 'utf8');
const dbJs = readFileSync(new URL('../dist/db/index.js', import.meta.url), 'utf8');

t('watcher memakai disposition(hit, slAlertOnly) sebagai gerbang', () => {
  assert.match(watcher, /disposition\(hit, slAlertOnly\)\s*===\s*'alert'/);
});

t('cabang SL alert TIDAK memanggil executeClose (inti permintaan operator)', () => {
  const i = watcher.indexOf("disposition(hit, slAlertOnly) === 'alert'");
  assert.ok(i > 0, 'cabang alert tak ditemukan');
  const j = watcher.indexOf('if (!hit) {', i);
  assert.ok(j > i, 'batas akhir cabang alert tak ditemukan');
  const branch = watcher.slice(i, j);
  assert.ok(!branch.includes('executeClose'), 'cabang alert memanggil executeClose!');
  assert.ok(!branch.includes('pending.set'), 'cabang alert meng-arm close!');
  assert.match(branch, /continue;/);
  assert.match(branch, /posisi TIDAK ditutup/);
});

t('alert di-dedupe (satu peringatan per pelanggaran) dan di-reset saat keluar level', () => {
  assert.match(watcher, /const alerted = new Set/);
  assert.match(watcher, /if \(hit !== 'sl' && alerted\.has\(key\)\)[\s\S]{0,48}alerted\.delete\(key\);/, 'reset alert saat keluar level');
  assert.match(watcher, /if \(alerted\.has\(key\)\)[\s\S]{0,40}continue;/, 'dedupe alert');
});

t('alerted dibersihkan saat posisi hilang dan saat watcher distop', () => {
  assert.match(watcher, /pending\.delete\(key\);[\s\S]{0,40}alerted\.delete\(key\);/, 'posisi hilang');
  assert.match(watcher, /closing\.clear\(\);[\s\S]{0,40}alerted\.clear\(\);/, 'watcher distop');
});

t('level dipetakan lewat levelsFor() yang membaca prefs global', () => {
  assert.match(watcher, /function levelsFor\(p\)/);
  assert.match(watcher, /const \{ tp, sl, slAlertOnly \} = levelsFor\(p\);/);
});

t('prefs: default slAlertOnly=false + diparse dari data tersimpan', () => {
  assert.match(dbJs, /slAlertOnly:\s*parseBool\(/);
  assert.match(dbJs, /slAlertOnly:\s*false/);
});

t('menu /settings: saklar SL auto-close vs alert saja + baris status', () => {
  assert.match(botJs, /set:slalertonly:off/);
  assert.match(botJs, /set:slalertonly:on/);
  assert.match(botJs, /callbackQuery\(\/\^set:slalertonly:\(on\|off\)\$\//);
  assert.match(botJs, /SL mode: \$\{prefs\.slAlertOnly/);
});

console.log(`\nPASS=${pass} FAIL=${total - pass} (total ${total})`);
if (pass !== total) process.exitCode = 1;
