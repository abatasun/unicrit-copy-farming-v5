/**
 * Unclaimed LP fees.
 *
 * Uniswap does NOT put accruing fees into positions().tokensOwed until a
 * decreaseLiquidity / burn "poke". Live unclaimed fees must be derived from
 * feeGrowthInside - feeGrowthInsideLast.
 */
import type { Address, Hex } from 'viem';
import { pad, toHex } from 'viem';
import { poolAbi, stateViewAbi } from './abis.js';
import { CHAINS, type SupportedChainId } from '../config.js';
import { getPublicClient } from './clients.js';
import { batchAwareRead } from './readBatch.js';

const Q128 = 1n << 128n;

/** fees = liquidity * (growthInside - growthLast) / 2^128  (handles uint256 wrap) */
export function feesFromGrowth(
  feeGrowthInsideX128: bigint,
  feeGrowthInsideLastX128: bigint,
  liquidity: bigint,
): bigint {
  if (liquidity === 0n) return 0n;
  let delta = feeGrowthInsideX128 - feeGrowthInsideLastX128;
  if (delta < 0n) {
    // uint256 overflow wrap
    delta = (1n << 256n) + delta;
  }
  return (liquidity * delta) / Q128;
}

/**
 * feeGrowthInside given global + outside values (Uniswap V3 Tick math).
 */
export function feeGrowthInside(
  feeGrowthGlobalX128: bigint,
  feeGrowthOutsideLowerX128: bigint,
  feeGrowthOutsideUpperX128: bigint,
  tickCurrent: number,
  tickLower: number,
  tickUpper: number,
): bigint {
  let feeGrowthBelow: bigint;
  if (tickCurrent >= tickLower) {
    feeGrowthBelow = feeGrowthOutsideLowerX128;
  } else {
    feeGrowthBelow = feeGrowthGlobalX128 - feeGrowthOutsideLowerX128;
  }

  let feeGrowthAbove: bigint;
  if (tickCurrent < tickUpper) {
    feeGrowthAbove = feeGrowthOutsideUpperX128;
  } else {
    feeGrowthAbove = feeGrowthGlobalX128 - feeGrowthOutsideUpperX128;
  }

  return feeGrowthGlobalX128 - feeGrowthBelow - feeGrowthAbove;
}

/** Pure fee calc when pool globals + tick outsides are already loaded (batch /list path). */
export function computeV3UnclaimedFeesFromData(params: {
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  currentTick: number;
  feeGrowthGlobal0X128: bigint;
  feeGrowthGlobal1X128: bigint;
  feeGrowthOutside0LowerX128: bigint;
  feeGrowthOutside1LowerX128: bigint;
  feeGrowthOutside0UpperX128: bigint;
  feeGrowthOutside1UpperX128: bigint;
}): { fees0: bigint; fees1: bigint } {
  const {
    tickLower,
    tickUpper,
    liquidity,
    feeGrowthInside0LastX128,
    feeGrowthInside1LastX128,
    tokensOwed0,
    tokensOwed1,
    currentTick,
    feeGrowthGlobal0X128,
    feeGrowthGlobal1X128,
    feeGrowthOutside0LowerX128,
    feeGrowthOutside1LowerX128,
    feeGrowthOutside0UpperX128,
    feeGrowthOutside1UpperX128,
  } = params;

  if (liquidity === 0n) {
    return { fees0: tokensOwed0, fees1: tokensOwed1 };
  }

  const inside0 = feeGrowthInside(
    feeGrowthGlobal0X128,
    feeGrowthOutside0LowerX128,
    feeGrowthOutside0UpperX128,
    currentTick,
    tickLower,
    tickUpper,
  );
  const inside1 = feeGrowthInside(
    feeGrowthGlobal1X128,
    feeGrowthOutside1LowerX128,
    feeGrowthOutside1UpperX128,
    currentTick,
    tickLower,
    tickUpper,
  );

  return {
    fees0: tokensOwed0 + feesFromGrowth(inside0, feeGrowthInside0LastX128, liquidity),
    fees1: tokensOwed1 + feesFromGrowth(inside1, feeGrowthInside1LastX128, liquidity),
  };
}

/**
 * Live unclaimed fees for a v3 NPM position (includes already-accounted tokensOwed).
 */
export async function computeV3UnclaimedFees(params: {
  chainId: SupportedChainId;
  poolAddress: Address;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  currentTick: number;
}): Promise<{ fees0: bigint; fees1: bigint }> {
  const {
    chainId,
    poolAddress,
    tickLower,
    tickUpper,
    liquidity,
    feeGrowthInside0LastX128,
    feeGrowthInside1LastX128,
    tokensOwed0,
    tokensOwed1,
    currentTick,
  } = params;

  if (liquidity === 0n) {
    return { fees0: tokensOwed0, fees1: tokensOwed1 };
  }

  const client = getPublicClient(chainId);
  try {
    const [g0, g1, tickL, tickU] = await Promise.all([
      client.readContract({
        address: poolAddress,
        abi: poolAbi,
        functionName: 'feeGrowthGlobal0X128',
      }),
      client.readContract({
        address: poolAddress,
        abi: poolAbi,
        functionName: 'feeGrowthGlobal1X128',
      }),
      client.readContract({
        address: poolAddress,
        abi: poolAbi,
        functionName: 'ticks',
        args: [tickLower],
      }),
      client.readContract({
        address: poolAddress,
        abi: poolAbi,
        functionName: 'ticks',
        args: [tickUpper],
      }),
    ]);

    return computeV3UnclaimedFeesFromData({
      tickLower,
      tickUpper,
      liquidity,
      feeGrowthInside0LastX128,
      feeGrowthInside1LastX128,
      tokensOwed0,
      tokensOwed1,
      currentTick,
      feeGrowthGlobal0X128: g0 as bigint,
      feeGrowthGlobal1X128: g1 as bigint,
      feeGrowthOutside0LowerX128: tickL[2] as bigint,
      feeGrowthOutside1LowerX128: tickL[3] as bigint,
      feeGrowthOutside0UpperX128: tickU[2] as bigint,
      feeGrowthOutside1UpperX128: tickU[3] as bigint,
    });
  } catch (e) {
    console.warn('[fees v3]', e instanceof Error ? e.message : e);
    return { fees0: tokensOwed0, fees1: tokensOwed1 };
  }
}

/**
 * Live unclaimed fees for a v4 PositionManager NFT.
 * Position is owned by POSM with salt = bytes32(tokenId).
 */
export async function computeV4UnclaimedFees(params: {
  chainId: SupportedChainId;
  poolId: Hex;
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}): Promise<{ fees0: bigint; fees1: bigint }> {
  const { chainId, poolId, tokenId, tickLower, tickUpper, liquidity } = params;
  if (liquidity === 0n) return { fees0: 0n, fees1: 0n };

  const client = getPublicClient(chainId);
  const stateView = CHAINS[chainId].v4StateView;
  const posm = CHAINS[chainId].v4PositionManager;
  const salt = pad(toHex(tokenId), { size: 32 });

  try {
    const [inside, posInfo] = await Promise.all([
      batchAwareRead<readonly [bigint, bigint]>(client, {
        address: stateView,
        abi: stateViewAbi,
        functionName: 'getFeeGrowthInside',
        args: [poolId, tickLower, tickUpper],
      }),
      batchAwareRead<readonly [bigint, bigint, bigint]>(client, {
        address: stateView,
        abi: stateViewAbi,
        functionName: 'getPositionInfo',
        args: [poolId, posm, tickLower, tickUpper, salt],
      }),
    ]);

    const feeGrowthInside0 = inside[0] as bigint;
    const feeGrowthInside1 = inside[1] as bigint;
    // posInfo: liquidity, feeGrowthInside0LastX128, feeGrowthInside1LastX128
    const last0 = posInfo[1] as bigint;
    const last1 = posInfo[2] as bigint;
    const liq = (posInfo[0] as bigint) || liquidity;

    return {
      fees0: feesFromGrowth(feeGrowthInside0, last0, liq),
      fees1: feesFromGrowth(feeGrowthInside1, last1, liq),
    };
  } catch (e) {
    console.warn('[fees v4]', tokenId.toString(), e instanceof Error ? e.message : e);
    return { fees0: 0n, fees1: 0n };
  }
}

/**
 * Versi BATCH (Multicall3): 2 gelombang RPC untuk N posisi, bukan 2xN.
 * Gelombang 1: getFeeGrowthInside per (poolId,tickLower,tickUpper) — di-dedupe.
 * Gelombang 2: getPositionInfo per tokenId.
 * Hasil matematika identik dengan computeV4UnclaimedFees (pakai feesFromGrowth yang sama).
 */
export async function computeV4UnclaimedFeesBatch(
  chainId: SupportedChainId,
  items: { tokenId: bigint; poolId: Hex; tickLower: number; tickUpper: number; liquidity: bigint }[],
): Promise<Map<string, { fees0: bigint; fees1: bigint }>> {
  const out = new Map<string, { fees0: bigint; fees1: bigint }>();
  if (items.length === 0) return out;
  const zero = { fees0: 0n, fees1: 0n };
  for (const it of items) if (it.liquidity === 0n) out.set(it.tokenId.toString(), zero);

  const live = items.filter((it) => it.liquidity !== 0n);
  if (live.length === 0) return out;

  const client = getPublicClient(chainId);
  const stateView = CHAINS[chainId].v4StateView;
  const posm = CHAINS[chainId].v4PositionManager;

  const rangeKey = (it: { poolId: Hex; tickLower: number; tickUpper: number }) =>
    `${it.poolId}:${it.tickLower}:${it.tickUpper}`;
  const ranges = new Map<string, { poolId: Hex; tickLower: number; tickUpper: number }>();
  for (const it of live) ranges.set(rangeKey(it), { poolId: it.poolId, tickLower: it.tickLower, tickUpper: it.tickUpper });
  const rangeList = [...ranges.values()];

  try {
    const insides = await client.multicall({
      allowFailure: true,
      contracts: rangeList.map((r) => ({
        address: stateView,
        abi: stateViewAbi,
        functionName: 'getFeeGrowthInside' as const,
        args: [r.poolId, r.tickLower, r.tickUpper] as const,
      })),
    });
    const posInfos = await client.multicall({
      allowFailure: true,
      contracts: live.map((it) => ({
        address: stateView,
        abi: stateViewAbi,
        functionName: 'getPositionInfo' as const,
        args: [it.poolId, posm, it.tickLower, it.tickUpper, pad(toHex(it.tokenId), { size: 32 })] as const,
      })),
    });

    for (let i = 0; i < live.length; i++) {
      const it = live[i]!;
      const ri = rangeList.findIndex((r) => rangeKey(r) === rangeKey(it));
      const ins = insides[ri];
      const pinfo = posInfos[i];
      if (!ins || ins.status !== 'success' || !pinfo || pinfo.status !== 'success') {
        out.set(it.tokenId.toString(), zero);
        continue;
      }
      const inside = ins.result as readonly [bigint, bigint];
      const posInfo = pinfo.result as readonly [bigint, bigint, bigint];
      const liq = (posInfo[0] as bigint) || it.liquidity;
      out.set(it.tokenId.toString(), {
        fees0: feesFromGrowth(inside[0] as bigint, posInfo[1] as bigint, liq),
        fees1: feesFromGrowth(inside[1] as bigint, posInfo[2] as bigint, liq),
      });
    }
    return out;
  } catch (e) {
    console.warn('[fees v4 batch]', e instanceof Error ? e.message : e);
    for (const it of live) if (!out.has(it.tokenId.toString())) out.set(it.tokenId.toString(), zero);
    return out;
  }
}
