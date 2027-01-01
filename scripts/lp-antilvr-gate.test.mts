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

// ── 5. antiLvrPreviewLine (warning-only preview, 30/12) ──
import { antiLvrPreviewLine } from '../src/bot/lpAntiLvrGate.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fixture file harian: format identik dgn data/lp-antilvr/YYYY-MM-DD.json produksi.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antilvr-preview-'));
const dayStr = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
const fxRow = {
  pool: '0x845c8384db587aec362e276d705cc333ba525ee3',
  pair: 'GOOGL/USDG',
  bucket: 'C',
  ratioF1: 105.02,
  sigmaPct: 2.1456,
  dd24: -1.857,
};
fs.writeFileSync(
  path.join(tmp, `${dayStr}.json`),
  JSON.stringify({ summary: { day: dayStr }, rows: [fxRow] }),
);

const line = antiLvrPreviewLine(4663, fxRow.pool.toUpperCase(), tmp); // uppercase → harus tetap match
ok(line !== null && line.includes('LVR C') && line.includes('105.0x BE'),
  `preview: C-kuat → baris dgn ratio (got: ${line})`);
ok(line !== null && line.includes('bukan blokir'), 'preview: teks "bukan blokir" selalu ada (warning-only)');

ok(antiLvrPreviewLine(4663, '0xTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTT', tmp) === null,
  'preview: pool tak ada di top-100 → null (bukan verdict lolos)');
ok(antiLvrPreviewLine(56, fxRow.pool, tmp) === null, 'preview: chain ≠ 4663 → null');
ok(antiLvrPreviewLine(4663, '', tmp) === null, 'preview: poolAddress kosong → null');
ok(antiLvrPreviewLine(4663, fxRow.pool, 'D:/nonexistent-dir-xyz') === null,
  'preview: dir tak ada → null (fail-open)');
// Stale > 48h → null: dir berisi SATU file berumur ~3 hari (file terbaru pun kedaluwarsa)
const oldDay = new Date(Date.now() + 7 * 3_600_000 - 72 * 3_600_000).toISOString().slice(0, 10);
const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antilvr-stale-'));
fs.writeFileSync(
  path.join(staleDir, `${oldDay}.json`),
  JSON.stringify({ summary: { day: oldDay }, rows: [fxRow] }),
);
ok(antiLvrPreviewLine(4663, fxRow.pool, staleDir) === null,
  'preview: snapshot terakhir > 48h → null (stale)');
// Bucket A dan B tetap dapat baris (info), ikon berbeda
const rowAfx = { ...fxRow, bucket: 'A' };
const rowBfx = { ...fxRow, bucket: 'B', ratioF1: 0.8 };
const lineA = antiLvrPreviewLine(4663, fxRow.pool, (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'antilvr-a-'));
  fs.writeFileSync(path.join(d, `${dayStr}.json`), JSON.stringify({ summary: { day: dayStr }, rows: [rowAfx] }));
  return d;
})());
ok(lineA !== null && lineA.startsWith('⛔ LVR A'), `preview: bucket A → ikon ⛔ (got: ${lineA})`);
const lineB = antiLvrPreviewLine(4663, fxRow.pool, (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'antilvr-b-'));
  fs.writeFileSync(path.join(d, `${dayStr}.json`), JSON.stringify({ summary: { day: dayStr }, rows: [rowBfx] }));
  return d;
})());
ok(lineB !== null && lineB.startsWith('⚠️ LVR B'), `preview: bucket B → ikon ⚠️ (got: ${lineB})`);

// ── 6. Tier-2: aproks BE dari kline gmgn (pool di luar top-100 Krystal) ──
import { sigmaDayPctFromCloses, antiLvrPreviewLine2 } from '../src/bot/lpAntiLvrGate.js';

// sigmaDayPctFromCloses: flat → σ≈0; 30 bar minimum; < 30 bar → null
ok(sigmaDayPctFromCloses([]) === null, 'sigma: kosong → null');
ok(sigmaDayPctFromCloses([1, 2, 3]) === null, 'sigma: < 30 bar → null');
const flat = Array.from({ length: 40 }, () => 100);
const sFlat = sigmaDayPctFromCloses(flat);
ok(sFlat === 0, `sigma: closes flat → 0 (got ${sFlat})`);
const ramp = Array.from({ length: 40 }, (_, i) => 100 * Math.exp(0.01 * i)); // +1%/bar
const sRamp = sigmaDayPctFromCloses(ramp);
ok(sRamp !== null && sRamp < 1, `sigma: drift murni → σ≈0 (got ${sRamp?.toFixed(3)})`);

// antiLvrPreviewLine2: tier-1 menang bila pool ada di snapshot; tier-2 via klineFn palsu
const klineFnFake = async () => ({
  list: Array.from({ length: 96 }, (_, i) => ({
    close: String(100 * Math.exp((i % 7) * 0.02)), // osilasi ~2%/bar → σ cukup besar
  })),
});
const l2 = await antiLvrPreviewLine2(4663, fxRow.pool, { klineFn: klineFnFake, dir: tmp });
ok(l2 !== null && l2.includes('LVR C'), `line2: tier-1 Krystal menang utk pool top-100 (got: ${l2?.slice(0, 60)})`);
const l2out = await antiLvrPreviewLine2(4663, '0x9999999999999999999999999999999999999999', {
  memeAddr: '0xaaaa1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2',
  memeSymbol: 'PEPE',
  klineFn: klineFnFake,
  dir: 'D:/nonexistent-dir-xyz',
});
ok(l2out !== null && l2out.startsWith('ℹ️ LVR≈') && l2out.includes('bukan blokir'),
  `line2: pool luar top-100 + meme non-core → tier-2 BE (got: ${l2out})`);
const l2core = await antiLvrPreviewLine2(4663, '0x9999999999999999999999999999999999999999', {
  memeAddr: '0xaaaa1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2',
  memeSymbol: 'WETH',
  klineFn: klineFnFake,
  dir: 'D:/nonexistent-dir-xyz',
});
ok(l2core === null, 'line2: meme core (WETH) → null (kline token ≠ vol pair)');
const l2fail = await antiLvrPreviewLine2(4663, '0x9999999999999999999999999999999999999999', {
  memeAddr: '0xaaaa1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2',
  memeSymbol: 'PEPE',
  klineFn: async () => { throw new Error('rate limited'); },
  dir: 'D:/nonexistent-dir-xyz',
});
ok(l2fail === null, 'line2: kline error → null (fail-open)');
const l2bars = await antiLvrPreviewLine2(4663, '0x9999999999999999999999999999999999999999', {
  memeAddr: '0xaaaa1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2',
  memeSymbol: 'PEPE',
  klineFn: async () => ({ list: [{ close: '1' }, { close: '2' }] }),
  dir: 'D:/nonexistent-dir-xyz',
});
ok(l2bars === null, 'line2: bar < 30 → null (data kurang)');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
