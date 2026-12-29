// Tes unit Range Advisor (PURE, tanpa RPC/API/db):
// Advisor read-only menyarankan lebar + placement range dari data pool/harga.
// Jalankan: ./node_modules/.bin/tsx scripts/range-advisor.test.mts
import { adviseRange, repositionRangeAdvice, type RangeAdvisorInput } from "../src/chain/rangeAdvisor.js";
import { alignRangeWithAutoMode, recommendStrategy } from "../src/chain/strategyAdvisor.js";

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

const base: RangeAdvisorInput = {
  protocol: "v4",
  fee: 3_000,
  tvlUsd: 100_000,
  volume24hUsd: 150_000,
  priceChange: { h1: 0.3, h6: 0.4, h24: 1.0 },
  tickSpacing: 60,
  currentWidthPercent: 80,
  placement: "in-range",
};

const low = adviseRange(base);
ok(low.widthPercent === 20, "ayunan rendah → width 20%");
ok(low.includesSpot === true, "in-range → mencakup spot");
ok(low.line.includes("IN-RANGE") && low.line.includes("lebar 20%"), "line range in-range");
ok(low.line.includes("setting 80%"), "menampilkan setting saat ini tanpa mengubahnya");

const mid = adviseRange({
  ...base,
  priceChange: { h1: 2.0, h6: 6.0, h24: 15.0 },
  currentWidthPercent: 50,
});
ok(mid.widthPercent === 50, "ayunan sedang → width 50%");
ok(mid.line.includes("setting 50% ✓"), "cek setting sama");

const high = adviseRange({ ...base, priceChange: { h6: 20 } });
ok(high.widthPercent === 80, "ayunan tinggi → width 80%");

const unknown = adviseRange({
  ...base,
  priceChange: null!,
  volume24hUsd: null,
  tickSpacing: null,
  placement: "oor",
});
ok(unknown.widthPercent === 50, "data kosong → default aman 50%");
ok(unknown.reason.includes("data ayunan tidak tersedia"), "alasan data kosong");
ok(unknown.includesSpot === false && unknown.line.includes("OOR (tidak mencakup spot)"), "OOR tidak mencakup spot");

const turnover = adviseRange({
  ...base,
  volume24hUsd: 300_000,
  priceChange: { h6: 2.0 },
  currentWidthPercent: 20,
});
ok(turnover.widthPercent === 50, "vol/TVL tinggi → minimal 50%");
ok(turnover.reason.includes("vol/TVL 3.0x"), "alasan turnover tercatat");

const feeFloor30 = adviseRange({ ...base, fee: 8_000, priceChange: { h6: 0.5 } });
ok(feeFloor30.widthPercent === 30, "fee 0.80% → minimal 30%");
const feeFloor50 = adviseRange({ ...base, fee: 12_000, priceChange: { h6: 0.5 } });
ok(feeFloor50.widthPercent === 50 && feeFloor50.reason.includes("fee 1.20%"), "fee >1% → minimal 50%");

const coarse = adviseRange({ ...base, fee: 3_000, tickSpacing: 5_000, priceChange: { h6: 0.5 } });
ok(coarse.widthPercent === 80, "spacing sangat lebar → width 80%");
ok(coarse.reason.includes("%/spacing"), "alasan spacing memakai %/spacing");

const above = adviseRange({ ...base, placement: "above" });
ok(above.includesSpot === false && above.line.includes("OOR di ATAS spot"), "placement di atas spot");

const v3full = adviseRange({ ...base, protocol: "v3", placement: "full" });
ok(v3full.widthPercent === null && v3full.includesSpot === true && v3full.line.includes("Spot v3"), "v3 full-range → tanpa widthPercent (jalur lama tetap)");

const v3 = adviseRange({ ...base, protocol: "v3", placement: "below" });
ok(v3.widthPercent != null && v3.includesSpot === false, "v3 ladder OOR bawah → width disarankan");
ok(v3.line.includes("OOR di BAWAH spot"), "v3 ladder line placement bawah");

const integ = recommendStrategy({
  protocol: "v4",
  fee: 3_000,
  tvlUsd: 120_000,
  volume24hUsd: 180_000,
  priceChange: { h1: 2.0, h6: 6.0, h24: 15.0 },
  txns: { h1: { buys: 70, sells: 30 } },
  depositIsStable: true,
  poolHasNative: false,
  tickSpacing: 60,
  currentWidthPercent: 80,
});
ok(integ.key === "bidask-ladderToken", "integrasi: tren naik → Token Ladder");
ok(integ.range.widthPercent === 50, "integrasi: range suggestion ikut dihitung");
ok(integ.line.includes("📏 Saran range") && integ.line.includes("OOR di ATAS spot"), "integrasi: line memuat saran range");

// Re-label placement mengikuti mode Auto tanpa mengubah lebar/alasan.
const relabel = repositionRangeAdvice(integ.range, "in-range", 80);
ok(relabel.widthPercent === integ.range.widthPercent, "relabel: lebar tidak berubah");
ok(relabel.reason === integ.range.reason, "relabel: alasan tidak berubah");
ok(relabel.includesSpot === true && relabel.line.includes("IN-RANGE"), "relabel: jadi IN-RANGE");
ok(integ.range.includesSpot === false, "relabel: objek lama tidak dimutasi");

const alignedSplit = alignRangeWithAutoMode(integ, "split", 80);
ok(alignedSplit.range.placement === "in-range" && alignedSplit.range.includesSpot === true, "Auto Split → range IN-RANGE");
ok(alignedSplit.line.includes("📏 Saran range") && alignedSplit.line.includes("IN-RANGE"), "Auto Split → line ikut sinkron");
ok(alignedSplit.line.startsWith("🧭 Rekomendasi strategi"), "Auto Split → baris strategi tetap");
ok(alignedSplit.range.widthPercent === 50, "Auto Split → saran lebar tetap");

const inRangeFake = { ...integ, range: low, line: `🧭 Rekomendasi strategi (indikatif): Dual-side\n\n${low.line}` };
const alignedLadder = alignRangeWithAutoMode(inRangeFake, "ladder", 80);
ok(alignedLadder.range.placement === "oor" && !alignedLadder.range.includesSpot, "Auto Ladder → range OOR");
ok(alignedLadder.line.includes("OOR (tidak mencakup spot)"), "Auto Ladder → line ikut sinkron");
const alignedNone = alignRangeWithAutoMode(integ, undefined, 80);
ok(alignedNone === integ, "bukan Auto → tidak diubah");

console.log(`\n${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
