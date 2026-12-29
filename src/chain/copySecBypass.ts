import type { SecurityVerdict } from "./copyFarm.js";

/**
 * CF_COPY_SEC_BYPASS — gerbang copy-farm: kategori kegagalan cek keamanan yang
 * diloloskan operator (default kosong/off = perilaku lama, fail-closed).
 *
 * Nilai env (case-insensitive, dipisah koma):
 *   gmgn | transient  → GMGN tak terjangkau (rate-limit/ban IP/error lookup)
 *   top10             → konsentrasi top-10 holder di atas ambang
 *   tax               → buy/sell tax di atas ambang
 *   rug               → rug ratio tinggi
 *   all               → SEMUA kategori (termasuk honeypot / can't sell / blacklist)
 *
 * Keputusan operator 23/10 (opsi B): `all` meloloskan apa pun hasil cek keamanan
 * — dasarnya bukti empiris PANGEA (label honeypot GMGN = false-positive utk risiko
 * LP; target close mulus on-chain) + downside dibatasi sizing cap $500/posisi &
 * maxOpenCopies. Setiap copy-via-bypass wajib: alert Telegram per kejadian
 * (copyFarmWatcher) + note `security-bypass` di jurnal `copied`.
 * Mode eksplisit (tanpa `all`) TETAP tidak pernah meloloskan honeypot/can't sell/blacklist.
 */
export type CopySecBypassMode = string[];

/** Override operator via Telegram (panel /copyfarm). Null = tanpa override → ikut env. */
export type SecBypassOverride = string | null | undefined;

export function copySecBypassMode(): CopySecBypassMode {
  const raw = String(process.env.CF_COPY_SEC_BYPASS ?? "").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "0" || raw === "false") return [];
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.includes("all")) return ["all"];
  return parts;
}

/** PURE: apakah verdict ini termasuk kategori yang diloloskan mode aktif. */
export function copySecBypassMatches(mode: CopySecBypassMode, v: SecurityVerdict): boolean {
  if (v.ok) return false;
  if (!mode.length) return false;
  if (mode.includes("all")) return true;
  const reason = String(v.reason ?? "");
  if (mode.includes("transient") || mode.includes("gmgn")) {
    if (v.transient) return true;
    if (/GMGN security failed/i.test(reason)) return true;
  }
  if (mode.includes("top10") && /top10 \d/.test(reason)) return true;
  if (mode.includes("tax") && /tax .*% >/i.test(reason)) return true;
  if (mode.includes("rug") && /rug ratio/i.test(reason)) return true;
  return false;
}

/** PURE: parse string mode (env ATAU override TG) → daftar kategori. "all" = mode tunggal. */
export function parseSecBypassMode(raw: string | null | undefined): CopySecBypassMode {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "off" || v === "0" || v === "false") return [];
  const parts = v.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.includes("all")) return ["all"];
  return parts;
}

/**
 * Mode efektif = override Telegram menimpa env; null (tanpa override) → env.
 * Override disimpan operator via panel /copyfarm (persist di bot.json), jadi perubahan
 * intraday TIDAK butuh edit .env + recreate. Saklar env tetap jalan saat override kosong.
 */
export function effectiveSecBypassMode(
  override: SecBypassOverride,
  envRaw: string = process.env.CF_COPY_SEC_BYPASS ?? "",
): CopySecBypassMode {
  const hasOverride = typeof override === "string" && override.trim() !== "";
  return parseSecBypassMode(hasOverride ? String(override) : envRaw);
}
