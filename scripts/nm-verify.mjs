// nm-verify.mjs (container) — verifikasi pasca-burn: balanceOf POSM + ownerOf per id.
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const CHAIN = 4663;
const POSM = CHAINS[CHAIN].v4PositionManager;
const wallet = getHotWalletAddress();
const pub = getPublicClient(CHAIN);
const abi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
];
const BURNED = [1811726n, 2266939n, 2320516n, 3036722n];
const LIVE = [3520547n, 3520598n, 3538773n, 3539367n, 3540760n];

const bal = await pub.readContract({ address: POSM, abi, functionName: 'balanceOf', args: [wallet] });
console.log(`balanceOf(POSM, wallet) = ${bal}  (harap 5)`);
for (const id of BURNED) {
  try {
    const o = await pub.readContract({ address: POSM, abi, functionName: 'ownerOf', args: [id] });
    console.log(`  id=${id} ownerOf=${o}  <-- MASIH ADA`);
  } catch (e) {
    console.log(`  id=${id} ownerOf=REVERT (${(e.shortMessage || '').slice(0, 40)}) -> BURNED OK`);
  }
}
let owned = 0;
for (const id of LIVE) {
  try {
    const o = await pub.readContract({ address: POSM, abi, functionName: 'ownerOf', args: [id] });
    owned++;
    console.log(`  LIVE id=${id} owner=${o}`);
  } catch {
    console.log(`  LIVE id=${id} TIDAK DIMILIKI`);
  }
}
console.log(`live owned = ${owned}/5`);
