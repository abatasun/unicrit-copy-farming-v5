/**
 * Strategy Advisor — read-only, rule-based recommendation for a selected pool.
 *
 * Pure (no RPC / env). It only advises; it never changes settings or mints.
 * Inputs: pool quality (fee, TVL, 24h volume) + recent price direction
 * (DexScreener h1/h6/h24 change, optional buy/sell pressure).
 *
 * The rules intentionally stay conservative: thin/high-fee/native pools fall back
 * to an OOR Ladder without swap; Dual-side only gets recommended on deep, cheap,
 * sideways pools. Confidence is a heuristic rule score, not a backtested probability.
 */
import { AUTO_BIDASK_LIMITS } from './bidAskAuto.js';
import {
  adviseRange,
  repositionRangeAdvice,
  type RangeAdvice,
  type RangePlacement,
} from './rangeAdvisor.js';

export const ADVISOR_LIMITS = {
  /** Dual-side needs an even deeper/cheaper pool than Bid-Ask Split. */
  dualMaxFeePct: 0.5,
  dualMinTvlUsd: 50_000,
  dualMinVolumeToTvl: 1.0,
} as const;

export type StrategyDirection = 'up' | 'down' | 'sideways' | 'choppy' | 'unknown';

export type StrategyAdviceKey =
  | 'spot'
  | 'dual'
  | 'bidask-split'
  | 'bidask-ladder'
  | 'bidask-ladderToken';

export type StrategyAdvisorInput = {
  protocol: 'v3' | 'v4';
  /** Pool fee in hundredths of a bip (46860 = 4.686%). */
  fee: number;
  tvlUsd?: number | null;
  volume24hUsd?: number | null;
  /** 24h volume of the MEME TOKEN across ALL its pools (konteks, display-only —
   *  gate keputusan TETAP pakai vol pool). null/tidak ada → paren tidak tampil. */
  tokenVolume24hUsd?: number | null;
  priceChange?: {
    m5?: number | null;
    h1?: number | null;
    h6?: number | null;
    h24?: number | null;
  } | null;
  txns?: {
    h1?: { buys?: number | null; sells?: number | null } | null;
    h6?: { buys?: number | null; sells?: number | null } | null;
    h24?: { buys?: number | null; sells?: number | null } | null;
  } | null;
  /** True when the selected deposit asset is the chain's stable asset. */
  depositIsStable: boolean;
  /** True when the pool has a native currency (0x0); Split/Dual need ERC20/ERC20. */
  poolHasNative: boolean;
  /** v4 tick spacing for the range-width suggestion (optional). */
  tickSpacing?: number | null;
  /** Current user width setting; display-only comparison, never mutated. */
  currentWidthPercent?: number | null;
};

export type StrategyAdvice = {
  key: StrategyAdviceKey;
  label: string;
  strategy: 'spot' | 'bidask' | 'dual';
  manualBidAskMode?: 'split' | 'ladder' | 'ladderToken';
  confidence: number;
  direction: StrategyDirection;
  reason: string;
  /** Read-only range width/placement suggestion (never changes prefs). */
  range: RangeAdvice;
  /** Ready-to-append preview line (strategy + range suggestion). */
  line: string;
};

const safe = (n: number | null | undefined): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? n : null;

const nonNeg = (n: number | null | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;

function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

function fmtPct(n: number | null): string {
  if (n == null) return 'n/a';
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
}

function clipReason(text: string, max = 220): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export function recommendStrategy(input: StrategyAdvisorInput): StrategyAdvice {
  const feePct = nonNeg(input.fee) / 10_000;
  const tvl = nonNeg(input.tvlUsd);
  const vol = input.volume24hUsd == null ? null : nonNeg(input.volume24hUsd);
  const h1 = safe(input.priceChange?.h1);
  const h6 = safe(input.priceChange?.h6);
  const h24 = safe(input.priceChange?.h24);

  let buyRatio: number | null = null;
  let buyWindow: '1j' | '6j' | '24j' | null = null;
  let totalTx = 0;
  for (const [label, window] of [
    ['1j', input.txns?.h1],
    ['6j', input.txns?.h6],
    ['24j', input.txns?.h24],
  ] as const) {
    const buys = safe(window?.buys);
    const sells = safe(window?.sells);
    const total = (buys ?? 0) + (sells ?? 0);
    if (total > 0) {
      buyRatio = (buys ?? 0) / total;
      buyWindow = label;
      totalTx = total;
      break;
    }
  }

  // h1 can be absent on pools with no trade in the last hour (zero gets omitted).
  // h6 + h24 are required; missing h1 is treated as flat (0%) and shown as n/a.
  const dirReady = h6 != null && h24 != null;
  const h1Value = h1 ?? 0;
  let direction: StrategyDirection = 'unknown';
  let score = 0;
  if (dirReady) {
    score = h1Value * 0.3 + (h6 ?? 0) * 0.4 + (h24 ?? 0) * 0.3;
    const strongUp = score >= 2.5 && (h6 ?? 0) >= 2 && (h24 ?? 0) >= 3 && h1Value >= -0.5;
    const strongDown = score <= -2.5 && (h6 ?? 0) <= -2 && (h24 ?? 0) <= -3 && h1Value <= 0.5;
    const present = [h1, h6, h24].filter((v): v is number => v != null);
    const mixedSigns =
      present.some((v) => v > 0.5) && present.some((v) => v < -0.5);
    if (strongUp) direction = 'up';
    else if (strongDown) direction = 'down';
    else if (mixedSigns || Math.abs(score) >= 2.5) direction = 'choppy';
    else direction = 'sideways';
  }

  const dirText = dirReady
    ? `1j ${fmtPct(h1)}, 6j ${fmtPct(h6)}, 24j ${fmtPct(h24)}`
    : 'data arah harga belum lengkap';
  const buyText =
    buyRatio != null && buyWindow != null && totalTx >= 5
      ? ` · beli ${buyWindow} ${(buyRatio * 100).toFixed(0)}%`
      : '';
  const directionDetail = `${dirText}${buyText}`;

  const healthy =
    feePct <= AUTO_BIDASK_LIMITS.maxFeePct &&
    tvl >= AUTO_BIDASK_LIMITS.minTvlUsd &&
    vol != null &&
    vol >= AUTO_BIDASK_LIMITS.minVolume24hUsd &&
    tvl > 0 &&
    vol / tvl >= AUTO_BIDASK_LIMITS.minVolumeToTvl;

  const dualQuality =
    healthy &&
    feePct <= ADVISOR_LIMITS.dualMaxFeePct &&
    tvl >= ADVISOR_LIMITS.dualMinTvlUsd &&
    vol != null &&
    tvl > 0 &&
    vol / tvl >= ADVISOR_LIMITS.dualMinVolumeToTvl;

  const buyAligns =
    buyRatio != null &&
    totalTx >= 5 &&
    ((direction === 'up' && buyRatio >= 0.55) ||
      (direction === 'down' && buyRatio <= 0.45));

  const baseConfidence = (() => {
    let c = 45;
    if (dirReady) c += h1 != null ? 10 : 6;
    if (healthy) c += 8;
    if (direction === 'up' || direction === 'down') c += 5;
    if (buyAligns) c += 4;
    if (dualQuality) c += 3;
    return Math.max(30, Math.min(75, c));
  })();

  const mk = (
    key: StrategyAdviceKey,
    label: string,
    strategy: 'spot' | 'bidask' | 'dual',
    manualBidAskMode: StrategyAdvice['manualBidAskMode'],
    confidence: number,
    reason: string,
  ): StrategyAdvice => {
    const clipped = clipReason(reason);
    const placement: RangePlacement =
      key === 'spot'
        ? input.protocol === 'v3'
          ? 'below' // v3 single-sided: sarankan OOR bawah (fill jika harga dump)
          : 'full'
        : key === 'dual' || key === 'bidask-split'
          ? 'in-range'
          : key === 'bidask-ladderToken' || label.includes('Ask Ladder')
            ? 'above'
            : label.includes('Bid Ladder')
              ? 'below'
              : 'oor';
    const range = adviseRange({
      protocol: input.protocol,
      fee: input.fee,
      tvlUsd: input.tvlUsd,
      volume24hUsd: input.volume24hUsd,
      priceChange: input.priceChange,
      tickSpacing: input.tickSpacing,
      currentWidthPercent: input.currentWidthPercent,
      placement,
    });
    const strategyLine =
      `🧭 Rekomendasi strategi (indikatif): ${label} · keyakinan ${confidence}% · ` +
      `alasan: ${clipped}`;
    return {
      key,
      label,
      strategy,
      ...(manualBidAskMode ? { manualBidAskMode } : {}),
      confidence,
      direction,
      reason: clipped,
      range,
      line: `${strategyLine}\n\n${range.line}`,
    };
  };

  // v3: dieksekusi single-sided ber-width (bukan Spot full-range) — sarankan
  // lebar dengan advisor range (placement OOR sesuai arah deposit di bawah),
  // keyakinan moderat. Label tetap informatif: single-sided v3.
  if (input.protocol === 'v3') {
    const reason =
      `pool v3: single-sided ber-width (bukan Spot penuh); fee ${feePct.toFixed(2)}%, TVL ${fmtUsd(tvl)}` +
      (vol != null ? `, vol24j ${fmtUsd(vol)}` : '') +
      (dirReady ? ` · arah: ${directionDetail}` : '');
    return mk('spot', 'Single-Sided v3', 'spot', undefined, 55, reason);
  }

  // Split/Dual need two ERC20 currencies. Native pools stay on a single-side ladder.
  if (input.poolHasNative) {
    return mk(
      'bidask-ladder',
      'Bid-Ask OOR Ladder',
      'bidask',
      'ladder',
      dirReady ? 60 : 45,
      `pool native (ERC20/ERC20 dibutuhkan Split/Dual) — OOR Ladder satu sisi tanpa swap; ` +
        `${directionDetail}`,
    );
  }

  // Thin / expensive pool: do not add swap drag or in-range IL.
  if (!healthy) {
    const issues: string[] = [];
    if (feePct > AUTO_BIDASK_LIMITS.maxFeePct) {
      issues.push(`fee ${feePct.toFixed(2)}% > ${AUTO_BIDASK_LIMITS.maxFeePct.toFixed(2)}%`);
    }
    if (tvl < AUTO_BIDASK_LIMITS.minTvlUsd) {
      issues.push(`TVL ${fmtUsd(tvl)} < ${fmtUsd(AUTO_BIDASK_LIMITS.minTvlUsd)}`);
    }
    if (vol == null || vol < AUTO_BIDASK_LIMITS.minVolume24hUsd) {
      const volTok = input.tokenVolume24hUsd;
      const tokCtx =
        volTok != null && volTok > 0 && vol != null && volTok > vol * 2
          ? ` (vol token di semua pool ${fmtUsd(volTok)})`
          : '';
      issues.push(
        vol == null
          ? 'vol24j pool tidak tersedia'
          : `vol24j pool ${fmtUsd(vol)}${tokCtx} < ${fmtUsd(AUTO_BIDASK_LIMITS.minVolume24hUsd)}`,
      );
    } else if (tvl > 0 && vol / tvl < AUTO_BIDASK_LIMITS.minVolumeToTvl) {
      issues.push(`vol/TVL ${(vol / tvl).toFixed(2)}x < ${AUTO_BIDASK_LIMITS.minVolumeToTvl.toFixed(2)}x`);
    }
    const reason =
      `${issues.slice(0, 3).join('; ')} — hindari swap & IL, pakai OOR Ladder satu sisi` +
      (dirReady ? ` · arah: ${directionDetail}` : '');
    return mk('bidask-ladder', 'Bid-Ask OOR Ladder', 'bidask', 'ladder', 60, reason);
  }

  // Healthy pool but direction data missing: keep the conservative default.
  if (!dirReady) {
    return mk(
      'bidask-ladder',
      'Bid-Ask OOR Ladder',
      'bidask',
      'ladder',
      35,
      `pool likuid (fee ${feePct.toFixed(2)}%, TVL ${fmtUsd(tvl)}, vol24j ${fmtUsd(vol ?? 0)}) ` +
        'tetapi data arah harga tidak lengkap — default aman OOR Ladder tanpa swap',
    );
  }

  const poolFact = `fee ${feePct.toFixed(2)}%, TVL ${fmtUsd(tvl)}, vol ${fmtUsd(vol ?? 0)}`;
  const turnover = vol != null && tvl > 0 ? ` (${(vol / tvl).toFixed(1)}x TVL)` : '';

  if (direction === 'up') {
    if (input.depositIsStable) {
      return mk(
        'bidask-ladderToken',
        'Bid-Ask Token Ladder',
        'bidask',
        'ladderToken',
        baseConfidence,
        `tren naik (${directionDetail}); pool likuid ${poolFact}${turnover} — ` +
          'swap stable→token lalu ask ladder di atas spot',
      );
    }
    return mk(
      'bidask-ladder',
      'Bid-Ask OOR Ask Ladder',
      'bidask',
      'ladder',
      baseConfidence,
      `tren naik (${directionDetail}); pool likuid ${poolFact}${turnover} — ` +
        'deposit token, ask ladder di atas spot tanpa swap',
    );
  }

  if (direction === 'down') {
    if (!input.depositIsStable) {
      return mk(
        'bidask-split',
        'Bid-Ask Split',
        'bidask',
        'split',
        baseConfidence,
        `tren turun (${directionDetail}); pool likuid ${poolFact}${turnover} — ` +
          'deposit token non-stable: Split 2 leg (swap sebagian token→stable untuk BID + ASK)',
      );
    }
    return mk(
      'bidask-ladder',
      'Bid-Ask OOR Bid Ladder',
      'bidask',
      'ladder',
      baseConfidence,
      `tren turun (${directionDetail}); pool likuid ${poolFact}${turnover} — ` +
        'bid ladder di bawah spot tanpa swap; deposit stable (USDG)',
    );
  }

  if (direction === 'sideways' && dualQuality) {
    return mk(
      'dual',
      'Dual-side',
      'dual',
      undefined,
      Math.max(35, Math.min(75, baseConfidence + 2)),
      `pasar sideways (${directionDetail}); ${poolFact}${turnover}, fee rendah — ` +
        'Dual-side in-range untuk panen fee; waspadai IL bila breakout',
    );
  }

  return mk(
    'bidask-split',
    'Bid-Ask Split',
    'bidask',
    'split',
    baseConfidence,
    `pasar ${direction === 'sideways' ? 'sideways' : 'fluktuatif/campur'} (${directionDetail}); ` +
      `pool sehat ${poolFact}${turnover} — Split 2 leg (BID+ASK) membatasi risiko breakout`,
  );
}

/**
 * Selaraskan placement baris Range Advisor dengan mode Manual-BA Auto yang
 * benar-benar dipilih preview. Read-only: width & reason tidak diubah.
 * Split => in-range; Ladder => OOR (pertahankan arah atas/bawah bila sudah ada).
 */
export function alignRangeWithAutoMode(
  advice: StrategyAdvice,
  autoMode: 'split' | 'ladder' | undefined | null,
  currentWidthPercent?: number | null,
): StrategyAdvice {
  if (!autoMode || advice.range.widthPercent == null) return advice;
  const current = advice.range.placement;
  let desired: RangePlacement | null = null;
  if (autoMode === 'split') {
    if (current !== 'in-range') desired = 'in-range';
  } else if (current === 'in-range' || current === 'full') {
    desired = 'oor';
  }
  if (!desired) return advice;
  const range = repositionRangeAdvice(advice.range, desired, currentWidthPercent);
  return {
    ...advice,
    range,
    line: advice.line.replace(advice.range.line, range.line),
  };
}

export type AdviceApplyCurrent = {
  strategy: 'spot' | 'bidask' | 'dual';
  manualBidAskMode: 'split' | 'ladder' | 'ladderToken' | 'auto';
  widthPercent: number;
};

export type AdviceApplyTarget = {
  strategy: 'spot' | 'bidask' | 'dual';
  manualBidAskMode: 'split' | 'ladder' | 'ladderToken' | 'auto';
  widthPercent: number;
  changedStrategy: boolean;
  changedMode: boolean;
  changedWidth: boolean;
  hasChanges: boolean;
};

/**
 * Target konfigurasi sesi preview untuk "Ikuti semua saran".
 * Pure: hanya memetakan strategy/mode/width saran; tanpa global prefs, tanpa RPC.
 * Mode hanya diganti saat saran memang Bid-Ask; untuk spot/dual mode lama dibiarkan.
 */
export function resolveAdviceTarget(
  advice: StrategyAdvice,
  current: AdviceApplyCurrent,
): AdviceApplyTarget {
  const strategy = advice.strategy;
  const manualBidAskMode =
    strategy === 'bidask'
      ? (advice.manualBidAskMode ??
        (current.manualBidAskMode === 'auto' ? 'ladder' : current.manualBidAskMode))
      : current.manualBidAskMode;

  const changedStrategy = strategy !== current.strategy;
  const changedMode =
    strategy === 'bidask' && manualBidAskMode !== current.manualBidAskMode;

  const rawWidth = advice.range.widthPercent;
  const validWidth =
    rawWidth != null && Number.isFinite(rawWidth) ? Math.min(100, Math.max(1, rawWidth)) : null;
  const widthPercent = validWidth ?? current.widthPercent;
  const changedWidth =
    validWidth != null && Math.abs(validWidth - current.widthPercent) >= 0.01;

  return {
    strategy,
    manualBidAskMode,
    widthPercent,
    changedStrategy,
    changedMode,
    changedWidth,
    hasChanges: changedStrategy || changedMode || changedWidth,
  };
}
