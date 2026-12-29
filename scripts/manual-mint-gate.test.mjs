// Deterministik (tanpa RPC): gerbang keamanan token untuk MINT MANUAL.
// Kebijakan: flag keras (honeypot/can't sell/blacklist/tax/top10/rug) → BLOCK (butuh bypass
// eksplisit tombol "Mint anyway"); GMGN tak dapat dicek (rate-limit/not-found) → WARN, mint boleh.
// Copy-farm tetap fail-closed (gateFailure) — itu diuji di scripts/security-gate.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { manualMintGate } from '../dist/chain/copyFarm.js';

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

const g = (v) => manualMintGate(v);

// ---------- jalur BLOCK (token TERBUKTI buruk; butuh bypass eksplisit) ----------
t('honeypot=YES → block', () => {
  assert.equal(g({ ok: false, reason: 'honeypot' }).action, 'block');
});

t("can't sell → block", () => {
  assert.equal(g({ ok: false, reason: "can't sell" }).action, 'block');
});

t('tax 55.0% > 10% → block', () => {
  assert.equal(g({ ok: false, reason: 'tax 55.0% > 10%' }).action, 'block');
});

t('top10 82.0% > 60% → block', () => {
  assert.equal(g({ ok: false, reason: 'top10 82.0% > 60%' }).action, 'block');
});

t('blacklist flag → block', () => {
  assert.equal(g({ ok: false, reason: 'blacklist flag' }).action, 'block');
});

t('rug ratio 72.0% → block', () => {
  assert.equal(g({ ok: false, reason: 'rug ratio 72.0%' }).action, 'block');
});

t('kapitalisasi tidak masalah (Honeypot → block)', () => {
  assert.equal(g({ ok: false, reason: 'Honeypot' }).action, 'block');
});

// ---------- jalur WARN (tidak dapat diverifikasi; mint tetap boleh) ----------
t('GMGN rate-limit (transient) → warn', () => {
  const r = g({ ok: false, transient: true, reason: 'GMGN rate-limit (ban IP) — 429' });
  assert.equal(r.action, 'warn');
  assert.match(r.reason, /rate-limit/);
});

t('GMGN security failed: not found → warn (bukan block)', () => {
  assert.equal(g({ ok: false, reason: 'GMGN security failed: token not found' }).action, 'warn');
});

t('alasan tak dikenal → warn (default aman, jangan blokir manual)', () => {
  assert.equal(g({ ok: false, reason: 'something weird happened' }).action, 'warn');
});

t('ok=false tanpa alasan → warn', () => {
  const r = g({ ok: false });
  assert.equal(r.action, 'warn');
  assert.ok(r.reason && r.reason.length > 0, 'reason harus terisi');
});

t('ok=true → pass', () => {
  assert.equal(g({ ok: true }).action, 'pass');
});

t('ok=true walau ada lines (aman) → pass', () => {
  assert.equal(g({ ok: true, reason: undefined }).action, 'pass');
});

// ---------- kasus nyata dari jurnal (23/09 $SHIT honeypot=YES) ----------
t('replay kasus $SHIT (honeypot=YES) → block', () => {
  // checkMemeSecurity() mengembalikan { ok:false, reason:"honeypot" } untuk kasus ini.
  const v = { ok: false, reason: 'honeypot' };
  assert.equal(g(v).action, 'block');
});

// ---------- source lock: jalur manual benar-benar terpasang ----------
const bot = readFileSync(new URL('../src/bot/bot.ts', import.meta.url), 'utf8');

t('bot.ts: gerbang dipanggil sebelum mintSingleSided', () => {
  const iGate = bot.indexOf('manualMintSecurityGate(s)');
  const iMint = bot.indexOf('mintSingleSided(');
  assert.ok(iGate > -1, 'manualMintSecurityGate tidak dipanggil');
  assert.ok(iMint > -1, 'mintSingleSided tidak ditemukan');
  assert.ok(iGate < iMint, `urutan salah: gate=${iGate} mint=${iMint}`);
});

t('bot.ts: tombol bypass eksplisit mint:unsafe:go ada', () => {
  assert.match(bot, /mint:unsafe:go/);
  assert.match(bot, /mintSecurityBypass = true/);
});

t('bot.ts: bypass dibersihkan setelah dipakai (sekali pakai)', () => {
  assert.match(bot, /if \(s\.mintSecurityBypass\) \{[\s\S]{0,80}s\.mintSecurityBypass = undefined;/);
});

t('bot.ts: jalur flip hanya WARN (tanpa block/bypass)', () => {
  const i = bot.indexOf('Flip bid → ask?');
  assert.ok(i > -1);
  const preview = bot.slice(Math.max(0, i - 4200), i); // window ikut tumbuh bareng kode
  assert.match(preview, /WARN-only/, 'flip harus ditandai WARN-only');
});

const sess = readFileSync(new URL('../src/bot/session.ts', import.meta.url), 'utf8');

t('session.ts: resetFlow membersihkan mintSecurityBypass', () => {
  const i = sess.indexOf('export function resetFlow');
  const body = sess.slice(i, i + 1200);
  assert.match(body, /s\.mintSecurityBypass = undefined;/);
});

console.log(`\n${pass} lulus / ${total - pass} gagal`);
