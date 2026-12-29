// Gate #3 — feeTvl 30-45% filter (PURE, offline). Audit 02/11 probe 9-13:
// pool fee/TVL 24h di rentang menengah saat entry = fill-bait (23,6% fill vs 7,2% baseline,
// −$19,3/pos vs −$5,3; replay kausal +$1.388, Okt murni −$2,3 ≈ nol).
// Env: CF_FEE_TVL_SKIP_LO (default 30), CF_FEE_TVL_SKIP_HI (default 45). 0/absen LO = off.

export function feeTvlSkipBounds(): [number, number] {
  const lo = Number(process.env.CF_FEE_TVL_SKIP_LO);
  const hi = Number(process.env.CF_FEE_TVL_SKIP_HI);
  const loV = Number.isFinite(lo) && lo > 0 ? lo : 30;
  const hiV = Number.isFinite(hi) && hi > loV ? hi : 45;
  return [loV, hiV];
}

/**
 * Skip reason bila feeTvl pool (GMGN, % per 24h) jatuh di zona [lo, hi).
 * feeTvl hilang (null/undefined/NaN) → TIDAK memblokir (fail-open — beda filosofi
 * dgn gerbang keamanan token yang fail-closed: ini filter profitabilitas, bukan keamanan).
 */
export function feeTvlSkipReason(feeTvlPct: number | null | undefined): string | undefined {
  if (feeTvlPct == null || !Number.isFinite(feeTvlPct)) return undefined;
  const [lo, hi] = feeTvlSkipBounds();
  if (feeTvlPct >= lo && feeTvlPct < hi) {
    return `pool fee/TVL 24h ${feeTvlPct.toFixed(1)}% di zona skip ${lo}-${hi}% (fill-bait, audit 02/11: −$19/pos vs −$5 luar zona)`;
  }
  return undefined;
}
