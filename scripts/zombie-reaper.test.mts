/**
 * Test zombieReaper — jalankan: ./node_modules/.bin/tsx scripts/zombie-reaper.test.mts
 * Murni (tanpa I/O): keputusan verdict/scan/candidates diuji langsung.
 */
import {
  zombieVerdict,
  zombieScan,
  reapCandidates,
  type ReaperInput,
} from "../src/bot/zombieReaper.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = ""): void {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.error(`  FAIL ${name} ${extra}`);
  }
}

const H = 3_600_000;
const NOW = 1_800_000_000_000;

function pos(over: Partial<ReaperInput> = {}): ReaperInput {
  return {
    tokenId: "T1",
    openedAtMs: NOW - 100 * H,
    feeUsd: 0.2,
    ageHours: 100,
    hoursSinceDead: 0,
    ladderId: null,
    protocol: "v4",
    dex: "uniswap",
    ...over,
  };
}

console.log("== zombieVerdict ==");
// Hidup: fee sehat
check("fee sehat → alive", zombieVerdict(pos({ feeUsd: 5 }), 72).status === "alive");
// Dead baru (baru lewat dead-range, belum 48h) → hold (alarm lama yang handle)
check("dead baru → hold", zombieVerdict(pos({ hoursSinceDead: 10 }), 72).status === "hold");
// ≥48h sejak mati → escalate
check("48h dead → escalate", zombieVerdict(pos({ hoursSinceDead: 48 }), 72).status === "escalate");
// ≥72h sejak mati → reap
check("72h dead → reap", zombieVerdict(pos({ hoursSinceDead: 72 }), 72).status === "reap");
// 100h sejak mati → reap
check("100h dead → reap", zombieVerdict(pos({ hoursSinceDead: 100 }), 72).status === "reap");
// Batas persis: 47.9h masih hold (< 48), 71.9h masih escalate (< 72)
check("47.9h → hold", zombieVerdict(pos({ hoursSinceDead: 47.9 }), 72).status === "hold");
check("71.9h → escalate", zombieVerdict(pos({ hoursSinceDead: 71.9 }), 72).status === "escalate");
// Fee $0.99 dead, $1.00 TIDAK dead (aturan audit 02/11: fee <$1)
check("fee 0.99 → reap path", zombieVerdict(pos({ feeUsd: 0.99, hoursSinceDead: 80 }), 72).status === "reap");
check("fee 1.00 → alive", zombieVerdict(pos({ feeUsd: 1.0, hoursSinceDead: 80 }), 72).status === "alive");
// Umur < deadHours → alive walau fee 0
check("umur muda + fee 0 → alive", zombieVerdict(pos({ ageHours: 10, hoursSinceDead: 100 }), 72).status === "alive");
// reapHours=0 mematikan auto-close (hanya alert)
check("reap 0 → escalate max", zombieVerdict(pos({ hoursSinceDead: 500 }), 72, 48, 0).status === "escalate");
// deadHours=0 mematikan semua
check("dead 0 → alive", zombieVerdict(pos({ hoursSinceDead: 500 }), 0).status === "alive");
// Posisi tua yang BARU mati: umur 500h tapi 1h sejak mati → hold
check("tua tapi baru mati → hold", zombieVerdict(pos({ ageHours: 500, hoursSinceDead: 1 }), 72).status === "hold");

console.log("== zombieScan ==");
const batch = [
  pos({ tokenId: "A", feeUsd: 8 }),                                    // alive
  pos({ tokenId: "B", hoursSinceDead: 80 }),                           // reap
  pos({ tokenId: "C", hoursSinceDead: 50 }),                           // escalate
  pos({ tokenId: "D", hoursSinceDead: 5 }),                            // hold
  pos({ tokenId: "E", feeUsd: 0.5, hoursSinceDead: 90, ladderId: "L1" }), // reap tapi ladder
];
const scanned = zombieScan(NOW, batch, 72);
check("scan: hidup tak dilapor", !scanned.some((v) => v.tokenId === "A"));
check("scan: D (hold) dilapor", scanned.some((v) => v.tokenId === "D" && v.status === "hold"));
check("scan: E ladder tetap dilapor", scanned.some((v) => v.tokenId === "E" && v.status === "reap"));
check("scan: dead 0 → kosong", zombieScan(NOW, batch, 0).length === 0);

console.log("== reapCandidates ==");
const cands = reapCandidates(scanned);
check("candidates: hanya reap", cands.every((v) => v.status === "reap"));
check("candidates: ladder disaring", !cands.some((v) => v.ladderId != null));
check("candidates: B masuk", cands.some((v) => v.tokenId === "B"));
// Batch cap
const many = Array.from({ length: 6 }, (_, i) =>
  pos({ tokenId: `Z${i}`, hoursSinceDead: 100 }),
);
check("batch cap 3", reapCandidates(zombieScan(NOW, many, 72)).length === 3);
// Custom cap
check("batch cap custom 2", reapCandidates(zombieScan(NOW, many, 72), 2).length === 2);

console.log(`\n${pass} PASS, ${fail} FAIL`);
if (fail > 0) process.exit(1);
