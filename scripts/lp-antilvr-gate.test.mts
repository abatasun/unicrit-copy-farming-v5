// Tes unit lpAntiLvrGate (PURE — tanpa fetch nyata kecuali bagian optional).
// Jalankan: ./node_modules/.bin/tsx scripts/lp-antilvr-gate.test.mts
import {
  mapAntiLvrPool,
  triage,
  shouldAntiLvrToday,
  readPrevStrongC,
  MIN_RATIO_A,
  MIN_MARGIN_B,
  VOLTVL_CHURN,
  STRONG_RATIO,
  type AntiLvrRow,
} from '../src/bot/lpAntiLvrGate.js';

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

// ── 0. Konstanta prereg tidak berubah ──
ok(MIN_RATIO_A === 1, 'MIN_RATIO_A = 1 (prereg)');
ok(MIN_MARGIN_B === 2.5, 'MIN_MARGIN_B = 2.5 (prereg)');
ok(VOLTVL_CHURN === 15, 'VOLTVL_CHURN = 15 (prereg)');
ok(STRONG_RATIO === 5, 'STRONG_RATIO = 5 (prereg)');

// ── 1. mapAntiLvrPool: hitung BE & ratio ──
const poolA: any = {
  poolAddress: '0xpool1',
  token0: { address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', symbol: 'ETH' },
  token1: { address: '0xabc', symbol: 'MEME' },
  priceVolatility: 80,                       // σ 80%/hari
  stat24h: { apr: 1200, volumeUsd: 40000 },
  stat7d: { apr: 1100 },
  tvlUsd: 13000,
  lpFee: 1,
  drawdown24h: 0,
};
const rowA = triage(mapAntiLvrPool(poolA)!);
// BE = (0.8^2/8)*100 = 800 %/hari; fee = 1200/365 = 3.29 %/hari → ratio 0.0041… < 1 → A
ok(rowA.bucket === 'A', `σ80% APR1200 → kantong A (got ${rowA.bucket}, ratio ${rowA.ratioF1?.toFixed(3)})`);
ok(Math.abs((rowA.beF1PctDay ?? 0) - 8) < 0.01, 'BE F=1 σ80% = 8 %/hari');

// Pool saham-like σ rendah → C kuat
const poolC: any = {
  ...poolA,
  poolAddress: '0xpool2',
  token1: { address: '0xdef', symbol: 'PONS' },
  priceVolatility: 8,                        // BE = (0.08^2/8)*100 = 0.08 %/hari
  stat24h: { apr: 422, volumeUsd: 27000 },
  stat7d: { apr: 374 },
  tvlUsd: 276000,
  drawdown24h: -5.8,
};
const rowC = triage(mapAntiLvrPool(poolC)!);
// fee = 422/365 = 1.156 %/hari; ratio = 14.5 ≥ 5, dd -5.8 > -30 → C kuat
ok(rowC.bucket === 'C' && rowC.strongC, `σ8% APR422 → C kuat (got ${rowC.bucket}, ratio ${rowC.ratioF1?.toFixed(1)})`);

// Churn bot → B
const poolB: any = {
  ...poolA,
  poolAddress: '0xpool3',
  token1: { address: '0xghi', symbol: 'MU' },
  priceVolatility: 4,
  stat24h: { apr: 360, volumeUsd: 4000000 }, // vol/TVL 45x
  stat7d: { apr: 278 },
  tvlUsd: 88000,
};
const rowB = triage(mapAntiLvrPool(poolB)!);
ok(rowB.bucket === 'B' && rowB.reason.includes('churn'), `vol/TVL 45x → B churn (got ${rowB.bucket}: ${rowB.reason})`);

// Margin tipis → B
const rowB2 = triage(mapAntiLvrPool({ ...poolC, priceVolatility: 20, apr24: 100, stat7d: { apr: 95 } })!);
ok(rowB2.bucket === 'B' && rowB2.reason.includes('margin'), `ratio 0.5x → B margin (got ${rowB2.bucket}: ${rowB2.reason})`);

// APR7d hilang → B
const no7 = triage(mapAntiLvrPool({ ...poolC, stat7d: {} })!);
ok(no7.bucket === 'B' && no7.reason.includes('APR7d'), `tanpa APR7d → B (got ${no7.bucket}: ${no7.reason})`);

// Data kosong → X
const x = triage(mapAntiLvrPool({ poolAddress: '0xp4' })!);
ok(x.bucket === 'X', `field kosong → X (got ${x.bucket})`);

// map null-safe
ok(mapAntiLvrPool(null as any) === null, 'pool null → null (fail-open)');
ok(mapAntiLvrPool({} as any) !== null, 'pool kosong → baris (tak crash)');

// pair label
ok(rowA.pair === 'MEME/ETH', `pair label benar (${rowA.pair})`);
ok(rowC.memeAddr === '0xdef', 'memeAddr terpilih sisi non-stable');

// ── 2. Guard harian ──
ok(shouldAntiLvrToday() === true, 'guard pertama → true');
ok(shouldAntiLvrToday() === false, 'guard kedua hari sama → false');

// ── 3. readPrevStrongC: baca file kemarin (kalau ada) tanpa crash ──
const keys = readPrevStrongC('D:/nonexistent-dir-xyz', '2099-01-01');
ok(keys.size === 0, 'dir tak ada → set kosong (fail-open)');

// ── 4. sanity angka studi 29/12: cluster meme σ75-80 → ratio 0.34-0.44 ──
const rEmp: AntiLvrRow = { ...rowA };
ok(rEmp.ratioF1 !== null && rEmp.ratioF1 < 0.5, 'empiris: meme σ80 ratio < 0.5 (sesuai scan 29/12)');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
