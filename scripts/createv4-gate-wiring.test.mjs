// Gerbang keamanan jalur ke-4: CREATE V4 POOL + MINT (menu /add → "Create pool + mint").
// Uji statis atas HASIL BUILD (dist/bot/bot.js): memastikan jalur create v4 benar-benar
// lewat gerbang keamanan, punya tombol bypass eksplisit, dan gerbang berada DI HULU
// (bukan di dalam fungsi eksekusi).
import fs from 'node:fs';
import path from 'node:path';

const DIST = path.join(process.cwd(), 'dist', 'bot', 'bot.js');
const V4 = path.join(process.cwd(), 'dist', 'chain', 'v4.js');

let PASS = 0;
let FAIL = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    PASS++;
    console.log(`  ok   ${name}`);
  } else {
    FAIL++;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const src = fs.readFileSync(DIST, 'utf8');

// --- potongan kode per area ---
const iGate = src.indexOf("callbackQuery('createv4:go'");
const iUnsafe = src.indexOf("callbackQuery('createv4:unsafe:go'");
const iExec = src.indexOf('async function executeCreateV4');
const iKb = src.indexOf('function createV4UnsafeKeyboard');

ok('handler createv4:go ada', iGate > -1);
ok('handler createv4:unsafe:go ada', iUnsafe > -1);
ok('fungsi executeCreateV4 ada', iExec > -1);
ok('keyboard createV4UnsafeKeyboard ada', iKb > -1);

const gateSeg = src.slice(iGate, iUnsafe);
// Akhir handler berikutnya: anchor WAJIB toleran indentasi (dist tsc = 4 spasi — anchor
// lama '\n  bot.' tidak pernah cocok, sehingga slice = sisa file dan asersi bypass jadi
// palsu hijau: panggilan gerbang di handler LAIN yang posisinya setelah bypass ikut terjaring).
const nextHandler = (() => {
  const re = /\n\s*bot\.(?:callbackQuery|command|on|use|action|hears|inlineQuery)/g;
  re.lastIndex = iUnsafe + 10;
  const hit = re.exec(src);
  return hit ? hit.index : src.length;
})();
const unsafeSeg = src.slice(iUnsafe, nextHandler);
const execSeg = src.slice(iExec, iGate);

// 1) handler createv4:go WAJIB lewat gerbang
ok('createv4:go memanggil manualCreateV4SecurityGate', gateSeg.includes('manualCreateV4SecurityGate'));
ok('createv4:go punya cabang BLOCK', gateSeg.includes("action === 'block'"));
ok('createv4:go punya cabang WARN', gateSeg.includes("action === 'warn'"));
ok('createv4:go memakai createV4UnsafeKeyboard saat block', gateSeg.includes('createV4UnsafeKeyboard()'));
ok('createv4:go eksekusi lewat executeCreateV4', gateSeg.includes('executeCreateV4(ctx, s)'));
ok('WARN dicatat ke session (securityWarnNote)', gateSeg.includes('securityWarnNote'));
ok('BLOCK ter-log (console.warn security BLOCK)', gateSeg.includes('security BLOCK'));

// 2) bypass eksplisit: satu tombol, set flag, lalu eksekusi — TANPA gerbang kedua
ok('createv4:unsafe:go menyalakan mintSecurityBypass', unsafeSeg.includes('mintSecurityBypass = true'));
ok('createv4:unsafe:go memanggil executeCreateV4', unsafeSeg.includes('executeCreateV4(ctx, s)'));
ok(
  'createv4:unsafe:go TIDAK menjalankan gerbang (bypass benar-benar bypass)',
  !unsafeSeg.includes('manualCreateV4SecurityGate'),
);

// 3) eksekusi: gate harus DI HULU, fungsi eksekusi tidak boleh punya gate sendiri
ok('executeCreateV4 tetap memanggil createV4PoolAndMintSingleSided', execSeg.includes('createV4PoolAndMintSingleSided'));
ok('executeCreateV4 TIDAK memanggil gerbang', !execSeg.includes('manualCreateV4SecurityGate'));
ok('executeCreateV4 menghabiskan securityWarnNote', execSeg.includes('securityWarnNote'));
ok('executeCreateV4 mencatat bypass terpakai', execSeg.includes('security bypass dipakai'));

// 4) hanya SATU call-site create pool+mint (tidak ada jalur paralel tanpa gate)
const nCreate = src.split('createV4PoolAndMintSingleSided(').length - 1;
ok('call-site createV4PoolAndMintSingleSided == 1', nCreate === 1, `n=${nCreate}`);

// 5) keyboard: tombol bypass menunjuk ke callback createv4:unsafe:go
const kbSeg = src.slice(iKb, iKb + 400);
ok("keyboard bypass → 'createv4:unsafe:go'", kbSeg.includes("'createv4:unsafe:go'"));
ok('keyboard bypass punya tombol Cancel', kbSeg.includes("'createv4:cancel'"));

// 6) chain/v4.ts tetap bersih (gerbang tidak bocor ke lapisan chain)
const v4 = fs.readFileSync(V4, 'utf8');
ok('chain/v4.js tanpa checkMemeSecurity', !v4.includes('checkMemeSecurity'));
ok('chain/v4.js tanpa manualMintGate', !v4.includes('manualMintGate'));

// 7) jalur lama (mint manual) tidak rusak — masih ada gerbangnya
const iMintGate = src.indexOf("callbackQuery('mint:confirm'");
ok('jalur mint:confirm masih ada', iMintGate > -1);
const iMintExec = src.indexOf('async function executeMintFromConfirm');
ok('mint:confirm memanggil executeMintFromConfirm', src.slice(iMintGate, iMintGate + 3000).includes('executeMintFromConfirm(ctx, s)'));
ok('executeMintFromConfirm masih memakai gerbang', src.slice(iMintExec, iMintExec + 6000).includes('manualMintSecurityGate'));
ok('gerbang generik securityGateForTokens ada', src.includes('async function securityGateForTokens'));

console.log(`\nPASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL === 0 ? 0 : 1);
