import { nearestUsableTick, TickMath } from './uniswap.js';

/** ~ticks for a given price move: 1.0001^n ≈ ratio → n = ln(ratio)/ln(1.0001) */
export function ticksForPriceRatio(ratio: number): number {
  if (ratio <= 0 || !Number.isFinite(ratio)) throw new Error('invalid price ratio');
  return Math.ceil(Math.abs(Math.log(ratio) / Math.log(1.0001)));
}

function alignDown(tick: number, spacing: number): number {
  return Math.floor(tick / spacing) * spacing;
}

function alignUp(tick: number, spacing: number): number {
  return Math.ceil(tick / spacing) * spacing;
}

/**
 * How far (in raw ticks) to place the near edge from market.
 * - 0 (default): as close as Uniswap allows (adjacent usable tick / on-boundary for token1)
 * - >0: max(1 tick spacing, ~edgeBufferPercent of price), aligned to spacing
 */
export function edgeBufferTicks(tickSpacing: number, edgeBufferPercent = 0): number {
  if (edgeBufferPercent <= 0) return 0;
  const pct = Math.min(Math.max(edgeBufferPercent, 0.01), 50);
  const fromPct = ticksForPriceRatio(1 - pct / 100);
  const raw = Math.max(tickSpacing, fromPct);
  return Math.ceil(raw / tickSpacing) * tickSpacing;
}

/**
 * Single-sided range so mint only needs the deposit token.
 *
 * Uniswap V3 LiquidityAmounts (on-chain):
 * - current price **below** range  (tick < tickLower)  → only **token0**
 * - current price **above** range  (tick >= tickUpper) → only **token1**
 * - in-range → both tokens (L = min → 0 if one side is 0 → mint reverts)
 *
 * So (default: near edge as tight as possible to market):
 * - deposit token0 → range **ABOVE** market (tickLower = next usable tick above current)
 * - deposit token1 → range **BELOW** market (tickUpper = current usable tick or next below)
 *
 * That matches "limit / range-order" single-sided inventory.
 * Optional edgeBufferPercent pushes the near edge further away for a cushion.
 */
export function computeSingleSidedRange(params: {
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  /** true if depositing token0 */
  depositIsToken0: boolean;
  /** % of price for near-edge buffer (default 0 = tightest legal gap) */
  edgeBufferPercent?: number;
}): { tickLower: number; tickUpper: number; edgeBufferTicks: number; side: 'above' | 'below' } {
  const {
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    edgeBufferPercent = 0,
  } = params;

  if (widthPercent <= 0 || widthPercent >= 100) {
    throw new Error('widthPercent must be between 0 and 100 exclusive');
  }

  const spacing = tickSpacing;
  const minTick = nearestUsableTick(TickMath.MIN_TICK, spacing);
  const maxTick = nearestUsableTick(TickMath.MAX_TICK, spacing);
  const edge = edgeBufferTicks(spacing, edgeBufferPercent);

  const widthTicks = Math.max(spacing, ticksForPriceRatio(1 - widthPercent / 100));
  const widthAligned = Math.ceil(widthTicks / spacing) * spacing;

  if (depositIsToken0) {
    // Need currentTick < tickLower → range ABOVE market (only token0)
    // Tightest: next usable tick strictly above current (+ optional edge buffer)
    let tickLower = alignUp(currentTick + Math.max(edge, 1), spacing);
    while (tickLower <= currentTick) {
      tickLower += spacing;
    }
    if (tickLower > maxTick - spacing) {
      throw new Error('Cannot place token0 range above market near max tick');
    }

    let tickUpper = alignUp(tickLower + widthAligned, spacing);
    if (tickUpper > maxTick) tickUpper = maxTick;
    if (tickLower >= tickUpper) {
      tickUpper = Math.min(maxTick, tickLower + spacing);
    }

    assertOutOfRange({
      currentTick,
      tickLower,
      tickUpper,
      depositIsToken0: true,
    });

    return { tickLower, tickUpper, edgeBufferTicks: edge, side: 'above' };
  }

  // deposit token1: need currentTick >= tickUpper → range BELOW market (only token1)
  // Tightest: highest usable tick at or below current (− optional edge buffer).
  // On-boundary tickUpper === currentTick is valid (in-range is tick < tickUpper).
  let tickUpper = alignDown(currentTick - edge, spacing);
  if (tickUpper > currentTick) {
    // only if edge were negative; keep out-of-range
    tickUpper = alignDown(currentTick, spacing);
  }
  if (tickUpper < minTick + spacing) {
    throw new Error('Cannot place token1 range below market near min tick');
  }

  let tickLower = alignDown(tickUpper - widthAligned, spacing);
  if (tickLower < minTick) tickLower = minTick;
  if (tickLower >= tickUpper) {
    tickLower = Math.max(minTick, tickUpper - spacing);
  }

  assertOutOfRange({
    currentTick,
    tickLower,
    tickUpper,
    depositIsToken0: false,
  });

  return { tickLower, tickUpper, edgeBufferTicks: edge, side: 'below' };
}

/**
 * Prefer exact ticks (e.g. copy-farm target) when still single-sided for current spot.
 * Otherwise rebuild from widthPercent against live tick.
 */
export function resolveSingleSidedRange(params: {
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  depositIsToken0: boolean;
  edgeBufferPercent?: number;
  exactTickLower?: number;
  exactTickUpper?: number;
}): {
  tickLower: number;
  tickUpper: number;
  edgeBufferTicks: number;
  side: 'above' | 'below';
  usedExact: boolean;
} {
  const {
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    edgeBufferPercent = 0,
    exactTickLower,
    exactTickUpper,
  } = params;

  if (
    exactTickLower != null &&
    exactTickUpper != null &&
    Number.isFinite(exactTickLower) &&
    Number.isFinite(exactTickUpper) &&
    exactTickLower < exactTickUpper
  ) {
    const spacing = tickSpacing;
    const aligned =
      exactTickLower % spacing === 0 && exactTickUpper % spacing === 0;
    if (aligned) {
      try {
        assertOutOfRange({
          currentTick,
          tickLower: exactTickLower,
          tickUpper: exactTickUpper,
          depositIsToken0,
        });
        return {
          tickLower: exactTickLower,
          tickUpper: exactTickUpper,
          edgeBufferTicks: 0,
          side: depositIsToken0 ? 'above' : 'below',
          usedExact: true,
        };
      } catch {
        /* fall through — price moved into / past target range */
      }
    }
  }

  const rebuilt = computeSingleSidedRange({
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    edgeBufferPercent,
  });
  return { ...rebuilt, usedExact: false };
}

/**
 * Ensure range is fully outside market so only the deposit token is required.
 * token0 → current < tickLower (range above)
 * token1 → current >= tickUpper (range below)
 */
export function assertOutOfRange(params: {
  currentTick: number;
  tickLower: number;
  tickUpper: number;
  depositIsToken0: boolean;
}): void {
  const { currentTick, tickLower, tickUpper, depositIsToken0 } = params;
  if (tickLower >= tickUpper) {
    throw new Error(`Invalid ticks: lower ${tickLower} >= upper ${tickUpper}`);
  }
  if (depositIsToken0) {
    if (currentTick >= tickLower) {
      throw new Error(
        `token0 single-side needs range ABOVE market (price below range). ` +
          `current=${currentTick} lower=${tickLower}. In-range would need both tokens.`,
      );
    }
  } else if (currentTick < tickUpper) {
    throw new Error(
      `token1 single-side needs range BELOW market (price above range). ` +
        `current=${currentTick} upper=${tickUpper}. In-range would need both tokens.`,
    );
  }
}

export function tickToPriceRatio(tick: number): number {
  return Math.pow(1.0001, tick);
}

/**
 * Dual-side (both tokens) range: ONE position that straddles spot.
 * widthPercent = total price span of the range (same meaning as single-sided);
 * the span is centered on the current tick in log space, then aligned to tickSpacing.
 * Exact ticks are honored only when they already contain the live tick (in-range copy).
 */
export function computeDualRange(params: {
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  exactTickLower?: number;
  exactTickUpper?: number;
}): { tickLower: number; tickUpper: number; widthTicks: number; usedExact: boolean; spotFrac: number } {
  const { currentTick, tickSpacing } = params;
  const spacing = tickSpacing;
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error(`Invalid tickSpacing ${tickSpacing}`);
  if (!(params.widthPercent > 0 && params.widthPercent < 100)) {
    throw new Error(`widthPercent must be between 0 and 100 (exclusive) for dual-side, got ${params.widthPercent}`);
  }
  const minTick = alignUp(nearestUsableTick(TickMath.MIN_TICK, spacing), spacing);
  const maxTick = alignDown(nearestUsableTick(TickMath.MAX_TICK, spacing), spacing);
  const usable = (lo: number, hi: number): boolean =>
    lo % spacing === 0 &&
    hi % spacing === 0 &&
    lo >= minTick &&
    hi <= maxTick &&
    lo < currentTick &&
    currentTick < hi;

  if (params.exactTickLower != null && params.exactTickUpper != null) {
    const lo = Math.round(params.exactTickLower);
    const hi = Math.round(params.exactTickUpper);
    if (usable(lo, hi)) {
      return {
        tickLower: lo,
        tickUpper: hi,
        widthTicks: hi - lo,
        usedExact: true,
        spotFrac: (currentTick - lo) / (hi - lo),
      };
    }
  }

  const spanRaw = ticksForPriceRatio(1 - params.widthPercent / 100);
  const width = Math.max(spacing * 2, Math.ceil(spanRaw / spacing) * spacing);
  let tickLower = alignDown(currentTick - Math.floor(width / 2), spacing);
  let tickUpper = tickLower + width;
  if (tickLower < minTick) {
    tickLower = minTick;
    tickUpper = minTick + width;
  }
  if (tickUpper > maxTick) {
    tickUpper = maxTick;
    tickLower = maxTick - width;
    // recompute aligned lower bound; keep width ≥ 2 spacing
    tickLower = alignDown(tickLower, spacing);
    tickUpper = Math.min(maxTick, tickLower + width);
  }
  if (!(tickLower < currentTick && currentTick < tickUpper)) {
    throw new Error(
      `Cannot build a dual-side range around tick ${currentTick} with spacing ${spacing} / width ${params.widthPercent}%`,
    );
  }
  return {
    tickLower,
    tickUpper,
    widthTicks: tickUpper - tickLower,
    usedExact: false,
    spotFrac: (currentTick - tickLower) / (tickUpper - tickLower),
  };
}

/**
 * Value split of an in-range position at a given tick (PURE, no RPC).
 * token0Frac = share of position value held as token0, token1Frac = the rest.
 * Math: value0 = L·√P·(1 − √P/√Pb) expressed in token1, value1 = L·(√P − √Pa).
 */
export function dualValueShares(params: {
  currentTick: number;
  tickLower: number;
  tickUpper: number;
}): { token0Frac: number; token1Frac: number } {
  const { currentTick, tickLower, tickUpper } = params;
  if (tickLower >= tickUpper) {
    throw new Error(`Invalid ticks: lower ${tickLower} >= upper ${tickUpper}`);
  }
  const sp = Math.pow(1.0001, currentTick / 2);
  const sa = Math.pow(1.0001, tickLower / 2);
  const sb = Math.pow(1.0001, tickUpper / 2);
  if (!(sp > sa && sp < sb)) {
    throw new Error(`Current tick ${currentTick} is not inside [${tickLower}, ${tickUpper}]`);
  }
  const v0 = sp * (sb - sp) / sb;
  const v1 = sp - sa;
  const total = v0 + v1;
  if (!(total > 0)) throw new Error('Degenerate range: value shares undefined');
  const token0Frac = v0 / total;
  return { token0Frac, token1Frac: 1 - token0Frac };
}

/**
 * Split an in-range target range at spot into two single-sided legs (PURE).
 *  lower = [tickLower, alignDown(currentTick)]  → range below market → holds token1 only
 *  upper = [alignUp(currentTick+1), tickUpper]  → range above market → holds token0 only
 * Value fractions at spot (dualValueShares) tell how the target's value is spread across
 * each leg, so our copy budget can mirror the same split.
 */
export type SplitLegPlan = {
  tickLower: number;
  tickUpper: number;
  depositIsToken0: boolean;
  valueFrac: number;
};

export function splitInRangeLegs(params: {
  currentTick: number;
  tickSpacing: number;
  tickLower: number;
  tickUpper: number;
}): { lower: SplitLegPlan; upper: SplitLegPlan } {
  const { currentTick, tickSpacing, tickLower, tickUpper } = params;
  if (!Number.isFinite(tickSpacing) || tickSpacing <= 0) {
    throw new Error(`Invalid tickSpacing ${tickSpacing}`);
  }
  if (!(Number.isFinite(currentTick) && tickLower < tickUpper)) {
    throw new Error(`Invalid ticks/current tick: [${tickLower}, ${tickUpper}] @ ${currentTick}`);
  }
  if (!(currentTick > tickLower && currentTick < tickUpper)) {
    throw new Error(`splitInRangeLegs needs an in-range target (tick ${currentTick} not inside [${tickLower}, ${tickUpper}])`);
  }
  if (tickLower % tickSpacing !== 0 || tickUpper % tickSpacing !== 0) {
    throw new Error(`target ticks [${tickLower},${tickUpper}] not aligned to spacing ${tickSpacing}`);
  }
  const lowerTickUpper = alignDown(currentTick, tickSpacing);
  const upperTickLower = alignUp(currentTick + 1, tickSpacing);
  if (!(lowerTickUpper > tickLower)) {
    throw new Error(`lower bid leg empty: [${tickLower}, ${lowerTickUpper}]`);
  }
  if (!(upperTickLower < tickUpper)) {
    throw new Error(`upper ask leg empty: [${upperTickLower}, ${tickUpper}]`);
  }
  assertOutOfRange({ currentTick, tickLower, tickUpper: lowerTickUpper, depositIsToken0: false });
  assertOutOfRange({ currentTick, tickLower: upperTickLower, tickUpper, depositIsToken0: true });
  const sh = dualValueShares({ currentTick, tickLower, tickUpper });
  return {
    lower: { tickLower, tickUpper: lowerTickUpper, depositIsToken0: false, valueFrac: sh.token1Frac },
    upper: { tickLower: upperTickLower, tickUpper, depositIsToken0: true, valueFrac: sh.token0Frac },
  };
}
