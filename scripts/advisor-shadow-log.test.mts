// Tes unit advisorShadowLog (PURE, tanpa RPC):
// Jalankan: ./node_modules/.bin/tsx scripts/advisor-shadow-log.test.mts
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { logAdvisorShadow, advisorShadowPath, type AdvisorShadowRow } from '../src/bot/advisorShadowLog.js';

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

const base: AdvisorShadowRow = {
  ts: Math.floor(Date.now() / 1000),
  chainId: 4663,
  poolAddress: '0xabc',
  tokenCa: null,
  symbol: 'TEST',
  protocol: 'v4',
  fee: 3000,
  tvlUsd: 100_000,
  volume24hUsd: 150_000,
  priceChange: { h1: 1, h6: 2, h24: 5 },
  buyRatio1h: 0.6,
  depositIsStable: true,
  poolHasNative: false,
  tickSpacing: 60,
  adviceKey: 'bidask-ladderToken',
  adviceLabel: 'Token Ladder',
  confidence: 65,
  direction: 'up',
  suggestedWidthPercent: 50,
  rangePlacement: 'oor-above',
  userStrategy: 'bidask',
  userManualBidAskMode: 'ladderToken',
  userWidthPercent: 80,
  userId: 1,
  lane: 'preview',
};

// Tulis baris pertama
logAdvisorShadow(base);
const file = advisorShadowPath();
ok(fs.existsSync(file), 'file shadow log dibuat');
const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
ok(lines.length === 1, '1 baris ditulis');
const row = JSON.parse(lines[0]) as AdvisorShadowRow;
ok(row.adviceKey === 'bidask-ladderToken', 'baris round-trip: adviceKey utuh');
ok(row.suggestedWidthPercent === 50, 'width saran utuh');
ok(row.userWidthPercent === 80, 'width user utuh (kontras utk eval)');

// Dedupe: baris identik dalam menit sama → tidak nambah
logAdvisorShadow({ ...base });
const lines2 = fs.readFileSync(file, 'utf8').trim().split('\n');
ok(lines2.length === 1, 'dedupe menit sama + sama saran → skip');

// Beda width saran → baris baru
logAdvisorShadow({ ...base, suggestedWidthPercent: 80, lane: 'follow' });
const lines3 = fs.readFileSync(file, 'utf8').trim().split('\n');
ok(lines3.length === 2, 'beda saran/lane → baris baru tercatat');

// Fail-open: row rusak tidak throw
try {
  logAdvisorShadow({ ...base, ts: NaN });
  ok(true, 'row aneh tidak melempar (fail-open)');
} catch {
  ok(false, 'row aneh tidak melempar (fail-open)');
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
