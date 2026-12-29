/**
 * copy-post-close.test.mts — test murni postCloseSampler.ts (tanpa I/O).
 * Jalankan: npx tsx scripts/copy-post-close.test.mts
 */

import {
  sampleKey,
  parseOffsets,
  eligibleClose,
  dueSamples,
  buildRow,
  POST_CLOSE_OFFSETS_DEFAULT,
} from "../src/bot/postCloseSampler.js";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} — ${detail}`);
  }
}

const NOW = 1_800_000_000_000; // tetap

// ── sampleKey ──
check("key format", sampleKey(123, 15) === "123:15", sampleKey(123, 15));

// ── parseOffsets ──
check("kosong → default", JSON.stringify(parseOffsets("")) === JSON.stringify(POST_CLOSE_OFFSETS_DEFAULT));
check("undefined → default", JSON.stringify(parseOffsets(undefined)) === JSON.stringify(POST_CLOSE_OFFSETS_DEFAULT));
check("csv valid → sorted unique", JSON.stringify(parseOffsets("60, 2, 2, 15")) === JSON.stringify([2, 15, 60]));
check("csv sampah → default", JSON.stringify(parseOffsets("abc,x")) === JSON.stringify(POST_CLOSE_OFFSETS_DEFAULT));
check("csv 0/neg → default", JSON.stringify(parseOffsets("0,-5")) === JSON.stringify(POST_CLOSE_OFFSETS_DEFAULT));

// ── eligibleClose ──
const evOk: CloseLike = { ts: NOW - 3_600_000, gmgn: { address: "0xABC" } };
check("layak: 1h umur, ada CA", eligibleClose(evOk, NOW, 72));
check("skip: tanpa CA", !eligibleClose({ ts: NOW - 3_600_000, gmgn: {} }, NOW, 72));
check("skip: tanpa gmgn", !eligibleClose({ ts: NOW - 3_600_000 }, NOW, 72));
check("skip: ts sampah", !eligibleClose({ ts: 0, gmgn: { address: "0xA" } }, NOW, 72));
check("skip: masa depan", !eligibleClose({ ts: NOW + 1000, gmgn: { address: "0xA" } }, NOW, 72));
check("skip: > lookback", !eligibleClose({ ts: NOW - 80 * 3_600_000, gmgn: { address: "0xA" } }, NOW, 72));
check("layak: pas di lookback", eligibleClose({ ts: NOW - 72 * 3_600_000, gmgn: { address: "0xA" } }, NOW, 72));

// ── dueSamples ──
const offs = [2, 15, 60];
const closeTs = NOW - 30 * 60_000; // close 30m lalu
check("due: 2 & 15 jatuh tempo, 60 belum", (() => {
  const d = dueSamples(closeTs, NOW, offs, new Set());
  return d.length === 2 && d[0]!.offsetMin === 2 && d[1]!.offsetMin === 15;
})(), JSON.stringify(dueSamples(closeTs, NOW, offs, new Set())));
check("due: sudah disample → kosong", dueSamples(closeTs, NOW, offs, new Set([sampleKey(closeTs, 2), sampleKey(closeTs, 15)])).length === 0);
check("due: kosong kalau semua due disample", dueSamples(closeTs, NOW, offs, new Set([sampleKey(closeTs, 2), sampleKey(closeTs, 15), sampleKey(closeTs, 60)])).length === 0);
check("due: cap tetap terurut", (() => {
  const d = dueSamples(NOW - 120 * 60_000, NOW, offs, new Set());
  return d.length === 3 && d[0]!.offsetMin < d[1]!.offsetMin && d[1]!.offsetMin < d[2]!.offsetMin;
})());

// ── buildRow ──
const evFull: CloseLike = {
  ts: NOW - 60_000,
  target: "0xTGT",
  pnlUsd: -12.5,
  gmgn: { address: "0xABC", symbol: "MORPH", priceUsd: 0.001 },
  gmgnExit: { priceUsd: 0.0009 },
};
const row = buildRow(evFull, 15, 0.0012, NOW);
check("row: ca lowercase", row.tokenCa === "0xabc", row.tokenCa ?? "null");
check("row: symbol", row.symbol === "MORPH");
check("row: price disample", row.priceUsd === 0.0012);
check("row: entryPrice", row.entryPriceUsd === 0.001);
check("row: exitPrice", row.exitPriceUsd === 0.0009);
check("row: pnl", row.pnlUsd === -12.5);
check("row: target lowercase", row.target === "0xtgt");
check("row: offsetMin", row.offsetMin === 15);
check("row: ts = now", row.ts === NOW);

// price null tetap tercatat (offset berlalu tanpa harga → gap terlihat)
const rowNull = buildRow(evFull, 60, null, NOW);
check("row: price null boleh", rowNull.priceUsd === null && rowNull.offsetMin === 60);

// harga entry tanpa gmgn → null
const rowNoGmgn = buildRow({ ts: NOW, gmgn: { address: "0xA" } }, 2, 0.5, NOW);
check("row: entryPrice null bila gmgn tanpa price", rowNoGmgn.entryPriceUsd === null);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
