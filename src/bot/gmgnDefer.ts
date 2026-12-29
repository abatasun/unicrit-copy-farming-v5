/**
 * Keputusan "tahan atau buang" saat kandidat copy-farm gagal cek security karena
 * **GMGN ban per-IP** (`RATE_LIMIT_BANNED`).
 *
 * Kenapa tahan (defer)?
 *   Kandidat yang di-skip sekarang ditandai `seen` → hilang permanen, tidak akan
 *   pernah dicek ulang. Ban GMGN hanya sementara, dan kandidat baru (umur <60s)
 *   masih layak ditunggu; poll copy-farm (2s) akan otomatis mencoba lagi selama
 *   kandidatnya belum ditandai `seen`. Jadi menahan = memulihkan copy yang kalau
 *   tidak akan hilang begitu saja.
 *
 * Kenapa tidak selalu tahan?
 *   Gerbang umur `COPY_MAX_AGE_MS` (default 60s) tetap berlaku: kalau ban lebih
 *   panjang dari sisa umur kandidat, menahan cuma membuang waktu & kuota. Wajib
 *   ada batas plafon (`GMGN_DEFER_MAX_MS`) + margin supaya tidak menahan terlalu
 *   lama, dan umur yang tidak diketahui diperlakukan konservatif (buang).
 *
 * Modul ini **murni** (tanpa I/O) supaya bisa diuji deterministik.
 */

/** Plafon sisa ban yang masih layak ditunggu. `0` = defer mati. */
export const GMGN_DEFER_MAX_MS = Math.max(0, Number(process.env.GMGN_DEFER_MAX_MS ?? 45_000));

/** Margin aman: kandidat harus masih segar beberapa detik setelah ban lewat. */
export const GMGN_DEFER_MARGIN_MS = Math.max(0, Number(process.env.GMGN_DEFER_MARGIN_MS ?? 3_000));

/** Batas jumlah kandidat yang ditahan sekaligus (anti-leak kalau ban panjang). */
export const GMGN_DEFER_MAX_KEYS = Math.max(0, Number(process.env.GMGN_DEFER_MAX_KEYS ?? 40));

export type GmgnDeferInput = {
  /** Sisa ban per-IP (ms). `0` = tidak ada ban aktif. */
  banLeftMs: number;
  /** Umur mint saat analisis (ms). `null` = tidak diketahui → konservatif. */
  ageMs: number | null;
  /** Gerbang umur copy-farm (`COPY_MAX_AGE_MS`). */
  maxAgeMs: number;
  /** Override plafon (dipakai hanya oleh uji). */
  maxDeferMs?: number;
  /** Override margin (dipakai hanya oleh uji). */
  marginMs?: number;
};

export type GmgnDeferDecision = {
  hold: boolean;
  /** Alasan singkat untuk log/notifikasi (Indonesia, jujur apa adanya). */
  reason: string;
  /** Perkiraan umur kandidat saat ban berakhir (ms), kalau bisa dihitung. */
  ageAtResetMs?: number;
};

const sec = (ms: number) => `${Math.round(ms / 1000)}s`;

/**
 * Tahan kandidat HANYA kalau ban pendek DAN kandidat masih segar saat ban lewat.
 * Semua jalur lain → buang (perilaku lama, fail-closed).
 */
export function decideGmgnDefer(i: GmgnDeferInput): GmgnDeferDecision {
  const maxDeferMs = i.maxDeferMs ?? GMGN_DEFER_MAX_MS;
  const marginMs = i.marginMs ?? GMGN_DEFER_MARGIN_MS;

  if (maxDeferMs <= 0) return { hold: false, reason: 'defer dimatikan (GMGN_DEFER_MAX_MS=0)' };
  if (i.banLeftMs <= 0) return { hold: false, reason: 'tidak ada ban aktif' };
  if (i.banLeftMs > maxDeferMs) {
    return { hold: false, reason: `sisa ban ${sec(i.banLeftMs)} > plafon ${sec(maxDeferMs)}` };
  }
  if (i.ageMs == null) return { hold: false, reason: 'umur mint tak diketahui (konservatif)' };

  const ageAtResetMs = i.ageMs + i.banLeftMs;
  const budgetMs = i.maxAgeMs - marginMs;
  if (budgetMs <= 0) return { hold: false, reason: `jendela umur ${sec(i.maxAgeMs)} < margin ${sec(marginMs)}` };
  if (ageAtResetMs >= budgetMs) {
    return {
      hold: false,
      reason: `umur saat ban lewat ${sec(ageAtResetMs)} ≥ batas ${sec(budgetMs)}`,
      ageAtResetMs,
    };
  }
  return {
    hold: true,
    reason: `sisa ban ${sec(i.banLeftMs)}, umur saat ban lewat ${sec(ageAtResetMs)} < batas ${sec(budgetMs)}`,
    ageAtResetMs,
  };
}

// ── bookkeeping antrean tahan (murni, bisa diuji) ─────────────────────────

export type DeferQueueStats = {
  held: number;
  won: number;
  lostAge: number;
  lostBan: number;
  evicted: number;
  size: number;
};

/**
 * Antrean kandidat yang ditahan saat ban. Aturan:
 *  - tahan hanya **sekali** per key (`hold` kedua = `first:false`, tidak dihitung ulang);
 *  - jumlah key dibatasi `maxKeys` → yang tertua di-evict (anti-leak kalau ban panjang);
 *  - `won` = lolos setelah ditahan, `lostAge` = lewat jendela umur, `lostBan` = tidak
 *    ditahan karena ban panjang / umur tak diketahui.
 */
export function createDeferQueue(opts: { maxKeys?: number } = {}) {
  const maxKeys = Math.max(0, opts.maxKeys ?? GMGN_DEFER_MAX_KEYS);
  const map = new Map<string, number>();
  const stats = { held: 0, won: 0, lostAge: 0, lostBan: 0, evicted: 0 };

  return {
    has: (k: string): boolean => map.has(k),
    since: (k: string): number | undefined => map.get(k),
    hold(k: string, now = Date.now()): { first: boolean; evicted: string[] } {
      if (map.has(k)) return { first: false, evicted: [] };
      const evicted: string[] = [];
      while (maxKeys > 0 && map.size >= maxKeys) {
        const oldest = map.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        map.delete(oldest);
        stats.evicted += 1;
        evicted.push(oldest);
      }
      map.set(k, now);
      stats.held += 1;
      return { first: true, evicted };
    },
    /** Lepas karena ditangani jalur lain (tidak dihitung menang maupun hilang). */
    release(k: string): boolean {
      return map.delete(k);
    },
    won(k: string): number | null {
      const t = map.get(k);
      if (t === undefined) return null;
      map.delete(k);
      stats.won += 1;
      return t;
    },
    lostAge(k: string): number | null {
      const t = map.get(k);
      if (t === undefined) return null;
      map.delete(k);
      stats.lostAge += 1;
      return t;
    },
    /** Tidak ditahan sama sekali (ban terlalu panjang / umur tak diketahui). */
    lostBan(): void {
      stats.lostBan += 1;
    },
    stats: (): DeferQueueStats => ({ ...stats, size: map.size }),
  };
}
