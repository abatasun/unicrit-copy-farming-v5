// Tes wiring statis /qm + /qms — jalankan: node scripts/qm-wiring.test.mjs
// Murni baca dist/bot/bot.js, tanpa RPC, tanpa Telegram.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const src = readFileSync('dist/bot/bot.js', 'utf8');
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`FAIL  ${name}`); } };

// 1) kedua command terdaftar
ok(/\bcommand\('qm'/.test(src), "bot.command('qm') terdaftar di dist");
ok(/\bcommand\('qms'/.test(src), "bot.command('qms') terdaftar di dist");

// 2) runQuickMint ada & memakai jalur resmi
ok(src.includes('runQuickMint'), 'runQuickMint ada');
ok(/listPoolsForToken\(/.test(src), 'listPoolsForToken dipakai (discovery pool sama dgn paste CA)');
ok(/resolveDepositForPool\(/.test(src), 'resolveDepositForPool dipakai (deposit auto)');
ok(/manualMintSecurityGate\(/.test(src), 'manualMintSecurityGate dipakai (gate keamanan)');

// 3) urutan: gate SEBELUM executeMintFromConfirm di jalur auto (anchor toleran indentasi)
const iEx = src.indexOf('async function executeMintFromConfirm');
ok(iEx > 0, 'executeMintFromConfirm ditemukan');
if (iEx > 0) {
  const body = src.slice(iEx, iEx + 6000);
  ok(body.includes('fromCommand'), 'executeMintFromConfirm punya opsi fromCommand');
  ok(body.includes("answerCallbackQuery"), 'jalur callback tetap answerCallbackQuery');
}

// 4) auto-mint hanya lewat runQuickMint yang memanggil executeMintFromConfirm dengan fromCommand
const iRun = src.indexOf('async function runQuickMint');
ok(iRun > 0, 'runQuickMint ditemukan');
if (iRun > 0) {
  const body = src.slice(iRun, src.indexOf('command(\'qm\'', iRun) > 0 ? src.indexOf('command(\'qm\'', iRun) : iRun + 8000);
  ok(/executeMintFromConfirm\([^)]*fromCommand:\s*true/.test(body), 'auto-mint memanggil executeMintFromConfirm({fromCommand:true})');
  ok(body.includes("manualMintSecurityGate(s)"), 'gate dipanggil SEBELUM keputusan auto-mint');
  ok(/priceMismatch/.test(body), 'priceMismatch menghentikan auto-mint');
  ok(body.includes("mintMismatchKeyboard"), 'mismatch → keyboard konfirmasi kedua');
  ok(body.includes("mintUnsafeKeyboard"), 'block → keyboard Mint anyway (bypass manual saja)');
  ok(body.includes("resetFlow(userId)"), 'state flow dibersihkan sebelum mulai');
  // Tidak ada auto-bypass: runQuickMint TIDAK boleh set mintSecurityBypass
  ok(!body.includes('mintSecurityBypass = true'), 'tidak ada auto-bypass di runQuickMint');
}

// 5) /qms tidak pernah auto-eksekusi
const iQms = src.indexOf("command('qms')");
if (iQms > 0) {
  const body = src.slice(iQms, iQms + 2500);
  ok(/runQuickMint\([^)]*false\)/.test(body), '/qms selalu confirm-first (autoGo=false)');
}

// 6) jalur callback lama tidak berubah perilaku
const iCb = src.indexOf("callbackQuery('mint:confirm'");
ok(iCb > 0, "handler mint:confirm tetap ada");
if (iCb > 0) {
  const body = src.slice(iCb, iCb + 1600);
  ok(/executeMintFromConfirm\(ctx,\s*s\)/.test(body), 'mint:confirm tetap panggil tanpa fromCommand');
}

// 7) helper yang dipakai benar-benar ada di dist
ok(src.includes('createV4PreviewKeyboard'), 'createV4PreviewKeyboard tersedia');
ok(src.includes('primaryStableAddress'), 'primaryStableAddress tersedia');
ok(src.includes('secText('), 'secText tersedia');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
