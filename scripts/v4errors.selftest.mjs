/**
 * Self-test decoder revert v4 — dijalankan terhadap payload revert NYATA hasil eth_call
 * on-chain (Robinhood 4663), bukan hex karangan.
 *
 *   node scripts/v4errors.selftest.mjs      (butuh `npm run build` dulu)
 *
 * Fixture: scripts/fixtures/v4revert-fixtures.json (captured live oleh lpdiag/diag.py).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'v4revert-fixtures.json'), 'utf8'));
const {
  decodeV4Revert,
  revertDataOf,
  explainV4MintFailure,
  enrichRevertMessage,
  isHookBlocked,
  isPermissionedPool,
  formatDecodedRevert,
} = await import('../dist/chain/v4Errors.js');

const HOOK = '0x26ef4e97228bba3b90c2fbb7179a3b79e45b4a80';
const WALLET = fx._wallet.toLowerCase();
const POOLKEY_MAIN = {
  currency0: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  currency1: '0x53d025FBaEe3057622D7ea0817B0b81b6645AF66',
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
};
const POOLKEY_FREE = { ...POOLKEY_MAIN, fee: 950000, hooks: '0x0000000000000000000000000000000000000000' };

let pass = 0;
const fails = [];
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

console.log('\n[1] payload nyata: mint ditolak hook beforeAddLiquidity');
const d1 = decodeV4Revert(fx._cases.hookRejected_beforeAddLiquidity);
check('selector = WrappedError', d1?.selector === '0x90bfb865', d1?.selector);
check('nama = WrappedError(address,bytes4,bytes,bytes)', d1?.name === 'WrappedError(address,bytes4,bytes,bytes)', String(d1?.name));
check('hook address teridentifikasi', d1?.hook?.address?.toLowerCase() === HOOK, String(d1?.hook?.address));
check('hook fn = beforeAddLiquidity', String(d1?.hook?.name).startsWith('beforeAddLiquidity'), String(d1?.hook?.name));
check('inner = LiquidityNotAllowed(address,address)', d1?.inner?.name === 'LiquidityNotAllowed(address,address)', String(d1?.inner?.name));
check('inner arg2 = origin wallet', d1?.inner?.args?.[1]?.toLowerCase() === WALLET, String(d1?.inner?.args?.[1]));
check('details = HookCallFailed()', d1?.details?.name === 'HookCallFailed()', String(d1?.details?.name));
check('isHookBlocked = true', isHookBlocked(d1) === true);

console.log('\n[2] origin acak 0x1111… → gate-nya tidak spesifik wallet kita');
const d2 = decodeV4Revert(fx._cases.hookRejected_randomOrigin);
check('masih LiquidityNotAllowed', d2?.inner?.name === 'LiquidityNotAllowed(address,address)', String(d2?.inner?.name));
check('arg2 = 0x1111…', d2?.inner?.args?.[1]?.toLowerCase() === '0x1111111111111111111111111111111111111111', String(d2?.inner?.args?.[1]));
check('isHookBlocked = true', isHookBlocked(d2) === true);

console.log('\n[3] pesan akhir mint (hook) — verdict di depan, ukuran wajar utk Telegram');
const m1 = explainV4MintFailure(d1, {
  poolKey: POOLKEY_MAIN,
  tick: 188107,
  tickLower: 188760,
  tickUpper: 202260,
  depositSide: 'token0',
});
check('memuat "POOL PERMISSIONED"', m1.includes('POOL PERMISSIONED'), m1.slice(0, 80));
check('memuat hook address', m1.includes(HOOK), '');
check('memuat LiquidityNotAllowed', m1.includes('LiquidityNotAllowed'), '');
check('memuat range & tick', m1.includes('range=[188760,202260]') && m1.includes('tick=188107'), '');
check('memuat hooks= di baris pool permissioned', m1.includes(HOOK), '');
check('<= 800 char (tidak kepotong bot)', m1.length <= 800, `${m1.length}`);

console.log('\n[4] payload nyata: TickMisaligned di pool bebas (hooks=0x0)');
const d3 = decodeV4Revert(fx._cases.tickMisaligned_freePool);
check('selector TickMisaligned', d3?.selector === '0xd4d8f3e6', d3?.selector);
check('nama TickMisaligned(int24,int24)', d3?.name === 'TickMisaligned(int24,int24)', String(d3?.name));
check('arg ter-decode (2 int24)', (d3?.args?.length ?? 0) === 2, JSON.stringify(d3?.args));
check('arg dibaca manusiawi [-887200, 60]', d3?.args?.[0] === '-887200' && d3?.args?.[1] === '60', JSON.stringify(d3?.args));
check('isHookBlocked = false', isHookBlocked(d3) === false);
check('ada hint tick spacing', String(d3?.hint).includes('tickSpacing'), String(d3?.hint));
const m3 = explainV4MintFailure(d3, {
  poolKey: POOLKEY_FREE,
  tick: -188000,
  tickLower: -887200,
  tickUpper: 887200,
  depositSide: 'token0',
});
check('pesan TIDAK bilang permissioned', !m3.includes('PERMISSIONED'), m3.slice(0, 90));
check('pesan memuat TickMisaligned', m3.includes('TickMisaligned'), '');

console.log('\n[5] fallback: viem hanya kasih selector di pesan ("Unable to decode")');
const viemMsg =
  'The contract function "modifyLiquidities" reverted with the following signature:\n' +
  '0x90bfb865\n' +
  'Unable to decode signature "0x90bfb865" as it was not found on the provided ABI.';
const d4 = decodeV4Revert(new Error(viemMsg));
check('selector kebaca dari pesan', d4?.selector === '0x90bfb865', String(d4?.selector));
check('nama ter-resolve dari tabel', d4?.name === 'WrappedError(address,bytes4,bytes,bytes)', String(d4?.name));
check('enrichRevertMessage menambal nama', enrichRevertMessage(viemMsg).includes('WrappedError(address,bytes4,bytes,bytes)'));
check('enrichRevertMessage tidak merusak pesan asing', enrichRevertMessage('boom') === 'boom');

console.log('\n[6] guard anti salah-tangkap: address 20-byte bukan revert data');
const addrOnly = new Error('call reverted for account 0x58daec3116aae6d93017baaea7749052e8a04fa7');
check('address tidak dianggap payload', revertDataOf(addrOnly) === null, String(revertDataOf(addrOnly)));

console.log('\n[7] Permit2 AllowanceExpired (jalur pool bebas)');
const allowance = `0xd81b2f2e${'0'.repeat(63)}1`;
const d5 = decodeV4Revert(new Error(`revert 0x${allowance.slice(2)}`));
check('nama AllowanceExpired(uint256)', d5?.name === 'AllowanceExpired(uint256)', String(d5?.name));
check('hint menyebut Permit2', String(d5?.hint).toLowerCase().includes('permit2'), String(d5?.hint));

console.log('\n[8] deteksi pool permissioned');
check('hooks=0x0 → free', isPermissionedPool('0x0000000000000000000000000000000000000000') === false);
check('hooks=0x26ef… → permissioned', isPermissionedPool(HOOK) === true);
check('undefined → false', isPermissionedPool(undefined) === false);

console.log('\n[9] ringkasan log satu baris');
console.log('  ' + formatDecodedRevert(d1));
console.log('  ' + formatDecodedRevert(d3));

console.log(`\n===== ${pass} PASS / ${fails.length} FAIL =====`);
if (fails.length) {
  fails.forEach((f) => console.log('  - ' + f));
  process.exit(1);
}
