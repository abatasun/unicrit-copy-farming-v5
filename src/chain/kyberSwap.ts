/**
 * KyberSwap Aggregator API — multi-DEX best route (v2/v3/v4 + others).
 * https://docs.kyberswap.com/developer-guide/aggregator-api
 *
 * Flow: GET /{chain}/api/v1/routes → approve → POST /route/build → broadcast.
 * Native token sentinel: 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE
 */
import { type Address, type Hash, type Hex, erc20Abi, isAddress, isHex, maxUint256 } from "viem";
import { type SupportedChainId, txUrl } from "../config.js";
import { getHotWalletAddress, getPublicClient, getWalletClient, sendContractTx } from "./clients.js";

const KYBER_BASE = "https://aggregator-api.kyberswap.com";

/** Kyber native sentinel (not the zero address used by Uniswap Trading API). */
export const KYBER_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;

const ZERO = "0x0000000000000000000000000000000000000000";

/** MetaAggregationRouterV2 — same address on Robinhood / Base / BSC. */
export const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5" as Address;

const CHAIN_SLUG: Record<SupportedChainId, string> = {
  4663: "robinhood",
  56: "bsc",
  8453: "base",
};

export type KyberSwapResult = {
  hash: Hash;
  txLink: string;
  amountIn: bigint;
  amountOutEstimated?: bigint;
  routeLabel: string;
  router: Address;
};

type RouteSummary = Record<string, unknown>;

type RoutesResponse = {
  code: number;
  message?: string;
  data?: {
    routeSummary: RouteSummary;
    routerAddress: string;
  };
};

type BuildResponse = {
  code: number;
  message?: string;
  data?: {
    amountIn: string;
    amountOut: string;
    data: string;
    routerAddress: string;
    transactionValue: string;
    gas?: string;
  };
};

export function kyberSwapEnabled(): boolean {
  const off = process.env.KYBER_SWAP_DISABLED?.trim();
  if (off === "1" || off?.toLowerCase() === "true") return false;
  return true;
}

function clientId(): string {
  return process.env.KYBER_CLIENT_ID?.trim() || "unicrit-copy-farming";
}

function kyberHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    "x-client-id": clientId(),
    Accept: "application/json",
  };
  const key = process.env.KYBER_API_KEY?.trim();
  if (key) h["X-Api-Key"] = key;
  return h;
}

function chainSlug(chainId: SupportedChainId): string {
  const s = CHAIN_SLUG[chainId];
  if (!s) throw new Error(`KyberSwap: unsupported chain ${chainId}`);
  return s;
}

/** Map bot native (0x0) / ERC-20 → Kyber token address. */
export function toKyberToken(token: Address): Address {
  const lower = token.toLowerCase();
  if (lower === ZERO || lower === KYBER_NATIVE.toLowerCase()) return KYBER_NATIVE;
  return token;
}

function isNativeToken(token: Address): boolean {
  const lower = token.toLowerCase();
  return lower === ZERO || lower === KYBER_NATIVE.toLowerCase();
}

async function kyberGet<T>(path: string, query: Record<string, string>): Promise<T> {
  const qs = new URLSearchParams(query);
  const url = `${KYBER_BASE}${path}?${qs}`;
  const res = await fetch(url, { method: "GET", headers: kyberHeaders() });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`KyberSwap GET non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = typeof json === "object" && json && "message" in json ? String((json as { message: unknown }).message) : text.slice(0, 240);
    throw new Error(`KyberSwap GET ${res.status}: ${msg}`);
  }
  return json as T;
}

async function kyberPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${KYBER_BASE}${path}`, {
    method: "POST",
    headers: { ...kyberHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`KyberSwap POST non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = typeof json === "object" && json && "message" in json ? String((json as { message: unknown }).message) : text.slice(0, 240);
    throw new Error(`KyberSwap POST ${res.status}: ${msg}`);
  }
  return json as T;
}

async function ensureKyberAllowance(chainId: SupportedChainId, token: Address, spender: Address, amount: bigint): Promise<boolean> {
  if (isNativeToken(token)) return false;
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const owner = getHotWalletAddress();
  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, spender],
  });
  if (current >= amount) return false;
  console.log(`[kyber] approve ${token.slice(0, 10)}… → router`);
  const hash = await sendContractTx(wallet, chainId, {
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, maxUint256],
    account: wallet.account!,
    chain: wallet.chain,
  });
  await client.waitForTransactionReceipt({ hash });
  return true;
}

function assertRouter(addr: string): Address {
  if (!isAddress(addr)) throw new Error(`KyberSwap router invalid: ${addr}`);
  if (addr.toLowerCase() !== KYBER_ROUTER.toLowerCase()) {
    throw new Error(`KyberSwap router ${addr} != expected ${KYBER_ROUTER} — refusing`);
  }
  return addr as Address;
}

/**
 * Soft quote (no build / no tx). Returns estimated amountOut when a route exists.
 */
export async function quoteKyberSwap(params: {
  chainId: SupportedChainId;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
}): Promise<{ amountOut: bigint; routeLabel: string; router: Address } | null> {
  if (!kyberSwapEnabled()) return null;
  if (params.amountIn <= 0n) return null;
  const tokenIn = toKyberToken(params.tokenIn);
  const tokenOut = toKyberToken(params.tokenOut);
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) return null;

  const slug = chainSlug(params.chainId);
  const owner = getHotWalletAddress();
  const res = await kyberGet<RoutesResponse>(`/${slug}/api/v1/routes`, {
    tokenIn,
    tokenOut,
    amountIn: params.amountIn.toString(),
    excludeRFQSources: "true",
    gasInclude: "true",
    origin: owner,
  });
  if (res.code !== 0 || !res.data?.routeSummary) return null;
  const out = BigInt(String(res.data.routeSummary.amountOut ?? "0"));
  if (out <= 0n) return null;
  const router = assertRouter(res.data.routerAddress);
  return {
    amountOut: out,
    routeLabel: "KyberSwap · aggregator",
    router,
  };
}

/**
 * Exact-in swap via KyberSwap Aggregator.
 * `slippageBps`: 100 = 1% (Kyber unit is also bps; capped at 2000 unless ignore).
 */
export async function swapViaKyber(params: {
  chainId: SupportedChainId;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps?: number;
}): Promise<KyberSwapResult> {
  if (!kyberSwapEnabled()) throw new Error("KyberSwap disabled");
  const { chainId, amountIn } = params;
  if (amountIn <= 0n) throw new Error("amountIn is 0");

  const tokenInRaw = params.tokenIn;
  const tokenOutRaw = params.tokenOut;
  const tokenIn = toKyberToken(tokenInRaw);
  const tokenOut = toKyberToken(tokenOutRaw);
  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new Error("tokenIn === tokenOut");
  }

  const slug = chainSlug(chainId);
  const owner = getHotWalletAddress();
  const rawSlip = Math.max(1, Math.round(params.slippageBps ?? 300));
  const slip = Math.min(5000, rawSlip); // allow escalate retries; Kyber hard-cap is 2000 unless ignore
  const ignoreCappedSlippage = slip > 2000;

  const fetchRoute = async () => {
    const res = await kyberGet<RoutesResponse>(`/${slug}/api/v1/routes`, {
      tokenIn,
      tokenOut,
      amountIn: amountIn.toString(),
      excludeRFQSources: "true",
      gasInclude: "true",
      origin: owner,
    });
    if (res.code !== 0 || !res.data?.routeSummary) {
      throw new Error(`KyberSwap no route: ${res.message ?? `code ${res.code}`}`);
    }
    const router = assertRouter(res.data.routerAddress);
    const amountOut = BigInt(String(res.data.routeSummary.amountOut ?? "0"));
    if (amountOut <= 0n) throw new Error("KyberSwap amountOut is 0");
    return { routeSummary: res.data.routeSummary, router, amountOut };
  };

  console.log(`[kyber] quote ${tokenIn.slice(0, 10)}…→${tokenOut.slice(0, 10)}… ` + `amt=${amountIn} slip=${slip}bps chain=${chainId}`);

  let route = await fetchRoute();

  // Fair-value guard — Kyber allows higher impact than Uniswap/local (see maxPriceImpactBpsKyber)
  const { assertMaxPriceImpact, maxPriceImpactBpsKyber } = await import("./priceImpact.js");
  await assertMaxPriceImpact({
    chainId,
    tokenIn: isNativeToken(tokenInRaw) ? (ZERO as Address) : tokenInRaw,
    tokenOut: isNativeToken(tokenOutRaw) ? (ZERO as Address) : tokenOutRaw,
    amountIn,
    amountOut: route.amountOut,
    maxImpactBps: maxPriceImpactBpsKyber(),
  });

  const approved = await ensureKyberAllowance(chainId, tokenInRaw, route.router, amountIn);
  if (approved) {
    // Routes expire quickly after approval delay
    route = await fetchRoute();
  }

  const build = await kyberPost<BuildResponse>(`/${slug}/api/v1/route/build`, {
    routeSummary: route.routeSummary,
    sender: owner,
    recipient: owner,
    origin: owner,
    slippageTolerance: ignoreCappedSlippage ? slip : Math.min(slip, 2000),
    ...(ignoreCappedSlippage ? { ignoreCappedSlippage: true } : {}),
    source: clientId(),
    enableGasEstimation: true,
  });
  if (build.code !== 0 || !build.data?.data) {
    throw new Error(`KyberSwap build failed: ${build.message ?? `code ${build.code}`}`);
  }

  const router = assertRouter(build.data.routerAddress);
  const data = build.data.data as Hex;
  if (!isHex(data) || data === "0x") {
    throw new Error("KyberSwap build returned empty calldata");
  }

  const value = BigInt(build.data.transactionValue || "0");
  if (isNativeToken(tokenInRaw)) {
    if (value > amountIn) {
      throw new Error(`KyberSwap tx.value ${value} > amountIn ${amountIn} — refusing`);
    }
  } else if (value > 0n) {
    throw new Error(`KyberSwap unexpected tx.value ${value} for ERC-20 in`);
  }

  const wallet = getWalletClient(chainId);
  const client = getPublicClient(chainId);

  // Simulate first — never broadcast a doomed tx (saves gas on revert)
  try {
    await client.call({
      account: owner,
      to: router,
      data,
      value,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`KyberSwap simulate failed (not sent): ${msg.slice(0, 220)}`);
  }

  // V4 PoolManager needs leftover gas for reentrancy sentry — tight estimateGas
  // often OOGs with "not enough gas for reentrancy sentry". Pad generously.
  const gasPadPct = (() => {
    const raw = process.env.KYBER_GAS_PAD_PCT?.trim();
    if (raw && Number.isFinite(Number(raw))) {
      return Math.min(300, Math.max(120, Math.round(Number(raw))));
    }
    return 140; // default +40%
  })();
  const gasFloor = 1_000_000n;

  let gasFromApi = 0n;
  if (build.data.gas) {
    try {
      gasFromApi = BigInt(build.data.gas);
    } catch {
      /* ignore */
    }
  }

  let gas: bigint;
  try {
    const estimated = await client.estimateGas({
      account: owner,
      to: router,
      data,
      value,
    });
    const base = estimated > gasFromApi ? estimated : gasFromApi;
    gas = (base * BigInt(gasPadPct)) / 100n;
    if (gas < gasFloor) gas = gasFloor;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // If estimate fails after sim OK, still try with API gas + pad (or floor)
    if (gasFromApi > 0n) {
      gas = (gasFromApi * BigInt(gasPadPct)) / 100n;
      if (gas < gasFloor) gas = gasFloor;
      console.warn(`[kyber] estimateGas failed, using API gas*${gasPadPct}%: ${msg.slice(0, 120)}`);
    } else {
      throw new Error(`KyberSwap estimateGas failed (not sent): ${msg.slice(0, 220)}`);
    }
  }

  console.log(`[kyber] sim OK gas=${gas} (pad=${gasPadPct}%, api=${gasFromApi || "n/a"}) — broadcasting`);
  const hash = await wallet.sendTransaction({
    to: router,
    data,
    value,
    account: wallet.account!,
    chain: wallet.chain,
    gas,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`KyberSwap tx reverted: ${hash}`);
  }

  const amountOutEstimated = BigInt(build.data.amountOut || String(route.amountOut));
  const routeLabel = "KyberSwap · aggregator";
  console.log(`[kyber] ok ${routeLabel} tx=${hash}`);

  return {
    hash,
    txLink: txUrl(chainId, hash),
    amountIn,
    amountOutEstimated,
    routeLabel,
    router,
  };
}

export function kyberConfiguredLabel(): string {
  return kyberSwapEnabled() ? "KyberSwap aggregator (primary)" : "KyberSwap off";
}
