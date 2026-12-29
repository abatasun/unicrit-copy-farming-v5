/**
 * copy-batch-rank.test.mts — test murni untuk copyBatchRank.ts
 * (batch ranking + Darwinian weight + mature lane, port Azimuth).
 * Jalankan: npx tsx scripts/copy-batch-rank.test.mts
 * Tanpa I/O, tanpa env dependency.
 */
import {
  darwinWeights,
  matureLane,
  rankBatch,
  type RankCandidate,
  type TargetStat,
} from "../src/bot/copyBatchRank.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, extra = ""): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

// ─── darwinWeights ──────────────────────────────────────────────────────────
console.log("darwinWeights:");
{
  // 1. Array kosong → array kosong.
  check("stats kosong → output kosong", darwinWeights([]).length === 0);

  // 2. n=0 → di-skip (caller pakai weight netral).
  check("n=0 di-skip", darwinWeights([{ target: "0xabc", n: 0, pnlUsd: -500, wins: 0 }]).length === 0);

  // 3. Target kosong → di-skip.
  check("target kosong di-skip", darwinWeights([{ target: "", n: 5, pnlUsd: 100, wins: 3 }]).length === 0);

  // 4. PnL netral (0) → weight 1.0 pas.
  const w0 = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: 0, wins: 5 }]);
  check("pnl 0 → weight 1.0", w0.length === 1 && Math.abs(w0[0]!.weight - 1) < 1e-9, JSON.stringify(w0));

  // 5. PnL positif → weight > 1.
  const wp = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: 50, wins: 7 }]);
  check("pnl +50/rata → weight >1", wp[0]!.weight > 1, JSON.stringify(wp));

  // 6. PnL negatif → weight < 1.
  const wn = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: -50, wins: 3 }]);
  check("pnl -50/rata → weight <1", wn[0]!.weight < 1, JSON.stringify(wn));

  // 7. Clamp bawah 0.5: rugi besar tidak membuat weight 0.
  //    smoothed = -1000/13 = -76.9 → raw = 0.231 → clamp ke 0.5.
  const wmax = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: -1000, wins: 0 }]);
  check("clamp bawah 0.5", wmax[0]!.weight === 0.5, JSON.stringify(wmax));

  // 8. Clamp atas 1.5: profit besar tidak meledak.
  const wmin = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: 1000, wins: 10 }]);
  check("clamp atas 1.5 → maxWeight", wmin[0]!.weight === 1.5, JSON.stringify(wmin));

  // 9. Smoothing prior: 1 trade +$100 dengan prior 3×$0 → smoothed $25 (bukan $100).
  const ws = darwinWeights([{ target: "0xabc", n: 1, pnlUsd: 100, wins: 1 }], { priorN: 3 });
  check("smoothing prior: (100+0)/(1+3)=25", Math.abs(ws[0]!.smoothedPnlUsd - 25) < 1e-9, JSON.stringify(ws));
  check("smoothing → weight 1.25", Math.abs(ws[0]!.weight - 1.25) < 1e-9);

  // 10. Prior PnL non-nol: 1 trade $0 dengan prior +$10 → smoothed 7.5.
  const wp2 = darwinWeights([{ target: "0xabc", n: 1, pnlUsd: 0, wins: 0 }], {
    priorN: 3,
    priorPnlUsd: 10,
  });
  check("priorPnlUsd: (0+30)/4=7.5", Math.abs(wp2[0]!.smoothedPnlUsd - 7.5) < 1e-9, JSON.stringify(wp2));

  // 11. Target di-lowercase.
  const wl = darwinWeights([{ target: "0xABC", n: 4, pnlUsd: 0, wins: 2 }]);
  check("target lowercase", wl[0]!.target === "0xabc");

  // 12. minWeight/maxWeight custom.
  const wc = darwinWeights([{ target: "0xabc", n: 10, pnlUsd: -500, wins: 0 }], {
    minWeight: 0.8,
    maxWeight: 1.2,
  });
  check("custom clamp [0.8,1.2]", wc[0]!.weight === 0.8, JSON.stringify(wc));
}

// ─── matureLane ─────────────────────────────────────────────────────────────
console.log("matureLane:");
{
  // 13. Umur null → unknown.
  const u = matureLane(null, 1.0);
  check("umur null → unknown", u.lane === "unknown" && u.stillPrinting === null);

  // 14. Pool segar (<24h) → fresh.
  const f = matureLane(5, 2.0);
  check("5h → fresh", f.lane === "fresh" && f.stillPrinting === true, JSON.stringify(f));

  // 15. Pool ≥24h masih printing → mature & stillPrinting true.
  const m = matureLane(48, 1.0);
  check("48h fee 1% → mature printing", m.lane === "mature" && m.stillPrinting === true, JSON.stringify(m));

  // 16. Pool ≥24h fee kering → mature tapi masih-printing false.
  const d = matureLane(48, 0.05);
  check("48h fee 0.05% → mature fee kering", d.lane === "mature" && d.stillPrinting === false, JSON.stringify(d));

  // 17. Fee null → mature tapi stillPrinting null.
  const nf = matureLane(48, null);
  check("fee null → stillPrinting null", nf.lane === "mature" && nf.stillPrinting === null, JSON.stringify(nf));

  // 18. Batas eksak 24h → mature (>=, bukan >).
  const b = matureLane(24, 0.3);
  check("24h fee 0.3% pas → mature printing", b.lane === "mature" && b.stillPrinting === true, JSON.stringify(b));

  // 19. Opsi custom (age 12h, fee 1%).
  const o = matureLane(12, 1.5, { minAgeHours: 12, minFeeTvl24hPct: 1 });
  check("custom 12h/1% → mature", o.lane === "mature" && o.stillPrinting === true);
}

// ─── rankBatch ──────────────────────────────────────────────────────────────
console.log("rankBatch:");
{
  // 20. Score = conviction × weight.
  const r1 = rankBatch([{ key: "k1", conviction: 80, darwinWeight: 1.2 }]);
  check("score 80×1.2=96", r1[0]!.score === 96, JSON.stringify(r1));

  // 21. Urutan menurun by score.
  const cands: RankCandidate[] = [
    { key: "a", conviction: 50, darwinWeight: 1.0 },
    { key: "b", conviction: 70, darwinWeight: 0.6 }, // 42
    { key: "c", conviction: 60, darwinWeight: 1.0 }, // 60
    { key: "d", conviction: 90, darwinWeight: 1.1 }, // 99
  ];
  const r2 = rankBatch(cands);
  check("urut skor desc d,c,a,b", r2.map((x) => x.key).join(",") === "d,c,a,b", r2.map((x) => `${x.key}:${x.score}`).join(" "));

  // 22. Tie score → conviction lebih tinggi menang.
  const r3 = rankBatch([
    { key: "rendah-conv", conviction: 40, darwinWeight: 1.5 }, // 60
    { key: "tinggi-conv", conviction: 60, darwinWeight: 1.0 }, // 60
  ]);
  check("tie 60 → conviction tinggi duluan", r3[0]!.key === "tinggi-conv", JSON.stringify(r3));

  // 23. Tie total (score+conviction) → key leksikografis.
  const r4 = rankBatch([
    { key: "zz", conviction: 50, darwinWeight: 1 },
    { key: "aa", conviction: 50, darwinWeight: 1 },
  ]);
  check("tie total → key asc (aa duluan)", r4[0]!.key === "aa" && r4[1]!.key === "zz");

  // 24. Batch kosong → array kosong.
  check("batch kosong → kosong", rankBatch([]).length === 0);

  // 25. Determinisme: input sama → output identik.
  const a = rankBatch(cands);
  const b2 = rankBatch([...cands].reverse());
  check("deterministik (urutan input tak mengubah hasil)", JSON.stringify(a) === JSON.stringify(b2));

  // 26. Input TIDAK dimutasi (sort di copy).
  const input: RankCandidate[] = [
    { key: "b", conviction: 10, darwinWeight: 1 },
    { key: "a", conviction: 90, darwinWeight: 1 },
  ];
  rankBatch(input);
  check("input tidak dimutasi", input[0]!.key === "b", JSON.stringify(input));
}

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
