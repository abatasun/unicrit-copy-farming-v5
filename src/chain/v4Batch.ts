// v4Batch.ts — baca posisi v4 secara batch via Multicall3 (aggregate3).
// 12 posisi: ~4 panggilan RPC, bukan ~60 round-trip. Matematika tetap di getV4Position.
import type { Address, Hex } from 'viem';
import type { SupportedChainId } from '../config.js';
import { getPublicClient, getHotWalletAddress } from './clients.js';
import { CHAINS } from '../config.js';
import { v4PositionManagerAbi, stateViewAbi } from './abis.js';
import { getV4Position, computePoolId, decodeV4PositionInfo } from './v4.js';
import type { OnChainPosition } from './positions.js';
import { readKey, setReadCache, entryFromMulticall } from './readBatch.js';

type Spec = { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] };

const inflight = new Map<string, Promise<Map<string, OnChainPosition | null>>>();

/**
 * Single-flight: refresh loop + watcher TPSL bisa memanggil batch identik bersamaan.
 * Tanpa ini dua batch jalan paralel dan provider mengantre.
 */
export async function getV4PositionsBatch(
  chainId: SupportedChainId,
  tokenIds: bigint[],
  opts?: { owner?: Address; skipOwnerCheck?: boolean },
): Promise<Map<string, OnChainPosition | null>> {
  const key = `${chainId}:${opts?.skipOwnerCheck ? 1 : 0}:${(opts?.owner ?? '').toLowerCase()}:${[...tokenIds].map((t) => t.toString()).sort().join(',')}`;
  const ex = inflight.get(key);
  if (ex) {
    const waited = await ex;
    console.log(`[v4batch] single-flight dipakai bersamaan n=${tokenIds.length}`);
    return waited;
  }
  const tW = Date.now();
  const p = runBatch(chainId, tokenIds, opts).finally(() => {
    const total = Date.now() - tW;
    inflight.delete(key);
    if (total > 400) console.log(`[v4batch] total ${total}ms n=${tokenIds.length}`);
  });
  inflight.set(key, p);
  return p;
}

async function runBatch(
  chainId: SupportedChainId,
  tokenIds: bigint[],
  opts?: { owner?: Address; skipOwnerCheck?: boolean },
): Promise<Map<string, OnChainPosition | null>> {
  const out = new Map<string, OnChainPosition | null>();
  if (tokenIds.length === 0) return out;
 if (tokenIds.length === 1) {
    const only = tokenIds[0] as bigint;
    out.set(only.toString(), await getV4Position(chainId, only, opts));
    return out;
  }

  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager as Address;
  const stateView = CHAINS[chainId].v4StateView as Address;
  const skipOwner = opts?.skipOwnerCheck === true;
  const expectedOwner = skipOwner ? null : (opts?.owner ?? getHotWalletAddress()).toLowerCase();
  const entries = new Map<string, ReturnType<typeof entryFromMulticall>>();
  const put = (s: Spec, r: unknown) => entries.set(readKey(s), entryFromMulticall(r as never));
  const M = { w1: 0, w2: 0, w3: 0, w4: 0, hyd: 0 };

  // Gelombang 1 — ownerOf
  const w1: Spec[] = tokenIds.map((id) => ({
    address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id],
  }));
  const tA = Date.now();
  const r1 = await callChunked(client, w1);
  M.w1 = Date.now() - tA;
  w1.forEach((s, i) => put(s, r1[i]));

  const owned: bigint[] = [];
  tokenIds.forEach((id, i) => {
    const r = r1[i] as { status: string; result?: unknown };
    if (r && r.status === 'success') {
      const own = String(r.result).toLowerCase();
      if (!expectedOwner || own === expectedOwner) owned.push(id);
    } else if (skipOwner) {
      owned.push(id);
    }
  });
  if (owned.length === 0) {
    tokenIds.forEach((id) => out.set(id.toString(), null));
    return out;
  }

  // Gelombang 2 — getPoolAndPositionInfo + getPositionLiquidity
  const w2: Spec[] = [
    ...owned.map((id) => ({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPoolAndPositionInfo', args: [id] })),
    ...owned.map((id) => ({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [id] })),
  ];
  const tB = Date.now();
  const r2 = await callChunked(client, w2);
  M.w2 = Date.now() - tB;
  w2.forEach((s, i) => put(s, r2[i]));
  return finish(chainId, tokenIds, owned, r2, entries, out, opts, M);
}

type Entry = ReturnType<typeof entryFromMulticall>;

/**
 * Multicall dipecah jadi potongan kecil (≤16 sub-call) lalu dijalankan paralel.
 * Alasan: satu aggregate3 raksasa (60 sub-call) membuat provider lambat/timeout
 * (terukur 2-4s sesekali); potongan kecil jauh lebih stabil.
 */
async function callChunked(
  client: ReturnType<typeof getPublicClient>,
  specs: Spec[],
  size = 16,
): Promise<unknown[]> {
  const once = async (c: Spec[]) =>
    (await client.multicall({ allowFailure: true, contracts: c as never })) as unknown[];
  // One retry per chunk: a throttled hop usually succeeds on the next attempt (or the
  // next hop of the fallback transport). Only after that does the caller drop to the
  // slow per-position path.
  const withRetry = async (c: Spec[]): Promise<unknown[]> => {
    try {
      return await once(c);
    } catch (e) {
      console.warn(`[v4batch] chunk retry n=${c.length}: ${e instanceof Error ? e.message : e}`);
      await new Promise((r) => setTimeout(r, 400));
      return await once(c);
    }
  };
  if (specs.length <= size) return withRetry(specs);
  const chunks: Spec[][] = [];
  for (let i = 0; i < specs.length; i += size) chunks.push(specs.slice(i, i + size));
  // Waves of 2 instead of Promise.all(all): avoids the thundering herd that made every
  // chunk time out simultaneously while the provider was throttling.
  const parts: unknown[][] = [];
  for (let i = 0; i < chunks.length; i += 2) {
    parts.push(...(await Promise.all(chunks.slice(i, i + 2).map((c) => withRetry(c)))));
  }
  return parts.flat();
}

async function finish(
  chainId: SupportedChainId,
  tokenIds: bigint[],
  owned: bigint[],
  r2: unknown[],
  entries: Map<string, Entry>,
  out: Map<string, OnChainPosition | null>,
  opts?: { owner?: Address; skipOwnerCheck?: boolean },
  M0?: { w1: number; w2: number; w3: number; w4: number; hyd: number },
): Promise<Map<string, OnChainPosition | null>> {
  const M = M0 ?? { w1: 0, w2: 0, w3: 0, w4: 0, hyd: 0 };
  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager as Address;
  const stateView = CHAINS[chainId].v4StateView as Address;
  const n = owned.length;
  const poolIds = new Map<string, Hex>();
  const ranges = new Map<string, { poolId: Hex; tl: number; tu: number }>();
  const feeItems: { id: bigint; poolId: Hex; tl: number; tu: number }[] = [];

  for (let i = 0; i < n; i++) {
    const a = r2[i] as { status: string; result?: unknown } | undefined;
    const b = r2[n + i] as { status: string; result?: unknown } | undefined;
    if (!a || a.status !== 'success' || !b || b.status !== 'success') continue;
    const pk = (a.result as unknown[])[0] as {
      currency0: Address; currency1: Address; fee: unknown; tickSpacing: unknown; hooks: Address;
    };
    const info = (a.result as unknown[])[1] as bigint;
    const liquidity = b.result as bigint;
    const poolId = computePoolId({
      currency0: pk.currency0, currency1: pk.currency1,
      fee: Number(pk.fee), tickSpacing: Number(pk.tickSpacing), hooks: pk.hooks,
    });
    poolIds.set(poolId.toLowerCase(), poolId);
    if (liquidity > 0n) {
      const { tickLower, tickUpper } = decodeV4PositionInfo(info);
      const rk = `${poolId.toLowerCase()}:${tickLower}:${tickUpper}`;
      if (!ranges.has(rk)) ranges.set(rk, { poolId, tl: tickLower, tu: tickUpper });
      feeItems.push({ id: owned[i] as bigint, poolId, tl: tickLower, tu: tickUpper });
    }
  }
  // Wave 3: slot0 + liquidity per pool unik
  const poolList = [...poolIds.values()];
  const w3 = [
    ...poolList.map((p) => ({ address: stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [p] })),
    ...poolList.map((p) => ({ address: stateView, abi: stateViewAbi, functionName: 'getLiquidity', args: [p] })),
  ];
  if (w3.length) {
    const tC = Date.now();
    const r3 = await callChunked(client, w3);
    M.w3 = Date.now() - tC;
    w3.forEach((s, i) => entries.set(readKey(s), entryFromMulticall(r3[i] as never)));
  }

  // Wave 4: fee growth (per rentang unik) + posisi info (per id)
  const rangeList = [...ranges.values()];
  const salt = (id: bigint): Hex => `0x${id.toString(16).padStart(64, '0')}`;
  const w4 = [
    ...rangeList.map((r) => ({ address: stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [r.poolId, r.tl, r.tu] })),
    ...feeItems.map((f) => ({ address: stateView, abi: stateViewAbi, functionName: 'getPositionInfo', args: [f.poolId, posm, f.tl, f.tu, salt(f.id)] })),
  ];
  if (w4.length) {
    const tD = Date.now();
    const r4 = await callChunked(client, w4);
    M.w4 = Date.now() - tD;
    w4.forEach((s, i) => entries.set(readKey(s), entryFromMulticall(r4[i] as never)));
  }

  // Aktifkan cache hanya selama loop hidrasi: tiap read dilayani memori (0 RPC tambahan).
  const prev = setReadCache(entries);
  const tHyd = Date.now();
  try {
    // Paralel (≤6 sekaligus): read on-chain sudah dari cache batch, sisa kerja adalah
    // meta/price token per posisi (~150-235ms). Sekuensial = 10× itu = 1,5-2,5s.
    const CONC = 12;
    for (let i = 0; i < tokenIds.length; i += CONC) {
      const chunk = tokenIds.slice(i, i + CONC);
      const got = await Promise.all(
        chunk.map(async (id) => [id.toString(), await getV4Position(chainId, id, opts)] as const),
      );
      for (const [k, v] of got) out.set(k, v);
    }
  } finally {
    setReadCache(prev);
  }
  M.hyd = Date.now() - tHyd;
  const totalMs = M.w1 + M.w2 + M.w3 + M.w4 + M.hyd;
  // Ambang log bisa diatur tanpa rebuild (default 400ms); V4BATCH_LOG=1 = selalu log.
  const warnMs = Number(process.env.V4BATCH_WARN_MS ?? 400);
  if (totalMs > warnMs || (process.env.V4BATCH_LOG?.trim() && totalMs > 150)) {
    console.log(
      `[v4batch] lambat total=${totalMs}ms owners=${M.w1} pool=${M.w2} state=${M.w3} fees=${M.w4} hydrate=${M.hyd} n=${tokenIds.length}`,
    );
  }
  return out;
}
