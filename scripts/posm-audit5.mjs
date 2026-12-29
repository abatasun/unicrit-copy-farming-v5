// posm-audit5.mjs — audit final: bandingkan NFT yang DIMILIKI wallet vs yang dilacak bot (ourTokenIds).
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
const ownLinks = new Map(); // ourId -> {status, target, id}
for (const l of links) {
  for (const oid of (l.ourTokenIds ?? [])) {
    if (!ownLinks.has(String(oid))) ownLinks.set(String(oid), { status: l.status, id: l.id, target: String(l.target).slice(0, 10) });
  }
}
P('links total     :', links.length);
P('ourTokenIds(all):', ownLinks.size);
P('ourTokenIds status=open:', [...ownLinks].filter(([, v]) => v.status === 'open').map(([k]) => k).join(',') || '(none)');
P('listTrackedTokenIds(open):', listTrackedTokenIds(chainId, 'open').map(String).join(',') || '(none)');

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
  } catch {
    for (const id of ids) {
      try {
        const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] });
        if (String(o).toLowerCase() === ownerLc) owned.add(id.toString());
      } catch {}
    }
  }
}

// scan sekitar semua ourTokenIds + nextTokenId window
const anchors = [...ownLinks.keys()].map(BigInt);
for (const a of anchors) {
  const ids = [];
  for (let d = -200n; d <= 200n; d++) { const id = a + d; if (id > 0n) ids.push(id); }
  for (let i = 0; i < ids.length; i += 100) await ownersOf(ids.slice(i, i + 100));
}
const nextId = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'nextTokenId' });
for (let hi = nextId - 1n; hi > nextId - 5000n && hi > 0n; hi -= 100n) {
  const ids = [];
  for (let id = hi; id > hi - 100n && id > 0n; id--) ids.push(id);
  await ownersOf(ids);
}

const bal = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'balanceOf', args: [owner] });
P('balanceOf       :', bal.toString());
P('dimiliki (scan) :', owned.size);

P('');
P('== SEMUA NFT MILIK WALLET ==');
const live = [];
for (const id of [...owned].sort((a, b) => Number(b) - Number(a))) {
  let l = -1n;
  try { l = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [BigInt(id)] }); } catch {}
  if (l > 0n) live.push(id);
  const d = ownLinks.get(id);
  P(`id=${id} liq=${l < 0n ? 'ERR' : l.toString()} dbLink=${d ? `${d.status} (${d.id})` : 'UNTRACKED'}`);
}

P('');
P('== RINGKASAN ==');
const trackedOpen = [...ownLinks].filter(([, v]) => v.status === 'open').map(([k]) => k);
P('LP aktif (liq>0):', live.join(','));
P('bot lacak open  :', trackedOpen.join(',') || '(none)');
P('ORPHAN (liq>0 tapi tak dilacak open):', live.filter((id) => ownLinks.get(id)?.status !== 'open').join(',') || '(none)');
P('STALE (dilacak open tapi liq=0 / tak dimiliki):', trackedOpen.filter((id) => !live.includes(id)).join(',') || '(none)');
