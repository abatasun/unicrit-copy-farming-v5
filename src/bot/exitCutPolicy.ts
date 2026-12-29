/**
 * Dua aturan exit lanjutan hasil analisis 108 posisi non-whale operator (2026-10-15).
 *
 * 1. HOT-CUT  — refleks terbaik operator: pool SANGAT panas (fee-yield >= 30%/dep-hari),
 *    fee sudah >= 0,4% deposit, umur < 4 jam → cut cepat, panen jendela panas.
 *    Data: n=20, net +7,24% (train +12,7% / test +2,7% — stabil OOS).
 *
 * 2. SLEEPY-CUT — pool sepi: umur >= 6 jam, yield kumulatif < 0,5%/dep-hari → cut,
 *    bebaskan modal. Data: n=6, net +0,16% (menganggur hampir tanpa hasil).
 *
 * Yield diukur LIVE (delta fee antar interval pengukuran), bukan dari asumsi token.
 * Keduanya murni (tanpa I/O), default OFF, hanya dipanggil utk posisi copy-farm.
 */

export type CutBase = {
  enabled: boolean;
  /** HOT-CUT: ambang fee-yield live %/dep-hari */
  hotYieldPct: number;
  /** HOT-CUT: fee minimum % deposit sebelum hot-cut boleh */
  hotMinFeePct: number;
  /** HOT-CUT: umur maksimum jam */
  hotMaxHours: number;
  /** SLEEPY-CUT: umur minimum jam */
  sleepyMinHours: number;
  /** SLEEPY-CUT: yield kumulatif %/dep-hari di bawah ini = sepi */
  sleepyYieldPct: number;
};

export type CutInputs = {
  /** yield LIVE sejak pengukuran sebelumnya, %/dep-hari */
  liveYieldPct: number | null;
  /** yield kumulatif sejak posisi dibuka, %/dep-hari */
  cumYieldPct: number | null;
  /** fee kumulatif % deposit */
  feePct: number;
  /** umur jam */
  ageHours: number | null;
};

export type CutResult = {
  fire: boolean;
  reason: 'hot' | 'sleepy' | null;
  detail: string | null;
};

export function defaultCutBase(): CutBase {
  return {
    enabled: false,
    hotYieldPct: 30,
    hotMinFeePct: 0.4,
    hotMaxHours: 4,
    sleepyMinHours: 6,
    sleepyYieldPct: 0.5,
  };
}

function num(v: number | null | undefined): boolean {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * HOT-CUT: butuh yield LIVE (bukan kumulatif — jendela panas terdeteksi sekarang),
 * fee minimum supaya gas/exit tidak memakan hasil, dan umur muda.
 */
export function hotCutDecision(base: CutBase, x: CutInputs): CutResult {
  const none: CutResult = { fire: false, reason: null, detail: null };
  if (!base.enabled) return none;
  if (!num(x.liveYieldPct) || !num(x.ageHours)) return none;
  if (x.feePct < base.hotMinFeePct) return none;
  if ((x.ageHours as number) >= base.hotMaxHours) return none;
  if ((x.liveYieldPct as number) < base.hotYieldPct) return none;
  return {
    fire: true,
    reason: 'hot',
    detail: `yield live ${(x.liveYieldPct as number).toFixed(0)}%/dep-h >= ${base.hotYieldPct}, fee ${x.feePct.toFixed(2)}% >= ${base.hotMinFeePct}%, umur ${(x.ageHours as number).toFixed(1)}h < ${base.hotMaxHours}h`,
  };
}

/** SLEEPY-CUT: yield kumulatif rendah setelah tunggu cukup lama → modal menganggur. */
export function sleepyCutDecision(base: CutBase, x: CutInputs): CutResult {
  const none: CutResult = { fire: false, reason: null, detail: null };
  if (!base.enabled) return none;
  if (!num(x.cumYieldPct) || !num(x.ageHours)) return none;
  if ((x.ageHours as number) < base.sleepyMinHours) return none;
  if ((x.cumYieldPct as number) >= base.sleepyYieldPct) return none;
  return {
    fire: true,
    reason: 'sleepy',
    detail: `yield kumulatif ${(x.cumYieldPct as number).toFixed(2)}%/dep-h < ${base.sleepyYieldPct} setelah ${(x.ageHours as number).toFixed(1)}h`,
  };
}

/**
 * Env utk keduanya: CF_HOT_CUT=on, CF_HOT_CUT_YIELD=30, CF_HOT_CUT_MIN_FEE=0.4,
 * CF_HOT_CUT_MAX_H=4, CF_SLEEPY_CUT=on, CF_SLEEPY_CUT_MIN_H=6, CF_SLEEPY_CUT_YIELD=0.5.
 * SHADOW: CF_EXIT_SHADOW=on → watcher hanya LOG keputusan, tidak menutup posisi.
 */
export function cutBaseFromEnv(env: NodeJS.ProcessEnv): CutBase {
  const on = (k: string) => {
    const v = String(env[k] ?? '').trim().toLowerCase();
    return v === 'on' || v === '1' || v === 'true';
  };
  const n = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  const d = defaultCutBase();
  return {
    enabled: on('CF_HOT_CUT') || on('CF_SLEEPY_CUT'),
    hotYieldPct: n('CF_HOT_CUT_YIELD', d.hotYieldPct),
    hotMinFeePct: n('CF_HOT_CUT_MIN_FEE', d.hotMinFeePct),
    hotMaxHours: n('CF_HOT_CUT_MAX_H', d.hotMaxHours),
    sleepyMinHours: n('CF_SLEEPY_CUT_MIN_H', d.sleepyMinHours),
    sleepyYieldPct: n('CF_SLEEPY_CUT_YIELD', d.sleepyYieldPct),
  };
}

/** Utuk pengukuran yield live: %/dep-hari dari delta fee USD antar pengukuran. */
export function liveYieldPct(
  deltaFeeUsd: number,
  depositsUsd: number,
  deltaMs: number,
): number | null {
  if (!(depositsUsd > 0) || !(deltaMs > 0)) return null;
  if (!Number.isFinite(deltaFeeUsd) || deltaFeeUsd < 0) return null;
  // %/dep-hari: (deltaFee/dep)*100 dibagi (deltaMs/3.6e6 jam) × 24
  const hours = deltaMs / 3_600_000;
  return ((deltaFeeUsd / depositsUsd) * 100 / hours) * 24;
}

/**
 * Override operator via Telegram (panel /copyfarm). Null = tanpa override → ikut env.
 * `hot`/`sleepy` menimpa saklar masing-masing; shadow menimpa CF_EXIT_SHADOW.
 */
export type CutOverride = {
  hot?: boolean | null;
  sleepy?: boolean | null;
  shadow?: boolean | null;
} | null | undefined;

/**
 * Base efektif = env lalu ditimpa override TG per-field. enabled kembali sebagai
 * (hot || sleepy) setelah override — watcher menilai per keputusan, bukan per proses.
 */
export function cutBaseResolved(env: NodeJS.ProcessEnv, ovr: CutOverride): CutBase {
  const base = cutBaseFromEnv(env);
  if (!ovr) return base;
  const hot = typeof ovr.hot === 'boolean' ? ovr.hot : on(env, 'CF_HOT_CUT');
  const sleepy = typeof ovr.sleepy === 'boolean' ? ovr.sleepy : on(env, 'CF_SLEEPY_CUT');
  return { ...base, enabled: hot || sleepy };
}

/** env switch helper: 'on'/'1'/'true' → true; selain itu false. */
function on(env: NodeJS.ProcessEnv, k: string): boolean {
  const v = String(env[k] ?? '').trim().toLowerCase();
  return v === 'on' || v === '1' || v === 'true';
}
