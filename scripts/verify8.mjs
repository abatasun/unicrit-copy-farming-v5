// verify8.mjs — tabel final: 8 NFT milik wallet (ownerOf + liquidity). Dijalankan dari HOST.
import { createPublicClient, http } from 'viem';

const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const owner = '0xcce921455f07b3c655d75b2db4a5a681ecbab1b2';
const IDS = ['1811726', '2266939', '2320516', '3036722', '3520547', '3520598', '3538773', '3539367'];
const abi = [
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getPositionLiquidity', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'uint128' }] },
];

const client = createPublicClient({ transport: http('https://rpc.mainnet.chain.robinhood.com/', { timeout: 20000, retryCount: 1 }) });
console.log('latest:', (await client.getBlockNumber()).toString());
console.log('id          owner_match  liquidity(wei)');
let live = 0, empty = 0, notOurs = 0;
for (const id of IDS) {
  const out = [id.padEnd(11)];
  try {
    const o = await client.readContract({ address: POSM, abi, functionName: 'ownerOf', args: [BigInt(id)] });
    const mine = o.toLowerCase() === owner;
    out.push(mine ? 'YES        ' : 'NO         ');
    if (!mine) notOurs++;
    else {
      const l = await client.readContract({ address: POSM, abi, functionName: 'getPositionLiquidity', args: [BigInt(id)] });
      out.push(l.toString());
      l > 0n ? live++ : empty++;
    }
  } catch (e) {
    out.push('ERR ' + (e.shortMessage || e.message).slice(0, 30));
  }
  console.log(out.join(' '));
}
console.log(`\nTOTAL dimiliki=${live + empty} | live(liq>0)=${live} | kosong(liq=0)=${empty} | bukan milik kita=${notOurs}`);
