/**
 * Aturan murni TP/SL watcher — TANPA impor apa pun (deterministik, mudah diuji).
 *
 * Kenapa dipisah: keputusan "tutup posisi" vs "hanya beri tahu" harus bisa diuji tanpa RPC
 * atau Telegram. Saklar `slAlertOnly` menjawab permintaan 2026-10-10: SL TIDAK auto-close
 * (cukup peringatan), sementara TP tetap menutup otomatis seperti sebelumnya.
 */
export type TriggerKind = 'tp' | 'sl' | 'fee';

export type BaseLevels = {
  tpPercent: number;
  slPercent: number;
  slAlertOnly?: boolean | null;
};

export type LevelInputs = {
  tpPercent?: number | null;
  slPercent?: number | null;
};

export type ResolvedLevels = { tp: number; sl: number; slAlertOnly: boolean };

/** Level efektif: nilai posisi bila > 0, else default global (semantik lama dipertahankan). */
export function resolveLevels(base: BaseLevels, p: LevelInputs): ResolvedLevels {
  const tp = p.tpPercent != null && p.tpPercent > 0 ? p.tpPercent : base.tpPercent;
  const sl = p.slPercent != null && p.slPercent > 0 ? p.slPercent : base.slPercent;
  // Saklar hanya global: satu posisi tak bisa menyalakan/mematikan sendiri.
  const slAlertOnly = base.slAlertOnly == null ? false : !!base.slAlertOnly;
  return { tp, sl, slAlertOnly };
}

export function classify(
  pnlPct: number | null,
  lv: { tp: number; sl: number },
): TriggerKind | null {
  if (pnlPct == null || !Number.isFinite(pnlPct)) return null;
  if (pnlPct >= lv.tp) return 'tp';
  if (pnlPct <= -lv.sl) return 'sl';
  return null;
}

/**
 * Tindakan untuk sebuah trigger. SL dalam mode alert-only TIDAK menutup posisi — pemanggil
 * hanya mengirim satu peringatan per pelanggaran. TP selalu `close`.
 */
export function disposition(kind: TriggerKind, slAlertOnly: boolean): 'close' | 'alert' {
  return kind === 'sl' && slAlertOnly ? 'alert' : 'close';
}

/**
 * Copy-farm: TP harga TIDAK auto-close (permintaan operator, 2026-11-20 — GME #4326731
 * tertutup +10.47% oleh TP padahal wallet target masih menahan LP). Exit copy-farm
 * tetap: mirror target (autoClose), SL -15% alert-only, fee-TP & hot/sleepy-cut
 * (semuanya mati via env saat ini). Posisi MANUAL operator tidak berubah (TP tetap close).
 * Murni + deterministik supaya bisa diuji tanpa RPC.
 */
export function suppressTpForCopyFarm(kind: TriggerKind): TriggerKind | null {
  return kind === 'tp' ? null : kind;
}
