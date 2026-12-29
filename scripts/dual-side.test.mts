// Tes unit dual-side math (PURE, tanpa RPC/API/db).
// Jalankan: ./node_modules/.bin/tsx scripts/dual-side.test.mts
import { computeDualRange, dualValueShares, tickToPriceRatio } from "../src/chain/ticks.js";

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

// --- computeDualRange: symmetric % split around spot, tick-spacing aligned ---
const spacing = 60;
const cur = 200_000;
const r = computeDualRange({ currentTick: cur, tickSpacing: spacing, widthPercent: 20 });
ok(r.tickLower % spacing === 0 && r.tickUpper % spacing === 0, "dual range aligned to tickSpacing");
ok(r.tickLower < cur && r.tickUpper > cur, "dual range straddles current tick");
const loRatio = tickToPriceRatio(r.tickLower);
const hiRatio = tickToPriceRatio(r.tickUpper);
const sumLog = Math.log(hiRatio) + Math.log(loRatio);
const spot2 = 2 * Math.log(tickToPriceRatio(cur));
ok(Math.abs(sumLog - spot2) < 0.05, "dual range ~symmetric in log-price around spot");

// exact ticks override (spacing-aligned)
const ex = computeDualRange({
  currentTick: cur,
  tickSpacing: spacing,
  widthPercent: 20,
  exactTickLower: 189960,
  exactTickUpper: 210000,
});
ok(ex.tickLower === 189960 && ex.tickUpper === 210000 && ex.usedExact, "dual exact ticks passthrough");

// --- dualValueShares: fractions sum to 1, shift with tick ---
const shMid = dualValueShares({ currentTick: cur, tickLower: r.tickLower, tickUpper: r.tickUpper });
ok(close(shMid.token0Frac + shMid.token1Frac, 1), "shares sum to 1 (mid)");
const shNearLo = dualValueShares({ currentTick: r.tickLower + spacing, tickLower: r.tickLower, tickUpper: r.tickUpper });
const shNearHi = dualValueShares({ currentTick: r.tickUpper - spacing, tickLower: r.tickLower, tickUpper: r.tickUpper });
ok(shNearLo.token0Frac > shNearHi.token0Frac, "token0 share higher near lower tick");
ok(shNearHi.token1Frac > shNearLo.token1Frac, "token1 share higher near upper tick");
let threw = false;
try {
  dualValueShares({ currentTick: r.tickUpper + 1000, tickLower: r.tickLower, tickUpper: r.tickUpper });
} catch {
  threw = true;
}
ok(threw, "shares reject out-of-range tick");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
