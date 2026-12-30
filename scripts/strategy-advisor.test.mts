// Tes unit Strategy Advisor (PURE, tanpa RPC/API/db):
// Advisor read-only memilih kandidat strategi dari kualitas pool + arah harga.
// Jalankan: ./node_modules/.bin/tsx scripts/strategy-advisor.test.mts
import {
  recommendStrategy,
  resolveAdviceTarget,
  ADVISOR_LIMITS,
  type StrategyAdvisorInput,
} from "../src/chain/strategyAdvisor.js";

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

const healthy: StrategyAdvisorInput = {
  protocol: "v4",
  fee: 3_000, // 0.30%
  tvlUsd: 120_000,
  volume24hUsd: 180_000,
  priceChange: { h1: 2.0, h6: 6.0, h24: 15.0 },
  txns: { h1: { buys: 70, sells: 30 } },
  depositIsStable: true,
  poolHasNative: false,
};

const up = recommendStrategy(healthy);
ok(up.key === "bidask-ladderToken" && up.manualBidAskMode === "ladderToken", "tren naik + deposit stable → Token Ladder");
ok(up.strategy === "bidask", "Token Ladder is a Bid-Ask variant");
ok(up.direction === "up", "arah terdeteksi naik");
ok(up.reason.includes("tren naik") && up.reason.includes("swap stable→token"), "alasan tren naik + swap");
ok(up.reason.includes("beli 1j 70%"), "tekanan beli 1j disertakan");
ok(up.confidence >= 55 && up.confidence <= 75, "keyakinan tren sehat dalam rentang wajar");
ok(up.line.includes("Rekomendasi strategi (indikatif)") && up.line.includes("alasan:"), "line siap preview");

const upToken = recommendStrategy({ ...healthy, depositIsStable: false });
ok(upToken.key === "bidask-ladder" && upToken.label.includes("Ask Ladder"), "tren naik + deposit token → Ask Ladder tanpa swap");
ok(upToken.reason.includes("tanpa swap"), "alasan tanpa swap");

const down = recommendStrategy({
  ...healthy,
  priceChange: { h1: -2.0, h6: -6.0, h24: -15.0 },
  txns: { h1: { buys: 30, sells: 70 } },
});
ok(down.key === "bidask-ladder" && down.label.includes("Bid Ladder"), "tren turun → Bid Ladder");
ok(down.reason.includes("tren turun") && down.reason.includes("USDG"), "alasan turun + butuh stable");
ok(down.confidence >= 55, "keyakinan tren turun sehat");

const downToken = recommendStrategy({
  ...healthy,
  depositIsStable: false,
  priceChange: { h1: -2.0, h6: -6.0, h24: -15.0 },
  txns: { h1: { buys: 30, sells: 70 } },
});
ok(downToken.key === "bidask-split" && downToken.manualBidAskMode === "split", "tren turun + deposit token → Split executable");
ok(downToken.reason.includes("deposit token") && downToken.reason.includes("swap sebagian"), "alasan Split untuk deposit token");

const sidewaysDual = recommendStrategy({
  ...healthy,
  fee: 3_000,
  tvlUsd: 120_000,
  volume24hUsd: 150_000,
  priceChange: { h1: 0.3, h6: -0.2, h24: 0.4 },
  txns: { h1: { buys: 52, sells: 48 } },
});
ok(sidewaysDual.direction === "sideways", "arah sideways terdeteksi");
ok(sidewaysDual.key === "dual", "sideways + pool dalam + fee rendah → Dual-side");
ok(sidewaysDual.reason.includes("Dual-side") && sidewaysDual.reason.includes("IL"), "alasan Dual-side + peringatan IL");

const sidewaysSplit = recommendStrategy({
  ...healthy,
  fee: 8_000, // 0.80% — sehat untuk Split, bukan Dual
  tvlUsd: 30_000,
  volume24hUsd: 30_000,
  priceChange: { h1: 0.3, h6: -0.2, h24: 0.4 },
});
ok(sidewaysSplit.key === "bidask-split" && sidewaysSplit.manualBidAskMode === "split", "sideways + fee 0.8% → Split");
ok(sidewaysSplit.confidence < sidewaysDual.confidence, "Split kurang yakin dibanding Dual di pool premium");

const choppy = recommendStrategy({
  ...healthy,
  priceChange: { h1: 4.0, h6: -3.0, h24: 2.0 },
});
ok(choppy.direction === "choppy", "tanda campur → choppy");
ok(choppy.key === "bidask-split", "choppy → Split (bukan Dual in-range)");
ok(choppy.reason.includes("fluktuatif/campur"), "alasan fluktuatif");

const thin = recommendStrategy({
  protocol: "v4",
  fee: 46_860,
  tvlUsd: 4_818,
  volume24hUsd: 3_000,
  priceChange: { h1: -3.0, h6: -8.0, h24: -12.0 },
  depositIsStable: true,
  poolHasNative: false,
});
ok(thin.key === "bidask-ladder" && thin.manualBidAskMode === "ladder", "pool tipis/fee tinggi → OOR Ladder");
ok(thin.reason.includes("fee 4.69%") && thin.reason.includes("TVL $4.8k"), "alasan fee + TVL");
ok(thin.reason.includes("hindari swap"), "alasan hindari swap");
ok(thin.reason.split(";").length <= 4, "alasan tidak bertele-tele");

const missingVol = recommendStrategy({ ...healthy, volume24hUsd: null });
ok(missingVol.key === "bidask-ladder", "volume hilang → konservatif Ladder");
ok(missingVol.reason.includes("vol24j pool tidak tersedia"), "alasan volume hilang (label pool-scope)");

const missingDir = recommendStrategy({ ...healthy, priceChange: null, txns: null });
ok(missingDir.key === "bidask-ladder" && missingDir.direction === "unknown", "arah hilang → default OOR Ladder");
ok(missingDir.confidence <= 40, "keyakinan rendah saat data arah hilang");
ok(missingDir.reason.includes("data arah harga tidak lengkap"), "alasan data arah hilang");

const native = recommendStrategy({
  ...healthy,
  poolHasNative: true,
  priceChange: { h1: 0.3, h6: -0.2, h24: 0.4 },
});
ok(native.key === "bidask-ladder", "pool native → Ladder");
ok(native.reason.includes("pool native"), "alasan pool native");

const v3 = recommendStrategy({
  ...healthy,
  protocol: "v3",
  priceChange: { h1: 2.0, h6: 6.0, h24: 15.0 },
});
ok(v3.key === "spot" && v3.strategy === "spot", "v3 → advice spot");
ok(v3.reason.includes("single-sided"), "alasan v3 single-sided ber-width");
ok(v3.range.widthPercent != null, "v3 punya saran width");
ok(v3.range.placement === "below", "v3 placement OOR bawah");

const dualBoundary = recommendStrategy({
  ...healthy,
  fee: ADVISOR_LIMITS.dualMaxFeePct * 10_000,
  tvlUsd: ADVISOR_LIMITS.dualMinTvlUsd,
  volume24hUsd: ADVISOR_LIMITS.dualMinTvlUsd * ADVISOR_LIMITS.dualMinVolumeToTvl,
  priceChange: { h1: 0, h6: 0, h24: 0 },
});
ok(dualBoundary.key === "dual", "threshold Dual inklusif di batas");

const upTarget = resolveAdviceTarget(up, {
  strategy: "spot",
  manualBidAskMode: "auto",
  widthPercent: 80,
});
ok(upTarget.strategy === "bidask" && upTarget.manualBidAskMode === "ladderToken", "target ikuti saran: strategi + mode Token Ladder");
ok(upTarget.changedStrategy && upTarget.changedMode && upTarget.hasChanges, "target menandai perubahan strategi/mode");
ok(upTarget.widthPercent === up.range.widthPercent, "target memakai lebar saran");
ok(
  !resolveAdviceTarget(up, {
    strategy: "bidask",
    manualBidAskMode: "ladderToken",
    widthPercent: up.range.widthPercent,
  }).hasChanges,
  "sudah persis saran → tombol ikuti saran tidak perlu tampil",
);
const autoTarget = resolveAdviceTarget(up, {
  strategy: "bidask",
  manualBidAskMode: "auto",
  widthPercent: up.range.widthPercent,
});
ok(autoTarget.changedMode && autoTarget.hasChanges, "mode Auto → disematkan ke mode saran eksplisit");
const dualTarget = resolveAdviceTarget(sidewaysDual, {
  strategy: "dual",
  manualBidAskMode: "split",
  widthPercent: sidewaysDual.range.widthPercent,
});
ok(dualTarget.strategy === "dual" && dualTarget.manualBidAskMode === "split", "Dual membiarkan mode manual lama (tidak dipakai strategy dual)");
ok(!dualTarget.hasChanges, "Dual + lebar sama → tidak ada perubahan target");
const v3Target = resolveAdviceTarget(v3, {
  strategy: "spot",
  manualBidAskMode: "auto",
  widthPercent: 80,
});
ok(v3Target.strategy === "spot", "v3 advice tetap spot");
ok(v3Target.widthPercent === v3.range.widthPercent, "v3 sekarang membawa saran width (ladder ber-width)");
ok(v3Target.hasChanges, "v3 width saran ≠ setting user → ada perubahan yang ditawarkan");

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
