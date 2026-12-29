/**
 * Uji RANTAI end-to-end (offline, tanpa kuota GMGN): ban → keputusan defer → retry.
 *
 *   node scripts/gmgn-defer-chain-check.mjs
 *
 * Memakai stub CLI (`scripts/_gmgn-stub.mjs`) supaya ban bisa dipicu deterministik:
 *   ban-2  → ban pendek (2s)   : kandidat segar HARUS ditahan, dan setelah ban lewat
 *                                request harus benar-benar dikirim lagi (bukti "retry")
 *   ban-12 → ban sedang (12s)  : masih di bawah plafon → ditahan
 *   ban    → ban asli (80s)    : di atas plafon → dibuang (perilaku fail-closed)
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'scripts');
const countFile = path.join(dir, '_gate-count.txt');
const modeFile = path.join(dir, '_gate-mode.txt');
const stub = path.join(dir, '_gmgn-stub.mjs');

process.env.GMGN_CLI_PATH = stub.replace(/\\/g, '/');
process.env.GMGN_MIN_GAP_MS = '1200';
process.env.GMGN_SEC_CACHE_MS = '0'; // rantai ini menguji request asli, bukan cache
process.env.GMGN_BAN_MARGIN_MS = '500';

const calls = () => Number(fs.readFileSync(countFile, 'utf8').trim() || '0');
const setMode = (m) => fs.writeFileSync(modeFile, m);
fs.writeFileSync(countFile, '0'); // invokasi dihitung AKUMULATIF sepanjang uji

const g = await import('../dist/gmgn/cli.js');
const { decideGmgnDefer, createDeferQueue } = await import('../dist/bot/gmgnDefer.js');
g.gmgnGateReset();
g.gmgnGateResetStats();

const MAXAGE = 60_000;
const T = '0x' + 'cc'.repeat(20);
const pass = [];
const fail = [];
const ck = (name, ok, detail) => (ok ? pass : fail).push(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
const trySec = async (t) => {
  try {
    await g.gmgnTokenSecurity(4663, t);
    return { ok: true };
  } catch (e) {
    return { ok: false, err: e };
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1) ban pendek → kandidat segar DITAHAN ────────────────────────────────
g.gmgnGateReset();
setMode('ban-2');
const r1 = await trySec(T);
ck('ban-2: request pertama kena ban (error rate-limit)', r1.ok === false && r1.err instanceof g.GmgnRateLimitError, r1.err?.constructor?.name);
const left1 = g.gmgnBanRemainingMs();
ck('ban-2: sisa ban terbaca dari gate', left1 > 0 && left1 <= 3_000, `sisa=${left1}ms`);

const queue = createDeferQueue({ maxKeys: 40 });
const d1 = decideGmgnDefer({ banLeftMs: left1, ageMs: 5_000, maxAgeMs: MAXAGE });
ck('chain: kandidat segar (5s) saat ban pendek → TAHAN', d1.hold === true, d1.reason);
const h1 = queue.hold('cand-A', Date.now());
ck('chain: masuk antrean tahan (held=1)', h1.first === true && queue.stats().held === 1, `held=${queue.stats().held}`);

// poll berikutnya (masih ban, kandidat sama): TIDAK menembak request, tidak dihitung ganda
const before = calls();
const r2 = await trySec(T);
ck('ban-2: poll berikutnya DITAHAN tanpa spawn CLI', calls() === before, `invokasi tetap ${calls()}`);
const d2 = decideGmgnDefer({ banLeftMs: g.gmgnBanRemainingMs(), ageMs: 6_000, maxAgeMs: MAXAGE });
const h2 = queue.hold('cand-A', Date.now());
ck('chain: tahan kedua tidak dihitung ulang (held tetap 1)', d2.hold === true && h2.first === false && queue.stats().held === 1, `held=${queue.stats().held}`);

// ── 2) setelah ban lewat → request benar-benar dikirim lagi (inti "retry") ─
setMode('ok');
await sleep(g.gmgnBanRemainingMs() + 150);
const leftAfter = g.gmgnBanRemainingMs();
ck('ban-2: setelah window lewat, ban=0', leftAfter === 0, `sisa=${leftAfter}ms`);
const dAfter = decideGmgnDefer({ banLeftMs: leftAfter, ageMs: 9_000, maxAgeMs: MAXAGE });
ck('chain: tanpa ban → tidak ada penahanan', dAfter.hold === false && /tidak ada ban/.test(dAfter.reason), dAfter.reason);
const r3 = await trySec(T);
ck('ban-2: kandidat DICOBA LAGI & sukses setelah ban lewat', r3.ok === true && calls() === 2, `ok=${!!r3.ok} invokasi=${calls()}`);
const wonAt = queue.won('cand-A');
ck('chain: antrean mencatat menang + keluar', wonAt !== null && queue.stats().won === 1 && queue.stats().size === 0, `won=${queue.stats().won}`);

// ── 3) ban sedang (12s ≤ plafon 45s) → masih ditahan ──────────────────────
g.gmgnGateReset();
setMode('ban-12');
await trySec('0x' + 'dd'.repeat(20));
const left12 = g.gmgnBanRemainingMs();
const d12 = decideGmgnDefer({ banLeftMs: left12, ageMs: 0, maxAgeMs: MAXAGE });
ck('ban-12: di bawah plafon → TAHAN', d12.hold === true, d12.reason);

// ── 4) ban asli (80s) → di atas plafon → BUANG (fail-closed) ───────────────
g.gmgnGateReset();
setMode('ban');
await trySec('0x' + 'ee'.repeat(20));
const left80 = g.gmgnBanRemainingMs();
const d80 = decideGmgnDefer({ banLeftMs: left80, ageMs: 0, maxAgeMs: MAXAGE });
ck('ban-80 (asli): di atas plafon → BUANG, tidak buang waktu', d80.hold === false && /plafon/.test(d80.reason), d80.reason);

// ── 5) telemetri ban (C) ──────────────────────────────────────────────────
const st = g.gmgnGateStats();
ck('telemetri: banEvents mencatat ban (3 window di atas)', st.banEvents === 3, `banEvents=${st.banEvents}`);
ck('telemetri: banTotalMs akumulatif > 0', st.banTotalMs > 0, `banTotalMs=${st.banTotalMs}`);
ck('telemetri: suppressed >= 1 & invokasi tepat 4 (gate menahan, bukan memperpanjang)', st.suppressed >= 1 && calls() === 4, `suppressed=${st.suppressed} invokasi=${calls()}`);
ck(
  'telemetri: reset STATE tidak menghapus statistik (observabilitas aman)',
  (() => {
    const before = g.gmgnGateStats();
    g.gmgnGateReset();
    const after = g.gmgnGateStats();
    return after.banEvents === before.banEvents && after.suppressed === before.suppressed && after.banTotalMs === before.banTotalMs;
  })(),
  'gmgnGateReset() mempertahankan counter',
);

// ── 6) defer mati saat plafon 0 (fail-safe) ───────────────────────────────
const dOff = decideGmgnDefer({ banLeftMs: 2_000, ageMs: 0, maxAgeMs: MAXAGE, maxDeferMs: 0 });
ck('fail-safe: plafon 0 → tidak menahan apa pun', dOff.hold === false, dOff.reason);

console.log(pass.join('\n'));
if (fail.length) console.log('\n' + fail.join('\n'));
console.log(`\nringkas: PASS=${pass.length} FAIL=${fail.length}`);
process.exit(fail.length ? 1 : 0);
