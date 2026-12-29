/**
 * Zombie Reaper (audit 29/12) — modul murni (tanpa I/O, tanpa import runtime).
 *
 * Masalah: posisi copy dengan fee akumulasi <$1 (range mati) dibiarkan open
 * berhari-hari. Working capital nyangkut di posisi itu → saldo USDG wallet
 * jatuh di bawah gate CF_MIN_WALLET_USD → sinyal copy baru di-skip berminggu-
 * minggu (kasus 22–26/12: 22 skip "saldo USDG $0.00", WR Desember 16%,
 * 10 posisi zombie menahan ~$474).
 *
 * Solusi: dua tingkat kebijakan di atas pola dead-range audit 02/11
 * (fee <$1 & umur ≥ CF_DEAD_RANGE_H):
 *   1. ESCALATE — setelah CF_ZOMBIE_ALERT_H (default 48h) sejak mati,
 *      alarm dinaikkan (bukan sekadar "pertimbangkan close").
 *   2. REAP — setelah CF_ZOMBIE_REAP_H (default 72h), kandidat auto-close
 *      via closePosition() jalur tpslWatcher (bukan jalur bot.ts yang
 *      menggandeng auto-swap recovery).
 *
 * Semua keputusan ada di fungsi murni supaya bisa dites di host maupun di
 * container; I/O (ledger, close on-chain, notify) hanya di layer wiring
 * (copyFarmWatcher.ts).
 */

/** Env default reaper — dipusatkan biar wiring & test pakai satu sumber. */
export const ZOMBIE_ALERT_H = Math.max(0, Number(process.env.CF_ZOMBIE_ALERT_H) || 48);
export const ZOMBIE_REAP_H = Math.max(0, Number(process.env.CF_ZOMBIE_REAP_H) || 72);
/** Batas aman per tick: maksimal N posisi di-reap otomatis (anti-lope). */
export const REAPER_MAX_BATCH = Math.max(1, Number(process.env.CF_ZOMBIE_MAX_BATCH) || 3);

export type ReaperStatus = "alive" | "hold" | "escalate" | "reap";

export type ReaperInput = {
  tokenId: string;
  openedAtMs: number;
  /** fee akumulasi sepanjang umur posisi (USD, non-internal). */
  feeUsd: number;
  /** umur total posisi (jam). */
  ageHours: number;
  /** jam sejak dead-range pertama terdeteksi untuk posisi ini. */
  hoursSinceDead: number;
  /** bagian dari ladder → TIDAK pernah di-reap otomatis (close manual). */
  ladderId: string | null;
  protocol: "v3" | "v4";
  dex: string;
};

export type ReaperVerdict = {
  tokenId: string;
  status: ReaperStatus;
  protocol: "v3" | "v4";
  dex: string;
  feeUsd: number;
  ageHours: number;
  ladderId: string | null;
};

/**
 * Keputusan satu posisi. "dead" (fee <$1 & umur ≥ deadHours) mengikuti pola
 * audit 02/11; escalasi & reap dihitung dari sejak KAPAN posisi itu mati
 * (hoursSinceDead), bukan umur totalnya — posisi lama yang baru mati tetap
 * dapat masa tenggang penuh. CF_ZOMBIE_REAP_H=0 mematikan auto-close
 * (hanya alert), CF_DEAD_RANGE_H=0 mematikan seluruh scan.
 */
export function zombieVerdict(
  p: ReaperInput,
  deadHours: number,
  alertHours = ZOMBIE_ALERT_H,
  reapHours = ZOMBIE_REAP_H,
): ReaperVerdict {
  const base: ReaperVerdict = {
    tokenId: p.tokenId,
    status: "alive",
    protocol: p.protocol,
    dex: p.dex,
    feeUsd: p.feeUsd,
    ageHours: p.ageHours,
    ladderId: p.ladderId,
  };
  if (deadHours <= 0) return base;
  const isDead = p.ageHours >= deadHours && p.feeUsd < 1;
  if (!isDead) return base;
  if (reapHours > 0 && p.hoursSinceDead >= reapHours) return { ...base, status: "reap" };
  if (alertHours > 0 && p.hoursSinceDead >= alertHours) return { ...base, status: "escalate" };
  return { ...base, status: "hold" };
}

/**
 * Scan batch: posisi open → verdict untuk SEMUA posisi dead (hold/escalate/
 * reap). Posisi hidup tidak dilaporkan. Posisi ladder tetap dilaporkan
 * (status bisa "reap") tapi tidak akan masuk reapCandidates — close manual.
 */
export function zombieScan(
  _nowMs: number,
  openPositions: ReaperInput[],
  deadHours: number,
  alertHours = ZOMBIE_ALERT_H,
  reapHours = ZOMBIE_REAP_H,
): ReaperVerdict[] {
  if (deadHours <= 0) return [];
  return openPositions
    .map((p) => zombieVerdict(p, deadHours, alertHours, reapHours))
    .filter((v) => v.status !== "alive");
}

/** Kandidat auto-close satu tick: status reap, bukan ladder, dibatasi batch. */
export function reapCandidates(
  verdicts: ReaperVerdict[],
  maxBatch = REAPER_MAX_BATCH,
): ReaperVerdict[] {
  return verdicts
    .filter((v) => v.status === "reap" && v.ladderId == null)
    .slice(0, Math.max(0, maxBatch));
}
