/**
 * Gate "no copy" berbasis saldo USDG — logika MURNI (tanpa I/O, tanpa import).
 *
 * Dipisah ke modul sendiri supaya perilakunya bisa dites tanpa membangunkan bot:
 * host (`file:///…/dist/chain/usdgGate.js`) maupun di dalam container
 * (`/app/dist/chain/usdgGate.js`). Aturan operator: kalau saldo USDG hot wallet
 * di bawah ambang (env `CF_MIN_WALLET_USD`, default $200) → jangan buka copy baru.
 * Auto-close/exit TIDAK terpengaruh gate ini.
 */

/** Ambang default (USD) kalau env tidak diisi / tidak valid. */
export const DEFAULT_MIN_USDG = 200;

/**
 * Baca ambang gate dari env. `0` = gate OFF (eksplisit), sedangkan kosong/whitespace
 * /NaN /negatif → pakai default $200. Sengaja TIDAK menganggap "" sebagai 0:
 * `CF_MIN_WALLET_USD=` (env kosong) tidak boleh diam-diam mematikan gate.
 */
export function parseMinUsdg(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  if (s === "") return DEFAULT_MIN_USDG;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_USDG;
}

/**
 * True = copy baru harus di-skip.
 * Fail-open: gate OFF (<= 0) atau saldo tak terbaca (NaN/Infinity) → JANGAN blokir.
 */
export function shouldSkipCopy(usdgUsd: number, gateUsd: number): boolean {
  if (!(gateUsd > 0)) return false;
  if (!Number.isFinite(usdgUsd)) return false;
  return usdgUsd < gateUsd;
}

/** Label gate untuk UI/log: "$200" atau "off". */
export function gateLabel(gateUsd: number): string {
  return gateUsd > 0 ? `$${gateUsd}` : "off";
}

/** Alasan skip untuk log/notifikasi (dipakai bareng shouldSkipCopy). */
export function noCopyReason(usdgUsd: number, gateUsd: number): string {
  return `no-copy: saldo USDG $${usdgUsd.toFixed(2)} < $${gateUsd}`;
}
