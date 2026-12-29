/**
 * lpAntiLvrGate.ts — SHADOW triage harian anti-exit-liquidity per pool 4663 (read-only).
 *
 * Landasan (riset 29/12/2026, sesi TG + jurnal D:/bots/_lp_scan/lp_journal.jsonl):
 *   LVR (Milionis-Moallemi-Roughgarden, arXiv 2208.06046): LP menerima flow adversarial
 *   ~ (sigma^2/8) per unit waktu → break-even fee F=1 (%/hari) = (sigma%/100)^2 / 8 * 100.
 *   Studi empiris (Fritsch 2404.05803; Risks&Returns of Uniswap V3 LPs): mayoritas LP
 *   pasif rugi; fee APR tinggi justru inversely berkorelasi dgn LVR (SSRN 7499641).
 *   Triage 3 kantong (prereg 29/12/2026 — JANGAN tuning tanpa studi baru):
 *     A HINDARI  : ratio fee/BE < 1  → rugi struktural utk LP pasif.
 *     B SKIP     : vol/TVL > 15x (churn bot, APR ilusi) ∨ APR7d tak terbaca
 *                  ∨ ratio < 2.5 (margin tipis) ∨ hooks permissioned.
 *     C LAYAK    : sisanya; "kuat" bila ratio >= 5 ∧ dd24 > -30.
 *   σ = priceVolatility Krystal (vol harian %). Verifikasi empiris 29/12: cluster meme
 *   σ 70-80% = ratio 0,34-0,44 (kantong A) — cocok dgn tabel break-even.
 *
 * Mode: SHADOW SAJA (file harian + alert TG utk pool C-kuat BARU vs kemarin).
 *   Tidak menyentuh jalur copy/eksekusi. Toggle env LP_ANTILVR=off utk matikan.
 * Prinsip (pola krystalHistory.ts + tpslVolShadow.ts):
 *   - Fetch Krystal top_pools v2 (chainId=4663, limit=100) — read-only.
 *   - Idempoten per tanggal WIB; file hari ini tidak ditimpa.
 *   - Fail-open total: error ditelan, watcher tidak pernah terblokir.
 *   - Murni: fungsi engine tanpa I/O supaya gampang dites.
 */
import fs from 'node:fs';
import path from 'node:path';

const KRYSTAL_URL =
  'https://api.krystal.app/all/v2/lp_explorer/top_pools?chainId=4663&sortBy=apr&orderBy=desc&limit=100';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ZERO_HOOKS = '0x0000000000000000000000000000000000000000';

/** ── Prereg 29/12/2026 (freeze) ── */
export const MIN_RATIO_A = 1;     // < 1 → kantong A (hindari struktural)
export const MIN_MARGIN_B = 2.5;  // < 2.5 → kantong B (margin tipis)
export const VOLTVL_CHURN = 15;   // > 15x → kantong B (churn bot / APR ilusi)
export const STRONG_RATIO = 5;    // >= 5 → C kuat
export const MAX_DD24_C = -30;    // dd24 < -30 → C tidak kuat
const F1_FACTOR = 8;              // LVR ~ sigma^2/8 (per unit waktu)

export type AntiLvrBucket = 'A' | 'B' | 'C';

export type AntiLvrRow = {
  pool: string;
  pair: string;
  memeAddr: string | null;
  memeSymbol: string | null;
  sigmaPct: number | null;   // vol harian % dari Krystal priceVolatility
  apr24: number | null;      // %
  apr7d: number | null;      // %
  tvlUsd: number | null;
  vol24Usd: number | null;
  feePct: number | null;     // lpFee %
  dd24: number | null;       // %
  beF1PctDay: number | null; // break-even %/hari (F=1)
  ratioF1: number | null;    // fee(%/hari) / BE(%/hari)
  volTvl: number | null;
  bucket: AntiLvrBucket | 'X';
  reason: string;
  strongC: boolean;
};

export type AntiLvrSummary = {
  day: string;
  ts: number;
  nPools: number;
  nA: number;
  nB: number;
  nC: number;
  strongC: AntiLvrRow[];
  skipped: boolean;
};

/** Murni: pool Krystal mentah → fitur. null field = tak terbaca (tetap dilaporkan). */
export function mapAntiLvrPool(p: any): AntiLvrRow | null {
  try {
    const t0 = p?.token0 ?? {};
    const t1 = p?.token1 ?? {};
    const a0 = String(t0.address ?? '').toLowerCase();
    const a1 = String(t1.address ?? '').toLowerCase();
    let meme: { addr: string; symbol: string } | null = null;
    if (a0 && a0 !== USDG && a0 !== ETH) meme = { addr: a0, symbol: t0.symbol ?? '?' };
    else if (a1 && a1 !== USDG && a1 !== ETH) meme = { addr: a1, symbol: t1.symbol ?? '?' };
    const quote = a0 === USDG || a0 === ETH ? t0.symbol : a1 === USDG || a1 === ETH ? t1.symbol : '?';
    const num = (v: any): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    const sigma = num(p.priceVolatility);
    const apr24 = num((p.stat24h ?? {}).apr);
    const tvl = num(p.tvlUsd);
    const vol24 = num((p.stat24h ?? {}).volumeUsd);
    const feePct = num(p.lpFee);
    const beF1 =
      sigma != null && sigma > 0 ? ((sigma / 100) ** 2 / F1_FACTOR) * 100 : null;
    const feeDay = apr24 != null ? apr24 / 365 : null;
    const ratio = beF1 != null && feeDay != null && beF1 > 0 ? feeDay / beF1 : null;
    const volTvl = tvl != null && tvl > 0 && vol24 != null ? vol24 / tvl : null;
    return {
      pool: String(p.poolAddress ?? ''),
      pair: meme ? `${meme.symbol}/${quote}` : `${t0.symbol ?? '?'}/${t1.symbol ?? '?'}`,
      memeAddr: meme?.addr ?? null,
      memeSymbol: meme?.symbol ?? null,
      sigmaPct: sigma,
      apr24,
      apr7d: num((p.stat7d ?? {}).apr),
      tvlUsd: tvl,
      vol24Usd: vol24,
      feePct,
      dd24: num(p.drawdown24h),
      beF1PctDay: beF1,
      ratioF1: ratio,
      volTvl,
      bucket: 'X',
      reason: '',
      strongC: false,
    };
  } catch {
    return null;
  }
}

/** Murni: triage 3 kantong (prereg 29/12/2026). X = data tak cukup. */
export function triage(r: AntiLvrRow): AntiLvrRow {
  const set = (bucket: AntiLvrBucket | 'X', reason: string, strongC = false): AntiLvrRow => ({
    ...r,
    bucket,
    reason,
    strongC,
  });
  if (r.sigmaPct == null || r.apr24 == null || r.ratioF1 == null) {
    return set('X', 'data tak terbaca (sigma/apr24)');
  }
  if (r.ratioF1 < MIN_RATIO_A) return set('A', `fee ${r.ratioF1.toFixed(2)}x < 1x BE LVR`);
  if (r.volTvl != null && r.volTvl > VOLTVL_CHURN) {
    return set('B', `churn bot vol/TVL ${r.volTvl.toFixed(1)}x > ${VOLTVL_CHURN}x (APR ilusi)`);
  }
  if (r.apr7d == null) return set('B', 'APR7d tak terbaca (umur/rekam kurang)');
  if (r.ratioF1 < MIN_MARGIN_B) return set('B', `margin tipis ${r.ratioF1.toFixed(1)}x < ${MIN_MARGIN_B}x`);
  const strong = r.ratioF1 >= STRONG_RATIO && (r.dd24 == null || r.dd24 > MAX_DD24_C);
  return set('C', strong ? `layak: ${r.ratioF1.toFixed(1)}x BE, dd24 ${r.dd24 ?? 'n/a'}%` : 'layak bersyarat', strong);
}

function todayWib(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

/** Baca kunci pool C-kuat dari file harian terakhir yang ADA (utk dedupe alert). */
export function readPrevStrongC(dir: string, day: string): Set<string> {
  const keys = new Set<string>();
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json') && f < `${day}.json`)
      .sort();
    const last = files[files.length - 1];
    if (!last) return keys;
    const j = JSON.parse(fs.readFileSync(path.join(dir, last), 'utf8'));
    for (const r of j?.summary?.strongC ?? []) {
      if (r?.pool) keys.add(String(r.pool));
    }
  } catch {
    /* fail-open */
  }
  return keys;
}

/** Jalankan triage harian TANPA guard tanggal (dipakai watcher via wrapper). */
export async function runAntiLvrNow(
  dir: string,
  notify: (text: string) => Promise<void>,
  opts: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<AntiLvrSummary> {
  const day = todayWib();
  const file = path.join(dir, `${day}.json`);
  if (fs.existsSync(file) && !opts.force) {
    try {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8')) as AntiLvrSummary;
      if (prev?.nPools != null) return { ...prev, skipped: true };
    } catch {
      /* korup → hitung ulang */
    }
  }
  const f = opts.fetchImpl ?? fetch;
  const res = await f(KRYSTAL_URL, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
  } as any);
  if (!res.ok) throw new Error(`krystal HTTP ${res.status}`);
  const body = await res.json();
  const pools: any[] = Array.isArray(body?.result) ? body.result : [];
  const rows = pools.map(mapAntiLvrPool).filter((x): x is AntiLvrRow => x != null).map(triage);
  const nA = rows.filter((r) => r.bucket === 'A').length;
  const nB = rows.filter((r) => r.bucket === 'B').length;
  const nC = rows.filter((r) => r.bucket === 'C').length;
  const strongC = rows
    .filter((r) => r.strongC)
    .sort((a, b) => (b.ratioF1 ?? 0) - (a.ratioF1 ?? 0))
    .slice(0, 10);
  const summary: AntiLvrSummary = {
    day,
    ts: Date.now(),
    nPools: rows.length,
    nA,
    nB,
    nC,
    strongC,
    skipped: false,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ summary, rows }, null, 1),
  );
  // Alert HANYA pool C-kuat BARU vs file kemarin (dedupe; senyap kalau tak ada yang baru).
  const prevKeys = readPrevStrongC(dir, day);
  const fresh = strongC.filter((r) => r.pool && !prevKeys.has(r.pool));
  if (fresh.length) {
    const lines = fresh
      .slice(0, 5)
      .map(
        (r) =>
          `• <b>${r.pair}</b> ratio ${r.ratioF1?.toFixed(1)}x BE · σ${r.sigmaPct?.toFixed(0)}% · TVL $${Math.round((r.tvlUsd ?? 0) / 1e3)}k · dd24 ${r.dd24 ?? 'n/a'}%`,
      );
    await notify(
      `🛡️ <b>Anti-LVR (shadow)</b>: ${fresh.length} pool C-kuat baru\n${lines.join('\n')}\n<i>Potensi pool — bukan sinyal eksekusi. A:${nA} B:${nB} C:${nC}/${rows.length}</i>`,
    );
  }
  return summary;
}

/** Guard harian di memori (pola krystalHistory). */
let lastDay = '';
export function shouldAntiLvrToday(): boolean {
  const day = todayWib();
  if (lastDay === day) return false;
  lastDay = day;
  return true;
}

/** Dipanggil watcher sekali per hari; fail-open total. */
export async function antiLvrDaily(
  dir: string,
  notify: (text: string) => Promise<void>,
): Promise<void> {
  const env = String(process.env.LP_ANTILVR ?? '').trim().toLowerCase();
  if (env === 'off' || env === '0' || env === 'false') return;
  if (!shouldAntiLvrToday()) return;
  await runAntiLvrNow(dir, notify);
}
