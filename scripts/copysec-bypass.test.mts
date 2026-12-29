// Tes unit CF_COPY_SEC_BYPASS — pure functions, tanpa RPC/API.
// Jalankan: ./node_modules/.bin/tsx scripts/copysec-bypass.test.mts
let pass = 0, fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

import { copySecBypassMode, copySecBypassMatches, effectiveSecBypassMode, parseSecBypassMode } from "../src/chain/copySecBypass.js";
import type { SecurityVerdict } from "../src/chain/copyFarm.js";

const setEnv = (v: string | undefined) => {
  if (v === undefined) delete process.env.CF_COPY_SEC_BYPASS;
  else process.env.CF_COPY_SEC_BYPASS = v;
};

const v = (over: Partial<SecurityVerdict>): SecurityVerdict => ({
  ok: false, lines: [], ...over,
});

// --- mode parsing ---
setEnv(undefined); ok(copySecBypassMode().length === 0, "default (unset) = off");
setEnv(""); ok(copySecBypassMode().length === 0, "empty = off");
setEnv("off"); ok(copySecBypassMode().length === 0, "off = off");
setEnv("0"); ok(copySecBypassMode().length === 0, "0 = off");
setEnv("all"); ok(JSON.stringify(copySecBypassMode()) === '["all"]', "all = mode tunggal all");
setEnv("GMGN, Top10"); ok(JSON.stringify(copySecBypassMode()) === '["gmgn","top10"]', "case-insensitive + trim");
setEnv("gmgn"); ok(copySecBypassMode().length === 1, "gmgn saja");

setEnv("all");
const ALL = copySecBypassMode();

// --- flag keras: pada mode eksplisit (bukan "all") TIDAK diloloskan ---
ok(!copySecBypassMatches(["gmgn"], v({ reason: "honeypot", symbol: "PANGEA" })), "honeypot ditahan (mode eksplisit)");
ok(!copySecBypassMatches(["gmgn"], v({ reason: "can't sell", symbol: "X" })), "can't sell ditahan (mode eksplisit)");
ok(!copySecBypassMatches(["gmgn"], v({ reason: "blacklist flag", symbol: "X" })), "blacklist ditahan (mode eksplisit)");
// --- mode "all": keputusan operator 23/10 — semua kategori lolos + alert per bypass ---
ok(copySecBypassMatches(ALL, v({ reason: "honeypot", symbol: "PANGEA" })), "all: honeypot lolos (opsi B + alert)");
ok(copySecBypassMatches(ALL, v({ reason: "can't sell", symbol: "X" })), "all: can't sell lolos");
ok(copySecBypassMatches(ALL, v({ reason: "blacklist flag", symbol: "X" })), "all: blacklist lolos");
ok(!copySecBypassMatches(ALL, v({ ok: true, lines: ["pair core/core — no meme scan"] })), "ok verdict tidak diproses");
ok(!copySecBypassMatches([], v({ reason: "top10 74.1% > 60%" })), "mode kosong = fail-closed");

// --- kategori lolos ---
ok(copySecBypassMatches(ALL, v({ transient: true, reason: "GMGN rate-limit (ban IP) — ban aktif 29s" })), "transient lolos (all)");
ok(copySecBypassMatches(ALL, v({ reason: "GMGN security failed: HTTP Error 400" })), "GMGN lookup error lolos (all)");
ok(copySecBypassMatches(ALL, v({ reason: "top10 74.1% > 60%", symbol: "BUN" })), "top10 lolos (all)");
ok(copySecBypassMatches(ALL, v({ reason: "tax 6.0% > 5%", symbol: "X" })), "tax lolos (all)");
ok(copySecBypassMatches(ALL, v({ reason: "rug ratio 55.0%", symbol: "X" })), "rug lolos (all)");

// --- selektivitas mode ---
const GMGN = ["gmgn"];
ok(copySecBypassMatches(GMGN, v({ transient: true, reason: "GMGN rate-limit (ban IP) — x" })), "gmgn mode: transient lolos");
ok(!copySecBypassMatches(GMGN, v({ reason: "top10 74.1% > 60%" })), "gmgn mode: top10 tetap ditahan");
const TOP = ["top10"];
ok(copySecBypassMatches(TOP, v({ reason: "top10 74.0% > 60%" })), "top10 mode: top10 lolos");
ok(!copySecBypassMatches(TOP, v({ transient: true, reason: "GMGN rate-limit (ban IP) — x" })), "top10 mode: transient tetap ditahan");
ok(!copySecBypassMatches(["tax"], v({ reason: "top10 74.0% > 60%" })), "tax mode: top10 tetap ditahan");

// honeypot dengan stats lengkap (seperti PANGEA nyata) tetap never
const pangea: SecurityVerdict = v({
  reason: "honeypot", symbol: "PANGEA",
  stats: { honeypot: true, cantSell: false, buyTaxPct: 0, sellTaxPct: 0, openSource: true, renounced: false, blacklist: false, top10Pct: 17.1 },
});
ok(copySecBypassMatches(ALL, pangea), "PANGEA-like honeypot lolos di mode all (opsi B + alert)");

setEnv(undefined);
console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);

// --- override Telegram (effectiveSecBypassMode) ---
setEnv("all");
// tanpa override → env
ok(JSON.stringify(effectiveSecBypassMode(null)) === '["all"]', "override null → ikut env");
ok(JSON.stringify(effectiveSecBypassMode(undefined)) === '["all"]', "override undefined → ikut env");
// override kosong string = OFF eksplisit dari TG
ok(effectiveSecBypassMode("").length === 0, "override \"\" = OFF (menimpa env all)");
// override eksplisit
ok(JSON.stringify(effectiveSecBypassMode("gmgn")) === '["gmgn"]', "override gmgn");
ok(JSON.stringify(effectiveSecBypassMode("top10")) === '["top10"]', "override top10");
ok(JSON.stringify(effectiveSecBypassMode("all")) === '["all"]', "override all");
ok(JSON.stringify(effectiveSecBypassMode("off")) === '[]', "override off = []");
// env bisa berubah tanpa menyentuh override
setEnv("");
ok(JSON.stringify(effectiveSecBypassMode("tax")) === '["tax"]', "env off + override tax → tax");
ok(effectiveSecBypassMode(null).length === 0, "env off + tanpa override → off");
setEnv("all");
ok(JSON.stringify(effectiveSecBypassMode(null)) === '["all"]', "env all + tanpa override → all");
// parseSecBypassMode konsisten dengan copySecBypassMode
ok(JSON.stringify(parseSecBypassMode("ALL")) === '["all"]', "parse case-insensitive");
ok(JSON.stringify(parseSecBypassMode("gmgn, top10")) === '["gmgn","top10"]', "parse multi");
// honeypot tetap ditahan pada mode eksplisit via jalur override
ok(!copySecBypassMatches(effectiveSecBypassMode("gmgn"), v({ reason: "honeypot", symbol: "X" })), "override gmgn: honeypot tetap ditahan");
ok(copySecBypassMatches(effectiveSecBypassMode("all"), v({ reason: "honeypot", symbol: "X" })), "override all: honeypot lolos (opsi B)");
