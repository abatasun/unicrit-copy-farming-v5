// posm-audit4.mjs — (A) dump field link utk id open, (B) scan sekitar anchor untuk temukan SEMUA NFT milik wallet.
import fs from 'node:fs';
import { CHAINS } from '/app/dist/config.js';
import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const chainId = 4663;
const posm = CHAINS[chainId].v4PositionManager;
const owner = getHotWalletAddress();
const ownerLc = owner.toLowerCase();
const client = getPublicClient(chainId);
const P = (...a) => console.log(...a);

const j = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
const links = Array.isArray(j?.copy_farm?.links) ? j.copy_farm.links : [];
const dbOpen = links.filter((l) => l.status === 'open');
P('=== A. FIELD LINK (open) ===');
P('jumlah open:', dbOpen.length);
P('sample open:', JSON.stringify(dbOpen[0], null, 1));
P('sample closed:', JSON.stringify(links.find((l) => l.status !== 'open'), null, 1));

const owned = new Set();
async function ownersOf(ids) {
  try {
    const res = await client.multicall({
      contracts: ids.map((id) => ({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] })),
      allowFailure: true,
    });
    for (let i = 0; i < res.length; i++) {
      const r = res[i];
      if (r && r.status === 'success' && String(r.result).toLowerCase() === ownerLc) owned.add(ids[i].toString());
    }
  } catch (e) {
    for (const id of ids) {
      try {
        const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] });
        if (String(o).toLowerCase() === ownerLc) owned.add(id.toString());
      } catch {}
    }
  }
}

const anchors = new Set([...dbOpen.map((l) => String(l.tokenId ?? '').match(/(\d{4,})/)?.[1]).filter(Boolean),
  '3539367', '3538773', '3520598', '3520547']);
P('');
P('=== B. SCAN SEKITAR ANCHOR (±300) ===');
for (const a of anchors) {
  const base = BigInt(a);
  const ids = [];
  for (let d = -300n; d <= 300n; d++) { const id = base + d; if (id > 0n) ids.push(id); }
  for (let i = 0; i < ids.length; i += 100) await ownersOf(ids.slice(i, i + 100));
  P(`anchor ${a} -> owned kumulatif: ${[...owned].join(',')} (${owned.size})`);
}

P('');
P('=== C. HASIL ===');
P('dimiliki (found):', [...owned].join(','));
for (const id of [...owned]) {
  let l = -1n;
  try { l = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [BigInt(id)] }); } catch {}
  const rec = links.find((x) => String(x.tokenId ?? '').includes(id));
  P(`id=${id} liq=${l < 0n ? 'ERR' : l.toString()} dbRecord=${rec ? rec.status : 'UNTRACKED'}`);
}
