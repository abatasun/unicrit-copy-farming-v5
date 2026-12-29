/**
 * deep-bag.test.mts — test murni deepBag.ts (tanpa I/O).
 * Jalankan: npx tsx scripts/deep-bag.test.mts
 */

import { nextDeepState, DEEP_BAG_PCT_DEFAULT, type DeepBagState } from "../src/bot/deepBag.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = "") {
  if (cond) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name} ${extra}`);
  }
}

console.log("== nextDeepState ==");

// 1. pnl sehat → tanpa event, state kosong
let r = nextDeepState(null, -2, { now: 1000 });
check("pnl -2 → tanpa event", r.events.length === 0 && r.state.alerted === false);

// 2. cross di ambang: -15 tepat → alert
r = nextDeepState(null, -15, { now: 2000 });
check("cross -15 tepat", r.events.includes("cross") && r.state.alerted && r.state.worst === -15);

// 3. di bawah ambang → cross
r = nextDeepState(null, -22.5, { now: 3000 });
check("cross -22.5", r.events.includes("cross"));

// 4. data null tidak merusak state
const st4: DeepBagState = { alerted: true, worst: -20 };
r = nextDeepState(st4, null, { now: 4000 });
check("null → no-op", r.events.length === 0 && r.state.alerted === true && r.state.worst === -20);

// 5. lanjut -18 setelah cross (worst -20) → tanpa event (belum worse 5pp, belum recover 3pp)
r = nextDeepState({ alerted: true, worst: -20 }, -18, { now: 5000 });
check("-18 dari worst -20 → quiet", r.events.length === 0 && r.state.worst === -20);

// 6. worse: -26 dari worst -20 (≥5pp lebih buruk) → alert baru
r = nextDeepState({ alerted: true, worst: -20 }, -26, { now: 6000 });
check("worse -26", r.events.includes("worse") && r.state.worst === -26 && r.state.lastAlertAt === 6000);

// 7. recover: dari worst -20 naik ke -16.5 (≥3pp) → event recover, tanpa reset alert
r = nextDeepState({ alerted: true, worst: -20 }, -16.5, { now: 7000 });
check("recover -16.5", r.events.includes("recover") && r.state.alerted === true && r.state.worst === -20);

// 8. rising-edge recover: dari bawah zona → masuk zona = recover 1×
r = nextDeepState({ alerted: true, worst: -20 }, -17, { now: 8000 });
check("-17 dari worst -20 → recover (masuk zona)", r.events.includes("recover"));

// 8b. nangkir di zona → TIDAK spam recover lagi
r = nextDeepState({ alerted: true, worst: -20, lastP: -16.5 }, -16.8, { now: 8500 });
check("nangkir di zona → quiet", r.events.length === 0);

// 8c. turun ke bawah zona lalu naik lagi → recover kedua (edge baru)
r = nextDeepState({ alerted: true, worst: -20, lastP: -16.8 }, -18.5, { now: 8700 });
check("turun ke -18.5 → quiet (edge turun)", r.events.length === 0 && r.state.lastP === -18.5);
r = nextDeepState({ alerted: true, worst: -20, lastP: -18.5 }, -16.5, { now: 8900 });
check("naik lagi → recover kedua", r.events.includes("recover"));

// 9. episode worst -30: -16 ≥ -30+3 = -27 → memang di zona recover (edge pertama)
r = nextDeepState({ alerted: true, worst: -30 }, -16, { now: 9000 });
check("worst -30, p=-16 → recover (pertama masuk zona)", r.events.includes("recover"));

// 10. worst tetap tercatat walau alert sudah pernah
r = nextDeepState({ alerted: true, worst: -20 }, -40, { now: 10000 });
check("worst update -40 + worse", r.state.worst === -40 && r.events.includes("worse"));

// 11. threshold custom (mis. -10)
r = nextDeepState(null, -10.5, { thresholdPct: -10, now: 11000 });
check("threshold -10 → cross", r.events.includes("cross"));

// 12. NaN → no-op
r = nextDeepState(null, NaN, { now: 12000 });
check("NaN → no-op", r.events.length === 0);

// 13. default env terbaca
check("default -15", DEEP_BAG_PCT_DEFAULT === -15);

// 14. persist-agnostic: state serializable murni
const ser = JSON.stringify({ alerted: true, worst: -20, lastAlertAt: 1 });
const de = JSON.parse(ser) as DeepBagState;
r = nextDeepState(de, -30, { now: 13000 });
check("state roundtrip JSON", r.events.includes("worse"));

console.log("== cutAdvice ==");
import { cutAdvice } from "../src/bot/deepBag.js";

// 15. worst ≤ -25 → cut zona deep berat
check("worst -26 → cut", cutAdvice({ worst: -26, newLow: false, depositUsd: 100, projLoss10Usd: null }).action === "cut");
// 16. worst ≤ -15 + low baru → cut trend terkonfirmasi
check("worst -16 + newLow → cut", cutAdvice({ worst: -16, newLow: true, depositUsd: 100, projLoss10Usd: null }).action === "cut");
// 17. worst ≤ -15 + proyeksi besar → cut downside
check("worst -16 + proj -$40 → cut", cutAdvice({ worst: -16, newLow: false, depositUsd: 200, projLoss10Usd: 40 }).action === "cut");
// 18. worst ≤ -15 tanpa konfirmasi → watch
const a1 = cutAdvice({ worst: -16, newLow: false, depositUsd: 200, projLoss10Usd: 8 });
check("worst -16, proj $8 → watch", a1.action === "watch", a1.why);
// 19. worst ≤ -15 tanpa proyeksi → watch
const a2 = cutAdvice({ worst: -16, newLow: false, depositUsd: 200, projLoss10Usd: null });
check("proj n/a → watch", a2.action === "watch", a2.why);
// 20. worst ringan → watch
check("worst -5 → watch", cutAdvice({ worst: -5, newLow: false, depositUsd: 200, projLoss10Usd: 50 }).action === "watch");
// 21. worst NaN → watch (fail-safe)
check("worst NaN → watch", cutAdvice({ worst: NaN, newLow: true, depositUsd: 100, projLoss10Usd: 99 }).action === "watch");
// 22. projMin custom
check("projMin $5 + proj $8 → cut", cutAdvice({ worst: -16, newLow: false, depositUsd: 50, projLoss10Usd: 8 }, 5).action === "cut");

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
