/**
 * Range Advisor — read-only suggestion for range width/placement.
 *
 * Pure (no RPC / env). It reads volatility proxy from DexScreener priceChange,
 * volume/TVL, pool fee and v4 tick spacing, then suggests a widthPercent that
 * fits the existing settings options plus whether the range should cover spot.
 * It never changes settings: the preview only displays the suggestion.
 */
export type RangePlacement = 'in-range' | 'above' | 'below' | 'oor' | 'full';

export type RangeAdvisorInput = {
  protocol: 'v3' | 'v4';
  /** Pool fee in pips (3000 = 0.30%). */
  fee: number;
  tvlUsd?: number | null;
  volume24hUsd?: number | null;
  priceChange?: {
    m5?: number | null;
    h1?: number | null;
    h6?: number | null;
    h24?: number | null;
  } | null;
  /** v4 tick spacing; ignored when missing/unknown. */
  tickSpacing?: number | null;
  /** Current user setting (display/comparison only, never mutated). */
  currentWidthPercent?: number | null;
  placement: RangePlacement;
};

export type RangeAdvice = {
  /** Suggested width; null for v3 Spot (no width setting). */
  widthPercent: number | null;
  placement: RangePlacement;
  /** True when the suggested range should contain the current price. */
  includesSpot: boolean;
  reason: string;
  /** Ready-to-append preview line. */
  line: string;
};

const WIDTH_PRESETS = [20, 30, 50, 80] as const;
const LN_TICK = Math.log(1.0001);
const MAX_WIDTH = 95;

const safe = (n: number | null | undefined): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? n : null;

const nonNeg = (n: number | null | undefined): number => {
  const v = safe(n);
  return v != null && v > 0 ? v : 0;
};

const absOrNull = (n: number | null | undefined): number | null => {
  const v = safe(n);
  return v == null ? null : Math.abs(v);
};

function nextPresetAtLeast(min: number): number {
  for (const p of WIDTH_PRESETS) if (p >= min) return p;
  return Math.min(MAX_WIDTH, Math.ceil(min));
}

export function adviseRange(input: RangeAdvisorInput): RangeAdvice {
  const placement = input.placement;
  const includesSpot = placement === 'in-range' || placement === 'full';

  if (input.protocol === 'v3' || placement === 'full') {
    if (input.protocol === 'v3' && placement !== 'full') {
      // v3 di bot ini dieksekusi single-sided ber-width (resolveSingleSidedRange),
      // jadi sarankan lebar dengan rumus yang sama seperti v4 — bukan null.
      // (rekomendasi v3-ladder: ayunan → preset, floor by fee/turnover; tanpa spacing v4)
      const feePct = nonNeg(input.fee) / 10_000;
      const tvl = nonNeg(input.tvlUsd);
      const vol = safe(input.volume24hUsd);
      const turnover = vol != null && tvl > 0 ? Math.max(0, vol) / tvl : null;
      const cur = safe(input.currentWidthPercent);

      const h1 = absOrNull(input.priceChange?.h1);
      const h6 = absOrNull(input.priceChange?.h6);
      const h24 = absOrNull(input.priceChange?.h24);
      const swings: { label: string; raw: number; score: number }[] = [];
      if (h1 != null) swings.push({ label: '1j', raw: h1, score: h1 });
      if (h6 != null) swings.push({ label: '6j', raw: h6, score: h6 });
      if (h24 != null) swings.push({ label: '24j', raw: h24, score: h24 * 0.4 });
      swings.sort((a, b) => b.score - a.score);
      const dominant = swings[0] ?? null;
      const swing = dominant?.score ?? null;

      let width: number;
      const notes: string[] = [];
      if (swing == null) {
        width = 50;
        notes.push('data ayunan tidak tersedia → default 50%');
      } else if (swing < 1.5) {
        width = 20;
      } else if (swing < 4) {
        width = 30;
      } else if (swing < 8) {
        width = 50;
      } else {
        width = 80;
      }
      if (dominant) notes.push(`ayunan ${dominant.label} ${dominant.raw.toFixed(1)}%`);

      if (turnover != null) {
        if (turnover >= 2 && width < 50) {
          width = 50;
          notes.push(`vol/TVL ${turnover.toFixed(1)}x tinggi → minimal 50%`);
        } else {
          notes.push(`vol/TVL ${turnover.toFixed(1)}x`);
        }
      }

      if (feePct > 1) {
        if (width < 50) {
          width = 50;
          notes.push(`fee ${feePct.toFixed(2)}% → minimal 50%`);
        } else {
          notes.push(`fee ${feePct.toFixed(2)}%`);
        }
      } else if (feePct > 0.3) {
        if (width < 30) {
          width = 30;
          notes.push(`fee ${feePct.toFixed(2)}% → minimal 30%`);
        } else {
          notes.push(`fee ${feePct.toFixed(2)}%`);
        }
      } else {
        notes.push(`fee ${feePct.toFixed(2)}%`);
      }
      // tanpa tickSpacing v4 → tidak ada floor spacing (v3 pakai fee-tier spacing sendiri
      // via pool.tickSpacing di eksekusi; width % tetap realizable di semua fee tier umum)

      width = Math.max(1, Math.min(MAX_WIDTH, Math.round(width)));
      const reason3 = clip(notes.join('; '), 180);
      return {
        widthPercent: width,
        placement,
        includesSpot: false,
        reason: reason3,
        line: formatRangeLine(width, placement, cur, reason3),
      };
    }
    const reason = 'Spot v3 tidak memakai widthPercent (mode Spot)';
    return {
      widthPercent: null,
      placement: 'full',
      includesSpot: true,
      reason,
      line: `📏 Saran range: ${reason}`,
    };
  }

  const feePct = nonNeg(input.fee) / 10_000;
  const tvl = nonNeg(input.tvlUsd);
  const vol = safe(input.volume24hUsd);
  const turnover = vol != null && tvl > 0 ? Math.max(0, vol) / tvl : null;
  const spacing = nonNeg(input.tickSpacing);
  const cur = safe(input.currentWidthPercent);

  const h1 = absOrNull(input.priceChange?.h1);
  const h6 = absOrNull(input.priceChange?.h6);
  const h24 = absOrNull(input.priceChange?.h24);
  const swings: { label: string; raw: number; score: number }[] = [];
  if (h1 != null) swings.push({ label: '1j', raw: h1, score: h1 });
  if (h6 != null) swings.push({ label: '6j', raw: h6, score: h6 });
  // 24h movement is a slower signal; weight it down so a one-way trend does not
  // dominate a quiet recent session.
  if (h24 != null) swings.push({ label: '24j', raw: h24, score: h24 * 0.4 });
  swings.sort((a, b) => b.score - a.score);
  const dominant = swings[0] ?? null;
  const swing = dominant?.score ?? null;

  let width: number;
  const notes: string[] = [];
  if (swing == null) {
    width = 50;
    notes.push('data ayunan tidak tersedia → default 50%');
  } else if (swing < 1.5) {
    width = 20;
  } else if (swing < 4) {
    width = 30;
  } else if (swing < 8) {
    width = 50;
  } else {
    width = 80;
  }
  if (dominant) notes.push(`ayunan ${dominant.label} ${dominant.raw.toFixed(1)}%`);

  if (turnover != null) {
    if (turnover >= 2 && width < 50) {
      width = 50;
      notes.push(`vol/TVL ${turnover.toFixed(1)}x tinggi → minimal 50%`);
    } else {
      notes.push(`vol/TVL ${turnover.toFixed(1)}x`);
    }
  }

  if (feePct > 1) {
    if (width < 50) {
      width = 50;
      notes.push(`fee ${feePct.toFixed(2)}% → minimal 50%`);
    } else {
      notes.push(`fee ${feePct.toFixed(2)}%`);
    }
  } else if (feePct > 0.3) {
    if (width < 30) {
      width = 30;
      notes.push(`fee ${feePct.toFixed(2)}% → minimal 30%`);
    } else {
      notes.push(`fee ${feePct.toFixed(2)}%`);
    }
  } else {
    notes.push(`fee ${feePct.toFixed(2)}%`);
  }

  if (spacing > 0) {
    const spacingPct = Math.expm1(spacing * LN_TICK) * 100;
    // computeDualRange needs at least 2 tick spacings; floor the suggested width
    // to the equivalent price range so the preview's choice is realizable.
    const minSpacingWidth = (1 - Math.exp(-2 * spacing * LN_TICK)) * 100;
    if (width < minSpacingWidth) {
      const adjusted = nextPresetAtLeast(minSpacingWidth);
      notes.push(
        `spacing ${spacing} (${spacingPct.toFixed(1)}%/spacing) → minimal ${adjusted}%`,
      );
      width = adjusted;
    } else {
      notes.push(`spacing ${spacing} (±${spacingPct.toFixed(1)}%/spacing)`);
    }
  }

  width = Math.max(1, Math.min(MAX_WIDTH, Math.round(width)));
  const reason = clip(notes.join('; '), 180);
  return {
    widthPercent: width,
    placement,
    includesSpot,
    reason,
    line: formatRangeLine(width, placement, cur, reason),
  };
}

function placementText(placement: RangePlacement): string {
  return placement === 'in-range'
    ? 'IN-RANGE (mencakup spot)'
    : placement === 'above'
      ? 'OOR di ATAS spot'
      : placement === 'below'
        ? 'OOR di BAWAH spot'
        : placement === 'full'
          ? 'FULL RANGE'
          : 'OOR (tidak mencakup spot)';
}

function formatRangeLine(
  width: number,
  placement: RangePlacement,
  currentWidthPercent: number | null,
  reason: string,
): string {
  const settingText =
    currentWidthPercent != null
      ? ` · setting ${currentWidthPercent}%${currentWidthPercent === width ? ' ✓' : ''}`
      : '';
  return (
    `📏 Saran range: lebar ${width}% · ${placementText(placement)}${settingText} · ` +
    `alasan: ${reason}`
  );
}

/**
 * Read-only re-label placement while keeping the same width/reason.
 * Dipakai untuk menyelaraskan baris range dengan mode Auto yang benar-benar
 * dipilih (Split -> IN-RANGE, Ladder -> OOR), tanpa mengubah saran lebar.
 */
export function repositionRangeAdvice(
  advice: RangeAdvice,
  placement: RangePlacement,
  currentWidthPercent?: number | null,
): RangeAdvice {
  if (advice.widthPercent == null || advice.placement === placement) return advice;
  const includesSpot = placement === 'in-range' || placement === 'full';
  return {
    ...advice,
    placement,
    includesSpot,
    line: formatRangeLine(
      advice.widthPercent,
      placement,
      safe(currentWidthPercent),
      advice.reason,
    ),
  };
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}
