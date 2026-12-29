// posm-scan-host.mjs — enumerasi NFT POSM milik hot wallet, DIJALANKAN DARI HOST (tanpa docker).
// Jalur host-direct: lebih cepat dari hop container/VPN. Tidak mengubah config/aturan bot.
import { createPublicClient, http, parseAbiItem } from 'viem';

const RPCS = [
  'https://rpc.mainnet.chain.robinhood.com/',
  'https://robinhood-rpc.publicnode.com',
];
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const ownerRaw = '0xCCE921455F07b3C655d75B2db4A5a681ECbAb1B2';
const owner = ownerRaw.toLowerCase();

const evIn = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
const ownerOfAbi = [{ type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ type: 'address' }] }];

async function withClient(fn) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const c = createPublicClient({ transport: http(url, { timeout: 30000, retryCount: 2 }) });
      return await fn(c, url);
    } catch (e) {
      lastErr = e;
      console.log(`  ! rpc fail ${url}: ${(e.shortMessage || e.message).slice(0, 80)}`);
    }
  }
  throw lastErr;
}

const latest = await withClient((c) => c.getBlockNumber());
console.log(`# latest=${latest} owner=${owner}`);
console.log(`# start ${new Date().toISOString()}`);

const START = 40000000n;
const STEP = 100000n;
const received = new Map(); // id -> block
let ok = 0, fail = 0, chunks = 0;
const total = Number((latest - START) / STEP) + 1;

for (let from = START; from <= latest; from += STEP) {
  const to = from + STEP - 1n > latest ? latest : from + STEP - 1n;
  chunks++;
  try {
    const logs = await withClient((c) => c.getLogs({ address: POSM, event: evIn, args: { to: owner }, fromBlock: from, toBlock: to }));
    if (logs.length) {
      for (const l of logs) received.set(l.args.tokenId.toString(), l.blockNumber?.toString?.() ?? '');
      console.log(`HIT chunk ${from}-${to}: [${logs.map((l) => l.args.tokenId).join(',')}] total=${received.size}`);
    }
    ok++;
  } catch (e) {
    fail++;
    console.log(`ERR chunk ${from}-${to}: ${(e.shortMessage || e.message).slice(0, 70)}`);
  }
  if (chunks % 10 === 0) console.log(`  .. ${chunks}/${total} chunks ok=${ok} fail=${fail} hits=${received.size} ${new Date().toISOString().slice(11, 19)}`);
  await new Promise((r) => setTimeout(r, 120));
}

console.log(`# scan selesai ok=${ok} fail=${fail} kandidat=${received.size}`);
const owned = [];
for (const id of received.keys()) {
  try {
    const o = await withClient((c) => c.readContract({ address: POSM, abi: ownerOfAbi, functionName: 'ownerOf', args: [BigInt(id)] }));
    if (o.toLowerCase() === owner) owned.push(id);
  } catch {}
}
const sortAsc = (a, b) => Number(BigInt(a) - BigInt(b));
console.log('OWNED_IDS=' + owned.sort(sortAsc).join(','));
console.log('UNOWNED_RECEIVED=' + [...received.keys()].filter((x) => !owned.includes(x)).sort(sortAsc).join(','));
console.log(`# done ${new Date().toISOString()}`);
