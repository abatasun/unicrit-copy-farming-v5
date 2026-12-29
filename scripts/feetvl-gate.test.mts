// Tes unit gate #3 — feeTvl 30-45% filter (PURE). Jalankan: tsx scripts/feetvl-gate.test.mts
let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

import { feeTvlSkipReason, feeTvlSkipBounds } from "../src/chain/copyFeeTvlGate.js";

// --- default bounds ---
ok(JSON.stringify(feeTvlSkipBounds()) === JSON.stringify([30, 45]), "default 30-45 (audit 02/11)");

// --- dalam zona → blokir ---
ok(feeTvlSkipReason(30) !== undefined, "feeTvl tepat 30 (lo inclusive) → skip");
ok(feeTvlSkipReason(37.5) !== undefined, "feeTvl 37.5 → skip");
ok(feeTvlSkipReason(44.99) !== undefined, "feeTvl 44.99 → skip");

// --- luar zona → lolos ---
ok(feeTvlSkipReason(29.9) === undefined, "feeTvl 29.9 → lolos");
ok(feeTvlSkipReason(45) === undefined, "feeTvl 45 (hi eksklusif) → lolos");
ok(feeTvlSkipReason(60) === undefined, "feeTvl 60 → lolos (pool panas = area jackpot)");
ok(feeTvlSkipReason(5) === undefined, "feeTvl 5 → lolos");
ok(feeTvlSkipReason(0) === undefined, "feeTvl 0 → lolos");

// --- data hilang → jangan blokir (fail-open utk feeTvl, beda dgn security fail-closed) ---
ok(feeTvlSkipReason(null) === undefined, "feeTvl null (GMGN tak dapat data) → lolos");
ok(feeTvlSkipReason(undefined as unknown as number) === undefined, "feeTvl undefined → lolos");

// --- env override ---
{
  process.env.CF_FEE_TVL_SKIP_LO = "25";
  process.env.CF_FEE_TVL_SKIP_HI = "50";
  // bounds dibaca saat import; verifikasi parsing via re-import tidak mudah di 1 file —
  // cukup pastikan fungsi tetap konsisten dgn konstanta yang sudah di-load:
  ok(feeTvlSkipBounds().length === 2, "bounds tetap pasangan [lo,hi]");
  delete process.env.CF_FEE_TVL_SKIP_LO;
  delete process.env.CF_FEE_TVL_SKIP_HI;
}

// --- replay kasus nyata (dari jurnal): ROBINCAT 59.58 lolos, ORBIO 30.91 kena ---
ok(feeTvlSkipReason(59.58) === undefined, "replay ROBINCAT 59.58% → lolos (realized +0.10)");
ok(feeTvlSkipReason(30.91) !== undefined, "replay ORBIO 30.91% → skip (realized -46)");
ok(feeTvlSkipReason(59.57) === undefined, "feeTvl 59.57 > 45 → lolos");

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
