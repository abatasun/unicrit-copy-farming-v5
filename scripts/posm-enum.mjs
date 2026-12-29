// posm-enum.mjs — enumerasi instan: balanceOf + tokenOfOwnerByIndex (ERC721Enumerable).
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const client = getPublicClient(4663);
const posm = CHAINS[4663].v4PositionManager;
const owner = getHotWalletAddress();

const abi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'tokenOfOwnerByIndex', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'index', type: 'uint256' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'address' }] },
];

console.log('posm:', posm, 'owner:', owner);
const bal = await client.readContract({ address: posm, abi, functionName: 'balanceOf', args: [owner] });
console.log('balanceOf =', bal.toString());
const ids = [];
for (let i = 0n; i < bal; i++) {
  try {
    const id = await client.readContract({ address: posm, abi, functionName: 'tokenOfOwnerByIndex', args: [owner, i] });
    ids.push(id.toString());
    console.log(`  [${i}] id=${id}`);
  } catch (e) {
    console.log(`  [${i}] ERR ${(e.shortMessage || e.message).slice(0, 80)}`);
  }
}
console.log('IDS=' + ids.join(','));
