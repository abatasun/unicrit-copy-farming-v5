import type { Address } from 'viem';
import { erc20Abi } from './abis.js';
import { getPublicClient, getHotWalletAddress } from './clients.js';
import { CHAINS, type SupportedChainId } from '../config.js';

export type TokenMeta = {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
};

/** Uniswap v4 native currency sentinel (and Relay native). */
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000' as Address;

export function isNativeTokenAddress(address: Address | string): boolean {
  return address.toLowerCase() === NATIVE_TOKEN;
}

const metaCache = new Map<string, TokenMeta>();

/**
 * ERC-20 metadata. For native (address zero) returns chain native meta
 * without calling a contract (v4 currencies use 0x0 for ETH/BNB).
 */
export async function getTokenMeta(
  chainId: SupportedChainId,
  address: Address,
): Promise<TokenMeta> {
  const key = `${chainId}:${address.toLowerCase()}`;
  const hit = metaCache.get(key);
  if (hit) return hit;

  // Uniswap v4 / Relay native — not an ERC-20
  if (isNativeTokenAddress(address)) {
    const c = CHAINS[chainId];
    const meta: TokenMeta = {
      address: NATIVE_TOKEN,
      symbol: c.nativeSymbol,
      name: c.nativeSymbol,
      decimals: 18,
    };
    metaCache.set(key, meta);
    return meta;
  }

  const client = getPublicClient(chainId);
  const [decimals, symbol, name] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
    client.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    client.readContract({ address, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
  ]);

  const meta: TokenMeta = {
    address,
    symbol: String(symbol),
    name: String(name),
    decimals: (() => {
      const d = Number(decimals);
      return Number.isFinite(d) && d >= 0 && d <= 36 ? Math.floor(d) : 18;
    })(),
  };
  metaCache.set(key, meta);
  return meta;
}

export async function getTokenBalance(
  chainId: SupportedChainId,
  token: Address,
  owner?: Address,
): Promise<bigint> {
  const client = getPublicClient(chainId);
  const who = owner ?? getHotWalletAddress();
  if (isNativeTokenAddress(token)) {
    return client.getBalance({ address: who });
  }
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [who],
  });
}

const supplyCache = new Map<string, { raw: bigint; at: number }>();
const SUPPLY_CACHE_MS = 60_000;

/** ERC-20 totalSupply (raw). Native returns 0. */
export async function getTokenTotalSupply(
  chainId: SupportedChainId,
  token: Address,
): Promise<bigint> {
  if (isNativeTokenAddress(token)) return 0n;
  const key = `${chainId}:${token.toLowerCase()}`;
  const hit = supplyCache.get(key);
  if (hit && Date.now() - hit.at < SUPPLY_CACHE_MS) return hit.raw;
  try {
    const client = getPublicClient(chainId);
    const raw = await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'totalSupply',
    });
    supplyCache.set(key, { raw: raw as bigint, at: Date.now() });
    return raw as bigint;
  } catch {
    return 0n;
  }
}

export function formatUnits(amount: bigint, decimals: number, maxFrac = 6): string {
  const neg = amount < 0n;
  const a = neg ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = a % base;
  let fracStr = frac.toString().padStart(decimals, '0').slice(0, maxFrac);
  fracStr = fracStr.replace(/0+$/, '');
  const s = fracStr ? `${whole}.${fracStr}` : whole.toString();
  return neg ? `-${s}` : s;
}

export function parsePercentOfBalance(balance: bigint, percent: number): bigint {
  if (percent <= 0 || percent > 100) throw new Error('percent must be 1–100');
  // percent with 2 decimals max via basis points
  const bps = Math.round(percent * 100); // 25.5% → 2550 bps of 10000? Wait
  // Use: amount = balance * percent / 100
  // Support 2 decimal percent: multiply by 100 first
  const scaled = Math.round(percent * 100); // 25 → 2500 meaning 25.00%
  return (balance * BigInt(scaled)) / 10000n;
}

/** Human float → raw units (avoids float dust; max 8 fractional digits) */
export function humanToRaw(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  const places = Math.min(Math.max(decimals, 0), 18);
  const s = amount.toFixed(Math.min(places, 8));
  const neg = s.startsWith('-');
  const bare = neg ? s.slice(1) : s;
  const [w, f = ''] = bare.split('.');
  const whole = BigInt(w || '0');
  const frac = (f + '0'.repeat(places)).slice(0, places);
  const raw = whole * 10n ** BigInt(places) + BigInt(frac || '0');
  return neg ? -raw : raw;
}

export type SizeMode = 'percent' | 'fixed' | 'usd';

/** True when token is the chain stable (USDG/USDC/USDT) — ~$1, no price call. */
export function isStableAddr(chainId: SupportedChainId, token: Address): boolean {
  const c = CHAINS[chainId];
  const lower = token.toLowerCase();
  return (
    (!!c.usdg && c.usdg.toLowerCase() === lower) ||
    (!!c.usdt && c.usdt.toLowerCase() === lower) ||
    (!!c.usdc && c.usdc.toLowerCase() === lower)
  );
}

/**
 * Resolve mint deposit size from prefs.
 * - percent: balancePercent of effective balance
 * - fixed: fixedAmountHuman in deposit-token units (e.g. 0.1 WETH)
 * - usd: fixedAmountHuman = target USD; converted to deposit-token units via
 *   live price (priceUsd). Stables count as $1 (no price call, isStable).
 * Caps at effective; throws if zero / below dust.
 */
export function resolveDepositAmount(
  effective: bigint,
  opts: {
    sizeMode: SizeMode;
    balancePercent: number;
    fixedAmountHuman: number;
    decimals: number;
    symbol?: string;
    /** usd mode: true when deposit token is a stable (~$1, no price call) */
    isStable?: boolean;
    /** usd mode: live USD price of the deposit token */
    priceUsd?: number | null;
  },
): bigint {
  let amount: bigint;
  if (opts.sizeMode === 'usd') {
    let human: number;
    if (opts.isStable) {
      human = opts.fixedAmountHuman; // stables ~ $1
    } else {
      if (!(opts.priceUsd != null && opts.priceUsd > 0)) {
        throw new Error(
          `Deposit price unavailable for $${opts.fixedAmountHuman} size — pick the pool asset or use fixed/percent`,
        );
      }
      human = opts.fixedAmountHuman / opts.priceUsd;
    }
    amount = humanToRaw(Number(human.toPrecision(12)), opts.decimals);
    if (amount <= 0n) {
      throw new Error(`$${opts.fixedAmountHuman} size rounds to 0 — increase it`);
    }
    if (amount > effective) {
      const have = Number(effective) / 10 ** opts.decimals;
      throw new Error(
        `Need ~${human.toPrecision(6)} ${opts.symbol ?? 'tokens'} ($${opts.fixedAmountHuman}) but only ~${have.toFixed(6)} available`,
      );
    }
    return amount;
  }
  if (opts.sizeMode === 'fixed') {
    amount = humanToRaw(opts.fixedAmountHuman, opts.decimals);
    if (amount <= 0n) {
      throw new Error(`Fixed amount is 0 — set Fix 0.05/0.1/… in /settings`);
    }
    if (amount > effective) {
      const have = Number(effective) / 10 ** opts.decimals;
      throw new Error(
        `Need ${opts.fixedAmountHuman} ${opts.symbol ?? 'tokens'} but only ~${have.toFixed(6)} available`,
      );
    }
  } else {
    amount = parsePercentOfBalance(effective, opts.balancePercent);
    if (amount <= 0n) throw new Error('Deposit amount is 0 — increase % or fund wallet');
  }
  return amount;
}

export function humanToFloat(amount: bigint, decimals: number): number {
  const d =
    Number.isFinite(decimals) && decimals >= 0 && decimals <= 36
      ? Math.floor(decimals)
      : 18;
  if (amount === 0n) return 0;
  const neg = amount < 0n;
  const a = neg ? -amount : amount;
  const base = 10n ** BigInt(d);
  const whole = a / base;
  const frac = a % base;
  // Number(bigint) is unsafe above 2^53 — clamp huge wholes (corrupt decimals / amounts)
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) {
    return neg ? -Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
  }
  const n = Number(whole) + Number(frac) / 10 ** d;
  if (!Number.isFinite(n)) return 0;
  return neg ? -n : n;
}
