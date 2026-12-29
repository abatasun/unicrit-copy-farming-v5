/**
 * Fee-harvest take-profit (PERILAKU OPERATOR, 2026-10-15).
 *
 * Angka dari profil 239 posisi manual operator (OOS split-waktu 1-8 vs 9-15 Okt):
 * edge = PANEN FEE, bukan arah harga. Rata-rata exit konsisten saat fee kumulatif
 * mencapai ~1,2% deposit (p50 umur 7,8 jam). TP harga lama (+10%) hampir tak pernah
 * kena sebelum harga memakan posisi; SL harga -20% menutup di bawah.
 *
 * Aturan (murni, tanpa I/O → diuji deterministik):
 *  - HANYA posisi dari copy-farm (fee-copy yang meniru whale). Posisi manual operator
 *    TIDAK disentuh — dia sudah menjalankan disiplin ini sendiri.
 *  - FIRE bila: fee >= CF_FEE_TP_PCT % dari deposit, ATAU umur >= CF_FEE_TP_MAX_H jam
 *    (paksa exit setelah sehari — sekitar 78% posisi manual sudah ditutup sebelum 24 jam).
 *  - Guard: deposit > 0. Tidak pernah melebihi perilaku lama (tp/sl harga tetap jalan).
 *  - Saklar: CF_FEE_TP=off → persis perilaku pra-patch (fee-TP tak pernah fire).
 */

export type FeeTpBase = {
  enabled: boolean;
  /** target fee sebagai % deposit (mis. 1.2 = 1,2%) */
  feePercent: number;
  /** umur maksimum posisi dalam jam sebelum dipaksa exit */
  maxHours: number;
};

export type FeeTpInputs = {
  /** fee kumulatif USD yang SUDAH DIKLAIM dari ledger */
  feesClaimedUsd: number;
  /** fee yang belum diklaim, mark-to-market dari posisi live */
  unclaimedFeesUsd: number;
  /** total deposit USD (repriced) */
  depositsUsd: number;
  /** ms sejak opened_at; null = tak diketahui → umur tidak bisa dinilai */
  ageMs: number | null;
};

export type FeeTpResult = {
  fire: boolean;
  /** 'fee' = target fee tercapai · 'age' = umur maksimum terlampaui */
  reason: 'fee' | 'age' | null;
  /** fee saat ini sebagai % deposit (untuk pesan Telegram) */
  feePct: number | null;
};

export function defaultFeeTpBase(): FeeTpBase {
  return { enabled: false, feePercent: 1.2, maxHours: 24 };
}

/**
 * Keputusan fee-TP. DIPANGGIL SETELAH tp/sl harga klasik: kalau tp/sl sudah fire,
 * fee-TP tidak perlu menilai lagi (hasil sama: close). fire=true berarti PENDING
 * baru boleh di-arm dengan kind 'fee'.
 */
export function feeTpDecision(base: FeeTpBase, x: FeeTpInputs): FeeTpResult {
  const none: FeeTpResult = { fire: false, reason: null, feePct: null };
  if (!base.enabled || !Number.isFinite(base.feePercent) || base.feePercent <= 0) return none;
  if (!(x.depositsUsd > 0)) return none;
  const fees = Math.max(0, (x.feesClaimedUsd || 0) + Math.max(0, x.unclaimedFeesUsd || 0));
  const feePct = (fees / x.depositsUsd) * 100;
  if (feePct >= base.feePercent) return { fire: true, reason: 'fee', feePct };
  if (
    x.ageMs != null &&
    Number.isFinite(base.maxHours) &&
    base.maxHours > 0 &&
    x.ageMs >= base.maxHours * 3_600_000
  ) {
    return { fire: true, reason: 'age', feePct };
  }
  return none;
}

/**
 * Konfigurasi dari environment (dibaca SEKALI per proses — sama seperti CF_TPSL_*).
 * CF_FEE_TP=on|1|true menyalakan; selain itu off (default, perilaku lama).
 */
export function feeTpBaseFromEnv(env: NodeJS.ProcessEnv): FeeTpBase {
  const raw = String(env.CF_FEE_TP ?? '').trim().toLowerCase();
  const enabled = raw === 'on' || raw === '1' || raw === 'true';
  const pct = Number(env.CF_FEE_TP_PCT);
  const hrs = Number(env.CF_FEE_TP_MAX_H);
  return {
    enabled,
    feePercent: Number.isFinite(pct) && pct > 0 ? pct : defaultFeeTpBase().feePercent,
    maxHours: Number.isFinite(hrs) && hrs > 0 ? hrs : defaultFeeTpBase().maxHours,
  };
}

/**
 * Override operator via Telegram (panel /copyfarm). Null = tanpa override → ikut env.
 * `"on"/"off"` menimpa saklar; angka string menimpa ambang (feePercent/maxHours).
 */
export type FeeTpOverride = {
  on?: boolean | null;
  feePercent?: number | null;
  maxHours?: number | null;
} | null | undefined;

/**
 * Base efektif = env lalu ditimpa override TG per-field. Dipakai watcher tiap
 * keputusan (bukan sekali per proses) supaya tombol TG hidup tanpa restart.
 */
export function feeTpBaseResolved(env: NodeJS.ProcessEnv, ovr: FeeTpOverride): FeeTpBase {
  const base = feeTpBaseFromEnv(env);
  if (!ovr) return base;
  return {
    enabled: typeof ovr.on === 'boolean' ? ovr.on : base.enabled,
    feePercent: Number.isFinite(ovr.feePercent as number) && (ovr.feePercent as number) > 0
      ? (ovr.feePercent as number)
      : base.feePercent,
    maxHours: Number.isFinite(ovr.maxHours as number) && (ovr.maxHours as number) > 0
      ? (ovr.maxHours as number)
      : base.maxHours,
  };
}
