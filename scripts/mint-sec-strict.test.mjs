#!/usr/bin/env node
/**
 * mint-sec-strict.test.mjs — opsi #1 (2026-10-10):
 * `renounced=false` / `openSource=false` → hasil cek token jadi WARN (mode ketat,
 * saklar `CF_MINT_SEC_STRICT`).
 *
 * Menutup celah "token aman SEKARANG, jebakan BESOK": owner yang belum renounce masih
 * bisa mengubah tax/blacklist SETELAH kita mint (dan kita sudah jadi LP), sedangkan
 * kontrak yang belum open-source bisa menyimpan hak tersembunyi (setTax / proxy upgrade)
 * yang tak terbaca oleh uji honeypot sesaat.
 *
 * Yang dikunci tes ini:
 *  1. PURE `manualMintGate` + `strict:true` mengubah `pass` → `warn` (BUKAN `block` —
 *     warn-only, keputusan risiko tetap di operator).
 *  2. `undefined` (GMGN tak melaporkan) TIDAK dianggap risiko: jangan bikin peringatan
 *     tanpa data.
 *  3. Tanpa `strict` (perilaku lama) hasilnya tetap `pass` → saklar benar-benar reversible.
 *  4. Flag keras (honeypot / tax / transient) TIDAK berubah oleh strict.
 *  5. Baris hasil: warn + stats → angka cek tetap tampil + ⚠️ alasan (hasil tidak dibuang).
 *  6. Wiring statis di dist/bot/bot.js: saklar ada, dibaca, dan dikirim ke gerbang di
 *     2 jalur (mint manual + flip).
 *
 * Jalankan dari root repo: `node scripts/mint-sec-strict.test.mjs`
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

let pass = 0;
let fail = 0;
const ok = (c, label) => {
  if (c) {
    pass++;
    console.log(`  PASS  ${label}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}`);
  }
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cf = await import(pathToFileURL(path.join(root, 'dist', 'chain', 'copyFarm.js')).href);
const gate = cf.manualMintGate;
const line = cf.securityLineFromVerdict;
const bot = readFileSync(path.join(root, 'dist', 'bot', 'bot.js'), 'utf8');

const gStrict = (o) => gate({ ok: true, strict: true, ...o });

console.log('== 1. mode ketat: pass → warn (warn-only, bukan block) ==');
ok(gStrict({ renounced: false }).action === 'warn', 'renounced=false → warn');
ok(/renounce/.test(gStrict({ renounced: false }).reason ?? ''), 'alasan menyebut renounce');
ok(gStrict({ openSource: false }).action === 'warn', 'openSource=false → warn');
ok(/open-source/.test(gStrict({ openSource: false }).reason ?? ''), 'alasan menyebut open-source');
const both = gStrict({ renounced: false, openSource: false });
ok(/renounce/.test(both.reason ?? '') && /open-source/.test(both.reason ?? ''), 'dua risiko → dua alasan digabung');
ok(gStrict({}).action === 'pass', 'tanpa data flag → pass');
ok(gStrict({ renounced: true, openSource: true }).action === 'pass', 'true/true → pass');
ok(gStrict({ renounced: undefined, openSource: undefined }).action === 'pass', 'undefined (GMGN tak melaporkan) → TIDAK berisik, pass');
ok(gStrict({ renounced: false }).action !== 'block', 'warn-only: tak pernah block (bypass tetap di operator)');

console.log('== 2. tanpa strict = perilaku lama (reversible) ==');
ok(gate({ ok: true, renounced: false, openSource: false }).action === 'pass', 'strict OFF → pass (persis perilaku pra-patch)');

console.log('== 3. flag keras tidak dilemahkan ==');
ok(gate({ ok: false, reason: 'honeypot', strict: true, renounced: true }).action === 'block', 'honeypot tetap block walau strict ON');
ok(gate({ ok: false, reason: 'tax 99.0% > 10%', strict: true, renounced: false }).action === 'block', 'tax tetap block');
ok(gate({ ok: false, reason: 'GMGN rate-limit', transient: true, strict: true, renounced: false }).action === 'warn', 'transient tetap warn');

console.log('== 4. baris hasil (helper murni) ==');
const stx = {
  honeypot: false,
  cantSell: false,
  buyTaxPct: 0,
  sellTaxPct: 0,
  openSource: false,
  renounced: false,
  blacklist: false,
  top10Pct: 24.8,
};
const lw = line({ action: 'warn', reason: both.reason, stats: stx });
ok(typeof lw === 'string' && lw.startsWith('🛡️ Cek token (GMGN): '), 'warn + stats → angka cek tetap tampil');
ok(/⚠️/.test(lw) && /renounce/.test(lw), 'warn + stats → alasan peringatan ikut');
ok(/renounced no/.test(lw) && /open-source NO/.test(lw), 'angka renounced + open-source ikut terlihat');
ok(line({ action: 'warn', reason: 'GMGN 429' }) === '⚠️ Cek token: GMGN 429', 'warn TANPA stats → format lama tak berubah');
ok(line({ action: 'warn' }) === '⚠️ Cek token: tidak dapat diverifikasi (GMGN tanpa data)', 'warn tanpa alasan → fallback lama');
const lp = line({ action: 'pass', stats: { ...stx, openSource: true, renounced: true } });
ok(!/open-source/.test(lp) && /renounced yes/.test(lp), 'pass aman → tanpa derau, renounced terlihat');
ok(lp === '🛡️ Cek token (GMGN): honeypot no · tax 0.0% · top10 24.8% · renounced yes', 'pass + openSource true = format identik sebelum patch (tanpa regresi)');

console.log('== 5. wiring di dist/bot/bot.js ==');
ok(bot.includes('CF_MINT_SEC_STRICT'), 'saklar CF_MINT_SEC_STRICT ada di dist');
ok(/CF_MINT_SEC_STRICT[\s\S]{0,200}off/.test(bot), "saklar mengenali 'off' (= kembali ke perilaku lama)");
ok(/function secStrictEnabled[\s\S]{0,240}v === 'off'/.test(bot), 'default ON (pola saklar sama seperti CF_MINT_SEC_SHOW/BTN)');
const nSend = (bot.match(/strict: secStrictEnabled\(\)/g) || []).length;
ok(nSend === 2, `strict dikirim ke gerbang di 2 jalur (mint manual + flip), dapat ${nSend}`);
const nFlags = (bot.match(/renounced: verdict\.stats\?\.renounced/g) || []).length;
ok(nFlags === 2, `flag renounced diteruskan di 2 jalur, dapat ${nFlags}`);
const nOs = (bot.match(/openSource: verdict\.stats\?\.openSource/g) || []).length;
ok(nOs === 2, `flag openSource diteruskan di 2 jalur, dapat ${nOs}`);

console.log(`\n${fail === 0 ? 'ALL PASS' : 'ADA GAGAL'} — ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
