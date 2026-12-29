// Copy-risk gate: cooldown re-entry pasca-loss + circuit-breaker harian (PURE, offline).
// Latar bukti (audit 02/11, D:/bots/_konsol_20261102_review):
//  - 22 posisi loss ≤ −$150 = −$4.342 (96% loss-side); 15 di antaranya crash satu hari 23–24/09.
//  - 17/22 big-loss diikuti re-entry di meme sama → entry berikutnya WR 5/17, net −$692;
//    total semua entry pasca big-loss pertama = −$1.598 (Agrippa −200 → −200 gap 0,0 jam).
//  - Kap sizing naik justru setelah hari bencana (250 → 350 di 29/09) → anti-martingale gate.
// Ketiganya gate KEPUTUSAN murni: tanpa RPC, tanpa fetch, bisa diuji deterministik.
// Saklar env (default OFF = perilaku lama 100%):
//   CF_REENTRY_COOLDOWN_H   jam cooldown per-meme pasca realisasi loss ≥ CF_REENTRY_LOSS_USD (0 = off)
//   CF_REENTRY_LOSS_USD     ambang loss pemicu cooldown (default 100)
//   CF_DAILY_LOSS_STOP_USD  circuit-breaker: realized hari ini (UTC) ≤ −X → stop copy baru (0 = off)

/** Baris ledger minimal yang dibutuhkan gate (struktur sama dgn db LedgerEntry). */
export type RiskLedgerRow = {
  tokenId: string;
  kind: "deposit" | "withdrawal" | "fee_claim";
  usd: number;
  createdAt: number;
  internal?: boolean;
};

/** Posisi minimal untuk memetakan tokenId → meme address. */
export type RiskPositionRow = {
  tokenId: string;
  token0: string;
  token1: string;
  status: "open" | "closed";
};

export type ReentryGateInput = {
  meme: string | null;
  nowMs: number;
  positions: RiskPositionRow[];
  ledger: RiskLedgerRow[];
  cooldownHours: number;
  lossThresholdUsd: number;
};

export type ReentryGateVerdict = {
  blocked: boolean;
  reason?: string;
  lastLossUsd?: number;
  hoursLeft?: number;
};

const norm = (a: string | null | undefined): string => (a ?? "").toLowerCase();

/** Meme address dari pasangan token (salinan semantik pickMemeToken copyFarm). */
export function memeOfPair(token0: string, token1: string, isCoreAsset: (a: string) => boolean): string | null {
  if (!isCoreAsset(token0)) return norm(token0);
  if (!isCoreAsset(token1)) return norm(token1);
  return null;
}

/**
 * Cooldown re-entry: realisasi LOSS terakhir per meme (wd − dep + fee, posisi closed)
 * ≤ −lossThresholdUsd memblokir copy baru pada meme itu selama cooldownHours.
 * Realisasi mengikuti identitas buku terverifikasi: pnl = wd − dep + fee
 * (fee hanya dihitung bila posisi sudah ada fee_claim-nya).
 */
export function reentryBlock(g: ReentryGateInput): ReentryGateVerdict {
  if (!g.meme || g.cooldownHours <= 0 || g.lossThresholdUsd <= 0) return { blocked: false };
  const meme = norm(g.meme);
  const closedIds = new Set(
    g.positions.filter((p) => p.status === "closed").map((p) => p.tokenId),
  );
  const memeByToken = new Map<string, string>();
  for (const p of g.positions) {
    if (norm(p.token0) === meme) memeByToken.set(p.tokenId, meme);
    else if (norm(p.token1) === meme) memeByToken.set(p.tokenId, meme);
  }
  const pnlByToken = new Map<string, number>();
  for (const r of g.ledger) {
    if (r.internal) continue;
    if (!memeByToken.has(r.tokenId)) continue;
    const m = r.kind === "deposit" ? -1 : 1; // withdrawal & fee_claim positif
    pnlByToken.set(r.tokenId, (pnlByToken.get(r.tokenId) ?? 0) + m * Math.abs(r.usd || 0));
  }
  let lastLossTs = -1;
  let lastLossUsd = 0;
  for (const [tid, pnl] of pnlByToken) {
    if (pnl > -g.lossThresholdUsd) continue;
    if (!closedIds.has(tid)) continue; // posisi masih open → belum realisasi
    const row = g.positions.find((p) => p.tokenId === tid);
    const closedAt = (row as (RiskPositionRow & { closedAt?: number }) | undefined)?.closedAt ?? 0;
    if (closedAt > lastLossTs) {
      lastLossTs = closedAt;
      lastLossUsd = pnl;
    }
  }
  if (lastLossTs < 0) return { blocked: false };
  const cooldownMs = g.cooldownHours * 3_600_000;
  const leftMs = lastLossTs + cooldownMs - g.nowMs;
  if (leftMs <= 0) return { blocked: false };
  return {
    blocked: true,
    reason:
      `re-entry cooldown — loss $${Math.round(lastLossUsd)} pada token ini ` +
      `${Math.round((g.nowMs - lastLossTs) / 3_600_000 * 10) / 10}h lalu, cooldown ${g.cooldownHours}h ` +
      `(sisa ${Math.round(leftMs / 3_600_000 * 10) / 10}h)`,
    lastLossUsd,
    hoursLeft: Math.round(leftMs / 3_600_000 * 10) / 10,
  };
}

/** Env readers (dipanggil saat keputusan, bukan saat import — tes bisa set env bebas). */
export function reentryCooldownHours(): number {
  return Math.max(0, Number(process.env.CF_REENTRY_COOLDOWN_H) || 0);
}
export function reentryLossThresholdUsd(): number {
  return Math.max(0, Number(process.env.CF_REENTRY_LOSS_USD) || 100);
}
export function dailyLossStopUsd(): number {
  return Math.max(0, Number(process.env.CF_DAILY_LOSS_STOP_USD) || 0);
}

/** Override operator via Telegram (panel /copyfarm). Null = ikut env; 0 = OFF eksplisit. */
export type DailyStopOverride = number | null | undefined;

/**
 * Ambang circuit-breaker efektif = override TG menimpa env. Override 0 = OFF
 * eksplisit (menimpa env on). Tanpa override (null/undefined) → env.
 */
export function dailyLossStopUsdResolved(ovr: DailyStopOverride): number {
  if (typeof ovr === "number" && Number.isFinite(ovr) && ovr >= 0) return ovr;
  return dailyLossStopUsd();
}

/**
 * Circuit-breaker harian (PURE): Σ realized (wd − dep + fee) posisi CLOSED
 * yang closed_at jatuh HARI UTC yang sama dgn nowMs. Posisi closed tanpa closedAt
 * tidak dihitung (tak bisa dipetakan ke hari).
 * Catatan sengaja: realized "hari ini" mencakup semua posisi yang tutup hari ini
 * (bukan yang dibuka hari ini) — sesuai sinyal risiko yang mau ditangkap
 * (crash 24/09 menutup 15 posisi terbuka hari itu).
 */
export function dailyRealizedUsd(nowMs: number, positions: RiskPositionRow[], ledger: RiskLedgerRow[]): number {
  const d = new Date(nowMs);
  const dayKey = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const closed = new Map<string, number>(); // tokenId -> closedAt
  for (const p of positions) {
    if (p.status !== "closed") continue;
    const ca = (p as RiskPositionRow & { closedAt?: number }).closedAt;
    if (!ca) continue;
    closed.set(p.tokenId, ca);
  }
  const pnl = new Map<string, number>();
  for (const r of ledger) {
    if (r.internal) continue;
    if (!closed.has(r.tokenId)) continue;
    const m = r.kind === "deposit" ? -1 : 1;
    pnl.set(r.tokenId, (pnl.get(r.tokenId) ?? 0) + m * Math.abs(r.usd || 0));
  }
  let sum = 0;
  for (const [tid, p] of pnl) {
    const ca = closed.get(tid) ?? 0;
    const k = new Date(ca);
    if (Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()) === dayKey) sum += p;
  }
  return sum;
}

export type DailyBreakVerdict = { blocked: boolean; reason?: string; realizedToday: number };

export function dailyBreak(
  nowMs: number,
  positions: RiskPositionRow[],
  ledger: RiskLedgerRow[],
  stopUsd: number,
): DailyBreakVerdict {
  const realizedToday = dailyRealizedUsd(nowMs, positions, ledger);
  if (stopUsd <= 0 || realizedToday > -stopUsd) return { blocked: false, realizedToday };
  return {
    blocked: true,
    reason: `circuit-breaker harian — realized hari ini $${Math.round(realizedToday)} ≤ −$${Math.round(stopUsd)}`,
    realizedToday,
  };
}

/**
 * Dead-range alarm (PURE, gate #5-lite / audit 02/11 probe 16):
 * posisi OPEN berumur ≥ deadHours dengan fee akumulasi < $1 = "range mati" —
 * tidak pernah menghasilkan satu transaksi pun; pola yang mendominasi loss besar
 * (30/38 loss ≤ −$80 punya fee <$1, Σ −$5.038). Bukan blok: hanya kandidat alert.
 */
export type DeadRangeInput = {
  tokenId: string;
  openedAtMs: number;
  feeUsd: number;
};
export type DeadRangeVerdict = { dead: boolean; ageHours: number };

export function deadRange(
  nowMs: number,
  p: DeadRangeInput,
  deadHours: number,
): DeadRangeVerdict {
  const ageHours = (nowMs - p.openedAtMs) / 3_600_000;
  return { dead: ageHours >= deadHours && p.feeUsd < 1, ageHours };
}

/** Kembalikan daftar posisi open yang memenuhi kriteria range mati. */
export function deadRangeScan(
  nowMs: number,
  openPositions: Array<DeadRangeInput>,
  deadHours: number,
): DeadRangeInput[] {
  if (deadHours <= 0) return [];
  return openPositions.filter((p) => deadRange(nowMs, p, deadHours).dead);
}
