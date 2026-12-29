import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

/** Refresh portfolio snapshots at most this often. */
export const PORTFOLIO_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Hard cap for any wallet / LP / total snapshot.
 * Values above this are treated as corrupt (bad decimals / price / fee math).
 */
export const MAX_SANE_PORTFOLIO_USD = 100_000_000; // $100M

export type PortfolioSnap = {
  address: string;
  chainId: number;
  usd: number;
  walletUsd: number;
  lpUsd: number;
  v3Usd?: number;
  v4Usd?: number;
  at: number;
  iso: string;
  /** true = lpUsd ditahan dari snapshot sebelumnya (scan terakhir tidak otoritatif). */
  lpStale?: boolean;
};

type CacheFile = Record<string, PortfolioSnap>;

function cachePath(): string {
  const dir = path.dirname(path.resolve(config.dbPath.replace(/\.db$/i, '.json')));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'portfolio-cache.json');
}

function cacheKey(address: string, chainId: number): string {
  return `${chainId}:${address.toLowerCase()}`;
}

/** Finite, non-negative, below hard cap. */
export function isSaneUsd(n: unknown, max = MAX_SANE_PORTFOLIO_USD): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max;
}

export function clampSaneUsd(n: number, max = MAX_SANE_PORTFOLIO_USD): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > max) return 0;
  return n;
}

/** Saklar CF_LP_TRUTH (default ON): scan otoritatif boleh menimpa LP lama (termasuk 0). */
export function lpTruthEnabled(): boolean {
  const v = String(process.env.CF_LP_TRUTH ?? 'on').toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false');
}

/**
 * Sumber angka LP: hasil scan vs "keep prev" (heuristic discovery-tidak-lengkap).
 *
 * Bug yang diperbaiki (terukur 2026-10-09): target `0x76450F…` punya 4.612 NFT POSM
 * tapi 0 posisi live; scan otoritatif menemukan $0, heuristic lama MENAHAN $19.977
 * dari refresi sebelumnya → "Target AUM" hantu (dan angka target menyesatkan sizing).
 *
 * Aturan: `keep prev` hanya boleh saat scan TIDAK otoritatif (read error / discovery
 * parsial). Bila otoritatif (liveness probe readFails === 0 + hidrasi sukses) →
 * angka scan menang, termasuk 0. Saklar CF_LP_TRUTH=off → perilaku lama.
 */
export function decideLp(input: {
  snapLp: number;
  prevLp: number | null | undefined;
  authoritative?: boolean;
  truthOn?: boolean;
}): { lpUsd: number; keptPrev: boolean } {
  const truthOn = input.truthOn ?? lpTruthEnabled();
  const snapLp = clampSaneUsd(input.snapLp);
  const prevLp = input.prevLp;
  const prevSane = prevLp != null && isSaneUsd(prevLp);
  const canKeep = prevSane && snapLp < 1 && (prevLp as number) >= 1;
  if (!canKeep) return { lpUsd: snapLp, keptPrev: false };
  if (truthOn && input.authoritative === true) return { lpUsd: 0, keptPrev: false };
  return { lpUsd: prevLp as number, keptPrev: true };
}

function readFile(): CacheFile {
  const p = cachePath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as CacheFile;
  } catch {
    return {};
  }
}

function writeFile(data: CacheFile): void {
  fs.writeFileSync(cachePath(), JSON.stringify(data, null, 2));
}

function scrubCorruptEntries(data: CacheFile): CacheFile {
  let changed = false;
  const out: CacheFile = {};
  for (const [k, snap] of Object.entries(data)) {
    if (
      snap &&
      isSaneUsd(snap.usd) &&
      isSaneUsd(snap.walletUsd) &&
      isSaneUsd(snap.lpUsd)
    ) {
      out[k] = snap;
    } else {
      changed = true;
      console.warn(
        `[portfolio-cache] drop corrupt ${k} usd=${String(snap?.usd)} lp=${String(snap?.lpUsd)}`,
      );
    }
  }
  if (changed) writeFile(out);
  return out;
}

export function getCachedPortfolio(
  address: string,
  chainId: number,
  maxAgeMs = PORTFOLIO_CACHE_TTL_MS,
): PortfolioSnap | null {
  const data = scrubCorruptEntries(readFile());
  const snap = data[cacheKey(address, chainId)];
  if (!snap) return null;
  if (maxAgeMs < 0) return snap;
  if (Date.now() - snap.at > maxAgeMs) return null;
  return snap;
}

export function putCachedPortfolio(
  snap: Omit<PortfolioSnap, 'iso'>,
  opts: { authoritative?: boolean } = {},
): PortfolioSnap {
  const data = scrubCorruptEntries(readFile());
  const key = cacheKey(snap.address, snap.chainId);
  const prev = data[key];

  const snapLp = clampSaneUsd(snap.lpUsd);
  const snapWallet = clampSaneUsd(snap.walletUsd);
  const prevSane = prev != null && isSaneUsd(prev.lpUsd) && isSaneUsd(prev.walletUsd);
  const prevLp = prevSane ? prev!.lpUsd : null;

  // Otoritas scan: kalau jalur pemanggil bisa MEMBUKTIKAN hasilnya lengkap
  // (liveness readFails=0 + hidrasi sukses) → angka scan menang, termasuk 0
  // (target benar-benar keluar semua). Kalau tidak otoritatif / tidak diketahui →
  // perilaku lama: tahan prev saat scan kosong (discovery kemungkinan parsial).
  const dec = decideLp({ snapLp, prevLp, authoritative: opts.authoritative });
  const lpUsd = dec.lpUsd;
  let v4Usd = snap.v4Usd;
  if (dec.keptPrev) {
    v4Usd = prev!.v4Usd ?? v4Usd;
    console.warn(
      `[portfolio-cache] keep prev LP $${lpUsd.toFixed(0)} (scan kosong, non-otoritatif) ${key}`,
    );
  } else if (prevLp != null && prevLp >= 1 && snapLp < 1) {
    console.warn(
      `[portfolio-cache] lp truth $0 (scan otoritatif) — buang prev $${prevLp.toFixed(0)} ${key}`,
    );
  } else if (snap.lpUsd > MAX_SANE_PORTFOLIO_USD) {
    console.warn(
      `[portfolio-cache] reject absurd lpUsd=${snap.lpUsd} for ${key}`,
    );
  }

  const walletUsd = snapWallet;
  const full: PortfolioSnap = {
    ...snap,
    address: snap.address.toLowerCase(),
    walletUsd,
    lpUsd,
    v4Usd: v4Usd != null ? clampSaneUsd(v4Usd) : undefined,
    usd: clampSaneUsd(walletUsd + lpUsd),
    iso: new Date(snap.at).toISOString(),
    lpStale: dec.keptPrev,
  };
  data[key] = full;
  writeFile(data);
  return full;
}

export type V4IdIndex = {
  owner: string;
  chainId: number;
  ids: string[];
  next: Record<string, string> | null;
  done: boolean;
  at: number;
  /**
   * Klasifikasi liveness inkremental (dipelihara classifyTargetIds):
   * `live` = id yang TERBUKTI liquidity > 0, `dead` = id yang TERBUKTI shell kosong,
   * `liveAt` = waktu probe otoritatif terakhir (readFails === 0).
   * Tujuan: refresh per jam tak menghidrasi ulang ribuan shell (v4batch 28 s).
   */
  live?: string[];
  dead?: string[];
  liveAt?: number;
};

function v4IndexPath(address: string, chainId: number): string {
  const dir = path.dirname(cachePath());
  return path.join(dir, `v4-nft-ids-${chainId}-${address.toLowerCase().slice(2, 10)}.json`);
}

export function loadV4IdIndex(address: string, chainId: number): V4IdIndex | null {
  const p = v4IndexPath(address, chainId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as V4IdIndex;
  } catch {
    return null;
  }
}

export function saveV4IdIndex(idx: V4IdIndex): void {
  fs.writeFileSync(v4IndexPath(idx.owner, idx.chainId), JSON.stringify(idx, null, 2));
}

export function cacheAgeLabel(snap: PortfolioSnap | null): string {
  if (!snap) return 'none';
  const m = Math.max(0, Math.round((Date.now() - snap.at) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  return `${(m / 60).toFixed(1)}h ago`;
}
