// Tes unit Auto Manual Bid-Ask (PURE, tanpa RPC/API/db):
// Split hanya dipilih bila pool likuid, volume sehat, fee & biaya swap entry rendah.
// Jalankan: ./node_modules/.bin/tsx scripts/bidask-auto.test.mts
import { decideManualBidAskAuto, AUTO_BIDASK_LIMITS } from "../src/chain/bidAskAuto.js";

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

const healthy = {
  fee: 3_000, // 0.30%
  tvlUsd: 100_000,
  volume24hUsd: 100_000,
  currentTick: 200_050,
  tickSpacing: 60,
  widthPercent: 80,
  depositIsToken0: false,
  depositIsNative: false,
  currency0IsZero: false,
  currency1IsZero: false,
  amountValueUsd: 500,
};

const cur = decideManualBidAskAuto(healthy);
ok(cur.mode === "split", "healthy pool + low fee + small order → Split");
ok(cur.reason.includes("pool likuid"), "Split reason explains liquidity + costs");
ok(cur.otherShare > 0 && cur.otherShare < 1, "Split plan has a valid swap share");
ok(cur.feeDragPct > 0 && cur.feeDragPct < AUTO_BIDASK_LIMITS.maxSwapFeeDragPct, "Split fee drag within cap");

const highFee = decideManualBidAskAuto({ ...healthy, fee: 46_860 });
ok(highFee.mode === "ladder", "4.686% pool fee → OOR Ladder");
ok(highFee.reason.includes("fee pool 4.69%"), "high-fee reason shown");

const thin = decideManualBidAskAuto({ ...healthy, tvlUsd: 4_818, volume24hUsd: 2_000 });
ok(thin.mode === "ladder", "thin TVL → OOR Ladder");
ok(thin.reason.includes("TVL $4.8k"), "thin-TVL reason shown");
ok(thin.reason.includes("vol 24j"), "low-volume reason shown");

const lowVol = decideManualBidAskAuto({ ...healthy, volume24hUsd: 1_000 });
ok(lowVol.mode === "ladder", "low 24h volume → OOR Ladder");
ok(lowVol.reason.includes("vol 24j"), "low-volume reason shown");

const missingVol = decideManualBidAskAuto({ ...healthy, volume24hUsd: null });
ok(missingVol.mode === "ladder", "unknown 24h volume → conservative Ladder");

const lowTurnover = decideManualBidAskAuto({ ...healthy, volume24hUsd: 30_000 });
ok(lowTurnover.mode === "ladder", "vol/TVL below 0.5x → OOR Ladder");
ok(lowTurnover.reason.includes("vol/TVL"), "low turnover reason shown");

const bigOrder = decideManualBidAskAuto({ ...healthy, amountValueUsd: 6_000 });
ok(bigOrder.mode === "ladder", "large entry swap vs TVL → OOR Ladder");
ok(bigOrder.reason.includes("TVL"), "entry swap size reason shown");

const native = decideManualBidAskAuto({ ...healthy, depositIsNative: true });
ok(native.mode === "ladder", "native deposit/pool → OOR Ladder");
ok(native.reason.includes("native"), "native-pool reason shown");

const zeroNative = decideManualBidAskAuto({ ...healthy, currency0IsZero: true });
ok(zeroNative.mode === "ladder", "native ETH pool currency → OOR Ladder");

const boundary = decideManualBidAskAuto({
  ...healthy,
  fee: 10_000, // exactly 1.00% cap
  tvlUsd: 25_000,
  volume24hUsd: 20_000,
  amountValueUsd: 50,
});
ok(boundary.mode === "split", "caps are inclusive at boundary");

const currentPool = decideManualBidAskAuto({
  fee: 46_860,
  tvlUsd: 4_818,
  volume24hUsd: 3_000,
  currentTick: 330_250,
  tickSpacing: 469,
  widthPercent: 80,
  depositIsToken0: false,
  depositIsNative: false,
  currency0IsZero: false,
  currency1IsZero: false,
  amountValueUsd: 229,
});
ok(currentPool.mode === "ladder", "OFFROUTER/USDG current pool → OOR Ladder");
ok(currentPool.reason.includes("fee pool 4.69%"), "current pool: high fee is the first reason");
ok(currentPool.reason.includes("TVL $4.8k"), "current pool: thin TVL included");
ok(currentPool.reason.split(";").length <= 3, "reason capped to 3 items");

// Simulasi ulang Auto memakai lebar saran Range Advisor:
// pada ukuran entry yang sama, lebar sempit bisa Split sedangkan lebar 80% jatuh ke Ladder.
const widthSimBase = {
  fee: 3_000,
  tvlUsd: 25_000,
  volume24hUsd: 100_000,
  currentTick: 200_050,
  tickSpacing: 60,
  depositIsToken0: false,
  depositIsNative: false,
  currency0IsZero: false,
  currency1IsZero: false,
  amountValueUsd: 1_005,
};
const sim20 = decideManualBidAskAuto({ ...widthSimBase, widthPercent: 20 });
const sim80 = decideManualBidAskAuto({ ...widthSimBase, widthPercent: 80 });
ok(sim20.mode === "split", "simulasi lebar saran 20% → Split (swap share lebih kecil)");
ok(sim80.mode === "ladder", "simulasi lebar 80% → turun ke OOR Ladder (swap share > 2% TVL)");
ok(sim20.swapValueUsd !== sim80.swapValueUsd, "perubahan lebar mengubah share swap yang dicek Auto");

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
