// posm-audit7.mjs — enumerasi definitif via Transfer logs (Transfer(to=wallet)), chunked, pakai client bot (rpc fallback).
import fs from 'node:fs';
import { parseAbiItem } from 'viem';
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
const earliest = Math.min(...links.map((l) => l.openedAt ?? Infinity).filter((x) => Number.isFinite(x)));

const latestBlk = await client.getBlockNumber();
const latestTs = (await client.getBlock({ blockNumber: latestBlk })).timestamp;
P('latest block:', latestBlk.toString(), 'ts', new Date(Number(latestTs) * 1000).toISOString());
P('earliest link openedAt:', new Date(earliest).toISOString());

// binary search blok utk timestamp earliest
let lo = latestBlk - 20000000n > 0n ? latestBlk - 20000000n : 0n, hi = latestBlk;
while (lo < hi) {
  const mid = (lo + hi) / 2n;
  const ts = (await client.getBlock({ blockNumber: mid })).timestamp;
  if (Number(ts) * 1000 < earliest - 60000) lo = mid + 1n; else hi = mid;
}
const startBlk = lo;
P('start block (earliest -1min):', startBlk.toString(), '→ span', (latestBlk - startBlk).toString(), 'blok');

const ev = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
const found = new Set();
let chunkSize = 50000n;
for (let from = startBlk; from <= latestBlk;) {
  const to = from + chunkSize - 1n > latestBlk ? latestBlk : from + chunkSize - 1n;
  try {
    const logs = await client.getLogs({ address: posm, event: ev, args: { to: owner }, fromBlock: from, toBlock: to });
    for (const l of logs) found.add(l.args.tokenId.toString());
  } catch (e) {
    if (chunkSize > 5000n) { chunkSize = chunkSize / 5n; P('  perkecil chunk →', chunkSize.toString()); continue; }
    P('  err', from.toString(), (e.shortMessage || e.message).slice(0, 70));
  }
  from = to + 1n;
}
P('kandidat dari logs:', found.size, [...found].join(','));

// verifikasi kepemilikan sekarang
const owned = new Set();
const cand = [...found].map(BigInt);
for (let i = 0; i < cand.length; i += 100) {
  const slice = cand.slice(i, i + 100);
  try {
    const res = await client.multicall({ contracts: slice.map((id) => ({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] })), allowFailure: true });
    for (let k = 0; k < res.length; k++) { const r = res[k]; if (r && r.status === 'success' && String(r.result).toLowerCase() === ownerLc) owned.add(slice[k].toString()); }
  } catch {
    for (const id of slice) { try { const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] }); if (String(o).toLowerCase() === ownerLc) owned.add(id.toString()); } catch {} }
  }
}

const bal = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'balanceOf', args: [owner] });
P('');
P('balanceOf:', bal.toString(), '| owned terverifikasi:', owned.size);
P('listTracked(open):', listTrackedTokenIds(chainId, 'open').map(String).join(',') || '(none)');
const live = [];
P('');
P('== NFT MILIK WALLET ==');
for (const id of [...owned].sort((a, b) => Number(b) - Number(a))) {
  let l = -1n;
  try { l = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [BigInt(id)] }); } catch {}
  if (l > 0n) live.push(id);
  const d = ownLinks.get(id);
  P(`id=${id} liq=${l < 0n ? 'ERR' : l.toString()} dbLink=${d ? d.status + ' (' + d.id + ')' : 'UNTRACKED'}`);
}
P('');
P('== RINGKASAN ==');
P('LP aktif (liq>0):', live.join(',') || '(none)');
P('ORPHAN (liq>0, tak open di DB):', live.filter((id) => ownLinks.get(id)?.status !== 'open').join(',') || '(none)');
P('UNTRACKED total (milik wallet, tak ada di DB):', [...owned].filter((id) => !ownLinks.has(id)).join(',') || '(none)');
