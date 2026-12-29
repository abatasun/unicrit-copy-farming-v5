// Verifikasi pre-warm: harga posisi terbuka ditarik saat boot (bukan saat tick pertama).
process.env.PRICE_WARM_QUIET = '1';
await import('dotenv/config');
const { prewarmHeldPrices } = await import('../dist/price/prewarm.js');
const { getTokenPriceUsd } = await import('../dist/price/dexscreener.js');
const { CHAINS } = await import('../dist/config.js');

const t0 = Date.now();
await prewarmHeldPrices();
console.log('prewarm total', Date.now() - t0, 'ms');

// Setelah prewarm, jalur tick harus cache-hit (0ms, tanpa network).
const c = CHAINS[4663];
for (const [label, tok] of [['wrapped', c.wrapped], ['usdg', c.usdg]]) {
  const t = Date.now();
  const px = await getTokenPriceUsd(4663, tok);
  console.log(`tick-path ${label} ${Date.now() - t}ms -> ${px}`);
}
console.log('stats =', JSON.stringify((await import('../dist/price/dexscreener.js')).getPriceWarmStats()));
