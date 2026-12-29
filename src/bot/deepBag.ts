/**
 * deepBag.ts — deteksi deep bag (posisi open ≤ ambang rugi) + jejak
 * counterfactual cut-vs-hold. SHADOW ONLY: tidak pernah menutup posisi.
 *
 * Latar (studi jurnal 29/12): 62/866 siklus (7%) rugi ≤ -15% menyumbang
 * -$6.650 ≈ 78% seluruh loss bot; hold median 33 jam (vs 12,6 jam semua).
 * Reaper tidak menangkap mereka (fee masih >$1 = hidup). Pertanyaan yang
 * dijawab dari data lane ini: "kalau cut di ambang, berapa yang selamat?"
 *
 * Event state machine (murni, testable):
 *   cross   : pertama kali pnlPct ≤ ambang → alert 1×
 *   worse   : membuat low baru ≤ (worst − worsePp) → alert 1× per low baru
 *   recover : naik ≥ (worst + recoverPp) dari worst → log saja (tanpa alert)
 */

export const DEEP_BAG_PCT_DEFAULT = Number(process.env.CF_DEEP_BAG_PCT ?? -15);
export const DEEP_BAG_RECOVER_PP = Number(process.env.CF_DEEP_BAG_RECOVER_PP ?? 3);
export const DEEP_BAG_WORSE_PP = Number(process.env.CF_DEEP_BAG_WORSE_PP ?? 5);

export type DeepBagState = {
  /** Sudah pernah alert untuk episode ini. */
  alerted: boolean;
  /** pnlPct terburuk yang tercatat sepanjang episode (≤ 0). */
  worst: number;
  /** ts alert terakhir (ms) — untuk jeda anti-spam worse. */
  lastAlertAt?: number;
  /** pnlPct observasi sebelumnya — rising-edge deteksi recover anti-spam. */
  lastP?: number;
};

export type DeepBagEvent = "cross" | "worse" | "recover";

export type DeepBagVerdict = {
  state: DeepBagState;
  events: DeepBagEvent[];
};

function finite(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Update state dengan pnlPct baru. prev null = episode baru (belum alert).
 * pnlPct null/NaN → state tak berubah, tanpa event (data bolong ≠ trigger).
 */
export function nextDeepState(
  prev: DeepBagState | null,
  pnlPct: number | null | undefined,
  opts?: { thresholdPct?: number; recoverPp?: number; worsePp?: number; now?: number },
): DeepBagVerdict {
  const th = opts?.thresholdPct ?? DEEP_BAG_PCT_DEFAULT;
  const recPp = opts?.recoverPp ?? DEEP_BAG_RECOVER_PP;
  const wPp = opts?.worsePp ?? DEEP_BAG_WORSE_PP;
  const now = opts?.now ?? Date.now();
  if (!finite(pnlPct)) {
    return { state: prev ?? { alerted: false, worst: 0 }, events: [] };
  }
  const p = pnlPct;
  const base: DeepBagState = prev ?? { alerted: false, worst: p };
  const state: DeepBagState = { ...base, worst: Math.min(base.worst, p) };
  const events: DeepBagEvent[] = [];

  if (!base.alerted && p <= th) {
    state.alerted = true;
    state.lastAlertAt = now;
    events.push("cross");
    return { state, events };
  }
  if (base.alerted) {
    // Low baru ≥ worsePp lebih buruk dari low SEBELUMNYA (base.worst, bukan
    // worst setelah update) → alert worse.
    if (p <= base.worst - wPp) {
      state.lastAlertAt = now;
      state.lastP = p;
      events.push("worse");
      return { state, events };
    }
    // Recover rising-edge: cross ke atas (worst + recoverPp) dari BAWAH.
    // Tanpa edge, harga yang nangkir di zona recover memicu recover tiap poll.
    const prevP = base.lastP ?? base.worst;
    const inZoneNow = p >= base.worst + recPp;
    const inZonePrev = prevP >= base.worst + recPp;
    if (inZoneNow && !inZonePrev) {
      state.lastP = p;
      events.push("recover");
      return { state, events };
    }
  }
  state.lastP = p;
  return { state, events };
}

/** Teks alert kompak (satu baris, dipakai watcher). */
export function deepBagAlertText(params: {
  symbol: string | null;
  tokenId: string;
  pnlPct: number;
  worst: number;
  mae: number | null;
  feeUsd: number | null;
  depositsUsd: number | null;
}): string {
  const sym = params.symbol ? `$${params.symbol}` : "posisi";
  const fee = params.feeUsd != null ? `, fee $${params.feeUsd.toFixed(2)}` : "";
  const dep = params.depositsUsd != null ? ` · deposit $${params.depositsUsd.toFixed(0)}` : "";
  return (
    `🎒 <b>Deep bag</b> ${sym} #${params.tokenId} — pnl ${params.pnlPct.toFixed(1)}% ` +
    `(worst ${params.worst.toFixed(1)}%, MAE ${params.mae != null ? params.mae.toFixed(1) : "?"}%)${fee}${dep}\n` +
    `Fee masih hidup → reaper tidak menyentuh. Studi 29/12: episode semacam ini median hold 33 jam, ` +
    `78% loss bot. Cek /list: cut manual vs hold — data counterfactual dicatat.`
  );
}

// ─── Cut advice (rekomendasi close, BUKAN auto-close) ───────────────────────
//
// Studi jurnal 29/12: 62/866 episode ≤ -15% = 78% loss bot, hold median 33 jam
// dan mayoritas berakhir realized loss — jadi default condong CUT, kecuali
// bukti turun belum cukup. Tiga sinyal, urutan prioritas:
//   1. worst ≤ -25%  → zona deep berat (54 siklus ≤ -30% = -$6.4k)
//   2. worst ≤ -15% + low baru  → trend turun TERKONFIRMASI setelah cross
//   3. worst ≤ -15% + proyeksi dump -10% ≥ $15 → downside > tahan
// Selain itu WATCH (catat, jangan panik di noise ±1-2%).

export type CutAdviceInput = {
  /** pnlPct terburuk episode (worst dari nextDeepState). */
  worst: number;
  /** Event low baru sejak cross? (episode "worse") */
  newLow: boolean;
  /** Nilai deposit posisi USD. */
  depositUsd: number | null;
  /** Rugi USD bila dump tambahan -10% (dari kalkulator IL; null = tak terhitung). */
  projLoss10Usd: number | null;
};

export type CutAdviceVerdict = {
  action: "cut" | "watch";
  why: string;
};

/** Rugi USD minimal yang dianggap "berarti" untuk memicu cut via proyeksi. */
export const CUT_PROJ_LOSS_USD_MIN = Number(process.env.CF_CUT_PROJ_MIN_USD ?? 15);

export function cutAdvice(inp: CutAdviceInput, projMinUsd = CUT_PROJ_LOSS_USD_MIN): CutAdviceVerdict {
  if (Number.isFinite(inp.worst) && inp.worst <= -25) {
    return { action: "cut", why: `worst ${inp.worst.toFixed(1)}% zona deep berat (studi: ≤-30% rata rugi besar)` };
  }
  if (Number.isFinite(inp.worst) && inp.worst <= -15 && inp.newLow) {
    return { action: "cut", why: `low baru ${inp.worst.toFixed(1)}% setelah cross — trend turun terkonfirmasi` };
  }
  if (
    Number.isFinite(inp.worst) &&
    inp.worst <= -15 &&
    inp.projLoss10Usd != null &&
    inp.projLoss10Usd >= projMinUsd
  ) {
    return {
      action: "cut",
      why: `dump -10% lagi = -$${inp.projLoss10Usd.toFixed(0)} (deposit $${(inp.depositUsd ?? 0).toFixed(0)}) — downside melebihi biaya tahan`,
    };
  }
  const parts: string[] = [];
  if (Number.isFinite(inp.worst) && inp.worst <= -15) {
    parts.push("worst ≤ -15 tapi tanpa low baru");
    if (inp.projLoss10Usd == null) parts.push("proyeksi n/a");
    else if (inp.projLoss10Usd < projMinUsd) parts.push(`proyeksi -10% cuma $${inp.projLoss10Usd.toFixed(0)}`);
  }
  return {
    action: "watch",
    why: parts.length ? parts.join(", ") : "belum di zona deep",
  };
}
