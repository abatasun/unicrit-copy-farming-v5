/**
 * ilCalculator.ts — kalkulator potensi IL/inventory-loss posisi LP single-sided
 * quote (pola copy unicrit: deposit USDG, range bid di bawah harga).
 *
 * Pertanyaan operator 29/12: "apakah potensi IL besar bisa dihitung sesudah open
 * dan sebelum open posisi?" → BISA EKSAK untuk pre-open: nilai posisi di harga
 * mana pun = fungsi deterministik dari geometri range (Uniswap v3/v4 AMM),
 * tanpa I/O. Studi 851 siklus 29/12: 70% siklus tak pernah in-range (0 IL),
 * 30% sisanya menanggung dump → angka eksak sebelum modal keluar = keputusan
 * entry yang lebih baik.
 *
 * Semantik input (konsisten jurnal + kartu existing):
 *   - sideRangePct s: jarak TEPi BAWAH range ke harga sekarang, % harga meme
 *     (−30 = meme harus dump 30% untuk menyentuh tepi bawah). Dari
 *     sideRangePercent() — orientation-correct.
 *   - widthPercent w: lebar range % (w = (1 − pLo/pHi)·100, dari
 *     widthPercentFromTicks). Hanya case s ≤ 0 (range di bawah harga) yang
 *     dihitung — case lain balik null (n/a), bukan tebakan.
 *
 * Matematika (harga dinormalisasi P0=1, satuan quote):
 *   pLo = 1 + s/100;  pHi = pLo / (1 − w/100);  L = D / (√pHi − √pLo)
 *   p ≥ pHi          : V = D                     (belum sentuh, 100% quote)
 *   p ∈ [pLo, pHi]   : V = L·(2√p − p/√pHi − √pLo)
 *   p < pLo          : V = L·(1/√pLo − 1/√pHi)·p  (100% meme, linear)
 *   lossPct = (1 − V/D)·100. Benchmark = menahan quote (deposit D) — kerangka
 *   nyata untuk single-sided quote, bukan "IL vs HODL 50/50" klasik.
 *
 * MURNI — tanpa I/O, bisa diuji deterministik.
 */

export type IlScenario = {
  /** Harga setelah dump, sebagai fraksi harga entry (1 = flat). */
  priceFrac: number;
  /** Nilai posisi sebagai % deposit (0–100+). */
  valuePctOfDeposit: number;
  /** Kehilangan vs menahan quote, % (positif = rugi). */
  lossPct: number;
  zone: "above-range" | "in-range" | "below-range";
};

/** Tepi range sebagai fraksi harga. null bila input tak valid (n/a, bukan 0). */
export function rangeEdges(sideRangePct: number, widthPercent: number): { pLo: number; pHi: number } | null {
  if (!Number.isFinite(sideRangePct) || !Number.isFinite(widthPercent)) return null;
  if (sideRangePct > 0) return null; // range di atas harga (ask-side) — bukan pola copy kita
  const pLo = 1 + sideRangePct / 100;
  const w = widthPercent;
  if (!(pLo > 0) || !(w > 0) || w >= 100) return null;
  const pHi = pLo / (1 - w / 100);
  if (!(pHi > pLo) || !(pHi < 1)) return null; // pHi ≥ 1 = range menembus harga sekarang
  return { pLo, pHi };
}

/** Nilai posisi (fraksi deposit) pada priceFrac. null = n/a. */
export function valueFracAt(sideRangePct: number, widthPercent: number, priceFrac: number): number | null {
  const e = rangeEdges(sideRangePct, widthPercent);
  if (!e) return null;
  const { pLo, pHi } = e;
  const p = priceFrac;
  if (!Number.isFinite(p) || p <= 0) return null;
  if (p >= pHi) return 1;
  const L = 1 / (Math.sqrt(pHi) - Math.sqrt(pLo)); // dinormalisasi D=1
  if (p >= pLo) {
    const v = L * (2 * Math.sqrt(p) - p / Math.sqrt(pHi) - Math.sqrt(pLo));
    return Math.max(0, Math.min(1, v));
  }
  const v = L * (1 / Math.sqrt(pLo) - 1 / Math.sqrt(pHi)) * p;
  return Math.max(0, v);
}

/** Skenario satu dump: lossPct vs menahan quote. null = n/a. */
export function ilScenario(sideRangePct: number, widthPercent: number, dumpPct: number): IlScenario | null {
  const e = rangeEdges(sideRangePct, widthPercent);
  if (!e) return null;
  const priceFrac = 1 - dumpPct / 100;
  const v = valueFracAt(sideRangePct, widthPercent, priceFrac);
  if (v == null) return null;
  const { pLo, pHi } = e;
  const zone = priceFrac >= pHi ? "above-range" : priceFrac >= pLo ? "in-range" : "below-range";
  return { priceFrac, valuePctOfDeposit: v * 100, lossPct: (1 - v) * 100, zone };
}

/** Dump % yang dibutuhkan agar harga MASUK range (0 = sudah di dalam). */
export function ilEnterDumpPct(sideRangePct: number, widthPercent: number): number | null {
  const e = rangeEdges(sideRangePct, widthPercent);
  if (!e) return null;
  return Math.max(0, (1 - e.pHi) * 100);
}

/** Dump % ke tepi bawah range (= titik exposure penuh meme). */
export function ilEdgeDumpPct(sideRangePct: number): number | null {
  if (!Number.isFinite(sideRangePct) || sideRangePct > 0) return null;
  return -sideRangePct;
}

/**
 * Baris kartu kompak: kapan masuk range, rugi di tepi, rugi pada dump dalam.
 * null = n/a (range ask-side / degenerate) — kartu tak menampilkan apa-apa.
 */
export function ilCardTag(
  sideRangePct: number,
  widthPercent: number,
  dumps: number[] = [50],
): string | null {
  const e = rangeEdges(sideRangePct, widthPercent);
  if (!e) return null;
  const enter = ilEnterDumpPct(sideRangePct, widthPercent) ?? 0;
  const edge = ilEdgeDumpPct(sideRangePct) ?? 0;
  const edgeLoss = ilScenario(sideRangePct, widthPercent, edge)?.lossPct ?? 0;
  const parts = [`masuk −${enter.toFixed(1)}%`, `tepi(${edge.toFixed(0)}%) −${edgeLoss.toFixed(1)}%`];
  for (const d of dumps) {
    const sc = ilScenario(sideRangePct, widthPercent, d);
    if (sc && d > edge) parts.push(`dump−${d}% −${sc.lossPct.toFixed(1)}%`);
  }
  return `📉 IL: ${parts.join(" · ")}`;
}
