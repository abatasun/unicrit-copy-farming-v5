/**
 * copyRivalGate.ts — PVP rival gate + conviction floor (port ide Azimuth, audit 29/12).
 *
 * Azimuth (pgen0x/azimuth, MIT) mendeteksi "ticker war": kandidat yang disaingi
 * token same-symbol lain dengan pool hidup → hindari LP di sisi yang kalah.
 * Diport ke unicrit sebagai SHADOW gate: tidak pernah memblokir copy; hanya
 * mencatat verdict di jurnal copy-farm + shadow log supaya bisa dievaluasi
 * empiris (OOS) sebelum dipromosikan jadi hard gate (pola lpAntiLvrGate 29/12).
 *
 * Keputusan MURNI di sini (tes tanpa I/O). I/O (DexScreener) di caller.
 */

export type RivalPool = {
  /** dexId + pairAddress dari DexScreener. */
  key: string;
  /** base token CA (lowercase) — pool ini untuk token apa. */
  baseToken: string;
  /** true kalau base-nya BUKAN token kandidat (artinya rival same-symbol). */
  isRival: boolean;
  liquidityUsd: number;
  volume24hUsd: number;
  /** Umur pool (jam) bila diketahui, null kalau tidak. */
  ageHours: number | null;
};

export type RivalVerdict = {
  /** Ada rival same-symbol dengan pool likuid? */
  rivalExists: boolean;
  /** Rival terkuat (likuiditas tertinggi), null kalau tak ada. */
  strongest: RivalPool | null;
  /** Likuiditas rival vs kandidat (≥1 = rival lebih besar). */
  rivalVsCandidate: number | null;
  /** Rival layak dihindari: likuid + tua cukup (bukan launcher sesat jalan). */
  threatening: boolean;
};

/** Kandidat dianggap kalah PVP bila rival lebih likuid & pool-nya cukup matang. */
export function rivalVerdict(
  candidateSymbol: string,
  candidateBaseCa: string | null,
  candidateLiquidityUsd: number,
  pools: RivalPool[],
  opts?: { minRivalLiqUsd?: number; minRivalAgeHours?: number },
): RivalVerdict {
  const minLiq = opts?.minRivalLiqUsd ?? 10_000;
  const minAge = opts?.minRivalAgeHours ?? 24;
  const sym = candidateSymbol.trim().toLowerCase();
  const cand = (candidateBaseCa ?? "").toLowerCase();

  const rivals = pools.filter(
    (p) =>
      p.isRival &&
      p.baseToken !== cand &&
      p.liquidityUsd >= minLiq &&
      (p.ageHours == null || p.ageHours >= minAge),
  );
  if (sym.length < 2 || rivals.length === 0) {
    return { rivalExists: false, strongest: null, rivalVsCandidate: null, threatening: false };
  }
  const strongest = rivals.reduce((a, b) => (b.liquidityUsd > a.liquidityUsd ? b : a));
  const ratio = candidateLiquidityUsd > 0 ? strongest.liquidityUsd / candidateLiquidityUsd : null;
  return {
    rivalExists: true,
    strongest,
    rivalVsCandidate: ratio,
    // Ancaman nyata: rival sebanding/lebih besar ATAU kandidat kecil vs rival besar.
    threatening: ratio == null ? true : ratio >= 1,
  };
}

/**
 * Conviction floor (Azimuth): kandidat tunggal di satu siklus tidak boleh
 * auto-lolos hanya karena satu-satunya. Shadow-only di unicrit — dicatat,
 * tidak memblokir.
 */
export type ConvictionInput = {
  /** Berapa kandidat lolos gate di window poll ini (termasuk yang ini). */
  candidatesInCycle: number;
  /** GMGN security verdict kandidat. */
  securityOk: boolean;
  /** fee/TVL 24h (%) — proxy kualitas yield pool. */
  feeTvl24hPct: number | null;
  /** Likuiditas pool kandidat (USD). */
  liquidityUsd: number | null;
  /** Umur token saat entry (jam) — studi 851 siklus 29/12: 24–168h WR 48-52%, >30d WR 27%. */
  tokenAgeHours?: number | null;
  /** Volume 24h (USD) — studi: ≥$200k WR 41%, <$50k WR 18% (monoton). */
  volume24hUsd?: number | null;
};

export type ConvictionVerdict = {
  /** Skor 0–100. */
  score: number;
  /** true = skor di bawah floor → (kelak) perlu konfirmasi operator. */
  belowFloor: boolean;
  /** Alasan singkat untuk jurnal. */
  why: string;
};

/** Ambang floor default — akan dikalibrasi dari data shadow, bukan angka final. */
export const CONVICTION_FLOOR_DEFAULT = Number(process.env.CF_CONVICTION_FLOOR || 40);

export function convictionScore(inp: ConvictionInput, floor = CONVICTION_FLOOR_DEFAULT): ConvictionVerdict {
  let score = 50;
  const parts: string[] = [];

  if (inp.candidatesInCycle <= 1) {
    score -= 15;
    parts.push("kandidat tunggal -15");
  } else {
    score += 5;
    parts.push(`w${inp.candidatesInCycle} +5`);
  }
  if (inp.securityOk) {
    score += 15;
    parts.push("sec +15");
  } else {
    score -= 25;
    parts.push("sec FAIL -25");
  }
  if (inp.feeTvl24hPct != null) {
    if (inp.feeTvl24hPct >= 1) {
      score += 15;
      parts.push("feeTVL>=1% +15");
    } else if (inp.feeTvl24hPct >= 0.3) {
      score += 5;
      parts.push("feeTVL>=0.3% +5");
    } else {
      score -= 10;
      parts.push("feeTVL tipis -10");
    }
  } else {
    parts.push("feeTVL n/a");
  }
  if (inp.liquidityUsd != null) {
    if (inp.liquidityUsd >= 100_000) {
      score += 10;
      parts.push("liq>=100k +10");
    } else if (inp.liquidityUsd < 30_000) {
      score -= 10;
      parts.push("liq<30k -10");
    }
  }
  // Umur token (studi 851 siklus 29/12): zona 24–168h WR 48-52%, >30 hari WR 27%.
  if (inp.tokenAgeHours != null) {
    if (inp.tokenAgeHours >= 24 && inp.tokenAgeHours <= 168) {
      score += 10;
      parts.push("umur 1-7d +10");
    } else if (inp.tokenAgeHours > 720) {
      score -= 15;
      parts.push("umur >30d -15");
    }
  }
  // Volume 24h (studi: WR monoton naik; ≥$200k 41%, <$50k 18%).
  if (inp.volume24hUsd != null) {
    if (inp.volume24hUsd >= 200_000) {
      score += 10;
      parts.push("vol>=200k +10");
    } else if (inp.volume24hUsd < 50_000) {
      score -= 10;
      parts.push("vol<50k -10");
    }
  }

  score = Math.max(0, Math.min(100, score));
  const belowFloor = score < floor;
  return { score, belowFloor, why: parts.join(", ") };
}

/** Anti-IL tag (studi 29/12: 611/866 siklus unfilled; loss besar = range tertembus cepat). */
export type IlRiskInput = {
  /** sideRangePct: seberapa jauh harga di luar range target (negatif = dump melewati range). */
  sideRangePct: number | null;
  /** Range target sudah filled-through oleh harga saat ini? */
  rangeFill?: "unfilled" | "in-range" | "filled-through" | null;
};

export type IlRiskVerdict = {
  /** Salinan pisau jatuh: harga sudah menembus range target saat entry. */
  catchingKnife: boolean;
  /** Jarak dump ke range < ambang (kita membeli tepat di atas jurang). */
  nearRange: boolean;
  why: string;
};

/** Dump ≤ ambang % menembus range = kopi pisau jatuh (studi: loss besar median 0%). */
export const IL_DUMP_TH_PCT = Number(process.env.CF_IL_DUMP_TH_PCT || 5);

export function ilRiskVerdict(inp: IlRiskInput, dumpThPct = IL_DUMP_TH_PCT): IlRiskVerdict {
  const fill = inp.rangeFill ?? null;
  const catchingKnife = fill === "filled-through" || (inp.sideRangePct != null && inp.sideRangePct <= -dumpThPct);
  const nearRange = !catchingKnife && inp.sideRangePct != null && inp.sideRangePct > -dumpThPct && inp.sideRangePct < 0;
  const parts: string[] = [];
  if (catchingKnife) parts.push(`harga sudah ${inp.sideRangePct != null ? `${inp.sideRangePct.toFixed(1)}% menembus range` : "filled-through"}`);
  else if (nearRange) parts.push(`dump ke range cuma ${inp.sideRangePct!.toFixed(1)}%`);
  return { catchingKnife, nearRange, why: parts.join(", ") };
}
