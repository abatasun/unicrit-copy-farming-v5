/**
 * Krystal LP explorer — Robinhood (chain 4663), top pools by APR.
 *
 * Sumber: API internal SPA Krystal `lp_explorer/top_pools` (HTTP GET, tanpa auth).
 *
 * PENTING (dari verifikasi 2026-10-04):
 *   - Param chain NAMANYA `chainId` (TUNGGAL). Kalau dikasih `chainIds` (plural),
 *     filter DIABAIKAN → hasil campur chain 56/1/8453 dan kelihatan "benar" padahal bukan.
 *   - Page size pakai `limit`. `pageSize` diabaikan → respons ~2.6 MB (2134 pool).
 *     limit=20 → ~25 KB / ~0.15-0.5 s.
 *   - Semua field numerik Krystal berbentuk STRING → wajib di-Number() dengan guard.
 *   - Native ETH dialamatkan `0xeeee…eeee` (pseudo-address, bukan token).
 *
 * Modul ini READ-ONLY: tidak menyentuh state posisi, ledger, atau jalur eksekusi copy-farm.
 */
import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml, numShort, pctShort, usdCompact } from '../gmgn/screener.js';

/**
 * escapeHtml yang aman terhadap `undefined`/`null`.
 * Field Krystal bisa hilang dari respons (token symbol/CA dsb) — tanpa ini
 * `escapeHtml(undefined)` = TypeError dan pesan tidak terkirim sama sekali.
 */
const esc = (v: unknown): string => escapeHtml(v == null ? '' : String(v));

const API_URL = 'https://api.krystal.app/all/v2/lp_explorer/top_pools';

/** DexScreener slug per chain (baca dari config, jangan tebak). */
const DEXSCREENER_BASE_BY_CHAIN: Record<number, string> = {
  4663: 'https://dexscreener.com/robinhood',
  8453: 'https://dexscreener.com/base',
  56: 'https://dexscreener.com/bsc',
};
/**
 * Uniswap app sanggup buka chain 4663 — terverifikasi di browser: URL
 * `/explore/pools/robinhood/<poolId>` render halaman pool ("ABYSS / ETH · Robinhood Chain · v4 · 15%").
 * Route v4 = `/explore/pools/<chainSlug>/<poolId bytes32>`; `poolAddress` Krystal = poolId itu apa adanya.
 */
const UNISWAP_BASE_BY_CHAIN: Record<number, string> = {
  4663: 'https://app.uniswap.org/explore/pools/robinhood',
  8453: 'https://app.uniswap.org/explore/pools/base',
  56: 'https://app.uniswap.org/explore/pools/bsc',
};
/** Label chain buat judul pesan. */
const CHAIN_LABEL: Record<number, string> = { 4663: 'Robinhood', 8453: 'Base', 56: 'BSC' };

const CACHE_MS = 60_000;
const HTTP_TIMEOUT_MS = 12000; // cold-start Krystal bisa ~4s; upstream slow sesaat gampang nembus 6s
const RETRY_DELAY_MS = 500;

const NATIVE_PSEUDO = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

/** Token yang bukan "meme" (quote/major) — dipakai buat milih CA di kolom detail. */
const QUOTE_SYMBOLS = new Set([
  'usdg',
  'usdc',
  'usdce',
  'usdt',
  'usdte',
  'usd',
  'dai',
  'weth',
  'eth',
  'wbnb',
  'bnb',
  'wbtc',
  'btc',
  'wsteth',
  'weeth',
  'cusd',
  'usde',
]);

export type KrystalToken = {
  symbol: string;
  address: string;
  decimals: number;
};

export type KrystalPool = {
  pool: string;
  protocol: string;
  /** LP fee dalam PERSEN (Krystal `lpFee` sudah persen: 0.3 = 0,30%). */
  fee: number;
  /** true = v4 dynamic fee (fee berubah sesuai volatilitas). */
  dynamicFee: boolean;
  tvlUsd: number;
  apr24: number;
  apr7d: number;
  apr30d: number;
  vol24: number;
  fee24: number;
  dd24: number;
  volatility: number;
  hooks: string;
  /** true = hooks 0x0 → LP bebas (mint dari EOA normal OK). */
  freeLp: boolean;
  token0: KrystalToken;
  token1: KrystalToken;
  pairLabel: string;
  memeSymbol: string;
  memeCa: string;
  /** Chart DexScreener (poolId = pairAddress). */
  link: string;
  /** Halaman pool di Uniswap app (trade / add-liquidity) untuk chain 4663. */
  uniLink: string;
};

export type KrystalFilter = {
  freeOnly?: boolean;
  hookOnly?: boolean;
  minTvl?: number;
  minApr?: number;
};

export type KrystalSnapshot = Record<string, { apr24: number; tvl: number; pair: string }>;

function toNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isZeroish(addr: string | undefined | null): boolean {
  if (!addr) return true;
  const a = addr.toLowerCase();
  return a === ZERO_ADDR || /^0x0+$/.test(a);
}

function isQuoteSymbol(symbol: string, address: string): boolean {
  const s = (symbol ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!s) return true;
  if (QUOTE_SYMBOLS.has(s)) return true;
  if (address.toLowerCase() === NATIVE_PSEUDO) return true;
  return false;
}

function mapToken(raw: any): KrystalToken {
  return {
    symbol: String(raw?.symbol ?? '?'),
    address: String(raw?.address ?? ''),
    decimals: toNum(raw?.decimals),
  };
}

function mapPool(raw: any, chainId: number = 4663): KrystalPool {
  const t0 = mapToken(raw?.token0);
  const t1 = mapToken(raw?.token1);
  const hooks = String(raw?.hooks ?? ZERO_ADDR);
  const pool = String(raw?.poolAddress ?? '');
  const protocol = String(raw?.protocol ?? '').toLowerCase();
  const lpFeeRaw = toNum(raw?.lpFee);
  const feeTier = toNum(raw?.feeTier);
  const protocolFee = toNum(raw?.protocolFee);
  // TERVERIFIKASI (2026-10-05): `lpFee` Krystal SUDAH dalam persen.
  //   SHRINU lpFee=0.3 → 0,30% · ABYSS lpFee=15 → 15% · ZERO lpFee=5.9 → 5,90%
  //   feeTier = lpFee + protocolFee (bukan basis 1e6!) → jangan dibagi.
  const fee = lpFeeRaw > 0 ? lpFeeRaw : Math.max(0, feeTier - protocolFee);

  // Pilih CA "meme": token yang bukan quote/major. Kalau dua-duanya non-quote, ambil token1.
  const t0Quote = isQuoteSymbol(t0.symbol, t0.address);
  const t1Quote = isQuoteSymbol(t1.symbol, t1.address);
  let meme = t1;
  if (t0Quote && !t1Quote) meme = t1;
  else if (!t0Quote && t1Quote) meme = t0;
  else if (!t0Quote && !t1Quote) meme = t1;
  else meme = t0Quote ? t1 : t0;
  const memeOk = meme.address && meme.address.toLowerCase() !== NATIVE_PSEUDO;

  return {
    pool,
    protocol,
    fee,
    tvlUsd: toNum(raw?.tvlUsd),
    apr24: toNum(raw?.stat24h?.apr ?? raw?.apr),
    apr7d: toNum(raw?.stat7d?.apr),
    apr30d: toNum(raw?.stat30d?.apr),
    vol24: toNum(raw?.stat24h?.volumeUsd ?? raw?.stat24h?.volume),
    fee24: toNum(raw?.stat24h?.feeUsd),
    dd24: toNum(raw?.drawdown24h),
    volatility: toNum(raw?.priceVolatility),
    hooks,
    freeLp: isZeroish(hooks),
    dynamicFee: raw?.dynamicFee === true,
    token0: t0,
    token1: t1,
    pairLabel: `${t0.symbol}/${t1.symbol}`,
    memeSymbol: memeOk ? meme.symbol : '',
    memeCa: memeOk ? meme.address : '',
    link: pool ? `${DEXSCREENER_BASE_BY_CHAIN[chainId] ?? DEXSCREENER_BASE_BY_CHAIN[4663]}/${pool}` : '',
    uniLink: pool ? `${UNISWAP_BASE_BY_CHAIN[chainId] ?? UNISWAP_BASE_BY_CHAIN[4663]}/${pool}` : '',
  };
}

type CacheEntry = { at: number; pools: KrystalPool[]; raw: number; ms: number };

/** Cache key = `${chainId}:${limit}` — antar-chain tidak saling menimpa. */
const cache = new Map<string, CacheEntry>();

/**
 * Fetch top pools by APR dari Krystal (chain param, default 4663).
 * `limit` dihormati server-side; cache 60 s per (chain, limit).
 */
export async function fetchKrystalTopPools(
  limit = 20,
  opts: { force?: boolean; chainId?: number } = {},
): Promise<{ pools: KrystalPool[]; raw: number; ms: number; cached: boolean }> {
  const chainId = opts.chainId ?? 4663;
  const cacheKey = `${chainId}:${limit}`;
  const hit = cache.get(cacheKey);
  if (!opts.force && hit && Date.now() - hit.at < CACHE_MS) {
    return { pools: hit.pools, raw: hit.raw, ms: hit.ms, cached: true };
  }

  const qs = new URLSearchParams({
    chainId: String(chainId), // ← TUNGGAL, jangan chainIds
    sortBy: 'apr',
    orderBy: 'desc',
    limit: String(limit),
  });
  const url = `${API_URL}?${qs.toString()}`;

  const t0 = Date.now();
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Krystal HTTP ${res.status}`);
      const json = (await res.json()) as { result?: any[] };
      const list = Array.isArray(json?.result) ? json.result : [];
      if (!list.length) throw new Error('Krystal: result kosong');
      const pools = list.map((r) => mapPool(r, chainId)).filter((p) => p.apr24 > 0);
      // Sanity: pastikan memang chain yang diminta (jaga-jaga filter API berubah lagi).
      const wrongChain = list.filter((r) => toNum(r?.chainId) !== chainId).length;
      if (wrongChain > 0) {
        console.warn(`[krystal] ${wrongChain}/${list.length} pool bukan chain ${chainId} — cek param chainId`);
      }
      const ms = Date.now() - t0;
      cache.set(cacheKey, { at: Date.now(), pools, raw: list.length, ms });
      return { pools, raw: list.length, ms, cached: false };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(
    `Krystal gagal: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

export function applyKrystalFilter(pools: KrystalPool[], f: KrystalFilter): KrystalPool[] {
  return pools.filter((p) => {
    if (f.freeOnly && !p.freeLp) return false;
    if (f.hookOnly && p.freeLp) return false;
    if (f.minTvl && p.tvlUsd < f.minTvl) return false;
    if (f.minApr && p.apr24 < f.minApr) return false;
    return true;
  });
}

/** "22.6k%" / "1.2M%" — kapok kalau angka APR ekstrem bikin kolom rusak. */
export function aprShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M%`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k%`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k%`;
  return `${n.toFixed(1)}%`;
}

export function aprSnapshotPath(chainId = 4663): string {
  const fromEnv = process.env.KRYSTAL_APR_SNAP;
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve('data', `krystal-apr-snap-${chainId}.json`);
}

export function readAprSnapshot(file = aprSnapshotPath()): KrystalSnapshot {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as { pools?: KrystalSnapshot };
    return parsed?.pools ?? (parsed as unknown as KrystalSnapshot) ?? {};
  } catch {
    return {};
  }
}

export function writeAprSnapshot(pools: KrystalPool[], file = aprSnapshotPath(), chainId = 4663): void {
  const out: KrystalSnapshot = {};
  for (const p of pools) out[p.pool] = { apr24: p.apr24, tvl: p.tvlUsd, pair: p.pairLabel };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ chainId, updatedAt: new Date().toISOString(), pools: out }, null, 0));
  } catch (e) {
    console.warn('[krystal] gagal tulis snapshot:', e instanceof Error ? e.message : String(e));
  }
}

export type KrystalViewOpts = {
  title: string;
  subtitle?: string;
  /** pool address yang belum ada di snapshot → ditandai 🆕 */
  newPools?: Set<string>;
  limit?: number;
  /** chain untuk fallback judul (default 4663). */
  chainId?: number;
};

/** Render tabel Rich HTML (grammY rich message) — dipakai sendOrEditRich di bot.ts. */
export function formatKrystalRichHtml(pools: KrystalPool[], opts: KrystalViewOpts): string {
  const rows = opts.limit ? pools.slice(0, opts.limit) : pools;
  const chainLabel = CHAIN_LABEL[opts.chainId ?? 4663] ?? `chain ${opts.chainId ?? 4663}`;
  const head =
    `<h3>${esc(opts.title ?? `💧 ${chainLabel} LP · top APR`)}</h3>` +
    (opts.subtitle ? `<p><i>${esc(opts.subtitle)}</i></p>` : '');

  if (!rows.length) {
    return head + `<p>— tidak ada pool yang lolos filter.</p>`;
  }

  const rowHtml = (p: KrystalPool, idx: number): string => {
    const badge = opts.newPools?.has(p.pool) ? '🆕 ' : '';
    const lp = p.freeLp ? '🟢' : '🔴';
    const name = esc(`${badge}${p.pairLabel}`);
    // Link utama = halaman pool di Uniswap app; fallback DexScreener kalau poolId kosong.
    const poolHref = p.uniLink || p.link;
    const nameCell = poolHref
      ? `<a href="${esc(poolHref)}"><b>${name}</b></a>`
      : `<b>${name}</b>`;
    const proto = p.protocol === 'v4' ? 'v4' : p.protocol === 'uniswapv3' ? 'v3' : p.protocol || '—';
    // `lpFee` Krystal sudah persen; v4 pakai `fee` dalam pips (1e-6): 0,30% → 3000.
    const pips = Math.round(p.fee * 10_000);
    const feeTxt = p.dynamicFee ? 'fee dyn' : `fee ${pips} pips (${p.fee.toFixed(2)}%)`;
    // CATATAN: teks poolId (bytes32) TIDAK ditulis lagi (permintaan user 2026-10-05).
    // Link TETAP dua: nama pair → halaman pool Uniswap app, + 📊 chart → DexScreener.
    const chartLink = p.link ? ` · <a href="${esc(p.link)}">📊 chart</a>` : '';
    return (
      `<tr>` +
      `<td align="center">${idx + 1}</td>` +
      `<td align="left">${nameCell}<br/><i>${esc(proto)} · ${esc(feeTxt)}</i>${chartLink}</td>` +
      `<td align="right"><b>${aprShort(p.apr24)}</b></td>` +
      `<td align="right">${aprShort(p.apr7d)}</td>` +
      `<td align="right">${esc(usdCompact(p.tvlUsd))}</td>` +
      `<td align="right">${esc(numShort(p.vol24))}</td>` +
      `<td align="right">${pctShort(p.dd24)}</td>` +
      `<td align="center">${lp}</td>` +
      `</tr>`
    );
  };

  const tableOpen =
    `<table bordered striped>` +
    `<tr>` +
    `<th align="center">#</th>` +
    `<th align="left">Pool</th>` +
    `<th align="right">APR 24h</th>` +
    `<th align="right">APR 7d</th>` +
    `<th align="right">TVL</th>` +
    `<th align="right">Vol 24h</th>` +
    `<th align="right">DD 24h</th>` +
    `<th align="center">LP</th>` +
    `</tr>`;
  const tableClose = `</table>`;
  const footer =
    `<p><i>🟢 LP bebas (hooks 0x0) · 🔴 permissioned — mint dari EOA biasanya revert.<br/>` +
    `DD 24h = drawdown 24 jam; APR tinggi + DD dalam + APR 7d jeblok = spike pump, bukan steady.</i></p>`;

  // Rich message cap = 32.768 char / 500 block (Bot API 10.1). Jaga margin:
  //  1) hitung sisa budget,  2) potong baris kalau perlu.
  const fixed = head + tableOpen + tableClose + footer;
  const budget = RICH_MAX_SAFE_BYTES - fixed.length - RICH_NOTE_RESERVE;

  let body = '';
  let shown = 0;
  for (const p of rows) {
    const r = rowHtml(p, shown);
    if (body.length + r.length > budget) break;
    body += r;
    shown += 1;
  }
  const dropped = rows.length - shown;
  const note = dropped > 0 ? `<p><i>… ${dropped} pool lain dipotong (batas panjang pesan).</i></p>` : '';
  const table = tableOpen + body + tableClose;
  return head + table + footer + note;
}

/** Batas aman di bawah cap 32.768 char rich message (Bot API 10.1). */
const RICH_MAX_SAFE_BYTES = 30_000;
/** Sisihkan ruang untuk nota "… N pool dipotong". */
const RICH_NOTE_RESERVE = 400;

/** Ringkas untuk dipakai di caption/label tombol. */
export function krystalSummaryLine(pools: KrystalPool[]): string {
  const free = pools.filter((p) => p.freeLp).length;
  return `${pools.length} pool · ${free} LP bebas · ${pools.length - free} permissioned`;
}
