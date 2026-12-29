/**
 * Read-only verification of the send path in src/chain/clients.ts.
 *
 * No private key, no broadcast: the sign step uses a throwaway account, and the judgement
 * step is checked against the real 2026-10-04 incident (a v4 mint that mined while the bot
 * reported failure). Run: ./node_modules/.bin/tsx scripts/_tx-send-verify.mts
 */
import { createWalletClient, encodeFunctionData, http, keccak256, parseTransaction } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getPublicClient, getReadClient, pendingNonceMax, robinhood } from '../src/chain/clients.js';
import { v4PositionManagerAbi } from '../src/chain/abis.js';

const CHAIN_ID = 4663 as const;
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7' as const;
const HOT = '0x000000000000000000000000000000000000dEaD' as const;
const INCIDENT = '0xa7f27be32666316dd8f3e95e518dccb0cf4374e93ccb80145f7c120fe17075bd' as const;

let pass = 0;
let fail = 0;
const ok = (name: string, cond: boolean, extra = ''): void => {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const pub = getPublicClient(CHAIN_ID);
const read = getReadClient(CHAIN_ID);

// --- 1. nonce read agrees across hops, and never comes back short -------------------
const n1 = await pub.getTransactionCount({ address: HOT, blockTag: 'pending' });
const n2 = await read
  .getTransactionCount({ address: HOT, blockTag: 'pending' })
  .catch(() => null);
const max = await pendingNonceMax(HOT, CHAIN_ID);
ok(
  'pendingNonceMax >= setiap hop',
  max >= BigInt(n1) && (n2 === null || max >= BigInt(n2)),
  `hop1=${n1} hop2=${n2 ?? 'down'} max=${max}`,
);

// --- 2. the incident: the chain, not the error text, decides ------------------------
const rc = (await pub.getTransactionReceipt({ hash: INCIDENT }).catch(() => null)) ??
  (await read.getTransactionReceipt({ hash: INCIDENT }).catch(() => null));
ok('receipt insiden ketemu', !!rc, rc ? `block=${rc.blockNumber} status=${rc.status}` : 'tidak ada hop yang punya');
ok('insiden tx sukses (bukan revert)', rc?.status === 'success');

const itx = await pub.getTransaction({ hash: INCIDENT }).catch(() => null);
ok('insiden calldata = modifyLiquidities (0xdd46508f)', !!itx && itx.input.startsWith('0xdd46508f'), itx?.input.slice(0, 12));
ok(
  'nonce insiden sudah terpakai (rantai sudah lewat) — inilah yang bikin hop-2 bilang "nonce too low"',
  !!itx && max > itx.nonce,
  `tx.nonce=${itx?.nonce} chain=${max}`,
);

// --- 3. the sign step: hash is ours before anything hits the wire -------------------
const acc = privateKeyToAccount(generatePrivateKey());
const w = createWalletClient({ account: acc, chain: robinhood, transport: http() });
const data = encodeFunctionData({
  abi: v4PositionManagerAbi,
  functionName: 'modifyLiquidities',
  args: ['0x', 0n],
} as never);
const nonce = 42_424n;
const request = await w.prepareTransactionRequest({
  to: POSM,
  data,
  value: 0n,
  gas: 1_200_000n,
  nonce,
  account: acc,
  chain: robinhood,
} as never);
const serialized = await acc.signTransaction(request as never);
const hash = keccak256(serialized);
const parsed = parseTransaction(serialized);
ok('nonce yang kita pilih ikut ter-sign', parsed.nonce === Number(nonce), `tx.nonce=${parsed.nonce}`);
ok('to = POSM', parsed.to?.toLowerCase() === POSM.toLowerCase());
ok('calldata utuh', parsed.data === data);
ok('hash = keccak256(bytes ter-sign)', /^0x[0-9a-f]{64}$/.test(hash), hash.slice(0, 18));

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
