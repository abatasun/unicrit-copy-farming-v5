import type { Address } from 'viem';
import type { SupportedChainId } from '../config.js';
import type { ListedPool } from '../chain/pools.js';
import { isStableAddr } from '../chain/tokens.js';
import { fetchPairByAddress, fetchTokenPairs, type DexPair } from '../price/dexscreener.js';
import { AUTO_BIDASK_LIMITS } from '../chain/bidAskAuto.js';
import { recommendStrategy, type StrategyAdvice } from '../chain/strategyAdvisor.js';
import { logAdvisorShadow, type AdvisorShadowRow } from './advisorShadowLog.js';

const ZERO = '0x0000000000000000000000000000000000000000';

/**
 * The Uniswap-explore fallback builds a synthetic DexPair (TVL only, no price
 * direction/volume). Enrich it once from DexScreener when the preview needs
 * advisor inputs. Failures are non-fatal: the advisor falls back conservatively.
 */
async function enrichPair(chainId: SupportedChainId, pool: ListedPool): Promise<DexPair | undefined> {
  const current = pool.pair;
  const missingDirection =
    current?.priceChange?.h1 == null ||
    current?.priceChange?.h6 == null ||
    current?.priceChange?.h24 == null;
  const missingVolume = current?.volume?.h24 == null;
  if (!missingDirection && !missingVolume) return current;
  try {
    const fetched = await fetchPairByAddress(chainId, pool.poolAddress);
    if (!fetched) return current;
    return {
      ...(current ?? fetched),
      ...fetched,
      volume: fetched.volume ?? current?.volume,
      priceChange: fetched.priceChange ?? current?.priceChange,
      txns: fetched.txns ?? current?.txns,
    };
  } catch {
    return current;
  }
}

export async function adviseForPool(
  chainId: SupportedChainId,
  pool: ListedPool,
  depositToken: Address,
  currentWidthPercent?: number | null,
  ctxUserInfo?: {
    userStrategy?: string;
    userManualBidAskMode?: string;
    userId?: number | null;
    lane?: string;
  },
): Promise<{ advice: StrategyAdvice; volume24hUsd: number | null }> {
  const pair = await enrichPair(chainId, pool);
  const volume24hUsd =
    typeof pair?.volume?.h24 === 'number' && Number.isFinite(pair.volume.h24)
      ? pair.volume.h24
      : null;
  // Opsi b (2026-12-30): vol 24j TOKEN (semua pool) sebagai konteks label — display-only.
  // Hanya fetch bila vol pool di bawah ambang Split (situasi yang menimbulkan miskomunikasi);
  // token non-meme (core) tidak perlu konteks. Fail-open: gagal → null, paren tak tampil.
  let tokenVolume24hUsd: number | null = null;
  try {
    const belowSplitVol = volume24hUsd == null || volume24hUsd < AUTO_BIDASK_LIMITS.minVolume24hUsd;
    if (belowSplitVol) {
      const { isCoreToken } = await import('../chain/swap.js');
      const memeCa = (pool as { tokenCa?: Address }).tokenCa;
      if (memeCa && !isCoreToken(chainId, memeCa)) {
        const pairs = await fetchTokenPairs(memeCa);
        tokenVolume24hUsd = pairs.reduce((acc, p) => acc + (p.volume?.h24 ?? 0), 0) || null;
      }
    }
  } catch {
    tokenVolume24hUsd = null; // fail-open — konteks opsional
  }
  const c0 = String(pool.poolKey?.currency0 ?? pool.token0 ?? '').toLowerCase();
  const c1 = String(pool.poolKey?.currency1 ?? pool.token1 ?? '').toLowerCase();
  const poolHasNative = pool.protocol === 'v4' && (c0 === ZERO || c1 === ZERO);

  const advice = recommendStrategy({
    protocol: pool.protocol === 'v3' ? 'v3' : 'v4',
    fee: pool.fee ?? 0,
    tvlUsd: pool.tvlUsd,
    volume24hUsd,
    tokenVolume24hUsd,
    priceChange: pair?.priceChange ?? null,
    txns: pair?.txns ?? null,
    depositIsStable: isStableAddr(chainId, depositToken),
    poolHasNative,
    tickSpacing: pool.protocol === 'v4' ? (pool.poolKey?.tickSpacing ?? null) : null,
    currentWidthPercent: currentWidthPercent ?? null,
  });

  // SHADOW LOG (read-only eval lane): catat saran + setting user tanpa mengeksekusi.
  // Fail-open di dalam logAdvisorShadow — kegagalan file tidak pernah memblokir preview.
  try {
    const { userStrategy, userManualBidAskMode, userId, lane } = ctxUserInfo ?? {};
    const h1Buys = pair?.txns?.h1?.buys ?? null;
    const h1Sells = pair?.txns?.h1?.sells ?? null;
    const h1Total = (h1Buys ?? 0) + (h1Sells ?? 0);
    const row: AdvisorShadowRow = {
      ts: Math.floor(Date.now() / 1000),
      chainId,
      poolAddress: String(pool.poolAddress ?? '').toLowerCase(),
      tokenCa: (pool as { tokenCa?: string }).tokenCa
        ? String((pool as { tokenCa?: string }).tokenCa).toLowerCase()
        : null,
      symbol: pool.pair?.baseToken?.symbol ?? pool.pair?.quoteToken?.symbol ?? null,
      protocol: pool.protocol === 'v3' ? 'v3' : 'v4',
      fee: pool.fee ?? null,
      tvlUsd: pool.tvlUsd ?? null,
      volume24hUsd,
      tokenVolume24hUsd,
      priceChange: pair?.priceChange ?? null,
      buyRatio1h: h1Total > 0 ? (h1Buys ?? 0) / h1Total : null,
      depositIsStable: isStableAddr(chainId, depositToken),
      poolHasNative,
      tickSpacing: pool.protocol === 'v4' ? (pool.poolKey?.tickSpacing ?? null) : null,
      adviceKey: advice.key,
      adviceLabel: advice.label,
      confidence: advice.confidence,
      direction: advice.direction,
      suggestedWidthPercent: advice.range.widthPercent ?? null,
      rangePlacement: advice.range.placement ?? '',
      userStrategy: userStrategy ?? '',
      userManualBidAskMode: userManualBidAskMode ?? '',
      userWidthPercent: currentWidthPercent ?? null,
      userId: userId ?? null,
      lane: lane ?? 'preview',
    };
    logAdvisorShadow(row);
  } catch {
    /* shadow log tidak boleh mengganggu jalur preview */
  }

  return { advice, volume24hUsd };
}
