// Scan allowance 135 token riwayat Unicrit (RH 4663) x spender dikenal + saldo.
// Karena allowa = eth_call murah, pakai Multicall3 0xcA11bde05977b3631167028862bE2a173976CA11.
import { createPublicClient, http, erc20Abi, getAddress, decodeFunctionResult, encodeFunctionData } from 'viem';
import { readFileSync } from 'node:fs';

const WALLET = '0x000000000000000000000000000000000000dEaD';
const RPCS = ['https://robinhood.drpc.org', 'https://robinhood-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_KEY ?? 'ALCHEMY_KEY_REQUIRED'}'];
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const AGG_ABI = [{
  name: 'aggregate3', type: 'function', stateMutability: 'payable',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
}];
const BAL_ABI = [{ name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }];

const SPENDERS = [
  ['0x000000000022D473030F116dDEE9F6B43aC78BA3', 'Permit2'],
  ['0x6fF5693b99212Da76ad316178A184AB56D299b43', 'SwapRouter02'],
  ['0xb53127684a568b3173ae13b9f8a6016e243e63b6', 'NPM v3'],
  ['0x58daec3116aae6d93017baaea7749052e8a04fa7', 'v4 POSM'],
  ['0xb92fe925dc43a0ecde6c8b1a2709c170ec4fff4f', 'Relay Router'],
  ['0xccc88a9d1b4ed6b0eaba998850414b24f1c315be', 'Relay ApprovalProxy'],
  ['0x10D8b8DaA26d307489803e10477De69C0492B610', 'Across Swap'],
  ['0xf70da97812cb96acdf810712aa562db8dfa3dbef', 'Relay Solver 1'],
  ['0xa67d7eb4dc68fa6ce8e34ef8cadaf075b9893fbb', 'Relay Solver 2'],
  ['0x56c262027e0de4aea31d2489529cb25d23e58a8b', 'Relay Solver 3'],
  ['0xabb2acd3be814a80e502575d6c1dc5f789e9cd10', 'Relay Solver 4'],
  ['0xada5bb90d0de0bd1b6f3938708f49295a8d1f7cb', 'Relay Solver 5'],
];

const bot = JSON.parse(readFileSync('/app/data/bot.json', 'utf8'));
const tokens = new Set();
for (const p of bot.positions) for (const k of ['token0', 'token1']) if (p[k] && p[k] !== '0x0000000000000000000000000000000000000000') tokens.add(p[k]);
for (const l of bot.ledger) if (l.token_address && l.token_address !== '0x0000000000000000000000000000000000000000') tokens.add(l.token_address);
tokens.add('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const TOKENS = [...tokens].map(a => getAddress(a));
console.error('tokens:', TOKENS.length);

const client = createPublicClient({ transport: http(RPCS[0], { timeout: 30000 }) });
const calls = [];
for (const t of TOKENS) for (const [sp] of SPENDERS) {
  calls.push({ target: t, allowFailure: true, callData: encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [WALLET, sp] }), token: t, sp });
}
const CHUNK = 300;
const results = [];
for (let i = 0; i < calls.length; i += CHUNK) {
  const ch = calls.slice(i, i + CHUNK);
  let res;
  try {
    res = await client.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  } catch (e) {
    console.error('chunk fail, retry alchemy');
    const c2 = createPublicClient({ transport: http(RPCS[1], { timeout: 30000 }) });
    res = await c2.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  }
  res.forEach((r, j) => {
    const c = ch[j];
    if (r.success && r.returnData.length >= 66) {
      const amt = decodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', data: r.returnData });
      if (amt > 0n) results.push({ token: c.token, spenderIdx: SPENDERS.findIndex(s => s[0] === c.sp), spender: SPENDERS.find(s => s[0] === c.sp)[1], amount: amt.toString() });
    }
  });
  console.error(`chunk ${i / CHUNK + 1}/${Math.ceil(calls.length / CHUNK)} ok, findings so far ${results.length}`);
}
// Permit2→POSM per token (bukan bagian aggregate, panggil langsung, biasanya cuma yang dipakai mint)
const PERMIT2_ABI = [{ name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] }];
const POSM = '0x58daec3116aae6d93017baaea7749052e8a04fa7';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const p2calls = TOKENS.map(t => ({ target: PERMIT2, allowFailure: true, callData: encodeFunctionData({ abi: PERMIT2_ABI, functionName: 'allowance', args: [WALLET, t, POSM] }), token: t }));
for (let i = 0; i < p2calls.length; i += CHUNK) {
  const ch = p2calls.slice(i, i + CHUNK);
  const res = await client.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  res.forEach((r, j) => {
    if (r.success && r.returnData.length >= 66) {
      const [amt, exp] = decodeFunctionResult({ abi: PERMIT2_ABI, functionName: 'allowance', data: r.returnData });
      if (amt > 0n && Number(exp) > Math.floor(Date.now() / 1000)) results.push({ token: ch[j].token, spender: 'Permit2→v4 POSM', amount: amt.toString(), expiry: Number(exp) });
    }
  });
}
// saldo tiap token (untuk prioritaskan)
const bres = [];
const bcalls = TOKENS.map(t => ({ target: t, allowFailure: true, callData: encodeFunctionData({ abi: BAL_ABI, functionName: 'balanceOf', args: [WALLET] }) }));
for (let i = 0; i < bcalls.length; i += CHUNK) {
  const ch = bcalls.slice(i, i + CHUNK);
  const res = await client.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  res.forEach((r, j) => { if (r.success && r.returnData.length >= 66) { const b = decodeFunctionResult({ abi: BAL_ABI, functionName: 'balanceOf', data: r.returnData }); if (b > 0n) bres.push({ token: ch[j].token, balance: b.toString() }); } });
}
console.log(JSON.stringify({ findings: results, balances: bres }, null, 1));
