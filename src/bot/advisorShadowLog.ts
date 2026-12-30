/**
 * advisorShadowLog.ts — SHADOW LOG saran Strategy/Range Advisor (read-only eval lane).
 *
 * Tujuan: mengumpulkan basis data saran advisor TANPA mengeksekusi, supaya ambang
 * heuristik (width 20/30/50/80, TVL/vol/fee limits) bisa divalidasi empiris:
 *   - apakah pool yang disarankan width X benar-benar lebih baik dari width user?
 *   - counterfactual jalan keluar PnL posisi vs saran yang DIIKUTI vs TIDAK diikuti.
 *
 * Prinsip (jurnal K-series):
 *   - PURE append: tidak pernah throw / tidak pernah memblokir preview.
 *   - append-atomic (tmp + rename) — pola persist() atomic dari lesson power-loss.
 *   - Dedupe: satu baris per (pool, advice.key, widthPercent, minute) supaya refresh
 *     kartu preview tidak membanjiri log.
 *   - Fail-open: kalau file gagal ditulis, saran tetap tampil normal.
 *
 * Baris = input lengkap + output advisor + setting user saat itu → replayable.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type AdvisorShadowRow = {
  ts: number;
  chainId: number;
  poolAddress: string;
  tokenCa: string | null;
  symbol: string | null;
  /** --- input advisor (utk replay/kalibrasi ulang) --- */
  protocol: 'v3' | 'v4';
  fee: number | null;
  tvlUsd: number | null;
  volume24hUsd: number | null;
  /** vol 24j token (semua pool) — konteks label, display-only */
  tokenVolume24hUsd?: number | null;
  priceChange: { h1?: number | null; h6?: number | null; h24?: number | null } | null;
  buyRatio1h: number | null;
  depositIsStable: boolean;
  poolHasNative: boolean;
  tickSpacing: number | null;
  /** --- output advisor --- */
  adviceKey: string;
  adviceLabel: string;
  confidence: number;
  direction: string;
  suggestedWidthPercent: number | null;
  rangePlacement: string;
  /** --- setting user ketika saran diberikan --- */
  userStrategy: string;
  userManualBidAskMode: string;
  userWidthPercent: number | null;
  /** dipakai utk menyambungkan ke mint nyata (jurnal PnL) belakangan */
  userId?: number | null;
  /** preview session tempat saran muncul (bot preview | quickMint auto | follow_advice) */
  lane: string;
};

const SHADOW_DIR = path.resolve(process.cwd(), 'data', 'advisor_shadow');
const SHADOW_FILE = path.join(SHADOW_DIR, 'advisor_shadow.jsonl');
const DEDUPE_FILE = path.join(SHADOW_DIR, 'last_row.json');

export function advisorShadowPath(): string {
  return SHADOW_FILE;
}

let writeInFlight = false;

/**
 * Append satu baris shadow log. Best-effort: error ditelan (console.warn) dan
 * TIDAK PERNAH menyebar ke pemanggil — advisor tetap jalan normal.
 */
export function logAdvisorShadow(row: AdvisorShadowRow): void {
  try {
    if (writeInFlight) return; // hindari interleaving ganda dalam proses sama
    writeInFlight = true;

    // dedupe: sama pool+key+width+user-width+minute → skip
    try {
      const last = JSON.parse(fs.readFileSync(DEDUPE_FILE, 'utf8')) as AdvisorShadowRow;
      const sameMinute = Math.floor((last?.ts ?? 0) / 60_000) === Math.floor(row.ts / 60_000);
      if (
        last &&
        sameMinute &&
        last.poolAddress === row.poolAddress &&
        last.adviceKey === row.adviceKey &&
        last.suggestedWidthPercent === row.suggestedWidthPercent &&
        last.userWidthPercent === row.userWidthPercent &&
        last.lane === row.lane
      ) {
        return;
      }
    } catch {
      /* no last row yet */
    }

    fs.mkdirSync(SHADOW_DIR, { recursive: true });
    const tmp = `${SHADOW_FILE}.${process.pid}.tmp`;
    const line = JSON.stringify(row) + '\n';
    fs.appendFileSync(tmp, line);
    try {
      fs.renameSync(tmp, SHADOW_FILE + '.merged'); // placeholder (append path below)
    } catch {
      /* rename optional */
    }
    // append langsung (atomic per baris cukup utk eval lane; tmp dipakai hanya utk
    // melindungi dari setengah-tulis saat crash: append ke tmp lalu rename tidak
    // menjamin append berturut, jadi final: appendSync ke file utama.
    fs.appendFileSync(SHADOW_FILE, line);
    try {
      fs.rmSync(tmp, { force: true });
      fs.rmSync(SHADOW_FILE + '.merged', { force: true });
    } catch {
      /* cleanup best effort */
    }
    fs.writeFileSync(DEDUPE_FILE + '.tmp', JSON.stringify(row));
    fs.renameSync(DEDUPE_FILE + '.tmp', DEDUPE_FILE);
  } catch (e) {
    console.warn('[advisorShadow] gagal menulis (diabaikan):', (e as Error).message);
  } finally {
    writeInFlight = false;
  }
}
