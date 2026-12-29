/**
 * Test copyRivalGate — jalankan: ./node_modules/.bin/tsx scripts/copy-rival-gate.test.mts
 * Murni (tanpa I/O): verdict rival + skor conviction diuji langsung.
 */
import { rivalVerdict, convictionScore, ilRiskVerdict, type RivalPool } from "../src/bot/copyRivalGate.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`);
  }
}

const CAND_CA = "0xaaa".toLowerCase();

function pool(over: Partial<RivalPool> = {}): RivalPool {
  return {
    key: "uniswap-v4-0xdead",
    baseToken: "0xbbb",
    isRival: true,
    liquidityUsd: 50_000,
    volume24hUsd: 20_000,
    ageHours: 48,
    ...over,
  };
}

console.log("== rivalVerdict ==");
// 1. Tanpa pool sama sekali
check("kosong → no rival", rivalVerdict("FOO", CAND_CA, 100_000, []).rivalExists === false);
// 2. Pool lain tapi base = kandidat sendiri (bukan rival)
check(
  "pool base=kandidat → no rival",
  rivalVerdict("FOO", CAND_CA, 100_000, [pool({ baseToken: CAND_CA, isRival: false })]).rivalExists === false,
);
// 3. Rival ada, likuid & tua → threatening
const v3 = rivalVerdict("FOO", CAND_CA, 50_000, [pool()]);
check("rival terdeteksi", v3.rivalExists === true);
check("ratio 1.0 → threatening", v3.threatening === true);
check("strongest = rival itu", v3.strongest?.baseToken === "0xbbb");
// 4. Rival kecil sekali → di bawah min liq → tidak dianggap
check(
  "rival $5k < $10k min → no",
  rivalVerdict("FOO", CAND_CA, 50_000, [pool({ liquidityUsd: 5_000 })]).rivalExists === false,
);
// 5. Rival baru (< 24h) → tidak dianggap (launcher umur sebentar)
check(
  "rival umur 2h → no",
  rivalVerdict("FOO", CAND_CA, 50_000, [pool({ ageHours: 2 })]).rivalExists === false,
);
// 6. Rival age null (data tak tersedia) → tetap dianggap (fail-safe)
check(
  "rival age null → yes",
  rivalVerdict("FOO", CAND_CA, 50_000, [pool({ ageHours: null })]).rivalExists === true,
);
// 7. Kandidat jauh lebih besar dari rival → tidak threatening
const v7 = rivalVerdict("FOO", CAND_CA, 500_000, [pool({ liquidityUsd: 50_000 })]);
check("kandidat 10x rival → not threatening", v7.threatening === false && v7.rivalExists === true);
// 8. Symbol kosong/1 huruf → no
check("symbol kosong → no", rivalVerdict("", CAND_CA, 50_000, [pool()]).rivalExists === false);
// 9. Banyak rival → strongest = paling likuid
const v9 = rivalVerdict("FOO", CAND_CA, 40_000, [
  pool({ key: "a", liquidityUsd: 60_000 }),
  pool({ key: "b", baseToken: "0xccc", liquidityUsd: 300_000, ageHours: 96 }),
]);
check("strongest = $300k rival", v9.strongest?.baseToken === "0xccc" && v9.threatening === true);

console.log("== convictionScore ==");
// 10. Baseline sehat: multi-kandidat, sec ok, feeTVL tinggi, liq besar
const c1 = convictionScore({ candidatesInCycle: 3, securityOk: true, feeTvl24hPct: 2, liquidityUsd: 500_000 });
check("baseline sehat ≥ 70", c1.score >= 70 && !c1.belowFloor);
// 11. Kandidat tunggal + fee tipis + liq kecil → di bawah floor
const c2 = convictionScore({ candidatesInCycle: 1, securityOk: true, feeTvl24hPct: 0.1, liquidityUsd: 10_000 });
check("lemah semua → below floor", c2.belowFloor === true && c2.score < 40);
// 12. Security FAIL menjatuhkan jauh (-25), tapi kualitas yield/likuiditas tinggi
//     tetap bisa menyelamatkan (55 ≥ floor) — desain: floor menilai keseluruhan,
//     bukan security saja. Yang wajib jatuh: kombinasi lemah semua.
const c3 = convictionScore({ candidatesInCycle: 3, securityOk: false, feeTvl24hPct: 2, liquidityUsd: 500_000 });
check("sec fail -25 (55, lolos floor)", c3.score === 55 && !c3.belowFloor);
// 12b. Sec fail + yield tipis + liq kecil → pasti di bawah floor
const c3b = convictionScore({ candidatesInCycle: 1, securityOk: false, feeTvl24hPct: 0.1, liquidityUsd: 10_000 });
check("sec fail + lemah semua → below floor", c3b.belowFloor === true);
// 13. Data kosong (semua null) → w2 +5, sec +15 → 70 (data kosong ≠ denda)
const c4 = convictionScore({ candidatesInCycle: 2, securityOk: true, feeTvl24hPct: null, liquidityUsd: null });
check("data kosong → 70 lolos", c4.score === 70 && !c4.belowFloor);
// 14. Floor custom
const c5 = convictionScore(
  { candidatesInCycle: 1, securityOk: true, feeTvl24hPct: 0.5, liquidityUsd: 80_000 },
  70,
);
check("floor 70 → 55 below", c5.score === 55 && c5.belowFloor === true);
// 15. Skor selalu terkunci 0..100
const c6 = convictionScore({ candidatesInCycle: 1, securityOk: false, feeTvl24hPct: 0, liquidityUsd: 1 });
check("skor min ≥ 0", c6.score >= 0);

// ── Studi entry 29/12 (851 siklus): umur token + vol24h ──
// 16. Umur 24–168h +10, vol ≥200k +10 (studi WR 48-52% / 41%)
const e1 = convictionScore({ candidatesInCycle: 2, securityOk: true, feeTvl24hPct: null, liquidityUsd: null, tokenAgeHours: 72, volume24hUsd: 500_000 });
check("umur 3d + vol besar → +20", e1.score === 90, `${e1.score} (${e1.why})`);
// 17. Umur >30 hari -15, vol <50k -10 (studi WR 27% / 18%)
const e2 = convictionScore({ candidatesInCycle: 2, securityOk: true, feeTvl24hPct: null, liquidityUsd: null, tokenAgeHours: 1000, volume24hUsd: 20_000 });
check("umur >30d + vol kecil → -25 (45)", e2.score === 45, `${e2.score} (${e2.why})`);
// 18. Field baru null → skor unchanged (kompatibel test lama)
const e3 = convictionScore({ candidatesInCycle: 2, securityOk: true, feeTvl24hPct: null, liquidityUsd: null, tokenAgeHours: null, volume24hUsd: null });
check("field baru null → 70 (no-op)", e3.score === 70, `${e3.score}`);
// 19. Posisi lemah + umur tua → pasti below floor
const e4 = convictionScore({ candidatesInCycle: 1, securityOk: true, feeTvl24hPct: 0.1, liquidityUsd: 10_000, tokenAgeHours: 1000, volume24hUsd: 10_000 });
check("lemah + tua → below floor", e4.belowFloor === true, `${e4.score} (${e4.why})`);

// ── ilRiskVerdict (anti-IL, studi: loss besar = range tertembus cepat) ──
const i1 = ilRiskVerdict({ sideRangePct: -8, rangeFill: null });
check("dump -8% → pisau jatuh", i1.catchingKnife === true && i1.nearRange === false, JSON.stringify(i1));
const i2 = ilRiskVerdict({ sideRangePct: null, rangeFill: "filled-through" });
check("filled-through → pisau jatuh", i2.catchingKnife === true, JSON.stringify(i2));
const i3 = ilRiskVerdict({ sideRangePct: -3, rangeFill: null });
check("dump -3% → near range", i3.catchingKnife === false && i3.nearRange === true, JSON.stringify(i3));
const i4 = ilRiskVerdict({ sideRangePct: 12, rangeFill: "unfilled" });
check("harga di atas range → bersih", i4.catchingKnife === false && i4.nearRange === false, JSON.stringify(i4));
const i5 = ilRiskVerdict({ sideRangePct: null, rangeFill: null });
check("data null → bersih (no-op)", i5.catchingKnife === false && i5.nearRange === false, JSON.stringify(i5));

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
