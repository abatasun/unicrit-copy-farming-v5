import type { Address, Hex } from 'viem';
import { Token, Pool, Position } from './uniswap.js';
import {
  availableV3Dexes,
  CHAINS,
  type DexId,
  type ProtocolVersion,
  resolveV3Contracts,
  type SupportedChainId,
} from '../config.js';
import { factoryAbi, npmAbi, poolAbi } from './abis.js';
import { getHotWalletAddress, getPublicClient } from './clients.js';
import { getTokenMeta, formatUnits, humanToFloat } from './tokens.js';
import { resolvePoolFromFactory } from './pools.js';
import { getTokenPriceUsd, formatUsd } from '../price/dexscreener.js';
import {
  formatCompactRange,
  formatEthVal,
  formatAge,
  uniswapPositionUrl,
} from './prices.js';
import { computePositionPnl } from '../pnl/compute.js';
import { getPositionOpenedAt, listTrackedTokenIds, markZombieClosed, trackedNftCount, getTrackedPosition, getEmptyShells, pruneEmptyShells } from '../db/index.js';
import {
  computeV3UnclaimedFees,
  computeV3UnclaimedFeesFromData,
} from './fees.js';

import type { V4PoolKey } from './v4.js';

export type OnChainPosition = {
  tokenId: bigint;
  chainId: SupportedChainId;
  protocol: ProtocolVersion;
  /** v3 venue; undefined/uniswap for legacy + v4 */
  dex?: DexId;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  symbol0: string;
  symbol1: string;
  decimals0: number;
  decimals1: number;
  amount0: bigint;
  amount1: bigint;
  inRange: boolean;
  currentTick: number;
  poolAddress: Address | string | null;
  valueUsd: number;
  unclaimedFeesUsd: number;
  amount0Human: number;
  amount1Human: number;
  /** v4 only */
  poolKey?: V4PoolKey;
  poolId?: Hex;
};

const ZERO = '0x0000000000000000000000000000000000000000';

type RawNpmPosition = {
  tokenId: bigint;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0Stored: bigint;
  tokensOwed1Stored: bigint;
};

function poolKey(token0: Address, token1: Address, fee: number): string {
  return `${token0.toLowerCase()}:${token1.toLowerCase()}:${fee}`;
}

function amountsFromSdk(params: {
  chainId: SupportedChainId;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  name0: string;
  name1: string;
  fee: number;
  sqrtPriceX96: bigint;
  poolLiquidity: bigint;
  currentTick: number;
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
}): { amount0: bigint; amount1: bigint } {
  try {
    const t0 = new Token(
      params.chainId,
      params.token0,
      params.decimals0,
      params.symbol0,
      params.name0,
    );
    const t1 = new Token(
      params.chainId,
      params.token1,
      params.decimals1,
      params.symbol1,
      params.name1,
    );
    const pool = new Pool(
      t0,
      t1,
      params.fee,
      params.sqrtPriceX96.toString(),
      params.poolLiquidity.toString(),
      params.currentTick,
    );
    const position = new Position({
      pool,
      liquidity: params.liquidity.toString(),
      tickLower: params.tickLower,
      tickUpper: params.tickUpper,
    });
    return {
      amount0: BigInt(position.amount0.quotient.toString()),
      amount1: BigInt(position.amount1.quotient.toString()),
    };
  } catch {
    return { amount0: 0n, amount1: 0n };
  }
}

/** Enumerate NPM NFTs for a v3 venue — parallel index reads. */
export async function listNpmTokenIds(
  chainId: SupportedChainId,
  dex: DexId = 'uniswap',
  forOwner?: Address,
): Promise<bigint[]> {
  const client = getPublicClient(chainId);
  const { npm } = resolveV3Contracts(chainId, dex);
  const owner = forOwner ?? getHotWalletAddress();
  const bal = await client.readContract({
    address: npm,
    abi: npmAbi,
    functionName: 'balanceOf',
    args: [owner],
  });
  if (bal === 0n) return [];

  const n = Number(bal);
  // Prefer multicall; fall back to parallel eth_calls
  try {
    const results = await client.multicall({
      contracts: Array.from({ length: n }, (_, i) => ({
        address: npm,
        abi: npmAbi,
        functionName: 'tokenOfOwnerByIndex' as const,
        args: [owner, BigInt(i)] as const,
      })),
      allowFailure: true,
    });
    const ids: bigint[] = [];
    for (const r of results) {
      if (r.status === 'success') ids.push(r.result as bigint);
    }
    if (ids.length > 0) return ids;
  } catch {
    /* multicall unsupported — parallel single calls */
  }

  return Promise.all(
    Array.from({ length: n }, (_, i) =>
      client.readContract({
        address: npm,
        abi: npmAbi,
        functionName: 'tokenOfOwnerByIndex',
        args: [owner, BigInt(i)],
      }),
    ),
  );
}

/**
 * Batch-load many v3 positions in a few multicall rounds instead of
 * ~10 sequential RPCs per NFT (was killing /list with 4+ positions).
 */
export async function loadV3PositionsBatched(
  chainId: SupportedChainId,
  tokenIds: bigint[],
  dex: DexId = 'uniswap',
): Promise<OnChainPosition[]> {
  if (tokenIds.length === 0) return [];
  const t0 = Date.now();
  const client = getPublicClient(chainId);
  const { npm, factory } = resolveV3Contracts(chainId, dex);

  // --- round 1: all positions() ---
  let raws: (RawNpmPosition | null)[] = [];
  try {
    const posMc = await client.multicall({
      contracts: tokenIds.map((tokenId) => ({
        address: npm,
        abi: npmAbi,
        functionName: 'positions' as const,
        args: [tokenId] as const,
      })),
      allowFailure: true,
    });
    raws = posMc.map((r, i) => {
      if (r.status !== 'success') return null;
      const pos = r.result as readonly unknown[];
      const liquidity = pos[7] as bigint;
      const tokensOwed0Stored = pos[10] as bigint;
      const tokensOwed1Stored = pos[11] as bigint;
      if (liquidity === 0n && tokensOwed0Stored === 0n && tokensOwed1Stored === 0n) {
        return null;
      }
      return {
        tokenId: tokenIds[i]!,
        token0: pos[2] as Address,
        token1: pos[3] as Address,
        fee: Number(pos[4]),
        tickLower: Number(pos[5]),
        tickUpper: Number(pos[6]),
        liquidity,
        feeGrowthInside0LastX128: pos[8] as bigint,
        feeGrowthInside1LastX128: pos[9] as bigint,
        tokensOwed0Stored,
        tokensOwed1Stored,
      };
    });
  } catch {
    // multicall failed entirely — fall back to per-id getPosition
    console.warn(`[list v3 ${dex}] multicall positions failed; falling back`);
    const fallback = await Promise.all(
      tokenIds.map((id) => getPosition(chainId, id, dex).catch(() => null)),
    );
    return fallback.filter((p): p is OnChainPosition => p != null);
  }

  const active = raws.filter((r): r is RawNpmPosition => r != null);
  if (active.length === 0) return [];

  // --- round 2: unique factory getPool ---
  const poolQueryKeys: string[] = [];
  const poolQueryArgs: { token0: Address; token1: Address; fee: number }[] = [];
  const seenPoolQ = new Set<string>();
  for (const r of active) {
    const k = poolKey(r.token0, r.token1, r.fee);
    if (seenPoolQ.has(k)) continue;
    seenPoolQ.add(k);
    poolQueryKeys.push(k);
    poolQueryArgs.push({ token0: r.token0, token1: r.token1, fee: r.fee });
  }

  const poolByQuery = new Map<string, Address>();
  try {
    const poolMc = await client.multicall({
      contracts: poolQueryArgs.map((q) => ({
        address: factory,
        abi: factoryAbi,
        functionName: 'getPool' as const,
        args: [q.token0, q.token1, q.fee] as const,
      })),
      allowFailure: true,
    });
    for (let i = 0; i < poolMc.length; i++) {
      const r = poolMc[i]!;
      if (r.status !== 'success') continue;
      const addr = r.result as Address;
      if (addr && addr.toLowerCase() !== ZERO) {
        poolByQuery.set(poolQueryKeys[i]!, addr);
      }
    }
  } catch {
    await Promise.all(
      poolQueryArgs.map(async (q, i) => {
        const addr = await resolvePoolFromFactory(chainId, q.token0, q.token1, q.fee, dex);
        if (addr) poolByQuery.set(poolQueryKeys[i]!, addr);
      }),
    );
  }

  const uniquePools = [...new Set(poolByQuery.values())];

  // --- round 3: per-pool slot0 + liquidity + fee globals (4 reads × pools) ---
  type PoolState = {
    sqrtPriceX96: bigint;
    tick: number;
    poolLiquidity: bigint;
    feeGrowthGlobal0X128: bigint;
    feeGrowthGlobal1X128: bigint;
  };
  const poolState = new Map<string, PoolState>();

  if (uniquePools.length > 0) {
    try {
      const contracts = uniquePools.flatMap((pool) => [
        {
          address: pool,
          abi: poolAbi,
          functionName: 'slot0' as const,
        },
        {
          address: pool,
          abi: poolAbi,
          functionName: 'liquidity' as const,
        },
        {
          address: pool,
          abi: poolAbi,
          functionName: 'feeGrowthGlobal0X128' as const,
        },
        {
          address: pool,
          abi: poolAbi,
          functionName: 'feeGrowthGlobal1X128' as const,
        },
      ]);
      const mc = await client.multicall({ contracts, allowFailure: true });
      for (let i = 0; i < uniquePools.length; i++) {
        const base = i * 4;
        const slot0R = mc[base];
        const liqR = mc[base + 1];
        const g0R = mc[base + 2];
        const g1R = mc[base + 3];
        if (slot0R?.status !== 'success') continue;
        const slot0 = slot0R.result as readonly unknown[];
        poolState.set(uniquePools[i]!.toLowerCase(), {
          sqrtPriceX96: slot0[0] as bigint,
          tick: Number(slot0[1]),
          poolLiquidity:
            liqR?.status === 'success' ? (liqR.result as bigint) : 0n,
          feeGrowthGlobal0X128:
            g0R?.status === 'success' ? (g0R.result as bigint) : 0n,
          feeGrowthGlobal1X128:
            g1R?.status === 'success' ? (g1R.result as bigint) : 0n,
        });
      }
    } catch (e) {
      console.warn('[list v3] pool multicall failed', e instanceof Error ? e.message : e);
    }
  }

  // --- round 4: unique (pool, tick) outsides ---
  type TickOutside = { o0: bigint; o1: bigint };
  const tickOutside = new Map<string, TickOutside>();
  const tickJobs: { pool: Address; tick: number; key: string }[] = [];
  const seenTick = new Set<string>();
  for (const r of active) {
    const pool = poolByQuery.get(poolKey(r.token0, r.token1, r.fee));
    if (!pool || r.liquidity === 0n) continue;
    for (const tick of [r.tickLower, r.tickUpper]) {
      const key = `${pool.toLowerCase()}:${tick}`;
      if (seenTick.has(key)) continue;
      seenTick.add(key);
      tickJobs.push({ pool, tick, key });
    }
  }
  if (tickJobs.length > 0) {
    try {
      const mc = await client.multicall({
        contracts: tickJobs.map((j) => ({
          address: j.pool,
          abi: poolAbi,
          functionName: 'ticks' as const,
          args: [j.tick] as const,
        })),
        allowFailure: true,
      });
      for (let i = 0; i < tickJobs.length; i++) {
        const r = mc[i];
        if (r?.status !== 'success') continue;
        const t = r.result as readonly unknown[];
        tickOutside.set(tickJobs[i]!.key, {
          o0: t[2] as bigint,
          o1: t[3] as bigint,
        });
      }
    } catch {
      /* fees fall back to tokensOwed only */
    }
  }

  // --- token meta + prices (unique, parallel) ---
  const tokenSet = new Set<string>();
  for (const r of active) {
    tokenSet.add(r.token0.toLowerCase());
    tokenSet.add(r.token1.toLowerCase());
  }
  const tokenAddrs = [...tokenSet] as Address[];
  // re-resolve originals from active
  const addrMap = new Map<string, Address>();
  for (const r of active) {
    addrMap.set(r.token0.toLowerCase(), r.token0);
    addrMap.set(r.token1.toLowerCase(), r.token1);
  }
  const uniqueAddrs = tokenAddrs.map((a) => addrMap.get(a) ?? a);

  const [metas, prices] = await Promise.all([
    Promise.all(uniqueAddrs.map((a) => getTokenMeta(chainId, a))),
    Promise.all(uniqueAddrs.map((a) => getTokenPriceUsd(chainId, a))),
  ]);
  const metaBy = new Map(uniqueAddrs.map((a, i) => [a.toLowerCase(), metas[i]!]));
  const priceBy = new Map(uniqueAddrs.map((a, i) => [a.toLowerCase(), prices[i]]));

  // --- assemble ---
  const out: OnChainPosition[] = [];
  for (const r of active) {
    const meta0 = metaBy.get(r.token0.toLowerCase())!;
    const meta1 = metaBy.get(r.token1.toLowerCase())!;
    const poolAddress =
      poolByQuery.get(poolKey(r.token0, r.token1, r.fee)) ?? null;
    const state = poolAddress
      ? poolState.get(poolAddress.toLowerCase())
      : undefined;

    let currentTick = 0;
    let amount0 = 0n;
    let amount1 = 0n;
    let inRange = false;
    let tokensOwed0 = r.tokensOwed0Stored;
    let tokensOwed1 = r.tokensOwed1Stored;

    if (poolAddress && state && r.liquidity > 0n) {
      currentTick = state.tick;
      inRange = currentTick >= r.tickLower && currentTick < r.tickUpper;
      const am = amountsFromSdk({
        chainId,
        token0: r.token0,
        token1: r.token1,
        decimals0: meta0.decimals,
        decimals1: meta1.decimals,
        symbol0: meta0.symbol,
        symbol1: meta1.symbol,
        name0: meta0.name,
        name1: meta1.name,
        fee: r.fee,
        sqrtPriceX96: state.sqrtPriceX96,
        poolLiquidity: state.poolLiquidity,
        currentTick,
        liquidity: r.liquidity,
        tickLower: r.tickLower,
        tickUpper: r.tickUpper,
      });
      amount0 = am.amount0;
      amount1 = am.amount1;

      const lo = tickOutside.get(`${poolAddress.toLowerCase()}:${r.tickLower}`);
      const hi = tickOutside.get(`${poolAddress.toLowerCase()}:${r.tickUpper}`);
      if (lo && hi) {
        const live = computeV3UnclaimedFeesFromData({
          tickLower: r.tickLower,
          tickUpper: r.tickUpper,
          liquidity: r.liquidity,
          feeGrowthInside0LastX128: r.feeGrowthInside0LastX128,
          feeGrowthInside1LastX128: r.feeGrowthInside1LastX128,
          tokensOwed0: r.tokensOwed0Stored,
          tokensOwed1: r.tokensOwed1Stored,
          currentTick,
          feeGrowthGlobal0X128: state.feeGrowthGlobal0X128,
          feeGrowthGlobal1X128: state.feeGrowthGlobal1X128,
          feeGrowthOutside0LowerX128: lo.o0,
          feeGrowthOutside1LowerX128: lo.o1,
          feeGrowthOutside0UpperX128: hi.o0,
          feeGrowthOutside1UpperX128: hi.o1,
        });
        tokensOwed0 = live.fees0;
        tokensOwed1 = live.fees1;
      }
    }

    const a0 = humanToFloat(amount0, meta0.decimals);
    const a1 = humanToFloat(amount1, meta1.decimals);
    const f0 = humanToFloat(tokensOwed0, meta0.decimals);
    const f1 = humanToFloat(tokensOwed1, meta1.decimals);
    const p0 = priceBy.get(r.token0.toLowerCase()) ?? 0;
    const p1 = priceBy.get(r.token1.toLowerCase()) ?? 0;
    const { valueLpAmountsUsd } = await import('./prices.js');
    const marked = valueLpAmountsUsd({
      chainId,
      token0: r.token0,
      token1: r.token1,
      decimals0: meta0.decimals,
      decimals1: meta1.decimals,
      symbol0: meta0.symbol,
      symbol1: meta1.symbol,
      currentTick,
      amount0Human: a0,
      amount1Human: a1,
      fees0Human: f0,
      fees1Human: f1,
      oraclePx0: p0,
      oraclePx1: p1,
    });

    out.push({
      tokenId: r.tokenId,
      chainId,
      protocol: 'v3',
      dex,
      token0: r.token0,
      token1: r.token1,
      fee: r.fee,
      tickLower: r.tickLower,
      tickUpper: r.tickUpper,
      liquidity: r.liquidity,
      tokensOwed0,
      tokensOwed1,
      symbol0: meta0.symbol,
      symbol1: meta1.symbol,
      decimals0: meta0.decimals,
      decimals1: meta1.decimals,
      amount0,
      amount1,
      inRange,
      currentTick,
      poolAddress,
      valueUsd: marked.valueUsd,
      unclaimedFeesUsd: marked.unclaimedFeesUsd,
      amount0Human: a0,
      amount1Human: a1,
    });
  }

  console.log(
    `[list v3 ${dex}] batched n=${out.length} pools=${uniquePools.length} ticks=${tickJobs.length} ${Date.now() - t0}ms`,
  );
  return out;
}

export async function getPosition(
  chainId: SupportedChainId,
  tokenId: bigint,
  dex: DexId = 'uniswap',
): Promise<OnChainPosition | null> {
  const client = getPublicClient(chainId);
  const { npm } = resolveV3Contracts(chainId, dex);
  const hot = getHotWalletAddress().toLowerCase();

  // Ownership first — DB may still list positions from a previous wallet
  try {
    const owner = await client.readContract({
      address: npm,
      abi: npmAbi,
      functionName: 'ownerOf',
      args: [tokenId],
    });
    if ((owner as string).toLowerCase() !== hot) return null;
  } catch {
    return null; // burned / not minted
  }

  const pos = await client.readContract({
    address: npm,
    abi: npmAbi,
    functionName: 'positions',
    args: [tokenId],
  });

  const token0 = pos[2] as Address;
  const token1 = pos[3] as Address;
  const fee = Number(pos[4]);
  const tickLower = Number(pos[5]);
  const tickUpper = Number(pos[6]);
  const liquidity = pos[7] as bigint;
  const feeGrowthInside0LastX128 = pos[8] as bigint;
  const feeGrowthInside1LastX128 = pos[9] as bigint;
  const tokensOwed0Stored = pos[10] as bigint;
  const tokensOwed1Stored = pos[11] as bigint;

  if (liquidity === 0n && tokensOwed0Stored === 0n && tokensOwed1Stored === 0n) {
    return null;
  }

  const [meta0, meta1] = await Promise.all([
    getTokenMeta(chainId, token0),
    getTokenMeta(chainId, token1),
  ]);

  const poolAddress = await resolvePoolFromFactory(chainId, token0, token1, fee, dex);
  let currentTick = 0;
  let amount0 = 0n;
  let amount1 = 0n;
  let inRange = false;
  let tokensOwed0 = tokensOwed0Stored;
  let tokensOwed1 = tokensOwed1Stored;

  if (poolAddress && liquidity > 0n) {
    const [slot0, poolLiquidity] = await Promise.all([
      client.readContract({ address: poolAddress, abi: poolAbi, functionName: 'slot0' }),
      client.readContract({
        address: poolAddress,
        abi: poolAbi,
        functionName: 'liquidity',
      }),
    ]);
    currentTick = Number(slot0[1]);
    inRange = currentTick >= tickLower && currentTick < tickUpper;

    const am = amountsFromSdk({
      chainId,
      token0,
      token1,
      decimals0: meta0.decimals,
      decimals1: meta1.decimals,
      symbol0: meta0.symbol,
      symbol1: meta1.symbol,
      name0: meta0.name,
      name1: meta1.name,
      fee,
      sqrtPriceX96: slot0[0] as bigint,
      poolLiquidity: poolLiquidity as bigint,
      currentTick,
      liquidity,
      tickLower,
      tickUpper,
    });
    amount0 = am.amount0;
    amount1 = am.amount1;

    const live = await computeV3UnclaimedFees({
      chainId,
      poolAddress,
      tickLower,
      tickUpper,
      liquidity,
      feeGrowthInside0LastX128,
      feeGrowthInside1LastX128,
      tokensOwed0: tokensOwed0Stored,
      tokensOwed1: tokensOwed1Stored,
      currentTick,
    });
    tokensOwed0 = live.fees0;
    tokensOwed1 = live.fees1;
  }

  const a0 = humanToFloat(amount0, meta0.decimals);
  const a1 = humanToFloat(amount1, meta1.decimals);
  const f0 = humanToFloat(tokensOwed0, meta0.decimals);
  const f1 = humanToFloat(tokensOwed1, meta1.decimals);

  const [p0, p1] = await Promise.all([
    getTokenPriceUsd(chainId, token0),
    getTokenPriceUsd(chainId, token1),
  ]);
  const { valueLpAmountsUsd } = await import('./prices.js');
  const marked = valueLpAmountsUsd({
    chainId,
    token0,
    token1,
    decimals0: meta0.decimals,
    decimals1: meta1.decimals,
    symbol0: meta0.symbol,
    symbol1: meta1.symbol,
    currentTick,
    amount0Human: a0,
    amount1Human: a1,
    fees0Human: f0,
    fees1Human: f1,
    oraclePx0: p0,
    oraclePx1: p1,
  });
  const valueUsd = marked.valueUsd;
  const unclaimedFeesUsd = marked.unclaimedFeesUsd;

  return {
    tokenId,
    chainId,
    protocol: 'v3',
    dex,
    token0,
    token1,
    fee,
    tickLower,
    tickUpper,
    liquidity,
    tokensOwed0,
    tokensOwed1,
    symbol0: meta0.symbol,
    symbol1: meta1.symbol,
    decimals0: meta0.decimals,
    decimals1: meta1.decimals,
    amount0,
    amount1,
    inRange,
    currentTick,
    poolAddress,
    valueUsd,
    unclaimedFeesUsd,
    amount0Human: a0,
    amount1Human: a1,
  };
}

export async function listPositions(chainId: SupportedChainId): Promise<OnChainPosition[]> {
  const t0 = Date.now();
  const { listV4Positions } = await import('./v4.js');
  const dexes = availableV3Dexes(chainId);

  const [v3ByDex, v4] = await Promise.all([
    Promise.all(
      dexes.map(async (dex) => {
        try {
          const ids = await listNpmTokenIds(chainId, dex);
          const positions = await loadV3PositionsBatched(chainId, ids, dex);
          return { dex, ids, positions };
        } catch (e) {
          console.warn(
            `[list] v3 ${dex} failed`,
            e instanceof Error ? e.message : e,
          );
          return { dex, ids: [] as bigint[], positions: [] as OnChainPosition[] };
        }
      }),
    ),
    listV4Positions(chainId).catch((e) => {
      console.warn('[list] v4 failed', e instanceof Error ? e.message : e);
      return [] as OnChainPosition[];
    }),
  ]);

  const v3 = v3ByDex.flatMap((x) => x.positions);
  const v3IdCount = v3ByDex.reduce((n, x) => n + x.ids.length, 0);
  const dexSummary = v3ByDex.map((x) => `${x.dex}=${x.positions.length}`).join(' ');

  console.log(
    `[list] chain=${chainId} v3=${v3.length}/${v3IdCount} (${dexSummary}) v4=${v4.length} ${Date.now() - t0}ms`,
  );
  return [...v3, ...v4];
}

/**
 * Fast path: query only DB-tracked open positions first using the
 * "trusted-source early exit" pattern.
 *
 * 1. Read open token IDs from local DB (cheap, zero RPC).
 * 2. Query only those specific NFTs on-chain (targeted getPosition).
 * 3. If all are active AND count matches → return immediately (skip full enumeration).
 * 4. If mismatch → fall back to full listPositions() (scan all NFTs).
 * 5. Auto-clean zombie DB entries (positions marked 'open' but dead on-chain).
 *
 * This avoids querying hundreds of closed/stale NFTs when the wallet
 * holds many historical position tokens that are no longer active.
 */
const listFastInflight = new Map<SupportedChainId, Promise<OnChainPosition[]>>();

export async function listPositionsFast(
  chainId: SupportedChainId,
): Promise<OnChainPosition[]> {
  const existing = listFastInflight.get(chainId);
  if (existing) return existing;
  const run = listPositionsFastInner(chainId).finally(() => {
    listFastInflight.delete(chainId);
  });
  listFastInflight.set(chainId, run);
  return run;
}

// Throttle verifikasi kepemilikan empty-shells (lewat Alchemy, ~2s per panggilan).
// Re-verifikasi hanya kalau balanceOf berubah (balanceOf murah) atau tiap 10 menit.
const shellCheckCache = new Map<number, { at: number; bal: number; shells: number; ownedShells: number }>();
const SHELL_CHECK_TTL_MS = 600_000;

// Probe lag event loop: kalau ada tugas sinkron (parse besar / GC / fetch blokir)
// yang menahan loop, kita lihat "lag" di sini. Diagnostik opt-in (LAG_PROBE=1),
// default mati supaya log produksi bersih — pengukuran 2026-10-03 menunjukkan 0 lag.
if (process.env.LAG_PROBE?.trim()) {
  const lagTimer = setInterval(() => {
    const t = Date.now();
    setTimeout(() => {
      const d = Date.now() - t - 1000;
      if (d > 400) console.log(`[lag] event loop tertahan ${d}ms`);
    }, 1000);
  }, 1000);
  if (typeof (lagTimer as { unref?: () => void }).unref === 'function')
    (lagTimer as { unref: () => void }).unref();
}

async function listPositionsFastInner(
  chainId: SupportedChainId,
): Promise<OnChainPosition[]> {
  const t0 = Date.now();
  const dbOpenIds = listTrackedTokenIds(chainId, 'open');

  // No DB-tracked open positions → check if we can skip entirely
  if (dbOpenIds.length === 0) {
    const counts = trackedNftCount(chainId);
    // Full scan — v4 is now fast (skips empty shells), v3 handles balanceOf early-return
    console.log(`[list-fast] chain=${chainId} dbOpen=0 tracked=${counts.total} → hybrid scan`);
    return listPositions(chainId);
  }

  const dexes = availableV3Dexes(chainId);

  // Separate DB positions by protocol to avoid v3/v4 shadowing
  const v3DbIds: string[] = [];
  const v4DbIds: string[] = [];
  const unknownIds: string[] = [];
  for (const id of dbOpenIds) {
    const tracked = getTrackedPosition(id, chainId);
    if (tracked?.protocol === 'v4') {
      v4DbIds.push(id);
    } else if (tracked?.protocol === 'v3') {
      v3DbIds.push(id);
    } else {
      unknownIds.push(id);
    }
  }

  // Track RPC failures separately so we don't zombie-close on transient errors
  const rpcUncertain = new Set<string>();

  // Round 1: query known v3 positions via getPosition (ownership-checked inside)
  const v3Results = await Promise.all(
    [...v3DbIds, ...unknownIds].map(async (tokenIdStr) => {
      const tokenId = BigInt(tokenIdStr);
      let sawRpcError = false;
      for (const dex of dexes) {
        try {
          const pos = await getPosition(chainId, tokenId, dex);
          if (pos) return pos;
        } catch (e) {
          sawRpcError = true;
          console.warn(
            `[list-fast] v3 getPosition #${tokenIdStr} dex=${dex}:`,
            e instanceof Error ? e.message : e,
          );
        }
      }
      // null = not owned / empty on all dexes; only mark uncertain if every attempt errored
      if (sawRpcError) rpcUncertain.add(tokenIdStr);
      return null;
    }),
  );
  const activeV3 = v3Results.filter((p): p is OnChainPosition => p !== null);
  const v3FoundIds = new Set(activeV3.map((p) => p.tokenId.toString()));

  // Round 2: query known v4 positions — getV4Position checks ownerOf == hot wallet
  const v4Candidates = [...v4DbIds, ...unknownIds.filter((id) => !v3FoundIds.has(id))];
  let activeV4: OnChainPosition[] = [];
  const tR1 = Date.now();
  if (v4Candidates.length > 0) {
    // Multicall3: semua kandidat v4 dibaca dalam ~4 panggilan RPC (bukan 5× per posisi).
    const tImp = Date.now();
    const { getV4PositionsBatch } = await import('./v4Batch.js');
    const dImp = Date.now() - tImp;
    if (dImp > 250 && process.env.V4BATCH_LOG?.trim())
      console.log(`[list-fast] import v4Batch ${dImp}ms`);
    let batched: Map<string, OnChainPosition | null> | null = null;
    try {
      batched = await getV4PositionsBatch(chainId, v4Candidates.map((s) => BigInt(s)));
    } catch (e) {
      console.warn(
        '[list-fast] v4 batch gagal → fallback per-posisi:',
        e instanceof Error ? e.message : e,
      );
      batched = null;
    }
    if (batched) {
      for (const tokenIdStr of v4Candidates) {
        const p = batched.get(tokenIdStr);
        if (p) activeV4.push(p);
      }
    } else {
      const { getV4Position } = await import('./v4.js');
      const v4Results = await Promise.all(
        v4Candidates.map(async (tokenIdStr) => {
          try {
            return await getV4Position(chainId, BigInt(tokenIdStr));
          } catch (e) {
            // RPC / rate-limit — keep DB open; don't treat as not-owned
            rpcUncertain.add(tokenIdStr);
            console.warn(
              `[list-fast] v4 getV4Position #${tokenIdStr}:`,
              e instanceof Error ? e.message : e,
            );
            return null;
          }
        }),
      );
      activeV4 = v4Results.filter((p): p is OnChainPosition => p !== null);
    }
  }

  const tR2 = Date.now();
  const allActive = [...activeV3, ...activeV4];
  // Keep open: live positions + ones we couldn't verify (RPC fail)
  const keepOpen = new Set([
    ...allActive.map((p) => p.tokenId.toString()),
    ...rpcUncertain,
  ]);

  // ── Zombie cleanup: EVIDENCE REQUIRED (2026-10-05 incident) ──────────
  // Absence from discovery is NOT proof the NFT is gone. On 2026-10-05 the Alchemy
  // transfer indexer was dead (monthly 429) so the candidate set missed 19 funded
  // NFTs and this cleanup closed all 19 DB rows ($4.47k) — no withdraw tx, no PnL.
  // Now: probe ownerOf for every DB-open id we did NOT verify as live, keep
  // everything owned OR unverifiable, and only close what ownerOf proves is gone.
  // The close itself runs after the balanceOf accounting below and is skipped
  // entirely whenever that accounting is incomplete.
  const closeCandidates = dbOpenIds.filter((id) => !keepOpen.has(id));
  const confirmedGone = new Set<string>();
  if (closeCandidates.length > 0) {
    try {
      const { probeV4Ownership } = await import('./v4.js');
      const probe = await probeV4Ownership(chainId, closeCandidates);
      for (const id of probe.owned) keepOpen.add(id);
      for (const id of probe.unknown) keepOpen.add(id);
      for (const id of probe.gone) confirmedGone.add(id);
      if (probe.unknown.size > 0) {
        console.log(
          `[list-fast] chain=${chainId} zombie-close held: ownerOf unverifiable n=${probe.unknown.size}`,
        );
      }
    } catch (e) {
      for (const id of closeCandidates) keepOpen.add(id);
      console.warn(
        '[list-fast] ownership probe failed → zombie-close skipped:',
        e instanceof Error ? e.message : e,
      );
    }
  }

  // Completeness check: POSM balanceOf counts empty shells too. Comparing
  // bal > activeV4 alone forced a full scan every time shells existed.
  // Cheap-own the shell list, prune stale ones, then only full-scan if bal
  // still exceeds live opens + owned shells (unknown external NFTs).
  let needFullScan = allActive.length === 0 || rpcUncertain.size > 0;
  // POSM balanceOf higher than (live v4 + owned shells) → discovery is provably
  // incomplete this cycle; zombie-close must not run while that is true.
  let balGapOpen = false;
  if (!needFullScan) {
    try {
      const { CHAINS } = await import('../config.js');
      const { getHotWalletAddress, getPublicClient } = await import('./clients.js');
      const { v4PositionManagerAbi } = await import('./abis.js');
      const client = getPublicClient(chainId);
      const owner = getHotWalletAddress();
      const posm = CHAINS[chainId].v4PositionManager;
      const bal = (await client.readContract({
        address: posm,
        abi: v4PositionManagerAbi,
        functionName: 'balanceOf',
        args: [owner],
      })) as bigint;
      const balNum = Number(bal);
      const shells = getEmptyShells(chainId);
      let ownedShells = 0;
      if (shells.size > 0) {
        const cached = shellCheckCache.get(chainId);
        const reusable =
          cached !== undefined &&
          cached.bal === balNum &&
          cached.shells === shells.size &&
          Date.now() - cached.at < SHELL_CHECK_TTL_MS;
        if (reusable && cached) {
          ownedShells = cached.ownedShells;
        } else {
          // ownerOf via Multicall3 (1 panggilan) — jauh lebih murah dari asset-transfers Alchemy (~2s).
          const shellIds = [...shells].map((s) => String(s));
          const tShell = Date.now();
          const res = (await client.multicall({
            allowFailure: true,
            contracts: shellIds.map((id) => ({
              address: posm,
              abi: v4PositionManagerAbi,
              functionName: 'ownerOf' as const,
              args: [BigInt(id)] as const,
            })),
          })) as unknown as { status: string; result?: unknown }[];
          const keep = shellIds.filter((id, i) => {
            const r = res[i];
            return r !== undefined && r.status === 'success' && String(r.result).toLowerCase() === owner.toLowerCase();
          });
          const retain = new Set(keep);
          ownedShells = retain.size;
          const pruned = pruneEmptyShells(chainId, retain);
          shellCheckCache.set(chainId, { at: Date.now(), bal: balNum, shells: shells.size, ownedShells });
          const dtShell = Date.now() - tShell;
          if (pruned > 0) {
            console.log(`[list-fast] chain=${chainId} pruned empty-shells=${pruned} keep=${ownedShells}`);
          }
          if (dtShell > 250) {
            console.log(`[list-fast] chain=${chainId} shell-check(multicall) ${dtShell}ms n=${shellIds.length}`);
          }
        }
      } else {
        shellCheckCache.delete(chainId);
      }
      const accounted = activeV4.length + ownedShells;
      if (balNum > accounted) {
        balGapOpen = true;
        const { shouldAcceptV4BalanceGap } = await import('./v4.js');
        if (shouldAcceptV4BalanceGap(chainId, balNum, accounted)) {
          needFullScan = false;
          console.log(
            `[list-fast] chain=${chainId} accept balanceOf gap bal=${balNum} accounted=${accounted} (recent discover maxed)`,
          );
        } else {
          needFullScan = true;
          console.log(
            `[list-fast] chain=${chainId} incomplete bal=${balNum} activeV4=${activeV4.length} shellsOwned=${ownedShells} → full scan`,
          );
        }
      }
    } catch (e) {
      needFullScan = true;
      balGapOpen = true;
      console.warn(
        '[list-fast] balanceOf check failed',
        e instanceof Error ? e.message : e,
      );
    }
  }

  // Zombie cleanup runs ONLY when discovery is complete (no full scan pending, no
  // open balanceOf gap) and every candidate has positive proof of being gone.
  let zombiesCleaned = 0;
  if (confirmedGone.size > 0) {
    if (needFullScan || balGapOpen) {
      console.log(
        `[list-fast] chain=${chainId} zombie-close skipped n=${confirmedGone.size} (discovery incomplete fullScan=${needFullScan} gap=${balGapOpen})`,
      );
    } else {
      zombiesCleaned = markZombieClosed(chainId, keepOpen);
      if (zombiesCleaned > 0) {
        console.log(`[list-fast] chain=${chainId} zombies cleaned=${zombiesCleaned}`);
      }
    }
  }

  const tBal = Date.now();
  if (!needFullScan) {
    console.log(
      `[${new Date().toISOString().slice(11, 19)}] [list-fast] chain=${chainId} targeted=${allActive.length} v3=${activeV3.length} v4=${activeV4.length} zombies=${zombiesCleaned} uncertain=${rpcUncertain.size} ${Date.now() - t0}ms (r1=${tR1 - t0} r2=${tR2 - tR1} bal=${tBal - tR2})`,
    );
    return allActive;
  }

  // If targeted already found live positions and the only issue is uncertainty,
  // still prefer returning them when full scan would be for "missing" shells only —
  // but when needFullScan is set we must discover unknowns.
  console.log(
    `[list-fast] chain=${chainId} targeted=${allActive.length}/${dbOpenIds.length} → full scan`,
  );
  const full = await listPositions(chainId);
  console.log(`[list-fast] chain=${chainId} full total=${full.length} ${Date.now() - t0}ms`);
  return full;
}

/** Prefer non-wrapped symbol as display name */
function displayName(p: OnChainPosition): string {
  const wrapped = new Set(['WETH', 'WBNB', 'ETH', 'BNB', 'USDC', 'USDG', 'USDT']);
  if (!wrapped.has(p.symbol0.toUpperCase())) return p.symbol0;
  if (!wrapped.has(p.symbol1.toUpperCase())) return p.symbol1;
  return `${p.symbol0}/${p.symbol1}`;
}

/**
 * Compact one-liner:
 * CashDog | Age: 2h | Val: E 0.0096 ($32) | Unclaimed: E 0.0001 ($0.34) | PnL: -12.50% | 🟢 IN | Range: …
 */
export async function formatPositionLine(
  p: OnChainPosition,
  opts?: {
    /**
     * PnL % for the logical position this line represents. Pass this for a bid-ask
     * ladder: the line is rendered from rung 0, but rung 0 is the widest and shallowest
     * rung, so its own PnL reads near-flat while the filled near rungs sit deep
     * underwater. The caller sums across rungs and passes the real number.
     */
     pnlPctOverride?: number | null;
    /**
     * Value and unclaimed fees for the logical position, summed across a ladder's rungs.
     *
     * Same reason as pnlPctOverride: the line is rendered from rung 0, which holds only
     * its own slice of the deposit — about 40% of it — so an unoverridden ladder reports
     * well under half its real size on the one number the user scans for.
     */
    valueUsdOverride?: number;
    unclaimedUsdOverride?: number;
  },
): Promise<string> {
  const venue =
    p.protocol === 'v4'
      ? 'v4'
      : p.dex === 'pancakeswap'
        ? 'PCS'
        : 'v3';
  const name = `${displayName(p)} [${venue}]`;
  const opened = getPositionOpenedAt(p.chainId, p.tokenId.toString());
  const age = formatAge(opened);

  const nPx = (await getTokenPriceUsd(p.chainId, CHAINS[p.chainId].wrapped)) ?? 0;

  // Same USD mark as list/load (pool-spot for meme/stable). PnL must use these figures —
  // old path recomputed Val via ETH×DexScreener after PnL, so % disagreed with $ shown.
  let valueUsd = p.valueUsd;
  let unclaimedUsd = p.unclaimedFeesUsd;

  if (opts?.valueUsdOverride != null) valueUsd = opts.valueUsdOverride;
  if (opts?.unclaimedUsdOverride != null) unclaimedUsd = opts.unclaimedUsdOverride;

  const valNative = nPx > 0 ? valueUsd / nPx : 0;
  const unclNative = nPx > 0 ? unclaimedUsd / nPx : 0;

  const pnl =
    opts && 'pnlPctOverride' in opts && opts.pnlPctOverride != null
      ? { pnlPct: opts.pnlPctOverride }
      : await computePositionPnl(p.chainId, p.tokenId, {
          valueUsd,
          unclaimedFeesUsd: unclaimedUsd,
        });

  const valE = formatEthVal(valNative, p.chainId);
  const unclE = formatEthVal(unclNative, p.chainId);
  const valStr = valueUsd > 0 ? `${valE} (${formatUsd(valueUsd)})` : valE;
  const unclStr =
    unclaimedUsd > 0 ? `${unclE} (${formatUsd(unclaimedUsd)})` : unclE;

  const effPnlPct = pnl.pnlPct;
  const pnlStr =
    effPnlPct != null
      ? `${effPnlPct >= 0 ? '+' : ''}${effPnlPct.toFixed(2)}%`
      : 'n/a';
  const status = p.inRange ? '🟢 IN' : '🔴 OUT';

  const range = formatCompactRange({
    chainId: p.chainId,
    token0: p.token0,
    token1: p.token1,
    decimals0: p.decimals0,
    decimals1: p.decimals1,
    symbol0: p.symbol0,
    symbol1: p.symbol1,
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    currentTick: p.currentTick,
  });

  const link = uniswapPositionUrl(
    p.chainId,
    p.tokenId,
    p.protocol,
    p.dex ?? 'uniswap',
  );

  if (opts?.valueUsdOverride == null) p.valueUsd = valueUsd;
  if (opts?.unclaimedUsdOverride == null) p.unclaimedFeesUsd = unclaimedUsd;

  return (
    `${name} | Age: ${age} | Val: ${valStr} | Unclaimed: ${unclStr} | PnL: ${pnlStr} | ${status} | Range: ${range}\n` +
    `${link}`
  );
}

// silence unused
void formatUnits;
void humanToFloat;
