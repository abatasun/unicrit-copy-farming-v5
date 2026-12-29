// Tes gate dual-side (PURE): gateFailure in-range dual vs legacy.
// Jalankan: ./node_modules/.bin/tsx scripts/dual-gate.test.mts
import { gateFailure } from "../src/chain/copyFarm.js";

let pass = 0;
let fail = 0;
const ok = (c: boolean, n: string) => {
  if (c) {
    pass++;
    console.log(`PASS ${n}`);
  } else {
    fail++;
    console.error(`FAIL ${n}`);
  }
};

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

ok(gateFailure({ ...base }) !== undefined, "legacy in-range still skipped");
ok(gateFailure({ ...base, dualInRange: true }) === undefined, "dual in-range allowed with stable deposit");
ok(
  gateFailure({ ...base, dualInRange: true, isEthDeposit: true, depositSymbol: "WETH" })?.includes("ETH") === true,
  "dual rejects ETH-side deposit",
);
ok(
  gateFailure({ ...base, dualInRange: true, isCoreAsset: false, depositSymbol: "MEME" })?.includes("meme") === true,
  "dual rejects meme deposit",
);
ok(
  gateFailure({ ...base, dualInRange: true, copyHuman: 0 })?.includes("price") === true,
  "dual rejects unpriceable deposit",
);
ok(
  gateFailure({ ...base, dualInRange: true, securityOk: false, securityReason: "honeypot" }) === "honeypot",
  "dual still security-first",
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
