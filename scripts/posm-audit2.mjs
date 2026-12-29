// posm-audit2.mjs — enumerasi penuh: NFT POSM yang benar-benar dimiliki wallet vs yang dilacak DB.
import fs from 'node:fs';
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress } from '/app/dist/chain/clients.js';
import { listOwnedV4TokenIds, filterLiveLiquidityIds, getV4Position } from '/app/dist/chain/v4.js';
import { getEmptyShells } from '/app/dist/db/index.js';

const chainId = 4663;
const owner = getHotWalletAddress();
const posm = CHAINS[chainId].v4PositionManager;
const P = (...a) => console.log(...a);

const j = JSON.parse(fs.readFileSync('/app/data/bot.json', 'utf8'));
const links = Array.isArray(j?.copy_farm?.links) ? j.copy_farm.links : [];
const db = new Map(); // numericId -> {status, protocol}
for (const l of links) {
  const m = String(l?.tokenId ?? l?.id ?? '').match(/(\d{4,})/);
  if (m) db.set(m[1], { status: l.status ?? '?', protocol: l.protocol ?? '?', sym: l.symbol ?? l.pair ?? '' });
}
const shells = getEmptyShells(chainId);
const dbOpen = [...db.entries()].filter(([, v]) => v.status === 'open').map(([k]) => k);

P('wallet        :', owner);
P('posm          :', posm);
P('db links      :', links.length, '| db status=open:', dbOpen.join(',') || '(none)');
P('empty shells  :', shells.size);

const extraIds = [...db.keys()].map((s) => BigInt(s));
const ownedRaw = await listOwnedV4TokenIds(chainId, owner, extraIds);
const owned = ownedRaw.map((x) => String(x));
P('balanceOf     :', (await (await import('/app/dist/chain/clients.js')).getPublicClient(chainId).readContract({
  address: posm, abi: (await import('/app/dist/chain/abis.js')).v4PositionManagerAbi, functionName: 'balanceOf', args: [owner],
})).toString());
P('OWNED ON-CHAIN:', owned.join(',') || '(none)');

const liveRaw = await filterLiveLiquidityIds(chainId, posm, owned.map((s) => BigInt(s)));
const live = new Set(liveRaw.map((x) => String(x)));
P('LIVE (liq>0)  :', [...live].join(',') || '(none)');

P('');
P('== PER-NFT ==');
const unaccounted = [];
for (const id of owned) {
  const d = db.get(id);
  const isLive = live.has(id);
  let info = '';
  if (isLive) {
    try {
      const p = await getV4Position(chainId, BigInt(id), { owner });
      if (p) info = `sym=${p.symbol0}/${p.symbol1} fee=${p.fee} liq=${p.liquidity} amt0=${p.amount0Human} amt1=${p.amount1Human} usd=$${p.valueUsd?.toFixed?.(2) ?? p.valueUsd} inRange=${p.inRange}`;
    } catch (e) { info = 'getV4Position err ' + (e.shortMessage || e.message).slice(0, 80); }
  }
  const known = d ? `db=${d.status}${d.sym ? '/' + d.sym : ''}` : (shells.has(id) ? 'db=shell' : 'db=UNTRACKED');
  if (!d && !shells.has(id)) unaccounted.push(id);
  P(`id=${id} live=${isLive ? 'YES' : 'no '} ${known} ${info}`);
}

P('');
P('== RINGKASAN ==');
P('owned        :', owned.length);
P('live(liq>0)  :', live.size);
P('db open      :', dbOpen.join(',') || '(none)');
P('  - db open tapi TIDAK dimiliki (stale):', dbOpen.filter((id) => !owned.includes(id)).join(',') || '(none)');
P('  - LP AKTIF tanpa DB open (ORPHAN)   :', [...live].filter((id) => db.get(id)?.status !== 'open').join(',') || '(none)');
P('  - dimiliki tapi TAK DILACAK sama sekali:', unaccounted.join(',') || '(none)');
