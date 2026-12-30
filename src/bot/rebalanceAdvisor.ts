/**
 * rebalanceAdvisor.ts — SHADOW rebalance advisor (read-only, paper Fase 1).
 *
 * Latar (30/12, diskusi operator): konsep "Intelligent Dynamic LP Rebalancing
 * Engine" (arsip ChatGPT + referensi edwin-finance/meteora-liquidity-rebalancer)
 * dipetakan ke repo ini. Fondasi sudah ada (rangeAdvisor, ilCalculator,
 * exitCutPolicy, flip) — yang belum ada adalah LOOP KEPUTUSAN rebalance per
 * posisi open. Fase 1 = shadow: log rencana REBALANCE_PLAN per posisi open,
 * TANPA eksekusi apa pun. Aktivasi live butuh studi n≥30 dulu (aturan rumah:
 * gate baru wajib uji OOS split-waktu sebelum dipakai memutuskan).
 *
 * Keputusan = satu dari enam: HOLD / TIGHTEN / SHIFT / INVENTORY / REPOSITION /
 * EXIT, sesuai prioritas ChatGPT: emergency > pool safety > IL/inventory >
 * fee efficiency > range optimization — digabung aturan rumah yang sudah
 * terbukti (exitCutPolicy hot/sleepy, IL kalkulator 29/12).
 *
 * SEMANTIK GEOMETRI (harus konsisten sideRangePercent() di copyFarm.ts):
 *   s = sideRangePct = jarak TEPi TERJAUH ke harga sekarang, % harga meme.
 *   Tepi terjauh dipilih library: kalau tepi bawah DI BAWAH harga → s negatif
 *   dan merujuk tepi BAWAH; kalau seluruh range DI ATAS harga → s positif dan
 *   merujuk tepi ATAS. Implikasi:
 *     s > 0  : seluruh range di atas harga.
 *              bid = harga sudah JATUH menembus range (konversi penuh quote→meme)
 *              ask = belum tersentuh (menunggu pump masuk range jual)
 *     s ≤ 0, pHi = (1+s/100)/(1−w/100) ≤ 1 : seluruh range di bawah harga.
 *              bid = belum tersentuh (menunggu dump)
 *              ask = harga sudah JATUH menembus range jual (konversi penuh)
 *     s ≤ 0, pHi > 1 : harga DI DALAM [pLo, pHi].
 *              bid: util = kemajuan turun  = ln(pHi/1)/ln(pHi/pLo)
 *              ask: util = kemajuan naik   = ln(1/pLo)/ln(pHi/pLo)
 *   (Harga dinormalisasi 1 = harga sekarang; rasio edge tak bergantung basis.)
 *
 * Prinsip (pola advisorShadowLog.ts / tpslVolShadow.ts):
 *   - Modul keputusan PURE (tanpa I/O) → bisa diuji deterministik.
 *   - Log JSONL append-atomic, dedupe per (unit, menit, plan), fail-open.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type RebalanceAction =
  | 'HOLD'
  | 'TIGHTEN'
  | 'SHIFT'
  | 'INVENTORY'
  | 'REPOSITION'
  | 'EXIT';

export type RebalanceTrigger =
  | 'none'
  | 'price-deviation'
  | 'range-utilization'
  | 'il-risk'
  | 'fee-efficiency'
  | 'pool-deterioration';

export type RebalancePlanInput = {
  /** Sisi posisi dari ledger: bid (deposit quote) atau ask (deposit meme). */
  side: 'bid' | 'ask';
  /** Jarak tepi terjauh ke harga, % (sideRangePercent — orientation-correct). */
  sideRangePct: number;
  /** Lebar range % (widthPercentFromTicks). */
  widthPercent: number;
  /** Yield live sejak pengukuran sebelumnya, %/dep-hari (null = belum ada). */
  liveYieldPct: number | null;
  /** Yield kumulatif %/dep-hari sejak posisi dibuka (null = belum ada). */
  cumYieldPct: number | null;
  /** Fee kumulatif % deposit. */
  feePct: number;
  /** Umur posisi jam (null = tak diketahui). */
  ageHours: number | null;
  /** Perubahan harga 1 jam % (DexScreener, null = tak ada data). */
  priceChangeH1: number | null;
  /** Perubahan harga 24 jam % (null = tak ada data). */
  priceChangeH24: number | null;
  /** Volume 24 jam pool USD (null = tak ada data). */
  volume24hUsd: number | null;
  /** TVL pool USD (null = tak ada data). */
  tvlUsd: number | null;
  /** IL saat ini % deposit (dari ilCalculator; null = n/a, mis. ask-side). */
  currentIlPct: number | null;
  /** Konfigurasi ambang (default dari defaultRebalanceBase()). */
  base?: Partial<RebalanceBase>;
};

export type RebalanceBase = {
  /** Utilisasi range: kemajuan konversi harga menembus range (0–1). */
  utilizationTrigger: number;
  /** IL % deposit di atas ini = risiko material. */
  ilRiskPct: number;
  /** priceChange h1 % absolut di atas ini = harga bergerak tajam. */
  sharpMoveH1Pct: number;
  /** Volume/TVL minimum agar pool dianggap hidup. */
  minVolumeToTvl: number;
  /** Umur jam minimum sebelum rebalance non-darurat dipertimbangkan. */
  minAgeHours: number;
  /** cooldown jam antar rencana non-HOLD (anti over-rebalance). */
  cooldownHours: number;
  /** Ambang sleepy-cut (%/dep-hari kumulatif). */
  sleepyYieldPct: number;
  /** Umur jam minimum sleepy-cut. */
  sleepyMinHours: number;
};

export type RebalancePlan = {
  action: RebalanceAction;
  trigger: RebalanceTrigger;
  /** Alasan ringkas (satu baris, bahasa Indonesia). */
  reason: string;
  /** Prioritas pemicu: 0 HOLD .. 4 darurat. */
  priority: number;
  /** Kemajuan konversi arah sisi, 0–1 (null = geometri tak termodel). */
  utilization: number | null;
  /** Perkiraan biaya rebalance % nilai posisi (swap+burn+mint round-trip). */
  estCostPct: number;
  /** Floor NetBenefit % = −biaya (benefit fee diisi eval harian dari jurnal). */
  netBenefitPct: number | null;
};

/** Default konservatif — jangan di-tuning tanpa studi. */
export function defaultRebalanceBase(): RebalanceBase {
  return {
    utilizationTrigger: 0.85,
    ilRiskPct: 12,
    sharpMoveH1Pct: 10,
    minVolumeToTvl: 0.2,
    minAgeHours: 1,
    cooldownHours: 4,
    sleepyYieldPct: 0.5,
    sleepyMinHours: 6,
  };
}

/** Estimasi biaya rebalance % nilai posisi: burn+swap+mint round-trip. */
export const REBALANCE_COST_PCT = 1.0; // kasar konservatif — kalibrasi dari jurnal belakangan

/**
 * Kemajuan konversi harga menembus range (0–1) per sisi. null = geometri tak
 * konsisten (data aneh — balik null, bukan 0 palsu). Semantik lengkap di
 * doc header.
 */
export function rangeUtilization(
  side: 'bid' | 'ask',
  sideRangePct: number,
  widthPercent: number,
): number | null {
  if (!Number.isFinite(sideRangePct) || !Number.isFinite(widthPercent)) return null;
  if (widthPercent <= 0 || widthPercent >= 100) return null;
  const wf = widthPercent / 100;
  const s = sideRangePct;

  if (s > 0) {
    // Tepi terjauh = tepi ATAS; seluruh range di atas harga.
    const pHi = 1 + s / 100;
    const pLo = pHi * (1 - wf);
    if (!(pLo >= 1)) return null; // mustahil: berarti harga di dalam range → s harusnya negatif
    // bid: harga pernah jatuh menembus range → konversi penuh. ask: menunggu.
    return side === 'bid' ? 1 : 0;
  }

  // s ≤ 0: tepi bawah di bawah harga. pLo = tepi bawah (harga=1).
  const pLo = 1 + s / 100;
  if (!(pLo > 0)) return null;
  const pHi = pLo / (1 - wf);
  if (!(pHi > pLo)) return null;
  if (pHi <= 1) {
    // Seluruh range di bawah harga: bid menunggu, ask sudah ditembus jatuh.
    return side === 'bid' ? 0 : 1;
  }
  // Harga di dalam [pLo, pHi] (1 ∈ (pLo, pHi)).
  const denom = Math.log(pHi / pLo);
  if (!(denom > 0)) return null;
  const u =
    side === 'bid'
      ? Math.log(pHi / 1) / denom // kemajuan turun dari tepi atas
      : Math.log(1 / pLo) / denom; // kemajuan naik dari tepi bawah
  if (!Number.isFinite(u)) return null;
  return Math.min(1, Math.max(0, u));
}

/**
 * Mesin keputusan PURE. Satu tindakan, prioritas ChatGPT + aturan rumah:
 *   EXIT (pool mati / sleepy) > SHIFT (deviasi penuh / util+dumper) >
 *   REPOSITION (IL / util tinggi) > HOLD monitor. INVENTORY tidak dipakai di
 *   lane single-sided (tidak ada pasangan 50/50 yang perlu diseimbangkan).
 */
export function decideRebalance(inp: RebalancePlanInput): RebalancePlan {
  const base = { ...defaultRebalanceBase(), ...(inp.base ?? {}) };
  const util = rangeUtilization(inp.side, inp.sideRangePct, inp.widthPercent);
  const costPct = REBALANCE_COST_PCT;

  const vToT =
    inp.volume24hUsd != null && inp.tvlUsd != null && inp.tvlUsd > 0
      ? inp.volume24hUsd / inp.tvlUsd
      : null;
  const h1 = inp.priceChangeH1;
  const age = inp.ageHours;

  // ---- 1) EXIT: pool mati (deterioration) atau sleepy-cut (fee efficiency) ----
  if (vToT != null && vToT < base.minVolumeToTvl) {
    return plan('EXIT', 'pool-deterioration', `vol/TVL ${vToT.toFixed(2)}x < ${base.minVolumeToTvl}x — pool sepi`, 4, util, costPct);
  }
  if (
    inp.cumYieldPct != null && age != null &&
    age >= base.sleepyMinHours && inp.cumYieldPct < base.sleepyYieldPct
  ) {
    return plan('EXIT', 'fee-efficiency', `yield kum ${inp.cumYieldPct.toFixed(2)}%/dep-hari < ${base.sleepyYieldPct} (umur ${age.toFixed(1)}j) — sleepy`, 3, util, costPct);
  }

  // ---- 2) Deviasi penuh: sisi sudah terkonversi seluruhnya ----
  //   bid: harga jatuh menembus range → deposit jadi meme penuh → SHIFT.
  //   ask: harga jatuh menembus range jual → meme sudah jadi quote penuh → SHIFT.
  // (ask untouched s>0 / bid untouched pHi≤1 → bukan pemicu.)
  const s = inp.sideRangePct;
  const fullyConverted =
    (inp.side === 'bid' && s > 0) ||
    (inp.side === 'ask' && s <= 0 && util === 1);
  if (fullyConverted) {
    return plan('SHIFT', 'price-deviation', `${inp.side === 'bid' ? 'harga lolos tepi bawah' : 'harga lolos tepi atas range jual'} (s ${s.toFixed(1)}%, lebar ${inp.widthPercent}%) — konversi penuh`, 3, util, costPct);
  }

  // ---- 3) IL risk: kehilangan vs menahan quote melewati ambang ----
  if (inp.currentIlPct != null && inp.currentIlPct >= base.ilRiskPct) {
    return plan('REPOSITION', 'il-risk', `IL ${inp.currentIlPct.toFixed(1)}% dep ≥ ${base.ilRiskPct}% — posisi tak lagi efisien`, 3, util, costPct);
  }

  // ---- 4) Range utilization tinggi: konversi hampir penuh ----
  if (util != null && util >= base.utilizationTrigger) {
    const sharpDown = h1 != null && h1 <= -base.sharpMoveH1Pct;
    if (sharpDown) {
      return plan('SHIFT', 'price-deviation', `util ${pct(util)} ≥ ${pct(base.utilizationTrigger)} + dump 1j ${h1!.toFixed(1)}% — ikuti tren`, 2, util, costPct);
    }
    const tooYoung = age != null && age < base.minAgeHours;
    if (!tooYoung) {
      return plan('REPOSITION', 'range-utilization', `util ${pct(util)} ≥ ${pct(base.utilizationTrigger)} — evaluasi re-entry`, 2, util, costPct);
    }
    return plan('HOLD', 'range-utilization', `util ${pct(util)} tapi umur ${age?.toFixed(1)}j < ${base.minAgeHours}j — monitor`, 1, util, costPct);
  }

  // ---- 5) Gerakan tajam 1 jam ----
  if (h1 != null && Math.abs(h1) >= base.sharpMoveH1Pct) {
    // bid + pump: harga menjauh dari range bid di bawah → jangan chase
    // (jurnal 4663: pump ≠ masuk range bid). ask + pump: fill jual berjalan —
    // biarkan. dump tajam dengan util rendah: masih jauh dari tepi → tunggu.
    return plan('HOLD', 'price-deviation', `gerak tajam 1j ${h1 >= 0 ? '+' : ''}${h1.toFixed(1)}% — hold, jangan chase`, 1, util, costPct);
  }

  // ---- 6) Default ----
  return plan('HOLD', 'none', 'semua indikator dalam batas', 0, util, costPct);
}

function plan(
  action: RebalanceAction,
  trigger: RebalanceTrigger,
  reason: string,
  priority: number,
  util: number | null,
  costPct: number,
): RebalancePlan {
  // NetBenefit floor: biaya pasti, ekspektasi fee belum diketahui saat shadow
  // (diisi ulang saat eval harian membandingkan plan vs realized PnL).
  const moving = action === 'SHIFT' || action === 'REPOSITION' || action === 'INVENTORY';
  const netBenefitPct = moving ? -costPct : null;
  return { action, trigger, reason, priority, utilization: util, estCostPct: costPct, netBenefitPct };
}

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

// ---------------------------------------------------------------------------
// Shadow log (JSONL, append-atomic, dedupe menit, fail-open)
// ---------------------------------------------------------------------------

export type RebalanceShadowRow = {
  ts: number; // ms
  unitKey: string; // chain:tokenId
  chainId: number;
  tokenId: string;
  poolAddress: string | null;
  symbol: string | null;
  side: string; // bid | ask
  mode: 'shadow';
  /** --- fitur input --- */
  sideRangePct: number;
  widthPercent: number;
  inRange: boolean;
  ageHours: number | null;
  liveYieldPct: number | null;
  cumYieldPct: number | null;
  feePct: number;
  currentIlPct: number | null;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  volume24hUsd: number | null;
  tvlUsd: number | null;
  /** --- output --- */
  action: RebalanceAction;
  trigger: RebalanceTrigger;
  reason: string;
  priority: number;
  utilization: number | null;
  estCostPct: number;
  netBenefitPct: number | null;
  /** Nilai posisi saat snapshot USD (utk eval counterfactual belakangan) */
  positionValueUsd: number | null;
};

// Path di-resolve LAZY per panggilan: test bisa chdir ke sandbox tanpa
// mencemari data/ asli (resolve saat import akan beku ke cwd proses).
function shadowDir(): string {
  return path.resolve(process.cwd(), 'data', 'rebalance_shadow');
}
function shadowFile(): string {
  return path.join(shadowDir(), 'rebalance_shadow.jsonl');
}
function dedupeFile(): string {
  return path.join(shadowDir(), 'last_row.json');
}

export function rebalanceShadowPath(): string {
  return shadowFile();
}

let writeInFlight = false;

/**
 * Append satu baris shadow. Best-effort: error ditelan (console.warn) dan
 * TIDAK PERNAH menyebar ke pemanggil — watcher tetap jalan normal.
 */
export function logRebalanceShadow(row: RebalanceShadowRow): void {
  try {
    if (writeInFlight) return; // anti interleave
    writeInFlight = true;
    const dir = shadowDir();
    const file = shadowFile();
    const dedupe = dedupeFile();
    fs.mkdirSync(dir, { recursive: true });

    // Dedupe per unitKey: satu baris per (unit, menit, action, trigger).
    // Map persist (bukan last-key global): 21 HOLD berturut-turut pada batch
    // yang sama HARUS semuanya tercatat, bukan cuma yang pertama.
    let seen: Record<string, { m: number; a: string; t: string }> = {};
    try {
      seen = JSON.parse(fs.readFileSync(dedupe, 'utf8')) as typeof seen;
    } catch {
      /* file belum ada */
    }
    const minute = Math.floor(row.ts / 60_000);
    const prev = seen[row.unitKey];
    if (prev && prev.m === minute && prev.a === row.action && prev.t === row.trigger) return;

    // JSONL append langsung (rename menimpa file — BUKAN append).
    fs.appendFileSync(file, JSON.stringify(row) + '\n');

    // Map dedupe di-update atomik (tmp + rename) dan dipangkas (anti bengkak).
    seen[row.unitKey] = { m: minute, a: row.action, t: row.trigger };
    const keys = Object.keys(seen);
    if (keys.length > 5_000) {
      const cut = keys.sort((a, b) => seen[a]!.m - seen[b]!.m).slice(0, 2_500);
      const pruned: typeof seen = {};
      for (const k of cut) pruned[k] = seen[k]!;
      seen = pruned;
    }
    const tmpMap = `${dedupe}.${process.pid}.tmp`;
    fs.writeFileSync(tmpMap, JSON.stringify(seen));
    fs.renameSync(tmpMap, dedupe);
  } catch (e) {
    console.warn('[rebalance-shadow] log gagal (fail-open):', e instanceof Error ? e.message : e);
  } finally {
    writeInFlight = false;
  }
}
