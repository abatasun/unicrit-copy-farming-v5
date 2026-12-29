/**
 * Uji deterministik keputusan defer ban GMGN (B) — TANPA menyentuh kuota GMGN.
 *
 *   node scripts/gmgn-defer-check.mjs
 *   GMGN_DEFER_MAX_MS=0 node scripts/gmgn-defer-check.mjs   # buktikan env mematikan defer
 *
 * Menjalankan modul murni `dist/bot/gmgnDefer.js` (tanpa Telegram/RPC).
 */
import {
  createDeferQueue,
  decideGmgnDefer,
  GMGN_DEFER_MAX_MS,
  GMGN_DEFER_MARGIN_MS,
} from '../dist/bot/gmgnDefer.js';

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  FAIL  ${name} — ${e.message}`);
  }
};
const eq = (got, want, what = 'nilai') => {
  if (got !== want) throw new Error(`${what}: dapat ${JSON.stringify(got)} ≠ harap ${JSON.stringify(want)}`);
};
const ok = (cond, what) => {
  if (!cond) throw new Error(what);
};

const MAXAGE = 60_000;

console.log(
  `gerbang umur=${MAXAGE}ms · plafon defer=${GMGN_DEFER_MAX_MS}ms · margin=${GMGN_DEFER_MARGIN_MS}ms ` +
    `(env GMGN_DEFER_MAX_MS=${process.env.GMGN_DEFER_MAX_MS ?? '(default)'})`,
);

// ── jalur "buang" (perilaku lama / fail-closed) ──────────────────────────
// Jalur "buang" memakai plafon eksplisit supaya hasilnya tidak bergantung env.
t('tanpa ban → buang (tidak ada yang ditahan)', () => {
  const d = decideGmgnDefer({ banLeftMs: 0, ageMs: 1_000, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, false);
  ok(/tidak ada ban/.test(d.reason), 'alasan harus menyebut tidak ada ban');
});

t('ban panjang > plafon → buang (tidak buang waktu)', () => {
  const d = decideGmgnDefer({ banLeftMs: 45_001, ageMs: 0, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, false);
  ok(/plafon/.test(d.reason), 'alasan harus menyebut plafon');
});

t('umur mint tak diketahui → buang (konservatif)', () => {
  const d = decideGmgnDefer({ banLeftMs: 5_000, ageMs: null, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, false);
  ok(/tak diketahui/.test(d.reason), 'alasan harus menyebut umur tak diketahui');
});

t('ban pendek tapi umur hampir lewat → buang', () => {
  // umur 40s + ban 30s = 70s > batas (60s - 3s)
  const d = decideGmgnDefer({ banLeftMs: 30_000, ageMs: 40_000, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, false);
  ok(/umur saat ban lewat/.test(d.reason), 'alasan harus menyebut umur saat ban lewat');
  eq(d.ageAtResetMs, 70_000, 'ageAtResetMs');
});

t('plafon defer 0 → defer mati', () => {
  const d = decideGmgnDefer({ banLeftMs: 3_000, ageMs: 1_000, maxAgeMs: MAXAGE, maxDeferMs: 0 });
  eq(d.hold, false);
  ok(/dimatikan/.test(d.reason), 'alasan harus menyebut defer dimatikan');
});

t('jendela umur < margin → buang (konfigurasi tidak masuk akal)', () => {
  const d = decideGmgnDefer({ banLeftMs: 1_000, ageMs: 0, maxAgeMs: 2_000, marginMs: 3_000, maxDeferMs: 45_000 });
  eq(d.hold, false);
  ok(/margin/.test(d.reason), 'alasan harus menyebut margin');
});

// ── jalur "tahan" (B bekerja) ────────────────────────────────────────────
t('ban pendek + kandidat segar → TAHAN', () => {
  const d = decideGmgnDefer({ banLeftMs: 20_000, ageMs: 5_000, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, true);
  eq(d.ageAtResetMs, 25_000, 'ageAtResetMs');
  ok(/sisa ban 20s/.test(d.reason) && /umur saat ban lewat 25s/.test(d.reason), `alasan lengkap: ${d.reason}`);
  ok(/batas 57s/.test(d.reason), 'batas = 60s − 3s margin');
});

t('batas plafon pas (banLeft == plafon) → masih TAHAN', () => {
  const d = decideGmgnDefer({ banLeftMs: 45_000, ageMs: 1_000, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, true);
});

// ── batas (boundary) gerbang umur — plafon eksplisit supaya env-independen ─
t('boundary: umur saat ban lewat = batas−1ms → TAHAN', () => {
  const budget = MAXAGE - GMGN_DEFER_MARGIN_MS; // 57_000
  const d = decideGmgnDefer({ banLeftMs: 2_000, ageMs: budget - 2_000 - 1, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, true);
});

t('boundary: umur saat ban lewat = batas → BUANG', () => {
  const budget = MAXAGE - GMGN_DEFER_MARGIN_MS; // 57_000
  const d = decideGmgnDefer({ banLeftMs: 2_000, ageMs: budget - 2_000, maxAgeMs: MAXAGE, maxDeferMs: 45_000 });
  eq(d.hold, false);
});

// ── override env (dijalankan lewat run kedua: GMGN_DEFER_MAX_MS=0) ────────
if (process.env.GMGN_DEFER_MAX_MS === '0') {
  t('env GMGN_DEFER_MAX_MS=0 → ban pendek + segar pun BUANG', () => {
    const d = decideGmgnDefer({ banLeftMs: 5_000, ageMs: 1_000, maxAgeMs: MAXAGE });
    eq(d.hold, false);
  });
  t('env GMGN_DEFER_MAX_MS=0 → konstanta modul terbaca 0', () => {
    eq(GMGN_DEFER_MAX_MS, 0);
  });
}

// ── antrean tahan: sekali-tahan, cap/evict, akuntansi ────────────────────
console.log('\nantrean tahan:');

t('hold pertama = first:true; hold kedua = first:false (tidak dihitung ulang)', () => {
  const q = createDeferQueue({ maxKeys: 5 });
  eq(q.hold('A', 1_000).first, true);
  eq(q.hold('A', 2_000).first, false);
  eq(q.stats().held, 1, 'held dihitung sekali');
  eq(q.size ?? q.stats().size, 1, 'size');
  eq(q.since('A'), 1_000, 'waktu tahan pertama tidak ditimpa');
});

t('cap antrean → evict yang tertua', () => {
  const q = createDeferQueue({ maxKeys: 2 });
  q.hold('A', 1);
  q.hold('B', 2);
  const r = q.hold('C', 3);
  eq(r.evicted.length, 1, 'satu di-evict');
  eq(r.evicted[0], 'A', 'yang tertua');
  eq(q.has('A'), false, 'A sudah evict');
  eq(q.has('C'), true, 'C masuk');
  eq(q.stats().evicted, 1, 'statistik evict');
  eq(q.stats().size, 2, 'size tetap di cap');
});

t('won: kandidat lolos setelah ditahan → dihitung menang & keluar antrean', () => {
  const q = createDeferQueue({ maxKeys: 5 });
  q.hold('A', 5_000);
  eq(q.won('A'), 5_000, 'kembalikan waktu tahan');
  eq(q.stats().won, 1);
  eq(q.has('A'), false);
  eq(q.won('A'), null, 'menang dua kali tidak terhitung');
  eq(q.stats().won, 1, 'statistik menang tetap 1');
});

t('lostAge: hilang karena umur lewat → keluar antrean', () => {
  const q = createDeferQueue({ maxKeys: 5 });
  q.hold('A', 7_000);
  eq(q.lostAge('A'), 7_000);
  eq(q.stats().lostAge, 1);
  eq(q.has('A'), false);
});

t('release: ditangani jalur lain → tidak dihitung menang/hilang', () => {
  const q = createDeferQueue({ maxKeys: 5 });
  q.hold('A', 1);
  eq(q.release('A'), true);
  eq(q.stats().won, 0);
  eq(q.stats().lostAge, 0);
  eq(q.release('A'), false, 'release kedua = false');
});

t('lostBan & key asing tidak mengacaukan antrean', () => {
  const q = createDeferQueue({ maxKeys: 5 });
  q.lostBan();
  eq(q.stats().lostBan, 1);
  eq(q.won('X'), null, 'key tak ada → null');
  eq(q.lostAge('X'), null, 'key tak ada → null');
  eq(q.stats().size, 0);
  eq(q.stats().held, 0);
});

console.log(`\nringkas: PASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
