// Uji gerbang rate-limit GMGN (deterministik, tanpa menyentuh API GMGN asli).
//  1) ban  → panggilan 1 kirim request (dapat 429) & set ban
//  2) ban  → panggilan 2 DITAHAN sebelum spawn (jumlah invokasi CLI tidak naik)
//  3) pacing (GMGN_MIN_GAP_MS) antar token berbeda
//  4) cache read-only (security) — token sama 3× = 1 invokasi; TTL 0 = 3 invokasi
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'scripts');
const countFile = path.join(dir, '_gate-count.txt');
const modeFile = path.join(dir, '_gate-mode.txt');
const stub = path.join(dir, '_gmgn-stub.mjs');

process.env.GMGN_CLI_PATH = stub.replace(/\\/g, '/');
process.env.GMGN_MIN_GAP_MS = '1200';
process.env.GMGN_SEC_CACHE_MS = '600000';
process.env.GMGN_BAN_MARGIN_MS = '3000';

const calls = () => Number(fs.readFileSync(countFile, 'utf8').trim() || '0');
const setMode = (m) => fs.writeFileSync(modeFile, m);
fs.writeFileSync(countFile, '0');

const g = await import('../dist/gmgn/cli.js');

const T1 = '0x' + 'aa'.repeat(20);
const T2 = '0x' + 'bb'.repeat(20);
const pass = [];
const fail = [];
const ck = (name, ok, detail) => (ok ? pass : fail).push(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);

// ── 1+2) gerbang ban ──────────────────────────────────────────────────────
setMode('ban');
let e1 = null;
try {
  await g.gmgnTokenSecurity(4663, T1);
} catch (e) {
  e1 = e;
}
ck('ban: panggilan pertama menembak CLI', calls() === 1, `invokasi=${calls()}`);
ck('ban: error bertipe GmgnRateLimitError', e1 instanceof g.GmgnRateLimitError, `${e1?.constructor?.name}: ${String(e1?.message).slice(0, 70)}`);
ck('ban: resetAt ter-parse dari prosa "~80s remaining"', typeof e1?.resetAt === 'number' && e1.resetAt > Date.now() / 1000, `resetAt=${e1?.resetAt}`);

let e2 = null;
const t2 = Date.now();
try {
  await g.gmgnTokenSecurity(4663, T2);
} catch (e) {
  e2 = e;
}
const ms2 = Date.now() - t2;
ck('ban: panggilan kedua DITAHAN tanpa spawn', calls() === 1, `invokasi=${calls()} (harus tetap 1)`);
ck('ban: ditahan seketika (<50ms, tanpa CLI)', ms2 < 50, `${ms2}ms`);
ck('ban: pesan jelas soal ban', /ban aktif/i.test(String(e2?.message)), `${String(e2?.message).slice(0, 80)}`);
const st = g.gmgnGateStats();
ck('ban: stats mencatat penahanan', st.suppressed === 1 && st.bannedSec > 0, `suppressed=${st.suppressed} bannedSec=${st.bannedSec}`);

// ── 3) pacing + 4) cache ──────────────────────────────────────────────────
g.gmgnGateReset();
setMode('ok');
fs.writeFileSync(countFile, '0');

const t0 = Date.now();
await g.gmgnTokenSecurity(4663, T1);
await g.gmgnTokenSecurity(4663, T2);
const paced = Date.now() - t0;
ck('pacing: 2 panggilan berurutan dijarakkan ≥1200ms', paced >= 1200, `elapsed=${paced}ms (min gap 1200ms)`);

fs.writeFileSync(countFile, '0');
g.gmgnGateReset(); // bersihkan cache dulu: kalau tidak, langkah sebelumnya sudah mengisi cache T1
process.env.GMGN_SEC_CACHE_MS = '600000';
await g.gmgnTokenSecurity(4663, T1);
await g.gmgnTokenSecurity(4663, T1);
await g.gmgnTokenSecurity(4663, T1);
ck('cache: token sama 3× = 1 invokasi CLI', calls() === 1, `invokasi=${calls()}`);
ck('cache: hit mengembalikan verdict utuh (tanpa CLI)', (await g.gmgnTokenSecurity(4663, T1)).is_honeypot === false && calls() === 1, `invokasi=${calls()}`);

process.env.GMGN_SEC_CACHE_MS = '0';
g.gmgnGateReset();
fs.writeFileSync(countFile, '0');
await g.gmgnTokenSecurity(4663, T1);
await g.gmgnTokenSecurity(4663, T1);
ck('cache: TTL 0 → cache mati (2 invokasi)', calls() === 2, `invokasi=${calls()}`);

console.log(pass.join('\n'));
if (fail.length) console.log('\n' + fail.join('\n'));
console.log(`\nringkas: PASS=${pass.length} FAIL=${fail.length}`);
process.exit(fail.length ? 1 : 0);
