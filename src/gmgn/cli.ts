import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Address } from 'viem';
import { type SupportedChainId } from '../config.js';

const pExecFile = promisify(execFile);

/**
 * gmgn-cli wrapper.
 *
 * Security rules:
 * 1. Always invoke via execFile with an ARGUMENT ARRAY — never a shell string.
 * 2. Validate every address before it becomes an argv entry.
 * 3. Credentials live in ~/.config/gmgn/ and are read by gmgn-cli itself.
 */

export type GmgnChainName = 'robinhood' | 'bsc' | 'base';

/** GMGN represents the chain's native asset as the zero address. */
export const GMGN_NATIVE = '0x0000000000000000000000000000000000000000' as Address;

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const DEFAULT_TIMEOUT_MS = 30_000;

export class GmgnError extends Error {
  constructor(message: string, readonly stderr?: string) {
    super(message);
    this.name = 'GmgnError';
  }
}

/** 429. `resetAt` is a unix seconds timestamp when GMGN reports one. */
export class GmgnRateLimitError extends GmgnError {
  constructor(message: string, readonly resetAt: number | null) {
    super(message);
    this.name = 'GmgnRateLimitError';
  }
}

export function gmgnChainName(chainId: SupportedChainId): GmgnChainName {
  if (chainId === 56) return 'bsc';
  if (chainId === 8453) return 'base';
  return 'robinhood';
}

export function assertGmgnAddress(value: string, label = 'address'): Address {
  if (typeof value !== 'string' || !ADDRESS_RE.test(value)) {
    throw new GmgnError(
      `Invalid ${label} for gmgn-cli: ${JSON.stringify(String(value).slice(0, 64))}`,
    );
  }
  return value as Address;
}

/** Positive integer amount in the token's smallest unit. */
function assertRawAmount(value: bigint, label = 'amount'): string {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new GmgnError(`Invalid ${label} for gmgn-cli: ${String(value)}`);
  }
  return value.toString();
}

/** gmgn-cli takes slippage as an integer percent 0-100. */
function assertSlippagePct(pct: number): string {
  const n = Math.round(pct);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new GmgnError(`Slippage must be an integer percent 0-100, got ${pct}`);
  }
  return String(n);
}

/**
 * How to spawn gmgn-cli.
 *
 * On Windows, `npm i -g gmgn-cli` installs a bash shim (`gmgn-cli`) plus
 * `gmgn-cli.cmd`. Node `execFile` does not run either (ENOENT / EINVAL) because
 * it does not use a shell and cannot spawn batch files. Resolve the JS entry
 * and run it with this process's `node` instead — still argv-only, no shell.
 */
type CliInvocation = { file: string; prefix: string[] };

let cachedInvocation: CliInvocation | undefined;

function gmgnJsBesideShim(dir: string): string | null {
  const js = path.join(dir, 'node_modules', 'gmgn-cli', 'dist', 'index.js');
  return existsSync(js) ? js : null;
}

function resolveNpmGlobalJs(): string | null {
  const dirs: string[] = [];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir) dirs.push(dir);
  }
  const seen = new Set<string>();
  for (const dir of dirs) {
    const key = path.normalize(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const js = gmgnJsBesideShim(dir);
    if (js) return js;
  }
  return null;
}

function viaNode(js: string): CliInvocation {
  return { file: process.execPath, prefix: [js] };
}

function resolveCliInvocation(): CliInvocation {
  const configured = process.env.GMGN_CLI_PATH?.trim();

  if (configured) {
    if (/\.[cm]?js$/i.test(configured)) return viaNode(configured);
    const beside = gmgnJsBesideShim(path.dirname(configured));
    if (beside) return viaNode(beside);
    if (
      process.platform === 'win32' &&
      !path.isAbsolute(configured) &&
      !configured.includes('/') &&
      !configured.includes('\\')
    ) {
      const js = resolveNpmGlobalJs();
      if (js) return viaNode(js);
    }
    return { file: configured, prefix: [] };
  }

  if (process.platform === 'win32') {
    const js = resolveNpmGlobalJs();
    if (js) return viaNode(js);
  }

  return { file: 'gmgn-cli', prefix: [] };
}

function cliInvocation(): CliInvocation {
  if (!cachedInvocation) cachedInvocation = resolveCliInvocation();
  return cachedInvocation;
}

function cliTried(): string {
  const inv = cliInvocation();
  return inv.prefix[0] ?? inv.file;
}

function extractResetAt(text: string): number | null {
  const m = /"?reset_at"?\s*[:=]\s*"?(\d{9,13})"?/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return n > 1e12 ? Math.floor(n / 1000) : n;
}

function looksRateLimited(text: string): boolean {
  return /\b429\b|rate.?limit|too many requests|RATE_LIMIT_BANNED/i.test(text);
}

/**
 * GMGN rate-limit = **ban per-IP** (`error=RATE_LIMIT_BANNED`), bukan 429 lewat.
 * Body-nya prosa: `Rate limit resets at 2026-10-03 09:52:54 GMT+07:00 (~80s remaining)`.
 * Terukur 2026-10-03: 12 request paralel → 12×429, dan tiap request SELAMA ban
 * menaikkan window (24s → 80s). Jadi strategi yang benar adalah **stop total**
 * sampai reset (bukan retry-with-backoff, yang justru memperpanjang ban).
 */
function parseBanMs(text: string): number | null {
  const m = /~(\d{1,5})\s*s(?:ec(?:onds?)?)?\s*remaining/i.exec(text);
  if (m) return Number(m[1]) * 1000;
  const r = extractResetAt(text);
  if (r) return Math.max(0, r * 1000 - Date.now());
  return null;
}

// ── pace gate + ban gate + cache (semua read-only) ────────────────────────

const MIN_GAP_MS = Math.max(0, Number(process.env.GMGN_MIN_GAP_MS ?? 1_200));
const BAN_MARGIN_MS = Math.max(0, Number(process.env.GMGN_BAN_MARGIN_MS ?? 3_000));
const CACHE_DEFAULT_MS = Math.max(0, Number(process.env.GMGN_CACHE_MS ?? 0));

/** TTL cache dari env (ms). `0` = cache mati; nilai tak valid → fallback. */
function envMs(name: string, fallbackMs: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallbackMs;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallbackMs;
}

let banUntilMs = 0;
let banLoggedUntil = 0;
let banSuppressed = 0;
let banEvents = 0;
let banTotalMs = 0;
let lastCallAt = 0;
let gate: Promise<void> = Promise.resolve();

const cache = new Map<string, { at: number; value: unknown }>();
const inflightCalls = new Map<string, Promise<unknown>>();

export type GmgnGateStats = {
  bannedSec: number;
  suppressed: number;
  minGapMs: number;
  cached: number;
  /** Telemetri ban (C): berapa kali ban terdeteksi + total durasi window-nya. */
  banEvents: number;
  banTotalMs: number;
};

/** Status gate untuk log/notifikasi (jumlah request yang ditahan saat ban). */
export function gmgnGateStats(): GmgnGateStats {
  return {
    bannedSec: Math.ceil(Math.max(0, banUntilMs - Date.now()) / 1000),
    suppressed: banSuppressed,
    minGapMs: MIN_GAP_MS,
    cached: cache.size,
    banEvents,
    banTotalMs,
  };
}

/**
 * Sisa ban (ms). Dipakai copy-farm untuk memutuskan menahan kandidat atau tidak:
 * ban per-IP bersifat sementara, jadi kandidat segar layak ditunggu — kandidat
 * tua tidak. `0` = tidak ada ban aktif.
 */
export function gmgnBanRemainingMs(): number {
  return Math.max(0, banUntilMs - Date.now());
}

export function gmgnGateReset(): void {
  banUntilMs = 0;
  banLoggedUntil = 0;
  cache.clear();
  inflightCalls.clear();
}

/**
 * Reset **statistik** gate (suppressed/banEvents/banTotalMs). Dipisah dari
 * `gmgnGateReset()` supaya observabilitas produksi tidak ikut terhapus saat
 * state gate dibersihkan — dan supaya uji bisa memulai hitungan dari nol.
 */
export function gmgnGateResetStats(): void {
  banSuppressed = 0;
  banEvents = 0;
  banTotalMs = 0;
}

function noteBan(ms: number, why: string): void {
  const windowMs = Math.max(ms, 1_000) + BAN_MARGIN_MS;
  const until = Date.now() + windowMs;
  if (until <= banUntilMs) return;
  banUntilMs = until;
  banEvents += 1;
  banTotalMs += windowMs;
  if (until > banLoggedUntil) {
    banLoggedUntil = until;
    console.log(
      `[gmgn] RATE-LIMIT BAN — semua panggilan GMGN ditahan ${Math.ceil((until - Date.now()) / 1000)}s ` +
        `(${why.replace(/\s+/g, ' ').slice(0, 110)})`,
    );
  }
}

function bannedNow(label: string): GmgnRateLimitError | null {
  const left = banUntilMs - Date.now();
  if (left <= 0) return null;
  banSuppressed += 1;
  return new GmgnRateLimitError(
    `GMGN rate-limit ban aktif ${Math.ceil(left / 1000)}s — ${label} tidak dikirim ` +
      `(kirim request saat ban memperpanjang ban)`,
    Math.floor((Date.now() + left) / 1000),
  );
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Serialize + jarakkan panggilan GMGN supaya tidak memicu ban. */
async function paceGate(): Promise<() => void> {
  const prev = gate;
  let release!: () => void;
  gate = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  const wait = lastCallAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleepMs(wait);
  lastCallAt = Date.now();
  return release;
}

function gmgnAuthHint(blob: string): string | null {
  if (/AUTH_TIMESTAMP_EXPIRED|timestamp expired/i.test(blob)) {
    return (
      'GMGN auth: timestamp expired — sync Windows clock (Settings → Time → Sync now, or run w32tm /resync as admin). ' +
      'GMGN signs requests with your PC time; skew vs server causes 401 even with a valid API key.'
    );
  }
  if (/api.?key|unauthorized|401|403|not configured|login|sign/i.test(blob)) {
    return (
      'GMGN auth failed — configure API key in ~/.config/gmgn/ (gmgn-cli config).\n' +
      'Note: GMGN_API_KEY in .env is NOT used; gmgn-cli reads ~/.config/gmgn/ only.'
    );
  }
  return null;
}

/**
 * Run gmgn-cli and parse the `--raw` JSON output.
 *
 * Some subcommands return the payload bare (`token info`), others wrap it in a
 * `{ code, data }` envelope (`market trending`). Both are unwrapped here.
 */
function makeRateLimit(args: string[], blob: string): GmgnRateLimitError {
  const banMs = parseBanMs(blob) ?? 60_000;
  noteBan(banMs, blob);
  return new GmgnRateLimitError(
    `gmgn-cli rate limited (${args[0]} ${args[1] ?? ''})`.trim(),
    Math.floor((Date.now() + banMs) / 1000),
  );
}

export async function gmgnJson<T>(
  args: string[],
  opts: { timeoutMs?: number; cacheMs?: number } = {},
): Promise<T> {
  const label = `${args[0] ?? ''} ${args[1] ?? ''}`.trim();
  const cacheMs = Math.max(0, opts.cacheMs ?? CACHE_DEFAULT_MS);
  const key = `${cliTried()}::${args.join(' ')}`;

  // Cache + single-flight hanya untuk panggilan read-only yang mengaktifkan cacheMs.
  // (quote/swap/order tidak di-cache: default CACHE_DEFAULT_MS = 0.)
  if (cacheMs > 0) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.value as T;
    const running = inflightCalls.get(key);
    if (running) return (await running) as T;
  }

  const job = gmgnJsonUncached<T>(args, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, label);
  if (cacheMs > 0) {
    inflightCalls.set(key, job as Promise<unknown>);
    job
      .then((v) => cache.set(key, { at: Date.now(), value: v }))
      .catch(() => {})
      .finally(() => {
        if (inflightCalls.get(key) === (job as unknown)) inflightCalls.delete(key);
      });
  }
  return job;
}

async function gmgnJsonUncached<T>(
  args: string[],
  timeout: number,
  label: string,
): Promise<T> {
  // Ban gate: JANGAN kirim request selama ban (tiap request memperpanjang ban).
  const banned = bannedNow(label);
  if (banned) throw banned;

  const release = await paceGate();
  let stdout = '';
  let stderr = '';

  const { file, prefix } = cliInvocation();
  try {
    const r = await pExecFile(file, [...prefix, ...args], {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    });
    stdout = r.stdout;
    stderr = r.stderr;
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string; code?: number };
    stdout = err.stdout ?? '';
    stderr = err.stderr ?? '';
    const blob = `${stdout}\n${stderr}\n${err.message}`;
    if (looksRateLimited(blob)) {
      throw makeRateLimit(args, blob);
    }
    if (/ENOENT|EINVAL/.test(err.message)) {
      throw new GmgnError(
        `gmgn-cli not found (tried "${cliTried()}"). Install it or set GMGN_CLI_PATH.\n` +
          `On Windows, npm's gmgn-cli.cmd cannot be spawned by execFile — the bot looks for node_modules/gmgn-cli/dist/index.js.\n` +
          `Zapout / screener need gmgn-cli + a GMGN API key in ~/.config/gmgn/.`,
      );
    }
    // Auth / missing key / clock skew
    const authHint = gmgnAuthHint(blob);
    if (authHint) {
      throw new GmgnError(`${authHint}\n${(stderr || err.message).slice(0, 200)}`, stderr);
    }
    throw new GmgnError(
      `gmgn-cli ${args.slice(0, 2).join(' ')} failed: ${(stderr || err.message).slice(0, 400)}`,
      stderr,
    );
  } finally {
    release();
  }

  if (looksRateLimited(stdout)) {
    throw makeRateLimit(args, stdout);
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new GmgnError(`gmgn-cli ${args.slice(0, 2).join(' ')} returned no output`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new GmgnError(
      `gmgn-cli ${args.slice(0, 2).join(' ')} returned non-JSON: ${trimmed.slice(0, 300)}`,
    );
  }

  if (parsed && typeof parsed === 'object' && 'code' in parsed && 'data' in parsed) {
    const env = parsed as { code: number; data: unknown; msg?: string; message?: string };
    if (env.code !== 0) {
      const msg = env.msg ?? env.message ?? 'unknown';
      const authHint = gmgnAuthHint(String(msg));
      if (authHint) {
        throw new GmgnError(`${authHint} (${env.code}: ${msg})`);
      }
      if (/api.?key|unauthorized|auth|401|403/i.test(String(msg))) {
        throw new GmgnError(
          `GMGN auth failed (${env.code}): ${msg}. Configure ~/.config/gmgn/ — gmgn-cli config.`,
        );
      }
      throw new GmgnError(
        `gmgn-cli ${args.slice(0, 2).join(' ')} error ${env.code}: ${msg}`,
      );
    }
    return env.data as T;
  }

  return parsed as T;
}

// ── token info ────────────────────────────────────────────────────────────

export type GmgnTokenInfo = {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  holder_count: number;
  total_supply: string;
  circulating_supply: string;
  liquidity: string;
  /** Cumulative LP fees (chain native units) — same metric as trending gas_fee */
  total_fee: string;
  trade_fee: string;
  biggest_pool_address: string;
  creation_timestamp: number;
  open_timestamp: number;
  launchpad: string;
  price: {
    price: string;
    price_1h: string;
    price_24h: string;
    buys_24h: number;
    sells_24h: number;
    swaps_24h: number;
    volume_1h: string;
    volume_24h: string;
  };
  pool?: {
    pool_address: string;
    quote_address: string;
    quote_symbol: string;
    exchange: string;
    token0_address: string;
    token1_address: string;
  };
};

export async function gmgnTokenInfo(
  chainId: SupportedChainId,
  token: Address,
): Promise<GmgnTokenInfo> {
  const addr = assertGmgnAddress(token, 'token');
  return gmgnJson<GmgnTokenInfo>(
    ['token', 'info', '--chain', gmgnChainName(chainId), '--address', addr, '--raw'],
    // Info token = read-only & statis per window → cache 2 menit (hemat kuota GMGN).
    { cacheMs: envMs('GMGN_INFO_CACHE_MS', 120_000) },
  );
}

// ── token security ────────────────────────────────────────────────────────

export type GmgnTokenSecurity = {
  address: string;
  is_honeypot: boolean;
  is_open_source: boolean;
  is_blacklist: boolean;
  is_renounced: boolean;
  can_not_sell: number;
  buy_tax: string;
  sell_tax: string;
  top_10_holder_rate: string;
  burn_ratio: string;
  rug_ratio?: string;
  flags?: string[];
};

export async function gmgnTokenSecurity(
  chainId: SupportedChainId,
  token: Address,
): Promise<GmgnTokenSecurity> {
  const addr = assertGmgnAddress(token, 'token');
  return gmgnJson<GmgnTokenSecurity>(
    ['token', 'security', '--chain', gmgnChainName(chainId), '--address', addr, '--raw'],
    // Security = gerbang keputusan & nilainya stabil; cache 10 menit. Kandidat
    // berulang untuk token yang sama (HARMONIC 3×) tak perlu menembak GMGN lagi.
    { cacheMs: envMs('GMGN_SEC_CACHE_MS', 600_000) },
  );
}

// ── swap quote ────────────────────────────────────────────────────────────

export type GmgnQuote = {
  input_token: string;
  output_token: string;
  input_amount: string;
  output_amount: string;
  min_output_amount: string;
  slippage: number;
  tx: {
    chain_id: number;
    to: string;
    from_address: string;
    value: string;
    data: string;
    gas_limit?: number;
    deadline?: number;
    amount_in: string;
    amount_out: string;
    amount_min_out: string;
    amount_in_usd?: number | string;
    amount_out_usd?: number | string;
    input_token_address: string;
    output_token_address: string;
    type?: string;
  };
};

/**
 * Quote a swap. Read-only — API key only, no private key, nothing broadcast.
 * Response carries a complete unsigned transaction for local signing.
 */
export async function gmgnQuote(params: {
  chainId: SupportedChainId;
  from: Address;
  inputToken: Address;
  outputToken: Address;
  amountRaw: bigint;
  slippagePct: number;
}): Promise<GmgnQuote> {
  const args = [
    'order',
    'quote',
    '--chain',
    gmgnChainName(params.chainId),
    '--from',
    assertGmgnAddress(params.from, 'from'),
    '--input-token',
    assertGmgnAddress(params.inputToken, 'input-token'),
    '--output-token',
    assertGmgnAddress(params.outputToken, 'output-token'),
    '--amount',
    assertRawAmount(params.amountRaw),
    '--slippage',
    assertSlippagePct(params.slippagePct),
    '--raw',
  ];
  return gmgnJson<GmgnQuote>(args);
}

// ── managed swap (GMGN signs) ─────────────────────────────────────────────

export type GmgnManagedSwapResult = {
  order_id?: string;
  orderId?: string;
  hash?: string;
  tx_hash?: string;
  status?: string;
};

export async function gmgnManagedSwap(params: {
  chainId: SupportedChainId;
  from: Address;
  inputToken: Address;
  outputToken: Address;
  amountRaw: bigint;
  slippagePct: number;
}): Promise<GmgnManagedSwapResult> {
  if (process.env.GMGN_ALLOW_AUTOMATED_TRADES !== '1') {
    throw new GmgnError(
      'Managed swap needs GMGN_ALLOW_AUTOMATED_TRADES=1 — gmgn-cli refuses non-interactive swaps otherwise.',
    );
  }
  const args = [
    'swap',
    '--chain',
    gmgnChainName(params.chainId),
    '--from',
    assertGmgnAddress(params.from, 'from'),
    '--input-token',
    assertGmgnAddress(params.inputToken, 'input-token'),
    '--output-token',
    assertGmgnAddress(params.outputToken, 'output-token'),
    '--amount',
    assertRawAmount(params.amountRaw),
    '--slippage',
    assertSlippagePct(params.slippagePct),
    '--yes',
    '--raw',
  ];
  return gmgnJson<GmgnManagedSwapResult>(args, { timeoutMs: 60_000 });
}

export type GmgnOrder = {
  status?: string;
  hash?: string;
  tx_hash?: string;
  report?: {
    input_amount?: string;
    output_amount?: string;
  };
};

export async function gmgnOrderGet(
  chainId: SupportedChainId,
  orderId: string,
): Promise<GmgnOrder> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)) {
    throw new GmgnError(`Invalid order id: ${orderId.slice(0, 64)}`);
  }
  return gmgnJson<GmgnOrder>([
    'order',
    'get',
    '--chain',
    gmgnChainName(chainId),
    '--order-id',
    orderId,
    '--raw',
  ]);
}

// ── market trending ───────────────────────────────────────────────────────

export type GmgnTrendingInterval = '1m' | '5m' | '1h' | '6h' | '24h';

export type GmgnTrendingToken = {
  address: string;
  symbol: string;
  name: string;
  price: number;
  price_change_percent?: number;
  price_change_percent1h?: number;
  volume: number;
  liquidity: number;
  market_cap: number;
  holder_count: number;
  swaps?: number;
  buys?: number;
  sells?: number;
  /** KOL / renowned wallet count */
  renowned_count: number;
  smart_degen_count?: number;
  /** Cumulative fees (native units) — same as token info total_fee */
  gas_fee: number;
  top_10_holder_rate?: number;
  is_honeypot?: number | boolean;
  chain?: string;
  logo?: string;
  twitter_username?: string;
  website?: string;
  launchpad_platform?: string;
  rank?: number;
};

export type GmgnMarketTrendingParams = {
  chainId: SupportedChainId;
  interval: GmgnTrendingInterval;
  limit?: number;
  orderBy?: string;
  direction?: 'asc' | 'desc';
};

/**
 * `market trending` returns `{ rank: GmgnTrendingToken[] }` after envelope unwrap.
 */
export async function gmgnMarketTrending(
  params: GmgnMarketTrendingParams,
): Promise<GmgnTrendingToken[]> {
  const limit = Math.min(100, Math.max(1, Math.round(params.limit ?? 100)));
  const args: string[] = [
    'market',
    'trending',
    '--chain',
    gmgnChainName(params.chainId),
    '--interval',
    params.interval,
    '--limit',
    String(limit),
    '--raw',
  ];

  // NOTE: gmgn-cli `market trending` has NO numeric threshold flags
  // (no --min-volume / --min-marketcap / --min-renowned-count / --min-gas-fee).
  // Those thresholds are applied client-side in screener.ts (applyClientFilters).

  if (params.orderBy && /^[a-z0-9_]+$/i.test(params.orderBy)) {
    args.push('--order-by', params.orderBy);
  }
  if (params.direction === 'asc' || params.direction === 'desc') {
    args.push('--direction', params.direction);
  }

  const data = await gmgnJson<{ rank?: GmgnTrendingToken[] } | GmgnTrendingToken[]>(args, {
    timeoutMs: 45_000,
  });

  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray(data.rank)) return data.rank;
  return [];
}
