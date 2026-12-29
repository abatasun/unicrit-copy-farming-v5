/**
 * tpslVolShadow.ts — SHADOW LOG vol15 pra-entry + rekomendasi SL per-pool (read-only).
 *
 * Landasan (studi 21/12/2026, skill lp-tpsl-vol-gate):
 *   vol15 = stdev log-return bar 15m, 2 jam pra-entry, LEAK-FIXED (hanya bar yang
 *   sudah TUTUP sebelum entry: t0+900 <= entryTs) → memprediksi MAE pasca-entry
 *   (pooled n=88, rho -0,66, t -8,19) tapi TIDAK memprediksi PnL di OOS →
 *   mesin ini risk-sizer, bukan alpha.
 *
 * Mode default: SHADOW SAJA (log JSONL, tanpa mengubah SL live). Aktifasi live
 * butuh flag eksplisit TPSL_VOL_SL=on — jangan default ON.
 *
 * Prinsip (pola advisorShadowLog.ts):
 *   - PURE append / fail-open: error ditelan, watcher tidak pernah terblokir.
 *   - append atomic per baris; dedupe per (unit, menit).
 *   - gmgn-cli dipanggil via gmgnJson (argv-array, ban-gate, cache) — bukan shell.
 */
import { gmgnJson } from '../gmgn/cli.js';
import { gmgnChainName } from '../gmgn/cli.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type VolRow = {
  ts: number;                // ms, saat snapshot diambil
  unitKey: string;           // chain:ladder|tokenId (key unit watcher)
  chainId: number;
  tokenId: string;
  tokenCa: string | null;    // CA token non-stable sisi pool
  symbol: string | null;
  openedAt: number | null;   // ms (dari ledger)
  /** --- fitur pra-entry (leak-fixed) --- */
  nBars: number | null;      // bar 15m tertutup pra-entry yang dipakai
  vol15: number | null;      // stdev log-return 15m, window 2h
  range15: number | null;    // mean (high-low)/close
  volUsdMean: number | null; // mean volume USD per bar
  /** --- output mesin (prereg 21/12) --- */
  slRecommended: number | null;  // vol15 > 0.0498 → 10, else 15
  volGate: 'high' | 'normal' | 'insufficient-data';
  mode: 'shadow' | 'live';
};

const DIR = path.resolve(process.cwd(), 'data', 'tpsl_vol_shadow');
const FILE = path.join(DIR, 'tpsl_vol_shadow.jsonl');

export function tpslVolShadowPath(): string {
  return FILE;
}

/** Median vol15 IS (paper Okt n=57) — PREREG, jangan di-tuning tanpa studi baru. */
export const VOL15_MEDIAN_IS = 0.0498;
export const SL_HIGH_VOL = 10;
export const SL_NORMAL_VOL = 15;

export function volSlRecommendation(vol15: number | null): {
  sl: number | null;
  gate: 'high' | 'normal' | 'insufficient-data';
} {
  if (vol15 == null || !Number.isFinite(vol15)) return { sl: null, gate: 'insufficient-data' };
  return vol15 > VOL15_MEDIAN_IS
    ? { sl: SL_HIGH_VOL, gate: 'high' }
    : { sl: SL_NORMAL_VOL, gate: 'normal' };
}

let writeInFlight = false;

/** Append best-effort — error ditelan (fail-open). */
export function logVolRow(row: VolRow): void {
  try {
    if (writeInFlight) return;
    writeInFlight = true;
    fs.mkdirSync(DIR, { recursive: true });
    const line = JSON.stringify(row) + '\n';
    fs.appendFileSync(FILE, line);
  } catch (e) {
    console.warn('[tpslVolShadow] gagal menulis (diabaikan):', (e as Error).message);
  } finally {
    writeInFlight = false;
  }
}

type GmgnKlineBar = { time: number; open: string; high: string; low: string; close: string; volume?: string };
type GmgnKlineResp = { list?: GmgnKlineBar[] };

/**
 * Hitung vol15 pra-entry (leak-fixed) via gmgn-cli market kline 15m.
 * - window: [entryMs - 3h, entryMs] — CLI mengembalikan 100 bar TERAKHIR window;
 *   12 bar × 900s = 3h > 2h lookback → cukup untuk 8 bar lookback.
 * - Hanya bar yang sudah TUTUP sebelum entry (t0+900 <= entrySec) → tanpa leak.
 * - Fail-open: semua error → null (caller lanjut tanpa fitur).
 */
export async function computeVol15(
  chainId: number,
  tokenCa: string,
  entryMs: number,
): Promise<{ vol15: number | null; range15: number | null; volUsdMean: number | null; nBars: number }> {
  const empty = { vol15: null, range15: null, volUsdMean: null, nBars: 0 };
  try {
    const entrySec = Math.floor(entryMs / 1000);
    const from = entrySec - 3 * 3600;
    const to = entrySec;
    const resp = await gmgnJson<GmgnKlineResp>(
      [
        'market', 'kline',
        '--chain', gmgnChainName(chainId as 4663 | 56 | 8453),
        '--address', tokenCa,
        '--resolution', '15m',
        '--from', String(from),
        '--to', String(to),
        '--raw',
      ],
      { timeoutMs: 30_000, cacheMs: 0 },
    );
    const bars = (resp?.list ?? []) as GmgnKlineBar[];
    // LEAK-FIX: hanya bar yang sudah menutup sebelum entry
    const closed = bars.filter((b) => Math.floor(b.time / 1000) + 900 <= entrySec);
    const pre = closed.slice(-8); // 2 jam × 4 bar/jam
    if (pre.length < 4) return { ...empty, nBars: pre.length };
    const closes = pre.map((b) => parseFloat(b.close)).filter((x) => Number.isFinite(x) && x > 0);
    if (closes.length < 4) return { ...empty, nBars: pre.length };
    const rets: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      rets.push(Math.log(closes[i]! / closes[i - 1]!));
    }
    if (rets.length < 3) return { ...empty, nBars: pre.length };
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
    const vol15 = Math.sqrt(variance);
    const rng =
      pre.reduce((a, b) => {
        const hi = parseFloat(b.high), lo = parseFloat(b.low), c = parseFloat(b.close);
        return a + (Number.isFinite(hi) && Number.isFinite(lo) && c > 0 ? (hi - lo) / c : 0);
      }, 0) / pre.length;
    const vols = pre.map((b) => parseFloat(b.volume ?? '0')).filter((x) => Number.isFinite(x));
    const volUsdMean = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : null;
    return { vol15, range15: rng, volUsdMean, nBars: pre.length };
  } catch {
    return empty; // fail-open (rate limit / CLI error / parse)
  }
}

/** Token non-stable dari pair — untuk kline. null kalau keduanya stable/unknown. */
export function pickNonStable(
  t0: { address: string; symbol: string } | null,
  t1: { address: string; symbol: string } | null,
  isStable: (addr: string) => boolean,
): { address: string; symbol: string } | null {
  if (t0 && !isStable(t0.address)) return t0;
  if (t1 && !isStable(t1.address)) return t1;
  return null;
}

// ─────────────────────────────────────────────────────────────────────
// LANE 2 (21/12 malam) — rekomendasi TP/SL utk posisi yang SUDAH open.
// Vol pra-entry tak lagi tersedia utk posisi lama → yang relevan:
//   - running MAE/MFE (min/max pnlPct dari poll watcher 30s, persist file)
//   - volatilitas pasca-entry (kline 15m sejak open — window maks ~25h terakhir)
//   - counterfactual: SL/SL mana yang SUDAH akan terpicu dari MAE berjalan
// LOG-ONLY — tp/sl live tidak pernah diubah oleh lane ini.
// ─────────────────────────────────────────────────────────────────────

const OPEN_POS_FILE = path.join(DIR, 'open_pos_shadow.jsonl');

export type OpenPosRow = {
  ts: number;
  unitKey: string;
  chainId: number;
  tokenId: string;
  tokenCa: string | null;
  symbol: string | null;
  openedAt: number | null;          // ms
  ageH: number | null;
  /** pengukuran watcher saat baris ditulis */
  pnlPct: number | null;
  pnlUsd: number | null;
  depositsUsd: number | null;
  /** statistik berjalan sejak open (rehydrate antar-restart) */
  runningMae: number | null;        // min pnlPct (%) — negatif
  runningMfe: number | null;        // max pnlPct (%)
  observedTicks: number;
  /** volatilitas pasca-entry */
  volSinceOpen: number | null;      // stdev log-return 15m sejak open
  volWindowH: number | null;        // span bar yang dipakai (jam)
  nBars: number;
  /** join lane-1 (pra-entry) bila ada */
  entryVol15: number | null;
  /** output mesin (prereg 21/12 — dari entryVol15; null bila tak ada) */
  slRecommended: number | null;
  volGate: 'high' | 'normal' | 'insufficient-data' | 'no-entry-data';
  slCurrent: number | null;
  /** counterfactual: level yang SUDAH akan terpicu dari MAE/MFE berjalan */
  wouldFireSl: number[];
  wouldFireTp: number[];
  mode: 'shadow';
};

export function openPosShadowPath(): string {
  return OPEN_POS_FILE;
}

export type RunningStats = { mae: number; mfe: number; ticks: number };

/** Rehydrate statistik berjalan dari baris terakhir per unitKey (fail-open). */
export function rehydrateOpenPosStats(): Map<string, RunningStats> {
  const out = new Map<string, RunningStats>();
  try {
    const lines = fs.readFileSync(OPEN_POS_FILE, 'utf8').split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        const r = JSON.parse(ln) as OpenPosRow;
        if (!r?.unitKey || r.runningMae == null) continue;
        out.set(r.unitKey, {
          mae: r.runningMae,
          mfe: r.runningMfe ?? r.runningMae,
          ticks: r.observedTicks ?? 0,
        });
      } catch {
        /* skip baris rusak */
      }
    }
  } catch {
    /* belum ada file */
  }
  return out;
}

/** vol15 pra-entry (lane-1) utk unitKey ini — baris terakhir yang valid. */
export function readEntryVol15(unitKey: string): number | null {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const r = JSON.parse(lines[i]!) as VolRow;
        if (r?.unitKey === unitKey && r.vol15 != null && Number.isFinite(r.vol15)) {
          return r.vol15;
        }
      } catch {
        /* skip */
      }
    }
  } catch {
    /* belum ada file */
  }
  return null;
}

/** Counterfactual: level SL/TP mana yang sudah terpicu dari MAE/MFE berjalan. */
export function computeWouldFire(
  mae: number | null,
  mfe: number | null,
  slGrid: number[] = [10, 15, 20],
  tpGrid: number[] = [5, 10],
): { sl: number[]; tp: number[] } {
  const sl = mae != null ? slGrid.filter((s) => mae <= -s) : [];
  const tp = mfe != null ? tpGrid.filter((t) => mfe >= t) : [];
  return { sl, tp };
}

/** Append best-effort (fail-open) — pola sama dgn logVolRow. */
export function logOpenPosRow(row: OpenPosRow): void {
  try {
    if (writeInFlight) return;
    writeInFlight = true;
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(OPEN_POS_FILE, JSON.stringify(row) + '\n');
  } catch (e) {
    console.warn('[tpslVolShadow] open-pos gagal menulis (diabaikan):', (e as Error).message);
  } finally {
    writeInFlight = false;
  }
}

/** vol dari bar 15m yang sudah TUTUP dan mulai SEJAK sinceSec (murni — testable). */
export function volFromClosedBars(
  bars: { time: number; close: string }[],
  sinceSec: number,
  nowSec: number,
): { vol: number | null; nBars: number; windowH: number | null } {
  const pre = bars.filter(
    (b) => Math.floor(b.time / 1000) >= sinceSec && Math.floor(b.time / 1000) + 900 <= nowSec,
  );
  if (pre.length < 2) return { vol: null, nBars: pre.length, windowH: null };
  const closes = pre.map((b) => parseFloat(b.close)).filter((x) => Number.isFinite(x) && x > 0);
  if (closes.length < 2) return { vol: null, nBars: pre.length, windowH: null };
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length < 1) return { vol: null, nBars: pre.length, windowH: null };
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.length > 1 ? rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1) : 0;
  const t0 = Math.floor(pre[0]!.time / 1000);
  const t1 = Math.floor(pre[pre.length - 1]!.time / 1000) + 900;
  return { vol: Math.sqrt(variance), nBars: pre.length, windowH: (t1 - t0) / 3600 };
}

/** vol pasca-entry via gmgn-cli (fail-open; window = openedSec..now). */
export async function computeVolSinceOpen(
  chainId: number,
  tokenCa: string,
  openedAtMs: number,
): Promise<{ vol: number | null; windowH: number | null; nBars: number }> {
  const empty = { vol: null, windowH: null, nBars: 0 };
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const sinceSec = Math.floor(openedAtMs / 1000);
    const resp = await gmgnJson<GmgnKlineResp>(
      [
        'market', 'kline',
        '--chain', gmgnChainName(chainId as 4663 | 56 | 8453),
        '--address', tokenCa,
        '--resolution', '15m',
        '--from', String(Math.max(0, sinceSec - 900)),
        '--to', String(nowSec),
        '--raw',
      ],
      { timeoutMs: 30_000, cacheMs: 0 },
    );
    return volFromClosedBars((resp?.list ?? []) as GmgnKlineBar[], sinceSec, nowSec);
  } catch {
    return empty;
  }
}

// ─────────────────────────────────────────────────────────────────────
// ALERT lane (21/12 malam, opsi (c)): pesan Telegram INFORMATIF dari
// shadow — tidak mengubah tp/sl live, hanya kasih tahu. Toggle env
// TPSL_VOL_ALERT (default on; 'off'/'0'/'false' mematikan).
// ─────────────────────────────────────────────────────────────────────

export function volAlertOn(): boolean {
  const v = String(process.env.TPSL_VOL_ALERT ?? 'on').trim().toLowerCase();
  return v !== 'off' && v !== '0' && v !== 'false';
}

/**
 * Text alert mint baru (lane-1) — null bila tidak layak kirim:
 * hanya saat rekomendasi BERBEDA dari SL live (info baru), vol15 valid.
 */
export function volMintAlertText(
  symbol: string | null,
  tokenId: string,
  vol15: number | null,
  gate: 'high' | 'normal' | 'insufficient-data' | 'no-entry-data',
  slRecommended: number | null,
  slLive: number,
): string | null {
  if (vol15 == null || slRecommended == null) return null;
  if (slRecommended === slLive) return null;
  const tag = gate === 'high' ? 'TINGGI' : gate === 'normal' ? 'normal' : gate;
  return (
    `🎯 [vol-shadow] ${symbol ?? 'pool'} #${tokenId}\n` +
    `vol15 ${vol15.toFixed(4)} (${tag}) → rec SL-${slRecommended}% · live SL-${slLive}%\n` +
    `log-only — tp/sl live tidak diubah`
  );
}

/** Level SL grid yang BARU terpicu (belum pernah dilaporkan) — murni. */
export function newVolLevels(reported: number[], fired: number[]): number[] {
  const seen = new Set(reported);
  return fired.filter((l) => !seen.has(l));
}

/**
 * Text alert MAE counterfactual (lane-2) — satu per level.
 * `slLive` = setting live posisi (konteks: level grid vs live).
 */
export function volMaeAlertText(
  symbol: string | null,
  tokenId: string,
  mae: number,
  level: number,
  slLive: number | null,
): string {
  const live = slLive != null ? ` · live SL-${slLive}%` : '';
  return (
    `⚠️ [vol-shadow] ${symbol ?? 'pool'} #${tokenId}\n` +
    `MAE berjalan ${mae.toFixed(1)}% menembus SL-${level}% (grid rec)${live}\n` +
    `log-only — belum ada aksi close`
  );
}

/** Apakah unit ini sudah punya baris lane-1 (dedupe antar-restart). */
export function hasVolRow(unitKey: string): boolean {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const r = JSON.parse(lines[i]!) as VolRow;
        if (r?.unitKey === unitKey) return true;
      } catch { /* skip */ }
    }
  } catch { /* belum ada file */ }
  return false;
}

/** Union wouldFireSl historis per unitKey — dasar dedupe alert MAE. */
export function rehydrateReportedSlLevels(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  try {
    const lines = fs.readFileSync(OPEN_POS_FILE, 'utf8').split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        const r = JSON.parse(ln) as OpenPosRow;
        if (!r?.unitKey || !Array.isArray(r.wouldFireSl)) continue;
        const prev = out.get(r.unitKey) ?? [];
        out.set(r.unitKey, [...new Set([...prev, ...r.wouldFireSl])]);
      } catch { /* skip */ }
    }
  } catch { /* belum ada file */ }
  return out;
}
