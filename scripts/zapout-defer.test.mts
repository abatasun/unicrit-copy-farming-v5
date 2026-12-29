/**
 * Tes murni zapoutDefer (tanpa RPC/TG/db) + wiring statis swap.ts/index.ts.
 * Jalankan: node scripts/zapout-defer.test.mts  (via tsx)
 */
import assert from "node:assert/strict";
import {
  isTransferFromGateError,
  mergeDeferred,
  dueDeferred,
  isDeferredDone,
  deferredLine,
  DEFERRED_MAX_ENTRIES,
  type DeferredZapout,
} from "../src/chain/zapoutDefer.js";

let pass = 0;
let fail = 0;
function t(name: string, fn: () => void): void {
  try {
    fn();
    pass++;
  } catch (e) {
    fail++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

const NOW = Date.parse("2026-11-19T08:00:00Z");
const ent = (o: Partial<DeferredZapout>): DeferredZapout => ({
  chainId: 4663,
  token: "0x94641b97010608c3827fb058074889f19868ff33",
  symbol: "VRAX",
  amountRaw: "4965882749026600195725",
  mode: "usdg",
  deferredAt: "2026-11-19T08:00:00.000Z",
  tries: 0,
  ...o,
});

// ── isTransferFromGateError ──
t("TF: Kyber TransferHelper pesan asli insiden", () => {
  assert.ok(
    isTransferFromGateError(
      new Error(
        "KyberSwap POST 422: estimate gas failed: execution reverted: TransferHelper: TRANSFER_FROM_FAILED",
      ),
    ),
  );
});
t("TF: Uniswap 'reverted with reason: TF'", () => {
  assert.ok(
    isTransferFromGateError(
      new Error("Trading API swap simulate failed (not sent): Execution reverted with reason: TF"),
    ),
  );
});
t("TF: bukan TF → false (slippage biasa)", () => {
  assert.equal(
    isTransferFromGateError(new Error("return amount is not enough")),
    false,
  );
});
t("TF: bukan TF → false (no route)", () => {
  assert.equal(isTransferFromGateError(new Error("no route found")), false);
});
t("TF: 'TF' dalam kata lain (nonce TFx?) tidak false-positive eksplosif", () => {
  // \bTF\b menahan word-boundary — 'STF' match via alternatif STF (ok), tapi
  // 'SHIFT' tidak boleh match
  assert.equal(isTransferFromGateError(new Error("SHIFT failed")), false);
});

// ── mergeDeferred ──
t("merge: entri baru ditambahkan", () => {
  const out = mergeDeferred([], ent({}), "2026-11-19T08:00:00Z");
  assert.equal(out.length, 1);
  assert.equal(out[0].symbol, "VRAX");
  assert.equal(out[0].tries, 0);
});
t("merge: dedupe chain|token|mode → amount dijumlah", () => {
  const a = ent({ amountRaw: "100" });
  const b = ent({ amountRaw: "250", deferredAt: "2026-11-19T09:00:00.000Z" });
  const out = mergeDeferred([a], b, "2026-11-19T09:00:00Z");
  assert.equal(out.length, 1);
  assert.equal(out[0].amountRaw, "350");
  // deferredAt PERTAMA dipertahankan
  assert.equal(out[0].deferredAt, "2026-11-19T08:00:00.000Z");
});
t("merge: token beda = entri terpisah", () => {
  const out = mergeDeferred(
    [ent({})],
    ent({ token: "0x18e67423aaaa", symbol: "HOOKR" }),
    "2026-11-19T08:00:00Z",
  );
  assert.equal(out.length, 2);
});
t("merge: cap FIFO", () => {
  let list: DeferredZapout[] = [];
  for (let i = 0; i < DEFERRED_MAX_ENTRIES + 5; i++) {
    list = mergeDeferred(
      list,
      ent({ token: `0x${(i + 1).toString(16).padStart(40, "0")}` }),
      "2026-11-19T08:00:00Z",
    );
  }
  assert.equal(list.length, DEFERRED_MAX_ENTRIES);
  // paling tua (i=0) terbuang
  assert.ok(!list.some((d) => d.token === `0x${(1).toString(16).padStart(40, "0")}`));
});

// ── dueDeferred ──
t("due: entri tanpa lastTryAt langsung due", () => {
  const { due, waiting } = dueDeferred([ent({ deferredAt: new Date(NOW - 3600_000).toISOString() })], NOW);
  assert.equal(due.length, 1);
  assert.equal(waiting.length, 0);
});
t("due: baru didefer 1 menit → waiting (gap 30m)", () => {
  const { due, waiting } = dueDeferred([ent({ deferredAt: new Date(NOW - 60_000).toISOString() })], NOW);
  assert.equal(due.length, 0);
  assert.equal(waiting.length, 1);
});
t("due: lastTryAt 31 menit lalu → due", () => {
  const { due } = dueDeferred(
    [ent({ deferredAt: new Date(NOW - 7200_000).toISOString(), lastTryAt: new Date(NOW - 31 * 60_000).toISOString(), tries: 2 })],
    NOW,
  );
  assert.equal(due.length, 1);
});

// ── isDeferredDone ──
t("done: saldo 0", () => {
  assert.equal(isDeferredDone("1000", "0"), true);
});
t("done: sisa ≤ 0,1% amount", () => {
  assert.equal(isDeferredDone("1000000", "999"), true); // 999 ≤ 1000
  assert.equal(isDeferredDone("1000000", "1001"), false); // 1001 > 1000
});
t("done: dust ambil menang", () => {
  assert.equal(isDeferredDone("1", "123456789", "1000000000000"), true);
});
t("done: input tak valid → false (fail-safe: coba lagi)", () => {
  assert.equal(isDeferredDone("xx", "10"), false);
  assert.equal(isDeferredDone("10", "yy"), false);
});

// ── deferredLine ──
t("line: format 18 dec", () => {
  const s = deferredLine(ent({ amountRaw: "4965882749026600195725" }), 18);
  assert.ok(s.includes("4965.8827"), s);
  assert.ok(s.includes("VRAX"), s);
});
t("line: 6 dec (USDG-like)", () => {
  const s = deferredLine(ent({ symbol: "X", amountRaw: "1234567" }), 6);
  assert.ok(s.includes("1.2345"), s);
});
t("line: amount tak valid tak melempar", () => {
  assert.ok(deferredLine(ent({ amountRaw: "zz" })).includes("zz"));
});

// ── wiring statis (baca source, bukan dist) ──
import fs from "node:fs";
const swapSrc = fs.readFileSync(new URL("../src/chain/swap.ts", import.meta.url), "utf8");
t("wiring: withZapoutRetry fail-fast TF", () => {
  assert.ok(/if \(isTransferFromGateError\(err\)\) return false;/.test(swapSrc));
});
t("wiring: catch luar menandai deferred + push baris DEFERRED", () => {
  assert.ok(/DEFERRED \(token menolak transferFrom/.test(swapSrc));
  assert.ok(swapSrc.includes("setDeferredZapouts"));
});
t("wiring: db expose get/setDeferredZapouts", () => {
  const dbSrc = fs.readFileSync(new URL("../src/db/index.ts", import.meta.url), "utf8");
  assert.ok(dbSrc.includes("export function getDeferredZapouts"));
  assert.ok(dbSrc.includes("export function setDeferredZapouts"));
  assert.ok(dbSrc.includes("zapout_deferred?: DeferredZapout[]"));
});
t("wiring: index.ts start + retrier loop", () => {
  const idxSrc = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.ok(idxSrc.includes("startZapoutDeferredRetrier(bot)"));
  const rtrSrc = fs.readFileSync(new URL("../src/zapoutDeferredRetrier.ts", import.meta.url), "utf8");
  assert.ok(rtrSrc.includes("sweepDeferredZapoutsOnce"));
  assert.ok(rtrSrc.includes("setInterval"));
});

console.log(`\nPASS ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
