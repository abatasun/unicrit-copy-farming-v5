import { v4PositionManagerAbi } from '/app/dist/chain/abis.js';
import { toFunctionSelector } from 'viem';
const target = '0xaaad13f7';
const errs = (v4PositionManagerAbi || []).filter((e) => e.type === 'error');
console.log('total error di ABI:', errs.length);
for (const e of errs) {
  const sig = e.name + '(' + (e.inputs || []).map((i) => i.type).join(',') + ')';
  let sel = '?';
  try { sel = toFunctionSelector('error ' + sig); } catch {}
  console.log(sel, sig, sel === target ? '  <<< MATCH' : '');
}
