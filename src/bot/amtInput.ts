/**
 * "Custom amt" input parser - real deposit units first, percent still accepted.
 *   50       -> 50 in the unit selected by Deposit (auto -> primary stable)
 *   50usdg   -> stable units        0.05weth -> wrapped units
 *   $50      -> USD, converted into the Deposit unit
 *   25%      -> percent of balance
 *
 * Pure module (no DB / no bot side effects) so it can be unit-tested directly.
 */
import { CHAINS, primaryStableSymbol, type SupportedChainId } from '../config.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';

export type AmtPrefs = {
  chainId: SupportedChainId;
  depositMode: 'auto' | 'stable' | 'wrapped';
};

export type ParsedAmt =
  | { kind: 'percent'; pct: number }
  | { kind: 'fixed'; amount: number; depositMode: 'stable' | 'wrapped'; symbol: string }
  | { kind: 'usd'; usd: number }
  | { kind: 'error'; message: string };

export async function parseAmtInput(rawText: string, prefs: AmtPrefs): Promise<ParsedAmt> {
  const chainId = prefs.chainId;
  const c = CHAINS[chainId];
  const stableSym = primaryStableSymbol(chainId);
  const wrappedSym = c.wrappedSymbol;
  const raw = rawText.trim().replace(/\s+/g, '').replace(',', '.');
  if (!raw) return { kind: 'error', message: 'Empty input.' };

  // percent - "25%"
  if (raw.includes('%')) {
    const pct = Number(raw.replace(/%/g, ''));
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      return { kind: 'error', message: 'Percent must be 1-100 (e.g. 33 or 12.5).' };
    }
    return { kind: 'percent', pct: Math.round(pct * 100) / 100 };
  }

  // USD - "$50" or "50usd": stored as usd size; converted to deposit-token units at mint time
  if (raw.startsWith('$') || /^\d[\d.]*usd$/.test(raw)) {
    const n = Number(raw.replace('$', '').replace(/usd$/, ''));
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) {
      return { kind: 'error', message: 'USD amount must be 1-1,000,000 (e.g. $50).' };
    }
    return { kind: 'usd', usd: Math.round(n * 100) / 100 };
  }

  const isUsd = raw.startsWith('$');
  const m = /^([0-9][0-9.]*)([a-zA-Z]*)$/.exec(isUsd ? raw.slice(1) : raw);
  if (!m) {
    return {
      kind: 'error',
      message: 'Use a real amount (50 / 50usdg / 0.05weth / $50) or a percent (25%).',
    };
  }
  const amount = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
    return { kind: 'error', message: 'Enter a positive amount (max 1,000,000).' };
  }

  const wrappedAliases = [wrappedSym.toLowerCase(), c.nativeSymbol.toLowerCase(), 'native'];
  const stableAliases = ['usdg', 'usdc', 'usdt', 'dai', 'stable'];
  const unitIsWrapped = unit !== '' && wrappedAliases.includes(unit);
  const unitIsStable =
    unit !== '' && (stableAliases.includes(unit) || unit === stableSym.toLowerCase());
  const usdLike = isUsd || unit === 'usd';
  if (unit !== '' && !unitIsWrapped && !unitIsStable && !usdLike) {
    return {
      kind: 'error',
      message: `Unknown unit "${unit}" - use ${stableSym} or ${wrappedSym}, or $USD / %.`,
    };
  }

  const depositMode: 'stable' | 'wrapped' = unitIsWrapped
    ? 'wrapped'
    : unitIsStable
      ? 'stable'
      : prefs.depositMode === 'wrapped'
        ? 'wrapped'
        : 'stable';
  const symbol = depositMode === 'wrapped' ? wrappedSym : stableSym;

  let value = amount;
  if (usdLike && depositMode === 'wrapped') {
    const px = await getTokenPriceUsd(chainId, c.wrapped);
    if (px == null || !(px > 0)) {
      return {
        kind: 'error',
        message: `${wrappedSym} price unavailable - send the amount in ${wrappedSym} units instead.`,
      };
    }
    value = amount / px;
  }
  const cleaned = Number(value.toPrecision(12));
  if (!Number.isFinite(cleaned) || cleaned <= 0) {
    return { kind: 'error', message: 'Amount rounds to 0 - use a bigger number.' };
  }
  return { kind: 'fixed', amount: cleaned, depositMode, symbol };
}
