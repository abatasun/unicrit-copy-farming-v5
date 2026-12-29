// nm-burn5.mjs (container) — burn 4 NFT POSM kosong pakai encoder BOT + poolKey dari POSM.
// Simulasi dulu (default); --execute untuk broadcast.
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from '/app/dist/chain/clients.js';
import { encodeBurnManyUnlockData } from '/app/dist/chain/v4.js';
import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';

const IDS = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(BigInt);
const EXEC = process.argv.includes('--execute');
const CHAIN = 4663;
const POSM = CHAINS[CHAIN].v4PositionManager;
const wallet = getHotWalletAddress();
const pub = getPublicClient(CHAIN);
const wc = getWalletClient(CHAIN);

const poolAbi = [
  { type: 'function', name: 'getPositionLiquidity', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'uint128' }] },
  { type: 'function', name: 'getPoolAndPositionInfo', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }, { name: 'info', type: 'uint256' }] },
];

console.log(`POSM=${POSM} wallet=${wallet} mode=${EXEC ? 'EXECUTE' : 'DRY-RUN'}`);
for (const id of IDS) {
  try {
    const [poolKey, info] = await pub.readContract({ address: POSM, abi: poolAbi, functionName: 'getPoolAndPositionInfo', args: [id] });
    const liq = await pub.readContract({ address: POSM, abi: poolAbi, functionName: 'getPositionLiquidity', args: [id] });
    const unlock = encodeBurnManyUnlockData({ tokenIds: [id], currency0: poolKey.currency0, currency1: poolKey.currency1, recipient: wallet });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
    const acts = '0x' + Buffer.from(unlock.slice(2), 'hex').slice(64, 96).toString('hex');
    console.log(`\nid=${id} liq=${liq} acts=${acts} pool=${poolKey.currency0}/${poolKey.currency1}`);
    try {
      const { request } = await pub.simulateContract({ address: POSM, abi: v4PositionManagerAbi, functionName: 'modifyLiquidities', args: [unlock, deadline], account: wallet });
      console.log('SIM OK');
      if (EXEC) {
        const hash = await wc.writeContract({ ...request, account: wc.account, chain: wc.chain, gas: 450000n });
        console.log('TX ' + hash);
        const rc = await pub.waitForTransactionReceipt({ hash });
        console.log('RECEIPT status=' + rc.status + ' gas=' + rc.gasUsed);
      }
    } catch (e) {
      console.log('SIM FAIL: ' + (e.shortMessage || e.message));
      console.log('CAUSE: ' + (e.cause?.data ?? e.cause?.message ?? e.details ?? '-'));
    }
  } catch (e) {
    console.log(`id=${id} READ FAIL: ${e.shortMessage || e.message}`);
  }
}
