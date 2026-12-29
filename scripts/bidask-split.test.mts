// Tes unit bid-ask split (PURE, tanpa RPC/API/db): in-range target dipotong di spot
// menjadi dua leg single-sided (bid core di bawah, ask token di atas) + ladder exact-range.
// Jalankan: ./node_modules/.bin/tsx scripts/bidask-split.test.mts
import { splitInRangeLegs } from "../src/chain/ticks.js";
import { computeLadderForRange } from "../src/chain/ladder.js";
import { gateFailure } from "../src/chain/copyFarm.js";

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.error(`FAIL ${name}`);
  }
};
const close = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

const spacing = 60;
// target in-range: 199800..200400, current 200050
const cur = 200_050;
const p = splitInRangeLegs({ currentTick: cur, tickSpacing: spacing, tickLower: 199_200, tickUpper: 200_400 });

// --- legs ---
ok(p.lower.tickLower === 199_200 && p.lower.tickUpper === 200_040, "lower leg = [targetLower, floor(spot)]");
ok(!p.lower.depositIsToken0, "lower leg deposits token1 (range below spot)");
ok(p.lower.tickUpper <= cur, "lower leg strictly out-of-range below (tickUpper <= currentTick)");
ok(p.upper.tickLower === 200_100 && p.upper.tickUpper === 200_400, "upper leg = [ceil(spot), targetUpper]");
ok(p.upper.depositIsToken0, "upper leg deposits token0 (range above spot)");
ok(p.upper.tickLower > cur, "upper leg strictly out-of-range above (tickLower > currentTick)");
ok(p.lower.tickLower >= 199_200 && p.upper.tickUpper <= 200_400, "legs stay inside target range");
ok(close(p.lower.valueFrac + p.upper.valueFrac, 1), "value shares sum to 1");
ok(p.lower.valueFrac > 0 && p.upper.valueFrac > 0, "both legs carry value at spot");
ok(p.lower.valueFrac !== p.upper.valueFrac, "value split asymmetric away from mid");

// --- spot exactly on a spacing boundary: lower leg touches spot inclusively ---
const pEdge = splitInRangeLegs({ currentTick: 200_040, tickSpacing: spacing, tickLower: 199_200, tickUpper: 200_400 });
ok(pEdge.lower.tickUpper === 200_040 && pEdge.upper.tickLower === 200_100, "boundary spot keeps both legs valid");

// --- invalid inputs ---
ok(throws(() => splitInRangeLegs({ currentTick: 199_000, tickSpacing: spacing, tickLower: 199_800, tickUpper: 200_400 })), "throws if tick out of range");
ok(throws(() => splitInRangeLegs({ currentTick: 200_400, tickSpacing: spacing, tickLower: 199_800, tickUpper: 200_400 })), "throws on upper edge (not strictly inside)");
ok(throws(() => splitInRangeLegs({ currentTick: 199_810, tickSpacing: spacing, tickLower: 199_800, tickUpper: 200_400 })), "throws when lower half is empty");
ok(throws(() => splitInRangeLegs({ currentTick: 200_380, tickSpacing: spacing, tickLower: 199_800, tickUpper: 200_400 })), "throws when upper half is empty");
ok(throws(() => splitInRangeLegs({ currentTick: 200_050, tickSpacing: spacing, tickLower: 199_801, tickUpper: 200_400 })), "throws on unaligned ticks");

// --- computeLadderForRange over the exact leg ticks (bidask ladder) ---
const amount = 1_000_000n;
const rungs = computeLadderForRange({
  currentTick: cur,
  tickSpacing: spacing,
  depositIsToken0: false,
  depositAmount: amount,
  nearTick: p.lower.tickUpper,
  farTick: p.lower.tickLower,
  below: true,
});
ok(rungs.length > 1, "ladder splits into multiple rungs");
ok(rungs.reduce((s, r) => s + r.amount, 0n) === amount, "rung amounts sum to deposit");
ok(rungs.every((r) => r.tickUpper <= cur), "every rung below spot");
ok(rungs.every((r) => r.tickLower >= p.lower.tickLower && r.tickUpper <= p.lower.tickUpper), "rungs inside the leg range");
ok(rungs[rungs.length - 1]!.tickLower === p.lower.tickLower, "far edge preserved at target floor");
ok(rungs[0]!.tickUpper === p.lower.tickUpper, "near edge touches spot boundary");
ok(rungs.every((r) => r.amount > 0n), "no zero-amount rungs");

// side mismatch rejected
ok(throws(() => computeLadderForRange({
  currentTick: cur,
  tickSpacing: spacing,
  depositIsToken0: true,
  depositAmount: amount,
  nearTick: p.lower.tickUpper,
  farTick: p.lower.tickLower,
  below: true,
})), "ladder rejects deposit/side mismatch");

// ask leg above spot, token0 deposit
const askRungs = computeLadderForRange({
  currentTick: cur,
  tickSpacing: spacing,
  depositIsToken0: true,
  depositAmount: amount,
  nearTick: p.upper.tickLower,
  farTick: p.upper.tickUpper,
  below: false,
});
ok(askRungs.length > 1, "ask ladder splits into multiple rungs");
ok(askRungs.every((r) => r.tickLower > cur), "every ask rung above spot");
ok(askRungs.reduce((s, r) => s + r.amount, 0n) === amount, "ask rung amounts sum to deposit");

// --- gate split mode ---
const base = {
  securityOk: true,
  side: "in-range" as const,
  isEthDeposit: false,
  isCoreAsset: true,
  depositSymbol: "USDG",
  sideRangePct: 0,
  widthPercent: 20,
  minSideRangePct: 30,
  copyHuman: 5,
};
ok(gateFailure({ ...base }) !== undefined, "in-range still skipped without dual/split");
ok(gateFailure({ ...base, splitInRange: true }) === undefined, "split in-range allowed (core deposit kept as bid leg basis)");
ok(gateFailure({ ...base, splitInRange: true, copyHuman: 0 })?.includes("price") === true, "split rejects unpriceable core leg");
ok(
  gateFailure({ ...base, splitInRange: true, securityOk: false, securityReason: "honeypot" }) === "honeypot",
  "split still security-first",
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
