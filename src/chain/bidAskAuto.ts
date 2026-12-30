/**
 * Manual Bid-Ask "Auto" rule-based mode selector.
 *
 * Pure (no RPC / no env): the caller supplies live pool metrics already loaded for the
 * mint preview. The rule is intentionally conservative — Split has to swap part of the
 * deposit through the same pool before minting, so it only wins when the pool is deep,
 * active and cheap enough to absorb that entry swap. Otherwise default to OOR Ladder
 * (single-side, no swap).
 */
import { computeDualRange, dualValueShares, splitInRangeLegs } from './ticks.js';

export const AUTO_BIDASK_LIMITS = {
  /** Minimum pool TVL before a 2-leg Split is considered. */
  minTvlUsd: 25_000,
  /** Minimum 24h DEX volume before Split is considered. */
  minVolume24hUsd: 20_000,
  /** 24h volume / TVL must be at least this for fee accrual to be meaningful. */
  minVolumeToTvl: 0.5,
  /** Pool fee tier (percent) above which Split's mandatory swap is too expensive. */
  maxFeePct: 1.0,
  /** Value of the split's mandatory entry swap as % of pool TVL. */
  maxSwapValuePctTvl: 2.0,
  /** Estimated fee paid on the mandatory split swap, as % of the whole deposit. */
  maxSwapFeeDragPct: 1.25,
} as const;

export type BidAskAutoInput = {
  /** Pool fee in hundredths of a bip (46860 = 4.686%). */
  fee: number;
  /** Pool TVL in USD from the listed pool. */
  tvlUsd: number;
  /** 24h volume in USD, if available. Missing/0 is treated conservatively. */
  volume24hUsd?: number | null;
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  depositIsToken0: boolean;
  depositIsNative: boolean;
  currency0IsZero: boolean;
  currency1IsZero: boolean;
  /** USD value of the whole deposit at preview time. */
  amountValueUsd: number;
};

export type BidAskAutoDecision = {
  mode: 'split' | 'ladder';
  /** Human-readable reason, ready for the confirm preview. */
  reason: string;
  /** Fraction of deposit value the other Split leg would need (0..1). */
  otherShare: number;
  /** USD value of the mandatory split swap (0 when unknown/native). */
  swapValueUsd: number;
  /** Fee on the mandatory split swap as % of whole deposit. */
  feeDragPct: number;
};

const fmtUsd = (n: number): string =>
  !Number.isFinite(n) || n <= 0
    ? '$0'
    : n >= 1_000
      ? `$${(n / 1_000).toFixed(1)}k`
      : `$${n.toFixed(0)}`;

const safe = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function decideManualBidAskAuto(input: BidAskAutoInput): BidAskAutoDecision {
  const tvl = safe(input.tvlUsd);
  const feePct = safe(input.fee) / 10_000;
  const otherShareBase = { otherShare: 0, swapValueUsd: 0, feeDragPct: 0 };

  if (
    input.depositIsNative ||
    input.currency0IsZero ||
    input.currency1IsZero
  ) {
    return {
      mode: 'ladder',
      reason: 'pool/deposit native — Split butuh pool ERC20/ERC20',
      ...otherShareBase,
    };
  }

  let range: ReturnType<typeof computeDualRange>;
  try {
    range = computeDualRange({
      currentTick: input.currentTick,
      tickSpacing: input.tickSpacing,
      widthPercent: input.widthPercent,
    });
    splitInRangeLegs({
      currentTick: input.currentTick,
      tickSpacing: input.tickSpacing,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
    });
  } catch (e) {
    return {
      mode: 'ladder',
      reason: `Split tidak bisa dibentuk (${e instanceof Error ? e.message : String(e)}); pakai OOR Ladder`,
      ...otherShareBase,
    };
  }

  const shares = dualValueShares({
    currentTick: input.currentTick,
    tickLower: range.tickLower,
    tickUpper: range.tickUpper,
  });
  const otherShare = Math.min(
    1,
    Math.max(0, input.depositIsToken0 ? shares.token1Frac : shares.token0Frac),
  );
  const amountUsd = safe(input.amountValueUsd);
  const swapValueUsd = amountUsd * otherShare;
  const feeDragPct = feePct * otherShare;
  const swapValuePctTvl = tvl > 0 ? (swapValueUsd / tvl) * 100 : Number.POSITIVE_INFINITY;
  const vol = input.volume24hUsd == null ? 0 : safe(input.volume24hUsd);

  const reasons: string[] = [];
  if (feePct > AUTO_BIDASK_LIMITS.maxFeePct) {
    reasons.push(`fee pool ${feePct.toFixed(2)}% > ${AUTO_BIDASK_LIMITS.maxFeePct.toFixed(2)}%`);
  }
  if (tvl < AUTO_BIDASK_LIMITS.minTvlUsd) {
    reasons.push(`TVL ${fmtUsd(tvl)} < ${fmtUsd(AUTO_BIDASK_LIMITS.minTvlUsd)}`);
  }
  if (vol < AUTO_BIDASK_LIMITS.minVolume24hUsd) {
    reasons.push(
      `vol 24j pool ${fmtUsd(vol)} < ${fmtUsd(AUTO_BIDASK_LIMITS.minVolume24hUsd)} atau tidak tersedia`,
    );
  } else if (tvl > 0 && vol / tvl < AUTO_BIDASK_LIMITS.minVolumeToTvl) {
    reasons.push(`vol/TVL ${(vol / tvl).toFixed(2)}x < ${AUTO_BIDASK_LIMITS.minVolumeToTvl.toFixed(2)}x`);
  }
  if (swapValuePctTvl > AUTO_BIDASK_LIMITS.maxSwapValuePctTvl) {
    reasons.push(
      `swap ${(otherShare * 100).toFixed(0)}% ≈ ${tvl > 0 ? `${swapValuePctTvl.toFixed(1)}% TVL` : 'TVL 0'} > ${AUTO_BIDASK_LIMITS.maxSwapValuePctTvl.toFixed(1)}% TVL`,
    );
  }
  if (feeDragPct > AUTO_BIDASK_LIMITS.maxSwapFeeDragPct) {
    reasons.push(
      `fee drag swap ${feeDragPct.toFixed(2)}% > ${AUTO_BIDASK_LIMITS.maxSwapFeeDragPct.toFixed(2)}%`,
    );
  }

  if (reasons.length === 0) {
    return {
      mode: 'split',
      reason:
        `pool likuid: fee ${feePct.toFixed(2)}%, TVL ${fmtUsd(tvl)}, vol24j ${fmtUsd(vol)}, ` +
        `swap ${(otherShare * 100).toFixed(0)}% deposit ≈ ${swapValuePctTvl.toFixed(1)}% TVL / fee drag ${feeDragPct.toFixed(2)}%`,
      otherShare,
      swapValueUsd,
      feeDragPct,
    };
  }

  return {
    mode: 'ladder',
    reason: reasons.slice(0, 3).join('; '),
    otherShare,
    swapValueUsd,
    feeDragPct,
  };
}
