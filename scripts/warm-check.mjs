// Verifikasi background price warmer: setelah pemanasan, panggilan jalur-tick
// harus CACHE-HIT (cepat, tanpa network) — bukan menunggu fetch DexScreener.
// Jalankan: node scripts/warm-check.mjs
process.env.PRICE_WARM_INTERVAL_MS = '2000';
process.env.PRICE_WARM_STALE_MS = '3000';

await import('dotenv/config');
const ds = await import('../dist/price/dexscreener.js');
const { CHAINS } = await import('../dist/config.js');

const chainId = 4663;
const c = CHAINS[chainId];
const tokens = [c.wrapped, c.usdg, c.usdc].filter(Boolean);

const t = async (label, fn) => {
  const t0 = Date.now();
  const r = await fn();
  console.log(`${label} ${Date.now() - t0}ms -> ${r}`);
};

// 1) panggilan pertama = network (isi warmTrack)
await t('cold  wrapped', () => ds.getTokenPriceUsd(chainId, c.wrapped));
await t('cold  usdg   ', () => ds.getTokenPriceUsd(chainId, c.usdg));

ds.startPriceWarmer();
console.log('warmer started (interval=2000ms stale=3000ms)');

// 2) tunggu warmer menyegarkan (warmTrack terisi dari langkah 1)
await new Promise((r) => setTimeout(r, 6000));

// 3) panggilan jalur-tick harus cache-hit
await t('warm  wrapped', () => ds.getTokenPriceUsd(chainId, c.wrapped));
await t('warm  usdg   ', () => ds.getTokenPriceUsd(chainId, c.usdg));

console.log('stats =', JSON.stringify(ds.getPriceWarmStats()));
ds.stopPriceWarmer();
