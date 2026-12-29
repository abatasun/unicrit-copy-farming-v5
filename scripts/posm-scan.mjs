// posm-scan.mjs — enumerasi definitif NFT POSM milik wallet via Transfer logs (chunked 250k).
// Dijalankan detached: docker exec -d unicrit-bot sh -c 'cd /app && node posm-scan.mjs > /app/scan-out.txt 2>&1'
import { parseAbiItem } from 'viem';
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const client = getPublicClient(4663);
const posm = CHAINS[4663].v4PositionManager;
const owner = getHotWalletAddress().toLowerCase();
const evIn = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');

const latest = await client.getBlockNumber();
const START = 40000000n; // ~5-6 minggu ke belakang; cukup jauh sebelum id 2266939
const STEP = 250000n;
const received = new Set();
let ok = 0, fail = 0;

console.log(`# scan ${START} → ${latest} owner=${owner} step=${STEP} chunks=${Number((latest - START) / STEP) + 1}`);
console.log(`# start ${new Date().toISOString()}`);

for (let from = START; from <= latest; from += STEP) {
  const to = from + STEP - 1n > latest ? latest : from + STEP - 1n;
  try {
    const logs = await client.getLogs({ address: posm, event: evIn, args: { to: owner }, fromBlock: from, toBlock: to });
    if (logs.length) {
      for (const l of logs) received.add(l.args.tokenId.toString());
      console.log(`chunk ${from}-${to}: +${logs.length} → [${logs.map((l) => l.args.tokenId).join(',')}] | total=${received.size}`);
    }
    ok++;
  } catch (e) {
    fail++;
    console.log(`chunk ${from}-${to}: ERR ${(e.shortMessage || e.message).slice(0, 60)}`);
  }
  await new Promise((r) => setTimeout(r, 250));
}

console.log(`# chunks ok=${ok} fail=${fail}; kandidat=${received.size}`);
const owned = [];
for (const id of received) {
  try {
    const o = await client.readContract({ address: posm, abi: [{ type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'address' }] }], functionName: 'ownerOf', args: [BigInt(id)] });
    if (o.toLowerCase() === owner) owned.push(id);
  } catch {}
}
console.log('OWNED_IDS=' + owned.sort((a, b) => Number(BigInt(a) - BigInt(b))).join(','));
console.log('UNOWNED_RECEIVED=' + [...received].filter((x) => !owned.includes(x)).join(','));
console.log(`# done ${new Date().toISOString()}`);
