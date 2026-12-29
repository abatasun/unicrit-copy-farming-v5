// nm-burn4.mjs — burn 4 NFT POSM kosong pakai jalur BOT SENDIRI (modifyLiquidities + BURN_POSITION).
// Dry-run default; --execute untuk broadcast. Jalankan DI DALAM container.
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from '/app/dist/chain/clients.js';
import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';
import { getV4Position, encodeBurnManyUnlockData } from '/app/dist/chain/v4.js';

const IDS = ['1811726', '2266939', '2320516', '3036722'];
const EXEC = process.argv.includes('--execute');
const POSM = CHAINS[4663].v4PositionManager;
const recipient = getHotWalletAddress();
const client = getPublicClient(4663);
const wallet = getWalletClient(4663);

console.log(`mode=${EXEC ? 'EXECUTE' : 'DRY-RUN'} posm=${POSM} recipient=${recipient}`);

for (const id of IDS) {
  const pos = await getV4Position(4663, id);
  if (!pos?.poolKey) { console.log(`#${id} → SKIP (position tak terbaca)`); continue; }
  const { currency0, currency1 } = pos.poolKey;
  const data = encodeBurnManyUnlockData({ tokenIds: [id], currency0, currency1, recipient });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  try {
    await client.simulateContract({ address: POSM, abi: v4PositionManagerAbi, functionName: 'modifyLiquidities', args: [data, deadline], account: recipient });
    console.log(`#${id} liq=${pos.liquidity ?? '?'} pool=${currency0.slice(0, 10)}/${currency1.slice(0, 10)} → SIMULASI OK`);
    if (EXEC) {
      const hash = await wallet.writeContract({ address: POSM, abi: v4PositionManagerAbi, functionName: 'modifyLiquidities', args: [data, deadline], account: wallet.account, chain: wallet.chain, gas: 400000n });
      console.log(`     broadcast ${hash}`);
      const rc = await client.waitForTransactionReceipt({ hash, timeout: 180000 });
      console.log(`     status=${rc.status} blok=${rc.blockNumber} ${rc.status === 'success' ? '✅ BURNED' : '❌ FAILED'}`);
    }
  } catch (e) {
    console.log(`#${id} → SIMULASI GAGAL: ${(e.shortMessage || e.message).slice(0, 100)}`);
  }
}
if (!EXEC) console.log('\n(dry-run selesai — tambahkan --execute untuk broadcast)');
