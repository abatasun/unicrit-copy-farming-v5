// hopbench.mjs — ukur latensi per-hop untuk call persis seperti bot + via fallback client.
import { createPublicClient, http, parseAbiItem } from 'viem';
import { CHAINS } from '/app/dist/config.js';
import { getHotWalletAddress, getPublicClient } from '/app/dist/chain/clients.js';

const posm = CHAINS[4663].v4PositionManager;
const owner = getHotWalletAddress();
const ev = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
const URLS = [
  'https://robinhood-rpc.publicnode.com',
  'https://rpc-robinhood.blockmachine.io',
  'https://robinhood.api.pocket.network',
  'https://robinhood.rpc.blxrbdn.com',
  'https://rpc.mainnet.chain.robinhood.com',
];
const bn = await getPublicClient(4663).getBlockNumber();
const FROM = bn - 10000n;

async function timeCall(label, fn) {
  const t = Date.now();
  try {
    const r = await fn();
    console.log(`  ${label}: ${Date.now() - t}ms ok=${Array.isArray(r) ? r.length : 'val'}`);
  } catch (e) {
    console.log(`  ${label}: ${Date.now() - t}ms ERR ${(e.shortMessage || e.message).slice(0, 55)}`);
  }
}

console.log('=== per-hop (call getLogs identik bot, 10k blok) ===');
for (const url of URLS) {
  const c = createPublicClient({ transport: http(url, { timeout: 8000, retryCount: 0 }) });
  await timeCall(url.replace('https://', ''), () => c.getLogs({ address: posm, event: ev, args: { to: owner }, fromBlock: FROM, toBlock: bn }));
}

console.log('=== via client bot (fallback 5 hop) — 3x ===');
const bc = getPublicClient(4663);
for (let i = 0; i < 3; i++) await timeCall(`fallback getLogs #${i + 1}`, () => bc.getLogs({ address: posm, event: ev, args: { to: owner }, fromBlock: FROM, toBlock: bn }));

console.log('=== 250k blok via client bot (2x) ===');
for (let i = 0; i < 2; i++) await timeCall(`fallback 250k #${i + 1}`, () => bc.getLogs({ address: posm, event: ev, args: { to: owner }, fromBlock: bn - 250000n, toBlock: bn }));
