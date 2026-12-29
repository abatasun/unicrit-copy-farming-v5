import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  fallback,
  http,
  keccak256,
  parseGwei,
  type Account,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, bsc } from 'viem/chains';
import { rpcUrlsForChain, type SupportedChainId, CHAINS } from '../config.js';
import {
  getActiveWallet,
  getWalletById,
  onActiveWalletChange,
  type StoredWallet,
} from '../wallet/keys.js';

/**
 * Cheap network fees for all bot txs (mint/close/swap).
 * - baseFeeMultiplier: headroom over current base fee (viem default 1.2).
 *   Use 1.0 for cheapest inclusion; values &lt; 1 are clamped to 1.0.
 * - tip: priority fee in gwei (env GAS_PRIORITY_GWEI). 0 = cheapest on quiet L2s.
 *
 * Cost ≈ gasUsed × (baseFee × multiplier + tip). Tip/pad only shave a little;
 * big savings come from simpler routes (fewer hops), not tip alone.
 */
function chainFees(): Chain['fees'] {
  const multRaw = Number(process.env.GAS_BASE_FEE_MULTIPLIER ?? '1');
  const tipGwei = process.env.GAS_PRIORITY_GWEI?.trim() || '0';
  let tip: bigint;
  try {
    tip = parseGwei(tipGwei);
  } catch {
    tip = 0n;
  }
  return {
    baseFeeMultiplier: Number.isFinite(multRaw) && multRaw >= 1 ? multRaw : 1,
    maxPriorityFeePerGas: tip,
  };
}

export const robinhood = {
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: [...rpcUrlsForChain(4663)] },
  },
  blockExplorers: {
    default: { name: 'Blockscout', url: CHAINS[4663].explorer },
  },
  // Present on-chain; required so viem client.multicall() works (speeds up /list)
  contracts: {
    multicall3: {
      address: '0xcA11bde05977b3631167028862bE2a173976CA11',
      blockCreated: 0,
    },
  },
  fees: chainFees(),
} as const satisfies Chain;

const chainMap: Record<SupportedChainId, Chain> = {
  4663: robinhood,
  56: { ...bsc, fees: chainFees() },
  8453: { ...base, fees: chainFees() },
};

type AppPublicClient = PublicClient<Transport, Chain>;
type AppWalletClient = WalletClient<Transport, Chain, Account>;

const publicClients = new Map<SupportedChainId, AppPublicClient>();
/** key = `${chainId}:${walletId}` */
const walletClients = new Map<string, AppWalletClient>();
const accountCache = new Map<string, Account>();

/**
 * Per-hop RPC timeout. A throttled Alchemy (monthly quota exhausted) can take >8 s
 * on one aggregate3 covering ownerOf+pool+state+fees for ~21 positions, and an abort
 * there costs the whole batch → falls back to ~20 sequential per-position calls.
 * Env override: CF_RPC_TIMEOUT_MS (default 8 s — sebelumnya 25 s: satu hop hang
 * membuat perintah Telegram menggantung sampai 45 s+; probe 29/12 semua hop
 * hidup dengan latensi 250-1000 ms, jadi timeout panjang hanya menunda failover).
 */
 const RPC_TIMEOUT_MS = Math.max(2_000, Number(process.env.CF_RPC_TIMEOUT_MS ?? 8_000) || 8_000);

function rpcTransport(chainId: SupportedChainId): Transport {
  const urls = rpcUrlsForChain(chainId);
  const hops = urls.map((url) =>
    http(url, {
      timeout: RPC_TIMEOUT_MS,
      retryCount: 0,
    }),
  );
  if (hops.length === 1) return hops[0]!;
  return fallback(hops, { retryCount: 1, rank: false });
}

function accountForWallet(w: StoredWallet): Account {
  let acc = accountCache.get(w.id);
  if (!acc) {
    acc = privateKeyToAccount(w.privateKey);
    accountCache.set(w.id, acc);
  }
  return acc;
}

/** Drop cached wallet clients (call after active wallet switch). */
export function invalidateWalletClients(): void {
  walletClients.clear();
  // Keep accountCache — keys unchanged; active id changes only.
}

onActiveWalletChange(() => {
  invalidateWalletClients();
});

export function getPublicClient(chainId: SupportedChainId): AppPublicClient {
  let c = publicClients.get(chainId);
  if (!c) {
    c = createPublicClient({
      chain: chainMap[chainId],
      transport: rpcTransport(chainId),
    });
    publicClients.set(chainId, c);
  }
  return c;
}

const readClients = new Map<SupportedChainId, AppPublicClient>();

/**
 * Client untuk read panas (eth_call biasa: posisi, fee, slot0, ownerOf).
 * Fallback viem DENGAN rank: true + ping tiap 60s → hop tercepat/hidup yang
 * dipakai otomatis, bukan urutan statis (29/12: urutan lama membiarkan perintah
 * menggantung 25s+ di hop lambat/hang padahal hop 250-500ms tersedia).
 * getPublicClient (urutan env, rank false) tetap dipakai untuk discovery —
 * `alchemy_getAssetTransfers` hanya tersedia di Alchemy.
 */
export function getReadClient(chainId: SupportedChainId): AppPublicClient {
  let c = readClients.get(chainId);
  if (!c) {
    const urls = [...rpcUrlsForChain(chainId)].reverse();
    const hops = urls.map((url) =>
      http(url, {
        timeout: RPC_TIMEOUT_MS,
        retryCount: 0,
      }),
    );
    const transport = hops.length === 1 ? hops[0]! : fallback(hops, { retryCount: 1, rank: { interval: 60_000, ping: (t) => t.transport.request({ method: "eth_blockNumber" }) as never, timeout: 3_000 } });
    c = createPublicClient({ chain: chainMap[chainId], transport });
    readClients.set(chainId, c);
  }
  return c;
}

/**
 * Wallet client for a specific stored wallet, or the active wallet if omitted.
 * Used for transfers from a non-active source wallet.
 */
export function getWalletClient(
  chainId: SupportedChainId,
  walletId?: string,
): AppWalletClient {
  const w = walletId ? getWalletById(walletId) : getActiveWallet();
  if (!w) throw new Error(walletId ? `Wallet not found: ${walletId}` : 'No active wallet');
  const key = `${chainId}:${w.id}`;
  let c = walletClients.get(key);
  if (!c) {
    c = createWalletClient({
      account: accountForWallet(w),
      chain: chainMap[chainId],
      transport: rpcTransport(chainId),
    });
    walletClients.set(key, c);
  }
  return c;
}

export function getHotWalletAddress(walletId?: string): Address {
  if (walletId) {
    const w = getWalletById(walletId);
    if (!w) throw new Error(`Wallet not found: ${walletId}`);
    return w.address;
  }
  return getActiveWallet().address;
}

export function getAccount(walletId?: string): Account {
  const w = walletId ? getWalletById(walletId) : getActiveWallet();
  if (!w) throw new Error(walletId ? `Wallet not found: ${walletId}` : 'No active wallet');
  return accountForWallet(w);
}

/**
 * Loosely typed on purpose: viem's writeContract is a stack of overloads and
 * Parameters<...>[0] resolves to the narrowest of them, which rejects value/gas fields
 * this helper exists to forward. The request is only ever used to build one transaction.
 */
export type WalletWriteReq = Record<string, unknown> & {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
};

/** Local (private-key) signer — viem's `Account` union hides signTransaction. */
type LocalSigner = {
  address: Address;
  signTransaction: (request: unknown, options?: unknown) => Promise<Hex>;
};

function firstLine(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split('\n')[0]!.slice(0, 140);
}

/**
 * Highest 'pending' nonce across the configured RPC hops.
 *
 * Each hop keeps its own transaction-count cache, so right after a burst of sends a
 * lagging hop still answers with the count the chain had one tx ago. The max over every
 * hop is the read that cannot come back short; if it ever comes back long the node
 * rejects that nonce, so the failure stays safe rather than mining a wrong position.
 */
export async function pendingNonceMax(
  address: Address,
  chainId: SupportedChainId,
): Promise<bigint> {
  const clients = [getPublicClient(chainId), getReadClient(chainId)];
  const counts = await Promise.all(
    clients.map((c) =>
      c
        .getTransactionCount({ address, blockTag: 'pending' })
        .then((n) => n as number | null)
        .catch(() => null),
    ),
  );
  const answered = counts.filter((n): n is number => n !== null);
  if (answered.length === 0) throw new Error('getTransactionCount: no RPC hop answered');
  // viem types getTransactionCount as number, but a nonce is a bigint on the wire.
  return BigInt(answered.reduce((a, b) => (a > b ? a : b)));
}

/** Receipt for `hash`, or null when neither hop has seen it yet (polls ~12s). */
async function receiptFor(
  client: AppPublicClient,
  chainId: SupportedChainId,
  hash: Hash,
): Promise<{ status: string } | null> {
  const clients = [client, getReadClient(chainId)];
  const deadline = Date.now() + 12_000;
  for (;;) {
    for (const c of clients) {
      try {
        const r = await c.getTransactionReceipt({ hash });
        if (r) return r;
      } catch {
        /* not found (yet) or hop down — try the other hop */
      }
    }
    if (Date.now() > deadline) return null;
    await new Promise((res) => setTimeout(res, 500));
  }
}

/**
 * Contract write that cannot report a mined transaction as failed.
 *
 * viem's `writeContract` hides the transaction hash until the RPC answers, and the
 * transport is a `fallback([alchemy, drpc])`: when hop 1 errors (timeout / 429 on our
 * shared egress) viem re-broadcasts `eth_sendRawTransaction` to hop 2. If hop 1 had in
 * fact accepted the tx, hop 2's pool no longer holds it and answers
 * `nonce too low: tx: N state: N+1` — a sentence about a transaction that is already
 * mined. viem throws exactly that string, and the caller reports failure for a write
 * that is on-chain (this is what made a successful v4 mint say "Mint failed").
 *
 * So we do it in two steps that keep the hash in hand:
 *   1. sign once (encode → prepare → sign) — the hash is ours before anything is sent;
 *   2. broadcast, and on ANY send error ask the chain about that hash before judging.
 * Re-broadcasting the identical bytes can only ever be the same transaction (same
 * nonce, same hash), so a retry here can never double-send.
 */
export async function sendContractTx(
  wallet: AppWalletClient,
  chainId: SupportedChainId,
  req: WalletWriteReq,
): Promise<Hash> {
  const signer = wallet.account as unknown as LocalSigner;
  const { address: to, abi, functionName, args, ...rest } = req;
  const client = getPublicClient(chainId);

  const data = encodeFunctionData({ abi, functionName, args } as never);
  // Explicit nonce: the highest count any hop reports, so a hop that is one tx behind
  // cannot make us sign a count the chain has already spent.
  const nonce = await pendingNonceMax(signer.address, chainId).catch(() => undefined);

  const request = await wallet.prepareTransactionRequest({
    ...rest,
    to,
    data,
    account: wallet.account,
    chain: chainMap[chainId],
    ...(nonce === undefined ? {} : { nonce }),
  } as never);
  const serialized = await signer.signTransaction(request as never);
  const hash = keccak256(serialized);

  try {
    await client.sendRawTransaction({ serializedTransaction: serialized });
    return hash;
  } catch (e) {
    // The chain decides, not the error text.
    const receipt = await receiptFor(client, chainId, hash);
    if (receipt) {
      console.warn(
        `[tx] send error diabaikan — ${hash} sudah on-chain (${receipt.status}): ${firstLine(e)}`,
      );
      return hash;
    }
    const after = await pendingNonceMax(signer.address, chainId).catch(() => undefined);
    if (nonce !== undefined && after !== undefined && after > nonce) {
      throw new Error(
        `tx tidak masuk: nonce ${nonce} sudah terpakai di chain (state ${after}) dan ` +
          `${hash} tidak ada di chain. Cek posisi/saldo dulu sebelum kirim ulang.`,
      );
    }
    console.warn(
      `[tx] send gagal (${firstLine(e)}) — kirim ulang bytes identik nonce ${nonce ?? '?'}`,
    );
    try {
      await client.sendRawTransaction({ serializedTransaction: serialized });
    } catch (retryErr) {
      // Same bytes, same hash: if it turns out the retry landed too, it is the same tx.
      const again = await receiptFor(client, chainId, hash);
      if (!again) throw retryErr;
      console.warn(`[tx] percobaan kedua juga error, tapi ${hash} sudah on-chain (${again.status})`);
    }
    return hash;
  }
}

export type { Hex };
