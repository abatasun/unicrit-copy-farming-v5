/**
 * newPoolApr.ts — estimasi APR pool BARU (<3 hari, belum terindeks Krystal).
 *
 * Sumber resep terverifikasi (kasus UPAY 2026-10-06, skill lp-pool-discovery):
 *   fee/hari = vol24 × fee_asumsi ; APR ≈ fee/hari ÷ TVL × 365
 *   3 skenario fee: 0,25% / 1% / 5% (v3/v4 robinhood umumnya 0,25-1%).
 *
 * Prinsip rumah: fail-open (error → null, TIDAK pernah throw), dedupe cache,
 * jangan pernah mengarang APR terukur — label ESTIMASI selalu.
 */
import { fetchTokenPairs, type DexPair } from '../price/dexscreener.js';
import type { SupportedChainId } from '../config.js';

const CHAIN_SLUG: Record<number, string> = { 4663: 'robinhood', 8453: 'base', 56: 'bsc' };
const FEE_SCENARIOS = [0.0025, 0.01, 0.05] as const;

export type NewPoolAprEst = {
  pairLabel: string;
  poolAddress: string;
  memeCa: string;
  liqUsd: number;
  vol24Usd: number;
  volTvlRatio: number;
  /** umur pool dalam hari */
  ageDays: number;
  /** APR estimasi per skenario fee (persen), urut 0,25% / 1% / 5% */
  aprScenarios: number[];
  chg24: number;
  buys24: number;
  sells24: number;
  /** true = sells/buys ≥3× → pola dump/wash indikasi */
  washSuspect: boolean;
  link: string;
};

const cache = new Map<string, { at: number; est: NewPoolAprEst | null }>();
const CACHE_MS = 10 * 60_000;

/** Rasio vol24/TVL → APR% per skenario fee. TVL 0 → 0 (jangan bagi nol). */
function estimateAprs(vol24: number, tvl: number): number[] {
  if (!(tvl > 0) || !(vol24 > 0)) return [0, 0, 0];
  return FEE_SCENARIOS.map((fee) => ((vol24 * fee) / tvl) * 365 * 100);
}

/** Pilih pair terbaik: likuiditas tertinggi di chain yang diminta. */
function pickPair(pairs: DexPair[], chainId: SupportedChainId): DexPair | null {
  const slug = CHAIN_SLUG[chainId];
  const inChain = pairs.filter((p) => p.chainId === slug && (p.liquidity?.usd ?? 0) > 0);
  if (!inChain.length) return null;
  return inChain.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]!;
}

/**
 * Estimasi APR untuk satu CA token meme (pool-nya diambil dari DexScreener).
 * null = tidak ada pair berlikuiditas / error — caller tampilkan "tak terbaca".
 */
export async function estimateNewPoolApr(
  chainId: SupportedChainId,
  memeCa: string,
): Promise<NewPoolAprEst | null> {
  const key = `${chainId}:${memeCa.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.est;
  try {
    const pairs = await fetchTokenPairs(memeCa);
    const pair = pickPair(pairs, chainId);
    if (!pair) {
      cache.set(key, { at: Date.now(), est: null });
      return null;
    }
    const liq = pair.liquidity?.usd ?? 0;
    const vol24 = pair.volume?.h24 ?? 0;
    const ageDays = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 86_400_000 : 0;
    const buys = pair.txns?.h24?.buys ?? 0;
    const sells = pair.txns?.h24?.sells ?? 0;
    const est: NewPoolAprEst = {
      pairLabel: `${pair.baseToken?.symbol ?? '?'}/${pair.quoteToken?.symbol ?? '?'}`,
      poolAddress: pair.pairAddress,
      memeCa,
      liqUsd: liq,
      vol24Usd: vol24,
      volTvlRatio: liq > 0 ? vol24 / liq : 0,
      ageDays,
      aprScenarios: estimateAprs(vol24, liq),
      chg24: pair.priceChange?.h24 ?? 0,
      buys24: buys,
      sells24: sells,
      washSuspect: buys > 0 && sells >= buys * 3,
      link: pair.url ?? '',
    };
    cache.set(key, { at: Date.now(), est });
    return est;
  } catch {
    cache.set(key, { at: Date.now(), est: null });
    return null;
  }
}

/** Baris ringkas utk kartu /apr — selalu berlabel estimasi + risiko. */
export function newPoolAprLine(est: NewPoolAprEst): string {
  const [lo, mid] = est.aprScenarios;
  const age = est.ageDays < 1 ? '<1h' : est.ageDays < 3 ? `${est.ageDays.toFixed(1)}d` : `${Math.round(est.ageDays)}d`;
  const risk: string[] = [];
  if (est.ageDays < 7) risk.push('umur <7d (spike≠yield)');
  if (est.chg24 >= 100) risk.push(`pump +${est.chg24.toFixed(0)}% (risiko IL)`);
  if (est.washSuspect) risk.push('sells≥3×buys (wash?)');
  const riskTxt = risk.length ? ` · ⚠️ ${risk.join(' · ')}` : '';
  return (
    `🧮 <b>${esc2(est.pairLabel)}</b> ESTIMASI (fee 0,25%–1%): ` +
    `APR ~${fmtApr(lo)}–${fmtApr(mid)}` +
    ` · TVL ${fmtUsd(est.liqUsd)} · vol24 ${fmtUsd(est.vol24Usd)} (${est.volTvlRatio.toFixed(1)}×) · umur ${age}` +
    riskTxt
  );
}

function fmtApr(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M%`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k%`;
  return `${n.toFixed(0)}%`;
}
function fmtUsd(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}
function esc2(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
