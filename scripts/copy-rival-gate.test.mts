/**
 * Test copyRivalGate — jalankan: ./node_modules/.bin/tsx scripts/copy-rival-gate.test.mts
 * Murni (tanpa I/O): verdict rival + skor conviction diuji langsung.
 */
import { rivalVerdict, convictionScore, type RivalPool } from "../src/bot/copyRivalGate.js";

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

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
