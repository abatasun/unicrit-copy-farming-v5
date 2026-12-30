// Tes unit rebalanceAdvisor (PURE, tanpa RPC / env).
// Semantik sideRangePct mengikuti sideRangePercent() copyFarm: s = jarak TEPi
// TERJAUH ke harga (negatif = tepi bawah di bawah harga; positif = range di
// atas harga, s merujuk tepi atas). Geometri VALID penting: utk w=30, "range
// penuh di atas harga" butuh s ≥ w/(1−w) ≈ 42,9 — s=+5 berarti harga DI DALAM
// range (mustahil dari sideRangePercent → util null itu perilaku benar).
// Jalankan: ./node_modules/.bin/tsx scripts/rebalance-advisor.test.mts
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  decideRebalance,
  defaultRebalanceBase,
  logRebalanceShadow,
  rangeUtilization,
  rebalanceShadowPath,
  type RebalancePlanInput,
  type RebalanceShadowRow,
} from '../src/bot/rebalanceAdvisor.js';

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

// s=-16.33, w=30 → pLo=0.8367, pHi=1.1953 → util bid = ln(pHi)/ln(pHi/pLo) ≈ 0.500
const MID = -16.33;
// s=-3, w=30 → pLo=0.97, pHi=1.3857 → util bid ≈ 0.915 (harga dekat tepi bawah)
const NEAR_BOTTOM = -3;

const base: RebalancePlanInput = {
  side: 'bid',
  sideRangePct: MID,
  widthPercent: 30,
  liveYieldPct: 20,
  cumYieldPct: 5,
  feePct: 0.2,
  ageHours: 3,
  priceChangeH1: 1,
  priceChangeH24: 5,
  volume24hUsd: 200_000,
  tvlUsd: 100_000,
  currentIlPct: 0,
};

// --- rangeUtilization: geometri 3 kasus × 2 sisi ---
// bid untouched: seluruh range di bawah (pHi ≤ 1)
ok(rangeUtilization('bid', -45, 30) === 0, 'bid s=-45 (pHi≈0.93<1) untouched → 0');
ok(rangeUtilization('bid', -30, 30) === 0, 'bid s=-30 (pHi=1 tepat) untouched → 0');
// bid in-range
ok((rangeUtilization('bid', NEAR_BOTTOM, 30) ?? 0) > 0 && (rangeUtilization('bid', NEAR_BOTTOM, 30) ?? 0) < 1, 'bid s=-3 in-range → 0<util<1');
ok(Math.abs((rangeUtilization('bid', MID, 30) ?? 0) - 0.5) < 0.02, 'bid s=-16.33 tengah geometris ≈ 0.5 (log-space)');
// bid converted: range penuh di atas harga (utk w=30 butuh s ≥ 42.86)
ok(rangeUtilization('bid', 50, 30) === 1, 'bid s=+50 (range lolos jatuh, valid) → 1');
ok(rangeUtilization('bid', 5, 30) === null, 'bid s=+5 (mustahil utk w=30: harga di dalam) → null');
// ask mirror
ok(rangeUtilization('ask', 50, 30) === 0, 'ask s=+50 (range jual di atas, belum sentuh) → 0');
ok(rangeUtilization('ask', -45, 30) === 1, 'ask s=-45 (harga jatuh tembus range jual) → 1');
ok((rangeUtilization('ask', MID, 30) ?? 0) > 0 && (rangeUtilization('ask', MID, 30) ?? 0) < 1, 'ask s=-16.33 in-range → 0<util<1');
// invalid
ok(rangeUtilization('bid', NaN, 30) === null, 'NaN → null');
ok(rangeUtilization('bid', -10, 0) === null, 'width 0 → null');
ok(rangeUtilization('bid', -10, 120) === null, 'width ≥100 → null');

// --- HOLD: semua indikator sehat (bid in-range util 0.5) ---
{
  const r = decideRebalance(base);
  ok(r.action === 'HOLD' && r.trigger === 'none', 'sehat in-range → HOLD/none');
  ok(r.utilization !== null && Math.abs(r.utilization - 0.5) < 0.02, 'HOLD util ≈ 0.5');
}

// --- EXIT: pool deterioration (vol/TVL rendah) ---
{
  const r = decideRebalance({ ...base, volume24hUsd: 10_000, tvlUsd: 100_000 });
  ok(r.action === 'EXIT' && r.trigger === 'pool-deterioration', 'vol/TVL 0.1x → EXIT/pool-deterioration');
}

// --- EXIT: sleepy-cut ---
{
  const r = decideRebalance({ ...base, ageHours: 8, cumYieldPct: 0.3 });
  ok(r.action === 'EXIT' && r.trigger === 'fee-efficiency', 'umur 8j + yield 0.3%/dep-hari → EXIT/sleepy');
}

// --- SHIFT: bid terkonversi penuh (harga lolos seluruh range, geometri valid) ---
{
  const r = decideRebalance({ ...base, sideRangePct: 50 });
  ok(r.action === 'SHIFT' && r.trigger === 'price-deviation', 'bid s=+50 → SHIFT/konversi penuh');
}

// --- SHIFT: ask terkonversi penuh (harga jatuh menembus range jual) ---
{
  const r = decideRebalance({ ...base, side: 'ask', sideRangePct: -45 });
  ok(r.action === 'SHIFT' && r.trigger === 'price-deviation', 'ask s=-45 → SHIFT/konversi penuh');
}

// --- ask untouched (util ~6%): bukan pemicu ---
{
  const r = decideRebalance({ ...base, side: 'ask', sideRangePct: 40 });
  ok(r.action === 'HOLD', 'ask s=+40 hampir tak tersentuh → HOLD');
}

// --- REPOSITION: IL risk ---
{
  const r = decideRebalance({ ...base, currentIlPct: 15 });
  ok(r.action === 'REPOSITION' && r.trigger === 'il-risk', 'IL 15% ≥ 12% → REPOSITION/il-risk');
}

// --- SHIFT: util ≥85% + dump tajam ---
{
  const r = decideRebalance({ ...base, sideRangePct: NEAR_BOTTOM, priceChangeH1: -12 });
  ok(r.action === 'SHIFT' && r.trigger === 'price-deviation', 'util ~91% + dump 1j -12% → SHIFT');
}

// --- REPOSITION: util ≥85% tanpa dump, umur cukup ---
{
  const r = decideRebalance({ ...base, sideRangePct: NEAR_BOTTOM, priceChangeH1: -2 });
  ok(r.action === 'REPOSITION' && r.trigger === 'range-utilization', 'util ~91% tanpa dump → REPOSITION');
}

// --- HOLD: util tinggi tapi terlalu muda ---
{
  const r = decideRebalance({ ...base, sideRangePct: NEAR_BOTTOM, priceChangeH1: -2, ageHours: 0.5 });
  ok(r.action === 'HOLD' && r.trigger === 'range-utilization', 'util ~91% tapi umur 0.5j → HOLD/monitor');
}

// --- HOLD: gerakan tajam tapi util rendah ---
{
  const r = decideRebalance({ ...base, priceChangeH1: 15 });
  ok(r.action === 'HOLD' && r.trigger === 'price-deviation' && r.reason.includes('jangan chase'), 'pump 15% util 0.5 → HOLD jangan chase');
}

// --- NetBenefit: hanya tindakan pemindah modal yang punya nilai ---
{
  const a = decideRebalance({ ...base, sideRangePct: 50 });
  const h = decideRebalance(base);
  ok(a.netBenefitPct !== null && h.netBenefitPct === null, 'netBenefit ada untuk SHIFT, null untuk HOLD');
  ok(a.estCostPct > 0, 'biaya rebalance positif');
}

// --- Data kurang tidak meledak ---
{
  const r = decideRebalance({
    ...base,
    volume24hUsd: null, tvlUsd: null, priceChangeH1: null,
    priceChangeH24: null, ageHours: null, currentIlPct: null,
  });
  ok(r.action === 'HOLD', 'semua data opsional null → HOLD (tanpa throw)');
}

// --- Default base masuk akal ---
{
  const d = defaultRebalanceBase();
  ok(d.utilizationTrigger === 0.85, 'default util trigger 85% (ChatGPT)');
  ok(d.cooldownHours >= 1 && d.minAgeHours >= 1, 'default cooldown/min age ≥ 1 jam (anti over-rebalance)');
}

// --- Shadow log: append JSONL + dedupe per-unit (regresi bug rename-timpa) ---
{
  const prevCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebal-shadow-'));
  process.chdir(tmpDir); // DIR/FILE di-resolve saat panggilan → sandbox per test
  try {
    const mk = (unit: string, action: string): RebalanceShadowRow => ({
      ts: 1_800_000_000_000,
      unitKey: unit,
      chainId: 4663,
      tokenId: unit,
      poolAddress: '0xabc',
      symbol: 'T',
      side: 'bid',
      mode: 'shadow',
      sideRangePct: -10,
      widthPercent: 30,
      inRange: false,
      ageHours: 2,
      liveYieldPct: null,
      cumYieldPct: null,
      feePct: 0,
      currentIlPct: null,
      priceChangeH1: null,
      priceChangeH24: null,
      volume24hUsd: null,
      tvlUsd: null,
      action,
      trigger: action === 'HOLD' ? 'none' : 'test',
      reason: 'test',
      priority: 9,
      utilization: 0,
      estCostPct: 1,
      netBenefitPct: null,
      positionValueUsd: null,
    });
    logRebalanceShadow(mk('u1', 'HOLD'));
    logRebalanceShadow(mk('u2', 'HOLD')); // unit beda, menit sama → HARUS tercatat
    logRebalanceShadow(mk('u1', 'HOLD')); // duplikat menit sama → skip
    logRebalanceShadow({ ...mk('u1', 'HOLD'), ts: 1_800_000_060_000 }); // menit beda → tercatat
    logRebalanceShadow(mk('u1', 'EXIT')); // action beda → tercatat
    const lines = fs.readFileSync(rebalanceShadowPath(), 'utf8').trim().split('\n');
    ok(lines.length === 4, `shadow log 4 baris (u2 ikut tercatat, duplikat skip) — dapat ${lines.length}`);
    const last = JSON.parse(lines[lines.length - 1]!);
    ok(last.action === 'EXIT', 'baris terakhir EXIT (append berurutan utuh)');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
