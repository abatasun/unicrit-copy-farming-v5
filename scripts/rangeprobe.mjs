// rangeprobe.mjs — cek batas ukuran range eth_getLogs yang diterima RPC.
import { parseAbiItem } from 'viem';
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const client = getPublicClient(4663);
const posm = CHAINS[4663].v4PositionManager;
const owner = getHotWalletAddress();
const ev = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
const latest = await client.getBlockNumber();
console.log('latest:', latest.toString(), 'owner:', owner);
for (const rng of [10000n, 50000n, 100000n, 250000n]) {
  const t0 = Date.now();
  try {
    const logs = await client.getLogs({ address: posm, event: ev, args: { to: owner }, fromBlock: latest - rng, toBlock: latest });
    console.log(`range ${rng}: OK logs=${logs.length} ${Date.now() - t0}ms ids=${logs.map((l) => l.args.tokenId).join(',')}`);
  } catch (e) {
    console.log(`range ${rng}: ERR ${(e.shortMessage || e.message).slice(0, 70)} ${Date.now() - t0}ms`);
  }
}
