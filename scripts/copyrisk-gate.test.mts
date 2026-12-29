// Tes unit copy-risk gate — PURE, tanpa RPC/API/import db.
// Jalankan: ./node_modules/.bin/tsx scripts/copyrisk-gate.test.mts
let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

import {
  memeOfPair,
  reentryBlock,
  dailyRealizedUsd,
  dailyBreak,
  deadRange,
  deadRangeScan,
  reentryCooldownHours,
  reentryLossThresholdUsd,
  dailyLossStopUsd,
  dailyLossStopUsdResolved,
  type RiskLedgerRow,
  type RiskPositionRow,
} from "../src/chain/copyRiskGate.js";

const MEME = "0xaaaa000000000000000000000000000000000001";
const MEME2 = "0xbbbb000000000000000000000000000000000002";
const CORE = "0xcccc000000000000000000000000000000000003";
const isCore = (a: string) => a.toLowerCase() === CORE.toLowerCase();

const T0 = Date.UTC(2026, 10, 2, 12, 0, 0); // 02/11 12:00 UTC
const H = 3_600_000;

const pos = (tokenId: string, token0: string, token1: string, status: "open" | "closed", closedAt?: number): RiskPositionRow & { closedAt?: number } => ({
  tokenId, token0, token1, status, closedAt,
});
const led = (tokenId: string, kind: RiskLedgerRow["kind"], usd: number, createdAt = T0): RiskLedgerRow => ({
  tokenId, kind, usd, createdAt,
});

// --- memeOfPair ---
ok(memeOfPair(MEME, CORE, isCore) === MEME, "memeOfPair: token0 meme");
ok(memeOfPair(CORE, MEME, isCore) === MEME, "memeOfPair: token1 meme");
ok(memeOfPair(CORE, CORE, isCore) === null, "memeOfPair: core/core = null");
ok(memeOfPair(MEME, MEME2, isCore) === MEME, "memeOfPair: meme/meme = token0");

// --- reentryBlock: dasar ---
ok(!reentryBlock({ meme: null, nowMs: T0, positions: [], ledger: [], cooldownHours: 24, lossThresholdUsd: 100 }).blocked,
  "meme null → tidak blokir");
ok(!reentryBlock({ meme: MEME, nowMs: T0, positions: [], ledger: [], cooldownHours: 24, lossThresholdUsd: 100 }).blocked,
  "ledger kosong → tidak blokir");
ok(!reentryBlock({ meme: MEME, nowMs: T0, positions: [], ledger: [], cooldownHours: 0, lossThresholdUsd: 100 }).blocked,
  "cooldownHours=0 (OFF) → tidak blokir");
ok(!reentryBlock({ meme: MEME, nowMs: T0, positions: [], ledger: [], cooldownHours: 24, lossThresholdUsd: 0 }).blocked,
  "lossThreshold=0 (OFF) → tidak blokir");

// --- reentryBlock: loss pasca-close → blokir ---
{
  const positions = [
    pos("111", MEME, CORE, "closed", T0 - 2 * H),
    pos("222", MEME, CORE, "open", undefined),
  ];
  const ledger = [
    led("111", "deposit", 200),
    led("111", "withdrawal", 0), // exit $0 (oracle-fail) — bukan bukti loss utk posisi ini... tapi -200 tetap ≤ -100
    led("222", "deposit", 200),
  ];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(v.blocked, "loss -200 closed → blokir");
  ok(v.hoursLeft !== undefined && v.hoursLeft > 21.9 && v.hoursLeft < 22.1, `sisa ~22h (dapat ${v.hoursLeft})`);
  ok(v.reason?.includes("cooldown") === true, "reason menyebut cooldown");
}

// --- reentryBlock: loss < threshold → lolos ---
{
  const positions = [pos("111", MEME, CORE, "closed", T0 - 2 * H)];
  const ledger = [led("111", "deposit", 200), led("111", "withdrawal", 50), led("111", "fee_claim", 3)];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(v.blocked, "realisasi -147 ≤ threshold -100 → blokir");
}
{
  const positions = [pos("111", MEME, CORE, "closed", T0 - 2 * H)];
  const ledger = [led("111", "deposit", 200), led("111", "withdrawal", 150), led("111", "fee_claim", 3)];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(!v.blocked, "realisasi -47 > threshold → lolos");
}
{
  // posisi masih OPEN (belum realisasi) walau dep tanpa wd → jangan blokir prematur
  const positions = [pos("111", MEME, CORE, "open", undefined)];
  const ledger = [led("111", "deposit", 500)];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(!v.blocked, "posisi open (belum close) → tidak blokir");
}

// --- reentryBlock: cooldown lewat → lolos ---
{
  const positions = [pos("111", MEME, CORE, "closed", T0 - 25 * H)];
  const ledger = [led("111", "deposit", 200)];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(!v.blocked, "loss 25h lalu, cooldown 24h → lolos");
}

// --- reentryBlock: token lain tak terkontaminasi ---
{
  const positions = [
    pos("111", MEME, CORE, "closed", T0 - 2 * H),
    pos("333", MEME2, CORE, "closed", T0 - 1 * H),
  ];
  const ledger = [led("111", "deposit", 200)];
  const v = reentryBlock({ meme: MEME2, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(!v.blocked, "loss di meme lain → meme2 lolos");
}

// --- reentryBlock: fee ikut mengurangi loss ---
{
  const positions = [pos("111", MEME, CORE, "closed", T0 - 2 * H)];
  const ledger = [
    led("111", "deposit", 200),
    led("111", "withdrawal", 120),
    led("111", "fee_claim", 5),
  ];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(!v.blocked, "wd 120 + fee 5 - dep 200 = -75 → lolos");
}

// --- reentryBlock: loss terbaru yang diambil (multi posisi) ---
{
  const positions = [
    pos("111", MEME, CORE, "closed", T0 - 20 * H),
    pos("112", MEME, CORE, "closed", T0 - 1 * H),
  ];
  const ledger = [led("111", "deposit", 200), led("112", "deposit", 300)];
  const v = reentryBlock({ meme: MEME, nowMs: T0, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(v.blocked && v.hoursLeft !== undefined && v.hoursLeft > 22.9 && v.hoursLeft < 23.1,
    "loss terbaru (1h lalu) yang menentukan sisa ~23h");
}

// --- dailyRealizedUsd & dailyBreak ---
{
  const positions = [
    pos("111", MEME, CORE, "closed", T0 - 1 * H),   // hari UTC sama
    pos("112", MEME, CORE, "closed", T0 - 30 * H),  // kemarin UTC
    pos("113", MEME, CORE, "open", undefined),
  ];
  const ledger = [
    led("111", "deposit", 200), led("111", "withdrawal", 50),
    led("112", "deposit", 200), led("112", "withdrawal", 10),
    led("113", "deposit", 500),
  ];
  ok(dailyRealizedUsd(T0, positions, ledger) === -150, "realized hari ini hanya posisi closed hari ini (-150)");
  ok(dailyRealizedUsd(T0 + 24 * H, positions, ledger) === 0, "besok → 0");
  const v = dailyBreak(T0, positions, ledger, 100);
  ok(v.blocked && v.reason?.includes("circuit-breaker"), "-150 ≤ -100 → breaker aktif");
  ok(!dailyBreak(T0, positions, ledger, 200).blocked, "-150 > -200 → belum aktif");
  ok(!dailyBreak(T0, positions, ledger, 0).blocked, "stop=0 (OFF) → tidak blokir");
}

// --- env readers ---
{
  delete process.env.CF_REENTRY_COOLDOWN_H;
  delete process.env.CF_REENTRY_LOSS_USD;
  delete process.env.CF_DAILY_LOSS_STOP_USD;
  ok(reentryCooldownHours() === 0, "default cooldown = 0 (OFF, perilaku lama)");
  ok(reentryLossThresholdUsd() === 100, "default threshold = 100");
  ok(dailyLossStopUsd() === 0, "default breaker = 0 (OFF)");
  process.env.CF_REENTRY_COOLDOWN_H = "24";
  ok(reentryCooldownHours() === 24, "env 24 terbaca");
  delete process.env.CF_REENTRY_COOLDOWN_H;
}

// --- kasus riil: replay Agrippa (gap 0,0 jam) ---
{
  // 09-24: Agrippa -200 close 12:55, re-entry copy 12:55 → HARUS diblokir dgn gate
  const t = Date.UTC(2026, 8, 24, 12, 55, 0);
  const positions = [pos("3188377", MEME, CORE, "closed", t)];
  const ledger = [led("3188377", "deposit", 200)];
  const v = reentryBlock({ meme: MEME, nowMs: t + 5 * 60_000, positions, ledger, cooldownHours: 24, lossThresholdUsd: 100 });
  ok(v.blocked, "replay Agrippa: re-entry 5 menit pasca -200 → diblokir");
}

// --- dead-range (alarm range mati) ---
{
  const now = Date.UTC(2026, 10, 2, 12, 0, 0);
  const H = 3_600_000;
  const mk = (tokenId: string, openedAgoH: number, feeUsd: number) => ({
    tokenId, openedAtMs: now - openedAgoH * H, feeUsd,
  });
  const dead = deadRangeScan(now, [mk("A", 80, 0), mk("B", 80, 5.5), mk("C", 10, 0), mk("D", 73, 0.99)], 72);
  ok(dead.length === 2 && dead.some((x) => x.tokenId === "A") && dead.some((x) => x.tokenId === "D"),
    "dead-range: A(80h,fee0) & D(73h,fee0.99) mati; B(fee 5.5) & C(umur 10h) tidak");
  ok(deadRangeScan(now, [mk("A", 80, 0)], 0).length === 0, "deadHours=0 → alarm OFF");
  const v = deadRange(now, mk("E", 72.5, 1.0), 72);
  ok(!v.dead, "fee tepat $1 (bukan <$1) → tidak mati");
}

// ── daily stop override TG (dailyLossStopUsdResolved) ──
{
  process.env.CF_DAILY_LOSS_STOP_USD = "300";
  ok(dailyLossStopUsdResolved(null) === 300, "override null → ikut env 300");
  ok(dailyLossStopUsdResolved(undefined) === 300, "override undefined → ikut env");
  ok(dailyLossStopUsdResolved(150) === 150, "override 150 menimpa env");
  ok(dailyLossStopUsdResolved(0) === 0, "override 0 = OFF eksplisit (menimpa env on)");
  ok(dailyLossStopUsdResolved(50) === 50, "override 50");
  process.env.CF_DAILY_LOSS_STOP_USD = "0";
  ok(dailyLossStopUsdResolved(null) === 0, "env off + tanpa override → off");
  ok(dailyLossStopUsdResolved(300) === 300, "env off + override 300 → on via TG");
  delete process.env.CF_DAILY_LOSS_STOP_USD;
  ok(dailyLossStopUsdResolved(NaN as unknown as number) === 0, "override NaN → env (default 0)");
}


console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
