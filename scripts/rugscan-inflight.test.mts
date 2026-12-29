// Tes P2 rugScan in-flight dedupe + race budget (PURE, sandbox cwd).
// Jalankan DARI cwd sandbox (Bukan repo!): cd <tmp> && tsx <repo>/scripts/rugscan-inflight.test.mts
// BRIDGE_DIR di-resolve dari process.cwd() → req/resp/cache jatuh di sandbox, bukan bridge live.
import assert from 'node:assert';
import {
  rugScanAwait,
  rugScanPromise,
  rugScanCached,
  type RugVerdict,
} from '../src/bot/rugScan.js';

let pass = 0;
let fail = 0;
const ok = (c: boolean, n: string) => {
  if (c) {
    pass++;
    console.log(`PASS ${n}`);
  } else {
    fail++;
    console.error(`FAIL ${n}`);
  }
};

// CA unik per run — supaya cache run sebelumnya di sandbox tidak mempengaruhi kasus 2.
const CA = `0x0000000000000000000000000000000000te${Date.now().toString(36).slice(-4)}1`;

// 1) Dua panggilan promise bersamaan → objek promise YANG SAMA (dedupe in-flight)
const p1 = rugScanPromise(4663, CA);
const p2 = rugScanPromise(4663, CA);
ok(p1 === p2, 'in-flight dedupe: p1 === p2');

// 2) Race budget: tanpa daemon di sandbox → rugScanAwait(ca, 300) → null ~300ms (bukan 60s)
const t0 = Date.now();
const r = await rugScanAwait(4663, CA, 300);
const dt = Date.now() - t0;
ok(r === null, 'race: tanpa resp → null');
ok(dt < 1500, `race: balik cepat (${dt}ms < 1500ms)`);

// 3) Cache-first: tulis cache manual → rugScanAwait balik cache instan
const verdict: RugVerdict = { score: 42, level: 'LOW', at: Date.now(), why: [] };
const { writeFileSync, mkdirSync } = await import('node:fs');
mkdirSync('data/vet_bridge', { recursive: true });
writeFileSync(`data/vet_bridge/cache_robinhood_${CA.toLowerCase()}.json`, JSON.stringify(verdict));
const t1 = Date.now();
const r2 = await rugScanAwait(4663, CA, 60_000);
ok(r2?.score === 42, 'cache-first: baca cache file');
ok(Date.now() - t1 < 200, 'cache-first: instan (tanpa poll)');
ok(rugScanCached(4663, CA)?.score === 42, 'rugScanCached: konsisten');

// 4) In-flight promise berumur = budget scan 75s (by design: scan lanjut sampai tuntas
//    → cache terisi untuk pemanggil berikutnya). Cleanup map terverifikasi implisit:
//    pemanggil baru selama 75s selalu dapat objek yang sama (kasus 1), dan cache-first
//    (kasus 3) membuat pemanggil pasca-selesai tidak menyentuh map sama sekali.
const p3 = rugScanPromise(4663, CA);
ok(p3 === p1, 'in-flight: masih share selama budget scan berjalan');
void p3.catch(() => {});

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
