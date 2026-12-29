// Pre-warm harga SEBELUM watcher start: tick pertama setelah boot tidak lagi
// menanggung latensi fetch DexScreener (dulu ~1,3s karena cache masih kosong).
// Sumber token = store bot.json (token0/token1 sudah tersimpan) → TANPA read RPC.
// Best-effort: kegagalan apa pun hanya dicatat, tidak pernah menahan boot.
import { readFileSync } from 'node:fs';
import type { Address } from 'viem';
import { CHAINS, config, type SupportedChainId } from '../config.js';
import { refreshTokenPriceUsd } from './dexscreener.js';

const ZERO = '0x0000000000000000000000000000000000000000';

function isZero(a: string | undefined): boolean {
  return !a || a.toLowerCase() === ZERO;
}

/** Token dasar chain + token yang dipegang posisi terbuka (dari store, bukan RPC). */
function heldTokens(chainId: SupportedChainId): { base: string[]; held: string[] } {
  const c = CHAINS[chainId];
  const base = [c.wrapped, c.usdg, c.usdt, c.usdc]
    .filter((a): a is `0x${string}` => !!a)
    .map((a) => a.toLowerCase());
  const held = new Set<string>();
  try {
    const db = JSON.parse(readFileSync(config.dbPath, 'utf8')) as {
      positions?: Array<{
        status?: string;
        chain_id?: number | string;
        token0?: string;
        token1?: string;
      }>;
    };
    for (const p of db.positions ?? []) {
      if (p.status !== 'open') continue;
      if (String(p.chain_id ?? chainId) !== String(chainId)) continue;
      for (const t of [p.token0, p.token1]) {
        if (!isZero(t)) held.add(t!.toLowerCase());
      }
    }
  } catch {
    /* store belum ada / rusak → cukup token dasar */
  }
  return { base, held: [...held] };
}

/**
 * Tarik harga semua token yang sedang dipegang supaya priceCache hangat saat tick
 * pertama jalan. `maxMs` mencegah boot tertahan kalau DexScreener lambat.
 */
export async function prewarmHeldPrices(maxMs = 3_000): Promise<void> {
  const t0 = Date.now();
  const chainId = 4663 as SupportedChainId;
  const { base, held } = heldTokens(chainId);

  const tokens = [...new Set([...base, ...held])];
  if (!tokens.length) return;

  // Single-flight di getTokenPriceUsd/refreshTokenPriceUsd men-dedupe panggilan ganda.
  // Stagger 80ms supaya tidak menghantam DexScreener sekaligus.
  const tasks = tokens.map(
    (t, i) =>
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          refreshTokenPriceUsd(chainId, t as Address)
            .then((px) => resolve(px != null))
            .catch(() => resolve(false));
        }, i * 80);
      }),
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  const settled = await Promise.race([
    Promise.all(tasks).then((rs) => rs.filter(Boolean).length),
    new Promise<number>((r) => {
      timer = setTimeout(() => r(-1), maxMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  const ms = Date.now() - t0;
  const okStr = settled < 0 ? `${tokens.length} (timeout)` : String(settled);
  const fail = settled < 0 ? 0 : tokens.length - settled;
  console.log(`[prewarm] tokens=${tokens.length} ok=${okStr} fail=${fail} ms=${ms}`);
}
