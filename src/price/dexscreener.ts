import type { Address } from 'viem';
import {
  availableV3Dexes,
  CHAINS,
  type DexId,
  type SupportedChainId,
} from '../config.js';

export type DexPair = {
  chainId: string;
  dexId: string;
  pairAddress: string;
  labels?: string[];
  baseToken: { address: string; symbol: string; name: string };
  quoteToken: { address: string; symbol: string; name: string };
  priceUsd?: string;
  priceNative?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  volume?: { h24?: number; h6?: number; h1?: number; m5?: number };
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  txns?: {
    m5?: { buys?: number; sells?: number };
    h1?: { buys?: number; sells?: number };
    h6?: { buys?: number; sells?: number };
    h24?: { buys?: number; sells?: number };
  };
  pairCreatedAt?: number;
  marketCap?: number;
  fdv?: number;
  feeTier?: number | string;
  url?: string;
};

const priceCache = new Map<string, { usd: number; at: number }>();
const CACHE_MS = 60_000; // 60s — enough for /list to reuse prices across positions

// P3 (2026-12-30): shared token-bucket rate limiter. Semua komponen (list-fast,
// tpsl measure, security gate, advisor, preview mint) berebut kuota DexScreener
// yang sama via IP egress bersama; burst paralel → 429 → retry → handler lambat.
// Kuota publik DexScreener ~300 req/min → jaga 4 req/s + burst 8, FIFO adil.
const DS_RPS = 4;
const DS_BURST = 8;
const dsTokens: { n: number; at: number } = { n: DS_BURST, at: Date.now() };
let dsQueue: Promise<void> = Promise.resolve();

function dsRefill(): void {
  const now = Date.now();
  const gain = ((now - dsTokens.at) / 1000) * DS_RPS;
  if (gain > 0) {
    dsTokens.n = Math.min(DS_BURST, dsTokens.n + gain);
    dsTokens.at = now;
  }
}

/** Ambil giliran + token (serial via antrean FIFO; kritikal hanya sleep, tanpa I/O). */
async function dsThrottle(): Promise<void> {
  const run = dsQueue.then(async () => {
    for (;;) {
      dsRefill();
      if (dsTokens.n >= 1) {
        dsTokens.n -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - dsTokens.n) / DS_RPS) * 1000) + 15;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  });
  dsQueue = run.catch(() => {}); // kegagalan pemanggil tak boleh memutus rantai
  return run;
}

/** fetch ber-throttle + retry 429/network (maks 3 percobaan, backoff 0,5–1,2s). */
async function dsFetch(url: string): Promise<Response> {
  await dsThrottle();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (res.status !== 429 || attempt === 3) return res;
      await new Promise((r) =>
        setTimeout(r, 500 + Math.floor(Math.random() * 300) + attempt * 250),
      );
    } catch (e) {
      // FIX 30/12: network error / timeout ("fetch failed") dulu TIDAK di-retry —
      // paste CA saat 429-storm → null → bot salah simpul "tidak ada pool".
      lastErr = e;
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 800 + Math.floor(Math.random() * 400)));
    }
    await dsThrottle(); // ambil token baru utk percobaan berikutnya
  }
  throw lastErr ?? new Error('dsFetch exhausted');
}

function cacheKey(chainId: SupportedChainId, token: string): string {
  return `${chainId}:${token.toLowerCase()}`;
}

export async function fetchTokenPairs(tokenAddress: string): Promise<DexPair[]> {
  const url = `https://api.dexscreener.com/latest/dex/tokens/${tokenAddress}`;
  const res = await dsFetch(url);
  if (!res.ok) throw new Error(`DexScreener error ${res.status}`);
  const data = (await res.json()) as { pairs?: DexPair[] | null };
  return data.pairs ?? [];
}

/** Map DexScreener dexId string → our DexId (or null if unsupported) */
export function pairDexId(pair: DexPair): DexId | null {
  const dex = (pair.dexId ?? '').toLowerCase();
  if (dex === 'uniswap') return 'uniswap';
  // DexScreener uses "pancakeswap" (sometimes "pancake")
  if (dex === 'pancakeswap' || dex === 'pancake' || dex.startsWith('pancakeswap')) {
    return 'pancakeswap';
  }
  return null;
}

function isV3Pair(p: DexPair): boolean {
  const labels = (p.labels ?? []).map((l) => l.toLowerCase());
  // Exclude v2 and v4; accept unlabeled (legacy) or explicit v3
  if (labels.includes('v2') || labels.includes('v4')) return false;
  if (labels.length && !labels.includes('v3')) return false;
  // v4 poolIds are 32-byte hex (66 chars incl 0x); v3 addresses are 20-byte
  if ((p.pairAddress?.length ?? 0) > 42) return false;
  return true;
}

/**
 * V3 pairs on our chain for the given venues, sorted by TVL desc.
 * On BSC defaults to Uniswap + PancakeSwap; elsewhere Uniswap only.
 */
export async function fetchV3PoolsForToken(
  chainId: SupportedChainId,
  tokenAddress: Address,
  dexes: DexId[] = availableV3Dexes(chainId),
): Promise<DexPair[]> {
  const slug = CHAINS[chainId].dexscreenerSlug;
  const allowed = new Set(dexes);
  const pairs = await fetchTokenPairs(tokenAddress);
  const filtered = pairs.filter((p) => {
    if (p.chainId?.toLowerCase() !== slug) return false;
    const d = pairDexId(p);
    if (!d || !allowed.has(d)) return false;
    return isV3Pair(p);
  });

  filtered.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  return filtered;
}

/** @deprecated use fetchV3PoolsForToken — Uniswap-only alias */
export async function fetchUniswapV3PoolsForToken(
  chainId: SupportedChainId,
  tokenAddress: Address,
): Promise<DexPair[]> {
  return fetchV3PoolsForToken(chainId, tokenAddress, ['uniswap']);
}

/** Uniswap v4 pairs on our chain (labels include v4; pairAddress is poolId bytes32) */
export async function fetchUniswapV4PoolsForToken(
  chainId: SupportedChainId,
  tokenAddress: Address,
): Promise<DexPair[]> {
  const slug = CHAINS[chainId].dexscreenerSlug;
  const pairs = await fetchTokenPairs(tokenAddress);
  const filtered = pairs.filter((p) => {
    if (p.chainId?.toLowerCase() !== slug) return false;
    const dex = (p.dexId ?? '').toLowerCase();
    if (dex !== 'uniswap') return false;
    const labels = (p.labels ?? []).map((l) => l.toLowerCase());
    if (!labels.includes('v4')) return false;
    return true;
  });

  filtered.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  return filtered;
}

/**
 * Lookup a single pair by address / v4 poolId via DexScreener.
 * Works for v3 pool contracts (0x+40) and v4 poolIds (0x+64).
 */
export async function fetchPairByAddress(
  chainId: SupportedChainId,
  pairAddress: string,
): Promise<DexPair | null> {
  const slug = CHAINS[chainId].dexscreenerSlug;
  const addr = pairAddress.startsWith('0x') ? pairAddress : `0x${pairAddress}`;
  const url = `https://api.dexscreener.com/latest/dex/pairs/${slug}/${addr}`;
  try {
    const res = await dsFetch(url);
    if (!res.ok) return null;
    const data = (await res.json()) as { pair?: DexPair | null; pairs?: DexPair[] | null };
    if (data.pair && data.pair.pairAddress) return data.pair;
    if (data.pairs?.length) return data.pairs[0]!;
    return null;
  } catch {
    return null;
  }
}

/**
 * Extract USD price of `token` from a DexScreener pair.
 * priceUsd is ALWAYS the base token's USD price — never use it blindly for quote tokens.
 */
function priceUsdFromPair(pair: DexPair, tokenAddress: string): number | null {
  const lower = tokenAddress.toLowerCase();
  const base = pair.baseToken?.address?.toLowerCase();
  const quote = pair.quoteToken?.address?.toLowerCase();
  const baseUsd = Number(pair.priceUsd);
  if (!Number.isFinite(baseUsd) || baseUsd <= 0) return null;

  if (base === lower) {
    // Reject garbage DexScreener rows (e.g. scientific junk / mis-scaled)
    if (baseUsd > 1_000_000) return null;
    return baseUsd;
  }

  if (quote === lower) {
    // base priced in quote: priceNative ≈ base/quote (quote units per 1 base)
    // so quoteUsd = baseUsd / priceNative
    const priceNative = Number(pair.priceNative);
    if (Number.isFinite(priceNative) && priceNative > 0) {
      const q = baseUsd / priceNative;
      // Tiny priceNative → absurd quote USD (was poisoning portfolio cache to e+30)
      if (Number.isFinite(q) && q > 0 && q <= 1_000_000) return q;
    }
    // liquidity fallback: quoteUsd ≈ (liq.usd * quote_share) / quote_amount — rough
    const liqUsd = pair.liquidity?.usd;
    const quoteAmt = pair.liquidity?.quote;
    if (liqUsd && quoteAmt && quoteAmt > 0) {
      // assume ~half of pool USD is quote (ok for deep stable/ETH pools only)
      const q = liqUsd / 2 / quoteAmt;
      if (Number.isFinite(q) && q > 0.01 && q <= 1_000_000) return q;
    }
  }
  return null;
}

function scorePairForToken(pair: DexPair, tokenAddress: string): number {
  const lower = tokenAddress.toLowerCase();
  const base = pair.baseToken?.address?.toLowerCase();
  const liq = pair.liquidity?.usd ?? 0;
  // Prefer token as base (priceUsd is direct), then high liquidity
  const baseBoost = base === lower ? 1e12 : 0;
  return baseBoost + liq;
}

const inflight = new Map<string, Promise<number | null>>();

/**
 * Reliable USD price for a token on a chain.
 * Single-flight: saat TTL 60s kedaluwarsa, banyak posisi memanggil ini bersamaan.
 * Tanpa dedupe, N fetch DexScreener jalan paralel dan berebut kuota/latensi.
 * TTL dan nilai TIDAK diubah — hanya panggilan duplikat yang digabung.
 */
export async function getTokenPriceUsd(
  chainId: SupportedChainId,
  tokenAddress: Address,
): Promise<number | null> {
  const c = CHAINS[chainId];
  const resolved: Address =
    tokenAddress.toLowerCase() === '0x0000000000000000000000000000000000000000'
      ? c.wrapped
      : tokenAddress;
  const key = cacheKey(chainId, resolved);
  warmTrack.set(key, { chainId, token: resolved, usedAt: Date.now() });
  const hit = priceCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.usd;
  const ex = inflight.get(key);
  if (ex) return ex;
  const p = loadTokenPriceUsd(chainId, resolved).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/**
 * Force-refresh a token price, ignoring the TTL cache-hit (but still deduping
 * against an in-flight fetch). Dipakai background price warmer supaya jalur tick
 * selalu dapat cache-hit dan tidak pernah membayar latensi network.
 */
export async function refreshTokenPriceUsd(
  chainId: SupportedChainId,
  tokenAddress: Address,
): Promise<number | null> {
  const c = CHAINS[chainId];
  const resolved: Address =
    tokenAddress.toLowerCase() === '0x0000000000000000000000000000000000000000'
      ? c.wrapped
      : tokenAddress;
  const key = cacheKey(chainId, resolved);
  const ex = inflight.get(key);
  if (ex) return ex;
  const p = loadTokenPriceUsd(chainId, resolved, { force: true }).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

// ── Background price warmer ─────────────────────────────────────────────────
// Masalah: priceCache TTL 60s tanpa pemanasan → saat expiry, tick berikutnya
// memicu ~13 fetch DexScreener dan ikut menanggung latensi API (150–900ms).
// Solusi: task kecil di luar jalur tick yang menyegarkan harga token yang sedang
// dipakai SEBELUM TTL habis. TTL & nilai tidak diubah — cache tetap segar, jalur
// keputusan tetap membaca harga asli (bukan stale-by-design).
const WARM_INTERVAL_MS = Math.max(5_000, Number(process.env.PRICE_WARM_INTERVAL_MS) || 10_000);
const WARM_STALE_MS = Math.max(5_000, Number(process.env.PRICE_WARM_STALE_MS) || 40_000);
const WARM_KEEP_MS = Math.max(60_000, Number(process.env.PRICE_WARM_KEEP_MS) || 10 * 60_000);

type WarmTarget = { chainId: SupportedChainId; token: Address; usedAt: number };
const warmTrack = new Map<string, WarmTarget>();
const warmStats = { runs: 0, refreshed: 0, failed: 0, lastN: 0, lastMs: 0 };

let warmTimer: ReturnType<typeof setInterval> | null = null;

export function getPriceWarmStats(): typeof warmStats {
  return { ...warmStats };
}

export function startPriceWarmer(): void {
  if (process.env.PRICE_WARM_DISABLED?.trim()) {
    console.log('[price-warm] disabled via PRICE_WARM_DISABLED');
    return;
  }
  if (warmTimer) return;
  warmTimer = setInterval(() => {
    void warmTick();
  }, WARM_INTERVAL_MS);
  warmTimer.unref?.();
  console.log(
    `[price-warm] start interval=${WARM_INTERVAL_MS}ms stale=${WARM_STALE_MS}ms ttl=${CACHE_MS}ms`,
  );
}

export function stopPriceWarmer(): void {
  if (warmTimer) clearInterval(warmTimer);
  warmTimer = null;
}

async function warmTick(): Promise<void> {
  const now = Date.now();
  const targets: Array<[string, WarmTarget]> = [];
  for (const [k, v] of warmTrack) {
    if (now - v.usedAt > WARM_KEEP_MS) {
      warmTrack.delete(k);
      continue;
    }
    const hit = priceCache.get(k);
    if (hit && now - hit.at < WARM_STALE_MS) continue; // masih segar — tidak perlu fetch
    targets.push([k, v]);
  }
  if (!targets.length) return;

  const t0 = Date.now();
  let ok = 0;
  let fail = 0;
  // Stagger batch kecil supaya tidak memicu rate-limit DexScreener sekaligus.
  for (let i = 0; i < targets.length; i += 5) {
    const chunk = targets.slice(i, i + 5);
    const rs = await Promise.all(
      chunk.map(async ([, v]) => {
        try {
          await refreshTokenPriceUsd(v.chainId, v.token);
          return true;
        } catch {
          return false;
        }
      }),
    );
    for (const r of rs) r ? ok++ : fail++;
    if (i + 5 < targets.length) await new Promise((r) => setTimeout(r, 120));
  }
  warmStats.runs++;
  warmStats.refreshed += ok;
  warmStats.failed += fail;
  warmStats.lastN = targets.length;
  warmStats.lastMs = Date.now() - t0;
  // Default senyap: hanya bersuara kalau ada masalah (fail / lambat sekali).
  // PRICE_WARM_LOG=1 = selalu log; PRICE_WARM_QUIET=1 = selalu senyap.
  const notable = fail > 0 || warmStats.lastMs > 3000 || !!process.env.PRICE_WARM_LOG?.trim();
  if (notable && !process.env.PRICE_WARM_QUIET?.trim()) {
    console.log(`[price-warm] n=${targets.length} ok=${ok} fail=${fail} ms=${warmStats.lastMs}`);
  }
}

async function loadTokenPriceUsd(
  chainId: SupportedChainId,
  tokenAddress: Address,
  opts?: { force?: boolean },
): Promise<number | null> {
  const c = CHAINS[chainId];
  // Native (v4 0x0) prices the same as wrapped
  const resolved: Address =
    tokenAddress.toLowerCase() === '0x0000000000000000000000000000000000000000'
      ? c.wrapped
      : tokenAddress;

  const key = cacheKey(chainId, resolved);
  const hit = priceCache.get(key);
  if (!opts?.force && hit && Date.now() - hit.at < CACHE_MS) return hit.usd;

  const lower = resolved.toLowerCase();

  // Stables
  if (c.usdg && c.usdg.toLowerCase() === lower) {
    priceCache.set(key, { usd: 1, at: Date.now() });
    return 1;
  }
  if (c.usdt && c.usdt.toLowerCase() === lower) {
    priceCache.set(key, { usd: 1, at: Date.now() });
    return 1;
  }
  if (c.usdc && c.usdc.toLowerCase() === lower) {
    priceCache.set(key, { usd: 1, at: Date.now() });
    return 1;
  }

  const slug = c.dexscreenerSlug;
  const pairs = await fetchTokenPairs(resolved);
  const onChain = pairs.filter((p) => p.chainId?.toLowerCase() === slug);
  const candidates = (onChain.length ? onChain : pairs)
    .slice()
    .sort((a, b) => scorePairForToken(b, lower) - scorePairForToken(a, lower));

  for (const pair of candidates) {
    const px = priceUsdFromPair(pair, lower);
    if (px != null && px > 0) {
      // Sanity: WETH/WBNB shouldn't be under $10 or over $1M
      const isWrapped = c.wrapped.toLowerCase() === lower;
      if (isWrapped && (px < 10 || px > 1_000_000)) continue;
      priceCache.set(key, { usd: px, at: Date.now() });
      return px;
    }
  }

  // Wrapped native: try stable pairs explicitly (USDG/WETH, USDT|USDC/WBNB)
  if (c.wrapped.toLowerCase() === lower) {
    const stables = [c.usdg, c.usdt, c.usdc].filter((a): a is typeof c.wrapped => !!a);
    const stable = stables[0];
    if (stable) {
      const stablePairs = await fetchTokenPairs(stable);
      const match = stablePairs
        .filter((p) => p.chainId?.toLowerCase() === slug)
        .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
      for (const pair of match) {
        const px = priceUsdFromPair(pair, lower);
        if (px != null && px > 10 && px < 1_000_000) {
          priceCache.set(key, { usd: px, at: Date.now() });
          return px;
        }
      }
    }
    // Last resort: ETH price from ethereum mainnet WETH
    try {
      const ethPairs = await fetchTokenPairs('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2');
      const ethBest = ethPairs
        .filter((p) => p.chainId === 'ethereum')
        .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      if (ethBest?.priceUsd) {
        const px = Number(ethBest.priceUsd);
        if (px > 10 && px < 1_000_000) {
          priceCache.set(key, { usd: px, at: Date.now() });
          return px;
        }
      }
    } catch {
      /* ignore */
    }
  }

  return null;
}

export async function valueUsd(
  chainId: SupportedChainId,
  tokenAddress: Address,
  amountHuman: number,
): Promise<number> {
  const px = await getTokenPriceUsd(chainId, tokenAddress);
  if (px == null) return 0;
  return amountHuman * px;
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  const abs = Math.abs(n);
  // Corrupt ledger / price blow-ups — don't print "$5e+25M"
  if (abs > 100_000_000) return abs === n ? 'n/a' : '-n/a';
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(n / 1_000).toFixed(2)}k`;
  if (abs >= 1) return `$${n.toFixed(2)}`;
  if (abs >= 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(6)}`;
}

export function formatTvl(n: number | undefined): string {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  return formatUsd(n);
}

/** Clear price cache (e.g. after mint for fresh quotes) */
export function clearPriceCache(): void {
  priceCache.clear();
}
