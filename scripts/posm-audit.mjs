// posm-audit.mjs — audit NFT POSM yang dimiliki hot wallet vs yang dilacak bot.
// Jalan DI DALAM container: docker cp lalu `node /app/posm-audit.mjs`
import { createPublicClient, http, parseAbiItem } from 'viem';
import fs from 'node:fs';
import { CHAINS } from '/app/dist/config.js';
import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';
import { getHotWalletAddress } from '/app/dist/chain/clients.js';

const chainId = 4663;
const posm = CHAINS[chainId].v4PositionManager;
const me = getHotWalletAddress();
const rpc = (process.env.RPC_4663 || '').split(',')[0]?.trim() || CHAINS[chainId].defaultRpc;
const client = createPublicClient({ transport: http(rpc, { timeout: 30000, retryCount: 2 }) });

const out = [];
const p = (...a) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '); out.push(s); console.log(s); };

p('RPC      :', rpc);
p('POSM     :', posm);
p('WALLET   :', me);

const latest = await client.getBlockNumber();
p('block    :', latest.toString());

const bal = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'balanceOf', args: [me] });
p('balanceOf:', bal.toString());

// 1) coba enumerable
let ids = [];
try {
  for (let i = 0n; i < bal; i++) {
    const id = await client.readContract({
      address: posm, abi: v4PositionManagerAbi, functionName: 'tokenOfOwnerByIndex', args: [me, i],
    });
    ids.push(id);
  }
  p('ENUMERABLE OK ids=', ids.map(String).join(','));
} catch (e) {
  p('enumerable gagal:', e.shortMessage || e.message);
}

// 2) fallback: Transfer logs ke wallet
if (ids.length === 0) {
  const ev = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
  const padded = '0x' + me.toLowerCase().replace('0x', '').padStart(64, '0');
  const step = 250000n;
  let to = latest;
  const seen = new Set();
  for (let i = 0; i < 60 && BigInt(ids.length) < bal; i++) {
    const from = to - step + 1n > 0n ? to - step + 1n : 0n;
    try {
      const logs = await client.getLogs({ address: posm, event: ev, args: { to: me }, fromBlock: from, toBlock: to });
      for (const l of logs) seen.add(l.args.tokenId.toString());
    } catch (e) { p('  logs err', from.toString(), (e.shortMessage || e.message).slice(0, 80)); }
    to = from - 1n;
    if (to <= 0n) break;
  }
  p('logs: kandidat masuk =', [...seen].join(','));
  // filter kepemilikan sekarang
  for (const s of seen) {
    try {
      const o = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'ownerOf', args: [BigInt(s)] });
      if (o.toLowerCase() === me.toLowerCase()) ids.push(BigInt(s));
    } catch {}
  }
}

p('--- ON-CHAIN OWNED IDS:', ids.map(String).join(',') || '(none)');

for (const id of ids) {
  let liq = null, liqErr = '';
  try { liq = await client.readContract({ address: posm, abi: v4PositionManagerAbi, functionName: 'getPositionLiquidity', args: [id] }); }
  catch (e) { liqErr = (e.shortMessage || e.message).slice(0, 100); }
  p(`id=${id} liquidity=${liq === null ? 'ERR:' + liqErr : liq.toString()}`);
}

// 3) yang dilacak bot
try {
  const raw = fs.readFileSync('/app/data/bot.json', 'utf8');
  const j = JSON.parse(raw);
  p('--- bot.json top keys:', Object.keys(j).join(','));
  const tracked = new Set();
  const scan = (node, path) => {
    if (Array.isArray(node)) node.forEach((v, i) => scan(v, `${path}[${i}]`));
    else if (node && typeof node === 'object') {
      const idv = node.tokenId ?? node.token_id ?? node.nftId ?? node.id;
      const hasProto = node.protocol || node.dex || node.chainId !== undefined || node.liquidity !== undefined || node.status;
      if (idv !== undefined && hasProto) tracked.add(`${idv}|${node.protocol ?? '?'}|${node.status ?? '?'}|${path.split('[')[0]}`);
      for (const [k, v] of Object.entries(node)) scan(v, `${path}.${k}`);
    }
  };
  for (const [k, v] of Object.entries(j)) scan(v, k);
  p('--- DB tracked (id|proto|status|bucket):');
  for (const t of [...tracked].sort()) p('   ', t);
} catch (e) { p('bot.json err', e.message); }
