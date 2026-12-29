// Deterministik (tanpa RPC) — dua bagian:
//   A. FUNGSI MURNI `securityLineFromVerdict`: format baris hasil cek token jalur mint manual.
//      Tujuan: hasil `pass` TIDAK PERNAH senyap (keluhan 2026-10-10: mint BORRO lolos tanpa
//      jejak apa pun → operator tak bisa bedakan "gerbang jalan lalu lolos" vs "tidak jalan").
//   B. WIRING statis atas dist/bot/bot.js: baris itu benar-benar dipakai di kedua jalur mint.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as cf from '../dist/chain/copyFarm.js';
const { securityLineFromVerdict } = cf;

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

const st = (o = {}) => ({
  honeypot: false,
  cantSell: false,
  buyTaxPct: 0,
  sellTaxPct: 0,
  openSource: true,
  renounced: true,
  blacklist: false,
  top10Pct: 24.8,
  ...o,
});

console.log('--- A. format baris (murni) ---');

t('pass → 🛡️ + sumber GMGN + angka inti', () => {
  const l = securityLineFromVerdict({ action: 'pass', stats: st() });
  assert.match(l, /^🛡️ Cek token \(GMGN\): honeypot no · tax 0\.0% · top10 24\.8% · renounced yes$/);
});

t('pass TIDAK memakai kata "aman" (hindari jaminan penuh)', () => {
  const l = securityLineFromVerdict({ action: 'pass', stats: st() });
  assert.ok(!/\baman\b/i.test(l), `teks tidak boleh menjanjikan aman: ${l}`);
});

t("pass + can't sell + blacklist → flag ikut tampil", () => {
  const l = securityLineFromVerdict({ action: 'pass', stats: st({ cantSell: true, blacklist: true }) });
  assert.match(l, /can't sell YES/);
  assert.match(l, /blacklist YES/);
});

t('pass: tax = maks(buy,sell); rug tampil bila ada', () => {
  const l = securityLineFromVerdict({ action: 'pass', stats: st({ buyTaxPct: 3, sellTaxPct: 7.25, rugRatioPct: 12.34 }) });
  assert.match(l, /tax 7\.3%/);
  assert.match(l, /rug 12\.3%/);
});

t('pass tanpa stats (core/core) → jujur "tak dipindai"', () => {
  assert.match(securityLineFromVerdict({ action: 'pass' }), /core\/core/);
});

t('warn → ⚠️ + alasan apa adanya', () => {
  assert.equal(
    securityLineFromVerdict({ action: 'warn', reason: 'GMGN rate-limit (ban IP) — 429' }),
    '⚠️ Cek token: GMGN rate-limit (ban IP) — 429',
  );
});

t('warn tanpa alasan → fallback "tidak dapat diverifikasi"', () => {
  assert.match(securityLineFromVerdict({ action: 'warn' }), /tidak dapat diverifikasi/);
});

t('block → null (kartu ⛔ + keyboard bypass yang menangani)', () => {
  assert.equal(securityLineFromVerdict({ action: 'block', reason: 'honeypot' }), null);
});

t('skipped → null (pasangan tak terdeteksi, jangan bikin klaim)', () => {
  assert.equal(securityLineFromVerdict({ action: 'pass', skipped: true }), null);
});

console.log('--- B. wiring di dist/bot/bot.js ---');

const src = readFileSync(new URL('../dist/bot/bot.js', import.meta.url), 'utf8');
const at = (needle) => {
  const i = src.indexOf(needle);
  assert.ok(i > 0, `tak ketemu di dist: ${needle}`);
  return i;
};

t('saklar CF_MINT_SEC_SHOW ada (reversible: off = perilaku lama)', () => {
  assert.match(src, /CF_MINT_SEC_SHOW/);
});

t('secShowEnabled() + secText dipakai di semua jalur render gerbang (>=3)', () => {
  // 2 jalur lama (mint manual + createv4) + 1 jalur /qm quick-mint (2026-10-15).
  // Invariant sebenarnya: TIDAK ADA titik render yang membaca hasil gate tanpa
  // melewati secShowEnabled()+secText() — kenaikkan count hanya saat jalur baru ditambah.
  const n = src.split('secShowEnabled() ? secText(sec) : null').length - 1;
  assert.ok(n >= 3, `minimal 3 jalur (mint, createv4, /qm), dapat ${n}`);
});

t('jalur mint manual: prepLines.push(secLine) + progress edit memuat secLine', () => {
  const i = at('async function executeMintFromConfirm');
  const body = src.slice(i, i + 9000);
  assert.match(body, /const secLine = secShowEnabled\(\) \? secText\(sec\) : null/);
  assert.match(body, /prepLines\.push\(secLine\)/);
  assert.match(body, /await ctx\.editMessageText\(`⏳ Minting position…\\n\$\{secLine\}`\)/);
});

t('jalur create-v4: securityWarnNote = secLine', () => {
  const i = at("bot.callbackQuery('createv4:go'");
  const body = src.slice(i, i + 2500);
  assert.match(body, /s\.securityWarnNote = secLine/);
});

t('jalur create-v4: progress edit memuat secLine', () => {
  const j = at('async function executeCreateV4');
  const body = src.slice(j, j + 3000);
  assert.match(
    body,
    /'⏳ Initializing Uniswap v4 pool \+ minting…' \+ \(secLine \? `\\n\$\{secLine\}` : ''\)/,
  );
});

t('jalur BLOCK: 2 log Confirm (tak berubah) + 1 log tombol cek (baru)', () => {
  // 2 = jalur Confirm (mint manual + create v4) — perilaku lama, tidak disentuh;
  // 1 = BARU: tombol "🔍 Cek keamanan" (on-demand) juga mencatat BLOCK saat ia menemukannya.
  assert.equal(src.split('security BLOCK').length - 1, 3, 'log BLOCK: 2 jalur Confirm + 1 jalur tombol cek');
  assert.match(src.slice(at('function mintUnsafeKeyboard'), at('function mintUnsafeKeyboard') + 400), /mint:unsafe:go/);
  assert.match(src.slice(at('function createV4UnsafeKeyboard'), at('function createV4UnsafeKeyboard') + 400), /createv4:unsafe:go/);
});

t('kedua jalur masih lewat gerbang yang sama (tak ada jalur tanpa cek)', () => {
  assert.ok(src.split('manualMintSecurityGate(s)').length - 1 >= 1);
  assert.ok(src.split('manualCreateV4SecurityGate(s)').length - 1 >= 1);
});


console.log('--- C. render RINGKAS saat `block`: alasan WAJIB tampil (bug 2026-10-10) ---');
// Keluhan nyata: kartu preview menampilkan keyboard "⚠️ Mint anyway — bypass security"
// TANPA alasan apa pun, karena `securityLineFromVerdict(block)` = null dan `?? sec.privLine`
// justru jatuh ke baris on-chain. Operator jadi buta: tak tahu apa yang gagal.

t('block + alasan → ⛔ baris alasan (bukan null)', () => {
  assert.equal(
    cf.compactGateLine({ action: 'block', reason: 'top10 77.1% > 60%' }),
    '⛔ Cek token GAGAL: top10 77.1% > 60% — mint DITAHAN',
  );
});

t('block tanpa alasan → fallback jujur, tetap bukan null', () => {
  assert.match(cf.compactGateLine({ action: 'block' }), /^⛔ Cek token GAGAL: tidak lolos cek keamanan — mint DITAHAN$/);
});

t('block + bukti on-chain → alasan DULU, baris on-chain di bawahnya', () => {
  const l = cf.compactGateLine({ action: 'block', reason: 'honeypot', privLine: '🔗 On-chain (3248B): tanpa owner()' });
  const [a, b] = l.split('\n');
  assert.match(a, /^⛔ Cek token GAGAL: honeypot — mint DITAHAN$/);
  assert.match(b, /^🔗 On-chain \(3248B\): tanpa owner\(\)$/);
});

t('block + privLine null → alasan TETAP ada (inti bug)', () => {
  const l = cf.compactGateLine({ action: 'block', reason: 'can\'t sell', privLine: null });
  assert.match(l, /⛔ Cek token GAGAL: can't sell — mint DITAHAN/);
});

t('pass + bukti on-chain → perilaku lama TIDAK berubah (🛡️ + on-chain)', () => {
  const l = cf.compactGateLine({ action: 'pass', stats: st(), privLine: '🔗 On-chain (3248B): tanpa owner()' });
  assert.match(l, /^🛡️ Cek token \(GMGN\): honeypot no/);
  assert.match(l, /\n🔗 On-chain \(3248B\)/);
});

t('warn + bukti on-chain → ⚠️ + on-chain (regresi mode ketat)', () => {
  const l = cf.compactGateLine({ action: 'warn', reason: 'owner belum renounce', stats: st({ renounced: false }), privLine: '🔗 On-chain: owner HIDUP' });
  assert.match(l, /^🛡️ Cek token \(GMGN\): .*renounced no · ⚠️ owner belum renounce/);
  assert.match(l, /\n🔗 On-chain: owner HIDUP$/);
});

t('pass tanpa stats → jujur "tak dipindai" (bukan klaim kosong)', () => {
  assert.match(cf.compactGateLine({ action: 'pass' }), /core\/core/);
});

t('skipped → null walau ada privLine (pasangan tak terdeteksi: nol klaim)', () => {
  assert.equal(cf.compactGateLine({ action: 'pass', skipped: true, privLine: null }), null);
});

t('wiring: bot.js memakai compactGateLine(sec) + impor dari copyFarm', () => {
  assert.ok(src.includes('compactGateLine(sec)'), 'bot.js tak memakai compactGateLine(sec)');
  assert.match(src, /compactGateLine/);
});

t('dist copyFarm.js mengekspor blockReasonLine/joinGateLines/compactGateLine', () => {
  for (const n of ['blockReasonLine', 'joinGateLines', 'compactGateLine']) {
    assert.equal(typeof cf[n], 'function', `${n} tak ada di dist`);
  }
});

t('kartu ⛔ jalur mint:block memakai mintUnsafeKeyboard (tak ada jalur block tanpa bypass)', () => {
  const i = src.indexOf('function mintUnsafeKeyboard');
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 300), /mint:unsafe:go/);
});

console.log(`\nPASS=${pass} FAIL=${total - pass} (total ${total})`);
