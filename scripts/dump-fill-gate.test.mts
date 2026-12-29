// Tes unit dump-ekstrem gate #4 (jalur manual) — PURE.
// Jalankan: ./node_modules/.bin/tsx scripts/dump-fill-gate.test.mts
let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

import { dumpToFillPct, DUMP_TO_FILL_WARN_PCT } from "../src/chain/prices.js";

// --- dasar ---
ok(dumpToFillPct({ marketPrice: 1, rangeLow: 0.1, rangeHigh: 0.3 }) === 70, "market 1, range 0.1-0.3 → dump 70%");
ok(dumpToFillPct({ marketPrice: 0.01, rangeLow: 0.001, rangeHigh: 0.0025 }) === 75, "market 0.01, range 0.001-0.0025 → 75%");

// --- bukan buy-dip ---
ok(dumpToFillPct({ marketPrice: 0.2, rangeLow: 0.1, rangeHigh: 0.3 }) === null, "range meliputi market (rangeHigh>=market) → null");
ok(dumpToFillPct({ marketPrice: 0.1, rangeLow: 0.2, rangeHigh: 0.3 }) === null, "range di atas market → null");
ok(dumpToFillPct({ marketPrice: null, rangeLow: 0.1, rangeHigh: 0.2 }) === null, "market null → null");
ok(dumpToFillPct({ marketPrice: 0, rangeLow: 0.1, rangeHigh: 0.2 }) === null, "market 0 → null");

// --- replay kasus nyata (angka dari jurnal skip bot 15/10 utk pool IGNITION) ---
// skipped 10-15: sideRange -82.3% → berarti butuh dump ±82% dari spot saat itu utk tepi terdekat terisi
{
  const market = 1;
  const rangeHigh = market * (1 - 0.823);
  const d = dumpToFillPct({ marketPrice: market, rangeLow: rangeHigh * 0.1, rangeHigh });
  ok(d !== null && Math.abs(d - 82.3) < 0.5, `replay IGNITION skip: sideRange -82.3% → dumpToFill ±82.3 (dapat ${d?.toFixed(1)})`);
  ok(d! >= DUMP_TO_FILL_WARN_PCT, "IGNITION pasca-dump 82% → melewati ambang warn (75)");
}
// kasus sehat: pool 0x75c0 10-14 (belum jebol, entry untung fee) — range dekat market
{
  const d = dumpToFillPct({ marketPrice: 1, rangeLow: 0.6, rangeHigh: 0.9 });
  ok(d !== null && Math.abs(d! - 10) < 1e-6, `range 0.6-0.9 @market 1 → dump 10% (dapat ${d})`);
  ok(d! < DUMP_TO_FILL_WARN_PCT, "10% < 75 → tanpa warn");
}

// --- ambang env ---
{
  const prev = process.env.CF_MANUAL_DUMP_WARN_PCT;
  process.env.CF_MANUAL_DUMP_WARN_PCT = "60";
  // konstanta dibaca saat import → kita tes batas default saja; env sudah dicek di copyrisk test pattern
  delete process.env.CF_MANUAL_DUMP_WARN_PCT;
  ok(DUMP_TO_FILL_WARN_PCT === 75, "default ambang = 75% (bila env tak diset saat module load)");
}

// --- semantik konsisten dgn sideRangePercent copyFarm (nilai negatif = dump ke dalam range) ---
// sideRangePct copyFarm = posisi spot relatif range; dumpToFillPct = market → rangeHigh.
// Keduanya mendekati nilai sama untuk OOR bid jauh di bawah market.
{
  const market = 0.0122; // ROBINCAT contoh
  const rangeHigh = market * (1 - 0.673); // dump -67.3% dari jurnal
  const d = dumpToFillPct({ marketPrice: market, rangeLow: rangeHigh * 0.2, rangeHigh });
  ok(d !== null && Math.abs(d! - 67.3) < 0.5, `ROBINCAT -67.3% → ${d?.toFixed(1)}% (di bawah ambang 75, tak warn)`);
  ok(d! < DUMP_TO_FILL_WARN_PCT, "dump 67% < 75 → tanpa warn (sesuai data: ROBINCAT 09/05 untung)");
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
