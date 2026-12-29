/**
 * postCloseSampler.ts — penampung harga pasca-close (basis OOS untuk trailing TP).
 *
 * Masalah: jurnal copy-farm cuma punya snapshot harga saat entry & close. Untuk
 * menguji "kalau TP trailing, berapa yang tertangkap lebih?" kita butuh price
 * path SETELAH close. Sampler ini fetch harga DexScreener token yang barusan
 * di-close pada offset +2m/+15m/+1h/+4h/+24h dan append ke
 * data/post_close_price.jsonl — SHADOW, tidak menyentuh jalur exit sama sekali.
 *
 * Prinsip (pola advisorShadowLog):
 *   - Pure append, best-effort, tidak pernah throw ke caller.
 *   - Dedupe via key `closeTs:offsetMin` (in-memory + rebuild dari file).
 *   - Cap fetch per tick (default 3) — sopan ke kuota DexScreener.
 *   - Lookback default 72h: close lebih tua dari itu dianggap terlewat (skip).
 */

export type PostCloseRow = {
  ts: number;
  closeTs: number;
  offsetMin: number;
  tokenCa: string | null;
  symbol: string | null;
  priceUsd: number | null;
  entryPriceUsd: number | null;
  exitPriceUsd: number | null;
  pnlUsd: number | null;
  target: string | null;
};

/** Offset default menit pasca-close — env CF_POST_CLOSE_OFFSETS csv menimpa. */
export const POST_CLOSE_OFFSETS_DEFAULT = [2, 15, 60, 240, 1440];

export function sampleKey(closeTs: number, offsetMin: number): string {
  return `${closeTs}:${offsetMin}`;
}

/** Parse csv offset menit → terurut unik; kosong/invalid → default. */
export function parseOffsets(csv: string | undefined): number[] {
  if (!csv || !csv.trim()) return [...POST_CLOSE_OFFSETS_DEFAULT];
  const parts = csv
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (parts.length === 0) return [...POST_CLOSE_OFFSETS_DEFAULT];
  return [...new Set(parts)].sort((a, b) => a - b);
}

export type CloseLike = {
  ts: number;
  target?: string;
  pnlUsd?: number;
  gmgn?: { address?: string; symbol?: string; priceUsd?: number } | null;
  gmgnExit?: { priceUsd?: number } | null;
};

/**
 * Close layak disample: masih dalam lookback & punya CA token.
 * (Umur > lookback = offset sudah lewat terlalu lama — harga stale tak berguna.)
 */
export function eligibleClose(ev: CloseLike, now: number, lookbackHours: number): boolean {
  if (!ev || typeof ev.ts !== "number" || ev.ts <= 0) return false;
  const ageH = (now - ev.ts) / 3_600_000;
  if (ageH < 0 || ageH > lookbackHours) return false;
  return !!(ev.gmgn?.address || null);
}

/** Offset yang jatuh tempo (sudah lewat waktunya) & belum disample — terurut asc. */
export function dueSamples(
  closeTs: number,
  now: number,
  offsets: number[],
  sampled: Set<string>,
): { key: string; offsetMin: number }[] {
  const out: { key: string; offsetMin: number }[] = [];
  for (const off of offsets) {
    const key = sampleKey(closeTs, off);
    if (sampled.has(key)) continue;
    if (now >= closeTs + off * 60_000) out.push({ key, offsetMin: off });
  }
  return out;
}

export function buildRow(
  ev: CloseLike,
  offsetMin: number,
  priceUsd: number | null,
  now: number,
): PostCloseRow {
  return {
    ts: now,
    closeTs: ev.ts,
    offsetMin,
    tokenCa: ev.gmgn?.address ? String(ev.gmgn.address).toLowerCase() : null,
    symbol: ev.gmgn?.symbol ?? null,
    priceUsd,
    entryPriceUsd: typeof ev.gmgn?.priceUsd === "number" ? ev.gmgn.priceUsd : null,
    exitPriceUsd: typeof ev.gmgnExit?.priceUsd === "number" ? ev.gmgnExit.priceUsd : null,
    pnlUsd: typeof ev.pnlUsd === "number" && Number.isFinite(ev.pnlUsd) ? ev.pnlUsd : null,
    target: ev.target ? String(ev.target).toLowerCase() : null,
  };
}
