/**
 * Uniswap v4 revert decoding → pesan bot yang bisa dibaca manusia.
 *
 * Kenapa perlu: viem hanya bisa menamai revert kalau selector-nya ada di ABI yang kita
 * kirim. Mint v4 yang ditolak HOOK naik ke atas sebagai `0x90bfb865` +
 * "Unable to decode signature" — tidak berguna di Telegram. Padahal PoolManager
 * membungkus revert hook dalam `WrappedError(target, selector, reason, details)`, jadi
 * penyebab aslinya (hook mana, fungsi mana, error dalam) ADA on-chain; tinggal dikupas.
 *
 * Semua fungsi di sini murni (tanpa RPC) → bisa dites terhadap payload revert nyata.
 */
import type { Address, Hex } from 'viem';

/** PoolManager: hook revert dibungkus dengan error ini. */
export const WRAPPED_ERROR_SELECTOR = '0x90bfb865';

/** Selector error → nama. Dihitung lokal (keccak) supaya tidak salah ketik. */
export const V4_SELECTORS: Record<string, string> = {
  // v4-core PoolManager
  '0x90bfb865': 'WrappedError(address,bytes4,bytes,bytes)',
  '0xa9e35b2f': 'HookCallFailed()',
  '0x5212cba1': 'CurrencyNotSettled()',
  '0x4c085bf1': 'DeltaNotPositive(address)',
  '0x3351b260': 'DeltaNotNegative(address)',
  '0x486aa307': 'PoolNotInitialized()',
  '0xd4d8f3e6': 'TickMisaligned(int24,int24)',
  '0xfc5bee12': 'FeeTooLarge()',
  '0xb02b5dc2': 'TickSpacingTooLarge()',
  '0x16fe7696': 'TickSpacingTooSmall()',
  '0x1e048e1d': 'InvalidHookResponse()',
  '0x0a85dc29': 'HookNotImplemented()',
  '0xae18210a': 'NotPoolManager()',
  '0xa7abe2f7': 'ProtocolFeeTooLarge(uint24)',
  '0xcf0b4d3a': 'SwapAmountTooLarge()',
  '0x54e3ca0d': 'ManagerLocked()',
  '0x5090d6c6': 'AlreadyUnlocked()',
  '0xb0ec849e': 'NonzeroNativeValue()',
  '0x7983c051': 'PoolAlreadyInitialized()',
  '0xc301e07e': 'NoLiquidity()',
  '0x38bbd576': 'InvalidEthSender()',
  '0x31efafe8': 'InvalidSqrtPrice()',
  '0x8b86327a': 'InvalidTick(int24)',
  '0xf4b3b1bc': 'NativeTransferFailed()',
  // v4-periphery PositionManager
  '0xaefeb924': 'CannotUpdateEmptyPosition()',
  '0x0ca968d8': 'NotApproved(address)',
  '0x10074548': 'ZeroLiquidity()',
  '0xbfb22adf': 'DeadlinePassed(uint256)',
  '0x38b3dd80': 'IncorrectPositionManager()',
  '0xf4d678b8': 'InsufficientBalance()',
  '0x31e30ad0': 'MaximumAmountExceeded(uint128,uint128)',
  '0x12816f22': 'MinimumAmountInsufficient(uint128,uint128)',
  '0x8c91850f': 'UnsupportedAction(bytes4)',
  '0xf801e525': 'InvalidAction(bytes4)',
  '0x2ed8586d': 'PositionNotCleared(uint256)',
  '0xf86980d5': 'DeltaNotPositive()',
  '0x700ba161': 'TokensUnexpected()',
  '0x30cd7471': 'NotOwner()',
  '0x8379e322': 'PoolManagerMismatch()',
  // Permit2 / ERC20 / UniversalRouter
  '0xd81b2f2e': 'AllowanceExpired(uint256)',
  '0x13be252b': 'InsufficientAllowance()',
  '0x756688fe': 'InvalidNonce()',
  '0x815e1d64': 'InvalidSigner()',
  '0x3ca494f3': 'SignatureExpired(uint256,uint256,address)',
  '0x7939f424': 'TransferFromFailed()',
  '0x2c5211c6': 'InvalidAmount()',
  '0x203d82d8': 'Expired()',
  '0xb53091df': 'NotAuthorizedForToken()',
  '0x8b063d73': 'V4TooLittleReceived(uint256,uint256)',
  '0x12bacdd3': 'V4TooMuchRequested(uint256,uint256)',
  '0x5bf6f916': 'TransactionDeadlinePassed()',
  // hook / launchpad khusus chain ini (custom, tidak ada di 4byte)
  '0x0e05d14d': 'LiquidityNotAllowed(address,address)',
  '0xdf17e316': 'NotWhitelisted(address)',
  '0x0b1b4e55': 'WhitelistNotEnabled()',
  '0x3d693ada': 'NotAllowed()',
  '0x82b42900': 'Unauthorized()',
  '0x118cdaa7': 'OwnableUnauthorizedAccount(address)',
  '0xd93c0665': 'EnforcedPause()',
};

/** Entrypoint IHooks — revert dengan selector ini berarti hook-nya sendiri yang throw. */
export const HOOK_FN_SELECTORS: Record<string, string> = {
  '0xdc98354e': 'beforeInitialize(address,(address,address,uint24,int24,address),uint160)',
  '0x259982e5':
    'beforeAddLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)',
  '0x21d0ee70':
    'beforeRemoveLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)',
  '0x08839059':
    'afterAddLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes,bytes4,bytes)',
  '0x575e24b4': 'beforeSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),bytes)',
};

/** Saran tindakan untuk selector yang sering muncul. */
const HINTS: Record<string, string> = {
  '0x90bfb865': 'revert datang dari HOOK pool (bukan range/amount) — lihat target di bawah',
  '0x0e05d14d':
    'origin pengirim tidak ada di whitelist hook → pool ini hanya bisa di-LP oleh address terdaftar (biasanya platform/launchpad)',
  '0xdf17e316': 'address tidak di-whitelist hook',
  '0xd81b2f2e': 'approve token ke Permit2 dulu (menu 👛 Wallets → Approve)',
  '0x13be252b': 'allowance ERC20 ke Permit2 kurang',
  '0xaefeb924': 'posisi kosong / liquidity = 0 → tidak ada yang bisa di-update',
  '0xd4d8f3e6': 'tick range tidak align ke tickSpacing pool',
  '0x5212cba1': 'delta currency belum di-settle (approve/Permit2 kurang)',
  '0xf4d678b8': 'saldo wallet kurang',
  '0x31e30ad0': 'deposit melebihi amountMax — kecilkan nominal',
  '0x10074548': 'liquidity yang dihitung 0 — cek range/nominal',
  '0x486aa307': 'pool belum di-initialize',
  '0xbfb22adf': 'deadline lewat — ulangi mint',
  '0x5bf6f916': 'deadline lewat — ulangi mint',
};

export type DecodedError = { selector: string; name: string | null; args: string[] };

export type DecodedRevert = {
  /** Payload mentah revert (hex) kalau berhasil diekstrak. */
  raw: Hex | null;
  selector: string | null;
  /** Nama dari tabel kalau dikenal. */
  name: string | null;
  /** Argumen statik hasil decode heuristik. */
  args: string[];
  /** Terisi kalau revert-nya WrappedError (hook). */
  hook?: { address: Address; selector: string | null; name: string | null };
  inner?: DecodedError;
  details?: { selector: string; name: string | null };
  hint?: string;
};

const HEX_RUN = /0x[0-9a-fA-F]{8,}/g;
const isHexData = (v: unknown): v is Hex =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(v);

/** Payload revert harus 4 byte (+ kelipatan 32). Address (20 byte) otomatis tersaring. */
const looksLikeRevertData = (hex: string) => (hex.length - 2 - 8) % 64 === 0;

/**
 * Ambil payload revert dari error viem/ethers apa pun (raw → data → cause → pesan).
 * viem menyimpan payload asli di `raw` pada ContractFunctionRevertedError.
 */
export function revertDataOf(input: unknown): Hex | null {
  const seen = new Set<unknown>();
  const walk = (e: unknown, depth: number): Hex | null => {
    if (depth > 6 || e == null) return null;
    if (typeof e === 'string') {
      const runs = e.match(HEX_RUN);
      if (!runs) return null;
      // Payload revert SELALU 4 byte (+ kelipatan 32). Ini otomatis menolak address
      // 20-byte yang sering nempel di pesan error ("account 0x…") — kalau tidak ada
      // kandidat valid, lebih baik null (nanti di-probe ulang lewat eth_call).
      const good = runs.filter(looksLikeRevertData);
      if (!good.length) return null;
      const pick = good.sort((a, b) => b.length - a.length)[0];
      return (pick as Hex | undefined) ?? null;
    }
    if (typeof e !== 'object') return null;
    if (seen.has(e)) return null;
    seen.add(e);
    const o = e as Record<string, unknown>;

    for (const key of ['raw', 'revertData', 'returnData']) {
      if (isHexData(o[key])) return o[key] as Hex;
    }
    const data = o.data;
    if (isHexData(data)) return data as Hex;
    if (data && typeof data === 'object') {
      const inner = (data as Record<string, unknown>).data ?? (data as Record<string, unknown>).raw;
      if (isHexData(inner)) return inner as Hex;
    }
    for (const key of ['cause', 'error', 'originalError']) {
      const nested = walk(o[key], depth + 1);
      if (nested) return nested;
    }
    if (typeof o.message === 'string') return walk(o.message, depth + 1);
    return null;
  };
  return walk(input, 0);
}

const wordsOf = (hexNo0x: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 64 <= hexNo0x.length; i += 64) out.push(hexNo0x.slice(i, i + 64));
  return out;
};

const addrFromWord = (w: string): Address => `0x${w.slice(24)}` as Address;
const numFromWord = (w: string) => BigInt(`0x${w}`);

const isZeroPaddedWord = (w: string) => /^0{24}$/.test(w.slice(0, 24));
/** Word = alamat hanya kalau 12 byte atas nol DAN sisanya besar (bukan angka kecil). */
const isAddressWord = (w: string, n: bigint) => isZeroPaddedWord(w) && n >= 0x100000000n;

const renderWord = (w: string): string => {
  const n = numFromWord(w);
  if (n === 0n) return '0';
  if (isAddressWord(w, n)) return addrFromWord(w);
  if (n < 2n ** 64n) return n.toString();
  // int24/int128 negatif = sign-extended (byte atas 0xff) → tampilkan desimal bertanda
  if (/^f{2,}/.test(w)) {
    const signed = BigInt.asIntN(256, n);
    if (signed >= -(2n ** 128n)) return signed.toString();
  }
  return `0x${w}`;
};

/** `body` = hex tepat setelah 4 byte selector (tanpa 0x). */
function decodeErrorBody(body: string): DecodedError {
  const selector = `0x${body.slice(0, 8)}`;
  const name = V4_SELECTORS[selector] ?? HOOK_FN_SELECTORS[selector] ?? null;
  const words = wordsOf(body.slice(8));
  // Heuristik: argumen statik saja (cukup untuk error-error v4/hook yang kita temui).
  const args = words.slice(0, Math.min(words.length, 4)).map(renderWord);
  return { selector, name, args };
}

/** Baca `bytes` dinamis di dalam area argumen ABI (offset dalam byte dari awal area). */
function dynamicBytes(argsAreaHex: string, offsetBytes: number): string | null {
  const start = offsetBytes * 2;
  if (argsAreaHex.length < start + 64) return null;
  const len = Number(numFromWord(argsAreaHex.slice(start, start + 64))) * 2;
  if (len <= 0 || argsAreaHex.length < start + 64 + len) return null;
  return argsAreaHex.slice(start + 64, start + 64 + len);
}

/** Decode payload revert v4 (termasuk WrappedError → hook → inner error). */
export function decodeV4Revert(input: unknown): DecodedRevert | null {
  const raw = revertDataOf(input);
  if (!raw || raw.length < 10) return null;
  const body = raw.slice(2);
  const base = decodeErrorBody(body);
  const out: DecodedRevert = {
    raw,
    selector: base.selector,
    name: base.name,
    args: base.args,
    hint: HINTS[base.selector],
  };

  if (base.selector === WRAPPED_ERROR_SELECTOR) {
    const argsArea = body.slice(8);
    const head = wordsOf(argsArea);
    if (head.length >= 4) {
      const hookSelector = `0x${head[1].slice(0, 8)}`;
      out.hook = {
        address: addrFromWord(head[0]),
        selector: hookSelector,
        name: HOOK_FN_SELECTORS[hookSelector] ?? null,
      };
      const reasonHex = dynamicBytes(argsArea, Number(numFromWord(head[2])));
      if (reasonHex && reasonHex.length >= 8) out.inner = decodeErrorBody(reasonHex);
      const detailsHex = dynamicBytes(argsArea, Number(numFromWord(head[3])));
      if (detailsHex && detailsHex.length >= 8) {
        const sel = `0x${detailsHex.slice(0, 8)}`;
        out.details = { selector: sel, name: V4_SELECTORS[sel] ?? null };
      }
      if (out.inner?.name) out.hint = HINTS[out.inner.selector] ?? out.hint;
    }
  }
  return out;
}

/** true = pool dikunci hook dan origin kita tidak diizinkan menambah liquidity. */
export function isHookBlocked(d: DecodedRevert | null): boolean {
  if (!d || d.selector !== WRAPPED_ERROR_SELECTOR || !d.hook) return false;
  return d.inner?.selector === '0x0e05d14d' || d.inner?.selector === '0xdf17e316';
}

/** Satu baris ringkas, aman dipakai di log/pesan lain. */
export function formatDecodedRevert(d: DecodedRevert): string {
  const name = d.name ?? `${d.selector} (unknown)`;
  let s = name;
  // WrappedError: argumen generiknya cuma offset/selector — yang berguna field hook/inner.
  if (d.args.length && d.selector !== WRAPPED_ERROR_SELECTOR) s += ` args=[${d.args.join(', ')}]`;
  if (d.hook) {
    s += ` ← hook ${d.hook.address} ${d.hook.name ?? d.hook.selector}`;
    if (d.inner) s += ` → ${d.inner.name ?? d.inner.selector}`;
    if (d.details?.name) s += ` (${d.details.name})`;
  }
  if (d.hint) s += ` | ${d.hint}`;
  return s;
}

const zeros = '0x0000000000000000000000000000000000000000';
export const isPermissionedPool = (hooks?: string | null): boolean =>
  !!hooks && hooks.toLowerCase() !== zeros;

export type MintFailureCtx = {
  poolKey: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };
  tick: number;
  tickLower: number;
  tickUpper: number;
  depositSide: 'token0' | 'token1';
};

/**
 * Pesan akhir untuk mint yang gagal. Ditaruh di depan (verdict dulu) karena
 * bot.ts memotong pesan sebelum dikirim ke Telegram.
 */
export function explainV4MintFailure(input: unknown, ctx: MintFailureCtx): string {
  const d = decodeV4Revert(input);
  const head =
    `v4 mint would revert. tick=${ctx.tick} range=[${ctx.tickLower},${ctx.tickUpper}] ` +
    `deposit=${ctx.depositSide}.`;
  const poolLine =
    `pool ${ctx.poolKey.currency0.slice(0, 10)}…/${ctx.poolKey.currency1.slice(0, 10)}… ` +
    `fee ${ctx.poolKey.fee} spacing ${ctx.poolKey.tickSpacing}`;

  if (isHookBlocked(d) && d?.hook) {
    const origin = d.inner?.args[1] ?? 'origin';
    return (
      `${head}\n` +
      `🔴 POOL PERMISSIONED — mint dari EOA diblokir HOOK.\n` +
      `hooks=${ctx.poolKey.hooks}\n` +
      `hook ${d.hook.address} menolak ${d.hook.name ?? d.hook.selector}\n` +
      `alasan: ${d.inner?.name} (origin ${origin})\n` +
      `→ bukan salah range/nominal; liquidity pool ini cuma bisa ditambah oleh address yang di-whitelist platform.\n` +
      `${poolLine}`
    );
  }

  if (d) {
    const name = d.name ? `${d.name} [${d.selector}]` : `revert tak dikenal ${d.selector}`;
    const hookNote = d.hook
      ? `\nhook ${d.hook.address.slice(0, 10)}… ${d.hook.name ?? d.hook.selector}` +
        (d.inner ? `\ninner: ${d.inner.name ?? d.inner.selector}` : '') +
        (d.details?.name ? ` (${d.details.name})` : '')
      : '';
    const argsNote = d.args.length ? `\nargs: ${d.args.join(', ')}` : '';
    const warn = isPermissionedPool(ctx.poolKey.hooks)
      ? `\nhooks=${ctx.poolKey.hooks} (pool permissioned)`
      : '';
    return (
      `${head}\n` +
      `❌ ${name}${hookNote}${argsNote}${warn}\n` +
      `${d.hint ? `→ ${d.hint}\n` : ''}` +
      `${poolLine}`
    );
  }

  const msg = input instanceof Error ? input.message : String(input);
  const warn = isPermissionedPool(ctx.poolKey.hooks)
    ? `\nhooks=${ctx.poolKey.hooks} — pool permissioned, mint EOA biasanya diblokir hook.`
    : '';
  return `${head}\n❌ ${msg.slice(0, 220)}${warn}\n${poolLine}`;
}

/**
 * Fallback untuk error yang dilempar dari jalur lain (close/claim) — sudah berbentuk
 * pesan, tanpa objek error. Menambal nama selector kalau viem bilang "Unable to decode".
 */
export function enrichRevertMessage(msg: string): string {
  const runs = msg.match(HEX_RUN);
  if (!runs) return msg;
  const sel = runs.find((r) => r.length === 10) ?? runs.sort((a, b) => b.length - a.length)[0];
  if (!sel) return msg;
  const known = V4_SELECTORS[sel] ?? HOOK_FN_SELECTORS[sel];
  if (!known) return msg;
  const hint = HINTS[sel];
  return `${msg}\n→ ${known}${hint ? ` | ${hint}` : ''}`;
}
