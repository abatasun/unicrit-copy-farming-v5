/**
 * copyBatchRank.ts — batch ranking + Darwinian weight + mature lane
 * (port ide Azimuth pgen0x/azimuth, MIT, audit 4-lapis 29/12) — SHADOW ONLY.
 *
 * Tiga ide Azimuth yang diport jadi satu modul murni (tanpa I/O, bisa dites):
 *
 * 1. BATCH RANKING — Azimuth tidak mengeksekusi kandidat first-come-first-served;
 *    satu batch diperingkat deterministik dan survivor terkuat yang menang.
 *    Di unicrit, copy tetap jalan urutan masuk (shadow), tapi jurnal mencatat
 *    "kalau pakai batch-rank, siapa yang seharusnya dipilih duluan".
 *
 * 2. DARWINIAN WEIGHT — Azimuth memberi bobot dari outcome jurnal. Diport:
 *    target wallet dengan PnL rata-rata negatif menurunkan skor kandidatnya,
 *    positif menaikkan — dengan smoothing prior (Laplace) supaya 1 trade hoki
 *    atau 1 trade sial tidak mendominasi.
 *
 * 3. MATURE LANE — Azimuth mature.go: pool ≥24h yang MASIH printing fee/TVL
 *    adalah kelas risiko berbeda dari launch segar (rug-risk lebih rendah,
 *    upside lebih kecil; fee kering =dead pool berjalan lambat). Diport sebagai
 *    klasifikasi lane, bukan gate.
 *
 * SHADOW ONLY: tidak satu pun fungsi di sini memblokir copy. Kalibrasi dari
 * data shadow dulu (pola rival gate 29/12) sebelum dipromosikan hard-gate.
 */

// ─── 1. Darwinian weight ────────────────────────────────────────────────────

export type TargetStat = {
  /** Address target wallet (lowercase). */
  target: string;
  /** Jumlah siklus closed untuk target ini. */
  n: number;
  /** Total PnL USD (negatif = rugi). */
  pnlUsd: number;
  /** Jumlah siklus profit. */
  wins: number;
};

export type DarwinWeight = {
  target: string;
  n: number;
  /** Rata-rata PnL ter-smoothing prior: (pnlUsd + priorN·priorPnl) / (n + priorN). */
  smoothedPnlUsd: number;
  /** Multiplier 0.5–1.5 (default) untuk skor kandidat dari target ini. */
  weight: number;
};

export type DarwinOpts = {
  /** Prior jumlah trade (Laplace) — default 3. */
  priorN?: number;
  /** Prior PnL per trade USD — default 0 (netral). */
  priorPnlUsd?: number;
  minWeight?: number;
  maxWeight?: number;
};

export const DARWIN_PRIOR_N_DEFAULT = 3;

/**
 * Bobot per target dari statistik jurnal. Target tanpa data TIDAK dikembalikan
 * (caller memakai weight netral 1.0). Smoothing prior: target baru (n kecil)
 * ditarik ke arah prior, bukan langsung ekstrem.
 *
 * Skala: ±$100 rata-rata PnL per trade ≈ geser weight ke batas 1.5× / 0.5×.
 */
export function darwinWeights(stats: TargetStat[], opts?: DarwinOpts): DarwinWeight[] {
  const priorN = opts?.priorN ?? DARWIN_PRIOR_N_DEFAULT;
  const priorPnl = opts?.priorPnlUsd ?? 0;
  const lo = opts?.minWeight ?? 0.5;
  const hi = opts?.maxWeight ?? 1.5;
  const out: DarwinWeight[] = [];
  for (const s of stats) {
    if (!s.target || s.n <= 0) continue;
    const smoothed = (s.pnlUsd + priorN * priorPnl) / (s.n + priorN);
    const raw = 1 + smoothed / 100;
    const weight = Math.max(lo, Math.min(hi, raw));
    out.push({ target: s.target.toLowerCase(), n: s.n, smoothedPnlUsd: smoothed, weight });
  }
  return out;
}

// ─── 2. Mature lane ─────────────────────────────────────────────────────────

export type MatureLane = "fresh" | "mature" | "unknown";

export type MatureVerdict = {
  lane: MatureLane;
  /** fee/TVL masih di atas ambang? null = fee tak diketahui. */
  stillPrinting: boolean | null;
  ageHours: number | null;
  why: string;
};

/** Umur minimum pool untuk disebut mature (jam) — port Azimuth MinAge 24h. */
export const MATURE_AGE_H_DEFAULT = Number(process.env.CF_MATURE_AGE_H || 24);
/** fee/TVL 24h (%) minimum agar mature disebut masih printing. */
export const MATURE_FEE_TVL_PCT_DEFAULT = 0.3;

export type MatureOpts = {
  minAgeHours?: number;
  minFeeTvl24hPct?: number;
};

export function matureLane(
  poolAgeHours: number | null,
  feeTvl24hPct: number | null,
  opts?: MatureOpts,
): MatureVerdict {
  const ageH = opts?.minAgeHours ?? MATURE_AGE_H_DEFAULT;
  const feePct = opts?.minFeeTvl24hPct ?? MATURE_FEE_TVL_PCT_DEFAULT;
  if (poolAgeHours == null) {
    return { lane: "unknown", stillPrinting: null, ageHours: null, why: "umur pool tak diketahui" };
  }
  const age = poolAgeHours;
  const lane: MatureLane = age >= ageH ? "mature" : "fresh";
  const still = feeTvl24hPct == null ? null : feeTvl24hPct >= feePct;
  const feeTxt = still == null ? "fee n/a" : `feeTVL ${feeTvl24hPct!.toFixed(2)}%`;
  const why =
    lane === "mature"
      ? still === true
        ? `umur ${age.toFixed(1)}h ≥ ${ageH}h & ${feeTxt} — masih printing`
        : still === false
          ? `umur ${age.toFixed(1)}h tapi ${feeTxt} — fee kering`
          : `umur ${age.toFixed(1)}h ≥ ${ageH}h, ${feeTxt}`
      : `umur ${age.toFixed(1)}h < ${ageH}h — fresh`;
  return { lane, stillPrinting: still, ageHours: age, why };
}

// ─── 3. Batch ranking ───────────────────────────────────────────────────────

export type RankCandidate = {
  /** Key kandidat copy (a.key). */
  key: string;
  /** Skor conviction 0–100 (dari copyRivalGate.convictionScore). */
  conviction: number;
  /** Bobot Darwin target ini (1.0 = tanpa data). */
  darwinWeight: number;
};

export type RankedCandidate = RankCandidate & { score: number };

/**
 * Peringkat batch deterministik: score = conviction × darwinWeight.
 * Tie-break: conviction lebih tinggi → key leksikografis (identik input =
 * identik output, sifat wajib dari ranker Azimuth).
 * Urutan copy TIDAK diubah oleh fungsi ini — caller hanya mencatat.
 */
export function rankBatch(cands: RankCandidate[]): RankedCandidate[] {
  return cands
    .map((c) => ({ ...c, score: c.conviction * c.darwinWeight }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.conviction - a.conviction ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
}
