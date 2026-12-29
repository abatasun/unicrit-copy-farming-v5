import { toFunctionSelector } from 'viem';
const TARGET = '0xb3938887';
const KEYT = ['(address,address,uint24,int24,address)'];
const KEYFLAT = ['address', 'address', 'uint24', 'int24', 'address'];
const NAMES = ['addLiquidity', 'addLiquiditySingleSided', 'addLiquidityV4', 'mint', 'mintPosition',
  'addLiquidityToPool', 'provideLiquidity', 'openPosition', 'createPosition', 'addLiq', 'zapIn',
  'addLiquidityETH', 'addLiquidityNative', 'addLiquiditySingle', 'newPosition', 'supplyLiquidity',
  'addLiquidityToV4Pool', 'addLiquidityPermit2', 'addLiquidityByKey', 'addLiquidityExact',
  'depositLiquidity', 'addPosition', 'mintV4', 'mintNewPosition', 'addLiquiditySelf', 'liquidityAdd'];
const ELEM = ['uint256', 'uint128', 'uint24', 'int256', 'int24', 'address', 'bool'];
const hits = [];
const seen = new Set();
function trySig(sig) {
  if (seen.has(sig)) return; seen.add(sig);
  try { if (toFunctionSelector(sig) === TARGET) hits.push(sig); } catch (e) { }
}
// tail length 3..6, elemen dari ELEM (uint256/address dominan), plus bentuk struct-ish
const gen = (len, cur = []) => {
  if (cur.length === len) { return [cur.slice()]; }
  const out = [];
  for (const e of ELEM) out.push(...gen(len, [...cur, e]));
  return out;
};
let n = 0;
for (const len of [3, 4, 5, 6]) {
  if (len >= 6) { // 6 -> batasi kombinasi supaya tidak ledakan
    // hanya pola yang masuk akal (semua uint256 + address)
    const small = ['uint256', 'address'];
    const g = (l, cur = []) => l === 0 ? [cur] : small.flatMap(e => g(l - 1, [...cur, e]));
    for (const tail of g(len)) { for (const name of NAMES) { trySig(name + '(' + [...KEYT, ...tail].join(',') + ')'); trySig(name + '(' + [...KEYFLAT, ...tail].join(',') + ')'); n++; } }
    continue;
  }
  for (const tail of gen(len)) {
    for (const name of NAMES) {
      trySig(name + '(' + [...KEYT, ...tail].join(',') + ')');
      trySig(name + '(' + [...KEYFLAT, ...tail].join(',') + ')');
      n++;
    }
  }
}
console.log('kombinasi diuji:', n, '| unik:', seen.size);
console.log(hits.length ? 'MATCH:\n' + hits.join('\n') : 'TIDAK ADA MATCH di ruang pencarian ini');
// sekalian: fungsi lain yang berguna di router (view / whitelist)
const extra = ['weth()', 'permit2()', 'universalRouter()', 'poolManager()', 'positionManager()', 'owner()',
  'isWhitelisted(address)', 'whitelist(address)', 'allowed(address)', 'poolId((address,address,uint24,int24,address))',
  'getPoolId((address,address,uint24,int24,address))', 'getPoolKey(address,address,uint24,int24,address)'];
console.log('\nsig lain:');
for (const s of extra) console.log(' ', toFunctionSelector(s), s);
