import { Bot, InlineKeyboard, InputFile, type Context } from 'grammy';
import {
  CHAINS,
  RANGE_PRESETS,
  SUPPORTED_CHAIN_IDS,
  assertAddress,
  config,
  depositAssets,
  dexCode,
  dexLabel,
  isSupportedChainId,
  parseDexCode,
  primaryStableAddress,
  primaryStableSymbol,
  txUrl,
  type DexId,
  type SupportedChainId,
} from '../config.js';
import { requireAuth } from './auth.js';
import {
  isTelegram429,
  muteTelegramFromError,
  telegramSendMuted,
} from './telegramLimit.js';
import {
  rugLineFromVerdict,
  rugScanAwait,
  rugScanCached,
  rugScanKick,
  rugScanPromise,
} from './rugScan.js';
import {
  getSession,
  resetFlow,
  clearBridgeSession,
  clearSwapSession,
  clearRevokeSession,
  clearWrapSession,
  clearWalletSession,
  syncSessionFromPrefs,
  type UserSession,
} from './session.js';
import { getHotWalletAddress, getPublicClient } from '../chain/clients.js';
import {
  crossCheckNote,
  privilegeLine,
  privilegeReport,
  type PrivRead,
  type PrivReport,
  type PrivStats,
} from '../chain/priv.js';
import {
  transferBetweenWallets,
  getTransferableNative,
} from '../chain/transfer.js';
import {
  listWallets,
  getActiveWallet,
  getActiveWalletId,
  setActiveWallet,
  generateWallet,
  importWallet,
  removeWallet,
  renameWallet,
  getWalletById,
  formatWalletLine,
  shortAddress,
  normalizePk,
} from '../wallet/keys.js';
import {
  isAddressHex,
  isV4PoolIdHex,
  listPoolsForToken,
  resolveListedPoolFromPaste,
  type ListedPool,
} from '../chain/pools.js';
import { describeMintPreview, mintSingleSided } from '../chain/mint.js';
import { antiLvrPreviewLine2 } from './lpAntiLvrGate.js';
import { adviseForPool } from './strategyAdvice.js';
import { alignRangeWithAutoMode, resolveAdviceTarget } from '../chain/strategyAdvisor.js';
import { formatPositionLine, listPositions, listPositionsFast } from '../chain/positions.js';
import { claimFees, closeLadder, closePosition } from '../chain/close.js';
import { registerCopyFarm } from './copyFarmWatcher.js';
import { parseAmtInput } from './amtInput.js';
import { DUMP_TO_FILL_WARN_PCT, formatCompactRange, uniswapPositionUrl } from '../chain/prices.js';
import {
  formatUnits,
  getTokenBalance,
  getTokenMeta,
  parsePercentOfBalance,
  humanToFloat,
  humanToRaw,
} from '../chain/tokens.js';
import {
  getEffectiveDepositBalance,
  getNativeBalance,
  getWrappableNative,
  wrapNative,
  unwrapNative,
} from '../chain/wrap.js';
import { formatUsd, getTokenPriceUsd, valueUsd } from '../price/dexscreener.js';
import {
  markClosed,
  recordLedger,
  recordOpenPosition,
  setUserPrefs,
  getUserPrefs,
  getCopyFarm,
  setPositionLabel,
  formatSizePref,
  FIXED_AMOUNT_PRESETS,
  MIN_TVL_PRESETS,
  getTrackedPosition,
  listTrackedPositions,
  setPositionTpSl,
  listTpSlEnrolledPositions,
  parseWidthPercent,
  parseUpsidePercent,
  parseMinTvlUsd,
  groupByLadder,
  listLadderPositions,
  getLadderIdFor,
  getFlipLineageFor,
  parseFillPercent,
  type LiquidityStrategy,
  type AskWidthMode,
} from '../db/index.js';
import { LADDER_RUNGS } from '../chain/ladder.js';
import {
  checkMemeSecurity,
  manualMintGate,
  securityLineFromVerdict,
  compactGateLine,
  type ManualMintAction,
  type SecurityVerdict,
} from '../chain/copyFarm.js';
import { computeLadderFill, ladderAvgPriceUsd, resolveAskRange } from '../chain/flip.js';
import {
  executeFlipLadder,
  findPendingFlip,
  resumePendingFlip,
} from './flipService.js';
import {
  computeLadderPnl,
  computePositionPnl,
  portfolioSummary,
  buildPositionHistory,
} from '../pnl/compute.js';
import { renderPnlCard } from '../pnl/card.js';
import type { Address, Hex } from 'viem';

/** Confirm-mint keyboard: refresh recomputes range + spot from live pool tick. */
function mintConfirmKeyboard(opts?: {
  extras?: boolean;
  /** Show mismatch-aware primary button */
  priceMismatch?: boolean;
  /** Suggested range width from Range Advisor; button hidden when equal/undefined. */
  suggestWidth?: number | null;
  /** Saran strategi+range bisa diterapkan eksplisit ke sesi preview (bukan global). */
  followAdvice?: boolean;
}): InlineKeyboard {
  const extras = opts?.extras !== false;
  const primary = opts?.priceMismatch
    ? { label: '⚠️ Review price risk', cb: 'mint:confirm' }
    : { label: '✅ Confirm mint', cb: 'mint:confirm' };
  const kb = new InlineKeyboard()
    .text(primary.label, primary.cb)
    .text('🔄 Refresh', 'mint:refresh')
    .row()
    .text('❌ Cancel', 'mint:cancel');
  if (extras) {
    kb.text('⚙️ Width…', 'pool:pickwidth').text('💱 Asset…', 'pool:pickasset');
    if (secButtonEnabled()) kb.row().text('🔍 Cek keamanan', 'sec:check');
  }
  if (opts?.followAdvice) {
    kb.row().text('🎯 Ikuti semua saran', 'mint:follow_advice');
  }
  const suggestWidth = opts?.suggestWidth;
  if (typeof suggestWidth === 'number' && Number.isFinite(suggestWidth)) {
    kb.row().text(`📏 Pakai saran ${suggestWidth}%`, 'mint:use_suggested_width');
  }
  return kb;
}

/** Second-step keyboard when pool/range ≠ DexScreener market */
function mintMismatchKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('⚠️ Confirm anyway — mint', 'mint:confirm:force')
    .row()
    .text('🔄 Refresh prices', 'mint:refresh')
    .text('❌ Cancel', 'mint:cancel');
}

/** Keyboard shown when the manual mint is blocked by the token security gate. */
function mintUnsafeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('⚠️ Mint anyway — bypass security', 'mint:unsafe:go')
    .row()
    .text('❌ Cancel', 'mint:cancel');
}

/** Keyboard shown when CREATE V4 POOL + MINT is blocked by the token security gate. */
function createV4UnsafeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('⚠️ Mint anyway — bypass security', 'createv4:unsafe:go')
    .row()
    .text('❌ Cancel', 'createv4:cancel');
}

/** Keyboard preview CREATE V4 + MINT (termasuk cek keamanan on-demand). */
function createV4PreviewKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text('✅ Create pool + mint', 'createv4:go')
    .text('💱 Change fee', 'createv4:preview')
    .row()
    .text('❌ Cancel', 'createv4:cancel');
  if (secButtonEnabled()) kb.row().text('🔍 Cek keamanan', 'sec:check');
  return kb;
}

/** Hasil gerbang keamanan jalur mint manual (mint pool lama / create v4). */
type SecGateResult = {
  action: ManualMintAction;
  reason?: string;
  lines: string[];
  stats?: SecurityVerdict['stats'];
  /** Bukti on-chain (opsi #3): hak istimewa token dibaca dari bytecode, bukan label GMGN. */
  privLine?: string | null;
  /** true bila pasangan token tak terdeteksi (jalur tak bisa menilai apa pun). */
  skipped?: boolean;
};

/**
 * Saklar tampilan hasil cek token di jalur mint manual. Default ON — hasil cek SELALU
 * tampil (termasuk `pass`) supaya operator bisa membedakan "gerbang jalan lalu lolos"
 * dari "gerbang tidak jalan". `CF_MINT_SEC_SHOW=off` → perilaku lama (pass senyap).
 */
function secShowEnabled(): boolean {
  const v = (process.env.CF_MINT_SEC_SHOW ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/**
 * Saklar tombol "🔍 Cek keamanan" di kartu preview mint manual. ON secara default;
 * panggilan GMGN hanya terjadi SAAT tombol ditekan (preview sendiri nol panggilan).
 * `CF_MINT_SEC_BTN=off` → tombol hilang (perilaku pra-patch).
 */
function secButtonEnabled(): boolean {
  const v = (process.env.CF_MINT_SEC_BTN ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/**
 * Saklar mode KETAT gerbang token: `renounced=false` / `openSource=false` → hasil cek
 * jadi `warn` (BUKAN `block`). Menutup celah "token aman SEKARANG, jebakan BESOK":
 * owner yang belum renounce masih bisa mengubah tax/blacklist SETELAH kita mint, dan
 * kontrak yang belum open-source bisa menyimpan hak tersembunyi (setTax / proxy upgrade)
 * yang tak terbaca oleh uji honeypot sesaat.
 *
 * Default ON karena sifatnya WARN-only — tidak menahan mint, cuma menambah peringatan.
 * `CF_MINT_SEC_STRICT=off` → kembali persis ke perilaku sebelumnya.
 */
function secStrictEnabled(): boolean {
  const v = (process.env.CF_MINT_SEC_STRICT ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/**
 * Gerbang keamanan token untuk MINT MANUAL (paste CA → ✅ Confirm mint).
 *
 * Jalur copy-farm punya gerbangnya sendiri (`analyzePosition` → `gateFailure` → pagar
 * `refuse copy` di `executeCopy`). Di jalur manual token dipilih operator sendiri, jadi:
 *  - `block` → mint DITAHAN sampai tombol "Mint anyway" ditekan (bypass eksplisit + ter-log).
 *  - `warn`  → GMGN tak dapat dicek (rate-limit / not-found) → mint lanjut, tapi dicatat.
 *  - `pass`  → lolos (hasilnya tetap DITAMPILKAN lewat `securityLineFromVerdict`).
 */
/**
 * Saklar cek hak istimewa ON-CHAIN (opsi #3). Default ON. `off` → nol panggilan RPC tambahan.
 */
function privEnabled(): boolean {
  return String(process.env.CF_PRIV_CHECK ?? 'on').toLowerCase() !== 'off';
}

/** Cache 60 s per (chain,token): preview sering diulang, kuota RPC publik bersama itu terbatas. */
const privCache = new Map<string, { at: number; rep: PrivReport | null; err: string | null }>();

/** Adaptor klien minimal → privilegeReport bisa dites offline (fixture, tanpa RPC). */
function privReadFor(chainId: SupportedChainId): PrivRead {
  const c = getPublicClient(chainId);
  return {
    getCode: (a) => c.getCode({ address: a }),
    getStorageAt: (a, slot) => c.getStorageAt({ address: a, slot: slot as Hex }),
    call: async (a, data) => (await c.call({ to: a, data }))?.data,
  };
}

/**
 * Baris bukti on-chain untuk token meme. FAIL-SOFT: error/timeout → baris jujur "tak terbaca",
 * dan TIDAK PERNAH menahan mint (filosofi sama dengan gerbang lain).
 */
async function privLineForToken(
  chainId: SupportedChainId,
  token?: Address,
  stats?: PrivStats,
): Promise<string | null> {
  if (!privEnabled() || !token || !chainId) return null;
  const key = `${chainId}:${String(token).toLowerCase()}`;
  const hit = privCache.get(key);
  let rep: PrivReport | null = null;
  let err: string | null = null;
  if (hit && Date.now() - hit.at < 60_000) {
    rep = hit.rep;
    err = hit.err;
  } else {
    try {
      rep = await Promise.race([
        privilegeReport(privReadFor(chainId), token),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 8_000)),
      ]);
    } catch {
      err = 'timeout';
    }
    privCache.set(key, { at: Date.now(), rep, err });
  }
  if (err || !rep) return '⚠️ On-chain: tak terbaca (timeout/RPC)';
  const line = privilegeLine(rep);
  // Baris SILANG (opsi #1): label GMGN vs bukti bytecode. Catatan saja — TIDAK menahan mint.
  const note = crossCheckNote(stats, rep);
  return note ? `${line}\n${note}` : line;
}

/** Gabung baris cek GMGN + bukti on-chain jadi satu teks. */
function secText(sec: SecGateResult): string | null {
  // `block` → alasan WAJIB tampil di render ringkas (preview + 🔍 Cek keamanan); bug
  // 2026-10-10: kartu block muncul TANPA alasan, cuma keyboard bypass. Logika gabungnya
  // dipindah ke `compactGateLine` (murni) supaya bisa dites tanpa RPC.
  return compactGateLine(sec);
}

async function securityGateForTokens(
  chainId: SupportedChainId,
  t0?: Address,
  t1?: Address,
): Promise<SecGateResult> {
  if (!chainId || !t0 || !t1) return { action: 'pass', lines: [], skipped: true };
  try {
    const cf = getCopyFarm();
    const verdict = await checkMemeSecurity(chainId, t0, t1, cf.maxTaxPct, {
      maxTop10Pct: cf.maxTop10Pct ?? 0,
    });
    const g = manualMintGate({
      ok: verdict.ok,
      reason: verdict.reason,
      transient: verdict.transient,
      strict: secStrictEnabled(),
      renounced: verdict.stats?.renounced,
      openSource: verdict.stats?.openSource,
    });
    return {
      action: g.action,
      reason: g.reason,
      lines: verdict.lines ?? [],
      stats: verdict.stats,
      privLine: await privLineForToken(chainId, verdict.meme, verdict.stats),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Error di luar dugaan: JANGAN blokir mint manual — cukup diperingatkan.
    return { action: 'warn', reason: `security check error: ${msg.slice(0, 160)}`, lines: [] };
  }
}

/** Gerbang MINT MANUAL biasa: token diambil dari pool yang sudah dipilih. */
async function manualMintSecurityGate(s: UserSession): Promise<SecGateResult> {
  const pool = s.selectedPool;
  const t0 = (pool?.poolKey?.currency0 ?? pool?.token0) as Address | undefined;
  const t1 = (pool?.poolKey?.currency1 ?? pool?.token1) as Address | undefined;
  return securityGateForTokens(s.chainId, t0, t1);
}

/**
 * Gerbang CREATE V4 POOL + MINT (token belum punya pool → meme + deposit).
 * Eksposur BARU ke pool yang baru dibuat = paling rawan honeypot/rug, jadi
 * aturannya sama dengan mint manual: flag keras → block (+ bypass eksplisit).
 */
async function manualCreateV4SecurityGate(s: UserSession): Promise<SecGateResult> {
  const meme = (s.createV4Meme ?? s.tokenCa) as Address | undefined;
  const quote = (s.depositToken ?? s.createV4Quote) as Address | undefined;
  return securityGateForTokens(s.chainId, meme, quote);
}

/** Live mint preview text (range + DexScreener market in parens) for confirm / refresh. */
async function buildMintConfirmMessage(
  s: UserSession,
): Promise<{
  text: string;
  priceMismatch: boolean;
  dumpExtreme: boolean;
  rangeSuggestedWidth: number | null;
  followAdvice: boolean;
}> {
  if (!s.chainId || !s.selectedPool || !s.depositToken) {
    throw new Error('Session incomplete — pick pool and deposit asset again');
  }
  const pool = s.selectedPool;
  const { advice, volume24hUsd } = await adviseForPool(s.chainId, pool, s.depositToken, s.widthPercent, {
    userStrategy: s.strategy,
    userManualBidAskMode: s.manualBidAskMode,
    lane: 'preview',
  });
  const adviceTarget = resolveAdviceTarget(advice, {
    strategy: s.strategy,
    manualBidAskMode: s.manualBidAskMode,
    widthPercent: s.widthPercent,
  });
  s.adviceFollowAvailable = adviceTarget.hasChanges;
  const suggestedWidth = advice.range.widthPercent;
  s.rangeSuggestedWidth =
    suggestedWidth != null && Math.abs(suggestedWidth - s.widthPercent) >= 0.01
      ? suggestedWidth
      : undefined;
  const preview = await describeMintPreview({
    chainId: s.chainId,
    poolAddress: pool.poolAddress,
    depositToken: s.depositToken,
    balancePercent: s.balancePercent,
    sizeMode: s.sizeMode,
    fixedAmountHuman: s.fixedAmountHuman,
    widthPercent: s.widthPercent,
    strategy: s.strategy,
    manualBidAskMode: s.manualBidAskMode,
    poolTvlUsd: pool.tvlUsd,
    poolVolume24hUsd: volume24hUsd,
    rangeSuggestedWidthPercent: suggestedWidth,
    protocol: pool.protocol,
    poolKey: pool.poolKey,
    poolId: pool.poolId,
  });
  // Baris Range Advisor harus konsisten dengan mode Auto yang benar-benar dipilih.
  const shownAdvice = alignRangeWithAutoMode(
    advice,
    s.strategy === 'bidask' && s.manualBidAskMode === 'auto'
      ? preview.manualBidAskResolved
      : undefined,
    s.widthPercent,
  );
  s.mintPriceMismatch = preview.priceMismatch;
  if (s.strategy === 'bidask' && s.manualBidAskMode === 'auto') {
    s.resolvedManualBidAskMode = preview.manualBidAskResolved ?? 'ladder';
    s.manualBidAskAutoNote = preview.manualBidAskAutoNote;
  } else {
    s.resolvedManualBidAskMode = undefined;
    s.manualBidAskAutoNote = undefined;
  }
  // Dump-ekstrem (gate #4, audit 02/11): buy-dip yang butuh dump ≥ ambang lagi untuk terisi.
  // Bukan blok — menaikkan kartu ke konfirmasi kedua (sama seperti priceMismatch).
  const dumpExtreme =
    preview.dumpToFillPct != null && preview.dumpToFillPct >= DUMP_TO_FILL_WARN_PCT;
  const ver =
    pool.protocol === 'v4'
      ? 'v4'
      : pool.dex === 'pancakeswap'
        ? 'PCS v3'
        : 'UNI v3';
  const tvl =
    pool.tvlUsd >= 1000
      ? `$${(pool.tvlUsd / 1000).toFixed(1)}k`
      : `$${pool.tvlUsd.toFixed(0)}`;
  const dep = s.depositSymbol ?? 'token';
  // Baris info Anti-LVR (warning-only, 30/12): Tier-1 Krystal snapshot harian;
  // pool di luar top-100 → Tier-2 aproks BE dari kline gmgn (meme non-core saja).
  // Fail-open — error → tanpa baris; TIDAK mengubah alur/keyboard konfirmasi.
  const lvrLine = await antiLvrPreviewLine2(s.chainId, pool.poolAddress, {
    memeAddr: s.tokenCa,
    memeSymbol: pool.pair?.baseToken?.symbol,
  });
  const now = new Date().toISOString().slice(11, 19); // HH:MM:SS UTC
  const text =
    `Confirm mint · ${CHAINS[s.chainId].name} · ${ver}\n` +
    `${pool.otherSymbol} · fee ${((pool.fee ?? 0) / 10000).toFixed(2)}% · TVL ${tvl}\n` +
    `width ${s.widthPercent}% · size ${formatSizePref(s)} · ${dep}\n\n` +
    `${preview.text}\n\n` +
    `${shownAdvice.line}\n\n` +
    (lvrLine ? `${lvrLine}\n\n` : '') +
    `⏱ Live @ ${now} UTC — tap Refresh if price moved`;
  return {
    text,
    priceMismatch: preview.priceMismatch,
    dumpExtreme,
    rangeSuggestedWidth: s.rangeSuggestedWidth ?? null,
    followAdvice: adviceTarget.hasChanges,
  };
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout ${label} (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const HELP = `Uniswap v3/v4 LP Bot

Mint flow
1. /settings — chain · width · amount (% or real units, e.g. 50 USDG / 0.05 WETH) · deposit · auto-swaps
   (presets + Custom% / Custom fix — type any value)
2. Paste token CA → pick pool → Confirm
   or paste v4 poolId (0x+64) / v3 pool address → skip picker → Confirm
   or /screener → tap 🚀 Mint
   (optional: native→stable if pool needs stable)

Screener (GMGN trending)
1. /screener — filtered market trending on active chain
2. Defaults: 6h · vol≥$300k · KOL≥10 · fees≥0.5 · mc $500k–$50M
3. ⚙️ Filters · 🔄 Refresh · 🚀 Mint → same LP flow as paste CA
4. /alerts — 5m vol spikes every 60s (default vol≥$300k · KOL≥3 · fees≥0.5 · mc $300k–$50M)
5. Needs gmgn-cli + GMGN API key (~/.config/gmgn)

Close / zapout (GMGN)
1. /list → Close → Confirm (anti fat-finger)
2. Auto-swap (settings): OFF · →native · →stable
3. Meme legs sell via gmgn-cli (no Uniswap fallback)
4. No GMGN key → position still closes, zapout fails clearly

Bridge
1. /bridge — RH ↔ BSC ↔ Base (best of Relay + Across)
2. Pick direction → from token → to token → amount
3. Quote → Confirm (USDG/ETH/WETH · USDT/BNB/WBNB · USDC/ETH/WETH)

Swap
1. /swap — same-chain native ↔ stable (best quote) or custom CA (Uniswap)
2. /tokens — leftover memes → native via GMGN
3. Amount → Quote → Confirm

Wrap
1. /wrap — native → WETH/WBNB (keeps gas reserve)
2. /unwrap — WETH/WBNB → native
3. Optional amount: /wrap 0.05 · /unwrap all

Wallets
1. /wallet — balances · select active · generate · import PK · transfer
2. Active wallet is used for mint / swap / bridge / close

Security
1. /revoke — scan & zero unlimited approvals (Uniswap · Permit2 · Relay · Across)

Copy farm (Robinhood)
1. /copyfarm — copy LP opens from a wallet (same side, same portfolio %)
2. GMGN security must pass before mint · auto-close when they close
3. Default target 0x76450fe6…238d0 · /copyfarm on | off | 0x…

LP APR (Robinhood)
1. /apr — top pools by APR dari Krystal (chain 4663) · link pool Uniswap + 📊 chart DexScreener
2. 🟢 LP bebas (hooks 0x0) · 🔴 permissioned (mint dari EOA biasanya revert)

Kinerja wallet (LP Agent)
1. /portfolio — net worth + win rate + fee/profit all-time + posisi terbuka (chain ROBINHOOD)
2. /portfolio base | 0x… — ganti chain (ROBINHOOD/BASE) atau cek wallet lain · tombol buka LP Agent

Commands
/settings · /screener · /alerts · /apr · /portfolio · /wallet · /bridge · /swap · /wrap · /unwrap · /revoke · /list · /close [#id] · /closeall · /tokens · /pnl · /history · /generate #id · /tp #id · /add · /copyfarm · /cancel · /help

Experimental TP/SL
1. /settings → TP/SL ON · set default TP% / SL%
2. /tp #id — enroll position (optional: /tp #id 10 15)
3. Watcher polls every 30s · on hit waits 5s · if PnL still past level → auto-close
4. /tp #id off — unenroll · /tp list — enrolled

Defaults persist across sessions.`;

const ZERO_ADDRESS_POOL = '0x0000000000000000000000000000000000000000';

/**
 * Deposit/pool-side choices for manual CA flow: ONLY the two live currencies of
 * the selected pool (not the chain-wide stable list). Native 0x0 is shown as
 * wrapped, matching ensureWrapped / effective balance handling.
 */
export async function poolDepositAssets(
  chainId: SupportedChainId,
  pool: ListedPool,
): Promise<{ address: Address; symbol: string }[]> {
  const wrapped = CHAINS[chainId].wrapped as Address;
  const raw = [
    pool.poolKey?.currency0 ?? pool.token0,
    pool.poolKey?.currency1 ?? pool.token1,
  ];
  const out: { address: Address; symbol: string }[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const addr = (r.toLowerCase() === ZERO_ADDRESS_POOL ? wrapped : r) as Address;
    const k = addr.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    let symbol = shortAddress(addr);
    try {
      const meta = await getTokenMeta(chainId, addr);
      if (meta.symbol) symbol = meta.symbol;
    } catch {
      /* keep short address */
    }
    out.push({ address: addr, symbol });
  }
  return out;
}

export function createBot(): Bot {
  const bot = new Bot(config.telegramToken.trim());

  // Log every update so we can see if polling works
  bot.use(async (ctx, next) => {
    const from = ctx.from?.id;
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : undefined;
    const data = ctx.callbackQuery?.data;
    console.log(`[update] from=${from} text=${text ?? ''} cb=${data ?? ''}`);
    const t0 = Date.now();
    // Anti-bisu: kalau satu handler menggantung (scan posisi 4663 bisa 300s+ saat kuota RPC
    // habis), bot.start() sekuensial membuat SELURUH perintah berikutnya tak pernah dibaca.
    // Lepaskan update ini setelah CF_HANDLER_TIMEOUT_MS (default 45s) supaya polling lanjut;
    // handler aslinya tetap jalan sampai selesai (balasannya menyusul kalau jadi).
    const tmoMs = Number(process.env.CF_HANDLER_TIMEOUT_MS ?? 45_000);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const handlerP = next();
      handlerP.catch((e) => console.error('[late handler error]', e));
      await Promise.race([
        handlerP,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            console.log(`[slow] handler from=${from} >${tmoMs}ms — dilepas, polling lanjut`);
            void ctx
              .reply(
                '⏳ Perintah ini masih diproses (RPC 4663 lambat / kuota hop habis).\n' +
                  'Bot tetap bisa menerima perintah lain — pakai /close &lt;id&gt; (langsung) atau ulangi sebentar lagi.',
                { parse_mode: 'HTML' },
              )
              .catch(() => {});
            resolve();
          }, tmoMs);
        }),
      ]);
      settled = true;
      if (timer) clearTimeout(timer);
      console.log(`[done] from=${from} ${Date.now() - t0}ms`);
    } catch (err) {
      settled = true;
      if (timer) clearTimeout(timer);
      console.error('[handler error]', err);
      try {
        await ctx.reply(`Error: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        /* ignore */
      }
    }
  });

  bot.use(async (ctx, next) => {
    // Ignore non-private chats
    if (ctx.chat && ctx.chat.type !== 'private') {
      return;
    }
    await next();
  });

  bot.command('start', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.reply(HELP);
    await replySettings(ctx);
  });

  bot.command('help', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.reply(HELP);
  });

  bot.command('cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await ctx.reply('Flow cancelled.');
  });

  bot.command('settings', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await replySettings(ctx);
  });

  bot.command('chain', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await replySettings(ctx); // full inline menu includes chain
  });

  bot.callbackQuery(/^set:chain:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = Number(ctx.match![1]);
    if (!isSupportedChainId(id)) {
      await ctx.answerCallbackQuery({ text: 'Unsupported' });
      return;
    }
    setUserPrefs(ctx.from!.id, { chainId: id });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `${CHAINS[id].name} ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:width:(\d+(?:\.\d+)?)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const w = parseWidthPercent(ctx.match![1], NaN);
    if (!Number.isFinite(w)) {
      await ctx.answerCallbackQuery({ text: 'Invalid width' });
      return;
    }
    setUserPrefs(ctx.from!.id, { widthPercent: w });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Width ${w}% ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:strategy:(spot|bidask|dual)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const strategy = ctx.match![1] as LiquidityStrategy;
    setUserPrefs(ctx.from!.id, { strategy });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({
      text:
        strategy === 'bidask'
          ? `Bid-Ask · ${LADDER_RUNGS} rungs ✓`
          : strategy === 'dual'
            ? 'Dual-side (both tokens, v4) ✓'
            : 'Spot ✓',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:manbidask:(split|ladder|ladderToken|auto)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const mode = ctx.match![1] as 'split' | 'ladder' | 'ladderToken' | 'auto';
    setUserPrefs(ctx.from!.id, { manualBidAskMode: mode });
    const sSync = syncSessionFromPrefs(ctx.from!.id);
    sSync.resolvedManualBidAskMode = undefined;
    sSync.manualBidAskAutoNote = undefined;
    await ctx.answerCallbackQuery({
      text:
        mode === 'split'
          ? 'Manual Bid-Ask: in-range split (2 leg) ✓'
          : mode === 'ladder'
            ? 'Manual Bid-Ask: OOR ladder (5 rung) ✓'
            : mode === 'ladderToken'
              ? 'Manual Bid-Ask: token ladder + auto-swap ✓'
              : 'Manual Bid-Ask: Auto (rule-based) ✓',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:askwidth:(\d+(?:\.\d+)?)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const w = parseUpsidePercent(ctx.match![1], NaN);
    if (!Number.isFinite(w)) {
      await ctx.answerCallbackQuery({ text: 'Invalid width' });
      return;
    }
    setUserPrefs(ctx.from!.id, { askWidthPercent: w });
    await ctx.answerCallbackQuery({ text: `Ask width ${w}% ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:askmode:(mirror|fixed)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const mode = ctx.match![1] as 'mirror' | 'fixed';
    setUserPrefs(ctx.from!.id, { askWidthMode: mode });
    await ctx.answerCallbackQuery({
      text:
        mode === 'mirror'
          ? 'Ask retraces back to the bid open ✓'
          : 'Ask uses a fixed % above spot ✓',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:askwidth:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_ask_width';
    await ctx.answerCallbackQuery();
    await ctx.reply(
      'Send the ask-side upside % (1–1000), e.g. 100 to sell into a double.\n' +
        'This is how far above spot the flip ladder reaches.',
    );
  });

  bot.callbackQuery('set:autoflip:toggle', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const cur = getUserPrefs(ctx.from!.id);
    const next = !cur.autoFlip;
    setUserPrefs(ctx.from!.id, { autoFlip: next });
    await ctx.answerCallbackQuery({
      text: next ? `Auto-flip ON at ${cur.autoFlipFillPercent}% filled ✓` : 'Auto-flip OFF ✓',
    });
    await replySettings(ctx, true);
  });

  // Quick-mint otomatis: paste CA = langsung pipeline auto (/qm). Saklar perilaku,
  // bukan perintah — gate keamanan & konfirmasi mismatch tetap jalan di semua jalur.
  bot.callbackQuery('set:qmauto:toggle', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const cur = getUserPrefs(ctx.from!.id);
    const next = !cur.quickMintAuto;
    setUserPrefs(ctx.from!.id, { quickMintAuto: next });
    await ctx.answerCallbackQuery({
      text: next ? 'Quick-mint AUTO: paste CA = langsung mint ✓' : 'Quick-mint AUTO OFF ✓',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:autoflip:(\d+(?:\.\d+)?)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const pct = parseFillPercent(ctx.match![1], NaN);
    if (!Number.isFinite(pct)) {
      await ctx.answerCallbackQuery({ text: 'Invalid %' });
      return;
    }
    setUserPrefs(ctx.from!.id, { autoFlipFillPercent: pct });
    await ctx.answerCallbackQuery({ text: `Auto-flip at ${pct}% filled ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:width:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_width';
    const p = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `Send a **custom range width %** (1–99, e.g. \`15\` or \`12.5\`).\n` +
        `Current: ${p.widthPercent}%\n/cancel to abort.`,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery(/^set:mintvl:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = Number(ctx.match![1]);
    setUserPrefs(ctx.from!.id, { minTvlUsd: parseMinTvlUsd(n) });
    await ctx.answerCallbackQuery({
      text: n === 0 ? 'Min TVL: show all' : `Min TVL $${n.toLocaleString()}`,
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:mintvl:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_mintvl';
    await ctx.answerCallbackQuery();
    await ctx.reply(
      'Send min pool TVL in USD (e.g. `1500` or `0` for all pools):',
      { parse_mode: 'Markdown' },
    );
  });

  // ── Create Uniswap v4 pool (when no/insufficient pools) ─────────────
  /** Fee presets as pips (10000 = 1%) — mirrors CREATE_V4_FEE_PRESETS */
  const CREATE_FEE_BTNS = [
    { fee: 10_000, label: '1%' },
    { fee: 20_000, label: '2%' },
    { fee: 30_000, label: '3%' },
    { fee: 50_000, label: '5%' },
    { fee: 100_000, label: '10%' },
  ] as const;

  function createV4FeeKeyboard(selectedFee?: number): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (const p of CREATE_FEE_BTNS) {
      const mark = selectedFee === p.fee ? '✓ ' : '';
      kb.text(`${mark}${p.label}`, `createv4:fee:${p.fee}`);
    }
    kb.row().text('✏️ Custom fee %…', 'createv4:fee:custom').row().text('❌ Cancel', 'createv4:cancel');
    return kb;
  }

  async function showCreateV4Preview(ctx: Context, s: UserSession): Promise<void> {
    const meme = s.createV4Meme ?? s.tokenCa;
    if (!meme) throw new Error('Session expired — paste CA again');

    const prefs = getUserPrefs(ctx.from!.id);
    const quote = s.createV4Quote ?? primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
    let deposit = quote;
    if (prefs.depositMode === 'wrapped') deposit = CHAINS[s.chainId].wrapped;
    else if (prefs.depositMode === 'stable' || prefs.depositMode === 'auto') {
      deposit = primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
    }

    const { describeCreateV4Preview, CREATE_V4_FEE, suggestTickSpacingForFee } =
      await import('../chain/v4.js');
    const fee = s.createV4Fee ?? CREATE_V4_FEE;
    const spacing = s.createV4TickSpacing ?? suggestTickSpacingForFee(fee);

    const preview = await describeCreateV4Preview({
      chainId: s.chainId,
      memeToken: meme,
      depositToken: deposit,
      balancePercent: s.balancePercent,
      sizeMode: s.sizeMode,
      fixedAmountHuman: s.fixedAmountHuman,
      widthPercent: s.widthPercent,
      fee,
      tickSpacing: spacing,
    });
    s.createV4Meme = meme;
    s.createV4Quote = quote;
    s.createV4Fee = fee;
    s.createV4TickSpacing = spacing;
    s.depositToken = deposit;
    s.depositSymbol = (await getTokenMeta(s.chainId, deposit)).symbol;
    s.createV4PreviewText = preview.text;
    s.step = 'confirm_create_v4';
    // 🧬 Rug-scan: kick saat preview muncul (hasil siap saat Confirm ditekan) + tampilkan
    // cache yang sudah ada. Tanpa panggilan sinkron di preview — tidak pernah memblokir.
    rugScanKick(s.chainId, meme);
    const rugCache = rugScanCached(s.chainId, meme);
    if (rugCache) {
      s.rugScanLine = rugLineFromVerdict(rugCache);
    }
    const rugPreviewLine = s.rugScanLine;
    const previewText = rugPreviewLine ? `${preview.text}\n\n${rugPreviewLine}` : preview.text;
    s.createV4PreviewText = previewText;
    const kb = createV4PreviewKeyboard();
    try {
      await ctx.editMessageText(previewText, { reply_markup: kb });
    } catch {
      await ctx.reply(previewText, { reply_markup: kb });
    }
  }

  bot.callbackQuery('createv4:preview', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const meme = s.createV4Meme ?? s.tokenCa;
    if (!meme) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    s.createV4Meme = meme;
    s.createV4Quote = s.createV4Quote ?? primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
    s.step = 'pick_create_v4_fee';
    await ctx.answerCallbackQuery();
    const text =
      `🆕 Create Uniswap **v4** pool\n\n` +
      `Pick **LP fee** (v4 custom fees — any %):\n` +
      `Spacing is auto-chosen for the fee.`;
    const kb = createV4FeeKeyboard(s.createV4Fee);
    try {
      await ctx.editMessageText(text, { reply_markup: kb, parse_mode: 'Markdown' });
    } catch {
      await ctx.reply(text, { reply_markup: kb, parse_mode: 'Markdown' });
    }
  });

  bot.callbackQuery(/^createv4:fee:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const fee = Number(ctx.match![1]);
    if (!Number.isFinite(fee) || fee < 1 || fee > 500_000) {
      await ctx.answerCallbackQuery({ text: 'Invalid fee' });
      return;
    }
    const { suggestTickSpacingForFee } = await import('../chain/v4.js');
    s.createV4Fee = fee;
    s.createV4TickSpacing = suggestTickSpacingForFee(fee);
    await ctx.answerCallbackQuery({ text: `Fee set` });
    await showCreateV4Preview(ctx, s);
  });

  bot.callbackQuery('createv4:fee:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_create_v4_fee';
    await ctx.answerCallbackQuery();
    await ctx.reply(
      'Send **custom fee %** for the v4 pool (e.g. `1`, `3.66`, `0.3`, `10`).\n' +
        'Max 50%. Tick spacing is chosen automatically.\n/cancel to abort.',
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('createv4:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.createV4Meme = undefined;
    s.createV4Quote = undefined;
    s.createV4PreviewText = undefined;
    s.createV4Fee = undefined;
    s.createV4TickSpacing = undefined;
    s.step = 'idle';
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Create v4 cancelled.');
    } catch {
      await ctx.reply('Create v4 cancelled.');
    }
  });

  /**
   * Eksekusi create v4 pool + mint. Dipanggil HANYA lewat `createv4:go` (setelah gerbang
   * keamanan) atau `createv4:unsafe:go` (operator bypass eksplisit).
   */
  async function executeCreateV4(ctx: Context, s: UserSession): Promise<void> {
    const meme = s.createV4Meme ?? s.tokenCa;
    const deposit = s.depositToken;
    if (!meme || !deposit) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    let secLine = s.securityWarnNote;
    s.securityWarnNote = undefined;
    if (s.mintSecurityBypass) {
      s.mintSecurityBypass = undefined;
      secLine = '⚠️ security check di-BYPASS operator (mint anyway)';
      console.warn(`[createv4] security bypass dipakai · ${meme}`);
    }
    await ctx.answerCallbackQuery({ text: 'Creating v4 pool…' });
    try {
      await ctx.editMessageText(
        '⏳ Initializing Uniswap v4 pool + minting…' + (secLine ? `\n${secLine}` : ''),
      );
    } catch {
      await ctx.reply(
        '⏳ Initializing Uniswap v4 pool + minting…' + (secLine ? `\n${secLine}` : ''),
      );
    }
    try {
      const { createV4PoolAndMintSingleSided, CREATE_V4_FEE } = await import('../chain/v4.js');
      const result = await createV4PoolAndMintSingleSided({
        chainId: s.chainId,
        memeToken: meme,
        quoteToken: s.createV4Quote,
        depositToken: deposit,
        balancePercent: s.balancePercent,
        sizeMode: s.sizeMode,
        fixedAmountHuman: s.fixedAmountHuman,
        widthPercent: s.widthPercent,
        fee: s.createV4Fee ?? CREATE_V4_FEE,
        tickSpacing: s.createV4TickSpacing,
      });

      const depMeta = await getTokenMeta(s.chainId, deposit);
      const depHuman = humanToFloat(result.depositAmount, depMeta.decimals);
      const depUsd = ((await getTokenPriceUsd(s.chainId, deposit)) ?? 0) * depHuman;

      recordOpenPosition({
        chainId: s.chainId,
        tokenId: result.tokenId.toString(),
        poolAddress: String(result.poolAddress),
        token0: result.token0,
        token1: result.token1,
        fee: result.fee,
        tickLower: result.tickLower,
        tickUpper: result.tickUpper,
        protocol: 'v4',
        dex: 'uniswap',
      });
      recordLedger({
        chainId: s.chainId,
        tokenId: result.tokenId.toString(),
        kind: 'deposit',
        tokenAddress: deposit,
        amountRaw: result.depositAmount.toString(),
        amountHuman: depHuman,
        usd: depUsd,
        txHash: result.hash,
      });

      const meta0 = await getTokenMeta(s.chainId, result.token0);
      const meta1 = await getTokenMeta(s.chainId, result.token1);
      const core = new Set(['WETH', 'WBNB', 'USDC', 'USDG', 'USDT', 'ETH', 'BNB']);
      const name = !core.has(meta0.symbol.toUpperCase())
        ? meta0.symbol
        : !core.has(meta1.symbol.toUpperCase())
          ? meta1.symbol
          : `${meta0.symbol}/${meta1.symbol}`;
      setPositionLabel(s.chainId, result.tokenId.toString(), name);

      const compact = formatCompactRange({
        chainId: s.chainId,
        token0: result.token0,
        token1: result.token1,
        decimals0: meta0.decimals,
        decimals1: meta1.decimals,
        symbol0: meta0.symbol,
        symbol1: meta1.symbol,
        tickLower: result.tickLower,
        tickUpper: result.tickUpper,
        currentTick: result.currentTick,
      });
      const uniLink = uniswapPositionUrl(s.chainId, result.tokenId, 'v4', 'uniswap');

      const feeUsed = s.createV4Fee ?? CREATE_V4_FEE;
      s.createV4Meme = undefined;
      s.createV4Quote = undefined;
      s.createV4PreviewText = undefined;
      s.createV4Fee = undefined;
      s.createV4TickSpacing = undefined;
      resetFlow(ctx.from!.id);
      getSession(ctx.from!.id).chainId = s.chainId;

      await ctx.reply(
        `✅ Created v4 pool + minted <b>${escapeHtmlBot(name)} #${result.tokenId}</b>\n` +
          `Fee ${(feeUsed / 10_000).toFixed(feeUsed % 100 === 0 ? 2 : 3)}% · init ~1% below market\n` +
          `Range: ${compact}\n` +
          `Deposited ~${formatUnits(result.depositAmount, depMeta.decimals)} ${depMeta.symbol} (${formatUsd(depUsd)})\n` +
          `mint: ${txAnchor(result.txLink)}\n` +
          `<a href="${uniLink}">Position #${result.tokenId}</a>` +
          (secLine ? `\n${secLine}` : ''),
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[createv4 failed]', msg);
      await ctx.reply(`Create v4 failed:\n${msg.slice(0, 500)}`);
    }
  }

  /**
   * Gerbang keamanan SEBELUM create v4 pool + mint (eksposur BARU ke pool yang baru dibuat).
   * Flag keras → ditahan + tombol `⚠️ Mint anyway` (bypass eksplisit ter-log);
   * GMGN tak tersedia → warn saja (mint tetap jalan).
   */
  bot.callbackQuery('createv4:go', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const meme = s.createV4Meme ?? s.tokenCa;
    const deposit = s.depositToken;
    if (!meme || !deposit) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    if (!s.mintSecurityBypass) {
      const sec = await manualCreateV4SecurityGate(s);
      if (sec.action === 'block') {
        const body =
          `⚠️ Token gagal cek keamanan — CREATE POOL + MINT DITAHAN\n\n` +
          `${sec.reason ?? 'security check failed'}\n\n` +
          (sec.lines.length ? `${sec.lines.join('\n')}\n\n` : '') +
          `Token: ${meme}\n\n` +
          `Tekan "⚠️ Mint anyway" kalau lo sadar risikonya (bypass eksplisit, tercatat di log).`;
        console.warn(`[createv4] security BLOCK · ${sec.reason} · ${meme}`);
        try {
          await ctx.editMessageText(body, { reply_markup: createV4UnsafeKeyboard() });
        } catch {
          await ctx.reply(body, { reply_markup: createV4UnsafeKeyboard() });
        }
        return;
      }
      const secLine = secShowEnabled() ? secText(sec) : null;
      if (secLine) {
        // Hasil `pass` juga tampil (lihat catatan di jalur mint manual).
        s.securityWarnNote = secLine;
        if (sec.action === 'warn') {
          console.warn(`[createv4] security WARN · ${sec.reason ?? '-'} · ${meme}`);
        }
      }
    }
    await executeCreateV4(ctx, s);
  });

  /** Operator menerima risiko token pada CREATE V4 POOL + MINT — bypass eksplisit + ter-log. */
  bot.callbackQuery('createv4:unsafe:go', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.createV4Meme && !s.tokenCa) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    s.mintSecurityBypass = true;
    await ctx.answerCallbackQuery({ text: '⚠️ Bypass — creating…' });
    await executeCreateV4(ctx, s);
  });

  bot.callbackQuery(/^set:slalertonly:(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const on = ctx.match![1] === 'on';
    setUserPrefs(ctx.from!.id, { slAlertOnly: on });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({
      text: on
        ? 'SL: alert saja — posisi TIDAK ditutup, cuma diperingatkan'
        : `SL: auto-close aktif di -${getUserPrefs(ctx.from!.id).slPercent}%`,
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:closeconfirm:(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const on = ctx.match![1] === 'on';
    setUserPrefs(ctx.from!.id, { closeConfirm: on });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({
      text: on ? 'Close confirm ON (safer)' : 'Close confirm OFF (instant close)',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:amt:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const pct = Number(ctx.match![1]);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    setUserPrefs(ctx.from!.id, { sizeMode: 'percent', balancePercent: pct });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Amount ${pct}% ✓` });
    await replySettings(ctx, true);
  });

  // Fixed deposit amount (deposit-token units, e.g. 0.1 WETH)
  bot.callbackQuery(/^set:fix:(0\.05|0\.1|0\.25|0\.5)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const amt = Number(ctx.match![1]);
    if (!FIXED_AMOUNT_PRESETS.includes(amt as (typeof FIXED_AMOUNT_PRESETS)[number])) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    setUserPrefs(ctx.from!.id, { sizeMode: 'fixed', fixedAmountHuman: amt });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Fixed ${amt} ✓` });
    await replySettings(ctx, true);
  });

  // Fixed USD amount — dikonversi ke satuan deposit saat mint (B+C 25/11)
  bot.callbackQuery(/^set:size:usd:(\d+(?:\.\d+)?)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const amt = Number(ctx.match![1]);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000) {
      await ctx.answerCallbackQuery({ text: 'Invalid amount' });
      return;
    }
    setUserPrefs(ctx.from!.id, { sizeMode: 'usd', fixedAmountHuman: amt });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Fix $${amt} ✓` });
    await replySettings(ctx, true);
  });

  // Custom size — real deposit units (50 / 50usdg / 0.05weth / $50) or percent
  bot.callbackQuery('set:amt:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_amt';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    await ctx.reply(await amtPromptText(getUserPrefs(ctx.from!.id)), { parse_mode: 'Markdown' });
  });

  // Legacy button (older keyboards) — same screen as Custom amt now
  bot.callbackQuery('set:fix:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_amt';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    await ctx.reply(await amtPromptText(getUserPrefs(ctx.from!.id)), { parse_mode: 'Markdown' });
  });

  bot.callbackQuery(/^set:dep:(auto|wrapped|stable)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const mode = ctx.match![1] as 'auto' | 'wrapped' | 'stable';
    setUserPrefs(ctx.from!.id, { depositMode: mode });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Deposit ${mode} ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:close:(off|eth|usdg)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const target = ctx.match![1] as 'off' | 'eth' | 'usdg';
    setUserPrefs(ctx.from!.id, { closeSwapTarget: target });
    syncSessionFromPrefs(ctx.from!.id);
    const cid = getUserPrefs(ctx.from!.id).chainId;
    const label =
      target === 'off'
        ? 'OFF'
        : target === 'eth'
          ? `→${CHAINS[cid].nativeSymbol}`
          : `→${primaryStableSymbol(cid)}`;
    await ctx.answerCallbackQuery({ text: `Close auto-swap ${label}` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:autoswap:stable:(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const on = ctx.match![1] === 'on';
    setUserPrefs(ctx.from!.id, { autoSwapEthToStable: on });
    await ctx.answerCallbackQuery({
      text: `Auto ETH→stable on mint: ${on ? 'ON' : 'OFF'}`,
    });
    syncSessionFromPrefs(ctx.from!.id);
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:tpsl:(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const on = ctx.match![1] === 'on';
    setUserPrefs(ctx.from!.id, { tpSlEnabled: on });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({
      text: on
        ? 'TP/SL watcher ON (experimental) — enroll with /tp #id'
        : 'TP/SL watcher OFF',
    });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:tpsl:tp', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_tp';
    const p = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `Send default **take-profit %** (e.g. \`10\` = close at +10% PnL).\n` +
        `Current: +${p.tpPercent}%\n/cancel to abort.`,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('set:tpsl:sl', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_settings_sl';
    const p = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `Send default **stop-loss %** as positive number (e.g. \`15\` = close at -15% PnL).\n` +
        `Current: -${p.slPercent}%\n/cancel to abort.`,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('set:done', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const p = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: 'Saved' });
    const closeL =
      p.closeSwapTarget === 'off'
        ? 'OFF'
        : p.closeSwapTarget === 'eth'
          ? `→${CHAINS[p.chainId].nativeSymbol}`
          : `→${primaryStableSymbol(p.chainId)}`;
    try {
      await ctx.editMessageText(
        `Settings saved.\n` +
          `${CHAINS[p.chainId].name} · width ${p.widthPercent}% · size ${formatSizePref(p)} · deposit ${p.depositMode}\n` +
          `Close auto-swap: ${closeL} · Mint native→stable: ${p.autoSwapEthToStable ? 'ON' : 'OFF'}\n` +
          `TP/SL: ${p.tpSlEnabled ? 'ON' : 'OFF'} (TP +${p.tpPercent}% / SL -${p.slPercent}%)\n\n` +
          `Paste a token CA to mint.`,
      );
    } catch {
      await ctx.reply('Settings saved. Paste a CA to mint.');
    }
  });

  bot.callbackQuery('set:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await replySettings(ctx, true);
  });

  // Reveal private key of active wallet (allowlisted users only — still dangerous)
  bot.callbackQuery('set:pk', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    const w = getActiveWallet();
    const kb = new InlineKeyboard()
      .text('⚠️ Yes, show private key', 'set:pk:show')
      .row()
      .text('❌ Cancel', 'set:pk:cancel');
    try {
      await ctx.editMessageText(
        `🔐 Reveal active wallet private key?\n\n` +
          `${w.label}\nAddress: \`${w.address}\`\n\n` +
          `Anyone with this key can drain the wallet.\n` +
          `Only continue if you are alone / screen is private.`,
        { reply_markup: kb, parse_mode: 'Markdown' },
      );
    } catch {
      await ctx.reply(
        `🔐 Reveal active wallet private key?\n\n${w.label}\nAddress: ${w.address}\n\nAnyone with this key can drain the wallet.`,
        { reply_markup: kb },
      );
    }
  });

  bot.callbackQuery('set:pk:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:pk:show', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Revealing…' });
    const w = getActiveWallet();
    await ctx.reply(
      `🔐 Active wallet private key\n\n` +
        `${w.label}\n` +
        `Address:\n\`${w.address}\`\n\n` +
        `Private key:\n\`${w.privateKey}\`\n\n` +
        `Source: ${w.source}\n` +
        `⚠️ Delete this message after copying. Do not forward.`,
      { parse_mode: 'Markdown' },
    );
    try {
      await ctx.editMessageText(
        `Private key sent below.\n${w.label}\nAddress: \`${w.address}\`\n\nDelete that message after use.`,
        { parse_mode: 'Markdown' },
      );
    } catch {
      /* ignore */
    }
  });

  // ── Multi-wallet /wallet ─────────────────────────────────────────────
  bot.command('wallet', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    clearWalletSession(getSession(ctx.from!.id));
    await replyWalletMenu(ctx);
  });

  bot.callbackQuery('wal:menu', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    clearWalletSession(getSession(ctx.from!.id));
    await ctx.answerCallbackQuery();
    await replyWalletMenu(ctx, true);
  });

  bot.callbackQuery('wal:balances', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Loading…' });
    await replyActiveBalances(ctx, true);
  });

  bot.callbackQuery('wal:select', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await replyWalletSelect(ctx, true);
  });

  bot.callbackQuery(/^wal:use:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    try {
      const w = setActiveWallet(id);
      const s = getSession(ctx.from!.id);
      s.step = 'idle';
      s.walletLabelTargetId = undefined;
      await ctx.answerCallbackQuery({ text: `Active: ${w.label}` });
      await replyWalletMenu(ctx, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
    }
  });

  bot.callbackQuery('wal:gen', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    try {
      const w = generateWallet();
      const s = getSession(ctx.from!.id);
      clearWalletSession(s);
      s.walletLabelTargetId = w.id;
      s.step = 'await_wallet_label';
      await ctx.answerCallbackQuery({ text: 'Generated' });
      const kb = new InlineKeyboard()
        .text('Use as active', `wal:use:${w.id}`)
        .row()
        .text('Skip label', 'wal:label:skip')
        .text('← Menu', 'wal:menu');
      await ctx.editMessageText(
        `✅ New wallet generated\n\n` +
          `Label: ${w.label}\n` +
          `Address:\n\`${w.address}\`\n\n` +
          `Send a custom label (or tap Skip).\n` +
          `Fund this address before using it.`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
    }
  });

  bot.callbackQuery('wal:import', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    clearWalletSession(s);
    s.step = 'await_import_pk';
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard().text('❌ Cancel', 'wal:menu');
    try {
      await ctx.editMessageText(
        `📥 Import wallet\n\n` +
          `Send the private key as a single message (64 hex chars, optional \`0x\` prefix).\n\n` +
          `⚠️ Your message will be deleted when possible. Do not forward keys.`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(
        `📥 Import wallet\n\nSend the private key as a single message.\n/cancel to abort.`,
        { reply_markup: kb },
      );
    }
  });

  bot.callbackQuery('wal:label:skip', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'idle';
    s.walletLabelTargetId = undefined;
    await ctx.answerCallbackQuery({ text: 'OK' });
    await replyWalletMenu(ctx, true);
  });

  bot.callbackQuery('wal:rename', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    const wallets = listWallets();
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      kb.text(w.label.slice(0, 28), `wal:rename:pick:${w.id}`).row();
    }
    kb.text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText('Rename which wallet?', { reply_markup: kb });
    } catch {
      await ctx.reply('Rename which wallet?', { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:rename:pick:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const w = getWalletById(id);
    if (!w) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    const s = getSession(ctx.from!.id);
    clearWalletSession(s);
    s.walletRenameId = id;
    s.step = 'await_wallet_rename';
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard().text('❌ Cancel', 'wal:menu');
    try {
      await ctx.editMessageText(
        `Rename **${w.label}**\n\`${shortAddress(w.address)}\`\n\nSend new label (max 48 chars).`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`Rename ${w.label}. Send new label.`, { reply_markup: kb });
    }
  });

  bot.callbackQuery('wal:pk', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    const wallets = listWallets();
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      kb.text(`🔑 ${w.label.slice(0, 24)}`, `wal:pk:ask:${w.id}`).row();
    }
    kb.text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText('Reveal private key for which wallet?', { reply_markup: kb });
    } catch {
      await ctx.reply('Reveal private key for which wallet?', { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:pk:ask:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const w = getWalletById(id);
    if (!w) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text('⚠️ Yes, show key', `wal:pk:show:${w.id}`)
      .row()
      .text('❌ Cancel', 'wal:pk');
    try {
      await ctx.editMessageText(
        `🔐 Reveal private key?\n\n${w.label}\n\`${w.address}\`\n\nAnyone with this key can drain the wallet.`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`Reveal key for ${w.label}?`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:pk:show:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const w = getWalletById(id);
    if (!w) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Revealing…' });
    await ctx.reply(
      `🔐 ${w.label}\n\n` +
        `Address:\n\`${w.address}\`\n\n` +
        `Private key:\n\`${w.privateKey}\`\n\n` +
        `Source: ${w.source}\n` +
        `⚠️ Delete this message after copying.`,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('wal:del', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    const wallets = listWallets();
    if (wallets.length <= 1) {
      await ctx.answerCallbackQuery({ text: 'Need at least one wallet' }).catch(() => {});
      try {
        await ctx.editMessageText('Cannot delete the last wallet.', {
          reply_markup: new InlineKeyboard().text('← Menu', 'wal:menu'),
        });
      } catch {
        await ctx.reply('Cannot delete the last wallet.');
      }
      return;
    }
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      kb.text(`🗑 ${w.label.slice(0, 24)}`, `wal:del:ask:${w.id}`).row();
    }
    kb.text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText(
        'Delete which wallet?\n(Removes key from bot store only — funds stay on-chain.)',
        { reply_markup: kb },
      );
    } catch {
      await ctx.reply('Delete which wallet?', { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:del:ask:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const w = getWalletById(id);
    if (!w) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text('⚠️ Delete permanently', `wal:del:go:${w.id}`)
      .row()
      .text('❌ Cancel', 'wal:del');
    try {
      await ctx.editMessageText(
        `Delete **${w.label}**?\n\`${w.address}\`\n\nThis removes the private key from the bot. Ensure you have a backup.`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`Delete ${w.label}?`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:del:go:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    try {
      const { removed, newActive } = removeWallet(id);
      await ctx.answerCallbackQuery({ text: 'Deleted' });
      await ctx.editMessageText(
        `Deleted **${removed.label}** (\`${shortAddress(removed.address)}\`)\n` +
          `Active now: **${newActive.label}**`,
        {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text('← Menu', 'wal:menu'),
        },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
    }
  });

  // Transfer between wallets
  bot.callbackQuery('wal:xfer', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const wallets = listWallets();
    if (wallets.length < 2) {
      await ctx.answerCallbackQuery({ text: 'Need 2+ wallets' });
      return;
    }
    const s = getSession(ctx.from!.id);
    clearWalletSession(s);
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard();
    for (const w of wallets) {
      const star = w.id === getActiveWalletId() ? '★ ' : '';
      kb.text(`${star}${w.label.slice(0, 26)}`, `wal:xfer:from:${w.id}`).row();
    }
    kb.text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText('Transfer · pick **source** wallet:', {
        parse_mode: 'Markdown',
        reply_markup: kb,
      });
    } catch {
      await ctx.reply('Transfer · pick source wallet:', { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:xfer:from:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const fromId = ctx.match![1]!;
    const from = getWalletById(fromId);
    if (!from) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    const s = getSession(ctx.from!.id);
    s.transferFromId = fromId;
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard();
    for (const w of listWallets()) {
      if (w.id === fromId) continue;
      kb.text(w.label.slice(0, 28), `wal:xfer:to:${w.id}`).row();
    }
    kb.text('← Back', 'wal:xfer').text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText(
        `Transfer from **${from.label}**\nPick **destination**:`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`From ${from.label} · pick destination:`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:xfer:to:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const toId = ctx.match![1]!;
    const s = getSession(ctx.from!.id);
    if (!s.transferFromId) {
      await ctx.answerCallbackQuery({ text: 'Start over' });
      return;
    }
    const to = getWalletById(toId);
    if (!to) {
      await ctx.answerCallbackQuery({ text: 'Not found' });
      return;
    }
    s.transferToId = toId;
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard()
      .text('Robinhood', 'wal:xfer:chain:4663')
      .text('BSC', 'wal:xfer:chain:56')
      .text('Base', 'wal:xfer:chain:8453')
      .row()
      .text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText(
        `To **${to.label}** (\`${shortAddress(to.address)}\`)\nPick chain:`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`To ${to.label} · pick chain:`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:xfer:chain:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const chainId = Number(ctx.match![1]);
    if (!isSupportedChainId(chainId)) {
      await ctx.answerCallbackQuery({ text: 'Bad chain' });
      return;
    }
    const s = getSession(ctx.from!.id);
    if (!s.transferFromId || !s.transferToId) {
      await ctx.answerCallbackQuery({ text: 'Start over' });
      return;
    }
    s.transferChainId = chainId;
    await ctx.answerCallbackQuery();
    const c = CHAINS[chainId];
    const kb = new InlineKeyboard()
      .text(c.nativeSymbol, 'wal:xfer:asset:native')
      .text(c.wrappedSymbol, `wal:xfer:asset:${c.wrapped}`);
    if (c.usdg) kb.text('USDG', `wal:xfer:asset:${c.usdg}`);
    if (c.usdt) kb.text('USDT', `wal:xfer:asset:${c.usdt}`);
    if (c.usdc) kb.text('USDC', `wal:xfer:asset:${c.usdc}`);
    kb.row().text('← Menu', 'wal:menu');
    try {
      await ctx.editMessageText(`Chain: **${c.name}**\nPick asset:`, {
        parse_mode: 'Markdown',
        reply_markup: kb,
      });
    } catch {
      await ctx.reply(`Chain ${c.name} · pick asset:`, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^wal:xfer:asset:(native|0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const raw = ctx.match![1]!;
    const s = getSession(ctx.from!.id);
    if (!s.transferFromId || !s.transferToId || !s.transferChainId) {
      await ctx.answerCallbackQuery({ text: 'Start over' });
      return;
    }
    const chainId = s.transferChainId;
    s.transferAsset = raw === 'native' ? 'native' : (raw as Address);
    s.transferSymbol =
      raw === 'native'
        ? CHAINS[chainId].nativeSymbol
        : depositAssets(chainId).find((a) => a.address.toLowerCase() === raw.toLowerCase())
            ?.symbol ?? 'token';
    await ctx.answerCallbackQuery();

    let maxHuman = '0';
    let maxRaw = 0n;
    try {
      if (s.transferAsset === 'native') {
        maxRaw = await getTransferableNative(chainId, s.transferFromId);
        maxHuman = formatUnits(maxRaw, 18);
      } else {
        const meta = await getTokenMeta(chainId, s.transferAsset);
        maxRaw = await getTokenBalance(
          chainId,
          s.transferAsset,
          getHotWalletAddress(s.transferFromId),
        );
        maxHuman = formatUnits(maxRaw, meta.decimals);
        s.transferSymbol = meta.symbol;
      }
    } catch {
      /* show 0 */
    }

    const kb = new InlineKeyboard()
      .text('25%', 'wal:xfer:pct:25')
      .text('50%', 'wal:xfer:pct:50')
      .text('All', 'wal:xfer:pct:100')
      .row()
      .text('Custom…', 'wal:xfer:custom')
      .text('← Menu', 'wal:menu');
    const from = getWalletById(s.transferFromId)!;
    const to = getWalletById(s.transferToId)!;
    try {
      await ctx.editMessageText(
        `Transfer **${s.transferSymbol}** on ${CHAINS[chainId].name}\n` +
          `From: ${from.label} → To: ${to.label}\n` +
          `Available: \`${maxHuman}\` ${s.transferSymbol}` +
          (s.transferAsset === 'native' ? ' (after gas reserve)' : '') +
          `\n\nPick amount:`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(
        `Transfer ${s.transferSymbol}: available ${maxHuman}. Pick amount:`,
        { reply_markup: kb },
      );
    }
  });

  bot.callbackQuery(/^wal:xfer:pct:(25|50|100)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const pct = Number(ctx.match![1]);
    const s = getSession(ctx.from!.id);
    if (!s.transferFromId || !s.transferToId || !s.transferChainId || !s.transferAsset) {
      await ctx.answerCallbackQuery({ text: 'Start over' });
      return;
    }
    try {
      let maxRaw = 0n;
      if (s.transferAsset === 'native') {
        maxRaw = await getTransferableNative(s.transferChainId, s.transferFromId);
      } else {
        maxRaw = await getTokenBalance(
          s.transferChainId,
          s.transferAsset,
          getHotWalletAddress(s.transferFromId),
        );
      }
      const amount = (maxRaw * BigInt(pct)) / 100n;
      if (amount <= 0n) {
        await ctx.answerCallbackQuery({ text: 'Balance too low' });
        return;
      }
      s.transferAmount = amount;
      await ctx.answerCallbackQuery();
      await replyTransferConfirm(ctx, s, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
    }
  });

  bot.callbackQuery('wal:xfer:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.transferFromId || !s.transferAsset) {
      await ctx.answerCallbackQuery({ text: 'Start over' });
      return;
    }
    s.step = 'await_transfer_amount';
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard().text('❌ Cancel', 'wal:menu');
    try {
      await ctx.editMessageText(
        `Send amount of **${s.transferSymbol ?? 'token'}** (e.g. \`0.05\` or \`10\`).`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch {
      await ctx.reply(`Send amount of ${s.transferSymbol ?? 'token'}.`, { reply_markup: kb });
    }
  });

  bot.callbackQuery('wal:xfer:confirm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (
      !s.transferFromId ||
      !s.transferToId ||
      !s.transferChainId ||
      !s.transferAsset ||
      !s.transferAmount
    ) {
      await ctx.answerCallbackQuery({ text: 'Session expired' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Sending…' });
    const from = getWalletById(s.transferFromId);
    const to = getWalletById(s.transferToId);
    if (!from || !to) {
      await ctx.reply('Wallet missing — start /wallet again.');
      return;
    }
    try {
      await ctx.editMessageText('Broadcasting transfer…');
    } catch {
      /* ignore */
    }
    try {
      const result = await transferBetweenWallets({
        chainId: s.transferChainId,
        fromWalletId: s.transferFromId,
        toAddress: to.address,
        amount: s.transferAmount,
        asset: s.transferAsset,
      });
      clearWalletSession(s);
      s.step = 'idle';
      const link = txUrl(result.chainId, result.hash);
      await ctx.reply(
        `✅ Transfer complete\n\n` +
          `${formatUnits(result.amount, result.decimals)} ${result.symbol}\n` +
          `${from.label} → ${to.label}\n` +
          `${CHAINS[result.chainId].name}\n` +
          `[tx](${link})`,
        {
          parse_mode: 'Markdown',
          link_preview_options: { is_disabled: true },
          reply_markup: new InlineKeyboard().text('← Wallet menu', 'wal:menu'),
        },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Transfer failed: ${msg.slice(0, 400)}`, {
        reply_markup: new InlineKeyboard().text('← Menu', 'wal:menu'),
      });
    }
  });

  bot.callbackQuery('wal:xfer:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    clearWalletSession(getSession(ctx.from!.id));
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    await replyWalletMenu(ctx, true);
  });

  // ── /wrap · /unwrap (native ↔ WETH/WBNB) ─────────────────────────────
  bot.command('wrap', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    const s = getSession(ctx.from!.id);
    const chainId = s.chainId;
    const c = CHAINS[chainId];
    const arg = (ctx.match as string | undefined)?.trim() ?? '';
    try {
      const wrappable = await getWrappableNative(chainId);
      if (wrappable <= 0n) {
        await ctx.reply(
          `Nothing to wrap on ${c.name}.\n` +
            `Need native ${c.nativeSymbol} above gas reserve.`,
        );
        return;
      }
      if (arg) {
        const amt = parseWrapArg(arg, wrappable);
        if (amt == null) {
          await ctx.reply('Usage: /wrap · /wrap 0.05 · /wrap all');
          return;
        }
        await executeWrap(ctx, chainId, amt);
        return;
      }
      const kb = new InlineKeyboard()
        .text('25%', 'wrap:pct:25')
        .text('50%', 'wrap:pct:50')
        .text('All', 'wrap:pct:100')
        .row()
        .text('Custom…', 'wrap:custom')
        .text('Cancel', 'wrap:cancel');
      await ctx.reply(
        `Wrap ${c.nativeSymbol} → ${c.wrappedSymbol} on ${c.name}\n` +
          `Wrappable (after gas reserve): \`${formatUnits(wrappable, 18)}\` ${c.nativeSymbol}\n\n` +
          `Pick amount or /wrap 0.05`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Wrap failed: ${msg.slice(0, 300)}`);
    }
  });

  bot.command('unwrap', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    const s = getSession(ctx.from!.id);
    const chainId = s.chainId;
    const c = CHAINS[chainId];
    const arg = (ctx.match as string | undefined)?.trim() ?? '';
    try {
      const bal = await getTokenBalance(chainId, c.wrapped);
      if (bal <= 0n) {
        await ctx.reply(`No ${c.wrappedSymbol} on ${c.name} to unwrap.`);
        return;
      }
      if (arg) {
        const amt = parseWrapArg(arg, bal);
        if (amt == null) {
          await ctx.reply('Usage: /unwrap · /unwrap 0.05 · /unwrap all');
          return;
        }
        await executeUnwrap(ctx, chainId, amt);
        return;
      }
      const kb = new InlineKeyboard()
        .text('25%', 'unwrap:pct:25')
        .text('50%', 'unwrap:pct:50')
        .text('All', 'unwrap:pct:100')
        .row()
        .text('Custom…', 'unwrap:custom')
        .text('Cancel', 'unwrap:cancel');
      await ctx.reply(
        `Unwrap ${c.wrappedSymbol} → ${c.nativeSymbol} on ${c.name}\n` +
          `Balance: \`${formatUnits(bal, 18)}\` ${c.wrappedSymbol}\n\n` +
          `Pick amount or /unwrap 0.05`,
        { parse_mode: 'Markdown', reply_markup: kb },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Unwrap failed: ${msg.slice(0, 300)}`);
    }
  });

  bot.callbackQuery(/^wrap:pct:(25|50|100)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const pct = Number(ctx.match![1]);
    try {
      const wrappable = await getWrappableNative(s.chainId);
      const amt = (wrappable * BigInt(pct)) / 100n;
      if (amt <= 0n) {
        await ctx.answerCallbackQuery({ text: 'Nothing to wrap' });
        return;
      }
      await ctx.answerCallbackQuery({ text: `Wrap ${pct}%…` });
      await executeWrap(ctx, s.chainId, amt, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: 'Failed' });
      await ctx.reply(`Wrap failed: ${msg.slice(0, 300)}`);
    }
  });

  bot.callbackQuery(/^unwrap:pct:(25|50|100)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const pct = Number(ctx.match![1]);
    const wrapped = CHAINS[s.chainId].wrapped;
    try {
      const bal = await getTokenBalance(s.chainId, wrapped);
      const amt = (bal * BigInt(pct)) / 100n;
      if (amt <= 0n) {
        await ctx.answerCallbackQuery({ text: 'Nothing to unwrap' });
        return;
      }
      await ctx.answerCallbackQuery({ text: `Unwrap ${pct}%…` });
      await executeUnwrap(ctx, s.chainId, amt, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.answerCallbackQuery({ text: 'Failed' });
      await ctx.reply(`Unwrap failed: ${msg.slice(0, 300)}`);
    }
  });

  bot.callbackQuery('wrap:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_wrap_amount';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    try {
      await ctx.editMessageText(
        `Send amount of ${CHAINS[s.chainId].nativeSymbol} to wrap (e.g. 0.05).\n/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `Send amount of ${CHAINS[s.chainId].nativeSymbol} to wrap (e.g. 0.05).\n/cancel to abort.`,
      );
    }
  });

  bot.callbackQuery('unwrap:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    s.step = 'await_unwrap_amount';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    try {
      await ctx.editMessageText(
        `Send amount of ${CHAINS[s.chainId].wrappedSymbol} to unwrap (e.g. 0.05).\n/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `Send amount of ${CHAINS[s.chainId].wrappedSymbol} to unwrap (e.g. 0.05).\n/cancel to abort.`,
      );
    }
  });

  bot.callbackQuery('wrap:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    clearWrapSession(getSession(ctx.from!.id));
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Wrap cancelled.');
    } catch {
      /* ignore */
    }
  });

  bot.callbackQuery('unwrap:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    clearWrapSession(getSession(ctx.from!.id));
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Unwrap cancelled.');
    } catch {
      /* ignore */
    }
  });

  bot.command('add', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    resetFlow(ctx.from!.id);
    const sess = getSession(ctx.from!.id);
    sess.step = 'await_ca';
    await ctx.reply(
      `Mint on ${CHAINS[s.chainId].name}.\n` +
        `Paste a token CA → pick pool.\n` +
        `(settings: width ${s.widthPercent}% · size ${formatSizePref(s)} · deposit ${s.depositMode})`,
    );
  });

  bot.command('list', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleList(ctx, false);
  });

  bot.callbackQuery('list:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Refreshing…' });
    await handleList(ctx, true);
  });

  bot.command('tokens', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleTokens(ctx);
  });

  bot.command('pnl', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handlePnl(ctx);
  });

  bot.command('history', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleHistory(ctx);
  });

  bot.command('generate', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleGenerate(ctx);
  });

  bot.command('tp', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleTp(ctx);
  });

  bot.command('close', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    // /close <tokenId> — direct close, bypasses the (capped) menu. /close alone → menu.
    const rawArg = String(ctx.match ?? '').trim().replace(/^#/, '');
    if (!/^\d+$/.test(rawArg)) {
      await handleCloseMenu(ctx);
      return;
    }
    const tokenId = BigInt(rawArg);
    const s = syncSessionFromPrefs(ctx.from!.id);
    const prefs = getUserPrefs(ctx.from!.id);
    // Resolve protocol/dex: live list first, then local tracked state, else v4/uniswap.
    let protocol: 'v3' | 'v4' = 'v4';
    let dex: DexId = 'uniswap';
    let poolId: string | null = null;
    try {
      const live = await withTimeout(listPositionsFast(s.chainId), 15_000, 'close-direct list');
      const hit = live.find((x) => x.tokenId === tokenId);
      if (hit) {
        protocol = (hit.protocol ?? 'v3') as 'v3' | 'v4';
        dex = (hit.dex ?? 'uniswap') as DexId;
        poolId = hit.poolId ?? (typeof hit.poolAddress === 'string' ? hit.poolAddress : null);
      } else {
        const tracked = listTrackedPositions(s.chainId, 'open').find(
          (t) => t.tokenId === tokenId.toString(),
        );
        if (tracked) {
          protocol = (tracked.protocol ?? 'v4') as 'v3' | 'v4';
          dex = ((tracked as { dex?: DexId }).dex ?? 'uniswap') as DexId;
        }
      }
    } catch {
      /* keep defaults */
    }
    const venue = protocol === 'v4' ? 'v4' : dexLabel(dex);
    if (!prefs.closeConfirm) {
      await ctx.reply(`⏳ Closing #${tokenId} (${venue})…`);
      await executeClosePosition(ctx, s.chainId, protocol, tokenId, prefs, dex);
      return;
    }
    const kb = new InlineKeyboard()
      .text('✅ Confirm close', `closego:${protocol}:${dexCode(dex)}:${tokenId}`)
      .row()
      .text('❌ Cancel', 'close:cancel');
    const manual = manualCloseLinks({ chainId: s.chainId, tokenId, protocol, dex, poolId });
    await ctx.reply(
      `⚠️ Close position?\n\n#${tokenId} [${venue}]\n\n${manual.join('\n')}\n\nThis fully exits LP (decrease + collect).`,
      { reply_markup: kb, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
    );
  });

  // ── /closeall — close ALL open positions one-by-one (copy-farm wind-down) ──
  // Added 2026-11-27: autoMint OFF wind-down; 44 open positions impractical to
  // close one-by-one from operator chat (multi-line /close only parses line 1).
  bot.command('closeall', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const prefs = getUserPrefs(ctx.from!.id);
    let ids: { tokenId: string; protocol: 'v3' | 'v4'; dex?: DexId }[] = [];
    try {
      const live = await withTimeout(listPositionsFast(s.chainId), 25_000, 'closeall list');
      ids = live.map((x) => ({
        tokenId: x.tokenId.toString(),
        protocol: (x.protocol ?? 'v4') as 'v3' | 'v4',
        dex: (x.dex ?? 'uniswap') as DexId,
      }));
    } catch {
      ids = listTrackedPositions(s.chainId, 'open').map((t) => ({
        tokenId: t.tokenId,
        protocol: (t.protocol ?? 'v4') as 'v3' | 'v4',
        dex: ((t as { dex?: DexId }).dex ?? 'uniswap') as DexId,
      }));
    }
    if (!ids.length) {
      await ctx.reply('No open positions to close.');
      return;
    }
    await ctx.reply(`⏳ /closeall — closing ${ids.length} position(s) one by one…`);
    let ok = 0;
    const failed: string[] = [];
    for (const it of ids) {
      try {
        await executeClosePosition(ctx, s.chainId, it.protocol, BigInt(it.tokenId), prefs, it.dex ?? 'uniswap');
        ok++;
      } catch {
        failed.push(it.tokenId);
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    await ctx.reply(
      `✅ /closeall selesai — diproses=${ok}/${ids.length}${failed.length ? ` · gagal: ${failed.slice(0, 20).join(', ')}` : ''}`,
    );
  });

  // ── /screener (GMGN market trending) + /alerts ─────────────────────────
  bot.command('screener', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyScreener(ctx, 0, false);
  });

  bot.command('alerts', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyScreenerFilters(ctx, false);
  });

  // ── /qm & /qms — otomatisasi mint manual (2026-10-15) ────────────────────
  // /qm <CA>  : pipeline mint manual penuh dalam satu perintah — pool top-TVL,
  //             deposit auto (mode prefs), preview LIVE, gerbang keamanan SAMA
  //             dengan jalur Confirm (block = mint DITAHAN + bypass eksplisit),
  //             price-mismatch = berhenti di kartu konfirmasi kedua. Hanya
  //             lolos pass/warn tanpa mismatch yang langsung di-mint.
  // /qms <CA> : varian aman — selalu berhenti di kartu "✅ Confirm mint"
  //             (semua keputusan tetap di operator). Tidak ada jalur bypass
  //             otomatis: blok gerbang selalu butuh tombol manual.
  async function runQuickMint(ctx: Context, ca: Address, autoGo: boolean): Promise<void> {
    const userId = ctx.from!.id;
    const s = getSession(userId);
    if (!s.chainId) {
      await ctx.reply('Set chain dulu (/chain).');
      return;
    }
    // State mint bersih: sisa flow lain (close/swap/bridge) tidak boleh bocor ke sini.
    resetFlow(userId);
    s.chainId = getUserPrefs(userId).chainId ?? s.chainId;
    await ctx.reply(
      `⚡ Quick-mint ${autoGo ? 'AUTO' : '(confirm-first)'} · ${CHAINS[s.chainId].name}\n` +
        `Cari pool ${ca.slice(0, 10)}… (top TVL)`,
    );
    const prefs = getUserPrefs(userId);
    // FIX 30/12: 40-hex bisa berupa address POOL (mis. dari alert anti-LVR), bukan token CA.
    // Coba resolve targeted-pool dulu; berhasil → langsung kartu konfirmasi (bukan
    // "tidak ada pool" palsu dari listPoolsForToken yg menganggap ini token).
    if (!/^[0-9a-fA-F]{64}$/.test(ca)) {
      try {
        const resolved = await resolveListedPoolFromPaste(s.chainId, ca);
        if (resolved) {
          const { pool, memeToken } = resolved;
          s.tokenCa = memeToken;
          s.pools = [pool];
          s.selectedPool = pool;
          s.depositToken = undefined;
          s.depositSymbol = undefined;
          s.depositUserPicked = false;
          s.createV4Meme = undefined;
          s.step = 'confirm_mint';
          const built = await buildMintConfirmMessage(s);
          let body = built.text;
          if (built.dumpExtreme) {
            s.step = 'confirm_mint';
          }
          await ctx.reply(
            `🎯 Targeted pool · ${pool.label}\n` +
              `meme ${memeToken}\n\n` +
              body,
            {
              reply_markup: built.dumpExtreme
                ? mintMismatchKeyboard()
                : mintConfirmKeyboard({
                  priceMismatch: built.priceMismatch,
                  suggestWidth: built.rangeSuggestedWidth,
                  followAdvice: built.followAdvice,
                }),
            },
          );
          return;
        }
      } catch {
        /* bukan pool → lanjut jalur token CA seperti biasa */
      }
    }
    const pools = await listPoolsForToken(s.chainId, ca, prefs.minTvlUsd);
    if (!pools.length) {
      s.tokenCa = ca;
      s.createV4Meme = ca;
      s.createV4Quote = primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
      s.step = 'confirm_create_v4';
      await ctx.reply(
        'Tidak ada pool v3/v4 (min TVL). Flow /add (create v4 pool) DISIAPKAN — ' +
          'cek keamanan & konfirmasi manual tetap wajib (tidak ada auto-create).',
        { reply_markup: createV4PreviewKeyboard() },
      );
      return;
    }
    const pool = pools[0]!;
    s.tokenCa = ca;
    s.pools = pools.slice(0, 20);
    s.selectedPool = pool;
    s.depositToken = undefined;
    s.depositSymbol = undefined;
    s.depositUserPicked = false;
    s.createV4Meme = ca;
    s.createV4Quote = primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
    try {
      const { resolveDepositForPool } = await import('./quickMint.js');
      const dep = await resolveDepositForPool(
        s.chainId,
        pool,
        prefs.depositMode ?? s.depositMode ?? 'auto',
        undefined,
        false,
        ca,
      );
      s.depositToken = dep.address;
      s.depositSymbol = dep.symbol;
      s.depositUserPicked = false;
      s.step = 'confirm_mint';
      const built = await buildMintConfirmMessage(s);
      let text = built.text;
      if (dep.note) text = `${text}\n\nℹ️ ${dep.note}`;
      if (!autoGo) {
        // /qms: kartu konfirmasi standar — tombol ✅ Confirm mint yang mengeksekusi.
        // Dump-ekstrem → naik ke keyboard mismatch (konfirmasi kedua, audit 02/11).
        await ctx.reply(text, {
          reply_markup: built.dumpExtreme
            ? mintMismatchKeyboard()
            : mintConfirmKeyboard({
            priceMismatch: built.priceMismatch,
            suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
          }),
          parse_mode: 'Markdown',
        });
        return;
      }
      // /qm AUTO: gerbang keamanan SEKARANG (hasil = keputusan auto-mint).
      const sec = await manualMintSecurityGate(s);
      const secLine = secShowEnabled() ? secText(sec) : null;
      if (sec.action === 'block') {
        s.step = 'confirm_mint';
        const body =
          `⛔ Quick-mint DITAHAN — token gagal cek keamanan\n\n` +
          `${sec.reason ?? 'security check failed'}\n\n` +
          (secLine ? `${secLine}\n\n` : '') +
          `Pool: ${pool.label}\n` +
          `Review manual → tombol di bawah (bypass eksplisit, tercatat di log).`;
        await ctx.reply(body, { reply_markup: mintUnsafeKeyboard() });
        return;
      }
      if (built.priceMismatch) {
        s.step = 'confirm_mint';
        await ctx.reply(
          text +
            `\n\n⚠️ **Second confirmation required**\n` +
            `Pool tick ≠ DexScreener — quick-mint AUTO berhenti di sini.\n` +
            `Lanjut hanya lewat tombol konfirmasi.`,
          { reply_markup: mintMismatchKeyboard(), parse_mode: 'Markdown' },
        );
        return;
      }
      if (built.dumpExtreme) {
        s.step = 'confirm_mint';
        await ctx.reply(
          text +
            `\n\n⚠️ **Second confirmation required**\n` +
            `Buy-dip ekstrem (butuh dump ≥ ${DUMP_TO_FILL_WARN_PCT}% lagi untuk terisi) — ` +
            `quick-mint AUTO berhenti di sini (audit 02/11: pola ini −95% di IGNITION).`,
          { reply_markup: mintMismatchKeyboard(), parse_mode: 'Markdown' },
        );
        return;
      }
      if (secLine) await ctx.reply(`${secLine}`);
      console.log(`[qm] auto-mint ${ca} pool=${pool.label} dep=${s.depositSymbol}`);
      await ctx.reply('⏳ Quick-mint AUTO dieksekusi…');
      await executeMintFromConfirm(ctx, s, { fromCommand: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      s.step = 'idle';
      await ctx.reply(`Quick-mint gagal disiapkan: ${msg.slice(0, 300)}`);
    }
  }

  bot.command('qm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const m = (ctx.message?.text ?? '').match(/0x[a-fA-F0-9]{40}/);
    if (!m) {
      await ctx.reply('Pakai: /qm <0xCA> — mint otomatis pool top-TVL (gate keamanan tetap jalan).');
      return;
    }
    let ca: Address;
    try {
      ca = assertAddress(m[0]);
    } catch (e) {
      await ctx.reply(`CA tidak valid: ${e instanceof Error ? e.message.slice(0, 160) : e}`);
      return;
    }
    await runQuickMint(ctx, ca, true);
  });

  bot.command('qms', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const m = (ctx.message?.text ?? '').match(/0x[a-fA-F0-9]{40}/);
    if (!m) {
      await ctx.reply('Pakai: /qms <0xCA> — quick-mint dengan kartu konfirmasi manual.');
      return;
    }
    let ca: Address;
    try {
      ca = assertAddress(m[0]);
    } catch (e) {
      await ctx.reply(`CA tidak valid: ${e instanceof Error ? e.message.slice(0, 160) : e}`);
      return;
    }
    await runQuickMint(ctx, ca, false);
  });

  // ── /apr (Krystal LP top APR · chain 4663 Robinhood) ────────────────────
  bot.command('apr', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyApr(ctx, 'top', false, true);
  });

  bot.callbackQuery('apr:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Refreshing…' });
    await replyApr(ctx, 'top', true, true);
  });

  bot.callbackQuery('apr:top', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await replyApr(ctx, 'top', true);
  });

  bot.callbackQuery('apr:free', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'LP bebas · TVL ≥ $5k' });
    await replyApr(ctx, 'free', true);
  });

  bot.callbackQuery('apr:hook', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Pool permissioned' });
    await replyApr(ctx, 'hook', true);
  });

  bot.callbackQuery('apr:new', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cek pool baru…' });
    await replyApr(ctx, 'new', true);
  });

  // ── /portfolio (kinerja wallet LP · LP Agent, chain ROBINHOOD) ──────────
  bot.command('portfolio', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyPortfolio(ctx, ctx.match?.trim() ?? '', false);
  });

  // Regex: data = `pf:refresh|<CHAIN>|<ADDRESS>` → refresh tetap di wallet/chain yang sama.
  bot.callbackQuery(/^pf:refresh\|(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Refreshing…' });
    const [chain = '', addr = ''] = String(ctx.match![1]).split('|');
    await replyPortfolio(ctx, `${chain} ${addr}`, true);
  });

  bot.callbackQuery('scr:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Refreshing…' });
    await replyScreener(ctx, 0, true, true);
  });

  bot.callbackQuery(/^scr:page:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const page = Number(ctx.match![1]);
    await ctx.answerCallbackQuery();
    await replyScreener(ctx, page, true, false);
  });

  bot.callbackQuery('scr:filters', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await replyScreenerFilters(ctx, true);
  });

  bot.callbackQuery(/^scr:iv:(1m|5m|1h|6h|24h)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const iv = ctx.match![1] as '1m' | '5m' | '1h' | '6h' | '24h';
    setUserPrefs(ctx.from!.id, { screenerInterval: iv });
    await ctx.answerCallbackQuery({ text: `Interval ${iv}` });
    await replyScreenerFilters(ctx, true);
  });

  bot.callbackQuery(/^scr:edit:(vol|kol|fees|mcap|maxmcap|limit)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const field = ctx.match![1]!;
    const s = getSession(ctx.from!.id);
    const stepMap = {
      vol: 'await_screener_vol',
      kol: 'await_screener_kol',
      fees: 'await_screener_fees',
      mcap: 'await_screener_mcap',
      maxmcap: 'await_screener_maxmcap',
      limit: 'await_screener_limit',
    } as const;
    s.step = stepMap[field as keyof typeof stepMap];
    const prompts: Record<string, string> = {
      vol: 'Send <b>min volume USD</b> (e.g. <code>300000</code> or <code>300k</code>).',
      kol: 'Send <b>min KOL count</b> (e.g. <code>10</code>).',
      fees: 'Send <b>min total fees</b> in native units (e.g. <code>0.5</code>).',
      mcap: 'Send <b>min market cap USD</b> (e.g. <code>500k</code>).',
      maxmcap: 'Send <b>max market cap USD</b> (e.g. <code>50m</code>). <code>0</code> = no cap.',
      limit: 'Send <b>max results</b> (1–100, e.g. <code>20</code>).',
    };
    await ctx.answerCallbackQuery();
    await ctx.reply(prompts[field]! + '\n\n/cancel to abort.', { parse_mode: 'HTML' });
  });

  bot.callbackQuery(/^alert:edit:(vol|kol|fees|mcap|maxmcap)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const field = ctx.match![1]!;
    const s = getSession(ctx.from!.id);
    const stepMap = {
      vol: 'await_alert_vol',
      kol: 'await_alert_kol',
      fees: 'await_alert_fees',
      mcap: 'await_alert_mcap',
      maxmcap: 'await_alert_maxmcap',
    } as const;
    s.step = stepMap[field as keyof typeof stepMap];
    const prompts: Record<string, string> = {
      vol: 'Alert <b>min 5m volume USD</b> (e.g. <code>300k</code>).',
      kol: 'Alert <b>min KOL</b> (e.g. <code>3</code>).',
      fees: 'Alert <b>min fees</b> (e.g. <code>0.5</code>).',
      mcap: 'Alert <b>min mcap USD</b> (e.g. <code>300k</code>).',
      maxmcap: 'Alert <b>max mcap USD</b> (e.g. <code>50m</code>). <code>0</code> = no cap.',
    };
    await ctx.answerCallbackQuery();
    await ctx.reply(prompts[field]! + '\n\n/cancel to abort.', { parse_mode: 'HTML' });
  });

  bot.callbackQuery(/^alert:(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const on = ctx.match![1] === 'on';
    setUserPrefs(ctx.from!.id, { alertEnabled: on });
    await ctx.answerCallbackQuery({ text: on ? 'Alerts ON' : 'Alerts OFF' });
    await replyScreenerFilters(ctx, true);
  });

  bot.callbackQuery('scr:defaults', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    setUserPrefs(ctx.from!.id, {
      screenerInterval: '6h',
      screenerMinVolumeUsd: 300_000,
      screenerMinKol: 10,
      screenerMinTotalFee: 0.5,
      screenerMinMcapUsd: 500_000,
      screenerMaxMcapUsd: 50_000_000,
      screenerLimit: 20,
      alertEnabled: true,
      alertMinVolumeUsd: 300_000,
      alertMinMcapUsd: 300_000,
      alertMaxMcapUsd: 50_000_000,
      alertMinKol: 3,
      alertMinTotalFee: 0.5,
    });
    await ctx.answerCallbackQuery({ text: 'Defaults restored' });
    await replyScreenerFilters(ctx, true);
  });

  bot.callbackQuery('scr:run', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Screening…' });
    await replyScreener(ctx, 0, true, true);
  });

  bot.callbackQuery(/^scr:mint:(0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const ca = ctx.match![1] as Address;
    await ctx.answerCallbackQuery({ text: 'Opening mint…' });
    const s = syncSessionFromPrefs(ctx.from!.id);
    try {
      await startMintFromCa(ctx, s, ca);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Mint open failed:\n${msg.slice(0, 400)}`);
    }
  });

  // Pool pick → confirm with saved settings (width / amount / deposit mode)
  bot.callbackQuery(/^pool:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const idx = Number(ctx.match![1]);
    if (!s.pools?.[idx] || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    s.selectedPool = s.pools[idx];
    // Drop stale deposit from a previous pool (was causing "not in pool" on mint)
    s.depositToken = undefined;
    s.depositSymbol = undefined;
    s.depositUserPicked = false;
    await ctx.answerCallbackQuery({ text: 'Loading preview…' });

    try {
      const { resolveDepositForPool } = await import('./quickMint.js');
      const dep = await resolveDepositForPool(
        s.chainId,
        s.selectedPool,
        s.depositMode ?? 'auto',
        undefined,
        false,
        s.tokenCa,
      );

      s.depositToken = dep.address;
      s.depositSymbol = dep.symbol;
      s.depositUserPicked = false;
      s.step = 'confirm_mint';
      const built = await buildMintConfirmMessage(s);
      let text = built.text;
      if (dep.note) text = `${text}\n\nℹ️ ${dep.note}`;
      await ctx.editMessageText(text, {
        reply_markup: built.dumpExtreme
          ? mintMismatchKeyboard()
          : mintConfirmKeyboard({
            priceMismatch: built.priceMismatch,
            suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
          }),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Offer manual pick if auto-resolve failed
      s.step = 'pick_asset';
      const assets = await poolDepositAssets(s.chainId, s.selectedPool);
      const kb = new InlineKeyboard();
      for (const a of assets) {
        kb.text(a.symbol, `asset:${a.address}`).row();
      }
      kb.text('⚙️ Change width first', 'pool:pickwidth').row();
      kb
        .text('💵 Fix $50', 'set:size:usd:50')
        .text('💵 Fix $100', 'set:size:usd:100')
        .text('25%', 'set:amt:25')
        .row();
      try {
        await ctx.editMessageText(
          `Pool: ${s.selectedPool.label}\n\n` +
            `Auto deposit failed: ${msg.slice(0, 200)}\n` +
            `Pick deposit asset — atau tap size cepat (USD auto-konversi ke WETH/USDG):`,
          { reply_markup: kb },
        );
      } catch {
        await ctx.reply(`Preview failed:\n${msg.slice(0, 400)}`);
      }
    }
  });

  bot.callbackQuery('pool:pickwidth', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool) {
      await ctx.answerCallbackQuery({ text: 'Pick a pool first' });
      return;
    }
    s.step = 'pick_width';
    const kb = new InlineKeyboard();
    for (const w of RANGE_PRESETS) {
      kb.text(mark(s.widthPercent === w, `${w}%`), `width:${w}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `Pool: ${s.selectedPool.label}\n\nSelect range width:`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery('pool:pickasset', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Pick a pool first' });
      return;
    }
    s.step = 'pick_asset';
    const assets = await poolDepositAssets(s.chainId, s.selectedPool);
    const kb = new InlineKeyboard();
    for (const a of assets) {
      kb.text(a.symbol, `asset:${a.address}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `Pool: ${s.selectedPool.label}\nWidth ${s.widthPercent}%.\nPick deposit asset:`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^width:(\d+(?:\.\d+)?)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const w = parseWidthPercent(ctx.match![1], NaN);
    if (!Number.isFinite(w) || !s.chainId || !s.selectedPool) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    s.widthPercent = w;
    setUserPrefs(ctx.from!.id, { widthPercent: w });
    await ctx.answerCallbackQuery({ text: `Width ${w}% ✓` });

    // If deposit already chosen → re-preview with live range/price; else pick asset
    if (s.depositToken) {
      try {
        s.step = 'confirm_mint';
        const built = await buildMintConfirmMessage(s);
        await ctx.editMessageText(built.text, {
          reply_markup: built.dumpExtreme
            ? mintMismatchKeyboard()
            : mintConfirmKeyboard({
            priceMismatch: built.priceMismatch,
            suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
          }),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.editMessageText(`Preview failed: ${msg.slice(0, 300)}`);
      }
      return;
    }

    s.step = 'pick_asset';
    const assets = await poolDepositAssets(s.chainId, s.selectedPool);
    const kb = new InlineKeyboard();
    for (const a of assets) {
      kb.text(a.symbol, `asset:${a.address}`).row();
    }
    await ctx.editMessageText(
      `Width ${w}% (saved).\nPick deposit asset (single-sided):`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^asset:(0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.chainId || !s.selectedPool || !s.widthPercent) {
      await ctx.answerCallbackQuery({ text: 'Session expired' });
      return;
    }
    const token = ctx.match![1] as Address;
    const pool = s.selectedPool;
    const tLower = token.toLowerCase();
    const wrapped = CHAINS[s.chainId].wrapped.toLowerCase();
    const native = '0x0000000000000000000000000000000000000000';
    const inPool =
      pool.token0.toLowerCase() === tLower ||
      pool.token1.toLowerCase() === tLower ||
      (tLower === wrapped &&
        (pool.token0.toLowerCase() === native || pool.token1.toLowerCase() === native));
    if (!inPool) {
      await ctx.answerCallbackQuery({
        text: 'Asset not in this pool — pick another',
        show_alert: true,
      });
      return;
    }
    s.depositToken = token;
    const meta = await getTokenMeta(s.chainId, token);
    s.depositSymbol = meta.symbol;
    s.depositUserPicked = true;
    s.step = 'await_percent';
    const eff = await getEffectiveDepositBalance(s.chainId, token);
    await ctx.answerCallbackQuery();

    let balLine = `Balance: \`${formatUnits(eff.erc20, meta.decimals)} ${meta.symbol}\``;
    if (eff.isWrapped) {
      const nativeSym = CHAINS[s.chainId].nativeSymbol;
      balLine +=
        `\nNative ${nativeSym}: \`${formatUnits(eff.native, 18)}\` (wrappable \`${formatUnits(eff.wrappable, 18)}\` after gas reserve)` +
        `\n*Available for %*: \`${formatUnits(eff.effective, 18)} ${meta.symbol}\` (WETH/WBNB + wrappable native)` +
        `\n_Shortfall is auto-wrapped on mint._`;
    }

    await ctx.editMessageText(
      `Deposit *${meta.symbol}*\n${balLine}\n\n` +
        `Send % of available to use (1–100), e.g. \`25\` or \`12.5\``,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('mint:confirm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }

    // P4: hapus keyboard SEGERA — jendela klik-dobel tertutup, feedback visual instan.
    try {
      await ctx.editMessageReplyMarkup();
    } catch {
      /* kartu mungkin sudah berganti — abaikan */
    }

    // Re-check live mismatch before mint (pool tick can move)
    try {
      const built = await buildMintConfirmMessage(s);
      if (built.priceMismatch) {
        await ctx.answerCallbackQuery({ text: 'Price mismatch — confirm risk' }).catch(() => {});
        await ctx.editMessageText(
          built.text +
            `\n\n⚠️ **Second confirmation required**\n` +
            `Pool now is the **on-chain tick**, not DexScreener.\n` +
            `Only proceed if you accept a possibly off-market range.`,
          { reply_markup: mintMismatchKeyboard(), parse_mode: 'Markdown' },
        );
        return;
      }
    } catch (e) {
      // If re-preview fails, still allow force path via mint attempt
      console.warn('[mint:confirm recheck]', e instanceof Error ? e.message : e);
    }

    // P1: anti-mint-dobel — pipeline masih jalan dari klik sebelumnya
    if (s.mintBusy) {
      await ctx.answerCallbackQuery({ text: '⏳ Mint masih diproses — tunggu kartu hasil' }).catch(() => {});
      return;
    }

    await executeMintFromConfirm(ctx, s);
  });

  /** User accepted pool/market mismatch — mint anyway */
  bot.callbackQuery('mint:confirm:force', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    // P4: hapus keyboard SEGERA (anti klik-dobel)
    try {
      await ctx.editMessageReplyMarkup();
    } catch {
      /* ignore */
    }
    // P1: anti-mint-dobel
    if (s.mintBusy) {
      await ctx.answerCallbackQuery({ text: '⏳ Mint masih diproses — tunggu kartu hasil' }).catch(() => {});
      return;
    }
    await executeMintFromConfirm(ctx, s);
  });

  /** Operator menerima risiko token (honeypot/tax/top10 gagal cek) — mint dengan bypass eksplisit. */
  bot.callbackQuery('mint:unsafe:go', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    // P1: anti-mint-dobel
    if (s.mintBusy) {
      await ctx.answerCallbackQuery({ text: '⏳ Mint masih diproses — tunggu kartu hasil' }).catch(() => {});
      return;
    }
    s.mintSecurityBypass = true;
    // P4: hapus keyboard SEGERA (anti klik-dobel)
    try {
      await ctx.editMessageReplyMarkup();
    } catch {
      /* ignore */
    }
    await ctx.answerCallbackQuery({ text: '⚠️ Bypass — minting…' }).catch(() => {});
    await executeMintFromConfirm(ctx, s);
  });

  /**
   * 🔍 Cek keamanan (ON-DEMAND). Dijalankan hanya saat tombol ditekan → jalur preview tidak
   * menambah satu pun panggilan GMGN. Hasil ditempel ke kartu preview yang sedang tampil;
   * kalau `block`, keyboard diganti ke "Mint anyway" (bypass eksplisit) — sama seperti gerbang
   * di jalur Confirm. Dedupe 20 s supaya spam tombol tidak mengundang GMGN 429.
   */
  bot.callbackQuery('sec:check', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const kind: 'mint' | 'createv4' | null =
      s.step === 'confirm_create_v4' ? 'createv4' : s.step === 'confirm_mint' ? 'mint' : null;
    if (!kind) {
      await ctx.answerCallbackQuery({ text: 'Tidak ada preview mint yang aktif' });
      return;
    }
    // P5 (2026-12-30): dedupe 20s→5s — kartu dulu hanya placeholder "jalan di background",
    // cek ulang cepat aman; hasil dedupe via in-flight promise rugScan (bukan permintaan baru).
    if (s.secCheckAt && Date.now() - s.secCheckAt < 5_000) {
      await ctx.answerCallbackQuery({ text: 'Baru saja dicek — hasil ada di kartu' });
      return;
    }
    await ctx.answerCallbackQuery({ text: '🔍 Cek keamanan token…' }).catch(() => {});
    const sec =
      kind === 'createv4' ? await manualCreateV4SecurityGate(s) : await manualMintSecurityGate(s);
    s.secCheckAt = Date.now();
    const line =
      secText(sec) ??
      (sec.action === 'block'
        ? `⛔ Cek token GAGAL: ${sec.reason ?? 'tidak lolos cek keamanan'} — Confirm akan MENAHAN mint`
        : '🔍 Cek token: pasangan token belum lengkap — tak dipindai');

    const m = ctx.callbackQuery?.message as { text?: string } | undefined;
    let base = m?.text ?? '';
    if (s.secBlockText && base.includes(s.secBlockText)) {
      base = base.replace(s.secBlockText, '').trimEnd();
    }
    if (!base) {
      base =
        kind === 'createv4'
          ? (s.createV4PreviewText ?? '')
          : await buildMintConfirmMessage(s)
              .then((b) => b.text)
              .catch(() => '');
    }
    const kb =
      sec.action === 'block'
        ? kind === 'createv4'
          ? createV4UnsafeKeyboard()
          : mintUnsafeKeyboard()
        : kind === 'createv4'
          ? createV4PreviewKeyboard()
          : mintConfirmKeyboard({
              priceMismatch: s.mintPriceMismatch,
              suggestWidth: s.rangeSuggestedWidth,
              followAdvice: !!s.adviceFollowAvailable,
            });
    s.secBlockText = line;
    if (sec.action === 'block') {
      console.warn(`[mint] security BLOCK (cek manual) · ${sec.reason} · ${s.selectedPool?.label ?? s.createV4Meme ?? ''}`);
    }
    // 🧬 Rug-scan — P2: BACKGROUND (share in-flight per CA), kartu TIDAK diblokir menunggu 60s.
    let memeLike: Address | undefined;
    if (kind === 'createv4') {
      memeLike = (s.createV4Meme ?? s.tokenCa) as Address | undefined;
    } else {
      try {
        const { isCoreToken } = await import('../chain/swap.js');
        const cands = [
          (s.selectedPool?.poolKey?.currency0 ?? s.selectedPool?.token0) as Address | undefined,
          (s.selectedPool?.poolKey?.currency1 ?? s.selectedPool?.token1) as Address | undefined,
        ];
        memeLike = cands.find((a) => a && !isCoreToken(s.chainId, a)) ?? undefined;
      } catch {
        memeLike = undefined;
      }
    }
    const rugCached = memeLike ? rugScanCached(s.chainId, memeLike) : null;
    const rugPlaceholder = '🧬 Rug-scan jalan di background — hasil menyusul di kartu ini…';
    const rugLineOut = rugCached ? rugLineFromVerdict(rugCached) : memeLike ? rugPlaceholder : null;
    const out = base ? `${base}\n\n${line}${rugLineOut ? `\n${rugLineOut}` : ''}` : `${line}${rugLineOut ? `\n${rugLineOut}` : ''}`;
    try {
      await ctx.editMessageText(out, { reply_markup: kb });
    } catch (e) {
      console.warn('[sec:check] edit kartu gagal', e instanceof Error ? e.message : e);
      try {
        await ctx.reply(out, { reply_markup: kb });
      } catch {
        /* ignore */
      }
    }

    // Fase-2 background: tempel hasil rug-scan saat siap.
    // Skip bila mint sudah jalan (jangan timpa kartu progress) atau flow sudah pindah.
    if (memeLike && !rugCached) {
      const chatId = ctx.chat?.id;
      const msgId = ctx.callbackQuery?.message?.message_id;
      const stepSnapshot = s.step;
      void (async () => {
        try {
          const rv = await rugScanPromise(s.chainId, memeLike!);
          if (!rv) return; // bridge down — biarkan placeholder, jangan spam edit
          if (s.mintBusy) return;
          if (s.step !== stepSnapshot) return;
          if (!chatId || !msgId) return;
          const rugLine = rugLineFromVerdict(rv);
          const out2 = out.split(rugPlaceholder).join(rugLine);
          await ctx.api.editMessageText(chatId, msgId, out2, { reply_markup: kb });
        } catch {
          /* kartu sudah berganti / edit gagal — abaikan (fail-open) */
        }
      })();
    }
  });

  async function executeMintFromConfirm(
    ctx: Context,
    s: UserSession,
    opts?: { fromCommand?: boolean },
  ): Promise<void> {
    // P1: hard-lock anti-mint-dobel — flag diset SEBELUM await pertama (atomik di JS),
    // dibuka di finally supaya semua jalur keluar (sukses / block security / gagal / throw)
    // selalu membersihkan. Guard per-handler di atas hanya fast-path UX.
    s.mintBusy = true;
    try {
      await executeMintFromConfirmInner(ctx, s, opts);
    } finally {
      s.mintBusy = false;
    }
  }

  async function executeMintFromConfirmInner(
    ctx: Context,
    s: UserSession,
    opts?: { fromCommand?: boolean },
  ): Promise<void> {
    if (!s.selectedPool || !s.depositToken) return;
    const fromCommand = opts?.fromCommand === true;
    if (!fromCommand) await ctx.answerCallbackQuery({ text: 'Minting…' }).catch(() => {});
    const progressText =
      '⏳ Minting position…\n_(wrap / ETH→stable auto if enabled)_';
    if (fromCommand) {
      await ctx.reply(progressText, { parse_mode: 'Markdown' });
    } else {
      await ctx.editMessageText(progressText, { parse_mode: 'Markdown' });
    }
    const prepLines: string[] = [];
    // ---- Gerbang keamanan token (mint manual = eksposur BARU) ----
    // Flag keras (honeypot/can't sell/blacklist/tax/top10/rug) → mint ditahan sampai
    // operator menekan "Mint anyway" (bypass eksplisit + ter-log). GMGN tak dapat dicek
    // → tetap lanjut, tapi dicatat di laporan.
    if (s.mintSecurityBypass) {
      s.mintSecurityBypass = undefined;
      prepLines.push('⚠️ security check di-BYPASS operator (mint anyway)');
      console.warn(`[mint] security bypass dipakai · pool ${s.selectedPool?.label ?? ''}`);
    } else {
      const sec = await manualMintSecurityGate(s);
      if (sec.action === 'block') {
        const body =
          `⚠️ Token gagal cek keamanan — mint DITAHAN\n\n` +
          `${sec.reason ?? 'security check failed'}\n\n` +
          (sec.lines.length ? `${sec.lines.join('\n')}\n\n` : '') +
          `Pool: ${s.selectedPool?.label ?? ''}\n\n` +
          `Tekan "⚠️ Mint anyway" kalau lo sadar risikonya (bypass eksplisit, tercatat di log).`;
        console.warn(`[mint] security BLOCK · ${sec.reason} · ${s.selectedPool?.label ?? ''}`);
        try {
          await ctx.editMessageText(body, { reply_markup: mintUnsafeKeyboard() });
        } catch {
          await ctx.reply(body, { reply_markup: mintUnsafeKeyboard() });
        }
        return;
      }
      const secLine = secShowEnabled() ? secText(sec) : null;
      if (secLine) {
        // Hasil `pass` juga tampil — supaya tidak pernah senyap (keluhan 2026-10-10).
        prepLines.push(secLine);
        if (sec.action === 'warn') {
          console.warn(`[mint] security WARN · ${sec.reason ?? '-'} · ${s.selectedPool?.label ?? ''}`);
        }
        try {
          // Tampilkan hasil cek SEBELUM mint selesai.
          await ctx.editMessageText(`⏳ Minting position…\n${secLine}`);
        } catch {
          /* edit progress opsional — gagal edit bukan alasan membatalkan mint */
        }
      }
    }
    try {
      const selected = s.selectedPool;
      const prefs = getUserPrefs(ctx.from!.id);

      // Pool v4 dengan hooks != 0x0 = permissioned: mint dari EOA hampir pasti ditolak
      // hook sebelumAddLiquidity (LiquidityNotAllowed). Peringatkan di depan — baris ini
      // juga muncul di blok "Prep:" saat mint gagal.
      if (selected.poolKey?.hooks) {
        const { isPermissionedPool } = await import('../chain/v4Errors.js');
        if (isPermissionedPool(selected.poolKey.hooks)) {
          prepLines.push(
            `🔴 pool permissioned (hooks ${selected.poolKey.hooks.slice(0, 10)}…) — mint EOA kemungkinan ditolak hook`,
          );
        }
      }

      // 🧬 Rug-scan (vet_rug via host file-bridge) — warn-only, TIDAK pernah menahan mint.
      // Jalur manual paste-CA/quick-mint saja; copy pool & flip tidak memanggil ini.
      {
        const { isCoreToken } = await import('../chain/swap.js');
        const cands = [
          (selected.poolKey?.currency0 ?? selected.token0) as Address | undefined,
          (selected.poolKey?.currency1 ?? selected.token1) as Address | undefined,
        ];
        const scanCa =
          cands.find((a) => a && !isCoreToken(s.chainId, a)) ?? undefined;
        // P2: budget pendek — scan penuh dipangkatkan via kick preview / fase-2 sec:check.
        // Cache biasanya sudah ada saat Confirm; kalau belum, jangan blokir mint 45s.
        const v = scanCa ? await rugScanAwait(s.chainId, scanCa, 5_000) : null;
        const rugLine = rugLineFromVerdict(v);
        prepLines.push(rugLine);
        if (v?.score != null && v.score >= 70) {
          console.warn(`[mint] rug-scan HIGH · ${v.score}/100 · ${scanCa}`);
        }
        s.rugScanLine = rugLine;
      }

      // Dep Auto: always re-derive deposit from live pool legs (WETH vs USDG).
      // Never mint with a token that isn't currency0/currency1.
      {
        const { resolveDepositForPool } = await import('./quickMint.js');
        const mode = prefs.depositMode ?? s.depositMode ?? 'auto';
        const resolved = await resolveDepositForPool(
          s.chainId,
          selected,
          mode,
          s.depositToken,
          s.depositUserPicked === true,
          s.tokenCa, // meme CA → deposit = exact other pool token (v3 ETH/meow)
        );
        if (
          !s.depositToken ||
          s.depositToken.toLowerCase() !== resolved.address.toLowerCase()
        ) {
          console.log(
            `[mint] deposit re-resolved ${s.depositSymbol ?? s.depositToken} → ${resolved.symbol}` +
              (resolved.note ? ` (${resolved.note})` : ''),
          );
        }
        if (resolved.note) prepLines.push(resolved.note);
        s.depositToken = resolved.address;
        s.depositSymbol = resolved.symbol;
      }

      // Auto ETH/WETH → USDG/USDC when deposit is stable (hard-fail if short & can't fund)
      {
        const { isStableToken, prepareStableDepositForMint } = await import('../chain/swap.js');
        if (isStableToken(s.chainId, s.depositToken)) {
          try {
            const prep = await prepareStableDepositForMint({
              chainId: s.chainId,
              stableToken: s.depositToken,
              sizeMode: s.sizeMode,
              balancePercent: s.balancePercent,
              fixedAmountHuman: s.fixedAmountHuman,
              autoSwap: prefs.autoSwapEthToStable,
            });
            prepLines.push(...prep.lines);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.warn('[mint auto stable]', msg);
            // Fail mint early with clear reason (do not attempt 0-balance mint)
            await ctx.reply(`❌ Can't fund stable deposit:\n${msg.slice(0, 500)}`);
            return;
          }
        }
      }

      // v4 native ETH pools: always pass protocol+key (bytes32 poolId must not hit v3 path)
      const protocol =
        selected.protocol === 'v4' ||
        (typeof selected.poolId === 'string' && /^0x[a-fA-F0-9]{64}$/i.test(selected.poolId)) ||
        /^0x[a-fA-F0-9]{64}$/i.test(String(selected.poolAddress))
          ? 'v4'
          : (selected.protocol ?? 'v3');

      const mintDex: DexId =
        protocol === 'v4' ? 'uniswap' : (selected.dex ?? 'uniswap');

      // Auto is resolved at preview time and persisted on the session; if missing
      // (e.g. stale flow), fall back to the swap-free Ladder instead of Split.
      const concreteManualMode =
        s.strategy === 'bidask' && s.manualBidAskMode === 'auto'
          ? (s.resolvedManualBidAskMode ?? 'ladder')
          : s.manualBidAskMode;

      const result = await mintSingleSided({
        chainId: s.chainId,
        poolAddress: selected.poolAddress,
        depositToken: s.depositToken,
        balancePercent: s.balancePercent,
        sizeMode: s.sizeMode,
        fixedAmountHuman: s.fixedAmountHuman,
        widthPercent: s.widthPercent,
        strategy: s.strategy,
        manualBidAskMode:
          s.strategy === 'bidask' && protocol === 'v4' ? concreteManualMode : undefined,
        splitBidAskInRange:
          s.strategy === 'bidask' &&
          concreteManualMode === 'split' &&
          protocol === 'v4' &&
          !!selected.poolKey &&
          String(selected.poolKey.currency0).toLowerCase() !== '0x0000000000000000000000000000000000000000' &&
          String(selected.poolKey.currency1).toLowerCase() !== '0x0000000000000000000000000000000000000000',
        protocol,
        dex: mintDex,
        poolKey: selected.poolKey,
        poolId: selected.poolId ?? (protocol === 'v4' ? (selected.poolAddress as `0x${string}`) : undefined),
      });
      s.resolvedManualBidAskMode = undefined;
      s.manualBidAskAutoNote = undefined;

      // On-chain mint succeeded — never report "Mint failed" for post-mint bookkeeping.
      try {
        const autoLadder =
          s.strategy === 'bidask' &&
          concreteManualMode === 'ladderToken' &&
          !!result.swap;
        const bookDepositToken =
          autoLadder && result.depositToken ? result.depositToken : s.depositToken;
        const depMeta = await getTokenMeta(s.chainId, bookDepositToken);
        const depHuman = humanToFloat(result.depositAmount, depMeta.decimals);
        const depUsd = ((await getTokenPriceUsd(s.chainId, bookDepositToken)) ?? 0) * depHuman;

        // A bid-ask mint produces several NFTs in one tx; record each rung with its own
        // range and its own share of the deposit, tied together by one ladder id.
        const isLadder = (result.legs?.length ?? 0) > 1;
        const ladderId = isLadder ? `ld_${result.hash.slice(2, 14)}` : undefined;
        const rungs =
          result.legs && result.legs.length > 0
            ? result.legs
            : [
                {
                  tokenId: result.tokenId,
                  tickLower: result.tickLower,
                  tickUpper: result.tickUpper,
                  amount: result.depositAmount,
                },
              ];

        for (const [i, leg] of rungs.entries()) {
          recordOpenPosition({
            chainId: s.chainId,
            tokenId: leg.tokenId.toString(),
            poolAddress: String(result.poolAddress),
            token0: result.token0,
            token1: result.token1,
            fee: result.fee,
            tickLower: leg.tickLower,
            tickUpper: leg.tickUpper,
            protocol: result.protocol ?? selected.protocol ?? 'v3',
            dex: result.dex ?? mintDex,
            ladderId,
            rungIndex: ladderId ? i : undefined,
          });
          const legToken = leg.token ?? bookDepositToken;
          const legIsDep = legToken.toLowerCase() === bookDepositToken.toLowerCase();
          const legMeta = legIsDep ? depMeta : await getTokenMeta(s.chainId, legToken);
          const legPriceUsd = legIsDep
            ? (await getTokenPriceUsd(s.chainId, bookDepositToken)) ?? 0
            : (await getTokenPriceUsd(s.chainId, legToken)) ?? 0;
          const legHuman = humanToFloat(leg.amount, legMeta.decimals);
          recordLedger({
            chainId: s.chainId,
            tokenId: leg.tokenId.toString(),
            kind: 'deposit',
            tokenAddress: legToken,
            amountRaw: leg.amount.toString(),
            amountHuman: legHuman,
            usd: legHuman * legPriceUsd,
            txHash: result.hash,
          });
        }

        resetFlow(ctx.from!.id);
        getSession(ctx.from!.id).chainId = s.chainId;

        const wrapLine = result.wrap
          ? `Wrapped ${formatUnits(result.wrap.amount, 18)} native → ${depMeta.symbol}\n` +
            `wrap: ${txUrl(s.chainId, result.wrap.hash)}\n`
          : '';
        let autoSwapBlock = '';
        if (autoLadder && result.swap) {
          const inMeta = await getTokenMeta(
            s.chainId,
            result.swap.tokenIn ?? (bookDepositToken as `0x${string}`),
          );
          const outMeta = await getTokenMeta(s.chainId, result.depositToken);
          autoSwapBlock =
            `Auto-swap: ${formatUnits(result.swap.amountIn, inMeta.decimals)} ${inMeta.symbol} → ` +
            `${formatUnits(result.swap.received, outMeta.decimals)} ${outMeta.symbol}` +
            ` (${txAnchor(result.swap.txLink)})\n`;
        }

        const meta0 = await getTokenMeta(s.chainId, result.token0);
        const meta1 = await getTokenMeta(s.chainId, result.token1);
        const core = new Set(['WETH', 'WBNB', 'USDC', 'USDG', 'USDT', 'ETH', 'BNB']);
        const name = !core.has(meta0.symbol.toUpperCase())
          ? meta0.symbol
          : !core.has(meta1.symbol.toUpperCase())
            ? meta1.symbol
            : `${meta0.symbol}/${meta1.symbol}`;
        for (const leg of rungs) setPositionLabel(s.chainId, leg.tokenId.toString(), name);

        const compact = formatCompactRange({
          chainId: s.chainId,
          token0: result.token0,
          token1: result.token1,
          decimals0: meta0.decimals,
          decimals1: meta1.decimals,
          symbol0: meta0.symbol,
          symbol1: meta1.symbol,
          tickLower: result.tickLower,
          tickUpper: result.tickUpper,
          currentTick: result.currentTick,
        });
        const ver = result.protocol ?? selected.protocol ?? 'v3';
        const resultDex = result.dex ?? mintDex;
        const venueTag =
          ver === 'v4' ? 'v4' : resultDex === 'pancakeswap' ? 'PCS' : 'UNI';
        const uniLink = uniswapPositionUrl(s.chainId, result.tokenId, ver, resultDex);
        const splitLegs =
          result.legs && result.legs.length === 2 && result.legs.some((l) => l.token) ? result.legs : null;
        let splitBlock = '';
        let askLink = '';
        if (splitLegs) {
          const depTok = s.depositToken!;
          const fmtLeg = (leg: (typeof splitLegs)[number], label: string) => {
            const other = leg.token && leg.token.toLowerCase() !== depTok.toLowerCase();
            const m = !other ? depMeta : leg.token!.toLowerCase() === result.token0.toLowerCase() ? meta0 : meta1;
            return `${label} #${leg.tokenId} ${formatUnits(leg.amount, m.decimals)} ${m.symbol}`;
          };
          splitBlock = `Split: ${fmtLeg(splitLegs[0]!, 'BID')} · ${fmtLeg(splitLegs[1]!, 'ASK')}\n`;
          if (result.swap) {
            const otherSym =
              s.depositToken.toLowerCase() === result.token0.toLowerCase() ? meta1.symbol : meta0.symbol;
            splitBlock +=
              `Swap: ${formatUnits(result.swap.amountIn, depMeta.decimals)} ${depMeta.symbol} → ${otherSym}` +
              ` (${txAnchor(result.swap.txLink)})\n`;
          }
          const askUrl = uniswapPositionUrl(s.chainId, splitLegs[1]!.tokenId, ver, resultDex);
          askLink = ` · <a href="${askUrl}">Position #${splitLegs[1]!.tokenId}</a>`;
        }

        const prepBlock = prepLines.length ? prepLines.join('\n') + '\n' : '';
        await ctx.reply(
          `✅ ${escapeHtmlBot(name)} #${result.tokenId} [${venueTag}]\n` +
            prepBlock +
            wrapLine +
            autoSwapBlock +
            splitBlock +
            `Range: ${compact}\n` +
            `Deposited ~${formatUnits(result.depositAmount, depMeta.decimals)} ${depMeta.symbol} (${formatUsd(depUsd)})\n` +
            `mint: ${txAnchor(result.txLink)}\n` +
            `<a href="${uniLink}">Position #${result.tokenId}</a>${askLink}`,
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        );
      } catch (postErr) {
        const msg = postErr instanceof Error ? postErr.message : String(postErr);
        console.error('[mint post-success]', msg);
        // Still confirm success — position is on-chain
        await ctx.reply(
          `✅ Minted #${result.tokenId} (on-chain OK)\n` +
            `mint: ${txAnchor(result.txLink)}\n` +
            `<a href="${uniswapPositionUrl(s.chainId, result.tokenId, result.protocol ?? 'v3', result.dex ?? 'uniswap')}">Position #${result.tokenId}</a>\n` +
            `Note: post-mint bookkeeping failed:\n${escapeHtmlBot(msg.slice(0, 300))}`,
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        );
        resetFlow(ctx.from!.id);
        getSession(ctx.from!.id).chainId = s.chainId;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[mint failed]', msg);
      if (e instanceof Error && e.stack) console.error(e.stack);
      const prepHint =
        prepLines.length > 0 ? `\n\nPrep:\n${prepLines.join('\n').slice(0, 300)}` : '';
      const { enrichRevertMessage } = await import('../chain/v4Errors.js');
      await ctx.reply(`Mint failed:\n${enrichRevertMessage(msg).slice(0, 800)}${prepHint}`);
    }
  }

  bot.callbackQuery('mint:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    // Answer first — RPC preview can take a second on volatile pools
    await ctx.answerCallbackQuery({ text: 'Refreshing price & range…' });
    try {
      s.step = 'confirm_mint';
      const built = await buildMintConfirmMessage(s);
      try {
        await ctx.editMessageText(built.text, {
          reply_markup: mintConfirmKeyboard({
            priceMismatch: built.priceMismatch,
            suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
          }),
        });
      } catch (editErr) {
        const em = editErr instanceof Error ? editErr.message : String(editErr);
        // Same content (price unchanged within the second) — ignore
        if (!/message is not modified/i.test(em)) throw editErr;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      try {
        await ctx.editMessageText(
          `Refresh failed:\n${msg.slice(0, 400)}\n\nTap Refresh again or Cancel.`,
          { reply_markup: mintConfirmKeyboard({
              priceMismatch: s.mintPriceMismatch,
              suggestWidth: s.rangeSuggestedWidth,
              followAdvice: !!s.adviceFollowAvailable,
            }) },
        );
      } catch {
        await ctx.reply(`Refresh failed:\n${msg.slice(0, 400)}`);
      }
    }
  });

  // Terapkan saran strategi + mode + range HANYA ke sesi preview ini.
  // Setting global tidak diubah dan tombol ini tidak pernah mint otomatis.
  bot.callbackQuery('mint:follow_advice', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Menerapkan semua saran…' });
    try {
      const { advice } = await adviseForPool(
        s.chainId,
        s.selectedPool,
        s.depositToken,
        s.widthPercent,
      );
      const target = resolveAdviceTarget(advice, {
        strategy: s.strategy,
        manualBidAskMode: s.manualBidAskMode,
        widthPercent: s.widthPercent,
      });
      if (!target.hasChanges) {
        await ctx.reply('Preview sudah sesuai semua saran — tidak ada perubahan.');
        return;
      }
      s.strategy = target.strategy;
      if (target.strategy === 'bidask') s.manualBidAskMode = target.manualBidAskMode;
      s.widthPercent = target.widthPercent;
      s.rangeSuggestedWidth = undefined;
      s.resolvedManualBidAskMode = undefined;
      s.manualBidAskAutoNote = undefined;
      s.adviceFollowAvailable = undefined;
      s.mintPriceMismatch = undefined;
      s.step = 'confirm_mint';
      const built = await buildMintConfirmMessage(s);
      const changes: string[] = [];
      if (target.changedStrategy) changes.push(`strategi ${advice.label}`);
      else if (target.changedMode) {
        changes.push(
          `mode ${target.manualBidAskMode === 'ladderToken' ? 'Token Ladder' : target.manualBidAskMode === 'split' ? 'Split' : 'Ladder'}`,
        );
      }
      if (target.changedWidth) changes.push(`width ${target.widthPercent}%`);
      const text =
        built.text +
        `\n\n🎯 Saran diterapkan ke sesi preview ini: ${changes.join(' · ')} ` +
        '(setting global tidak diubah). Tetap tekan ✅ Confirm mint.';
      await ctx.editMessageText(text, {
        reply_markup: built.dumpExtreme
          ? mintMismatchKeyboard()
          : mintConfirmKeyboard({
              priceMismatch: built.priceMismatch,
              suggestWidth: built.rangeSuggestedWidth,
              followAdvice: built.followAdvice,
            }),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Gagal ikuti saran: ${msg.slice(0, 300)}\nPreview lama tetap berlaku.`);
    }
  });

  // Terapkan saran Range Advisor HANYA ke sesi preview ini (setting global tidak diubah).
  // User tetap harus menekan ✅ Confirm mint; tombol ini tidak pernah mint otomatis.
  bot.callbackQuery('mint:use_suggested_width', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Menerapkan saran width…' });
    try {
      const { advice } = await adviseForPool(
        s.chainId,
        s.selectedPool,
        s.depositToken,
        s.widthPercent,
      );
      const w = advice.range.widthPercent;
      if (w == null) throw new Error('Tidak ada saran width untuk mode ini');
      s.widthPercent = w;
      s.step = 'confirm_mint';
      const built = await buildMintConfirmMessage(s);
      const text =
        built.text +
        `\n\n📏 Width ${w}% diterapkan untuk sesi preview ini (setting global tidak diubah).`;
      await ctx.editMessageText(text, {
        reply_markup: built.dumpExtreme
          ? mintMismatchKeyboard()
          : mintConfirmKeyboard({
              priceMismatch: built.priceMismatch,
              suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
            }),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Gagal pakai saran range: ${msg.slice(0, 300)}
Preview lama tetap berlaku.`);
    }
  });

  bot.callbackQuery('mint:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const chainId = getSession(ctx.from!.id).chainId;
    resetFlow(ctx.from!.id);
    if (chainId) getSession(ctx.from!.id).chainId = chainId;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    await ctx.editMessageText('Mint cancelled.');
  });

  // Close step 1: confirmation (anti fat-finger) — skip if closeConfirm OFF
  // Formats: close:v3:123 | close:v3:pcs:123 | close:v4:123 | close:v4:uni:123
  bot.callbackQuery(/^close:(?:(v3|v4):)?(?:(uni|pcs):)?(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = (ctx.match![1] as 'v3' | 'v4' | undefined) ?? 'v3';
    const dex = parseDexCode(ctx.match![2]);
    const tokenId = BigInt(ctx.match![3]!);
    const prefs = getUserPrefs(ctx.from!.id);
    const venue = protocol === 'v4' ? 'v4' : dexLabel(dex);

    // Instant close — no second tap
    if (!prefs.closeConfirm) {
      await ctx.answerCallbackQuery({ text: 'Closing…' });
      try {
        await ctx.editMessageText(`⏳ Closing #${tokenId} (${venue})…`);
      } catch {
        await ctx.reply(`⏳ Closing #${tokenId} (${venue})…`);
      }
      await executeClosePosition(ctx, s.chainId, protocol, tokenId, prefs, dex);
      return;
    }

    await ctx.answerCallbackQuery();

    let detail = `#${tokenId} [${venue}]`;
    let poolId: string | null = null;
    try {
      const positions = await listPositionsFast(s.chainId);
      const p = positions.find(
        (x) =>
          x.tokenId === tokenId &&
          (x.protocol ?? 'v3') === protocol &&
          (protocol === 'v4' || (x.dex ?? 'uniswap') === dex),
      );
      if (p) {
        detail =
          `#${tokenId} [${venue}] ${p.symbol0}/${p.symbol1}\n` +
          `Val ~${formatUsd(p.valueUsd)} · ${p.inRange ? '🟢 IN' : '🔴 OUT'}`;
        poolId = p.poolId ?? (typeof p.poolAddress === 'string' ? p.poolAddress : null);
      }
    } catch {
      /* preview optional */
    }
    const manual = manualCloseLinks({ chainId: s.chainId, tokenId, protocol, dex, poolId });

    const autoNote =
      prefs.closeSwapTarget === 'off'
        ? `\nAuto-swap after close: OFF`
        : prefs.closeSwapTarget === 'eth'
          ? `\n⚡ After close (GMGN): meme+stable → ${CHAINS[s.chainId].nativeSymbol}`
          : `\n⚡ After close (GMGN): meme → stable`;

    const kb = new InlineKeyboard()
      .text('✅ Confirm close', `closego:${protocol}:${dexCode(dex)}:${tokenId}`)
      .row()
      .text('❌ Cancel', 'close:cancel');
    const confirmText =
      `⚠️ Close position?\n\n${escapeHtmlBot(detail)}${autoNote}\n\n${manual.join('\n')}` +
      `\n\nThis fully exits LP (decrease + collect).`;
    try {
      await ctx.editMessageText(confirmText, {
        reply_markup: kb,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    } catch {
      await ctx.reply(confirmText, {
        reply_markup: kb,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    }
  });

  bot.callbackQuery('close:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Close cancelled.');
    } catch {
      /* ignore */
    }
  });

  // Claim fees only (position stays open)
  // Formats: claim:v3:123 | claim:v3:pcs:123 | claim:v4:123
  bot.callbackQuery(/^claim:(v3|v4)(?::(uni|pcs))?:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = ctx.match![1] as 'v3' | 'v4';
    const dex = parseDexCode(ctx.match![2]);
    const tokenId = BigInt(ctx.match![3]!);
    const venue = protocol === 'v4' ? 'v4' : dexLabel(dex);
    await ctx.answerCallbackQuery({ text: 'Claiming fees…' });
    try {
      // Fees accrue per rung, so a ladder has to be claimed rung by rung — claiming only
      // the head would silently strand the rest.
      const ladderId = getLadderIdFor(s.chainId, tokenId.toString());
      const rungs = ladderId
        ? listLadderPositions(s.chainId, ladderId, 'open').map((r) => BigInt(r.tokenId))
        : [tokenId];
      const tag = ladderId ? `ladder · ${rungs.length} rungs` : `#${tokenId}`;

      await ctx.reply(`⏳ Claiming fees on ${tag} [${venue}]…`);

      let feesUsd = 0;
      let amt0 = 0;
      let amt1 = 0;
      let symbol0 = '';
      let symbol1 = '';
      let txLink = '';
      const failed: string[] = [];

      for (const id of rungs) {
        try {
          const result = await claimFees(s.chainId, id, protocol, dex);
          if (result.feesUsd > 0 || result.amount0Human > 0 || result.amount1Human > 0) {
            recordLedger({
              chainId: s.chainId,
              tokenId: id.toString(),
              kind: 'fee_claim',
              usd: result.feesUsd,
              amountHuman: result.amount0Human + result.amount1Human,
              txHash: result.hash,
            });
          }
          feesUsd += result.feesUsd;
          amt0 += result.amount0Human;
          amt1 += result.amount1Human;
          symbol0 = result.symbol0;
          symbol1 = result.symbol1;
          txLink = result.txLink;
        } catch (e) {
          failed.push(`#${id} (${e instanceof Error ? e.message.slice(0, 80) : 'failed'})`);
        }
      }

      if (failed.length === rungs.length) throw new Error(failed.join('; '));

      await ctx.reply(
        `✅ Claimed fees ${tag} [${venue}]\n` +
          `~${amt0.toFixed(6)} ${symbol0} + ${amt1.toFixed(6)} ${symbol1}\n` +
          `~${formatUsd(feesUsd)}\n` +
          (failed.length ? `⚠️ skipped: ${escapeHtmlBot(failed.join(', '))}\n` : '') +
          `tx: ${txAnchor(txLink)}`,
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[claim failed]', msg);
      await ctx.reply(`Claim failed:\n${msg.slice(0, 500)}`);
    }
  });

  // Close step 2: execute (after confirm)
  // Flip: close a filled bid ladder and redeploy the bag as an ask ladder above market.
  bot.callbackQuery(/^flip:(v3|v4):(uni|pcs):(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = ctx.match![1] as 'v3' | 'v4';
    const dex = parseDexCode(ctx.match![2]);
    const tokenId = BigInt(ctx.match![3]!);
    const prefs = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery();

    let fillLine = '';
    let secLine = '';
    // The alternative to a retrace is a plain upside target. Default it to 100% — the
    // "sell into a double from here" case — unless the user has set their own.
    const fixedPct = prefs.askWidthMode === 'fixed' ? prefs.askWidthPercent : 100;
    /** null when there is no retrace left to offer */
    let retraceUp: number | null = null;
    let askPlanLine = `New ladder: ${LADDER_RUNGS} rungs, weighted toward the top.\n`;
    try {
      const ladderId = getLadderIdFor(s.chainId, tokenId.toString());
      const rungs = ladderId ? listLadderPositions(s.chainId, ladderId, 'open') : [];
      const open = await listPositionsFast(s.chainId);
      const wanted = new Set(rungs.map((r) => r.tokenId));
      const members = open.filter((p) => wanted.has(p.tokenId.toString()));
      const fill = computeLadderFill(
        s.chainId,
        members,
        members.map((m) => m.tokenId.toString()),
      );
      if (fill) {
        const meta = await getTokenMeta(s.chainId, fill.baseToken);
        fillLine =
          `Bid is ${(fill.filled * 100).toFixed(0)}% filled · ` +
          `${humanToFloat(fill.baseAcquired, fill.baseDecimals).toFixed(4)} ${meta.symbol} bought\n`;
        if (fill.filled < 0.99) {
          fillLine +=
            `The unfilled quote goes back to your wallet — only the bag gets redeployed.\n`;
        }

        const head = members[0];
        // Info keamanan token — WARN-only di jalur flip: bag-nya SUDAH di tangan (bukan
        // eksposur baru), jadi ini peringatan, bukan pagar. Copy-farm & mint manual tetap bergerbang.
        try {
          const cf = getCopyFarm();
          const verdict = await checkMemeSecurity(s.chainId, head.token0, head.token1, cf.maxTaxPct, {
            maxTop10Pct: cf.maxTop10Pct ?? 0,
          });
          const g = manualMintGate({
            ok: verdict.ok,
            reason: verdict.reason,
            transient: verdict.transient,
            strict: secStrictEnabled(),
            renounced: verdict.stats?.renounced,
            openSource: verdict.stats?.openSource,
          });
          if (g.action !== 'pass') {
            secLine =
              `⚠️ ${g.action === 'block' ? 'Token gagal cek keamanan' : 'Keamanan tak terverifikasi'}` +
              `: ${g.reason ?? 'GMGN tanpa data'}\n`;
          }
          const _privL = await privLineForToken(s.chainId, verdict.meme, verdict.stats);
          if (_privL && (g.action !== 'pass' || _privL.startsWith('⚠️'))) {
            secLine = secLine ? `${secLine}\n${_privL}` : _privL;
          }
        } catch {
          /* info only — jangan sampai menghalangi preview */
        }
        // Both choices are priced out here so the buttons name real targets, not modes.
        const retrace = resolveAskRange({
          mode: 'mirror',
          askWidthPercent: fixedPct,
          currentTick: head.currentTick,
          bidRungs: rungs,
          askIsToken0: fill.baseToken.toLowerCase() === head.token0.toLowerCase(),
        });
        const up = ((retrace.ceilingRatio - 1) * 100).toFixed(0);
        retraceUp = retrace.fellBackToFixed ? null : Number(up);
        askPlanLine = retrace.fellBackToFixed
          ? `Price is already back above where the bid opened, so there is no retrace ` +
            `left to aim at — both options sell a set % above spot.\n`
          : `Retrace: ${LADDER_RUNGS} rungs ` +
            (retrace.anchoredBelowSpot
              ? `from the bid's floor (price is below it)`
              : `from spot`) +
            ` up to where the bid opened, +${up}% from there.\n` +
            `Fixed: the same ladder stretched to +${fixedPct}% above spot instead — ` +
            `further to run, and it keeps selling past your entry.\n`;
      }
    } catch {
      /* preview optional */
    }

    // The mode rides in the callback rather than being read back from prefs, so the
    // button that was tapped is the ladder that gets minted even if prefs change first.
    const go = `flipgo:${protocol}:${dexCode(dex)}:${tokenId}`;
    const kb = new InlineKeyboard();
    if (retraceUp != null) {
      kb.text(`✅ Retrace (+${retraceUp}%)`, `${go}:r`).row();
    }
    kb.text(
      retraceUp != null ? `📈 +${fixedPct}% from here` : `✅ +${fixedPct}% from here`,
      `${go}:f${fixedPct}`,
    ).row();
    kb.text('❌ Cancel', 'close:cancel');

    const text =
      `🔁 Flip bid → ask?\n\n` +
      fillLine +
      secLine +
      askPlanLine +
      `Sells thin into the first bounce, heavy into a rip.\n\n` +
      `Cost basis carries over, so PnL stays continuous instead of resetting to spot.`;
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
    } catch {
      await ctx.reply(text, { reply_markup: kb });
    }
  });

  // `:r` = retrace to the bid's open, `:f<pct>` = a literal % above spot. Absent for
  // older buttons, which fall back to the user's pref.
  bot.callbackQuery(/^flipgo:(v3|v4):(uni|pcs):(\d+)(?::(r|f\d+(?:\.\d+)?))?$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = ctx.match![1] as 'v3' | 'v4';
    const dex = parseDexCode(ctx.match![2]);
    const tokenId = BigInt(ctx.match![3]!);
    const choice = ctx.match![4];
    const prefs = getUserPrefs(ctx.from!.id);
    const askWidthMode: AskWidthMode =
      choice === 'r' ? 'mirror' : choice ? 'fixed' : prefs.askWidthMode;
    const askWidthPercent =
      choice && choice !== 'r'
        ? parseUpsidePercent(choice.slice(1), prefs.askWidthPercent)
        : prefs.askWidthPercent;
    await ctx.answerCallbackQuery({ text: 'Flipping…' });
    try {
      await ctx.editMessageText(`⏳ Flipping ladder to the ask side…`);
    } catch {
      await ctx.reply(`⏳ Flipping ladder to the ask side…`);
    }
    const res = await executeFlipLadder({
      chainId: s.chainId,
      tokenId,
      protocol,
      dex,
      askWidthMode,
      askWidthPercent,
      notify: async (t) => {
        await ctx.reply(t, { link_preview_options: { is_disabled: true } });
      },
    });
    if (!res.ok) {
      // A parked flip gets a button — the watcher will also retry on its own, but the
      // user should not have to wait for a tick to try again.
      const kb = res.pendingFlipId
        ? new InlineKeyboard().text('🔁 Retry ask', `flipretry:${res.pendingFlipId}`)
        : undefined;
      await ctx.reply(res.message, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^flipretry:(pf_[A-Za-z0-9_]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const pending = findPendingFlip(id);
    if (!pending) {
      await ctx.answerCallbackQuery({ text: 'Already resumed or dropped' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Retrying ask mint…' });
    try {
      await ctx.editMessageText('⏳ Retrying the ask mint…');
    } catch {
      await ctx.reply('⏳ Retrying the ask mint…');
    }
    const res = await resumePendingFlip({
      pending,
      notify: async (t) => {
        await ctx.reply(t, { link_preview_options: { is_disabled: true } });
      },
    });
    if (!res.ok) {
      const still = findPendingFlip(id);
      const kb = still
        ? new InlineKeyboard().text('🔁 Retry ask', `flipretry:${id}`)
        : undefined;
      await ctx.reply(res.message, { reply_markup: kb });
    }
  });

  bot.callbackQuery(/^closego:(v3|v4):(uni|pcs):(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = ctx.match![1] as 'v3' | 'v4';
    const dex = parseDexCode(ctx.match![2]);
    const tokenId = BigInt(ctx.match![3]!);
    const prefs = getUserPrefs(ctx.from!.id);
    const venue = protocol === 'v4' ? 'v4' : dexLabel(dex);
    await ctx.answerCallbackQuery({ text: 'Closing…' });
    try {
      await ctx.editMessageText(`⏳ Closing #${tokenId} (${venue})…`);
    } catch {
      await ctx.reply(`⏳ Closing #${tokenId} (${venue})…`);
    }
    await executeClosePosition(ctx, s.chainId, protocol, tokenId, prefs, dex);
  });

  // Legacy closego without dex (pre-PCS buttons)
  bot.callbackQuery(/^closego:(v3|v4):(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const protocol = ctx.match![1] as 'v3' | 'v4';
    const tokenId = BigInt(ctx.match![2]!);
    const prefs = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: 'Closing…' });
    try {
      await ctx.editMessageText(`⏳ Closing #${tokenId} (${protocol})…`);
    } catch {
      await ctx.reply(`⏳ Closing #${tokenId} (${protocol})…`);
    }
    await executeClosePosition(ctx, s.chainId, protocol, tokenId, prefs, 'uniswap');
  });

  // /tokens → sell to native via GMGN (hard-require; no Uniswap fallback)
  // Callback encodes token address so buttons survive bot restarts (no session index).
  bot.callbackQuery(/^swap:(0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const token = ctx.match![1] as Address;
    await ctx.answerCallbackQuery({ text: 'Loading…' });
    try {
      const meta = await getTokenMeta(s.chainId, token);
      const bal = await getTokenBalance(s.chainId, token);
      const human = formatUnits(bal, meta.decimals, 6);
      const px = (await getTokenPriceUsd(s.chainId, token)) ?? 0;
      const usd =
        px > 0 ? ` (~${formatUsd(Number(human) * px)})` : '';
      const native = CHAINS[s.chainId].nativeSymbol;
      const kb = new InlineKeyboard()
        .text(`✅ Sell all ${meta.symbol} → ${native} (GMGN)`, `swapgo:${token}`)
        .row()
        .text('❌ Cancel', 'swap:cancel');
      await ctx.reply(
        `Sell <b>${escapeHtmlBot(meta.symbol)}</b> → <b>${native}</b> via <b>GMGN</b>\n\n` +
          `Balance: <code>${human}</code>${usd}\n` +
          `<code>${token}</code>\n\n` +
          `<i>Requires gmgn-cli + API key. No Uniswap fallback.</i>`,
        { reply_markup: kb, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Preview failed:\n${msg.slice(0, 400)}`);
    }
  });

  bot.callbackQuery(/^swapgo:(0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const token = ctx.match![1] as Address;
    await ctx.answerCallbackQuery({ text: 'GMGN sell…' });
    let symbol = token.slice(0, 10);
    try {
      const meta = await getTokenMeta(s.chainId, token);
      symbol = meta.symbol;
    } catch {
      /* ok */
    }
    const native = CHAINS[s.chainId].nativeSymbol;
    try {
      await ctx.editMessageText(`⏳ Selling ${symbol} → ${native} via GMGN…`);
    } catch {
      /* ignore */
    }
    try {
      const { gmgnSellAll } = await import('../gmgn/swap.js');
      const result = await gmgnSellAll(s.chainId, token);
      if (!result) {
        await ctx.reply(`Nothing to sell for ${symbol} (zero/dust balance).`);
        return;
      }
      await ctx.reply(
        `✅ GMGN sold ${escapeHtmlBot(symbol)} → ${escapeHtmlBot(native)}\n` +
          `mode: ${result.mode}\n` +
          `tx: ${txAnchor(result.txLink)}`,
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[gmgn sell failed]', msg);
      await ctx.reply(
        `GMGN sell failed:\n${msg.slice(0, 500)}\n\n` +
          `Install/configure gmgn-cli + ~/.config/gmgn API key.`,
      );
    }
  });

  bot.callbackQuery('swap:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Swap cancelled.');
    } catch {
      /* ignore */
    }
  });

  // ── /swap (Relay native↔stable · Uniswap custom CA) ─────────────────────
  // Callbacks use rswap: prefix so they don't clash with /tokens Uniswap swap:
  bot.command('swap', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    const s = getSession(ctx.from!.id);
    // Default to settings chain
    s.swapChainId = s.chainId;
    s.swapKind = 'relay';
    await replySwapPairs(ctx, s);
  });

  bot.callbackQuery(/^rswap:chain:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const chainId = Number(ctx.match![1]);
    if (!isSupportedChainId(chainId)) {
      await ctx.answerCallbackQuery({ text: 'Invalid chain' });
      return;
    }
    const s = getSession(ctx.from!.id);
    clearSwapSession(s);
    s.swapChainId = chainId;
    s.swapKind = 'relay';
    await ctx.answerCallbackQuery({ text: CHAINS[chainId].name });
    await replySwapPairs(ctx, s, true);
  });

  bot.callbackQuery(/^rswap:pair:([A-Za-z0-9]+):([A-Za-z0-9]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const fromSym = ctx.match![1]!.toUpperCase();
    const toSym = ctx.match![2]!.toUpperCase();
    const chainId = s.swapChainId ?? s.chainId;
    const { isSwapAssetSymbol } = await import('../chain/relay.js');
    if (!isSwapAssetSymbol(chainId, fromSym) || !isSwapAssetSymbol(chainId, toSym)) {
      await ctx.answerCallbackQuery({ text: 'Unknown pair' });
      return;
    }
    if (fromSym === toSym) {
      await ctx.answerCallbackQuery({ text: 'Pick different tokens' });
      return;
    }
    s.swapChainId = chainId;
    s.swapKind = 'relay';
    s.swapFromSymbol = fromSym;
    s.swapToSymbol = toSym;
    s.swapFromToken = undefined;
    s.swapToToken = undefined;
    s.swapFromIsNative = undefined;
    s.swapToIsNative = undefined;
    s.swapAmount = undefined;
    s.swapPreview = undefined;
    s.swapTokenQuoteText = undefined;
    await ctx.answerCallbackQuery({ text: `${fromSym} → ${toSym}` });
    await replySwapAmount(ctx, s);
  });

  // Buy custom CA: pick pay asset → paste destination CA
  bot.callbackQuery('rswap:buyca', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const chainId = s.swapChainId ?? s.chainId;
    s.swapChainId = chainId;
    s.swapKind = 'token';
    s.swapToToken = undefined;
    s.swapToSymbol = undefined;
    s.swapToIsNative = false;
    s.swapAmount = undefined;
    await ctx.answerCallbackQuery({ text: 'Buy custom CA' });
    await replySwapPickPayAsset(ctx, s, 'buy');
  });

  // Sell custom CA: paste source CA → pick receive asset
  bot.callbackQuery('rswap:sellca', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const chainId = s.swapChainId ?? s.chainId;
    s.swapChainId = chainId;
    s.swapKind = 'token';
    s.swapFromToken = undefined;
    s.swapFromSymbol = undefined;
    s.swapFromIsNative = false;
    s.swapToToken = undefined;
    s.swapToSymbol = undefined;
    s.swapAmount = undefined;
    s.step = 'await_swap_from_ca';
    await ctx.answerCallbackQuery({ text: 'Sell custom CA' });
    try {
      await ctx.editMessageText(
        `💱 Sell custom token on ${CHAINS[chainId].name}\n\n` +
          `Paste the token CA you want to sell.\n` +
          `/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `💱 Sell custom token on ${CHAINS[chainId].name}\n\n` +
          `Paste the token CA you want to sell.\n` +
          `/cancel to abort.`,
      );
    }
  });

  // Pay-with asset for buy-CA (from = listed, to = CA next)
  bot.callbackQuery(/^rswap:pay:([A-Za-z0-9]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const chainId = s.swapChainId ?? s.chainId;
    const sym = ctx.match![1]!.toUpperCase();
    const { isSwapAssetSymbol } = await import('../chain/relay.js');
    if (!isSwapAssetSymbol(chainId, sym)) {
      await ctx.answerCallbackQuery({ text: 'Unknown asset' });
      return;
    }
    applyListedAssetAsFrom(s, chainId, sym);
    s.swapKind = 'token';
    s.step = 'await_swap_to_ca';
    await ctx.answerCallbackQuery({ text: `Pay with ${sym}` });
    try {
      await ctx.editMessageText(
        `💱 Buy custom token · pay with ${sym}\n` +
          `${CHAINS[chainId].name}\n\n` +
          `Paste the token CA you want to buy.\n` +
          `/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `💱 Buy custom token · pay with ${sym}\n` +
          `Paste the token CA you want to buy.\n` +
          `/cancel to abort.`,
      );
    }
  });

  // Receive asset for sell-CA (from = CA already set)
  bot.callbackQuery(/^rswap:recv:([A-Za-z0-9]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const chainId = s.swapChainId ?? s.chainId;
    const sym = ctx.match![1]!.toUpperCase();
    const { isSwapAssetSymbol } = await import('../chain/relay.js');
    if (!isSwapAssetSymbol(chainId, sym)) {
      await ctx.answerCallbackQuery({ text: 'Unknown asset' });
      return;
    }
    if (!s.swapFromToken || !s.swapFromSymbol) {
      await ctx.answerCallbackQuery({ text: 'Paste sell CA first' });
      return;
    }
    applyListedAssetAsTo(s, chainId, sym);
    s.swapKind = 'token';
    s.swapAmount = undefined;
    await ctx.answerCallbackQuery({ text: `Receive ${sym}` });
    await replySwapAmount(ctx, s);
  });

  bot.callbackQuery(/^rswap:amt:(25|50|100)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const pct = Number(ctx.match![1]);
    await ctx.answerCallbackQuery({ text: `${pct}%` });
    await runSwapQuote(ctx, s, { mode: 'percent', percent: pct });
  });

  bot.callbackQuery('rswap:amt:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.swapFromSymbol || s.swapChainId == null) {
      await ctx.answerCallbackQuery({ text: 'Start with /swap' });
      return;
    }
    s.step = 'await_swap_amount';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    try {
      await ctx.editMessageText(
        `Send amount of ${s.swapFromSymbol} to swap (e.g. 10 or 0.05).\n/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `Send amount of ${s.swapFromSymbol} to swap (e.g. 10 or 0.05).\n/cancel to abort.`,
      );
    }
  });

  bot.callbackQuery('rswap:confirm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (s.swapChainId == null || !s.swapFromSymbol || !s.swapToSymbol || s.swapAmount == null) {
      await ctx.answerCallbackQuery({ text: 'Session expired — /swap again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Swapping…' });

    // Custom CA → KyberSwap → Uniswap Trading API → local multi-hop
    if (s.swapKind === 'token') {
      try {
        await ctx.editMessageText(
          `⏳ Swapping ${s.swapFromSymbol} → ${s.swapToSymbol}…`,
        );
      } catch {
        /* ignore */
      }
      try {
        const { swapFlexible, NATIVE_TOKEN } = await import('../chain/swap.js');
        const tokenIn = s.swapFromIsNative
          ? NATIVE_TOKEN
          : (s.swapFromToken as Address);
        const tokenOut = s.swapToIsNative
          ? NATIVE_TOKEN
          : (s.swapToToken as Address);
        if (!tokenIn || !tokenOut) {
          throw new Error('Missing token addresses — /swap again');
        }
        const fromSym = s.swapFromSymbol;
        const toSym = s.swapToSymbol;
        const amtRaw = s.swapAmount;
        const fromNative = s.swapFromIsNative === true;
        const r = await swapFlexible({
          chainId: s.swapChainId,
          tokenIn,
          tokenOut,
          amountIn: amtRaw,
          fromIsNative: fromNative,
          toIsNative: s.swapToIsNative === true,
        });
        const amtIn = formatUnits(
          amtRaw,
          fromNative
            ? 18
            : (await getTokenMeta(s.swapChainId, tokenIn)).decimals,
        );
        clearSwapSession(s);
        s.step = 'idle';
        await ctx.reply(
          `✅ Swapped ${amtIn} ${escapeHtmlBot(fromSym)} → ${escapeHtmlBot(toSym)}\n` +
            `Route: ${escapeHtmlBot(r.routeLabel)}\n` +
            `tx: ${txAnchor(r.txLink)}`,
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error('[token swap failed]', msg);
        await ctx.reply(`Swap failed:\n${msg.slice(0, 600)}`);
      }
      return;
    }

    // Listed pairs: best of Relay + Across
    const {
      previewAggregatedSwap,
      executeAggregatedQuote,
      formatAggregatedResult,
    } = await import('../chain/aggregate.js');
    try {
      await ctx.editMessageText('⏳ Getting best quote (Relay + Across)…');
    } catch {
      /* ignore */
    }
    try {
      const preview = await previewAggregatedSwap({
        chainId: s.swapChainId,
        fromSymbol: s.swapFromSymbol,
        toSymbol: s.swapToSymbol,
        amount: s.swapAmount,
      });
      s.swapPreview = preview;
      try {
        await ctx.editMessageText(
          `⏳ Swapping via ${preview.provider === 'across' ? 'Across' : 'Relay'}: ${preview.amountInFormatted} ${preview.from.symbol} → ${preview.to.symbol}…`,
        );
      } catch {
        /* ignore */
      }
      const result = await executeAggregatedQuote(preview, async (msg) => {
        try {
          await ctx.editMessageText(`⏳ ${msg}`);
        } catch {
          /* ignore */
        }
      });
      clearSwapSession(s);
      s.step = 'idle';
      await ctx.reply(formatAggregatedResult(result, preview), {
        link_preview_options: { is_disabled: true },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[aggregated swap failed]', msg);
      await ctx.reply(`Swap failed:\n${msg.slice(0, 600)}`);
    }
  });

  bot.callbackQuery('rswap:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (s.swapAmount == null) {
      await ctx.answerCallbackQuery({ text: 'No amount yet' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Refreshing quote…' });
    await runSwapQuote(ctx, s, { mode: 'raw', amount: s.swapAmount });
  });

  bot.callbackQuery('rswap:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    clearSwapSession(s);
    s.step = 'idle';
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Swap cancelled.');
    } catch {
      await ctx.reply('Swap cancelled.');
    }
  });

  // ── /revoke (zero unlimited ERC-20 / Permit2 approvals) ─────────────────
  bot.command('revoke', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyRevokeMenu(ctx);
  });

  bot.callbackQuery(/^revoke:scan:(all|4663|56|8453)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const which = ctx.match![1]!;
    await ctx.answerCallbackQuery({ text: 'Scanning…' });
    const chainIds: SupportedChainId[] =
      which === 'all'
        ? [...SUPPORTED_CHAIN_IDS]
        : [Number(which) as SupportedChainId];
    await runRevokeScan(ctx, chainIds);
  });

  bot.callbackQuery(/^revoke:one:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const idx = Number(ctx.match![1]);
    const list = s.revokeApprovals ?? [];
    const a = list[idx];
    if (!a) {
      await ctx.answerCallbackQuery({ text: 'Stale list — /revoke again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Revoking…' });
    try {
      await ctx.editMessageText(
        `⏳ Revoking ${a.tokenSymbol} → ${a.spenderLabel} on ${CHAINS[a.chainId].name}…`,
      );
    } catch {
      /* ignore */
    }
    try {
      const { revokeApproval } = await import('../chain/revoke.js');
      const r = await revokeApproval(a);
      // drop from session list
      s.revokeApprovals = list.filter((_, i) => i !== idx);
      await ctx.reply(
        `✅ Revoked ${a.tokenSymbol} → ${a.spenderLabel}\n${r.link}`,
        { link_preview_options: { is_disabled: true } },
      );
      if (s.revokeApprovals.length) {
        await replyRevokeList(ctx, s.revokeApprovals);
      } else {
        clearRevokeSession(s);
        s.step = 'idle';
        await ctx.reply('🔒 All listed approvals revoked.');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Revoke failed:\n${msg.slice(0, 500)}`);
    }
  });

  bot.callbackQuery('revoke:all', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const list = s.revokeApprovals ?? [];
    if (!list.length) {
      await ctx.answerCallbackQuery({ text: 'Nothing to revoke' });
      return;
    }
    await ctx.answerCallbackQuery({ text: `Revoking ${list.length}…` });
    try {
      await ctx.editMessageText(`⏳ Revoking ${list.length} approval(s)…`);
    } catch {
      /* ignore */
    }
    try {
      const { revokeAll } = await import('../chain/revoke.js');
      const { ok, failed } = await revokeAll(list, async (msg, i, total) => {
        try {
          await ctx.editMessageText(`⏳ ${i}/${total}: ${msg}`);
        } catch {
          /* ignore */
        }
      });
      clearRevokeSession(s);
      s.step = 'idle';
      const lines = [
        `🔒 Revoke complete: ${ok.length} ok` +
          (failed.length ? `, ${failed.length} failed` : ''),
      ];
      for (const r of ok.slice(0, 12)) {
        lines.push(
          `✅ ${r.approval.tokenSymbol}→${r.approval.spenderLabel}: ${r.link}`,
        );
      }
      if (ok.length > 12) lines.push(`… +${ok.length - 12} more`);
      for (const f of failed.slice(0, 5)) {
        lines.push(
          `❌ ${f.approval.tokenSymbol}→${f.approval.spenderLabel}: ${f.error.slice(0, 80)}`,
        );
      }
      await ctx.reply(lines.join('\n'), {
        link_preview_options: { is_disabled: true },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Revoke-all failed:\n${msg.slice(0, 500)}`);
    }
  });

  bot.callbackQuery('revoke:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    clearRevokeSession(s);
    s.step = 'idle';
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Revoke cancelled.');
    } catch {
      await ctx.reply('Revoke cancelled.');
    }
  });

  // ── /bridge (best of Relay + Across: Robinhood ↔ BSC) ───────────────────
  bot.command('bridge', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await replyBridgeDirection(ctx);
  });

  bot.callbackQuery(/^bridge:dir:(\d+):(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const from = Number(ctx.match![1]);
    const to = Number(ctx.match![2]);
    if (!isSupportedChainId(from) || !isSupportedChainId(to) || from === to) {
      await ctx.answerCallbackQuery({ text: 'Invalid direction' });
      return;
    }
    const s = getSession(ctx.from!.id);
    clearBridgeSession(s);
    s.bridgeFromChain = from;
    s.bridgeToChain = to;
    s.step = 'idle';
    await ctx.answerCallbackQuery({ text: `${CHAINS[from].name} → ${CHAINS[to].name}` });
    await replyBridgeFromToken(ctx, s);
  });

  bot.callbackQuery(/^bridge:from:([A-Za-z0-9]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (s.bridgeFromChain == null || s.bridgeToChain == null) {
      await ctx.answerCallbackQuery({ text: 'Start with /bridge' });
      return;
    }
    const sym = ctx.match![1]!;
    const { isBridgeAssetSymbol } = await import('../chain/relay.js');
    if (!isBridgeAssetSymbol(s.bridgeFromChain, sym)) {
      await ctx.answerCallbackQuery({ text: 'Unknown token' });
      return;
    }
    s.bridgeFromSymbol = sym.toUpperCase();
    s.bridgeToSymbol = undefined;
    s.bridgeAmount = undefined;
    s.bridgePreview = undefined;
    await ctx.answerCallbackQuery({ text: `From ${s.bridgeFromSymbol}` });
    await replyBridgeToToken(ctx, s);
  });

  bot.callbackQuery(/^bridge:to:([A-Za-z0-9]+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (s.bridgeFromChain == null || s.bridgeToChain == null || !s.bridgeFromSymbol) {
      await ctx.answerCallbackQuery({ text: 'Start with /bridge' });
      return;
    }
    const sym = ctx.match![1]!;
    const { isBridgeAssetSymbol } = await import('../chain/relay.js');
    if (!isBridgeAssetSymbol(s.bridgeToChain, sym)) {
      await ctx.answerCallbackQuery({ text: 'Unknown token' });
      return;
    }
    s.bridgeToSymbol = sym.toUpperCase();
    s.bridgeAmount = undefined;
    s.bridgePreview = undefined;
    await ctx.answerCallbackQuery({ text: `To ${s.bridgeToSymbol}` });
    await replyBridgeAmount(ctx, s);
  });

  bot.callbackQuery(/^bridge:amt:(25|50|100)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const pct = Number(ctx.match![1]);
    await ctx.answerCallbackQuery({ text: `${pct}%` });
    await runBridgeQuote(ctx, s, { mode: 'percent', percent: pct });
  });

  bot.callbackQuery('bridge:amt:custom', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.bridgeFromSymbol || s.bridgeFromChain == null) {
      await ctx.answerCallbackQuery({ text: 'Start with /bridge' });
      return;
    }
    s.step = 'await_bridge_amount';
    await ctx.answerCallbackQuery({ text: 'Type amount' });
    try {
      await ctx.editMessageText(
        `Send amount of ${s.bridgeFromSymbol} to bridge (e.g. 10 or 0.05).\n/cancel to abort.`,
      );
    } catch {
      await ctx.reply(
        `Send amount of ${s.bridgeFromSymbol} to bridge (e.g. 10 or 0.05).\n/cancel to abort.`,
      );
    }
  });

  bot.callbackQuery('bridge:confirm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (
      s.bridgeFromChain == null ||
      s.bridgeToChain == null ||
      !s.bridgeFromSymbol ||
      !s.bridgeToSymbol ||
      s.bridgeAmount == null
    ) {
      await ctx.answerCallbackQuery({ text: 'Session expired — /bridge again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Bridging…' });

    const {
      previewAggregatedBridge,
      executeAggregatedQuote,
      formatAggregatedResult,
    } = await import('../chain/aggregate.js');

    try {
      await ctx.editMessageText('⏳ Getting best quote (Relay + Across)…');
    } catch {
      /* ignore */
    }

    try {
      // Re-quote so steps/calldata are fresh (race providers again)
      const preview = await previewAggregatedBridge({
        fromChain: s.bridgeFromChain,
        toChain: s.bridgeToChain,
        fromSymbol: s.bridgeFromSymbol,
        toSymbol: s.bridgeToSymbol,
        amount: s.bridgeAmount,
      });
      s.bridgePreview = preview;

      try {
        await ctx.editMessageText(
          `⏳ Bridging via ${preview.provider === 'across' ? 'Across' : 'Relay'}: ${preview.amountInFormatted} ${preview.from.symbol} → ${preview.to.symbol}…`,
        );
      } catch {
        /* ignore */
      }

      const result = await executeAggregatedQuote(preview, async (msg) => {
        try {
          await ctx.editMessageText(`⏳ ${msg}`);
        } catch {
          /* ignore edit races */
        }
      });

      clearBridgeSession(s);
      s.step = 'idle';
      await ctx.reply(formatAggregatedResult(result, preview), {
        link_preview_options: { is_disabled: true },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[bridge failed]', msg);
      await ctx.reply(`Bridge failed:\n${msg.slice(0, 600)}`);
    }
  });

  bot.callbackQuery('bridge:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (s.bridgeAmount == null) {
      await ctx.answerCallbackQuery({ text: 'No amount yet' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Refreshing quote…' });
    await runBridgeQuote(ctx, s, { mode: 'raw', amount: s.bridgeAmount });
  });

  bot.callbackQuery('bridge:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    clearBridgeSession(s);
    s.step = 'idle';
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Bridge cancelled.');
    } catch {
      await ctx.reply('Bridge cancelled.');
    }
  });

  bot.callbackQuery('bridge:back:dir', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    clearBridgeSession(s);
    s.step = 'idle';
    await ctx.answerCallbackQuery();
    await replyBridgeDirection(ctx, true);
  });

  registerCopyFarm(bot);

  // Text / CA / percent
  bot.on('message:text', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    // Settings custom size: keep step (syncSessionFromPrefs does not reset step)
    const s = getSession(ctx.from!.id);
    // Refresh prefs fields without clobbering await_settings_* step
    {
      const prefs = getUserPrefs(ctx.from!.id);
      s.chainId = prefs.chainId;
      s.widthPercent = prefs.widthPercent;
      s.balancePercent = prefs.balancePercent;
      s.sizeMode = prefs.sizeMode;
      s.fixedAmountHuman = prefs.fixedAmountHuman;
      s.depositMode = prefs.depositMode;
    }

    // Multi-wallet: import private key
    if (s.step === 'await_import_pk') {
      // Best-effort delete so key doesn't linger in chat history
      try {
        await ctx.deleteMessage();
      } catch {
        /* may lack delete rights */
      }
      try {
        const pk = normalizePk(text.replace(/\s+/g, ''));
        const w = importWallet(pk);
        s.step = 'await_wallet_label';
        s.walletLabelTargetId = w.id;
        const kb = new InlineKeyboard()
          .text('Use as active', `wal:use:${w.id}`)
          .row()
          .text('Skip label', 'wal:label:skip')
          .text('← Menu', 'wal:menu');
        await ctx.reply(
          `✅ Imported wallet\n\n` +
            `Label: ${w.label}\n` +
            `Address:\n\`${w.address}\`\n\n` +
            `Send a custom label (or tap Skip).`,
          { parse_mode: 'Markdown', reply_markup: kb },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Import failed: ${msg.slice(0, 300)}\n\nTry again or /cancel.`, {
          reply_markup: new InlineKeyboard().text('← Menu', 'wal:menu'),
        });
      }
      return;
    }

    // Multi-wallet: optional label after generate/import
    if (s.step === 'await_wallet_label') {
      const id = s.walletLabelTargetId;
      if (!id) {
        s.step = 'idle';
        await replyWalletMenu(ctx);
        return;
      }
      try {
        const w = renameWallet(id, text);
        s.step = 'idle';
        s.walletLabelTargetId = undefined;
        await ctx.reply(`Labeled **${w.label}**.`, {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard()
            .text('Use as active', `wal:use:${w.id}`)
            .text('← Menu', 'wal:menu'),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Label failed: ${msg.slice(0, 200)}`);
      }
      return;
    }

    // Multi-wallet: rename
    if (s.step === 'await_wallet_rename') {
      const id = s.walletRenameId;
      if (!id) {
        s.step = 'idle';
        await replyWalletMenu(ctx);
        return;
      }
      try {
        const w = renameWallet(id, text);
        s.step = 'idle';
        s.walletRenameId = undefined;
        await ctx.reply(`Renamed to **${w.label}**.`, {
          parse_mode: 'Markdown',
          reply_markup: new InlineKeyboard().text('← Menu', 'wal:menu'),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Rename failed: ${msg.slice(0, 200)}`);
      }
      return;
    }

    // Multi-wallet: transfer custom amount
    if (s.step === 'await_transfer_amount') {
      if (
        !s.transferFromId ||
        !s.transferToId ||
        !s.transferChainId ||
        !s.transferAsset
      ) {
        s.step = 'idle';
        await ctx.reply('Transfer session expired. Start with /wallet.');
        return;
      }
      const raw = text.replace(/,/g, '.').replace(/[^\d.eE+-]/g, '');
      const human = Number(raw);
      if (!Number.isFinite(human) || human <= 0 || human > 1_000_000_000) {
        await ctx.reply('Enter a positive amount (e.g. 0.05). /cancel to abort.');
        return;
      }
      try {
        let decimals = 18;
        if (s.transferAsset !== 'native') {
          const meta = await getTokenMeta(s.transferChainId, s.transferAsset);
          decimals = meta.decimals;
          s.transferSymbol = meta.symbol;
        }
        const amount = humanToRaw(human, decimals);
        if (amount <= 0n) {
          await ctx.reply('Amount too small.');
          return;
        }
        s.transferAmount = amount;
        s.step = 'idle';
        await replyTransferConfirm(ctx, s, false);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Invalid amount: ${msg.slice(0, 200)}`);
      }
      return;
    }

    // Custom range width from /settings
    if (s.step === 'await_settings_width') {
      const n = Number(text.replace(/%/g, '').replace(',', '.').trim());
      const w = parseWidthPercent(n, NaN);
      if (!Number.isFinite(w)) {
        await ctx.reply('Enter a width between 1 and 99 (e.g. 15 or 12.5).');
        return;
      }
      setUserPrefs(ctx.from!.id, { widthPercent: w });
      s.widthPercent = w;
      s.step = 'idle';
      await ctx.reply(`Range width set to **${w}%**.`, { parse_mode: 'Markdown' });
      await replySettings(ctx);
      return;
    }

    // Custom ask-side width from /settings
    if (s.step === 'await_settings_ask_width') {
      const n = Number(text.replace(/%/g, '').replace(',', '.').trim());
      const w = parseUpsidePercent(n, NaN);
      if (!Number.isFinite(w)) {
        await ctx.reply('Enter an upside between 1 and 1000 (e.g. 100 for a double).');
        return;
      }
      setUserPrefs(ctx.from!.id, { askWidthPercent: w });
      s.step = 'idle';
      await ctx.reply(`Ask-side width set to **${w}%**.`, { parse_mode: 'Markdown' });
      await replySettings(ctx);
      return;
    }

    // Custom bridge amount
    if (s.step === 'await_bridge_amount') {
      const raw = text.replace(/,/g, '.').replace(/[^\d.eE+-]/g, '');
      const amt = Number(raw);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000_000) {
        await ctx.reply('Enter a positive amount (e.g. 10 or 0.05). /cancel to abort.');
        return;
      }
      await runBridgeQuote(ctx, s, { mode: 'fixed', fixedHuman: amt });
      return;
    }

    // Custom Relay / Uniswap swap amount
    if (s.step === 'await_swap_amount') {
      const raw = text.replace(/,/g, '.').replace(/[^\d.eE+-]/g, '');
      const amt = Number(raw);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 1_000_000_000) {
        await ctx.reply('Enter a positive amount (e.g. 10 or 0.05). /cancel to abort.');
        return;
      }
      await runSwapQuote(ctx, s, { mode: 'fixed', fixedHuman: amt });
      return;
    }

    // /swap buy custom CA — paste destination token
    if (s.step === 'await_swap_to_ca') {
      const m = text.match(/0x[a-fA-F0-9]{40}/);
      if (!m) {
        await ctx.reply('Paste a valid token CA (0x…). /cancel to abort.');
        return;
      }
      try {
        const ca = assertAddress(m[0]!);
        const chainId = s.swapChainId ?? s.chainId;
        if (!s.swapFromSymbol) {
          await ctx.reply('Session expired — start with /swap');
          s.step = 'idle';
          return;
        }
        const meta = await getTokenMeta(chainId, ca);
        s.swapKind = 'token';
        s.swapToToken = ca;
        s.swapToIsNative = false;
        s.swapToSymbol = meta.symbol || ca.slice(0, 8);
        s.swapAmount = undefined;
        s.step = 'idle';
        await ctx.reply(
          `Buying *${s.swapToSymbol}* (\`${ca}\`)\n` +
            `Pay with: ${s.swapFromSymbol}`,
          { parse_mode: 'Markdown' },
        );
        await replySwapAmount(ctx, s);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Invalid token: ${msg.slice(0, 200)}`);
      }
      return;
    }

    // /swap sell custom CA — paste source token
    if (s.step === 'await_swap_from_ca') {
      const m = text.match(/0x[a-fA-F0-9]{40}/);
      if (!m) {
        await ctx.reply('Paste a valid token CA (0x…). /cancel to abort.');
        return;
      }
      try {
        const ca = assertAddress(m[0]!);
        const chainId = s.swapChainId ?? s.chainId;
        const meta = await getTokenMeta(chainId, ca);
        s.swapKind = 'token';
        s.swapFromToken = ca;
        s.swapFromIsNative = false;
        s.swapFromSymbol = meta.symbol || ca.slice(0, 8);
        s.swapToToken = undefined;
        s.swapToSymbol = undefined;
        s.swapAmount = undefined;
        s.step = 'idle';
        await replySwapPickRecvAsset(ctx, s);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Invalid token: ${msg.slice(0, 200)}`);
      }
      return;
    }

    // Custom wrap amount
    if (s.step === 'await_wrap_amount') {
      const raw = text.replace(/,/g, '.').replace(/[^\d.eE+-]/g, '');
      const human = Number(raw);
      if (!Number.isFinite(human) || human <= 0 || human > 1_000_000) {
        await ctx.reply('Enter a positive amount (e.g. 0.05). /cancel to abort.');
        return;
      }
      s.step = 'idle';
      try {
        await executeWrap(ctx, s.chainId, humanToRaw(human, 18));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Wrap failed: ${msg.slice(0, 300)}`);
      }
      return;
    }

    // Custom unwrap amount
    if (s.step === 'await_unwrap_amount') {
      const raw = text.replace(/,/g, '.').replace(/[^\d.eE+-]/g, '');
      const human = Number(raw);
      if (!Number.isFinite(human) || human <= 0 || human > 1_000_000) {
        await ctx.reply('Enter a positive amount (e.g. 0.05). /cancel to abort.');
        return;
      }
      s.step = 'idle';
      try {
        await executeUnwrap(ctx, s.chainId, humanToRaw(human, 18));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Unwrap failed: ${msg.slice(0, 300)}`);
      }
      return;
    }

    // Custom v4 create fee %
    if (s.step === 'await_create_v4_fee') {
      try {
        const { parseV4FeePercent, suggestTickSpacingForFee, formatV4FeePercent } =
          await import('../chain/v4.js');
        const fee = parseV4FeePercent(text);
        s.createV4Fee = fee;
        s.createV4TickSpacing = suggestTickSpacingForFee(fee);
        s.step = 'confirm_create_v4';
        await ctx.reply(
          `Fee set to **${formatV4FeePercent(fee)}** (spacing ${s.createV4TickSpacing}).`,
          { parse_mode: 'Markdown' },
        );
        await showCreateV4Preview(ctx, s);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`${msg}\nTry again (e.g. \`3.66\`) or /cancel.`);
      }
      return;
    }

    // Screener + alert filter custom inputs
    if (
      s.step === 'await_screener_vol' ||
      s.step === 'await_screener_kol' ||
      s.step === 'await_screener_fees' ||
      s.step === 'await_screener_mcap' ||
      s.step === 'await_screener_maxmcap' ||
      s.step === 'await_screener_limit' ||
      s.step === 'await_alert_vol' ||
      s.step === 'await_alert_kol' ||
      s.step === 'await_alert_fees' ||
      s.step === 'await_alert_mcap' ||
      s.step === 'await_alert_maxmcap'
    ) {
      const raw = text.replace(/[$,_\s]/g, '').toLowerCase();
      let n: number;
      if (raw.endsWith('k')) n = Number(raw.slice(0, -1)) * 1_000;
      else if (raw.endsWith('m')) n = Number(raw.slice(0, -1)) * 1_000_000;
      else if (raw.endsWith('b')) n = Number(raw.slice(0, -1)) * 1_000_000_000;
      else n = Number(raw.replace(',', '.'));
      if (!Number.isFinite(n) || n < 0) {
        await ctx.reply('Enter a non-negative number (e.g. `300000`, `300k`, `50m`, `0.5`).');
        return;
      }
      if (s.step === 'await_screener_vol') {
        setUserPrefs(ctx.from!.id, { screenerMinVolumeUsd: n });
        await ctx.reply(`Screener min vol → <b>$${n.toLocaleString()}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_screener_kol') {
        setUserPrefs(ctx.from!.id, { screenerMinKol: Math.round(n) });
        await ctx.reply(`Screener min KOL → <b>${Math.round(n)}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_screener_fees') {
        setUserPrefs(ctx.from!.id, { screenerMinTotalFee: n });
        await ctx.reply(`Screener min fees → <b>${n}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_screener_mcap') {
        setUserPrefs(ctx.from!.id, { screenerMinMcapUsd: n });
        await ctx.reply(`Screener min mcap → <b>$${n.toLocaleString()}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_screener_maxmcap') {
        setUserPrefs(ctx.from!.id, { screenerMaxMcapUsd: n });
        await ctx.reply(
          n === 0
            ? 'Screener max mcap → <b>no cap</b>.'
            : `Screener max mcap → <b>$${n.toLocaleString()}</b>.`,
          { parse_mode: 'HTML' },
        );
      } else if (s.step === 'await_screener_limit') {
        const lim = Math.min(100, Math.max(1, Math.round(n)));
        setUserPrefs(ctx.from!.id, { screenerLimit: lim });
        await ctx.reply(`Display limit → <b>${lim}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_alert_vol') {
        setUserPrefs(ctx.from!.id, { alertMinVolumeUsd: n });
        await ctx.reply(`Alert min 5m vol → <b>$${n.toLocaleString()}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_alert_kol') {
        setUserPrefs(ctx.from!.id, { alertMinKol: Math.round(n) });
        await ctx.reply(`Alert min KOL → <b>${Math.round(n)}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_alert_fees') {
        setUserPrefs(ctx.from!.id, { alertMinTotalFee: n });
        await ctx.reply(`Alert min fees → <b>${n}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_alert_mcap') {
        setUserPrefs(ctx.from!.id, { alertMinMcapUsd: n });
        await ctx.reply(`Alert min mcap → <b>$${n.toLocaleString()}</b>.`, { parse_mode: 'HTML' });
      } else if (s.step === 'await_alert_maxmcap') {
        setUserPrefs(ctx.from!.id, { alertMaxMcapUsd: n });
        await ctx.reply(
          n === 0
            ? 'Alert max mcap → <b>no cap</b>.'
            : `Alert max mcap → <b>$${n.toLocaleString()}</b>.`,
          { parse_mode: 'HTML' },
        );
      }
      s.step = 'idle';
      await replyScreenerFilters(ctx, false);
      return;
    }

    // Custom min TVL from /settings
    if (s.step === 'await_settings_mintvl') {
      const n = Number(text.replace(/[$,_\s]/g, '').replace(',', '.').trim());
      if (!Number.isFinite(n) || n < 0 || n > 100_000_000) {
        await ctx.reply('Enter a min TVL in USD (0–100000000), e.g. `2000` or `0`.');
        return;
      }
      const cleaned = parseMinTvlUsd(n);
      setUserPrefs(ctx.from!.id, { minTvlUsd: cleaned });
      s.step = 'idle';
      await ctx.reply(
        cleaned === 0
          ? 'Min pool TVL: **show all**.'
          : `Min pool TVL set to **$${cleaned.toLocaleString()}**.`,
        { parse_mode: 'Markdown' },
      );
      await replySettings(ctx);
      return;
    }

    // Custom default TP% from /settings
    if (s.step === 'await_settings_tp') {
      const n = Number(text.replace(/%/g, '').replace(',', '.').trim());
      if (!Number.isFinite(n) || n <= 0 || n > 500) {
        await ctx.reply('Enter a TP % between 0 and 500 (e.g. 10).');
        return;
      }
      const cleaned = Math.round(n * 100) / 100;
      setUserPrefs(ctx.from!.id, { tpPercent: cleaned });
      s.step = 'idle';
      await ctx.reply(`Default take-profit set to **+${cleaned}%**.`, { parse_mode: 'Markdown' });
      await replySettings(ctx);
      return;
    }

    // Custom default SL% from /settings
    if (s.step === 'await_settings_sl') {
      const n = Number(text.replace(/%/g, '').replace(',', '.').replace(/^-/, '').trim());
      if (!Number.isFinite(n) || n <= 0 || n > 500) {
        await ctx.reply('Enter an SL % between 0 and 500 (e.g. 15 for -15%).');
        return;
      }
      const cleaned = Math.round(n * 100) / 100;
      setUserPrefs(ctx.from!.id, { slPercent: cleaned });
      s.step = 'idle';
      await ctx.reply(`Default stop-loss set to **-${cleaned}%**.`, { parse_mode: 'Markdown' });
      await replySettings(ctx);
      return;
    }

    // Custom size from /settings — real deposit units (50 · 50usdg · 0.05weth · $50) or percent
    if (
      s.step === 'await_settings_amt' ||
      s.step === 'await_settings_percent' ||
      s.step === 'await_settings_fixed'
    ) {
      const parsed = await parseAmtInput(text, getUserPrefs(ctx.from!.id));
      if (parsed.kind === 'error') {
        await ctx.reply(`${parsed.message} /cancel to abort.`);
        return;
      }
      if (parsed.kind === 'percent') {
        setUserPrefs(ctx.from!.id, { sizeMode: 'percent', balancePercent: parsed.pct });
        syncSessionFromPrefs(ctx.from!.id);
        s.step = 'idle';
        await ctx.reply(`Size set to **${parsed.pct}% of balance**.`, { parse_mode: 'Markdown' });
      } else if (parsed.kind === 'usd') {
        setUserPrefs(ctx.from!.id, { sizeMode: 'usd', fixedAmountHuman: parsed.usd });
        syncSessionFromPrefs(ctx.from!.id);
        s.step = 'idle';
        await ctx.reply(
          `Size set to **$${parsed.usd} (fixed USD)** — dikonversi ke satuan deposit saat mint (WETH/USDG otomatis).`,
          { parse_mode: 'Markdown' },
        );
      } else {
        setUserPrefs(ctx.from!.id, {
          sizeMode: 'fixed',
          fixedAmountHuman: parsed.amount,
          depositMode: parsed.depositMode,
        });
        syncSessionFromPrefs(ctx.from!.id);
        s.step = 'idle';
        await ctx.reply(
          `Size set to **${parsed.amount} ${parsed.symbol}** — Deposit: ${
            parsed.depositMode === 'wrapped' ? 'wrapped' : 'stable'
          }.`,
          { parse_mode: 'Markdown' },
        );
      }
      await replySettings(ctx);
      return;
    }

    // Targeted pool paste: v4 poolId (0x+64) always; v3 pool (0x+40) tried before token CA
    if (isV4PoolIdHex(text) || isAddressHex(text)) {
      const isPoolId = isV4PoolIdHex(text);
      try {
        if (isPoolId) {
          await ctx.reply(
            `Resolving v4 pool on ${CHAINS[s.chainId].name}…\n` +
              `(width ${s.widthPercent}% · size ${formatSizePref(s)} · deposit ${s.depositMode})`,
          );
        }
        const resolved = await resolveListedPoolFromPaste(s.chainId, text);
        if (resolved) {
          const { pool, memeToken } = resolved;
          s.tokenCa = memeToken;
          s.pools = [pool];
          s.selectedPool = pool;
          s.depositToken = undefined;
          s.depositSymbol = undefined;
          s.depositUserPicked = false;
          s.createV4Meme = undefined;

          if (!isPoolId) {
            await ctx.reply(
              `Resolved v3 pool on ${CHAINS[s.chainId].name}…\n` +
                `(width ${s.widthPercent}% · size ${formatSizePref(s)} · deposit ${s.depositMode})`,
            );
          }

          try {
            const { resolveDepositForPool } = await import('./quickMint.js');
            const dep = await resolveDepositForPool(
              s.chainId,
              pool,
              s.depositMode ?? 'auto',
              undefined,
              false,
              memeToken,
            );
            s.depositToken = dep.address;
            s.depositSymbol = dep.symbol;
            s.depositUserPicked = false;
            s.step = 'confirm_mint';
            const built = await buildMintConfirmMessage(s);
            let body = built.text;
            if (dep.note) body = `${body}\n\nℹ️ ${dep.note}`;
            const ver =
              pool.protocol === 'v4'
                ? 'v4'
                : pool.dex === 'pancakeswap'
                  ? 'PCS v3'
                  : 'UNI v3';
            await ctx.reply(
              `🎯 Targeted pool · ${ver}\n` +
                `${pool.label}\n` +
                `meme ${memeToken}\n\n` +
                body,
              {
                reply_markup: mintConfirmKeyboard({
                  priceMismatch: built.priceMismatch,
                  suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
                }),
              },
            );
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            s.step = 'pick_asset';
            const assets = await poolDepositAssets(s.chainId, pool);
            const kb = new InlineKeyboard();
            for (const a of assets) {
              kb.text(a.symbol, `asset:${a.address}`).row();
            }
            kb
              .text('💵 Fix $50', 'set:size:usd:50')
              .text('💵 Fix $100', 'set:size:usd:100')
              .text('25%', 'set:amt:25')
              .row();
            await ctx.reply(
              `🎯 Pool: ${pool.label}\n\n` +
                `Auto deposit failed: ${msg.slice(0, 200)}\n` +
                `Pick deposit asset — atau tap size cepat (USD auto-konversi ke WETH/USDG):`,
              { reply_markup: kb },
            );
          }
          return;
        }
        // null: 40-hex was not a v3 pool → fall through to token CA path
        if (isPoolId) {
          await ctx.reply('Could not resolve that v4 poolId. Try pasting the token CA instead.');
          return;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (isPoolId) {
          await ctx.reply(`Failed to resolve pool: ${msg.slice(0, 400)}`);
          return;
        }
        // 40-hex failed pool probe — fall through to token CA discovery
      }
    }

    // Token CA paste → pick pool first (v3/v4 list)
    if (s.step === 'await_ca' || /^0x[a-fA-F0-9]{40}$/i.test(text)) {
      let ca: Address;
      try {
        ca = assertAddress(text);
      } catch {
        if (s.step === 'await_ca') await ctx.reply('Send a valid 0x contract address.');
        return;
      }
      // Otomatisasi perilaku (prefs.quickMintAuto, 2026-10-15): paste CA polos saat
      // saklar ON = langsung pipeline auto /qm (pool top-TVL + deposit auto + gate
      // keamanan + auto-mint). Flow /add (await_ca) SELALU jalur manual — picker pool
      // tetap muncul walau saklar ON. /qm & /qms tetap jadi override eksplisit.
      if (s.step !== 'await_ca' && /^0x[a-fA-F0-9]{40}$/i.test(text)) {
        const qmAuto = getUserPrefs(ctx.from!.id).quickMintAuto;
        if (qmAuto) {
          await runQuickMint(ctx, ca, true);
          return;
        }
      }
      try {
        await startMintFromCa(ctx, s, ca);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Failed to list pools: ${msg}`);
      }
      return;
    }

    // Percent input (wizard or settings override)
    if (s.step === 'await_percent') {
      const pct = Number(text.replace('%', ''));
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        await ctx.reply('Enter a number from 1 to 100 (e.g. 25).');
        return;
      }
      if (!s.depositToken || !s.selectedPool) {
        await ctx.reply('Session expired. Paste CA again.');
        return;
      }
      s.balancePercent = pct;
      s.sizeMode = 'percent';
      setUserPrefs(ctx.from!.id, { sizeMode: 'percent', balancePercent: pct });
      s.step = 'confirm_mint';
      try {
        const built = await buildMintConfirmMessage(s);
        await ctx.reply(built.text, {
          reply_markup: mintConfirmKeyboard({
            priceMismatch: built.priceMismatch,
            suggestWidth: built.rangeSuggestedWidth,
            followAdvice: built.followAdvice,
          }),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Preview failed: ${msg}`);
      }
    }
  });

  bot.catch((err) => {
    console.error('Bot error', err.error ?? err);
    console.error(err);
  });

  return bot;
}

/**
 * Short clickable tx link for chat messages: `0x1234…abcd` instead of the full
 * 66-char hash / long explorer URL. Requires parse_mode HTML.
 */
function txAnchor(url: string | undefined): string {
  const m = /0x[0-9a-fA-F]{8,}/.exec(url ?? '');
  const text = m ? `${m[0].slice(0, 6)}…${m[0].slice(-4)}` : 'tx';
  return `<a href="${escapeHtmlBot(url ?? '')}">${text}</a>`;
}

/** One-click manual Uniswap position link (full URL), for /close and mint confirmations. */
function positionAnchor(
  chainId: SupportedChainId,
  tokenId: bigint | string,
  protocol: 'v3' | 'v4',
  dex: DexId,
): string {
  return `<a href="${uniswapPositionUrl(chainId, tokenId, protocol, dex)}">Position #${tokenId}</a>`;
}

function mark(on: boolean, label: string): string {
  return on ? `✓ ${label}` : label;
}

/**
 * Manual-close links for one position: the pool page (DexScreener + Uniswap app) and our own
 * position page. Shown in the /close flow so a position can always be exited by hand — even
 * when the bot path fails or the NFT is no longer listed on-chain (menu would hide it).
 */
function manualCloseLinks(opts: {
  chainId: SupportedChainId;
  tokenId: bigint | string;
  protocol: 'v3' | 'v4';
  dex: DexId;
  poolId?: string | null;
}): string[] {
  // Pool links intentionally NOT shown (operator preference: manual close uses the
  // Uniswap position link only). `poolId` is kept for call-site parity.
  void opts.poolId;
  return [
    `🔗 <a href="${uniswapPositionUrl(opts.chainId, opts.tokenId, opts.protocol, opts.dex)}">Position #${opts.tokenId}</a> <i>(close manual)</i>`,
  ];
}

/** Shared close + optional auto-swap (confirm or instant). */
async function executeClosePosition(
  ctx: Context,
  chainId: SupportedChainId,
  protocol: 'v3' | 'v4',
  tokenId: bigint,
  prefs: ReturnType<typeof getUserPrefs>,
  dex: DexId = 'uniswap',
): Promise<void> {
  try {
    // Snapshot wallet balances of position tokens BEFORE close so auto-swap
    // only spends the delta from THIS exit — never reserved ETH/USDG left in wallet.
    // IMPORTANT: use full balance delta (principal + fees). Never cap to the
    // pre-close estimate — that dropped unclaimed fees from auto-swap.
    const { getTokenBalance } = await import('../chain/tokens.js');
    const { getNativeBalance } = await import('../chain/wrap.js');
    const balBefore = new Map<string, bigint>();
    const snapshotted = new Set<string>();
    const NATIVE_KEY = 'native';
    const snapAddr = async (a: Address) => {
      const key = a.toLowerCase();
      try {
        balBefore.set(key, await getTokenBalance(chainId, a));
      } catch {
        balBefore.set(key, 0n);
      }
      snapshotted.add(key);
    };
    const snapNative = async () => {
      try {
        balBefore.set(NATIVE_KEY, await getNativeBalance(chainId));
      } catch {
        balBefore.set(NATIVE_KEY, 0n);
      }
      snapshotted.add(NATIVE_KEY);
    };

    await snapAddr(CHAINS[chainId].wrapped);
    await snapNative(); // v4 TAKE can deliver native ETH/BNB for native currency pools
    if (CHAINS[chainId].usdg) await snapAddr(CHAINS[chainId].usdg!);
    if (CHAINS[chainId].usdt) await snapAddr(CHAINS[chainId].usdt!);
    if (CHAINS[chainId].usdc) await snapAddr(CHAINS[chainId].usdc!);

    // Prefer direct position lookup (list can miss / race)
    try {
      if (protocol === 'v4') {
        const { getV4Position } = await import('../chain/v4.js');
        const live = await getV4Position(chainId, tokenId);
        if (live) {
          await snapAddr(live.token0);
          await snapAddr(live.token1);
        }
      } else {
        const { getPosition } = await import('../chain/positions.js');
        const live = await getPosition(chainId, tokenId, dex);
        if (live) {
          await snapAddr(live.token0);
          await snapAddr(live.token1);
        }
      }
    } catch {
      try {
        const opens = await listPositionsFast(chainId);
        const live = opens.find(
          (p) =>
            p.tokenId === tokenId &&
            (p.protocol ?? 'v3') === protocol &&
            (protocol === 'v4' || (p.dex ?? 'uniswap') === dex),
        );
        if (live) {
          await snapAddr(live.token0);
          await snapAddr(live.token1);
        }
      } catch {
        /* ok */
      }
    }

    // A bid-ask ladder closes as one unit — leaving rungs behind would strand liquidity
    // in an unbalanced shape. Rungs go sequentially inside the same balance snapshot, so
    // the auto-swap delta below still covers the whole exit.
    const ladderId = getLadderIdFor(chainId, tokenId.toString());
    const ladderRungs = ladderId ? listLadderPositions(chainId, ladderId, 'open') : [];
    const isLadder = !!ladderId && ladderRungs.length > 1;

    const closedRungs: Awaited<ReturnType<typeof closePosition>>[] = [];
    let result: Awaited<ReturnType<typeof closePosition>>;

    if (isLadder) {
      const res = await closeLadder(
        chainId,
        ladderId!,
        ladderRungs.map((r) => ({ tokenId: BigInt(r.tokenId), protocol, dex })),
      );
      if (res.closed.length === 0) {
        throw new Error(
          `Ladder close failed on every rung: ` +
            res.failed.map((f) => `#${f.tokenId} (${f.error})`).join('; '),
        );
      }
      closedRungs.push(...res.closed);
      const head = res.closed[0];
      result = {
        ...head,
        amount0: res.amount0,
        amount1: res.amount1,
        amount0Human: res.closed.reduce((a, c) => a + c.amount0Human, 0),
        amount1Human: res.closed.reduce((a, c) => a + c.amount1Human, 0),
        withdrawalUsd: res.withdrawalUsd,
        feesPortionUsd: res.feesPortionUsd,
      };
      if (res.failed.length > 0) {
        await ctx.reply(
          `⚠️ Ladder partially closed: ${res.closed.length}/${ladderRungs.length} rungs.\n` +
            `Still open: ${res.failed.map((f) => `#${f.tokenId}`).join(', ')}\n` +
            `Retry /close on those before re-minting.`,
        );
      }
    } else {
      result = await closePosition(chainId, tokenId, protocol, dex);
      closedRungs.push(result);
    }

    /**
     * Recovered amount for auto-swap = actual wallet increase from this close
     * (principal + fees). Do NOT cap to the pre-close estimate.
     * For WETH/WBNB also add native delta (v4 native currency settlements).
     */
    const recoveredAmt = async (addr: Address, estimate: bigint): Promise<bigint> => {
      const key = addr.toLowerCase();
      const wrapped = CHAINS[chainId].wrapped.toLowerCase();
      let afterErc20 = 0n;
      try {
        afterErc20 = await getTokenBalance(chainId, addr);
      } catch {
        afterErc20 = 0n;
      }
      const beforeErc20 = balBefore.get(key) ?? 0n;
      let delta =
        snapshotted.has(key) && afterErc20 > beforeErc20
          ? afterErc20 - beforeErc20
          : 0n;

      // Native leg (v4): ETH/BNB received for wrapped-side of the pair
      if (key === wrapped && snapshotted.has(NATIVE_KEY)) {
        let afterNat = 0n;
        try {
          afterNat = await getNativeBalance(chainId);
        } catch {
          afterNat = 0n;
        }
        const beforeNat = balBefore.get(NATIVE_KEY) ?? 0n;
        if (afterNat > beforeNat) {
          delta += afterNat - beforeNat;
        }
      }

      if (delta > 0n) {
        // Cap only by what we can spend: ERC20 after + (for WETH) wrappable native
        // already folded into delta for accounting; actual wrap happens at swap time
        return delta;
      }

      // Snapshot miss / zero delta: fall back to estimate capped by current balance
      // (never sweep full wallet when we didn't snapshot this token)
      if (estimate > 0n) {
        const cap = afterErc20 > 0n ? afterErc20 : estimate;
        return estimate < cap ? estimate : cap;
      }
      return 0n;
    };

    let rec0 = await recoveredAmt(result.token0, result.amount0);
    let rec1 = await recoveredAmt(result.token1, result.amount1);

    // If recovered native into "WETH" bucket, wrap native shortfall so swap can spend ERC-20
    const wrapForSwap = async (addr: Address, need: bigint) => {
      if (addr.toLowerCase() !== CHAINS[chainId].wrapped.toLowerCase()) return need;
      if (need <= 0n) return need;
      try {
        const bal = await getTokenBalance(chainId, addr);
        if (bal >= need) return need;
        const short = need - bal;
        const { wrapNative, getWrappableNative } = await import('../chain/wrap.js');
        const wrappable = await getWrappableNative(chainId);
        const toWrap = short < wrappable ? short : wrappable;
        if (toWrap > 0n) {
          const w = await wrapNative(chainId, toWrap);
          console.log(`[close auto-swap] wrapped ${toWrap} native for swap tx=${w.hash}`);
        }
        const after = await getTokenBalance(chainId, addr);
        return after < need ? after : need;
      } catch (e) {
        console.warn('[close auto-swap] wrap for swap', e);
        return need;
      }
    };
    rec0 = await wrapForSwap(result.token0, rec0);
    rec1 = await wrapForSwap(result.token1, rec1);

    console.log(
      `[close auto-swap] #${tokenId} rec0=${rec0} rec1=${rec1} est0=${result.amount0} est1=${result.amount1} ` +
        `(delta-based, fees included)`,
    );

    for (const c of closedRungs) {
      recordLedger({
        chainId,
        tokenId: c.tokenId.toString(),
        kind: 'withdrawal',
        usd: c.withdrawalUsd - c.feesPortionUsd,
        amountHuman: c.amount0Human + c.amount1Human,
        txHash: c.hash,
      });
      if (c.feesPortionUsd > 0) {
        recordLedger({
          chainId,
          tokenId: c.tokenId.toString(),
          kind: 'fee_claim',
          usd: c.feesPortionUsd,
          txHash: c.hash,
        });
      }
      markClosed(chainId, c.tokenId.toString());
    }
    if (ctx.from) {
      resetFlow(ctx.from.id);
      syncSessionFromPrefs(ctx.from.id);
    }

    await ctx.reply(
      `✅ Closed ${isLadder ? `ladder · ${closedRungs.length} rungs` : `#${tokenId}`}\n` +
        `Received ~${result.amount0Human.toFixed(6)} ${escapeHtmlBot(result.symbol0)} + ${result.amount1Human.toFixed(6)} ${escapeHtmlBot(result.symbol1)}\n` +
        `Withdrawal value ~${formatUsd(result.withdrawalUsd)}\n` +
        `tx: ${txAnchor(result.txLink)}\n` +
        `🔗 ${positionAnchor(chainId, tokenId, protocol, dex)}`,
      { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
    );

    if (prefs.closeSwapTarget !== 'off') {
      const mode = prefs.closeSwapTarget === 'usdg' ? 'usdg' : 'eth';
      const dest =
        mode === 'eth'
          ? CHAINS[chainId].nativeSymbol
          : primaryStableSymbol(chainId);
      try {
        const zapNote =
          mode === 'usdg'
            ? `🔄 Zapout → ${dest} via Uniswap (this close only)…`
            : `🔄 Zapout → ${dest} via Uniswap (this close only)…`;
        await ctx.reply(zapNote);
        const { swapAfterClose } = await import('../chain/swap.js');
        const { lines } = await swapAfterClose(chainId, mode, [
          { address: result.token0, symbol: result.symbol0, amount: rec0 },
          { address: result.token1, symbol: result.symbol1, amount: rec1 },
        ]);
        if (lines.length) {
          await ctx.reply(`Zapout:\n${lines.join('\n')}`, {
            link_preview_options: { is_disabled: true },
          });
        } else {
          await ctx.reply('Zapout: nothing to swap from this position.');
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(
          `⚠️ Position closed OK, but zapout failed (Kyber→Uniswap→local):\n${msg.slice(0, 400)}`,
          { parse_mode: 'Markdown' },
        );
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A failed close is exactly when the manual Uniswap path matters — always hand over links.
    let manual: string[] = manualCloseLinks({ chainId, tokenId, protocol, dex });
    try {
      const live = await listPositionsFast(chainId);
      const hit = live.find((x) => x.tokenId === tokenId);
      manual = manualCloseLinks({
        chainId,
        tokenId,
        protocol,
        dex,
        poolId: hit?.poolId ?? (typeof hit?.poolAddress === 'string' ? hit.poolAddress : null),
      });
    } catch {
      /* keep position-only link */
    }
    await ctx.reply(
      `Close failed:\n${escapeHtmlBot(msg.slice(0, 500))}\n\n<i>Manual exit</i>\n${manual.join('\n')}`,
      { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
    );
  }
}

async function replySwapPairs(
  ctx: Context,
  s: UserSession,
  edit = false,
): Promise<void> {
  const chainId = s.swapChainId ?? s.chainId;
  s.swapChainId = chainId;
  const { swapPairs, getBridgeableBalance, getBridgeAsset } = await import(
    '../chain/relay.js'
  );
  const { formatUnits } = await import('../chain/tokens.js');
  const { hasTradingApiKey } = await import('../chain/tradingApi.js');
  const pairs = swapPairs(chainId);

  // Balances for native + stable
  const balLines: string[] = [];
  const seen = new Set<string>();
  for (const p of pairs) {
    for (const sym of [p.fromSymbol, p.toSymbol]) {
      if (seen.has(sym)) continue;
      seen.add(sym);
      try {
        const asset = getBridgeAsset(chainId, sym);
        const bal = await withTimeout(
          getBridgeableBalance(chainId, asset),
          10_000,
          sym,
        );
        balLines.push(
          `  ${sym}: ${formatUnits(bal, asset.decimals, 6)}` +
            (asset.isNative ? ' (gas reserved)' : ''),
        );
      } catch {
        balLines.push(`  ${sym}: ?`);
      }
    }
  }

  const apiNote = hasTradingApiKey()
    ? 'Uniswap API for custom CA (v2/v3/v4 multi-hop)'
    : 'custom CA uses local v3 multi-hop (set UNISWAP_API_KEY for best routes)';

  const text =
    `💱 Swap · ${CHAINS[chainId].name}\n\n` +
    `Balances:\n${balLines.join('\n')}\n\n` +
    `Listed pairs (native ↔ stable · best of Relay + Across):\n` +
    `_or custom token CA · ${apiNote}_`;

  const kb = new InlineKeyboard();
  for (const p of pairs) {
    kb.text(p.label, `rswap:pair:${p.fromSymbol}:${p.toSymbol}`).row();
  }
  kb.text('🛒 Buy custom CA', 'rswap:buyca')
    .text('💸 Sell custom CA', 'rswap:sellca')
    .row()
    // Chain switcher
    .text(mark(chainId === 4663, 'Robinhood'), 'rswap:chain:4663')
    .text(mark(chainId === 56, 'BSC'), 'rswap:chain:56')
    .text(mark(chainId === 8453, 'Base'), 'rswap:chain:8453')
    .row()
    .text('❌ Cancel', 'rswap:cancel');

  if (edit && ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, {
        reply_markup: kb,
        parse_mode: 'Markdown',
      });
      return;
    } catch {
      /* fall through */
    }
  }
  await ctx.reply(text, { reply_markup: kb, parse_mode: 'Markdown' });
}

/** Pay-with assets when buying a custom CA */
async function replySwapPickPayAsset(
  ctx: Context,
  s: UserSession,
  _mode: 'buy',
): Promise<void> {
  const chainId = s.swapChainId!;
  const c = CHAINS[chainId];
  const stable = primaryStableSymbol(chainId);
  const kb = new InlineKeyboard()
    .text(c.nativeSymbol, `rswap:pay:${c.nativeSymbol}`)
    .text(c.wrappedSymbol, `rswap:pay:${c.wrappedSymbol}`)
    .text(stable, `rswap:pay:${stable}`)
    .row()
    .text('← Back', `rswap:chain:${chainId}`)
    .text('❌ Cancel', 'rswap:cancel');
  const text =
    `🛒 Buy custom CA · ${c.name}\n\n` +
    `Pay with:`;
  try {
    await ctx.editMessageText(text, { reply_markup: kb });
  } catch {
    await ctx.reply(text, { reply_markup: kb });
  }
}

/** Receive assets when selling a custom CA */
async function replySwapPickRecvAsset(ctx: Context, s: UserSession): Promise<void> {
  const chainId = s.swapChainId!;
  const c = CHAINS[chainId];
  const stable = primaryStableSymbol(chainId);
  const kb = new InlineKeyboard()
    .text(c.nativeSymbol, `rswap:recv:${c.nativeSymbol}`)
    .text(c.wrappedSymbol, `rswap:recv:${c.wrappedSymbol}`)
    .text(stable, `rswap:recv:${stable}`)
    .row()
    .text('← Back', `rswap:chain:${chainId}`)
    .text('❌ Cancel', 'rswap:cancel');
  const text =
    `💸 Sell ${s.swapFromSymbol ?? 'token'} · ${c.name}\n` +
    `\`${s.swapFromToken}\`\n\n` +
    `Receive:`;
  try {
    await ctx.editMessageText(text, {
      reply_markup: kb,
      parse_mode: 'Markdown',
    });
  } catch {
    await ctx.reply(text, { reply_markup: kb, parse_mode: 'Markdown' });
  }
}

function applyListedAssetAsFrom(
  s: UserSession,
  chainId: SupportedChainId,
  sym: string,
): void {
  const c = CHAINS[chainId];
  const u = sym.toUpperCase();
  s.swapFromSymbol = u;
  if (u === c.nativeSymbol.toUpperCase()) {
    s.swapFromIsNative = true;
    s.swapFromToken = '0x0000000000000000000000000000000000000000' as Address;
  } else if (u === c.wrappedSymbol.toUpperCase()) {
    s.swapFromIsNative = false;
    s.swapFromToken = c.wrapped;
  } else if (u === 'USDG' && c.usdg) {
    s.swapFromIsNative = false;
    s.swapFromToken = c.usdg;
  } else if (u === 'USDT' && c.usdt) {
    s.swapFromIsNative = false;
    s.swapFromToken = c.usdt;
  } else if (u === 'USDC' && c.usdc) {
    s.swapFromIsNative = false;
    s.swapFromToken = c.usdc;
  } else {
    throw new Error(`Unknown asset ${sym}`);
  }
}

function applyListedAssetAsTo(
  s: UserSession,
  chainId: SupportedChainId,
  sym: string,
): void {
  const c = CHAINS[chainId];
  const u = sym.toUpperCase();
  s.swapToSymbol = u;
  if (u === c.nativeSymbol.toUpperCase()) {
    s.swapToIsNative = true;
    s.swapToToken = '0x0000000000000000000000000000000000000000' as Address;
  } else if (u === c.wrappedSymbol.toUpperCase()) {
    s.swapToIsNative = false;
    s.swapToToken = c.wrapped;
  } else if (u === 'USDG' && c.usdg) {
    s.swapToIsNative = false;
    s.swapToToken = c.usdg;
  } else if (u === 'USDT' && c.usdt) {
    s.swapToIsNative = false;
    s.swapToToken = c.usdt;
  } else if (u === 'USDC' && c.usdc) {
    s.swapToIsNative = false;
    s.swapToToken = c.usdc;
  } else {
    throw new Error(`Unknown asset ${sym}`);
  }
}

async function replySwapAmount(ctx: Context, s: UserSession): Promise<void> {
  const chainId = s.swapChainId!;
  const { formatUnits } = await import('../chain/tokens.js');
  let balStr = '?';
  let gasNote = '';

  if (s.swapKind === 'token') {
    try {
      if (s.swapFromIsNative) {
        const { getWrappableNative } = await import('../chain/wrap.js');
        const bal = await withTimeout(getWrappableNative(chainId), 10_000, 'bal');
        balStr = formatUnits(bal, 18, 6);
        gasNote = ' (gas reserved)';
      } else if (s.swapFromToken) {
        const bal = await withTimeout(
          getTokenBalance(chainId, s.swapFromToken),
          10_000,
          'bal',
        );
        const meta = await getTokenMeta(chainId, s.swapFromToken);
        balStr = formatUnits(bal, meta.decimals, 6);
      }
    } catch {
      /* ok */
    }
  } else {
    const { getBridgeAsset, getBridgeableBalance } = await import('../chain/relay.js');
    try {
      const asset = getBridgeAsset(chainId, s.swapFromSymbol!);
      const bal = await withTimeout(getBridgeableBalance(chainId, asset), 10_000, 'bal');
      balStr = formatUnits(bal, asset.decimals, 6);
      if (asset.isNative) gasNote = ' (gas reserved)';
    } catch {
      /* ok */
    }
  }

  const via =
    s.swapKind === 'token' ? 'Uniswap' : 'best quote';
  const text =
    `💱 ${CHAINS[chainId].name} · ${via}\n` +
    `${s.swapFromSymbol} → ${s.swapToSymbol}\n` +
    (s.swapKind === 'token' && s.swapToToken && !s.swapToIsNative
      ? `To: \`${s.swapToToken}\`\n`
      : '') +
    (s.swapKind === 'token' && s.swapFromToken && !s.swapFromIsNative
      ? `From: \`${s.swapFromToken}\`\n`
      : '') +
    `Available: ${balStr} ${s.swapFromSymbol}${gasNote}` +
    `\n\nPick amount:`;

  const kb = new InlineKeyboard()
    .text('25%', 'rswap:amt:25')
    .text('50%', 'rswap:amt:50')
    .text('100%', 'rswap:amt:100')
    .row()
    .text('Custom…', 'rswap:amt:custom')
    .row()
    .text('← Pairs', `rswap:chain:${chainId}`)
    .text('❌ Cancel', 'rswap:cancel');

  try {
    await ctx.editMessageText(text, {
      reply_markup: kb,
      parse_mode: 'Markdown',
    });
  } catch {
    await ctx.reply(text, { reply_markup: kb, parse_mode: 'Markdown' });
  }
}

async function safeReply(ctx: Context, text: string, extra?: Parameters<Context['reply']>[1]): Promise<void> {
  if (telegramSendMuted()) {
    console.warn('[bot] reply skipped — Telegram rate limit active');
    return;
  }
  try {
    await ctx.reply(text, extra);
  } catch (e) {
    if (isTelegram429(e)) {
      muteTelegramFromError(e);
      console.warn('[bot] Telegram 429 — pausing outbound replies');
      return;
    }
    throw e;
  }
}

async function runSwapQuote(
  ctx: Context,
  s: UserSession,
  amountSpec:
    | { mode: 'percent'; percent: number }
    | { mode: 'fixed'; fixedHuman: number }
    | { mode: 'raw'; amount: bigint },
): Promise<void> {
  if (s.swapChainId == null || !s.swapFromSymbol || !s.swapToSymbol) {
    await ctx.reply('Swap session incomplete — start with /swap');
    return;
  }

  // ── Custom CA via Uniswap ────────────────────────────────────────────
  if (s.swapKind === 'token') {
    try {
      const chainId = s.swapChainId;
      let fromDecimals = 18;
      let bal = 0n;
      if (s.swapFromIsNative) {
        const { getWrappableNative } = await import('../chain/wrap.js');
        bal = await getWrappableNative(chainId);
        fromDecimals = 18;
      } else if (s.swapFromToken) {
        const meta = await getTokenMeta(chainId, s.swapFromToken);
        fromDecimals = meta.decimals;
        bal = await getTokenBalance(chainId, s.swapFromToken);
      } else {
        throw new Error('Missing from token');
      }

      let toDecimals = 18;
      if (s.swapToIsNative) {
        toDecimals = 18;
      } else if (s.swapToToken) {
        toDecimals = (await getTokenMeta(chainId, s.swapToToken)).decimals;
      }

      let amount: bigint;
      if (amountSpec.mode === 'raw') {
        amount = amountSpec.amount;
      } else if (amountSpec.mode === 'percent') {
        amount = parsePercentOfBalance(bal, amountSpec.percent);
      } else {
        amount = humanToRaw(amountSpec.fixedHuman, fromDecimals);
        if (amount > bal) amount = bal;
      }
      if (amount <= 0n) throw new Error('Amount is 0 — check balance');

      s.swapAmount = amount;
      s.step = 'swap_confirm';

      const statusMsg = await ctx.reply('⏳ Fetching Uniswap quote…');
      const { previewFlexibleSwap, NATIVE_TOKEN } = await import('../chain/swap.js');
      const preview = await previewFlexibleSwap({
        chainId,
        tokenIn: s.swapFromIsNative
          ? NATIVE_TOKEN
          : (s.swapFromToken as Address),
        tokenOut: s.swapToIsNative
          ? NATIVE_TOKEN
          : (s.swapToToken as Address),
        amountIn: amount,
        fromIsNative: s.swapFromIsNative === true,
        toIsNative: s.swapToIsNative === true,
        fromSymbol: s.swapFromSymbol,
        toSymbol: s.swapToSymbol,
        fromDecimals,
        toDecimals,
      });
      s.swapTokenQuoteText = preview.text;

      const kb = new InlineKeyboard()
        .text('✅ Confirm swap', 'rswap:confirm')
        .text('🔄 Refresh', 'rswap:refresh')
        .row()
        .text('← Pairs', `rswap:chain:${chainId}`)
        .text('❌ Cancel', 'rswap:cancel');

      try {
        await ctx.api.editMessageText(ctx.chat!.id, statusMsg.message_id, preview.text, {
          reply_markup: kb,
        });
      } catch {
        await ctx.reply(preview.text, { reply_markup: kb });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[token swap quote]', msg);
      await safeReply(ctx, `Quote failed:\n${msg.slice(0, 500)}`);
    }
    return;
  }

  // ── Listed pairs: best of Relay + Across ─────────────────────────────
  const {
    getBridgeAsset,
    getBridgeableBalance,
    resolveBridgeAmount,
  } = await import('../chain/relay.js');
  const {
    previewAggregatedSwap,
    formatAggregatedSwapPreview,
  } = await import('../chain/aggregate.js');

  try {
    const fromAsset = getBridgeAsset(s.swapChainId, s.swapFromSymbol);
    const bal = await getBridgeableBalance(s.swapChainId, fromAsset);
    let amount: bigint;
    if (amountSpec.mode === 'raw') {
      amount = amountSpec.amount;
    } else if (amountSpec.mode === 'percent') {
      amount = resolveBridgeAmount(bal, {
        mode: 'percent',
        percent: amountSpec.percent,
        decimals: fromAsset.decimals,
      });
    } else {
      amount = resolveBridgeAmount(bal, {
        mode: 'fixed',
        fixedHuman: amountSpec.fixedHuman,
        decimals: fromAsset.decimals,
      });
    }

    s.swapAmount = amount;
    s.step = 'swap_confirm';

    const statusMsg = await ctx.reply('⏳ Comparing Relay + Across quotes…');
    const preview = await previewAggregatedSwap({
      chainId: s.swapChainId,
      fromSymbol: s.swapFromSymbol,
      toSymbol: s.swapToSymbol,
      amount,
    });
    s.swapPreview = preview;

    const kb = new InlineKeyboard()
      .text('✅ Confirm swap', 'rswap:confirm')
      .text('🔄 Refresh', 'rswap:refresh')
      .row()
      .text('← Amount', `rswap:pair:${s.swapFromSymbol}:${s.swapToSymbol}`)
      .text('❌ Cancel', 'rswap:cancel');

    const text = formatAggregatedSwapPreview(preview);
    try {
      await ctx.api.editMessageText(ctx.chat!.id, statusMsg.message_id, text, {
        reply_markup: kb,
      });
    } catch {
      await ctx.reply(text, { reply_markup: kb });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[aggregated swap quote]', msg);
    await safeReply(ctx, `Quote failed:\n${msg.slice(0, 500)}`);
  }
}

async function replyRevokeMenu(ctx: Context): Promise<void> {
  const text =
    `🔒 Revoke approvals\n\n` +
    `Scans unlimited ERC-20 / Permit2 allowances to Uniswap, Permit2, Relay, and Across.\n` +
    `Sets allowance to 0 so a compromised contract can't pull tokens.\n\n` +
    `Pick chains to scan:`;
  const kb = new InlineKeyboard()
    .text('Robinhood', 'revoke:scan:4663')
    .text('BSC', 'revoke:scan:56')
    .text('Base', 'revoke:scan:8453')
    .row()
    .text('All chains', 'revoke:scan:all')
    .row()
    .text('❌ Cancel', 'revoke:cancel');
  await ctx.reply(text, { reply_markup: kb });
}

async function runRevokeScan(ctx: Context, chainIds: SupportedChainId[]): Promise<void> {
  const s = getSession(ctx.from!.id);
  const names = chainIds.map((id) => CHAINS[id].name).join(' + ');
  let statusMsg: { message_id: number } | undefined;
  try {
    statusMsg = await ctx.reply(`⏳ Scanning approvals on ${names}…`);
  } catch {
    /* ignore */
  }

  try {
    const { scanApprovalsMulti, formatApprovalsList } = await import(
      '../chain/revoke.js'
    );
    const list = await scanApprovalsMulti(chainIds);
    s.revokeApprovals = list;
    s.step = 'revoke_list';

    const text = formatApprovalsList(list);
    const kb = new InlineKeyboard();
    if (list.length) {
      // up to 8 individual buttons, then Revoke all
      const maxBtns = Math.min(list.length, 8);
      for (let i = 0; i < maxBtns; i++) {
        const a = list[i]!;
        const label = `${i + 1}. ${a.tokenSymbol}→${a.spenderLabel}`.slice(0, 48);
        kb.text(label, `revoke:one:${i}`);
        if (i % 2 === 1) kb.row();
      }
      if (maxBtns % 2 === 1) kb.row();
      kb.text(`🚫 Revoke all (${list.length})`, 'revoke:all').row();
    }
    kb.text(
      '🔄 Rescan',
      `revoke:scan:${chainIds.length === SUPPORTED_CHAIN_IDS.length ? 'all' : chainIds[0]}`,
    )
      .text('❌ Cancel', 'revoke:cancel');

    if (statusMsg && ctx.chat) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, text, {
          reply_markup: kb,
        });
        return;
      } catch {
        /* fall through */
      }
    }
    await ctx.reply(text, { reply_markup: kb });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`Scan failed:\n${msg.slice(0, 500)}`);
  }
}

async function replyRevokeList(
  ctx: Context,
  list: import('../chain/revoke.js').FoundApproval[],
): Promise<void> {
  const { formatApprovalsList } = await import('../chain/revoke.js');
  const text = formatApprovalsList(list);
  const kb = new InlineKeyboard();
  const maxBtns = Math.min(list.length, 8);
  for (let i = 0; i < maxBtns; i++) {
    const a = list[i]!;
    kb.text(
      `${i + 1}. ${a.tokenSymbol}→${a.spenderLabel}`.slice(0, 48),
      `revoke:one:${i}`,
    );
    if (i % 2 === 1) kb.row();
  }
  if (maxBtns % 2 === 1) kb.row();
  if (list.length) kb.text(`🚫 Revoke all (${list.length})`, 'revoke:all').row();
  kb.text('❌ Done', 'revoke:cancel');
  await ctx.reply(text, { reply_markup: kb });
}

async function replyBridgeDirection(ctx: Context, edit = false): Promise<void> {
  const text =
    `🌉 Bridge (best of Relay + Across)\n\n` +
    `Robinhood (USDG · ETH · WETH)\n` +
    `BSC (USDT · BNB · WBNB)\n` +
    `Base (USDC · ETH · WETH)\n\n` +
    `Quotes race both providers — you get the best output.\n` +
    `Pick direction:`;
  const kb = new InlineKeyboard()
    .text('RH → BSC', 'bridge:dir:4663:56')
    .text('BSC → RH', 'bridge:dir:56:4663')
    .row()
    .text('RH → Base', 'bridge:dir:4663:8453')
    .text('Base → RH', 'bridge:dir:8453:4663')
    .row()
    .text('BSC → Base', 'bridge:dir:56:8453')
    .text('Base → BSC', 'bridge:dir:8453:56')
    .row()
    .text('❌ Cancel', 'bridge:cancel');
  if (edit && ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
      return;
    } catch {
      /* fall through */
    }
  }
  await ctx.reply(text, { reply_markup: kb });
}

async function replyBridgeFromToken(ctx: Context, s: UserSession): Promise<void> {
  const from = s.bridgeFromChain!;
  const to = s.bridgeToChain!;
  const { BRIDGE_ASSETS, getBridgeableBalance } = await import('../chain/relay.js');
  const { formatUnits } = await import('../chain/tokens.js');

  const lines = [
    `🌉 ${CHAINS[from].name} → ${CHAINS[to].name}`,
    ``,
    `Pick token to send:`,
  ];
  const kb = new InlineKeyboard();
  for (const asset of BRIDGE_ASSETS[from]) {
    let balStr = '?';
    try {
      const bal = await withTimeout(getBridgeableBalance(from, asset), 10_000, asset.symbol);
      balStr = formatUnits(bal, asset.decimals, 6);
    } catch {
      /* ok */
    }
    lines.push(`  ${asset.symbol}: ${balStr}`);
    kb.text(`${asset.symbol}`, `bridge:from:${asset.symbol}`);
  }
  kb.row().text('← Back', 'bridge:back:dir').text('❌ Cancel', 'bridge:cancel');

  try {
    await ctx.editMessageText(lines.join('\n'), { reply_markup: kb });
  } catch {
    await ctx.reply(lines.join('\n'), { reply_markup: kb });
  }
}

async function replyBridgeToToken(ctx: Context, s: UserSession): Promise<void> {
  const from = s.bridgeFromChain!;
  const to = s.bridgeToChain!;
  const { BRIDGE_ASSETS, suggestedDestSymbol } = await import('../chain/relay.js');
  const suggested = suggestedDestSymbol(from, s.bridgeFromSymbol!, to);

  const lines = [
    `🌉 ${CHAINS[from].name} → ${CHAINS[to].name}`,
    `Send: ${s.bridgeFromSymbol}`,
    ``,
    `Receive as (★ suggested same-kind):`,
  ];
  const kb = new InlineKeyboard();
  for (const asset of BRIDGE_ASSETS[to]) {
    const label =
      asset.symbol.toUpperCase() === suggested.toUpperCase()
        ? `★ ${asset.symbol}`
        : asset.symbol;
    kb.text(label, `bridge:to:${asset.symbol}`);
  }
  kb.row()
    .text('← From token', `bridge:dir:${from}:${to}`)
    .text('❌ Cancel', 'bridge:cancel');

  try {
    await ctx.editMessageText(lines.join('\n'), { reply_markup: kb });
  } catch {
    await ctx.reply(lines.join('\n'), { reply_markup: kb });
  }
}

async function replyBridgeAmount(ctx: Context, s: UserSession): Promise<void> {
  const from = s.bridgeFromChain!;
  const to = s.bridgeToChain!;
  const { getBridgeAsset, getBridgeableBalance } = await import('../chain/relay.js');
  const { formatUnits } = await import('../chain/tokens.js');
  const asset = getBridgeAsset(from, s.bridgeFromSymbol!);
  let balStr = '?';
  try {
    const bal = await withTimeout(getBridgeableBalance(from, asset), 10_000, 'bal');
    balStr = formatUnits(bal, asset.decimals, 6);
  } catch {
    /* ok */
  }

  const text =
    `🌉 ${CHAINS[from].name} → ${CHAINS[to].name}\n` +
    `${s.bridgeFromSymbol} → ${s.bridgeToSymbol}\n` +
    `Available: ${balStr} ${s.bridgeFromSymbol}` +
    (asset.isNative ? ' (gas reserved)' : '') +
    `\n\nPick amount:`;

  const kb = new InlineKeyboard()
    .text('25%', 'bridge:amt:25')
    .text('50%', 'bridge:amt:50')
    .text('100%', 'bridge:amt:100')
    .row()
    .text('Custom…', 'bridge:amt:custom')
    .row()
    .text('← To token', `bridge:from:${s.bridgeFromSymbol}`)
    .text('❌ Cancel', 'bridge:cancel');

  try {
    await ctx.editMessageText(text, { reply_markup: kb });
  } catch {
    await ctx.reply(text, { reply_markup: kb });
  }
}

async function runBridgeQuote(
  ctx: Context,
  s: UserSession,
  amountSpec:
    | { mode: 'percent'; percent: number }
    | { mode: 'fixed'; fixedHuman: number }
    | { mode: 'raw'; amount: bigint },
): Promise<void> {
  if (
    s.bridgeFromChain == null ||
    s.bridgeToChain == null ||
    !s.bridgeFromSymbol ||
    !s.bridgeToSymbol
  ) {
    await ctx.reply('Bridge session incomplete — start with /bridge');
    return;
  }

  const {
    getBridgeAsset,
    getBridgeableBalance,
    resolveBridgeAmount,
  } = await import('../chain/relay.js');
  const {
    previewAggregatedBridge,
    formatAggregatedBridgePreview,
  } = await import('../chain/aggregate.js');

  try {
    const fromAsset = getBridgeAsset(s.bridgeFromChain, s.bridgeFromSymbol);
    const bal = await getBridgeableBalance(s.bridgeFromChain, fromAsset);
    let amount: bigint;
    if (amountSpec.mode === 'raw') {
      amount = amountSpec.amount;
    } else if (amountSpec.mode === 'percent') {
      amount = resolveBridgeAmount(bal, {
        mode: 'percent',
        percent: amountSpec.percent,
        decimals: fromAsset.decimals,
      });
    } else {
      amount = resolveBridgeAmount(bal, {
        mode: 'fixed',
        fixedHuman: amountSpec.fixedHuman,
        decimals: fromAsset.decimals,
      });
    }

    s.bridgeAmount = amount;
    s.step = 'bridge_confirm';

    const statusMsg = await ctx.reply('⏳ Comparing Relay + Across quotes…');
    const preview = await previewAggregatedBridge({
      fromChain: s.bridgeFromChain,
      toChain: s.bridgeToChain,
      fromSymbol: s.bridgeFromSymbol,
      toSymbol: s.bridgeToSymbol,
      amount,
    });
    s.bridgePreview = preview;

    const kb = new InlineKeyboard()
      .text('✅ Confirm bridge', 'bridge:confirm')
      .text('🔄 Refresh', 'bridge:refresh')
      .row()
      .text('← Amount', `bridge:to:${s.bridgeToSymbol}`)
      .text('❌ Cancel', 'bridge:cancel');

    const text = formatAggregatedBridgePreview(preview);
    try {
      await ctx.api.editMessageText(ctx.chat!.id, statusMsg.message_id, text, {
        reply_markup: kb,
      });
    } catch {
      await ctx.reply(text, { reply_markup: kb });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[bridge quote]', msg);
    await ctx.reply(`Quote failed:\n${msg.slice(0, 500)}`);
  }
}

/** Prompt shown for Custom amt: real units, $USD, or percent. */
async function amtPromptText(prefs: ReturnType<typeof getUserPrefs>): Promise<string> {
  const stableSym = primaryStableSymbol(prefs.chainId);
  const wrappedSym = CHAINS[prefs.chainId].wrappedSymbol;
  const plainUnit =
    prefs.depositMode === 'wrapped'
      ? wrappedSym
      : prefs.depositMode === 'stable'
        ? stableSym
        : `${stableSym} (Dep Auto)`;
  return (
    `Send the size as a **real amount**, or a percent:\n` +
    `\`50\` · \`50${stableSym.toLowerCase()}\` · \`0.05${wrappedSym.toLowerCase()}\` · \`$50\` · \`25%\`\n` +
    `\`$50\` = **fixed USD** — dikonversi ke WETH/USDG sesuai pool saat mint\n` +
    `Plain number = **${plainUnit}**\n` +
    `Current: ${await formatSizeLineWithUsd(prefs)}\n` +
    `/cancel to abort.`
  );
}

/** Size line with ~USD (fixed uses deposit mode unit: WETH or USDG/USDC). */
async function formatSizeLineWithUsd(
  prefs: ReturnType<typeof getUserPrefs>,
): Promise<string> {
  if (prefs.sizeMode === 'percent') {
    return `${prefs.balancePercent}% of balance`;
  }
  if (prefs.sizeMode === 'usd') {
    return `$${prefs.fixedAmountHuman} (fixed USD) — auto WETH/USDG at mint`;
  }
  const chainId = prefs.chainId;
  const c = CHAINS[chainId];
  const amt = prefs.fixedAmountHuman;
  const stableName = primaryStableSymbol(chainId);
  const wrappedSym = c.wrappedSymbol;

  try {
    if (prefs.depositMode === 'stable') {
      // Stables ≈ $1
      return `${amt} ${stableName} (fixed) · ~${formatUsd(amt)}`;
    }
    if (prefs.depositMode === 'wrapped') {
      const usd = await valueUsd(chainId, c.wrapped, amt);
      const usdPart = usd > 0 ? ` · ~${formatUsd(usd)}` : '';
      return `${amt} ${wrappedSym} (fixed)${usdPart}`;
    }
    // Auto: show both units so USDG users see stable $ too
    const wUsd = await valueUsd(chainId, c.wrapped, amt);
    const wPart = wUsd > 0 ? `~${formatUsd(wUsd)} as ${wrappedSym}` : wrappedSym;
    return `${amt} fixed · ${wPart} / ~${formatUsd(amt)} as ${stableName}`;
  } catch {
    return formatSizePref(prefs);
  }
}

// ── Multi-wallet UI helpers ────────────────────────────────────────────

async function replyWalletMenu(ctx: Context, edit = false): Promise<void> {
  const wallets = listWallets();
  const activeId = getActiveWalletId();
  const active = getActiveWallet();
  const lines = [
    `👛 Wallets (${wallets.length})`,
    ``,
    ...wallets.map((w) => formatWalletLine(w, activeId)),
    ``,
    `Active: **${active.label}**`,
    `\`${active.address}\``,
    ``,
    `Mint · swap · bridge · close use the ★ active wallet.`,
  ];
  const kb = new InlineKeyboard()
    .text('💰 Balances', 'wal:balances')
    .text('⭐ Select', 'wal:select')
    .row()
    .text('➕ Generate', 'wal:gen')
    .text('📥 Import PK', 'wal:import')
    .row()
    .text('💸 Transfer', 'wal:xfer')
    .text('✏️ Rename', 'wal:rename')
    .row()
    .text('🔑 Reveal PK', 'wal:pk')
    .text('🗑 Delete', 'wal:del')
    .row()
    .text('🔄 Refresh', 'wal:menu');

  const text = lines.join('\n');
  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', reply_markup: kb });
      return;
    } catch {
      /* fall through */
    }
  }
  await ctx.reply(text, { parse_mode: 'Markdown', reply_markup: kb });
}

async function replyWalletSelect(ctx: Context, edit = false): Promise<void> {
  const wallets = listWallets();
  const activeId = getActiveWalletId();
  const kb = new InlineKeyboard();
  for (const w of wallets) {
    const star = w.id === activeId ? '★ ' : '';
    kb.text(`${star}${w.label.slice(0, 28)}`, `wal:use:${w.id}`).row();
  }
  kb.text('← Menu', 'wal:menu');
  const text = 'Select **active** wallet (used for all trades):';
  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', reply_markup: kb });
      return;
    } catch {
      /* fall through */
    }
  }
  await ctx.reply(text, { parse_mode: 'Markdown', reply_markup: kb });
}

/**
 * Telegram legacy Markdown treats _ * ` [ as openers. RPC / vendor error text carries them
 * (eth_call, [args], request bodies) and a single unclosed opener makes Telegram reject the
 * whole message — 400 "can't parse entities" — which is how the /wallet balance table died
 * silently on 2026-10-04. Dynamic text goes through here before it meets a Markdown message.
 */
function mdSafe(s: string): string {
  return s.replace(/[_*`[\]]/g, (c) => `\\${c}`);
}

async function replyActiveBalances(ctx: Context, edit = false): Promise<void> {
  const s = getSession(ctx.from!.id);
  const active = getActiveWallet();
  // Active settings chain first, then the rest
  const chains: SupportedChainId[] = [
    s.chainId,
    ...SUPPORTED_CHAIN_IDS.filter((id) => id !== s.chainId),
  ];
  const lines: string[] = [
    `💰 Balances · **${mdSafe(active.label)}**`,
    `\`${active.address}\``,
  ];

  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(`Fetching balances for ${active.label}…`);
    } catch {
      /* ignore */
    }
  } else {
    await ctx.reply(`Fetching balances for ${active.label}…`);
  }

  for (const chainId of chains) {
    lines.push(`\n${CHAINS[chainId].name} (${chainId})`);
    try {
      const native = await withTimeout(getNativeBalance(chainId), 12_000, 'native');
      const nativeHuman = humanToFloat(native, 18);
      let usdStr = '';
      try {
        const usd = await withTimeout(
          valueUsd(chainId, CHAINS[chainId].wrapped, nativeHuman),
          8_000,
          'native price',
        );
        if (usd > 0) usdStr = ` (~${formatUsd(usd)})`;
      } catch {
        /* price optional */
      }
      lines.push(
        `  ${CHAINS[chainId].nativeSymbol} (native): ${formatUnits(native, 18)}${usdStr}`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'error';
      lines.push(`  ${CHAINS[chainId].nativeSymbol} (native): ${mdSafe(msg).slice(0, 120)}`);
    }
    for (const asset of depositAssets(chainId)) {
      try {
        const bal = await withTimeout(
          getTokenBalance(chainId, asset.address),
          12_000,
          asset.symbol,
        );
        const meta = await withTimeout(
          getTokenMeta(chainId, asset.address),
          12_000,
          `${asset.symbol} meta`,
        );
        const human = humanToFloat(bal, meta.decimals);
        let usdStr = '';
        try {
          const usd = await withTimeout(valueUsd(chainId, asset.address, human), 8_000, 'price');
          if (usd > 0) usdStr = ` (~${formatUsd(usd)})`;
        } catch {
          /* price optional */
        }
        lines.push(`  ${asset.symbol}: ${formatUnits(bal, meta.decimals)}${usdStr}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'error';
        lines.push(`  ${asset.symbol}: ${mdSafe(msg).slice(0, 120)}`);
      }
    }
  }

  const kb = new InlineKeyboard()
    .text('🔄 Refresh', 'wal:balances')
    .text('← Menu', 'wal:menu');
  const text = lines.join('\n');
  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', reply_markup: kb });
      return;
    } catch {
      /* fall through */
    }
  }
  try {
    await ctx.reply(text, { parse_mode: 'Markdown', reply_markup: kb });
  } catch {
    // Any stray Markdown opener anywhere in the text rejects the whole message; the
    // balances are still worth delivering, so resend it unparsed.
    await ctx.reply(text, { reply_markup: kb });
  }
}

async function replyTransferConfirm(
  ctx: Context,
  s: UserSession,
  edit: boolean,
): Promise<void> {
  if (
    !s.transferFromId ||
    !s.transferToId ||
    !s.transferChainId ||
    !s.transferAsset ||
    !s.transferAmount
  ) {
    await ctx.reply('Transfer session incomplete. Start with /wallet → Transfer.');
    return;
  }
  const from = getWalletById(s.transferFromId);
  const to = getWalletById(s.transferToId);
  if (!from || !to) {
    await ctx.reply('Wallet not found. Start with /wallet.');
    return;
  }
  let decimals = 18;
  let symbol = s.transferSymbol ?? CHAINS[s.transferChainId].nativeSymbol;
  if (s.transferAsset !== 'native') {
    try {
      const meta = await getTokenMeta(s.transferChainId, s.transferAsset);
      decimals = meta.decimals;
      symbol = meta.symbol;
    } catch {
      /* keep defaults */
    }
  }
  const text =
    `Confirm transfer\n\n` +
    `Amount: **${formatUnits(s.transferAmount, decimals)} ${symbol}**\n` +
    `Chain: ${CHAINS[s.transferChainId].name}\n` +
    `From: ${from.label} (\`${shortAddress(from.address)}\`)\n` +
    `To: ${to.label} (\`${shortAddress(to.address)}\`)\n\n` +
    `Gas paid by source wallet.`;
  const kb = new InlineKeyboard()
    .text('✅ Send', 'wal:xfer:confirm')
    .text('❌ Cancel', 'wal:xfer:cancel');
  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', reply_markup: kb });
      return;
    } catch {
      /* fall through */
    }
  }
  await ctx.reply(text, { parse_mode: 'Markdown', reply_markup: kb });
}

async function replySettings(ctx: Context, edit = false): Promise<void> {
  const prefs = getUserPrefs(ctx.from!.id);
  syncSessionFromPrefs(ctx.from!.id);

  const depLabel =
    prefs.depositMode === 'wrapped'
      ? CHAINS[prefs.chainId].wrappedSymbol
      : prefs.depositMode === 'stable'
        ? primaryStableSymbol(prefs.chainId)
        : 'Auto';

  const native = CHAINS[prefs.chainId].nativeSymbol;
  const stableName = primaryStableSymbol(prefs.chainId);
  const closeLabel =
    prefs.closeSwapTarget === 'off'
      ? 'OFF'
      : prefs.closeSwapTarget === 'eth'
        ? `→${native} (meme+stable)`
        : `→${stableName} (meme)`;
  const sizeLine = await formatSizeLineWithUsd(prefs);
  const text =
    `⚙️ Settings (all inline · saved)\n\n` +
    `Chain: ${CHAINS[prefs.chainId].name} (${prefs.chainId})\n` +
    `Range width: ${prefs.widthPercent}%\n` +
    `Strategy: ${
      prefs.strategy === 'bidask'
        ? `Bid-Ask (${LADDER_RUNGS} rungs, v4 only)`
        : prefs.strategy === 'dual'
          ? 'Dual-side (1 position, both tokens, v4 only)'
          : 'Spot (1 position)'
    }\n` +
    `  Bid-Ask stacks ${LADDER_RUNGS} positions weighted toward the far edge —\n` +
    `  buys slowly near spot, heavily into a deep flush. v3 pools stay Spot.\n` +
    `  Dual-side = ONE position straddling spot (both tokens). Deposit token is\n` +
    `  split: the under-weighted side is swapped first, then minted in-range\n` +
    `  (v4 ERC20 pools only; cap eksposur meme via CF_DUAL_MAX_MEME_PCT).\n` +
    `  Manual Bid-Ask: ${
      prefs.manualBidAskMode === 'ladderToken'
        ? `${LADDER_RUNGS}-rung single-side token (ask) ladder — auto-swap stable → token`
        : prefs.manualBidAskMode === 'ladder'
          ? `${LADDER_RUNGS}-rung single-side ladder, out-of-range (sisi deposit)`
          : prefs.manualBidAskMode === 'auto'
            ? 'Auto rule-based — Split hanya jika pool likuid & fee/biaya swap rendah, selain itu OOR Ladder'
            : 'in-range split 2 leg (BID token1 + ASK token0, 1 tx)'
    }\n` +
    `Ask range (flip): ${
      prefs.askWidthMode === 'mirror'
        ? `Retrace — sell back up to where the bid opened`
        : `Fixed +${prefs.askWidthPercent}% from here`
    }\n` +
    `  Retrace starts at the bid's floor when price is below it (else at spot) and ends\n` +
    `  at the bid's top: a ${prefs.widthPercent}% bid filled to the bottom becomes a ` +
    `+${(100 / (1 - prefs.widthPercent / 100) - 100).toFixed(0)}% ask,\n` +
    `  a half-filled one becomes just the retrace that is left. Fixed sells a set % above\n` +
    `  here instead, which after a deep fill can top out below your entry.\n` +
    `  Either way it is weighted toward the top: thin into a bounce, heavy into a rip.\n` +
    `Auto-flip: ${prefs.autoFlip ? `ON at ${prefs.autoFlipFillPercent}% filled` : 'OFF (tap 🔁 Flip in /list)'}\n` +
    `Quick-mint: ${prefs.quickMintAuto ? 'AUTO (paste CA = langsung mint)' : 'manual (paste CA = pilih pool)'}\n` +
    `Size: ${sizeLine}\n` +
    `  Real amount in deposit units, or % of balance\n` +
    `  Custom amt: 50 · 50usdg · 0.05weth · $50 · 25%\n` +
    `Deposit: ${depLabel}\n` +
    `Min pool TVL: ${prefs.minTvlUsd === 0 ? 'all' : `$${prefs.minTvlUsd.toLocaleString()}`}\n` +
    `Close auto-swap (GMGN): ${closeLabel}\n` +
    `Close confirm: ${prefs.closeConfirm ? 'ON (ask first)' : 'OFF (instant)'}\n` +
    `Mint ${native}→${stableName}: ${prefs.autoSwapEthToStable ? 'ON' : 'OFF'}\n` +
    `Screener: ${prefs.screenerInterval} · vol≥$${prefs.screenerMinVolumeUsd.toLocaleString()} · KOL≥${prefs.screenerMinKol} · fees≥${prefs.screenerMinTotalFee} · mc $${prefs.screenerMinMcapUsd.toLocaleString()}–${prefs.screenerMaxMcapUsd > 0 ? '$' + prefs.screenerMaxMcapUsd.toLocaleString() : '∞'}\n` +
    `5m alerts: ${prefs.alertEnabled ? 'ON' : 'OFF'} · vol≥$${prefs.alertMinVolumeUsd.toLocaleString()} · KOL≥${prefs.alertMinKol} · fees≥${prefs.alertMinTotalFee} · mc $${prefs.alertMinMcapUsd.toLocaleString()}–${prefs.alertMaxMcapUsd > 0 ? '$' + prefs.alertMaxMcapUsd.toLocaleString() : '∞'} (60s)\n` +
    `TP/SL watcher: ${prefs.tpSlEnabled ? 'ON' : 'OFF'} (experimental)\n` +
    `  defaults: TP +${prefs.tpPercent}% · SL -${prefs.slPercent}%\n` +
    `  SL mode: ${prefs.slAlertOnly ? 'ALERT SAJA (tidak auto-close)' : `auto-close di -${prefs.slPercent}%`}\n` +
    `  enroll: /tp #id  ·  /tp #id 10 15  ·  /tp list\n\n` +
    `Tap to change · paste a CA or /screener · /alerts`;

  const pctPresets = [10, 25, 50, 100] as const;
  const widthPresets = [20, 30, 50] as const;
  const isCustomWidth = !widthPresets.includes(prefs.widthPercent as (typeof widthPresets)[number]);
  const isCustomPct =
    prefs.sizeMode === 'percent' && !pctPresets.includes(prefs.balancePercent as (typeof pctPresets)[number]);
  const isCustomFix =
    (prefs.sizeMode === 'fixed' &&
      !(FIXED_AMOUNT_PRESETS as readonly number[]).includes(prefs.fixedAmountHuman)) ||
    (prefs.sizeMode === 'usd' && prefs.fixedAmountHuman !== 50 && prefs.fixedAmountHuman !== 100);
  const isCustomMinTvl = !(MIN_TVL_PRESETS as readonly number[]).includes(prefs.minTvlUsd);
  const askPresets = [50, 100, 200] as const;
  const isCustomAskWidth = !askPresets.includes(
    prefs.askWidthPercent as (typeof askPresets)[number],
  );
  const customAskWidthLabel = isCustomAskWidth ? `Ask +${prefs.askWidthPercent}%` : 'Ask custom';
  const customWidthLabel = isCustomWidth ? `Custom ${prefs.widthPercent}%` : 'Custom width';
  const fixedUnitLabel =
    prefs.depositMode === 'wrapped'
      ? CHAINS[prefs.chainId].wrappedSymbol
      : prefs.depositMode === 'stable'
        ? stableName
        : '';
  const customAmtLabel = isCustomPct
    ? `Custom ${prefs.balancePercent}%`
    : isCustomFix
      ? prefs.sizeMode === 'usd'
        ? `Custom $${prefs.fixedAmountHuman}`
        : `Custom ${prefs.fixedAmountHuman}${fixedUnitLabel ? ' ' + fixedUnitLabel : ''}`
      : 'Custom amt';
  const customMinTvlLabel = isCustomMinTvl
    ? `TVL $${prefs.minTvlUsd.toLocaleString()}`
    : 'Custom TVL';

  const kb = new InlineKeyboard()
    // Chain
    .text(mark(prefs.chainId === 4663, 'Robinhood'), 'set:chain:4663')
    .text(mark(prefs.chainId === 56, 'BSC'), 'set:chain:56')
    .text(mark(prefs.chainId === 8453, 'Base'), 'set:chain:8453')
    .row()
    // Range width
    .text(mark(prefs.widthPercent === 20, 'Width 20%'), 'set:width:20')
    .text(mark(prefs.widthPercent === 30, 'Width 30%'), 'set:width:30')
    .text(mark(prefs.widthPercent === 50, 'Width 50%'), 'set:width:50')
    .row()
    .text(mark(isCustomWidth, customWidthLabel), 'set:width:custom')
    .row()
    // Liquidity shape
    .text(mark(prefs.strategy === 'spot', 'Spot'), 'set:strategy:spot')
    .text(mark(prefs.strategy === 'bidask', 'Bid-Ask'), 'set:strategy:bidask')
    .text(mark(prefs.strategy === 'dual', 'Dual-side'), 'set:strategy:dual')
    .row()
    // Manual Bid-Ask shape (v4 ERC20 pool)
    .text(mark(prefs.manualBidAskMode === 'split', 'Manual BA: Split'), 'set:manbidask:split')
    .text(mark(prefs.manualBidAskMode === 'ladder', 'Manual BA: OOR Ladder'), 'set:manbidask:ladder')
    .text(
      mark(prefs.manualBidAskMode === 'ladderToken', 'Manual BA: Token + auto-swap'),
      'set:manbidask:ladderToken',
    )
    .row()
    .text(mark(prefs.manualBidAskMode === 'auto', 'Manual BA: Auto'), 'set:manbidask:auto')
    .row()
    // Ask side (flip)
    .text(mark(prefs.askWidthMode === 'mirror', 'Ask: Retrace'), 'set:askmode:mirror')
    .text(mark(prefs.askWidthMode === 'fixed', 'Ask: Fixed %'), 'set:askmode:fixed')
    .row()
    .text(mark(prefs.askWidthPercent === 50, 'Ask +50%'), 'set:askwidth:50')
    .text(mark(prefs.askWidthPercent === 100, 'Ask +100%'), 'set:askwidth:100')
    .text(mark(prefs.askWidthPercent === 200, 'Ask +200%'), 'set:askwidth:200')
    .text(mark(isCustomAskWidth, customAskWidthLabel), 'set:askwidth:custom')
    .row()
    .text(
      prefs.autoFlip ? `✓ Auto-flip ${prefs.autoFlipFillPercent}%` : 'Auto-flip OFF',
      'set:autoflip:toggle',
    )
    .text(mark(prefs.autoFlipFillPercent === 100, 'at 100%'), 'set:autoflip:100')
    .text(mark(prefs.autoFlipFillPercent === 80, 'at 80%'), 'set:autoflip:80')
    .row()
    // Quick-mint otomatis (perilaku paste CA)
    .text(
      prefs.quickMintAuto ? '✓ Quick-mint AUTO' : 'Quick-mint AUTO',
      'set:qmauto:toggle',
    )
    .row()
    // Amount %
    .text(
      mark(prefs.sizeMode === 'percent' && prefs.balancePercent === 10, 'Amt 10%'),
      'set:amt:10',
    )
    .text(
      mark(prefs.sizeMode === 'percent' && prefs.balancePercent === 25, 'Amt 25%'),
      'set:amt:25',
    )
    .text(
      mark(prefs.sizeMode === 'percent' && prefs.balancePercent === 50, 'Amt 50%'),
      'set:amt:50',
    )
    .text(
      mark(prefs.sizeMode === 'percent' && prefs.balancePercent === 100, 'Amt 100%'),
      'set:amt:100',
    )
    .row()
    .text(mark(isCustomPct || isCustomFix, customAmtLabel), 'set:amt:custom')
    .row()
    // Fixed amounts (deposit token units)
    .text(
      mark(prefs.sizeMode === 'fixed' && prefs.fixedAmountHuman === 0.05, 'Fix 0.05'),
      'set:fix:0.05',
    )
    .text(
      mark(prefs.sizeMode === 'fixed' && prefs.fixedAmountHuman === 0.1, 'Fix 0.1'),
      'set:fix:0.1',
    )
    .text(
      mark(prefs.sizeMode === 'fixed' && prefs.fixedAmountHuman === 0.25, 'Fix 0.25'),
      'set:fix:0.25',
    )
    .text(
      mark(prefs.sizeMode === 'fixed' && prefs.fixedAmountHuman === 0.5, 'Fix 0.5'),
      'set:fix:0.5',
    )
    .row()
    .text(
      mark(prefs.sizeMode === 'usd' && prefs.fixedAmountHuman === 50, 'Fix $50'),
      'set:size:usd:50',
    )
    .text(
      mark(prefs.sizeMode === 'usd' && prefs.fixedAmountHuman === 100, 'Fix $100'),
      'set:size:usd:100',
    )
    .row()
    // Deposit mode
    .text(mark(prefs.depositMode === 'auto', 'Dep Auto'), 'set:dep:auto')
    .text(
      mark(prefs.depositMode === 'wrapped', CHAINS[prefs.chainId].wrappedSymbol),
      'set:dep:wrapped',
    )
    .text(mark(prefs.depositMode === 'stable', 'Stable'), 'set:dep:stable')
    .row()
    // Min pool TVL filter
    .text(mark(prefs.minTvlUsd === 0, 'TVL all'), 'set:mintvl:0')
    .text(mark(prefs.minTvlUsd === 500, 'TVL $500'), 'set:mintvl:500')
    .text(mark(prefs.minTvlUsd === 2_000, 'TVL $2k'), 'set:mintvl:2000')
    .row()
    .text(mark(prefs.minTvlUsd === 5_000, 'TVL $5k'), 'set:mintvl:5000')
    .text(mark(prefs.minTvlUsd === 10_000, 'TVL $10k'), 'set:mintvl:10000')
    .text(mark(isCustomMinTvl, customMinTvlLabel), 'set:mintvl:custom')
    .row()
    // Close auto-swap: off | eth | usdg
    .text(mark(prefs.closeSwapTarget === 'off', 'Close OFF'), 'set:close:off')
    .text(mark(prefs.closeSwapTarget === 'eth', `Close→${native}`), 'set:close:eth')
    .text(mark(prefs.closeSwapTarget === 'usdg', `Close→${stableName}`), 'set:close:usdg')
    .row()
    // Close confirmation (anti fat-finger)
    .text(mark(prefs.closeConfirm, 'Confirm close'), 'set:closeconfirm:on')
    .text(mark(!prefs.closeConfirm, 'Instant close'), 'set:closeconfirm:off')
    .row()
    // Mint ETH→stable
    .text(
      mark(prefs.autoSwapEthToStable, `Mint→${stableName}`),
      `set:autoswap:stable:${prefs.autoSwapEthToStable ? 'off' : 'on'}`,
    )
    .row()
    // Experimental TP/SL
    .text(
      mark(prefs.tpSlEnabled, 'TP/SL ON'),
      `set:tpsl:${prefs.tpSlEnabled ? 'off' : 'on'}`,
    )
    .text(`TP +${prefs.tpPercent}%`, 'set:tpsl:tp')
    .text(`SL -${prefs.slPercent}%`, 'set:tpsl:sl')
    .row()
    // SL: tutup otomatis (default) vs peringatan saja — saklar risiko, bukan alpha
    .text(mark(!prefs.slAlertOnly, `SL auto-close -${prefs.slPercent}%`), 'set:slalertonly:off')
    .text(mark(prefs.slAlertOnly, 'SL alert saja'), 'set:slalertonly:on')
    .row()
    .text('📡 Screener', 'scr:run')
    .text('⚙️ Scr filters', 'scr:filters')
    .row()
    .text('🔑 Reveal active PK', 'set:pk')
    .text('👛 Wallets', 'wal:menu')
    .row()
    .text('🔄 Refresh', 'set:refresh')
    .text('✅ Done', 'set:done');

  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
      return;
    } catch {
      /* fall through if message unchanged */
    }
  }
  await ctx.reply(text, { reply_markup: kb });
}

/**
 * Collapse on-chain positions into logical units. A bid-ask ladder becomes one entry whose
 * head is rung 0 — the widest rung, which spans the ladder's whole range, so its formatted
 * range line is already correct for the group.
 */
type PositionGroup = {
  ladderId: string | null;
  head: import('../chain/positions.js').OnChainPosition;
  members: import('../chain/positions.js').OnChainPosition[];
  valueUsd: number;
  unclaimedFeesUsd: number;
  hasFees: boolean;
};

function groupPositions(
  chainId: SupportedChainId,
  positions: import('../chain/positions.js').OnChainPosition[],
): PositionGroup[] {
  const out: PositionGroup[] = [];
  const byLadder = new Map<string, PositionGroup>();

  for (const p of positions) {
    const ladderId = getLadderIdFor(chainId, p.tokenId.toString());
    const fees = p.unclaimedFeesUsd > 0.0001 || p.tokensOwed0 > 0n || p.tokensOwed1 > 0n;
    if (!ladderId) {
      out.push({
        ladderId: null,
        head: p,
        members: [p],
        valueUsd: p.valueUsd,
        unclaimedFeesUsd: p.unclaimedFeesUsd,
        hasFees: fees,
      });
      continue;
    }
    const g = byLadder.get(ladderId);
    if (g) {
      g.members.push(p);
      g.valueUsd += p.valueUsd;
      g.unclaimedFeesUsd += p.unclaimedFeesUsd;
      g.hasFees = g.hasFees || fees;
    } else {
      const entry: PositionGroup = {
        ladderId,
        head: p,
        members: [p],
        valueUsd: p.valueUsd,
        unclaimedFeesUsd: p.unclaimedFeesUsd,
        hasFees: fees,
      };
      byLadder.set(ladderId, entry);
      out.push(entry);
    }
  }

  // Head = rung 0 (widest span), so the group's range renders correctly.
  for (const g of byLadder.values()) {
    const order = new Map(
      listLadderPositions(chainId, g.ladderId!, 'all').map((r, i) => [r.tokenId, i]),
    );
    g.members.sort(
      (a, b) =>
        (order.get(a.tokenId.toString()) ?? 0) - (order.get(b.tokenId.toString()) ?? 0),
    );
    g.head = g.members[0];
  }
  return out;
}

async function handleList(ctx: Context, edit = false): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  const loading = `Loading positions on ${CHAINS[s.chainId].name}…`;

  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(loading);
    } catch {
      /* ignore */
    }
  } else {
    await ctx.reply(loading);
  }

  try {
    const positions = await withTimeout(listPositionsFast(s.chainId), 30_000, 'list');
    if (!positions.length) {
      const empty =
        `No open v3/v4 positions on ${CHAINS[s.chainId].name}.\n` +
        `Paste a CA to mint.`;
      const kbEmpty = new InlineKeyboard().text('🔄 Refresh', 'list:refresh');
      if (edit && ctx.callbackQuery) {
        try {
          await ctx.editMessageText(empty, { reply_markup: kbEmpty });
          return;
        } catch {
          /* fall through */
        }
      }
      await ctx.reply(empty, { reply_markup: kbEmpty });
      return;
    }
    // Format all lines in parallel (price cache is warm after listPositions).
    // formatPositionLine also repriices valueUsd/unclaimedFeesUsd in place, so it must run
    // before the group totals are read.
    const lineByToken = new Map<string, string>();
    await Promise.all(
      positions.map(async (p) => {
        lineByToken.set(p.tokenId.toString(), await formatPositionLine(p));
      }),
    );
    const groups = groupPositions(s.chainId, positions);

    // A ladder's PnL is the sum across its rungs, not rung 0's. Rung 0 spans the whole
    // range at the shallowest depth, so on a half-filled ladder it reads near-flat while
    // the near rungs are deeply underwater. Values are already repriced above, so this
    // runs off the live map rather than refetching.
    const ladderPnlById = new Map<string, Awaited<ReturnType<typeof computeLadderPnl>>>();
    await Promise.all(
      groups
        .filter((g) => g.ladderId)
        .map(async (g) => {
          const ids = g.members.map((m) => m.tokenId.toString());
          const live = new Map(
            g.members.map((m) => [
              m.tokenId.toString(),
              { valueUsd: m.valueUsd, unclaimedFeesUsd: m.unclaimedFeesUsd },
            ]),
          );
          const f = computeLadderFill(s.chainId, g.members, ids);
          const quotePriceUsd = f
            ? ((await getTokenPriceUsd(s.chainId, f.quoteToken)) ?? 0)
            : 0;
          ladderPnlById.set(
            g.ladderId!,
            await computeLadderPnl(
              s.chainId,
              g.ladderId!,
              ids,
              live,
              f
                ? {
                    quoteRemaining: humanToFloat(f.quoteRemaining, f.quoteDecimals),
                    baseAcquired: humanToFloat(f.baseAcquired, f.baseDecimals),
                    quotePriceUsd,
                  }
                : null,
            ),
          );
        }),
    );

    const chunks = await Promise.all(
      groups.map(async (g) => {
        if (!g.ladderId) return lineByToken.get(g.head.tokenId.toString()) ?? '';
        const lp = ladderPnlById.get(g.ladderId);
        // Every number on the head line describes the whole ladder, not rung 0.
        const head = await formatPositionLine(g.head, {
          pnlPctOverride: lp?.pnlPct ?? null,
          valueUsdOverride: g.valueUsd,
          unclaimedUsdOverride: g.unclaimedFeesUsd,
        });
        const lineage = getFlipLineageFor(s.chainId, g.head.tokenId.toString());
        const side = lineage?.side === 'ask' ? '📈 ask' : '📉 bid';
        const gen = lineage && lineage.generation > 0 ? ` · gen ${lineage.generation + 1}` : '';
        const fill = computeLadderFill(
          s.chainId,
          g.members,
          g.members.map((m) => m.tokenId.toString()),
        );
        const isAsk = lineage?.side === 'ask';
        const fillStr = fill
          ? ` · ${(fill.filled * 100).toFixed(0)}% ${isAsk ? 'sold' : 'filled'}`
          : '';
        // Entry vs exit are different quantities — see ladderAvgPriceUsd.
        let entryStr = '';
        if (fill) {
          const [depPx, accPx] = await Promise.all([
            getTokenPriceUsd(s.chainId, fill.quoteToken),
            getTokenPriceUsd(s.chainId, fill.baseToken),
          ]);
          const avg = ladderAvgPriceUsd({
            fill,
            side: isAsk ? 'ask' : 'bid',
            depositPriceUsd: depPx ?? 0,
            acquiredPriceUsd: accPx ?? 0,
          });
          if (avg && avg.usd > 0) entryStr = ` · ${avg.label} ${formatUsd(avg.usd)}`;
        }
        // Value and fees are on the head line now, so the sub-line carries only what is
        // specific to the ladder: shape, fill, and the price it has traded at.
        return (
          `${head}\n` +
          `   🪜 ${side} ladder · ${g.members.length} rungs${gen}${fillStr}${entryStr}`
        );
      }),
    );
    let live = 0;
    let unclaimed = 0;
    const liveByTokenId = new Map<
      string,
      { valueUsd: number; unclaimedFeesUsd: number }
    >();
    for (const p of positions) {
      live += p.valueUsd;
      unclaimed += p.unclaimedFeesUsd;
      liveByTokenId.set(p.tokenId.toString(), {
        valueUsd: p.valueUsd,
        unclaimedFeesUsd: p.unclaimedFeesUsd,
      });
    }
    const header = await portfolioSummary(s.chainId, live, unclaimed, liveByTokenId);
    const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
    const headerPrefix = `${header}\nupdated ${ts}\n\n`;
    const MAX_MSG = 4000; // Telegram limit is 4096
    let msg = headerPrefix;
    let shown = 0;
    for (const c of chunks) {
      const candidate = msg + (shown > 0 ? '\n\n' : '') + c;
      if (candidate.length > MAX_MSG) break;
      msg = candidate;
      shown++;
    }
    if (shown < chunks.length) {
      msg += `\n\n(showing ${shown} of ${chunks.length} positions)`;
    }

    const kb = new InlineKeyboard();
    kb.text('🔄 Refresh', 'list:refresh').row();
    // One row per logical position — a ladder gets a single Claim/Close pair keyed on its
    // head rung, and the handlers fan out to the rest. Dua gate:
    //  1) group cap di atas copy_farm.maxOpenCopies — alasan sama dgn /close
    //     (CLOSE_MENU_MAX=50) — kalau tidak, posisi ekor tak bisa dikontrol dari menu
    //     (senyap: tanpa tombol, tanpa error);
    //  2) batas keras Telegram 100 tombol inline per pesan — satu grup bisa menambah
    //     3 tombol (Claim/Flip/Close), jadi hitung budget, berhenti sebelum over.
    const LIST_MENU_MAX = 50;
    const TG_BUTTON_LIMIT = 100;
    let kbButtons = 1; // tombol refresh
    let listShown = 0;
    for (const g of groups.slice(0, LIST_MENU_MAX)) {
      const p = g.head;
      const ver = p.protocol === 'v4' ? 'v4' : 'v3';
      const dCode = dexCode(p.dex);
      const lineage = g.ladderId ? getFlipLineageFor(s.chainId, p.tokenId.toString()) : null;
      const fill = g.ladderId
        ? computeLadderFill(
            s.chainId,
            g.members,
            g.members.map((m) => m.tokenId.toString()),
          )
        : null;
      // Flip is only meaningful for a v4 bid ladder that has actually bought something.
      // An ask ladder has nothing left to flip into — it is already the exit.
      const canFlip = Boolean(
        g.ladderId && ver === 'v4' && lineage?.side !== 'ask' && fill && fill.baseAcquired > 0n,
      );
      const est = 1 + (g.hasFees ? 1 : 0) + (canFlip ? 1 : 0);
      if (kbButtons + est > TG_BUTTON_LIMIT) break;
      const name =
        !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(p.symbol0.toUpperCase())
          ? p.symbol0
          : !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(p.symbol1.toUpperCase())
            ? p.symbol1
            : `#${p.tokenId}`;
      const venue =
        p.protocol === 'v4' ? 'v4' : p.dex === 'pancakeswap' ? 'PCS' : 'UNI';
      const tag = g.ladderId ? `🪜${g.members.length}` : `#${p.tokenId}`;
      if (g.hasFees) {
        kb.text(`💰 Claim ${name} ${tag}`, `claim:${ver}:${dCode}:${p.tokenId}`);
      }
      if (canFlip && fill) {
        kb.text(
          `🔁 Flip ${name} (${(fill.filled * 100).toFixed(0)}%)`,
          `flip:${ver}:${dCode}:${p.tokenId}`,
        );
      }
      kb.text(`🗑 Close ${name} ${tag} [${venue}]`, `close:${ver}:${dCode}:${p.tokenId}`).row();
      kbButtons += est;
      listShown++;
    }
    if (listShown < groups.length) {
      msg += `\n\n(+${groups.length - listShown} posisi lagi — pakai /close <id>)`;
    }

    const opts = {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    };

    if (edit && ctx.callbackQuery) {
      try {
        await ctx.editMessageText(msg, opts);
        return;
      } catch (e) {
        // Telegram errors if content identical — still ok
        const m = e instanceof Error ? e.message : String(e);
        if (/message is not modified/i.test(m)) return;
        /* fall through to reply */
      }
    }
    await ctx.reply(msg, opts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (edit && ctx.callbackQuery) {
      try {
        await ctx.editMessageText(`List failed: ${msg}`);
        return;
      } catch {
        /* fall through */
      }
    }
    await ctx.reply(`List failed: ${msg}`);
  }
}

async function handleTokens(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  await ctx.reply(
    `Scanning non-${CHAINS[s.chainId].nativeSymbol}/WETH/stable tokens on ${CHAINS[s.chainId].name}…`,
  );
  try {
    const { listNonCoreTokens, formatTokenLine } = await import('../chain/tokenBalances.js');
    const tokens = await listNonCoreTokens(s.chainId);
    if (!tokens.length) {
      await ctx.reply(
        `No extra ERC-20 balances found (or RPC can't enumerate tokens).\n` +
          `Alchemy RPC is required for discovery. Core: native/WETH/stables hidden.`,
      );
      return;
    }
    s.walletTokens = tokens.map((t) => ({ address: t.address, symbol: t.symbol }));
    const lines = tokens.map((t, i) => formatTokenLine(t, i));
    let msg = `Tokens (${CHAINS[s.chainId].name}) — tap Swap → ${CHAINS[s.chainId].nativeSymbol}\n\n` + lines.join('\n\n');
    if (msg.length > 3500) msg = msg.slice(0, 3490) + '\n…';

    const kb = new InlineKeyboard();
    for (let i = 0; i < Math.min(tokens.length, 20); i++) {
      const t = tokens[i]!;
      // Address in callback — survives restarts; no "stale list" from index
      kb.text(`🔄 Swap ${t.symbol}`, `swap:${t.address}`).row();
    }
    await ctx.reply(msg, { reply_markup: kb, link_preview_options: { is_disabled: true } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`Tokens failed: ${msg}`);
  }
}

async function handlePnl(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  try {
    let live = 0;
    let unclaimed = 0;
    const liveByTokenId = new Map<
      string,
      { valueUsd: number; unclaimedFeesUsd: number }
    >();
    const positions = await listPositionsFast(s.chainId);
    // format once to correct valueUsd via price fix path
    for (const p of positions) {
      await formatPositionLine(p);
      live += p.valueUsd;
      unclaimed += p.unclaimedFeesUsd;
      liveByTokenId.set(p.tokenId.toString(), {
        valueUsd: p.valueUsd,
        unclaimedFeesUsd: p.unclaimedFeesUsd,
      });
    }
    await ctx.reply(await portfolioSummary(s.chainId, live, unclaimed, liveByTokenId));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`PnL failed: ${msg}`);
  }
}

/**
 * /tp list
 * /tp #id
 * /tp #id 10 15
 * /tp #id off
 */
async function handleTp(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  const prefs = getUserPrefs(ctx.from!.id);
  const raw =
    (typeof ctx.match === 'string' ? ctx.match : '') ||
    (ctx.message && 'text' in ctx.message ? ctx.message.text : '') ||
    '';
  const args = raw
    .replace(/^\/tp(?:@\w+)?\s*/i, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (!args.length || args[0] === 'help') {
    await ctx.reply(
      `Experimental TP/SL\n\n` +
        `1. /settings → turn **TP/SL ON** · set default TP% / SL%\n` +
        `2. \`/tp #id\` — enroll position (uses defaults TP +${prefs.tpPercent}% / SL -${prefs.slPercent}%)\n` +
        `3. \`/tp #id 10 15\` — enroll with custom TP +10% / SL -15%\n` +
        `4. \`/tp #id off\` — unenroll\n` +
        `5. \`/tp list\` — enrolled positions\n\n` +
        `Watcher: every 30s · on trigger waits 5s · if PnL still past level → auto-close.\n` +
        `Global watcher: ${prefs.tpSlEnabled ? 'ON' : 'OFF'}`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  if (args[0]!.toLowerCase() === 'list') {
    const enrolled = listTpSlEnrolledPositions();
    if (!enrolled.length) {
      await ctx.reply('No positions enrolled. Use `/tp #id` after mint.', {
        parse_mode: 'Markdown',
      });
      return;
    }
    // Ladders enroll and trigger as one unit, so list them as one row.
    const seen = new Set<string>();
    const units = enrolled.filter((p) => {
      const key = `${p.chainId}:${p.ladderId ?? p.tokenId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const lines = units.map((p) => {
      const tp = p.tpPercent ?? prefs.tpPercent;
      const sl = p.slPercent ?? prefs.slPercent;
      const rungs = p.ladderId
        ? listLadderPositions(p.chainId as SupportedChainId, p.ladderId, 'open').length
        : 1;
      const tag = rungs > 1 ? `#${p.tokenId} 🪜×${rungs}` : `#${p.tokenId}`;
      return (
        `${tag} [${p.protocol}] ${p.label ?? ''} · chain ${p.chainId}\n` +
        `  TP +${tp}% · SL -${sl}%`
      );
    });
    await ctx.reply(
      `Enrolled TP/SL (${units.length})\nWatcher global: ${prefs.tpSlEnabled ? 'ON' : 'OFF'}\n\n` +
        lines.join('\n\n'),
    );
    return;
  }

  const idMatch = args[0]!.match(/^#?(\d+)$/);
  if (!idMatch) {
    await ctx.reply('Usage: `/tp #id` · `/tp #id 10 15` · `/tp #id off` · `/tp list`', {
      parse_mode: 'Markdown',
    });
    return;
  }
  const tokenId = idMatch[1]!;

  if (args[1]?.toLowerCase() === 'off') {
    const row = setPositionTpSl(s.chainId, tokenId, { enabled: false });
    if (!row) {
      await ctx.reply(
        `Position #${tokenId} not in ledger on ${CHAINS[s.chainId].name}. Mint via bot first or check chain.`,
      );
      return;
    }
    await ctx.reply(`TP/SL **off** for #${tokenId}.`, { parse_mode: 'Markdown' });
    return;
  }

  let tpPct: number | null | undefined = undefined;
  let slPct: number | null | undefined = undefined;
  if (args[1] != null && args[2] != null) {
    const tp = Number(args[1].replace(/%/g, ''));
    const sl = Number(args[2].replace(/%/g, '').replace(/^-/, ''));
    if (!Number.isFinite(tp) || tp <= 0 || tp > 500 || !Number.isFinite(sl) || sl <= 0 || sl > 500) {
      await ctx.reply('TP and SL must be numbers 0–500 (e.g. `/tp #123 10 15`).', {
        parse_mode: 'Markdown',
      });
      return;
    }
    tpPct = Math.round(tp * 100) / 100;
    slPct = Math.round(sl * 100) / 100;
  } else if (args[1] != null && args[2] == null) {
    await ctx.reply('Provide both TP and SL, e.g. `/tp #123 10 15`, or just `/tp #123`.', {
      parse_mode: 'Markdown',
    });
    return;
  }

  // Prefer tracked position on current chain; else any
  const tracked =
    getTrackedPosition(tokenId, s.chainId) ?? getTrackedPosition(tokenId);
  if (!tracked) {
    await ctx.reply(
      `No tracked position #${tokenId}.\nMint through the bot so it is in the ledger, then /tp again.`,
    );
    return;
  }
  if (tracked.status !== 'open') {
    await ctx.reply(`#${tokenId} is marked closed in the ledger — reopen/mint first.`);
    return;
  }

  const row = setPositionTpSl(tracked.chainId as SupportedChainId, tokenId, {
    enabled: true,
    tpPercent: tpPct === undefined ? null : tpPct,
    slPercent: slPct === undefined ? null : slPct,
  });
  if (!row) {
    await ctx.reply(`Failed to enroll #${tokenId}.`);
    return;
  }

  const tp = row.tpPercent ?? prefs.tpPercent;
  const sl = row.slPercent ?? prefs.slPercent;
  const warn = prefs.tpSlEnabled
    ? ''
    : `\n\n⚠️ Global watcher is **OFF** — turn on **TP/SL** in /settings or nothing will fire.`;

  await ctx.reply(
    `🎯 TP/SL enrolled for **${row.label ?? 'LP'} #${tokenId}** [${row.protocol}]\n` +
      `TP +${tp}% · SL -${sl}%\n` +
      `Poll 30s · confirm 5s before close.${warn}`,
    { parse_mode: 'Markdown' },
  );
}

/** /generate #75386 — shareable PnL card image from ledger (+ live mark if open). */
async function handleGenerate(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  const raw =
    (typeof ctx.match === 'string' ? ctx.match : '') ||
    (ctx.message && 'text' in ctx.message ? ctx.message.text : '') ||
    '';
  const m = raw.match(/#?(\d{1,20})/);
  if (!m) {
    await ctx.reply(
      'Usage: `/generate #75386`\n' +
        'Position id from /history or /list.',
      { parse_mode: 'Markdown' },
    );
    return;
  }
  const tokenId = m[1]!;
  const pos = getTrackedPosition(tokenId, s.chainId) ?? getTrackedPosition(tokenId);
  if (!pos) {
    await ctx.reply(
      `No tracked position \`#${tokenId}\` in the ledger.\n` +
        `Mint/close through the bot first, or check /history.`,
      { parse_mode: 'Markdown' },
    );
    return;
  }

  const statusMsg = await ctx.reply(`Generating card for #${tokenId}…`);
  try {
    let live: { valueUsd: number; unclaimedFeesUsd: number } | null = null;
    if (pos.status === 'open') {
      try {
        const chainId = pos.chainId as SupportedChainId;
        const opens = await listPositionsFast(chainId);
        const hit = opens.find((p) => p.tokenId.toString() === pos.tokenId);
        if (hit) {
          await formatPositionLine(hit);
          live = { valueUsd: hit.valueUsd, unclaimedFeesUsd: hit.unclaimedFeesUsd };
        }
      } catch (e) {
        console.warn('[generate] live mark failed', e);
      }

      // Fallback: direct position query when listPositions misses it (e.g. v4)
      if (!live) {
        try {
          const chainId = pos.chainId as SupportedChainId;
          if (pos.protocol === 'v4') {
            const { getV4Position } = await import('../chain/v4.js');
            const p = await getV4Position(chainId, BigInt(pos.tokenId));
            if (p) {
              await formatPositionLine(p);
              live = { valueUsd: p.valueUsd, unclaimedFeesUsd: p.unclaimedFeesUsd };
            }
          } else {
            const { getPosition } = await import('../chain/positions.js');
            const p = await getPosition(chainId, BigInt(pos.tokenId));
            if (p) {
              await formatPositionLine(p);
              live = { valueUsd: p.valueUsd, unclaimedFeesUsd: p.unclaimedFeesUsd };
            }
          }
        } catch (e) {
          console.warn('[generate] direct position fallback failed', e);
        }

        // If still not found, position was closed/transferred outside the bot
        // Auto-close it in the ledger so it won't show as -100%
        if (!live) {
          console.warn(`[generate] #${tokenId} not found on-chain, auto-marking closed`);
          markClosed(pos.chainId as SupportedChainId, pos.tokenId);
          pos.status = 'closed';
        }
      }
    }

    // A ladder renders as one card: PnL summed across rungs, range widened to the full
    // span. Rung 0 alone would show ~40% of the deposit over the right range.
    const chainId = pos.chainId as SupportedChainId;
    const siblings = pos.ladderId
      ? listLadderPositions(chainId, pos.ladderId, 'all')
      : [pos];

    let pnl = await computePositionPnl(
      chainId,
      pos.tokenId,
      live ?? (pos.status === 'closed' ? { valueUsd: 0, unclaimedFeesUsd: 0 } : null),
    );
    let cardPos = pos;

    if (siblings.length > 1) {
      const opens = await listPositionsFast(chainId).catch(() => []);
      const liveBy = new Map<string, { valueUsd: number; unclaimedFeesUsd: number }>();
      for (const o of opens) {
        await formatPositionLine(o);
        liveBy.set(o.tokenId.toString(), {
          valueUsd: o.valueUsd,
          unclaimedFeesUsd: o.unclaimedFeesUsd,
        });
      }
      const parts = await Promise.all(
        siblings.map((r) =>
          computePositionPnl(
            chainId,
            r.tokenId,
            liveBy.get(r.tokenId) ??
              (r.status === 'closed' ? { valueUsd: 0, unclaimedFeesUsd: 0 } : null),
          ),
        ),
      );
      const add = (pick: (x: typeof parts[number]) => number) =>
        parts.reduce((a, x) => a + pick(x), 0);
      const depositsUsd = add((x) => x.depositsUsd);
      const pnlUsd = add((x) => x.pnlUsd);
      pnl = {
        tokenId: pos.tokenId,
        depositsUsd,
        withdrawalsUsd: add((x) => x.withdrawalsUsd),
        feesClaimedUsd: add((x) => x.feesClaimedUsd),
        currentValueUsd: add((x) => x.currentValueUsd),
        unclaimedFeesUsd: add((x) => x.unclaimedFeesUsd),
        pnlUsd,
        pnlPct: depositsUsd > 1e-6 ? (pnlUsd / depositsUsd) * 100 : null,
      };
      const lowers = siblings.map((r) => r.tickLower).filter((t): t is number => t != null);
      const uppers = siblings.map((r) => r.tickUpper).filter((t): t is number => t != null);
      cardPos = {
        ...pos,
        tickLower: lowers.length ? Math.min(...lowers) : pos.tickLower,
        tickUpper: uppers.length ? Math.max(...uppers) : pos.tickUpper,
      };
    }

    const png = await renderPnlCard({ pos: cardPos, pnl });
    const caption =
      `${pos.label ?? 'LP'} ${siblings.length > 1 ? `🪜×${siblings.length}` : `#${pos.tokenId}`} · ${pos.protocol.toUpperCase()}\n` +
      `${pnl.pnlUsd >= 0 ? '+' : ''}${formatUsd(pnl.pnlUsd)}` +
      (pnl.pnlPct != null
        ? ` (${pnl.pnlPct >= 0 ? '+' : ''}${pnl.pnlPct.toFixed(2)}%)`
        : '');

    await ctx.replyWithPhoto(new InputFile(png, `pnl-${tokenId}.png`), {
      caption,
    });
    try {
      await ctx.api.deleteMessage(statusMsg.chat.id, statusMsg.message_id);
    } catch {
      /* ignore */
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[generate]', msg);
    try {
      await ctx.api.editMessageText(
        statusMsg.chat.id,
        statusMsg.message_id,
        `Card failed:\n${msg.slice(0, 400)}`,
      );
    } catch {
      await ctx.reply(`Card failed:\n${msg.slice(0, 400)}`);
    }
  }
}

/** Closed + open per-position PnL from local ledger DB (compact, max 20). */
async function handleHistory(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  try {
    // Best-effort live marks for open rows
    const liveByTokenId = new Map<
      string,
      { valueUsd: number; unclaimedFeesUsd: number }
    >();
    try {
      const live = await withTimeout(listPositionsFast(s.chainId), 20_000, 'history live');
      for (const p of live) {
        await formatPositionLine(p);
        liveByTokenId.set(p.tokenId.toString(), {
          valueUsd: p.valueUsd,
          unclaimedFeesUsd: p.unclaimedFeesUsd,
        });
      }
    } catch (e) {
      console.warn('[history] live positions unavailable', e);
    }

    // Fallback: direct query for v4 positions missed by listPositions
    const trackedOpen = listTrackedPositions(s.chainId, 'open');
    for (const t of trackedOpen) {
      if (liveByTokenId.has(t.tokenId)) continue;
      try {
        if (t.protocol === 'v4') {
          const { getV4Position } = await import('../chain/v4.js');
          const p = await getV4Position(s.chainId, BigInt(t.tokenId));
          if (p) {
            await formatPositionLine(p);
            liveByTokenId.set(t.tokenId, {
              valueUsd: p.valueUsd,
              unclaimedFeesUsd: p.unclaimedFeesUsd,
            });
          }
        } else {
          const { getPosition } = await import('../chain/positions.js');
          const p = await getPosition(s.chainId, BigInt(t.tokenId));
          if (p) {
            await formatPositionLine(p);
            liveByTokenId.set(t.tokenId, {
              valueUsd: p.valueUsd,
              unclaimedFeesUsd: p.unclaimedFeesUsd,
            });
          }
        }
      } catch {
        /* skip */
      }
    }

    const msg = await buildPositionHistory({
      chainId: s.chainId,
      liveByTokenId,
      limit: 20,
    });
    await ctx.reply(msg);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`History failed: ${msg}`);
  }
}

async function handleCloseMenu(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  try {
    let positions: Awaited<ReturnType<typeof listPositionsFast>>;
    try {
      positions = await withTimeout(listPositionsFast(s.chainId), 25_000, 'close-menu list');
    } catch (e) {
      // RPC 4663 lambat / kuota hop habis → operator JANGAN ditinggal tanpa jalan keluar:
      // render daftar dari state lokal (DB, tanpa jaringan) + link exit manual.
      const why = e instanceof Error ? e.message : String(e);
      const tracked = listTrackedPositions(s.chainId, 'open').slice(0, 50);
      if (!tracked.length) {
        await ctx.reply(
          `⚠️ RPC 4663 lambat (${why}) & state lokal kosong.\nPakai /close <id> atau ulangi sebentar lagi.`,
        );
        return;
      }
      const shortName = (t: { label: string | null; token0: string; token1: string }): string => {
        const raw = (t.label ?? '').trim();
        // label copy-farm = blok analisis panjang ("… AUM ($5.00k) … GMGN — $TICKER · …");
        // ambil ticker asli: wajib diawali HURUF supaya "$5.00k"/"$4.4M" tidak ikut tertangkap.
        const sym = /\$([A-Za-z][A-Za-z0-9]{1,14})/.exec(raw)?.[1];
        if (sym) return sym;
        const first = raw.split(/[\n—\-]/)[0]!.trim();
        if (first && first.length <= 16) return first;
        return `${t.token0.slice(0, 6)}…/${t.token1.slice(0, 6)}…`;
      };
      const lines = tracked.slice(0, 30).map((t) => {
        const tag = t.ladderId ? '🪜 ladder' : `#${t.tokenId}`;
        const name = escapeHtmlBot(shortName(t));
        return `${tag} ${name} [${t.protocol}] — ${positionAnchor(s.chainId, t.tokenId, t.protocol, t.dex ?? 'uniswap')}`;
      });
      const rest = tracked.length > 30 ? tracked.length - 30 : 0;
      await ctx.reply(
        [
          `⚠️ RPC 4663 lambat (${escapeHtmlBot(why)}) — daftar dari state lokal:`,
          `${tracked.length} posisi open · tombol tak tersedia${rest ? ` · +${rest} lagi (pakai /close &lt;id&gt;)` : ''}`,
          `Tutup langsung: <code>/close &lt;id&gt;</code> atau lewat link di bawah.`,
          '',
          ...lines,
        ].join('\n'),
        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
      );
      return;
    }
    if (!positions.length) {
      await ctx.reply('No open positions to close.');
      return;
    }
    s.step = 'pick_close';
    s.closeTokenIds = positions.map((p) => p.tokenId.toString());
    const groups = groupPositions(s.chainId, positions);
    // Cap must stay above copy_farm.maxOpenCopies, otherwise the tail positions are
    // unreachable from the menu (silent: no button, no error). 50 > 23 by design.
    const CLOSE_MENU_MAX = 50;
    const shown = groups.slice(0, CLOSE_MENU_MAX);
    const kb = new InlineKeyboard();
    for (const g of shown) {
      const p = g.head;
      const ver = p.protocol === 'v4' ? 'v4' : 'v3';
      const dCode = dexCode(p.dex);
      const venue =
        p.protocol === 'v4' ? 'v4' : p.dex === 'pancakeswap' ? 'PCS' : 'UNI';
      const tag = g.ladderId ? `🪜 ladder ×${g.members.length}` : `#${p.tokenId}`;
      kb.text(
        `${tag} [${venue}] ${p.symbol0}/${p.symbol1} $${g.valueUsd.toFixed(0)}`,
        `close:${ver}:${dCode}:${p.tokenId}`,
      );
      kb.row();
    }
    const hidden = groups.length - shown.length;
    // Manual exit link per position, straight in the menu: no extra confirm step and no
    // dependency on the bot's close path (operator can always exit by hand).
    const manualLines = shown.map((g) => {
      const p = g.head;
      const tag = g.ladderId ? `🪜 ladder ×${g.members.length}` : `#${p.tokenId}`;
      return `${tag} ${escapeHtmlBot(p.symbol0)}/${escapeHtmlBot(p.symbol1)} — ${positionAnchor(s.chainId, p.tokenId, p.protocol, p.dex ?? 'uniswap')}`;
    });
    await ctx.reply(
      [
        hidden > 0
          ? `Select position to fully close: (${shown.length}/${groups.length} shown — the rest via <code>/close &lt;id&gt;</code>)`
          : 'Select position to fully close:',
        ...manualLines,
      ].join('\n'),
      {
        reply_markup: kb,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`Close menu failed: ${msg}`);
  }
}

/** Parse "all" | human number → raw wei, capped at maxAvailable. */
function parseWrapArg(arg: string, maxAvailable: bigint): bigint | null {
  const t = arg.trim().toLowerCase();
  if (t === 'all' || t === 'max' || t === '100%') return maxAvailable;
  const n = Number(t.replace(/,/g, '.').replace(/[^\d.eE+-]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const raw = humanToRaw(n, 18);
  return raw > maxAvailable ? maxAvailable : raw;
}

async function executeWrap(
  ctx: Context,
  chainId: SupportedChainId,
  amount: bigint,
  editProgress = false,
): Promise<void> {
  const c = CHAINS[chainId];
  const msg =
    `⏳ Wrapping ${formatUnits(amount, 18)} ${c.nativeSymbol} → ${c.wrappedSymbol}…`;
  if (editProgress) {
    try {
      await ctx.editMessageText(msg);
    } catch {
      await ctx.reply(msg);
    }
  } else {
    await ctx.reply(msg);
  }
  const r = await wrapNative(chainId, amount);
  clearWrapSession(getSession(ctx.from!.id));
  await ctx.reply(
    `✅ Wrapped ${formatUnits(r.amount, 18)} ${c.nativeSymbol} → ${c.wrappedSymbol}\n` +
      `tx: ${txUrl(chainId, r.hash)}`,
    { link_preview_options: { is_disabled: true } },
  );
}

async function executeUnwrap(
  ctx: Context,
  chainId: SupportedChainId,
  amount: bigint,
  editProgress = false,
): Promise<void> {
  const c = CHAINS[chainId];
  const msg =
    `⏳ Unwrapping ${formatUnits(amount, 18)} ${c.wrappedSymbol} → ${c.nativeSymbol}…`;
  if (editProgress) {
    try {
      await ctx.editMessageText(msg);
    } catch {
      await ctx.reply(msg);
    }
  } else {
    await ctx.reply(msg);
  }
  const r = await unwrapNative(chainId, amount);
  clearWrapSession(getSession(ctx.from!.id));
  await ctx.reply(
    `✅ Unwrapped ${formatUnits(r.amount, 18)} ${c.wrappedSymbol} → ${c.nativeSymbol}\n` +
      `tx: ${txUrl(chainId, r.hash)}`,
    { link_preview_options: { is_disabled: true } },
  );
}

// ── Screener + mint helpers ────────────────────────────────────────────────

function escapeHtmlBot(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Rows per page in the rich-message table (keep message snappy on mobile). */
const SCREENER_PAGE_SIZE = 8;

/**
 * Shared CA → pool picker path used by paste-CA and /screener 🚀 Mint.
 */
async function startMintFromCa(
  ctx: Context,
  s: UserSession,
  ca: Address,
): Promise<void> {
  const prefs = getUserPrefs(ctx.from!.id);
  await ctx.reply(
    `Fetching Uniswap${s.chainId === 56 ? '/PancakeSwap' : ''} v3/v4 pools on ${CHAINS[s.chainId].name}…\n` +
      `(width ${s.widthPercent}% · size ${formatSizePref(s)} · deposit ${s.depositMode}` +
      ` · min TVL $${prefs.minTvlUsd.toLocaleString()})`,
  );
  const pools = await listPoolsForToken(s.chainId, ca, prefs.minTvlUsd);
  s.tokenCa = ca;
  if (!pools.length) {
    const quote = primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
    const kb = new InlineKeyboard()
      .text('🆕 Create v4 pool + mint', 'createv4:preview')
      .row()
      .text('❌ Cancel', 'createv4:cancel');
    s.createV4Meme = ca;
    s.createV4Quote = quote;
    s.step = 'confirm_create_v4';
    await ctx.reply(
      `No Uniswap${s.chainId === 56 ? '/PancakeSwap' : ''} pools with TVL ≥ $${prefs.minTvlUsd.toLocaleString()} ` +
        `on ${CHAINS[s.chainId].name}.\n\n` +
        `You can <b>create a Uniswap v4 pool</b> (1% fee) initialized <b>1% below</b> DexScreener market, ` +
        `then mint single-sided LP with your deposit settings.`,
      { reply_markup: kb, parse_mode: 'HTML' },
    );
    return;
  }
  s.pools = pools.slice(0, 20);
  s.selectedPool = undefined;
  s.depositToken = undefined;
  s.depositSymbol = undefined;
  s.depositUserPicked = false;
  s.createV4Meme = undefined;
  s.step = 'pick_pool';
  const kb = new InlineKeyboard();
  s.pools.forEach((p, i) => {
    const tvl =
      p.tvlUsd >= 1000 ? `$${(p.tvlUsd / 1000).toFixed(1)}k` : `$${p.tvlUsd.toFixed(0)}`;
    const ver =
      p.protocol === 'v4' ? 'v4' : p.dex === 'pancakeswap' ? 'PCS' : 'UNI';
    kb.text(
      `${i + 1}. [${ver}] ${p.otherSymbol} ${((p.fee ?? 0) / 10000).toFixed(2)}% · ${tvl}`,
      `pool:${i}`,
    ).row();
  });
  kb.text('🆕 Create new v4 pool…', 'createv4:preview').row();
  s.createV4Meme = ca;
  s.createV4Quote = primaryStableAddress(s.chainId) ?? CHAINS[s.chainId].wrapped;
  await ctx.reply(`Found ${s.pools.length} pool(s). Pick one (or create v4):`, {
    reply_markup: kb,
  });
}

/** Send or edit a Telegram Rich Message (tables, headings, details). */
async function sendOrEditRich(
  ctx: Context,
  html: string,
  kb: InlineKeyboard,
  edit: boolean,
): Promise<void> {
  const rich = { html, skip_entity_detection: true as const };
  if (edit && ctx.callbackQuery) {
    try {
      // grammY: pass InputRichMessage as first arg → rich_message path
      await ctx.editMessageText(rich, { reply_markup: kb });
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Can't convert plain text ↔ rich in place, or content unchanged
      if (!/message is not modified/i.test(msg)) {
        console.warn('[screener rich edit]', msg.slice(0, 200));
      }
      // Fall through to a fresh rich message
    }
  }
  try {
    await ctx.replyWithRichMessage(rich, { reply_markup: kb });
  } catch (e) {
    // Older clients / API edge: degrade to plain HTML text
    const msg = e instanceof Error ? e.message : String(e);
    console.warn('[screener rich send fallback]', msg.slice(0, 240));
    const plain = html
      .replace(/<\/?(h[1-6]|p|blockquote|footer|hr|table|tr|td|th|caption|details|summary|ol|ul|li)[^>]*>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 4000);
    await ctx.reply(plain || 'Screener (rich message unsupported on this client).', {
      reply_markup: kb,
    });
  }
}

// ── /apr — Krystal LP top APR (chain 4663 Robinhood) ─────────────────────
type AprMode = 'top' | 'free' | 'hook' | 'new';
/** Ambil lebih banyak dari yang ditampilkan supaya deteksi "pool baru" lebih luas. */
const APR_FETCH_LIMIT = 100;
const APR_VIEW_ROWS = 20;

async function replyApr(
  ctx: Context,
  mode: AprMode,
  edit: boolean,
  force = false,
): Promise<void> {
  const {
    fetchKrystalTopPools,
    applyKrystalFilter,
    formatKrystalRichHtml,
    aprSnapshotPath,
    readAprSnapshot,
    writeAprSnapshot,
    krystalSummaryLine,
  } = await import('./krystalPools.js');

  const s = getSession(ctx.from!.id);
  const chainId = s.chainId;
  const chainName = CHAINS[chainId]?.name ?? `chain ${chainId}`;

  const status = edit ? null : await ctx.reply(`📡 Ambil pool Krystal (chain ${chainId} ${chainName})…`);

  try {
    const { pools, raw, ms, cached } = await fetchKrystalTopPools(APR_FETCH_LIMIT, { force, chainId });

    const snap = readAprSnapshot(aprSnapshotPath(chainId));
    const newSet = new Set(pools.filter((p) => !(p.pool in snap)).map((p) => p.pool));
    // Baseline snapshot = view "top"/"new" saja; view filter tidak menimpa baseline.
    if (mode === 'top' || mode === 'new') writeAprSnapshot(pools, aprSnapshotPath(chainId), chainId);

    let view = pools;
    let title = `💧 ${chainName} LP · top APR`;
    if (mode === 'free') {
      view = applyKrystalFilter(pools, { freeOnly: true, minTvl: 5000 });
      title = `🟢 ${chainName} LP · LP bebas (hooks 0x0)`;
    } else if (mode === 'hook') {
      view = applyKrystalFilter(pools, { hookOnly: true });
      title = `🔴 ${chainName} LP · permissioned (ada hook)`;
    } else if (mode === 'new') {
      view = pools.filter((p) => newSet.has(p.pool));
      title = `🆕 ${chainName} LP · pool baru`;
    }

    const subtitle =
      `${krystalSummaryLine(view)} · ${cached ? 'cache' : 'live'} ${ms}ms · scan ${raw} by APR` +
      (mode === 'free' ? ' · filter TVL ≥ $5k' : '');

    const html = formatKrystalRichHtml(view, {
      title,
      subtitle,
      newPools: mode === 'top' ? newSet : undefined,
      limit: APR_VIEW_ROWS,
      chainId,
    });
    // 🆕 Pool <3 hari belum terindeks Krystal → blok estimasi DexScreener dari kandidat
    // screener GMGN (sumber kandidat meme yang sudah ada di session). Fail-open, max 5.
    let htmlNew = '';
    try {
      const { estimateNewPoolApr, newPoolAprLine } = await import('./newPoolApr.js');
      const cands = (s.screenerTokens ?? [])
        .slice(0, 12)
        .map((t) => String(t.address))
        .filter((a) => /^0x[a-fA-F0-9]{40}$/.test(a));
      const allEsts = await Promise.all(cands.map((ca) => estimateNewPoolApr(chainId, ca)));
      const ests = allEsts.flatMap((x) =>
        x != null && x.ageDays < 3 && x.liqUsd >= 1_000 ? [x] : [],
      );
      ests.sort((a, b) => b.volTvlRatio - a.volTvlRatio);
      if (ests.length) {
        htmlNew =
          `<h3>🧮 Estimasi pool &lt;3 hari (belum terindeks Krystal)</h3>` +
          ests
            .slice(0, 5)
            .map((est) => `<p>${newPoolAprLine(est)}</p>`)
            .join('') +
          `<p><i>APR = rentang estimasi dari vol24/TVL × fee — bukan terukur. Selalu cek risiko.</i></p>`;
      }
    } catch {
      /* estimasi opsional — gagal = tidak menampilkan blok */
    }

    const kb = new InlineKeyboard()
      .text('🔄 Refresh', 'apr:refresh')
      .text('🟢 LP bebas', 'apr:free')
      .text('🔴 Hook', 'apr:hook')
      .row()
      .text('🆕 Pool baru', 'apr:new')
      .text('📊 Top 20', 'apr:top')
      .row();
    if (view[0]?.link) kb.url(`🔗 ${view[0].pairLabel} ${aprShortSafe(view[0].apr24)}`, view[0].link);

    if (status) {
      try {
        await ctx.api.deleteMessage(status.chat.id, status.message_id);
      } catch {
        /* ignore */
      }
    }
    await sendOrEditRich(ctx, htmlNew ? html + htmlNew : html, kb, edit);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const errHtml =
      `<h3>⚠️ Krystal gagal</h3>` +
      `<pre>${escapeHtmlBot(msg.slice(0, 400))}</pre>` +
      `<p><i>Sumber: api.krystal.app lp_explorer/top_pools (chainId ${s.chainId}). Cek koneksi/egress container.</i></p>`;
    if (status) {
      try {
        await ctx.api.deleteMessage(status.chat.id, status.message_id);
      } catch {
        /* ignore */
      }
    }
    await sendOrEditRich(ctx, errHtml, new InlineKeyboard().text('🔄 Retry', 'apr:refresh'), false);
  }
}

/** APR pendek buat label tombol (mirror aprShort di krystalPools). */
function aprShortSafe(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M%`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k%`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k%`;
  return `${n.toFixed(1)}%`;
}

// ── /portfolio — kinerja wallet LP (LP Agent · chain ROBINHOOD) ───────────
/**
 * Argumen bebas urutan: `[chain] [address]` — mis. `/portfolio`, `/portfolio base`,
 * `/portfolio 0xabc…`, `/portfolio base 0xabc…`. Tanpa address → wallet aktif bot.
 */
async function replyPortfolio(ctx: Context, arg: string, edit: boolean): Promise<void> {
  const {
    fetchPortfolio,
    readSnapshot,
    writeSnapshot,
    formatPortfolioRichHtml,
    normalizeChain,
    portfolioLink,
    CfBlockedError,
  } = await import('./lpAgent.js');

  let chain = 'ROBINHOOD';
  let address = '';
  for (const part of arg.split(/\s+/).filter(Boolean)) {
    if (/^0x[0-9a-fA-F]{40}$/.test(part)) {
      address = part;
      continue;
    }
    const c = normalizeChain(part);
    if (c) chain = c;
  }
  if (!address) {
    try {
      const { getActiveWallet } = await import('../wallet/keys.js');
      address = getActiveWallet().address;
    } catch {
      /* biarkan kosong → pesan di bawah */
    }
  }
  if (!address) {
    await sendOrEditRich(
      ctx,
      '<h3>⚠️ Wallet tidak ditemukan</h3><p>Set wallet dulu via /wallet, atau pakai <code>/portfolio 0x…</code></p>',
      new InlineKeyboard(),
      edit,
    );
    return;
  }

  const status = edit ? null : await ctx.reply('📡 Ambil portfolio dari LP Agent…');
  const delStatus = async (): Promise<void> => {
    if (!status) return;
    try {
      await ctx.api.deleteMessage(status.chat.id, status.message_id);
    } catch {
      /* ignore */
    }
  };

  const kb = (): InlineKeyboard =>
    new InlineKeyboard()
      .text('🔄 Refresh', `pf:refresh|${chain}|${address}`)
      .url('🔗 Buka di LP Agent', portfolioLink(address, chain));

  try {
    const p = await fetchPortfolio(address, chain, { force: edit });
    writeSnapshot(p);
    await delStatus();
    await sendOrEditRich(ctx, formatPortfolioRichHtml(p), kb(), edit);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await delStatus();

    // Fallback: snapshot terakhir kalau target sama (cookie CF mati / jaringan putus).
    const snap = readSnapshot();
    const sameTarget =
      !!snap && snap.address.toLowerCase() === address.toLowerCase() && snap.chain === chain;
    if (sameTarget && snap) {
      const ageMin = Math.max(0, Math.round((Date.now() - Date.parse(snap.fetchedAt)) / 60000));
      const note = `Data live gagal (${msg}). Ini snapshot ${ageMin} menit lalu — angka bisa bergeser.`;
      await sendOrEditRich(ctx, formatPortfolioRichHtml(snap, { staleNote: note }), kb(), edit);
      return;
    }

    const hint =
      e instanceof CfBlockedError
        ? 'Cookie Cloudflare mati. Refresh otomatis tiap 20 menit — tunggu, atau jalankan scripts/lpagent-cookie-refresh.sh manual.'
        : 'Cek koneksi/egress container.';
    const errHtml =
      '<h3>⚠️ LP Agent gagal</h3>' +
      `<pre>${escapeHtmlBot(msg.slice(0, 300))}</pre>` +
      `<p><i>${escapeHtmlBot(hint)}<br/>Sumber: api.lpagent.io (chain ${escapeHtmlBot(chain)}).</i></p>`;
    await sendOrEditRich(
      ctx,
      errHtml,
      new InlineKeyboard()
        .text('🔄 Retry', `pf:refresh|${chain}|${address}`)
        .url('🔗 Buka di LP Agent', portfolioLink(address, chain)),
      false,
    );
  }
}

async function replyScreener(
  ctx: Context,
  page: number,
  edit: boolean,
  forceRefresh = false,
): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  const prefs = getUserPrefs(ctx.from!.id);
  const {
    fetchScreenerTokens,
    formatScreenerRichHtml,
    formatFilterSummary,
    gmgnTokenUrl,
  } = await import('../gmgn/screener.js');

  let tokens = s.screenerTokens;
  if (forceRefresh || !tokens?.length) {
    const status = edit
      ? null
      : await ctx.reply(
          `📡 Screening <b>${escapeHtmlBot(CHAINS[s.chainId].name)}</b>…\n` +
            `<i>${escapeHtmlBot(formatFilterSummary(prefs))}</i>`,
          { parse_mode: 'HTML' },
        );
    try {
      tokens = await fetchScreenerTokens(s.chainId, prefs);
      s.screenerTokens = tokens;
      s.screenerPage = 0;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const errHtml =
        `<h3>⚠️ Screener failed</h3>` +
        `<pre>${escapeHtmlBot(msg.slice(0, 450))}</pre>` +
        `<p><i>Needs gmgn-cli + GMGN API key in ~/.config/gmgn/</i></p>`;
      if (status) {
        try {
          await ctx.api.deleteMessage(status.chat.id, status.message_id);
        } catch {
          /* ignore */
        }
      }
      await sendOrEditRich(ctx, errHtml, new InlineKeyboard().text('🔄 Retry', 'scr:refresh'), false);
      return;
    }
    if (status) {
      try {
        await ctx.api.deleteMessage(status.chat.id, status.message_id);
      } catch {
        /* ignore */
      }
    }
  }

  const { html, page: p, totalPages, pageTokens } = formatScreenerRichHtml(
    s.chainId,
    prefs,
    tokens ?? [],
    page,
    SCREENER_PAGE_SIZE,
  );
  s.screenerPage = p;

  const kb = new InlineKeyboard();
  // Compact mint grid: 2 per row
  for (let i = 0; i < pageTokens.length; i++) {
    const t = pageTokens[i]!;
    const label = `🚀 $${t.symbol}`.slice(0, 28);
    kb.text(label, `scr:mint:${t.address}`);
    if (i % 2 === 1 || i === pageTokens.length - 1) kb.row();
  }
  if (totalPages > 1) {
    if (p > 0) kb.text('◀ Prev', `scr:page:${p - 1}`);
    kb.text(`${p + 1}/${totalPages}`, 'scr:refresh');
    if (p < totalPages - 1) kb.text('Next ▶', `scr:page:${p + 1}`);
    kb.row();
  }
  kb.text('🔄 Refresh', 'scr:refresh')
    .text('⚙️ Filters', 'scr:filters')
    .row();

  if (pageTokens[0]) {
    kb.url('🔗 GMGN #1', gmgnTokenUrl(s.chainId, pageTokens[0].address));
    if (pageTokens[1]) kb.url('🔗 #2', gmgnTokenUrl(s.chainId, pageTokens[1].address));
    if (pageTokens[2]) kb.url('🔗 #3', gmgnTokenUrl(s.chainId, pageTokens[2].address));
    kb.row();
  }

  // After refresh, always send a new rich message (cleaner than editing plain→rich)
  await sendOrEditRich(ctx, html, kb, edit && !forceRefresh);
}

async function replyScreenerFilters(ctx: Context, edit: boolean): Promise<void> {
  const prefs = getUserPrefs(ctx.from!.id);
  const s = syncSessionFromPrefs(ctx.from!.id);
  const { formatScreenerFiltersRichHtml, usdCompact } = await import('../gmgn/screener.js');
  const html = formatScreenerFiltersRichHtml(s.chainId, prefs);

  const markIv = (iv: string) =>
    prefs.screenerInterval === iv ? `✓ ${iv}` : iv;
  const maxMc =
    prefs.screenerMaxMcapUsd > 0 ? usdCompact(prefs.screenerMaxMcapUsd) : '∞';
  const aMax =
    prefs.alertMaxMcapUsd > 0 ? usdCompact(prefs.alertMaxMcapUsd) : '∞';

  const kb = new InlineKeyboard()
    // Screener interval
    .text(markIv('1m'), 'scr:iv:1m')
    .text(markIv('5m'), 'scr:iv:5m')
    .text(markIv('1h'), 'scr:iv:1h')
    .text(markIv('6h'), 'scr:iv:6h')
    .text(markIv('24h'), 'scr:iv:24h')
    .row()
    .text(`Vol≥${usdCompact(prefs.screenerMinVolumeUsd)}`, 'scr:edit:vol')
    .text(`KOL≥${prefs.screenerMinKol}`, 'scr:edit:kol')
    .text(`Fee≥${prefs.screenerMinTotalFee}`, 'scr:edit:fees')
    .row()
    .text(`MC≥${usdCompact(prefs.screenerMinMcapUsd)}`, 'scr:edit:mcap')
    .text(`MC≤${maxMc}`, 'scr:edit:maxmcap')
    .text(`Lim ${prefs.screenerLimit}`, 'scr:edit:limit')
    .row()
    // Alerts
    .text(prefs.alertEnabled ? '✓ Alerts ON' : 'Alerts OFF', `alert:${prefs.alertEnabled ? 'off' : 'on'}`)
    .row()
    .text(`A-Vol≥${usdCompact(prefs.alertMinVolumeUsd)}`, 'alert:edit:vol')
    .text(`A-KOL≥${prefs.alertMinKol}`, 'alert:edit:kol')
    .text(`A-Fee≥${prefs.alertMinTotalFee}`, 'alert:edit:fees')
    .row()
    .text(`A-MC≥${usdCompact(prefs.alertMinMcapUsd)}`, 'alert:edit:mcap')
    .text(`A-MC≤${aMax}`, 'alert:edit:maxmcap')
    .row()
    .text('↩ Defaults', 'scr:defaults')
    .text('📡 Run screener', 'scr:run')
    .row();

  await sendOrEditRich(ctx, html, kb, edit);
}
