/**
 * One-shot: wallet + open LP value for a Robinhood address.
 * Uses estimateWalletUsd / listTargetV3Positions / estimatePortfolioUsd.
 * Run: npx tsx scripts/target-portfolio.ts [0x…]
 */
import { getAddress, type Address } from 'viem';
import {
  COPY_CHAIN,
  estimatePortfolioUsd,
  estimateWalletUsd,
  listTargetV3Positions,
  listTargetV4Positions,
} from '../src/chain/copyFarm.js';
import { formatUsd } from '../src/price/dexscreener.js';

const raw = process.argv[2] ?? '0x76450fe69fbf5efe18e014fd19d15202d1b238d0';
const owner = getAddress(raw) as Address;

console.log(`owner  ${owner}`);
console.log('… idle wallet (native + WETH/USDG + tokens)');
const idle = await estimateWalletUsd(COPY_CHAIN, owner, 0);
console.log(`wallet ${formatUsd(idle)}`);

console.log('… v3 LPs');
const v3 = (await listTargetV3Positions(COPY_CHAIN, owner)).filter(
  (p) => p.liquidity > 0n,
);
const v3Usd = v3.reduce((s, p) => s + p.valueUsd + p.unclaimedFeesUsd, 0);
console.log(`v3 LP  ${formatUsd(v3Usd)}  (${v3.length})`);
for (const p of v3) {
  console.log(
    `  v3 #${p.tokenId}  ${p.symbol0}/${p.symbol1}  ${formatUsd(p.valueUsd + p.unclaimedFeesUsd)}`,
  );
}

console.log('… v4 LPs');
const v4 = (await listTargetV4Positions(COPY_CHAIN, owner)).filter(
  (p) => p.liquidity > 0n,
);
const v4Usd = v4.reduce((s, p) => s + p.valueUsd + p.unclaimedFeesUsd, 0);
console.log(`v4 LP  ${formatUsd(v4Usd)}  (${v4.length})`);
for (const p of v4.slice(0, 25)) {
  console.log(
    `  v4 #${p.tokenId}  ${p.symbol0}/${p.symbol1}  ${formatUsd(p.valueUsd + p.unclaimedFeesUsd)}`,
  );
}
if (v4.length > 25) console.log(`  … +${v4.length - 25} more`);

console.log('… full estimatePortfolioUsd (wallet + v3 + v4)');
const total = await estimatePortfolioUsd(COPY_CHAIN, owner, [], [], { force: true });
console.log(`TOTAL  ${formatUsd(total)}`);
console.log(
  `(parts: wallet ${formatUsd(idle)} + v3 ${formatUsd(v3Usd)} + v4 ${formatUsd(v4Usd)} = ${formatUsd(idle + v3Usd + v4Usd)})`,
);
