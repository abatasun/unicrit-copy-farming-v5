/**
 * copy-il-calc.test.mts — test murni ilCalculator.ts (tanpa I/O).
 * Jalankan: npx tsx scripts/copy-il-calc.test.mts
 *
 * Referensi: geometric properties Uniswap v3 single-sided quote range.
 * Value function in-range: V(p) = L(2√p − p/√pHi − √pLo), L = 1/(√pHi−√pLo).
 */

import {
  rangeEdges,
  valueFracAt,
  ilScenario,
  ilEnterDumpPct,
  ilEdgeDumpPct,
  ilCardTag,
} from "../src/bot/ilCalculator.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  ✗ ${name} ${detail}`);
  }
}

// ── rangeEdges ──
// 1. s=-30, w=30 → pLo=0.70, pHi=1.0 exactly → INVALID (pHi<1 required).
//    widthPercentFromTicks rounds, so w=30 with s=-30 → pHi = 0.7/0.7 = 1.0.
check("s=-30 w=30 → null (pHi=1)", rangeEdges(-30, 30) === null);
// 2. s=-30, w=25 → pLo=0.70, pHi=0.9333
const e2 = rangeEdges(-30, 25)!;
check("s=-30 w=25 → pLo=0.70", Math.abs(e2.pLo - 0.7) < 1e-9, JSON.stringify(e2));
check("s=-30 w=25 → pHi=0.9333", Math.abs(e2.pHi - 0.7 / 0.75) < 1e-9);
// 3. ask-side (s>0) → null
check("s=+20 → null", rangeEdges(20, 25) === null);
// 4. width 100 / 0 → null
check("w=100 → null", rangeEdges(-30, 100) === null);
check("w=0 → null", rangeEdges(-30, 0) === null);
// 5. NaN → null
check("NaN → null", rangeEdges(NaN, 25) === null);

// ── valueFracAt ──
// 6. p ≥ pHi → 1 (belum sentuh)
check("p=1 → 1.0", valueFracAt(-30, 25, 1) === 1);
check("p=pHi → 1.0", Math.abs(valueFracAt(-30, 25, 0.7 / 0.75)! - 1) < 1e-9);
// 7. p = pLo (tepi bawah) → 100% meme: V = L·(1/√pLo − 1/√pHi)·pLo
{
  const pLo = 0.7, pHi = 0.7 / 0.75;
  const L = 1 / (Math.sqrt(pHi) - Math.sqrt(pLo));
  const vExact = L * (1 / Math.sqrt(pLo) - 1 / Math.sqrt(pHi)) * pLo;
  const v = valueFracAt(-30, 25, pLo)!;
  check("p=pLo → V kontinu dari rumus", Math.abs(v - vExact) < 1e-9, `${v} vs ${vExact}`);
}
// 8. Kontinuitas di pLo dari dua sisi (in-range limit → below-range linear)
{
  const pLo = 0.7, pHi = 0.7 / 0.75;
  const L = 1 / (Math.sqrt(pHi) - Math.sqrt(pLo));
  const vIn = L * (2 * Math.sqrt(pLo) - pLo / Math.sqrt(pHi) - Math.sqrt(pLo));
  const vBelow = L * (1 / Math.sqrt(pLo) - 1 / Math.sqrt(pHi)) * pLo;
  check("kontinu di pLo", Math.abs(vIn - vBelow) < 1e-9, `${vIn} vs ${vBelow}`);
}
// 9. Kontinuitas di pHi: V(pHi⁻) = 1
{
  const pHi = 0.7 / 0.75;
  const vJustInside = valueFracAt(-30, 25, pHi - 1e-9)!;
  check("kontinu di pHi", Math.abs(vJustInside - 1) < 1e-6, `${vJustInside}`);
}
// 10. Monoton turun saat harga turun (in-range)
{
  const a = valueFracAt(-30, 25, 0.9)!;
  const b = valueFracAt(-30, 25, 0.8)!;
  check("monoton turun", a > b, `${a} vs ${b}`);
}
// 11. p < pLo linear: V(p) = V(pLo)·p/pLo
{
  const pLo = 0.7;
  const vLo = valueFracAt(-30, 25, pLo)!;
  const vHalf = valueFracAt(-30, 25, pLo / 2)!;
  check("below-range linear ×½", Math.abs(vHalf - (vLo * 0.5)) < 1e-9, `${vHalf} vs ${vLo * 0.5}`);
}
// 12. p→0 → ≈0 (rumus linear → limit 0)
check("p→0 → ≈0", (valueFracAt(-30, 25, 1e-12) ?? 1) < 1e-9);
// 13. p negatif / NaN → null
check("p=-1 → null", valueFracAt(-30, 25, -1) === null);
check("p=NaN → null", valueFracAt(-30, 25, NaN) === null);
// 14. n/a edges → null
check("ask-side → null", valueFracAt(20, 25, 0.9) === null);

// ── ilScenario ──
// 15. Dump 50% (p=0.5 < pLo=0.7): V = V(0.7)·(0.5/0.7)
{
  const sc = ilScenario(-30, 25, 50)!;
  const pLo = 0.7, pHi = 0.7 / 0.75;
  const L = 1 / (Math.sqrt(pHi) - Math.sqrt(pLo));
  const vLo = L * (1 / Math.sqrt(pLo) - 1 / Math.sqrt(pHi)) * pLo;
  const vExp = vLo * (0.5 / 0.7);
  check("dump 50% → nilai eksak", Math.abs(sc.valuePctOfDeposit - vExp * 100) < 1e-6, `${sc.valuePctOfDeposit} vs ${vExp * 100}`);
  check("dump 50% → zone below", sc.zone === "below-range");
  check("dump 50% → loss = 100−V", Math.abs(sc.lossPct - (100 - vExp * 100)) < 1e-9);
}
// 16. Dump kecil (masih di atas range) → loss 0
check("dump 5% (masih above) → loss 0", ilScenario(-30, 25, 5)?.lossPct === 0);
// 17. In-range: dump 25% → p=0.75, antara 0.7 dan 0.9333
{
  const sc = ilScenario(-30, 25, 25)!;
  check("dump 25% → zone in-range", sc.zone === "in-range", JSON.stringify(sc));
  check("dump 25% → rugi positif < full", sc.lossPct > 0 && sc.lossPct < 20, `${sc.lossPct}`);
}
// 18. n/a → null
check("ask-side scenario → null", ilScenario(20, 25, 50) === null);

// ── ilEnterDumpPct / ilEdgeDumpPct ──
// 19. Masuk range pada dump = 1−pHi = 1−0.9333 = 6.67%
check("enter dump 6.7%", Math.abs(ilEnterDumpPct(-30, 25)! - 6.6667) < 0.01, `${ilEnterDumpPct(-30, 25)}`);
// 20. Tepi bawah pada dump 30%
check("edge dump 30%", ilEdgeDumpPct(-30) === 30);
// 21. ask-side → null
check("enter ask-side → null", ilEnterDumpPct(20, 25) === null);

// ── ilCardTag ──
// 22. Format mengandung komponen kunci
{
  const tag = ilCardTag(-30, 25, [50])!;
  check("tag ada 'masuk'", tag.includes("masuk −6.7%"), tag);
  check("tag ada 'tepi'", tag.includes("tepi(30%)"), tag);
  check("tag ada dump 50", tag.includes("dump−50%"), tag);
}
// 23. Dump ≤ edge tidak ditampilkan (sudah cover tepi)
{
  const tag = ilCardTag(-30, 25, [20])!;
  check("dump 20% (≤edge) tak tampil", !tag.includes("dump−20%"), tag);
}
// 24. ask-side → null (kartu kosong)
check("tag ask-side → null", ilCardTag(20, 25) === null);

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
