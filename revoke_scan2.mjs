// Cek risiko swap manual user: saldo tiap token di hot wallet + allowance ke
// router Uniswap UI (UR/UR-v4/V3/V2/SR02/PCS) + Permit2. Fokus: token yang MASIH ada saldonya.
import { createPublicClient, http, erc20Abi, getAddress, decodeFunctionResult, encodeFunctionData } from 'viem';
import { readFileSync } from 'node:fs';

const WALLET = '0x000000000000000000000000000000000000dEaD';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const AGG_ABI = [{
  name: 'aggregate3', type: 'function', stateMutability: 'payable',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
}];

const ROUTERS = [
  ['0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD', 'UniversalRouter (UI)'],
  ['0x66a9893cC07d91D95644AEDD05D03f95e1dBA8Af', 'UniversalRouter v4'],
  ['0xE592427A0AEce92De3Edee1F18E0157C05861564', 'SwapRouter v3'],
  ['0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', 'Router v2'],
  ['0x6fF5693b99212Da76ad316178A184AB56D299b43', 'SwapRouter02'],
  ['0x13f4EA83D0bd40E75C8222255bc855a974568Dd4', 'PancakeSmartRouter'],
  ['0x000000000022D473030F116dDEE9F6B43aC78BA3', 'Permit2'],
];

const bot = JSON.parse(readFileSync('/app/data/bot.json', 'utf8'));
const tokens = new Set();
for (const p of bot.positions) for (const k of ['token0', 'token1']) if (p[k] && p[k] !== '0x0000000000000000000000000000000000000000') tokens.add(p[k]);
for (const l of bot.ledger) if (l.token_address && l.token_address !== '0x0000000000000000000000000000000000000000') tokens.add(l.token_address);
tokens.add('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const TOKENS = [...tokens].map(a => getAddress(a));
console.error('tokens:', TOKENS.length);

const client = createPublicClient({ transport: http('https://robinhood.drpc.org', { timeout: 30000 }) });
const CHUNK = 300;

// 1) saldo per token (asosiasi benar)
const balances = {};
const bcalls = TOKENS.map(t => ({ target: t, callData: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [WALLET] }), token: t }));
for (let i = 0; i < bcalls.length; i += CHUNK) {
  const ch = bcalls.slice(i, i + CHUNK);
  const res = await client.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  res.forEach((r, j) => { if (r.success && r.returnData.length >= 66) { const b = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: r.returnData }); if (b > 0n) balances[ch[j].token] = b.toString(); } });
}
const balTokens = Object.keys(balances);
console.error('token dengan saldo>0:', balTokens.length);

// 2) allowance token-ber saldo x router (erc20 langsung)
const out = [];
const acalls = [];
for (const t of balTokens) for (const [sp, label] of ROUTERS) acalls.push({ target: t, callData: encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [WALLET, getAddress(sp)] }), token: t, label });
for (let i = 0; i < acalls.length; i += CHUNK) {
  const ch = acalls.slice(i, i + CHUNK);
  const res = await client.readContract({ address: MULTICALL3, abi: AGG_ABI, functionName: 'aggregate3', args: [ch.map(c => ({ target: c.target, allowFailure: true, callData: c.callData }))] });
  res.forEach((r, j) => { if (r.success && r.returnData.length >= 66) { const a = decodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', data: r.returnData }); if (a > 0n) out.push({ token: ch[j].token, spender: ch[j].label, amount: a.toString(), balance: balances[ch[j].token] }); } });
}
console.log(JSON.stringify({ balTokens, approvals: out }, null, 1));
