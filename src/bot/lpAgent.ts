/**
 * LP Agent portfolio — kinerja wallet LP (default chain ROBINHOOD).
 *
 * Sumber: API publik SPA LP Agent (`api.lpagent.io/api/v1`), di balik Cloudflare.
 *   - `/token/balance?owner=<addr>&chain=<CHAIN>`                       → saldo token
 *   - `/lp-bot/lp-positions/opening/<addr>?platform=uniswap_v3,uniswap_v4&chain=<CHAIN>`
 *   - `/lp-bot/lp-positions/revenue/<addr>?period=day&range=ALL&protocol=uniswap_v3,uniswap_v4&chain=<CHAIN>`
 *   - `/lp-bot/lp-positions/overview/<addr>?protocol=...`  (dipakai halaman; TIDAK dipakai di sini —
 *     statistik headline halaman dihitung dari `revenue` range=ALL + `opening`, terbukti cocok persis).
 *
 * PENTING (verifikasi 2026-10-05):
 *   - CF MEMBLOK fetch tanpa cookie: butuh `cf_clearance` + User-Agent browser yang sama
 *     (clearance terikat IP+UA; container NAT lewat IP host → cookie host valid di container).
 *   - Auth dibaca dari `data/lpagent-auth.json` yang di-refresh oleh
 *     `scripts/lpagent-cookie-refresh.sh` (cron Hermes 20 menit, no_agent).
 *   - Nama field ada dua versi: `uncollectedFee` (huruf kecil, STRING "0", tidak dipakai) vs
 *     `unCollectedFee` (huruf besar, USD, dipakai). `pnl` = objek {value, percent}.
 *   - Angka headline yang terbukti sama dengan situs:
 *       TOTAL PROFIT  = Σ revenue.sum           ($867.57)
 *       FEE EARNED    = Σ revenue.total_fee     ($1,784.84)
 *       AVG INVESTED  = Σ total_invested/Σ total_lp ($189.86 ≈ $189.92)
 *       OPEN VALUE    = Σ opening.currentValue  ($5,193.56)
 *
 * Modul ini READ-ONLY: tidak menyentuh state posisi, ledger, atau jalur eksekusi copy-farm.
 */
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://api.lpagent.io/api/v1';
const APP_BASE = 'https://app.lpagent.io/portfolio';
const HTTP_TIMEOUT_MS = 12_000;
const CACHE_MS = 45_000;
/** Cap aman rich message (Bot API 10.1 = 32.768 char). */
const RICH_MAX_SAFE_BYTES = 30_000;

export const LP_CHAINS = ['ROBINHOOD', 'BASE'] as const;
export type LpChain = (typeof LP_CHAINS)[number];

/** Normalisasi argumen chain; `null` = tidak dikenal. */
export function normalizeChain(arg?: string | null): LpChain | null {
  const s = (arg ?? '').trim().toUpperCase();
  if (!s || s === 'RH' || s === 'ROBINHOOD' || s === '4663') return 'ROBINHOOD';
  if (s === 'BASE' || s === '8453') return 'BASE';
  return null;
}

export type LpAgentAuth = { cf_clearance: string; user_agent: string; updatedAt?: string };

export function authPath(): string {
  const env = process.env.LPAGENT_AUTH;
  return env ? path.resolve(env) : path.resolve('data', 'lpagent-auth.json');
}

export function snapshotPath(): string {
  const env = process.env.LPAGENT_SNAP;
  return env ? path.resolve(env) : path.resolve('data', 'lpagent-snap.json');
}

export function readAuth(file = authPath()): LpAgentAuth | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LpAgentAuth>;
    if (!j?.cf_clearance || !j?.user_agent) return null;
    return { cf_clearance: j.cf_clearance, user_agent: j.user_agent, updatedAt: j.updatedAt };
  } catch {
    return null;
  }
}

/** Umur auth (ms) — dipakai buat peringatan "cookie tua". */
export function authAgeMs(file = authPath()): number | null {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** CF menantang request (cookie mati/kadaluarsa) — dibedakan dari error jaringan biasa. */
export class CfBlockedError extends Error {
  constructor(status: number) {
    super(`Cloudflare menolak (HTTP ${status}) — cookie cf_clearance mati/kadaluarsa`);
    this.name = 'CfBlockedError';
  }
}

export type LpTokenBal = { symbol: string; amount: number; usd: number; price: number };

export type LpPosition = {
  pairName: string;
  tokenId: string;
  protocol: string;
  valueUsd: number;
  inputUsd: number;
  pnlUsd: number;
  pnlPct: number;
  claimedUsd: number;
  unclaimedUsd: number;
  apr: number;
  dpr: number;
  ageMin: number;
  inRange: boolean;
};

export type LpPortfolio = {
  address: string;
  chain: string;
  fetchedAt: string;
  ms: number;
  cashUsd: number;
  tokens: LpTokenBal[];
  openCount: number;
  openValueUsd: number;
  openInvestedUsd: number;
  openPnlUsd: number;
  openPnlPct: number;
  inRangeCount: number;
  claimedUsd: number;
  unclaimedUsd: number;
  /** saldo + nilai posisi + fee belum diklaim (parity dgn header situs). */
  netWorthUsd: number;
  positions: LpPosition[];
  totalLp: number;
  closedLp: number;
  winLp: number;
  totalInvestedUsd: number;
  feeEarnedUsd: number;
  profitUsd: number;
  avgInvestedUsd: number;
  winRatePct: number;
  evUsd: number;
  months: number;
  avgMonthlyUsd: number;
};

const toNum = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

type CacheEntry = { at: number; p: LpPortfolio };
const cache = new Map<string, CacheEntry>();

async function apiGet(url: string, auth: LpAgentAuth): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: {
          accept: 'application/json',
          'accept-language': 'en-US,en;q=0.9',
          origin: 'https://app.lpagent.io',
          referer: 'https://app.lpagent.io/',
          'user-agent': auth.user_agent,
          cookie: `cf_clearance=${auth.cf_clearance}`,
        },
      });
      if (res.status === 403 || res.status === 503) throw new CfBlockedError(res.status);
      if (!res.ok) throw new Error(`LP Agent HTTP ${res.status}`);
      return (await res.json()) as any;
    } catch (e) {
      lastErr = e;
      if (e instanceof CfBlockedError) break; // percuma retry kalau cookie mati
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Ambil portfolio wallet dari LP Agent (cache 45 s per wallet+chain). */
export async function fetchPortfolio(
  address: string,
  chain: LpChain | string = 'ROBINHOOD',
  opts: { force?: boolean } = {},
): Promise<LpPortfolio> {
  const auth = readAuth();
  if (!auth) {
    throw new Error(
      `Auth LP Agent belum ada (${authPath()}). Jalankan scripts/lpagent-cookie-refresh.sh`,
    );
  }

  const key = `${address.toLowerCase()}|${chain}`;
  const hit = cache.get(key);
  if (!opts.force && hit && Date.now() - hit.at < CACHE_MS) {
    return hit.p;
  }

  const t0 = Date.now();
  const [bal, open, rev] = await Promise.all([
    apiGet(`${API}/token/balance?owner=${address}&chain=${chain}`, auth),
    apiGet(
      `${API}/lp-bot/lp-positions/opening/${address}?platform=uniswap_v3,uniswap_v4&chain=${chain}`,
      auth,
    ),
    apiGet(
      `${API}/lp-bot/lp-positions/revenue/${address}?period=day&range=ALL&protocol=uniswap_v3,uniswap_v4&chain=${chain}`,
      auth,
    ),
  ]);

  const balances: any[] = Array.isArray(bal?.data) ? bal.data : [];
  const tokens: LpTokenBal[] = balances
    .map((t) => ({
      symbol: String(t?.symbol ?? '?'),
      amount: toNum(t?.balance),
      usd: toNum(t?.balanceInUsd),
      price: toNum(t?.price),
    }))
    .filter((t) => t.usd >= 0.5)
    .sort((a, b) => b.usd - a.usd);

  const openRows: any[] = Array.isArray(open?.data) ? open.data : [];
  const positions: LpPosition[] = openRows.map((r) => {
    const valueUsd = toNum(r?.currentValue);
    const inputUsd = toNum(r?.inputValue);
    const pnlUsd = r?.pnl && typeof r.pnl === 'object' ? toNum(r.pnl.value) : valueUsd - inputUsd;
    const pnlPct =
      r?.pnl && typeof r.pnl === 'object' && r.pnl.percent != null
        ? toNum(r.pnl.percent)
        : inputUsd > 0
          ? ((valueUsd - inputUsd) / inputUsd) * 100
          : 0;
    return {
      pairName: String(r?.pairName ?? '?'),
      tokenId: String(r?.tokenId ?? ''),
      protocol: String(r?.protocol ?? ''),
      valueUsd,
      inputUsd,
      pnlUsd,
      pnlPct,
      claimedUsd: toNum(r?.collectedFee),
      // `unCollectedFee` (C besar) = USD; `uncollectedFee` (c kecil) = string "0" → jangan dipakai.
      unclaimedUsd: toNum(r?.unCollectedFee),
      apr: toNum(r?.apr),
      dpr: toNum(r?.dpr),
      ageMin: toNum(r?.age),
      inRange: r?.isInRange === true || r?.inRange === true,
    };
  });

  const revRows: any[] = Array.isArray(rev?.data) ? rev.data : [];
  let totalLp = 0,
    closedLp = 0,
    winLp = 0,
    totalInvestedUsd = 0,
    feeEarnedUsd = 0,
    profitUsd = 0;
  let firstDay: number | null = null;
  for (const d of revRows) {
    totalLp += toNum(d?.total_lp);
    closedLp += toNum(d?.closed_lp);
    winLp += toNum(d?.win_lp);
    totalInvestedUsd += toNum(d?.total_invested);
    feeEarnedUsd += toNum(d?.total_fee);
    profitUsd += toNum(d?.sum);
    const t = Date.parse(String(d?.close_day ?? ''));
    if (Number.isFinite(t) && (firstDay === null || t < firstDay)) firstDay = t;
  }
  // Bulan KALENDER yang tersentuh (Sep→Okt = 2), bukan rata-rata 30 hari:
  // situs LP Agent pakai basis ini (867.57 / 2 = 433.79 ✓).
  let months = 1;
  if (firstDay !== null) {
    const a = new Date(firstDay);
    const b = new Date();
    months = Math.max(1, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) + 1);
  }

  const openValueUsd = positions.reduce((s, p) => s + p.valueUsd, 0);
  const openInvestedUsd = positions.reduce((s, p) => s + p.inputUsd, 0);
  const openPnlUsd = positions.reduce((s, p) => s + p.pnlUsd, 0);
  const cashUsd = tokens.reduce((s, t) => s + t.usd, 0);
  const claimedUsd = positions.reduce((s, x) => s + x.claimedUsd, 0);
  const unclaimedUsd = positions.reduce((s, x) => s + x.unclaimedUsd, 0);
  // Net worth = saldo + nilai posisi + fee belum diklaim (agar sama dgn header situs LP Agent).
  const netWorthUsd = cashUsd + openValueUsd + unclaimedUsd;

  const p: LpPortfolio = {
    address,
    chain: String(chain),
    fetchedAt: new Date().toISOString(),
    ms: Date.now() - t0,
    cashUsd,
    tokens,
    openCount: toNum(open?.count) || positions.length,
    openValueUsd,
    openInvestedUsd,
    openPnlUsd,
    openPnlPct: openInvestedUsd > 0 ? (openPnlUsd / openInvestedUsd) * 100 : 0,
    inRangeCount: positions.filter((x) => x.inRange).length,
    claimedUsd,
    unclaimedUsd,
    netWorthUsd,
    positions,
    totalLp,
    closedLp,
    winLp,
    totalInvestedUsd,
    feeEarnedUsd,
    profitUsd,
    avgInvestedUsd: totalLp > 0 ? totalInvestedUsd / totalLp : 0,
    winRatePct: closedLp > 0 ? (winLp / closedLp) * 100 : 0,
    evUsd: closedLp > 0 ? profitUsd / closedLp : 0,
    months,
    avgMonthlyUsd: profitUsd / months,
  };

  cache.set(key, { at: Date.now(), p });
  return p;
}

export function writeSnapshot(p: LpPortfolio, file = snapshotPath()): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(p, null, 0));
  } catch (e) {
    console.warn('[lpagent] gagal tulis snapshot:', e instanceof Error ? e.message : String(e));
  }
}

export function readSnapshot(file = snapshotPath()): LpPortfolio | null {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8')) as LpPortfolio;
    return p && typeof p === 'object' && Array.isArray(p.positions) ? p : null;
  } catch {
    return null;
  }
}

/** Link halaman portfolio di LP Agent (dipakai tombol URL). */
export function portfolioLink(address: string, chain: string): string {
  return `${APP_BASE}?address=${address}&chain=${chain}`;
}

export function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

// ── formatter ────────────────────────────────────────────────────────────────
const esc = (v: unknown): string =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "$5.41k" / "$1.78k" / "$867.57" — ala header situs. */
export function usdShort(n: number): string {
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(2)}M`;
  if (a >= 10_000) return `${sign}$${(a / 1_000).toFixed(1)}k`;
  if (a >= 1_000) return `${sign}$${(a / 1_000).toFixed(2)}k`;
  return `${sign}${usd(a)}`;
}

const pct = (n: number, d = 2): string => `${n >= 0 ? '' : ''}${n.toFixed(d)}%`;
const signed = (n: number): string => `${n >= 0 ? '+' : '-'}${usd(Math.abs(n))}`;
const signedPct = (n: number, d = 2): string => `${n >= 0 ? '+' : '-'}${Math.abs(n).toFixed(d)}%`;
const ageTxt = (min: number): string => {
  if (!min || min <= 0) return '—';
  if (min < 60) return `${Math.round(min)}m`;
  if (min < 1440) return `${(min / 60).toFixed(1)}h`;
  return `${(min / 1440).toFixed(1)}d`;
};

export type PortfolioViewOpts = {
  /** Catatan kalau data dari snapshot (live gagal). */
  staleNote?: string;
  /** Jumlah maksimum baris posisi. */
  limit?: number;
};

/** Render Rich HTML (grammY rich message) — dipakai sendOrEditRich di bot.ts. */
export function formatPortfolioRichHtml(p: LpPortfolio, opts: PortfolioViewOpts = {}): string {
  // Snapshot lama (format sebelum netWorthUsd) → hitung ulang, jangan tampil NaN.
  const netWorth = Number.isFinite(p.netWorthUsd)
    ? p.netWorthUsd
    : p.cashUsd + p.openValueUsd + (Number.isFinite(p.unclaimedUsd) ? p.unclaimedUsd : 0);
  const head =
    `<h3>💼 Portfolio LP · ${esc(p.chain)}</h3>` +
    `<p><i>${esc(shortAddr(p.address))} · saldo ${esc(usd(p.cashUsd))} + posisi ${esc(usd(p.openValueUsd))} + fee ${esc(
      usd(p.unclaimedUsd),
    )} · ${esc(new Date(p.fetchedAt).toLocaleTimeString('en-GB'))}</i></p>`;

  const statRows: Array<[string, string]> = [
    ['💰 Net worth', `<b>${esc(usdShort(netWorth))}</b>`],
    ['📂 Posisi terbuka', `${p.openCount} (${p.inRangeCount} in-range) · ${esc(usd(p.openValueUsd))}`],
    ['📈 uPnL posisi', `${esc(signed(p.openPnlUsd))} (${esc(signedPct(p.openPnlPct))})`],
    ['💸 Fee belum diklaim', esc(usd(p.unclaimedUsd))],
  ];
  const allTime: Array<[string, string]> = [
    ['🔁 Total LP / closed', `${p.totalLp} / ${p.closedLp}`],
    ['🎯 Win rate', `<b>${esc(pct(p.winRatePct))}</b> (${p.winLp}/${p.closedLp})`],
    ['🏦 Total investasi', esc(usd(p.totalInvestedUsd))],
    ['📏 Avg investasi', esc(usd(p.avgInvestedUsd))],
    ['💵 Fee earned', esc(usd(p.feeEarnedUsd))],
    ['📊 Total profit', `<b>${esc(signed(p.profitUsd))}</b>`],
    ['🎲 EV / posisi closed', esc(usd(p.evUsd))],
    ['🗓️ Avg profit/bulan', `${esc(signed(p.avgMonthlyUsd))} (${p.months} bln)`],
  ];

  const table = (rows: Array<[string, string]>): string =>
    `<table bordered striped>` +
    rows.map(([k, v]) => `<tr><td align="left">${esc(k)}</td><td align="right">${v}</td></tr>`).join('') +
    `</table>`;

  const posLimit = opts.limit ?? 12;
  const pos = [...p.positions].sort((a, b) => b.valueUsd - a.valueUsd).slice(0, posLimit);
  const posHead =
    `<table bordered striped>` +
    `<tr><th align="left">Posisi</th><th align="right">Umur</th><th align="right">Value</th>` +
    `<th align="right">P&L</th><th align="right">Fee</th><th align="center">Range</th></tr>`;
  const posBody = pos
    .map((r) => {
      const dot = r.inRange ? '🟢' : '🔴';
      return (
        `<tr>` +
        `<td align="left"><b>${esc(r.pairName)}</b><br/><i>${esc(usd(r.inputUsd))} → ${esc(usd(r.valueUsd))}</i></td>` +
        `<td align="right">${esc(ageTxt(r.ageMin))}</td>` +
        `<td align="right">${esc(usd(r.valueUsd))}</td>` +
        `<td align="right">${esc(signed(r.pnlUsd))}<br/><i>${esc(signedPct(r.pnlPct))}</i></td>` +
        `<td align="right">${esc(usd(r.unclaimedUsd))}</td>` +
        `<td align="center">${dot}</td>` +
        `</tr>`
      );
    })
    .join('');
  const posDropped = p.positions.length - pos.length;

  const footer =
    `<p><i>Sumber: LP Agent API (chain ${esc(p.chain)}) · ${p.ms} ms.<br/>` +
    `🟢 in-range · 🔴 keluar range. Fee = belum diklaim. Data live butuh cookie CF (refresh otomatis 20 mnt).</i></p>` +
    (posDropped > 0 ? `<p><i>… ${posDropped} posisi lain tidak ditampilkan (batas panjang).</i></p>` : '') +
    (opts.staleNote ? `<p>⚠️ <i>${esc(opts.staleNote)}</i></p>` : '');

  let html = head + table(statRows) + `<p><b>— All-time —</b></p>` + table(allTime) +
    `<p><b>— Posisi terbuka (${p.openCount}) —</b></p>` + posHead + posBody + `</table>` + footer;

  if (html.length > RICH_MAX_SAFE_BYTES) {
    // Buang tabel posisi (bagian terpanjang) kalau kepanjangan.
    html = head + table(statRows) + table(allTime) + footer;
  }
  return html;
}
