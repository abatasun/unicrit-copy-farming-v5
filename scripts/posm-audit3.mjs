// posm-audit3.mjs — enumerasi langsung: ownerOf per-id pakai client bot sendiri.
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
    return 'multicall';
  } catch (e) {
    P('  multicall err:', (e.shortMessage || e.message).slice(0, 80), '-> per-id');
    for (const id of ids) {
      try {
        const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [id] });
        if (String(o).toLowerCase() === ownerLc) owned.add(id.toString());
      } catch {}
    }
    return 'per-id';
  }
}

async function liqOf(id) {
  try { return await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [id] }); }
  catch (e) { return -1n; }
}

const bal = Number(await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'balanceOf', args: [owner] }));
let nextId = 0n;
try { nextId = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'nextTokenId' }); } catch (e) { P('nextTokenId err', e.message.slice(0, 60)); }
P('wallet    :', owner);
P('balanceOf :', bal, '| nextTokenId:', nextId.toString());

// window mundur dari nextTokenId-1
const WINDOW = 20000n, CHUNK = 100n;
let scanned = 0n;
for (let hi = nextId - 1n; hi > 0n && BigInt(owned.size) < BigInt(bal) && scanned < WINDOW; hi -= CHUNK, scanned += CHUNK) {
  const lo = hi - CHUNK + 1n > 0n ? hi - CHUNK + 1n : 0n;
  const ids = [];
  for (let id = hi; id >= lo; id--) ids.push(id);
  await ownersOf(ids);
  if (scanned % 2000n === 0n) P(`  scanned=${scanned} found=${owned.size}`);
}
P('scanned   :', scanned.toString(), '| found:', owned.size);

// id dari DB (bisa di luar window)
const j = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
const links = Array.isArray(j?.copy_farm?.links) ? j.copy_farm.links : [];
const db = new Map();
for (const l of links) {
  const m = String(l?.tokenId ?? l?.id ?? '').match(/(\d{4,})/);
  if (m) db.set(m[1], { status: l.status ?? '?', sym: l.symbol ?? l.pair ?? l.dex ?? '' });
}
const outside = [...db.keys()].filter((id) => !owned.has(id));
P('db links  :', links.length, '| dicek ownerOf:', outside.length);
for (let i = 0; i < outside.length; i += 100) await ownersOf(outside.slice(i, i + 100).map((s) => BigInt(s)));

P('');
P('== DIMILIKI WALLET (on-chain) ==');
const live = [];
for (const id of [...owned]) {
  const l = await liqOf(BigInt(id));
  if (l > 0n) live.push(id);
  const d = db.get(id);
  P(`id=${id} liq=${l < 0n ? 'ERR' : l.toString()} db=${d ? d.status : 'UNTRACKED'}`);
}

P('');
P('== RINGKASAN ==');
const dbOpen = [...db.entries()].filter(([, v]) => v.status === 'open').map(([k]) => k);
P('dimiliki wallet  :', [...owned].join(',') || '(none)');
P('LP aktif (liq>0) :', live.join(',') || '(none)');
P('db open          :', dbOpen.join(',') || '(none)');
P('ORPHAN LP (liq>0 & db!=open)      :', live.filter((id) => db.get(id)?.status !== 'open').join(',') || '(none)');
P('STALE db open (open tapi tak dimiliki):', dbOpen.filter((id) => !owned.has(id)).join(',') || '(none)');
