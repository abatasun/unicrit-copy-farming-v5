/**
 * rugScan.ts — bridging 🧬 Rug-scan (vet_rug.py di HOST) via file-bridge data/vet_bridge/.
 *
 * Jalur: bot (container) tulis req/vet_bridge/req/<id>.json → daemon di HOST
 * (rh_whale_scan/vet_bridge.py) menjalankan vet_rug.py (read-only RPC + BM + DS) →
 * daemon tulis resp/<id>.json + cache_<chain>_<ca>.json → bot baca balik.
 *
 * Kenapa file-bridge, bukan HTTP: container jalan dengan NordVPN di dalamnya
 * (kill-switch) — HTTP ke host.docker.internal bisa diblokir; volume ./data
 * sudah termounted dan terbukti (advisorShadow/krystal snaps pakai pola sama).
 *
 * Prinsip (rumah):
 *  - Fail-open TOTAL: bridge mati/timeout → return null, pemanggil render
 *    "tak terbaca" — TIDAK pernah mengubah action gerbang GMGN.
 *  - Warn-only: skor >=70 → baris ⚠️; tetap operator yang putuskan (bypass ada).
 *  - Cache file-side: Confirm membaca cache tanpa panggilan baru (tanpa latensi).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SupportedChainId } from '../config.js';

const BRIDGE_DIR = path.resolve(process.cwd(), 'data', 'vet_bridge');
const REQ_DIR = path.join(BRIDGE_DIR, 'req');
const RESP_DIR = path.join(BRIDGE_DIR, 'resp');

export type RugVerdict = {
  score: number | null;
  level?: string;
  bm_ok?: boolean;
  why?: string[];
  sym?: string | null;
  liq?: number | null;
  mcap?: number | null;
  error?: string;
  /** timestamp penulisan (ms) — di-set daemon/bot saat menulis file */
  at?: number;
};

function chainSlug(chainId: SupportedChainId): string {
  if (chainId === 56) return 'bsc';
  if (chainId === 8453) return 'base';
  return 'robinhood';
}

function cachePath(chain: string, ca: string): string {
  return path.join(BRIDGE_DIR, `cache_${chain}_${ca.toLowerCase()}.json`);
}

/** Baca hasil scan terakhir dari cache file (tanpa I/O ke bridge). null = tak ada/kadaluarsa. */
export function rugScanCached(
  chainId: SupportedChainId,
  ca: string,
  maxAgeMs = 10 * 60_000,
): RugVerdict | null {
  try {
    const raw = fs.readFileSync(cachePath(chainSlug(chainId), ca), 'utf8');
    const j = JSON.parse(raw) as RugVerdict;
    if (!j || typeof j !== 'object') return null;
    // at hilang (cache lama) → perlakukan sebagai fresh (daemon menulis setelah scan)
    if (j.at && Date.now() - j.at > maxAgeMs) return null;
    return j;
  } catch {
    return null;
  }
}

/**
 * Kick scan tanpa menunggu (fire-and-forget) — dipanggil saat kartu preview muncul,
 * supaya hasilnya sudah ada di cache saat user menekan Confirm. Tanpa await, tanpa throw.
 */
export function rugScanKick(chainId: SupportedChainId, ca: string): void {
  const chain = chainSlug(chainId);
  const key = ca.toLowerCase();
  if (rugScanCached(chainId, ca)) return; // cache fresh — tidak perlu kick
  try {
    fs.mkdirSync(REQ_DIR, { recursive: true });
    const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const tmp = path.join(REQ_DIR, `${id}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ id, at: Date.now(), chain, ca: key }));
    fs.renameSync(tmp, path.join(REQ_DIR, `${id}.json`));
  } catch (e) {
    console.warn('[rugScan] kick gagal (diabaikan):', (e as Error).message);
  }
}

/**
 * Minta scan penuh dan TUNGGU bounded (dipakai tombol 🔍 Cek keamanan).
 * Cache fresh → balik langsung. Bridge mati/timeout → null (fail-open).
 * P2 (2026-12-30): share in-flight promise per CA — pemanggil kedua (Confirm saat
 * sec:check masih jalan) memakai scan yang sama, bukan menulis request dobel;
 * budget tunggu tiap pemanggil bebas (race), scan asli jalan sampai tuntas → cache.
 */
const inflight = new Map<string, Promise<RugVerdict | null>>();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Promise scan penuh (shared, 75s budget) — hasilnya selalu ditulis ke cache file. */
export function rugScanPromise(
  chainId: SupportedChainId,
  ca: string,
): Promise<RugVerdict | null> {
  const chain = chainSlug(chainId);
  const key = ca.toLowerCase();
  const ifKey = `${chain}:${key}`;
  const existing = inflight.get(ifKey);
  if (existing) return existing;
  const p = rugScanAwaitUncached(chainId, ca, 75_000).finally(() => inflight.delete(ifKey));
  inflight.set(ifKey, p);
  return p;
}

/** Cache-first + race dengan budget pemanggil. null = belum siap dalam budget tsb. */
export async function rugScanAwait(
  chainId: SupportedChainId,
  ca: string,
  timeoutMs = 60_000,
): Promise<RugVerdict | null> {
  const cached = rugScanCached(chainId, ca);
  if (cached) return cached;
  return Promise.race([
    rugScanPromise(chainId, ca),
    sleep(timeoutMs).then(() => null),
  ]);
}

async function rugScanAwaitUncached(
  chainId: SupportedChainId,
  ca: string,
  timeoutMs = 60_000,
): Promise<RugVerdict | null> {
  const chain = chainSlug(chainId);
  const key = ca.toLowerCase();

  const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(REQ_DIR, { recursive: true });
    const tmp = path.join(REQ_DIR, `${id}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ id, at: Date.now(), chain, ca: key }));
    fs.renameSync(tmp, path.join(REQ_DIR, `${id}.json`));
  } catch (e) {
    console.warn('[rugScan] tulis req gagal (diabaikan):', (e as Error).message);
    return null;
  }

  const respFile = path.join(RESP_DIR, `${id}.json`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1_500));
    try {
      const raw = fs.readFileSync(respFile, 'utf8');
      const j = JSON.parse(raw) as RugVerdict;
      try {
        fs.rmSync(respFile, { force: true });
      } catch {
        /* cleanup best effort */
      }
      if (j && typeof j === 'object') {
        const withAt: RugVerdict = { ...j, at: Date.now() };
        try {
          fs.mkdirSync(BRIDGE_DIR, { recursive: true });
          const ctmp = `${cachePath(chain, key)}.${process.pid}.tmp`;
          fs.writeFileSync(ctmp, JSON.stringify(withAt));
          fs.renameSync(ctmp, cachePath(chain, key));
        } catch {
          /* cache best effort */
        }
        return withAt;
      }
    } catch {
      /* belum ada — lanjut poll */
    }
  }
  return null;
}

/** Render baris kartu. null input → baris "tak terbaca" (tetap tampil, jujur). */
export function rugLineFromVerdict(v: RugVerdict | null): string {
  if (!v || v.score == null) {
    return '🧬 Rug-scan: tak terbaca (bridge/vet down) — lanjut dengan hati-hati';
  }
  if (v.error) {
    return `🧬 Rug-scan: error (${v.error.slice(0, 80)})`;
  }
  const head = `🧬 Rug-scan: ${v.score}/100 ${v.level ?? ''}`.trim();
  const flags = (v.why ?? [])
    .slice(0, 3)
    .map((w) => w.replace(/^\+\d+\s*/, '').slice(0, 60));
  const bm = v.bm_ok === false ? ' · BM offline (verdict melonggar)' : '';
  const tail = flags.length ? ` · ${flags.join(' · ')}` : '';
  return v.score >= 70 ? `⚠️ ${head}${tail}${bm}` : `${head}${tail}${bm}`;
}
