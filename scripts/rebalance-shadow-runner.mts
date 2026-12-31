/**
 * rebalance-shadow-runner.mts — Fase 1 rebalancing: SHADOW runner (read-only).
 *
 * Loop per posisi open (chain 4663):
 *   1. Ambil posisi open dari ledger DB (TrackedPosition: side, ticks, umur).
 *   2. Ambil data on-chain via listPositionsFast (currentTick, nilai, fee).
 *   3. Ambil data pasar DexScreener per pool (priceChange, vol, TVL) — fail-open.
 *   4. decideRebalance() → logRebalanceShadow() (JSONL, dedupe, fail-open).
 * TIDAK ADA eksekusi/transaksi. Aktivasi live butuh studi n≥30 (aturan rumah).
 *
 * Cron: setiap 30 menit, silent. Log: data/rebalance_shadow/rebalance_shadow.jsonl
 * (di-gitignore). Jalankan manual: ./node_modules/.bin/tsx scripts/rebalance-shadow-runner.mts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
dotenv.config({ path: '.env' });

const { listTrackedPositions } = await import('../src/db/index.js');
const { listPositionsFast } = await import('../src/chain/positions.js');
const { widthPercentFromTicks, sideRangePercent } = await import('../src/chain/copyFarm.js');
const { fetchPairByAddress, fetchTokenPairs } = await import('../src/price/dexscreener.js');
const {
  decideRebalance,
  logRebalanceShadow,
  rebalanceShadowPath,
} = await import('../src/bot/rebalanceAdvisor.js');

const CHAIN = 4663 as const;

function nonNull(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

type MarketData = {
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  volume24hUsd: number | null;
  tvlUsd: number | null;
};

async function marketForPool(
  poolAddress: string | null,
  memeCa: string | null,
): Promise<MarketData> {
  const empty: MarketData = { priceChangeH1: null, priceChangeH24: null, volume24hUsd: null, tvlUsd: null };
  try {
    let pair = poolAddress ? await fetchPairByAddress(CHAIN, poolAddress) : null;
    if (!pair && memeCa) {
      const pairs = await fetchTokenPairs(memeCa).catch(() => []);
      pair = pairs[0] ?? null;
    }
    if (!pair) return empty;
    return {
      priceChangeH1: nonNull(pair.priceChange?.h1),
      priceChangeH24: nonNull(pair.priceChange?.h24),
      volume24hUsd: nonNull(pair.volume?.h24),
      tvlUsd: nonNull(pair.liquidity?.usd),
    };
  } catch {
    return empty; // fail-open: tanpa data pasar → trigger pasar nonaktif
  }
}

// --- liveYieldPct: delta fee per satuan waktu antar-run (state persist) ---
// Semantik (dok. advisor): "Yield live sejak pengukuran sebelumnya, %/dep-hari".
// Rumus: ΔfeeUsd / valUsd × 100 / (Δt jam / 24). State per unitKey disimpan
// di data/rebalance_shadow/live_yield_state.json (tmp+rename, fail-open).
type YieldState = { ts: number; feeUsd: number };

function yieldStatePath(): string {
  return path.resolve(process.cwd(), 'data', 'rebalance_shadow', 'live_yield_state.json');
}

function loadYieldState(): Record<string, YieldState> {
  try {
    return JSON.parse(fs.readFileSync(yieldStatePath(), 'utf8')) as Record<string, YieldState>;
  } catch {
    return {}; // belum ada / korup → mulai kosong (fail-open)
  }
}

function saveYieldState(state: Record<string, YieldState>): void {
  try {
    fs.mkdirSync(path.dirname(yieldStatePath()), { recursive: true });
    const tmp = `${yieldStatePath()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, yieldStatePath());
  } catch (e) {
    console.warn('[rebalance-shadow] state liveYield gagal disimpan (fail-open):', e instanceof Error ? e.message : e);
  }
}

/**
 * Hitung liveYieldPct dari snapshot sebelumnya → snapshot sekarang.
 * null = tak bisa dihitung (run pertama, Δt ≤ 0, fee mundur, atau valUsd kotor).
 * Row selalu di-update ke snapshot sekarang supaya siklus berikutnya jalan.
 */
function computeLiveYield(
  state: Record<string, YieldState>,
  unitKey: string,
  feeUsd: number | null,
  valUsd: number | null,
  nowMs: number,
): number | null {
  const prev = state[unitKey];
  state[unitKey] = { ts: nowMs, feeUsd: feeUsd ?? 0 };
  if (!prev || feeUsd == null || valUsd == null || valUsd <= 0) return null;
  const dtHours = (nowMs - prev.ts) / 3_600_000;
  if (!(dtHours > 0.01) || dtHours > 48) return null; // gap aneh → jangan hitung
  const dFee = feeUsd - prev.feeUsd;
  if (!(dFee > 0)) return null; // fee stagnan/mundur (auto-collect, data antar-jemput) → null
  return (dFee / valUsd) * 100 / (dtHours / 24);
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const tracked = listTrackedPositions(CHAIN, 'open');
  if (tracked.length === 0) {
    console.log('[rebalance-shadow] tidak ada posisi open — selesai');
    return;
  }
  const byTokenId = new Map(tracked.map((t) => [t.tokenId, t]));

  const live = await listPositionsFast(CHAIN).catch((e) => {
    console.warn('[rebalance-shadow] listPositionsFast gagal:', e instanceof Error ? e.message : e);
    return [];
  });
  const liveById = new Map(live.map((p) => [String(p.tokenId), p]));

  // Kelompokkan per pool supaya fetch pasar tidak berulang (rate limit P3).
  const marketCache = new Map<string, Promise<MarketData>>();
  const marketFor = (pool: string | null, ca: string | null): Promise<MarketData> => {
    const key = `${pool ?? ''}|${ca ?? ''}`;
    let m = marketCache.get(key);
    if (!m) {
      m = marketForPool(pool, ca);
      marketCache.set(key, m);
    }
    return m;
  };

  const yieldState = loadYieldState();
  let logged = 0;
  let skippedNoLive = 0;
  for (const tp of tracked) {
    const ocp = liveById.get(tp.tokenId);
    if (!ocp) {
      skippedNoLive++;
      continue; // posisi ledger tidak ketemu on-chain (stale) — abaikan senyap
    }
    const side = tp.side === 'ask' ? 'ask' : 'bid';
    const widthPercent = widthPercentFromTicks(tp.tickLower ?? 0, tp.tickUpper ?? 1);
    const s = sideRangePercent(ocp);

    // CA meme = token non-stable di pasangan (untuk fallback fetch pasar).
    const stable0 = /^(USDG|USDC|USDT|DAI|USD1|WETH|ETH)$/i.test(ocp.symbol0);
    const memeCa = stable0 ? ocp.token1 : ocp.token0;
    const pool = ocp.poolAddress ? String(ocp.poolAddress) : tp.poolAddress;

    const md = await marketFor(pool, memeCa);

    // Fee kumulatif % deposit (unclaimed saja — auto-collect belum terhitung).
    const feeUsd = nonNull(ocp.unclaimedFeesUsd) ?? 0;
    const valUsd = nonNull(ocp.valueUsd);
    const ageHours = tp.openedAt > 0 ? (Date.now() - tp.openedAt) / 3_600_000 : null;
    const days = ageHours != null ? ageHours / 24 : null;
    const cumYieldPct =
      feeUsd > 0 && valUsd != null && valUsd > 0 && days != null && days > 0
        ? (feeUsd / valUsd) * 100 / days
        : null;

    // liveYieldPct: laju fee antar-run (30m) dari state persist — null saat
    // run pertama / Δt jelek; mulai terisi dari run kedua setelah patch ini.
    const liveYieldPct = computeLiveYield(yieldState, `${CHAIN}:${tp.tokenId}`, feeUsd, valUsd, Date.now());

    const plan = decideRebalance({
      side,
      sideRangePct: s,
      widthPercent,
      liveYieldPct,
      cumYieldPct,
      feePct: valUsd != null && valUsd > 0 ? (feeUsd / valUsd) * 100 : 0,
      ageHours,
      priceChangeH1: md.priceChangeH1,
      priceChangeH24: md.priceChangeH24,
      volume24hUsd: md.volume24hUsd,
      tvlUsd: md.tvlUsd,
      currentIlPct: null, // butuh harga entry eksak; hook tersedia untuk Fase 2
    });

    logRebalanceShadow({
      ts: Date.now(),
      unitKey: `${CHAIN}:${tp.tokenId}`,
      chainId: CHAIN,
      tokenId: tp.tokenId,
      poolAddress: pool ?? null,
      symbol: (stable0 ? ocp.symbol1 : ocp.symbol0) ?? null,
      side,
      mode: 'shadow',
      sideRangePct: s,
      widthPercent,
      inRange: ocp.inRange,
      ageHours,
      liveYieldPct,
      cumYieldPct,
      feePct: valUsd != null && valUsd > 0 ? (feeUsd / valUsd) * 100 : 0,
      currentIlPct: null,
      priceChangeH1: md.priceChangeH1,
      priceChangeH24: md.priceChangeH24,
      volume24hUsd: md.volume24hUsd,
      tvlUsd: md.tvlUsd,
      action: plan.action,
      trigger: plan.trigger,
      reason: plan.reason,
      priority: plan.priority,
      utilization: plan.utilization,
      estCostPct: plan.estCostPct,
      netBenefitPct: plan.netBenefitPct,
      positionValueUsd: valUsd,
    });
    logged++;
    console.log(
      `[rebalance-shadow] ${tp.tokenId} ${stable0 ? ocp.symbol1 : ocp.symbol0} ${side} s=${s.toFixed(1)}% w=${widthPercent}% util=${plan.utilization != null ? (plan.utilization * 100).toFixed(0) + '%' : 'n/a'} → ${plan.action}/${plan.trigger}`,
    );
  }

  saveYieldState(yieldState);
  console.log(
    `[rebalance-shadow] selesai: ${logged} plan dicatat, ${skippedNoLive} tanpa data on-chain, ${((Date.now() - t0) / 1000).toFixed(1)}s → ${rebalanceShadowPath()}`,
  );
}

main().catch((e) => {
  console.error('[rebalance-shadow] FATAL:', e instanceof Error ? e.message : e);
  process.exit(1);
});
