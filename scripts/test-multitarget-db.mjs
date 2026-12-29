// Smoke test multi-target db layer — uses a THROWAWAY db (DB_PATH temp), never touches live bot.json.
process.env.DB_PATH = "./data/bot_multitarget_test.json";
const { setCopyFarm, getCopyFarm, copyFarmTargets, DEFAULT_COPY_FARM_TARGET } = await import("../src/db/index.js");
import fs from "node:fs";

// Fresh state every run (a previous crashed run may have persisted).
fs.rmSync("./data/bot_multitarget_test.json", { force: true });

const results = [];
const check = (name, cond, detail = "") => {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  | " + detail : ""}`);
};

// 1. default: single target
let t = copyFarmTargets();
check("default single target", t.length === 1 && t[0] === DEFAULT_COPY_FARM_TARGET, t.join(","));

// 2. set target2
const T2 = "0x1111111111111111111111111111111111111111";
setCopyFarm({ target2: T2 });
t = copyFarmTargets();
check("target2 added → 2 targets", t.length === 2 && t[1] === T2, t.join(","));

// 3. target2 == target → rejected at write time; list stays single (defense-in-depth in copyFarmTargets)
let dupThrew = false;
try {
  setCopyFarm({ target2: DEFAULT_COPY_FARM_TARGET });
} catch {
  dupThrew = true;
}
check("target2 == target rejected by setCopyFarm", dupThrew);
t = copyFarmTargets();
// After rejection the previously-set T2 target2 is still intact (throw happens before persist).
check("previous target2 intact after rejection", t.length === 2 && t[1] === T2, t.join(","));

// 4. knownTargetNfts2 reset on a real target2 change
const T2b = "0x2222222222222222222222222222222222222222";
setCopyFarm({ target2: T2b });
const st = getCopyFarm();
check("knownTargetNfts2 reset on target2 change", Array.isArray(st.knownTargetNfts2) && st.knownTargetNfts2.length === 0, JSON.stringify(st.knownTargetNfts2));

// 5. clear target2
setCopyFarm({ target2: null });
t = copyFarmTargets();
check("target2 cleared → single", t.length === 1, t.join(","));
check("target2 field null", getCopyFarm().target2 === null);

// 6. checksum normalization
setCopyFarm({ target2: "0xAbCfEFeDBa98765432109876543210FeDCbA9876".slice(0, 42) });
check("target2 normalized lowercase", getCopyFarm().target2 === getCopyFarm().target2?.toLowerCase());

// 7. reject same-address via setCopyFarm
let threw = false;
try {
  setCopyFarm({ target2: getCopyFarm().target });
} catch {
  threw = true;
}
check("setCopyFarm target2==target throws", threw);

fs.rmSync("./data/bot_multitarget_test.json", { force: true });
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} PASS${failed.length ? `, ${failed.length} FAIL` : ""}`);
process.exit(failed.length ? 1 : 0);
