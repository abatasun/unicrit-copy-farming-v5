// Tes unit tpslVolShadow (PURE, tanpa RPC/gmgn-cli):
// Jalankan: ./node_modules/.bin/tsx scripts/tpsl-vol-shadow.test.mts
import * as fs from 'node:fs';
import {
  logVolRow,
  tpslVolShadowPath,
  volSlRecommendation,
  VOL15_MEDIAN_IS,
  pickNonStable,
  computeWouldFire,
  volFromClosedBars,
  rehydrateOpenPosStats,
  logOpenPosRow,
  openPosShadowPath,
  readEntryVol15,
  volAlertOn,
  volMintAlertText,
  volMaeAlertText,
  newVolLevels,
  hasVolRow,
  rehydrateReportedSlLevels,
  type VolRow,
} from '../src/bot/tpslVolShadow.js';

let pass = 0;
let fail = 0;
const ok = (cond: boolean, name: string) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.error(`FAIL ${name}`); }
};

// ── 1. Rekomendasi SL (prereg 21/12) ──
const rHigh = volSlRecommendation(0.08);
ok(rHigh.sl === 10 && rHigh.gate === 'high', 'vol15 > median → SL 10 (gate high)');
const rNorm = volSlRecommendation(0.02);
ok(rNorm.sl === 15 && rNorm.gate === 'normal', 'vol15 <= median → SL 15 (gate normal)');
const rNull = volSlRecommendation(null);
ok(rNull.sl === null && rNull.gate === 'insufficient-data', 'vol15 null → insufficient-data');
ok(VOL15_MEDIAN_IS === 0.0498, 'median prereg tidak berubah (0.0498)');

// ── 2. Append JSONL fail-open ──
logVolRow({
  ts: Date.now(), unitKey: '4663:999', chainId: 4663, tokenId: '999',
  tokenCa: '0xabc', symbol: 'TEST', openedAt: Date.now() - 3 * 3600_000,
  nBars: 8, vol15: 0.06, range15: 0.1, volUsdMean: 100,
  slRecommended: 10, volGate: 'high', mode: 'shadow',
} satisfies VolRow);
const file = tpslVolShadowPath();
ok(fs.existsSync(file), 'file shadow log dibuat');
const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
const row = JSON.parse(lines[lines.length - 1]!) as VolRow;
ok(row.unitKey === '4663:999' && row.vol15 === 0.06, 'baris round-trip utuh');
ok(row.mode === 'shadow', 'default mode shadow (bukan live)');

// ── 3. Fail-open: row rusak tidak throw ──
try {
  logVolRow({ ...({} as VolRow), ts: NaN });
  ok(true, 'row aneh tidak melempar (fail-open)');
} catch {
  ok(false, 'row aneh tidak melempar (fail-open)');
}

// ── 4. pickNonStable ──
const isSt = (a: string) => a.toLowerCase() === '0xusdg';
const p1 = pickNonStable({ address: '0xUSDG', symbol: 'USDG' }, { address: '0xmeme', symbol: 'MEME' }, isSt);
ok(p1?.address === '0xmeme' && p1?.symbol === 'MEME', 'pilih sisi non-stable (token1)');
const p2 = pickNonStable({ address: '0xmeme', symbol: 'MEME' }, { address: '0xUSDG', symbol: 'USDG' }, isSt);
ok(p2?.address === '0xmeme', 'pilih sisi non-stable (token0)');
const p3 = pickNonStable({ address: '0xUSDG', symbol: 'USDG' }, null, isSt);
ok(p3 === null, 'semua stable/null → null');

// ── 5. Lane-2: counterfactual wouldFire ──
const wf = computeWouldFire(-12, +7);
ok(JSON.stringify(wf.sl) === JSON.stringify([10]), 'MAE -12 → SL-10 fire, SL-15/20 tidak');
ok(JSON.stringify(wf.tp) === JSON.stringify([5]), 'MFE +7 → TP+5 fire, TP+10 tidak');
const wf2 = computeWouldFire(-25, +12);
ok(wf2.sl.length === 3 && wf2.tp.length === 2, 'MAE -25 → semua SL grid fire; MFE +12 → semua TP');
const wf3 = computeWouldFire(null, null);
ok(wf3.sl.length === 0 && wf3.tp.length === 0, 'MAE/MFE null → kosong');

// ── 6. volFromClosedBars (murni) ──
const t = 1_800_000_000; // base detik
const mk = (i: number, close: string) => ({ time: (t + i * 900) * 1000, close });
// 4 bar naik-turun: 100→110→99→105 → vol > 0; semua bar tertutup (t+900 <= now)
const bars = [mk(0, '100'), mk(1, '110'), mk(2, '99'), mk(3, '105')];
const v1 = volFromClosedBars(bars, t, t + 4 * 900);
ok(v1.vol != null && v1.vol > 0, 'vol dari bar tertutup terhitung (>0)');
ok(v1.nBars === 4 && v1.windowH === 1, '4 bar → window 1 jam');
// sinceSec memotong bar awal
const v2 = volFromClosedBars(bars, t + 900, t + 4 * 900);
ok(v2.nBars === 3, 'sinceSec memotong bar di luar window');
// bar terakhir belum tutup → dikecualikan
const v3 = volFromClosedBars([mk(0, '100'), mk(1, '110'), { time: (t + 2 * 900) * 1000, close: '95' }], t, t + 2 * 900 + 800);
ok(v3.nBars === 2, 'bar belum-tutup dikecualikan (leak-fix pasca)');

// ── 7. Lane-2: append + rehydrate + join lane-1 ──
logOpenPosRow({
  ts: Date.now(), unitKey: '4663:777', chainId: 4663, tokenId: '777',
  tokenCa: '0xdef', symbol: 'OLD', openedAt: Date.now() - 5 * 3600_000,
  ageH: 5, pnlPct: -3.2, pnlUsd: -160, depositsUsd: 5000,
  runningMae: -11.5, runningMfe: 2.0, observedTicks: 600,
  volSinceOpen: 0.07, volWindowH: 5, nBars: 20,
  entryVol15: null, slRecommended: null, volGate: 'no-entry-data',
  slCurrent: 15, wouldFireSl: [10], wouldFireTp: [],
  mode: 'shadow',
});
const f2 = openPosShadowPath();
ok(fs.existsSync(f2), 'file open-pos shadow dibuat');
const st = rehydrateOpenPosStats();
ok(st.get('4663:777')?.mae === -11.5, 'rehydrate running MAE utuh');
ok(st.get('4663:777')?.ticks === 600, 'rehydrate ticks utuh');

// join lane-1: tulis vol row utk unit 999 (dari tes bagian 2), lalu baca balik
ok(readEntryVol15('4663:999') === 0.06, 'join lane-1: entryVol15 ditemukan utk unit 999');
ok(readEntryVol15('4663:tidakada') === null, 'join lane-1: unit tak dikenal → null');

// ── 8. Alert lane (opsi c) ──
ok(volAlertOn() === true, 'alert ON default (env tak diset)');
process.env.TPSL_VOL_ALERT = 'off';
ok(volAlertOn() === false, 'TPSL_VOL_ALERT=off → mati');
delete process.env.TPSL_VOL_ALERT;

const am1 = volMintAlertText('NANA', '4552953', 0.06, 'high', 10, 15);
ok(am1 != null && am1.includes('rec SL-10') && am1.includes('TINGGI'), 'alert mint: rec≠live → text');
ok(volMintAlertText('NANA', '1', 0.048, 'normal', 15, 15) === null, 'alert mint: rec=live → skip');
ok(volMintAlertText('NANA', '1', null, 'insufficient-data', null, 15) === null, 'alert mint: vol null → skip');

const nl = newVolLevels([10], [10, 15]);
ok(JSON.stringify(nl) === JSON.stringify([15]), 'newVolLevels: hanya level baru');
ok(newVolLevels([10, 15], [10]).length === 0, 'newVolLevels: semua sudah dilaporkan → kosong');

const am2 = volMaeAlertText('NANA', '4552953', -12.3, 10, 15);
ok(am2.includes('MAE berjalan -12.3%') && am2.includes('SL-10%'), 'alert MAE text format');

ok(hasVolRow('4663:999') === true, 'hasVolRow: unit 999 ada (dedupe restart)');
ok(hasVolRow('4663:zzz') === false, 'hasVolRow: unit tak dikenal → false');
const rr = rehydrateReportedSlLevels();
ok(JSON.stringify(rr.get('4663:777')) === JSON.stringify([10]), 'rehydrate reported levels utuh');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
