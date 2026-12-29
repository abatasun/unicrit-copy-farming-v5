/**
 * Snapshot Krystal APR harian — untuk OOS lane fee-farm (2026-10-15).
 *
 * Sumber: API Krystal top_pools (chainId=4663 tunggal, v2 — lihat skill krystal-robinhood-lp-scan).
 * Output: data/krystal-apr-history/YYYY-MM-DD.json (append harian, TIDAK menimpa —
 *         berbeda dari snapshot tunggal krystal-apr-snap-4663.json yang selalu overwrite).
 *
 * MURNI TANPA EFEK SAMPING lain: fetch + tulis file. Dipanggil watcher sekali per hari
 * (guard tanggal di memori) atau manual: node dist/bot/krystalHistory.js
 *
 * Yang disimpan per pool (compact): pool, token meme (addr+symbol), apr24, apr7d, tvl,
 * hooks, dd24h, lpFee, volume24. 100 baris top-APR ≈ 25 KB/hari.
 */
import fs from 'node:fs';
import path from 'node:path';

const KRYSTAL_URL =
  'https://api.krystal.app/all/v2/lp_explorer/top_pools?chainId=4663&sortBy=apr&orderBy=desc&limit=100';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

export type KrystalHistoryRow = {
  pool: string;
  memeAddr: string | null;
  memeSymbol: string | null;
  apr24: number | null;
  apr7d: number | null;
  tvl: number | null;
  hooks: string | null;
  dd24h: number | null;
  lpFee: number | null;
  volume24: number | null;
};

/** Murni: pool Krystal → baris history (tanpa I/O). */
export function mapPool(p: any): KrystalHistoryRow | null {
  try {
    const t0 = p?.token0 ?? {};
    const t1 = p?.token1 ?? {};
    const a0 = String(t0.address ?? '').toLowerCase();
    const a1 = String(t1.address ?? '').toLowerCase();
    // token meme = sisi yang BUKAN USDG/ETH
    let meme = null as any;
    if (a0 && a0 !== USDG && a0 !== ETH) meme = { addr: a0, symbol: t0.symbol ?? null };
    else if (a1 && a1 !== USDG && a1 !== ETH) meme = { addr: a1, symbol: t1.symbol ?? null };
    const num = (v: any) => (v == null ? null : Number(v));
    return {
      pool: String(p.poolAddress ?? ''),
      memeAddr: meme?.addr ?? null,
      memeSymbol: meme?.symbol ?? null,
      apr24: num((p.stat24h ?? {}).apr),
      apr7d: num((p.stat7d ?? {}).apr),
      tvl: num(p.tvlUsd),
      hooks: p.hooks ? String(p.hooks) : null,
      dd24h: num(p.drawdown24h),
      lpFee: num(p.lpFee),
      volume24: num((p.stat24h ?? {}).volumeUsd),
    };
  } catch {
    return null;
  }
}

/** Murni: anti spike-pump + bebas hooks — filter yang disepakati dari analisis user. */
export function passFilter(r: KrystalHistoryRow): boolean {
  if (!r.hooks || r.hooks === '0x0000000000000000000000000000000000000000') {
    // bebas hooks — lanjut
  } else {
    return false;
  }
  if (r.apr24 == null || r.apr24 < 1000) return false;
  if (r.tvl == null || r.tvl < 3000) return false;
  // anti spike-pump: APR7d harus >= 30% dari APR24h
  if (r.apr7d != null && r.apr7d < (r.apr24 ?? 0) * 0.3) return false;
  return true;
}

function todayWib(): string {
  // WIB = UTC+7 — tanggal file ikut hari operasional user
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Ambil + simpan snapshot hari ini. Idempoten per tanggal: kalau file hari ini sudah ada,
 * TIDAK ditimpa (append-only per hari) kecuali force=true.
 */
export async function snapshotKrystalHistory(
  dir: string,
  opts: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ file: string; rows: number; passed: number; skipped: boolean }> {
  const day = todayWib();
  const file = path.join(dir, `${day}.json`);
  if (fs.existsSync(file) && !opts.force) {
    try {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { file, rows: prev.rows?.length ?? 0, passed: prev.passed ?? 0, skipped: true };
    } catch {
      /* korup → tulis ulang */
    }
  }
  const f = opts.fetchImpl ?? fetch;
  const res = await f(KRYSTAL_URL, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
  } as any);
  if (!res.ok) throw new Error(`krystal HTTP ${res.status}`);
  const body = await res.json();
  const pools: any[] = Array.isArray(body?.result) ? body.result : [];
  const rows = pools.map(mapPool).filter((x): x is KrystalHistoryRow => x != null);
  const passed = rows.filter(passFilter).length;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        chainId: 4663,
        updatedAt: new Date().toISOString(),
        source: 'krystal top_pools v2 sortBy=apr limit=100',
        passed,
        rows,
      },
      null,
      1,
    ),
  );
  return { file, rows: rows.length, passed, skipped: false };
}

/** Guard harian untuk watcher: true hanya sekali per tanggal WIB. */
let lastSnapDay = '';
export function shouldSnapshotToday(): boolean {
  const day = todayWib();
  if (lastSnapDay === day) return false;
  lastSnapDay = day;
  return true;
}
