// posm-audit6.mjs — audit ringan: A) cek ourTokenIds dari DB, B) window nextTokenId 5000. Tanpa scan besar.
import fs from 'node:fs';
import { CHAINS } from '/app/dist/config.js';
import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';
import { listTrackedTokenIds } from '/app/dist/db/index.js';

const chainId = 4663;
const posm = CHAINS[chainId].v4PositionManager;
const owner = getHotWalletAddress();
const ownerLc = owner.toLowerCase();
const client = getPublicClient(chainId);
const P = (...a) => console.log(...a);

const j = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
const links = Array.isArray(j?.copy_farm?.links) ? j.copy_farm.links : [];
const ownLinks = new Map();
for (const l of links) for (const oid of (l.ourTokenIds ?? [])) if (!ownLinks.has(String(oid))) ownLinks.set(String(oid), { status: l.status, id: l.id });
P('links:', links.length, '| ourTokenIds unik:', ownLinks.size);
P('ourTokenIds status=open:', [...ownLinks].filter(([, v]) => v.status === 'open').map(([k]) => k).join(',') || '(none)');
P('listTracked(open):', listTrackedTokenIds(chainId, 'open').map(String).join(',') || '(none)');

const owned = new Set();
async function ownersOf(ids) {
  try {
    const res = await client.multicall({
      contracts: ids.map((id) => ({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] })),
      allowFailure: true,
    });
    for (let i = 0; i < res.length; i++) { const r = res[i]; if (r && r.status === 'success' && String(r.result).toLowerCase() === ownerLc) owned.add(ids[i].toString()); }
  } catch {
    for (const id of ids) { try { const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] }); if (String(o).toLowerCase() === ownerLc) owned.add(id.toString()); } catch {} }
  }
}

// A) semua ourTokenIds
const A = [...ownLinks.keys()].map(BigInt);
P('A) cek', A.length, 'ourTokenIds...');
for (let i = 0; i < A.length; i += 100) await ownersOf(A.slice(i, i + 100));
P('   owned dari A:', owned.size);

// B) window nextTokenId
const nextId = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'nextTokenId' });
P('B) window 5000 dari nextTokenId', nextId.toString());
for (let hi = nextId - 1n; hi > nextId - 5000n && hi > 0n; hi -= 100n) {
  const ids = []; for (let id = hi; id > hi - 100n && id > 0n; id--) ids.push(id);
  await ownersOf(ids);
}

const bal = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'balanceOf', args: [owner] });
P('balanceOf:', bal.toString(), '| owned ditemukan:', owned.size);

P('');
P('== NFT MILIK WALLET ==');
const live = [];
for (const id of [...owned].sort((a, b) => Number(b) - Number(a))) {
  let l = -1n;
  try { l = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [BigInt(id)] }); } catch {}
  if (l > 0n) live.push(id);
  const d = ownLinks.get(id);
  P(`id=${id} liq=${l < 0n ? 'ERR' : l.toString()} dbLink=${d ? d.status + ' (' + d.id + ')' : 'UNTRACKED'}`);
}

const trackedOpen = [...ownLinks].filter(([, v]) => v.status === 'open').map(([k]) => k);
P('');
P('== RINGKASAN ==');
P('LP aktif (liq>0):', live.join(',') || '(none)');
P('dilacak open   :', trackedOpen.join(',') || '(none)');
P('ORPHAN (liq>0 tapi tak open di DB):', live.filter((id) => ownLinks.get(id)?.status !== 'open').join(',') || '(none)');
P('STALE (open di DB tapi liq=0/tak dimiliki):', trackedOpen.filter((id) => !live.includes(id)).join(',') || '(none)');
