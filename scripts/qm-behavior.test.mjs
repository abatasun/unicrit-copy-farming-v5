// Tes wiring statis otomatisasi perilaku mint manual (quickMintAuto).
// Jalankan: node scripts/qm-behavior.test.mjs — murni baca dist, tanpa RPC/Telegram.
import { readFileSync } from 'node:fs';

const bot = readFileSync('dist/bot/bot.js', 'utf8');
const db = readFileSync('dist/db/index.js', 'utf8');
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fail++; console.log(`FAIL  ${name}`); } };

// 1) pref ada + default OFF + diparse
ok(db.includes('quickMintAuto'), 'UserPrefs.quickMintAuto ada di dist/db');
ok(/quickMintAuto:\s*false/.test(db), 'DEFAULT_PREFS.quickMintAuto = false');
ok(/quickMintAuto:\s*parseBool\(p\.quickMintAuto/.test(db), 'parse quickMintAuto dari state tersimpan');

// 2) toggle handler settings
ok(bot.includes("callbackQuery('set:qmauto:toggle'"), 'toggle set:qmauto:toggle terdaftar');
ok(/setUserPrefs\([^)]*\{\s*quickMintAuto:\s*next\s*\}/.test(bot), 'toggle menyimpan quickMintAuto via setUserPrefs');

// 3) UI settings: baris teks + tombol keyboard
ok(bot.includes('Quick-mint: '), 'baris status Quick-mint di teks /settings');
ok(/'set:qmauto:toggle'/.test(bot), 'tombol Quick-mint AUTO di keyboard /settings');

// 4) jalur paste-CA membaca pref & memanggil runQuickMint saat ON
const iPaste = bot.indexOf("s.step === 'await_ca' || /^0x[a-fA-F0-9]{40}$/i.test(text)");
ok(iPaste > 0, 'blok paste-CA ditemukan');
if (iPaste > 0) {
  const body = bot.slice(iPaste, iPaste + 2500);
  ok(body.includes('quickMintAuto'), 'paste-CA membaca prefs.quickMintAuto');
  ok(/runQuickMint\([^)]*true\)/.test(body), 'ON → runQuickMint(auto)');
  // 5) /add (await_ca) TIDAK pernah auto — guard eksplisit
  ok(body.includes("s.step !== 'await_ca'"), 'guard: flow /add (await_ca) selalu manual');
}

// 6) runQuickMint tetap lewat gate (tidak ada jalur tanpa cek)
const iRun = bot.indexOf('async function runQuickMint');
if (iRun > 0) {
  const body = bot.slice(iRun, iRun + 8000);
  ok(body.includes('manualMintSecurityGate(s)'), 'runQuickMint tetap panggil gate keamanan');
  ok(!body.includes('mintSecurityBypass = true'), 'tidak ada auto-bypass');
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
