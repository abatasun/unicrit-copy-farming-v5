#!/usr/bin/env node
/**
 * mint-sec-btn.test.mjs — tombol "🔍 Cek keamanan" (ON-DEMAND) di kartu preview mint manual.
 *
 * Prinsip yang dikunci tes ini:
 *  1. Tombol ada di 2 keyboard preview (mint manual + create-v4) dan DI BALIK saklar
 *     `CF_MINT_SEC_BTN` → bisa dimatikan tanpa ubah kode.
 *  2. Handler `sec:check` benar-benar memanggil gerbang (bukan tampilan palsu), memakai
 *     jalur yang sesuai step, dan menyediakan bypass eksplisit saat `block`.
 *  3. JALUR PREVIEW NOL PANGGILAN GMGN: blok preview create-v4 tidak menyentuh gerbang.
 *  4. Dedupe 20 s (cegah spam tombol → GMGN 429).
 *  5. Baris hasil: block → null dari helper (handler menyusun `⛔ …`), warn/pass → baris.
 *
 * Jalankan dari root repo: `node scripts/mint-sec-btn.test.mjs`
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${label}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}`);
  }
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bot = readFileSync(path.join(root, 'dist', 'bot', 'bot.js'), 'utf8');

const slice = (from, to, src = bot) => {
  const i = src.indexOf(from);
  if (i < 0) return '';
  const j = src.indexOf(to, i + from.length);
  return j < 0 ? src.slice(i) : src.slice(i, j);
};

console.log('== 1. tombol terpasang di keyboard ==');
const mk = slice('function mintConfirmKeyboard', 'function mintMismatchKeyboard');
ok(mk.includes("'sec:check'"), "mintConfirmKeyboard memuat tombol sec:check");
ok(mk.includes('Cek keamanan'), 'label "Cek keamanan" di mintConfirmKeyboard');
ok(mk.includes('secButtonEnabled'), 'mintConfirmKeyboard di balik saklar secButtonEnabled');
ok(mk.includes("'pool:pickwidth'") && mk.includes("'pool:pickasset'"), 'tombol Width/Asset tetap ada');

const cv4 = slice('function createV4PreviewKeyboard', 'Need to');
ok(cv4.includes("'sec:check'"), 'createV4PreviewKeyboard memuat tombol sec:check');
ok(cv4.includes("'createv4:go'"), 'createv4:go tetap jadi tombol utama');
ok(bot.includes('createV4PreviewKeyboard(') , 'preview create-v4 memakai keyboard baru');
// pemakaian ganda: definisi + call-site
ok((bot.match(/createV4PreviewKeyboard\(/g) || []).length >= 2, 'createV4PreviewKeyboard dipakai >=2 (def + call-site)');

console.log('== 2. saklar lingkungan ==');
ok(bot.includes('CF_MINT_SEC_BTN'), 'saklar CF_MINT_SEC_BTN ada di dist');
ok(/CF_MINT_SEC_BTN[\s\S]{0,200}off/.test(bot), "saklar mengenali nilai 'off'");

console.log('== 3. handler sec:check ==');
const h = slice("callbackQuery('sec:check'", 'async function executeMintFromConfirm');
ok(!!h, "handler 'sec:check' terdaftar");
ok(h.includes('manualCreateV4SecurityGate') && h.includes('manualMintSecurityGate'), 'memanggil gerbang nyata (bukan tampilan palsu)');
ok(h.includes("confirm_create_v4") && h.includes("confirm_mint"), 'memilih gerbang menurut step sesi');
ok(h.includes('secText('), 'memakai helper baris hasil yang sama (secText → GMGN + on-chain)');
ok(h.includes('createV4UnsafeKeyboard') && h.includes('mintUnsafeKeyboard'), 'menawarkan bypass eksplisit saat block');
ok(h.includes('20_000'), 'dedupe 20 s (anti-spam GMGN)');
ok(h.includes('editMessageText'), 'hasilnya ditempel ke kartu yang sedang tampil');
ok(h.includes('secBlockText'), 'baris lama dibersihkan sebelum ditempel ulang (tak menumpuk)');
ok(h.includes('createV4PreviewText'), 'fallback text create-v4 pakai sesi');
ok(h.includes('buildMintConfirmMessage'), 'fallback text mint manual direbuild dari sesi');

console.log('== 4. jalur preview NOL panggilan GMGN ==');
const pv = slice("s.step = 'confirm_create_v4'", 'createv4:preview');
ok(pv.length > 100 && !/SecurityGate|checkMemeSecurity/.test(pv), 'blok preview create-v4 tidak memanggil gerbang');
const mpv = slice('async function buildMintConfirmMessage', 'async function withTimeout');
ok(mpv.length > 100 && !/SecurityGate|checkMemeSecurity/.test(mpv), 'buildMintConfirmMessage tidak memanggil gerbang');
ok(!/'sec:check'[\s\S]{0,80}checkMemeSecurity/.test(bot), 'tombol tidak langsung memicu cek saat dirender');

console.log('== 5. baris hasil (helper murni, dist) ==');
const cf = await import(pathToFileURL(path.join(root, 'dist', 'chain', 'copyFarm.js')).href);
const L = cf.securityLineFromVerdict;
ok(typeof L === 'function', 'securityLineFromVerdict tersedia di dist');
ok(L({ action: 'pass', stats: { honeypot: false, cantSell: false, buyTaxPct: 0, sellTaxPct: 0, top10Pct: 24.8, renounced: true, blacklist: false } })?.startsWith('🛡️ Cek token'), 'pass → baris 🛡️ tampil (bukan senyap)');
ok(L({ action: 'warn', reason: 'GMGN rate limited (429)' })?.startsWith('⚠️ Cek token'), 'warn → baris ⚠️ + alasan');
ok(L({ action: 'block', reason: 'honeypot yes' }) === null, 'block → null (handler menyusun ⛔ + bypass)');
ok(L({ action: 'pass', skipped: true }) === null, 'skipped → null (jangan bikin klaim)');
ok(L({ action: 'pass', stats: { honeypot: false, cantSell: false, buyTaxPct: 0, sellTaxPct: 0, top10Pct: 0, renounced: true, blacklist: false } })?.includes('renounced yes'), 'pass tanpa top10 tetap melaporkan renounced');

console.log(`\n${fail === 0 ? 'ALL PASS' : 'ADA GAGAL'} — ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
