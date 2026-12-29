// nm-enc.mjs (container) — cetak unlockData hex dari ENCODER BOT untuk 1 tokenId.
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress } from '/app/dist/chain/clients.js';
import { encodeBurnManyUnlockData, getV4Position } from '/app/dist/chain/v4.js';

const id = BigInt(process.argv[2] || '1811726');
const p = await getV4Position(4663, id);
if (!p || !p.poolKey) { console.log('NO_POSITION'); process.exit(0); }
const data = encodeBurnManyUnlockData({
  tokenIds: [id],
  currency0: p.poolKey.currency0,
  currency1: p.poolKey.currency1,
  recipient: getHotWalletAddress(),
});
console.log('POSM=' + CHAINS[4663].v4PositionManager);
console.log('POOL=' + p.poolKey.currency0 + ',' + p.poolKey.currency1 + ',' + p.poolKey.fee);
console.log('UNLOCK=' + data);
