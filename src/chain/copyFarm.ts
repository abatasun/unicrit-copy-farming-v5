/**
 * Copy-farm Uniswap v3/v4 LP on Robinhood.
 *
 * When the target wallet opens a single-sided LP, we:
 *  1. read range side (above / below market)
 *  2. size as the same % of *our* portfolio (wallet + open LPs)
 *     as they used of theirs (wallet + open LPs)
 *  3. refuse the copy if GMGN security fails
 *  4. mint the same strategy (spot, same width %, same deposit token)
 *  5. close our copy when they close
 *
 * Freshness: in-range mints older than COPY_MAX_AGE_MS are skipped;
 * out-of-range single-sided LPs remain eligible past that window.
 */
import { getAddress, numberToHex, type Address, type Hex, type Log } from "viem";
import { CHAINS, addressUrl, type DexId, resolveV3Contracts, type SupportedChainId, txUrl } from "../config.js";
import { v4PositionManagerAbi, npmAbi } from "./abis.js";
import { getHotWalletAddress, getPublicClient } from "./clients.js";
import { closePosition, recoveredAmountAfterClose, snapshotBalancesForCloseSwap, wrapRecoveredForSwap } from "./close.js";
import { mintSingleSided, type MintResult } from "./mint.js";
import { listNpmTokenIds, loadV3PositionsBatched, listPositions, getPosition, type OnChainPosition } from "./positions.js";
import { describeSingleSidedSide, formatCompactRange, orientedPriceAtTick, resolvePriceOrientation, uniswapPositionUrl } from "./prices.js";
import { ensureStableFromEth } from "./swap.js";
import { dualValueShares, splitInRangeLegs } from "./ticks.js";
import { ilCardTag } from "../bot/ilCalculator.js";
import { getTokenBalance, getTokenMeta, humanToFloat, humanToRaw } from "./tokens.js";
import { parseMinUsdg } from "./usdgGate.js";
import { copySecBypassMatches, effectiveSecBypassMode } from "./copySecBypass.js";
import { feeTvlSkipReason } from "./copyFeeTvlGate.js";
import { alchemyContractTransferIds, filterOwnedTokenIds, getV4Position, listOwnedV4TokenIds, probeLiveLiquidity, resolveV4PoolKeyFromId, type LivenessProbe, type V4PoolKey } from "./v4.js";
import { getEffectiveDepositBalance } from "./wrap.js";
import { GmgnRateLimitError, gmgnTokenInfo, gmgnTokenSecurity } from "../gmgn/cli.js";
import { gmgnTokenUrl } from "../gmgn/screener.js";
import { formatUsd, fetchTokenPairs, getTokenPriceUsd } from "../price/dexscreener.js";
import {
  addCopyFarmSeen,
  appendCopyFarmLog,
  copyFarmTargets,
  getCopyFarm,
  getLedgerEntries,
  getUserPrefs,
  listTrackedTokenIds,
  markClosed,
  recordLedger,
  recordOpenPosition,
  setPositionLabel,
  setCopyFarm,
  upsertCopyFarmLink,
  type CopyFarmGmgnStudy,
  type CopyFarmLink,
  type CopyFarmLogKind,
  type CopyRangeFill,
} from "../db/index.js";
import { clampSaneUsd, getCachedPortfolio, loadV4IdIndex, MAX_SANE_PORTFOLIO_USD, putCachedPortfolio, saveV4IdIndex } from "../db/portfolioCache.js";

export const COPY_CHAIN: SupportedChainId = 4663;

/**
 * Soft age gate for *in-range* mints (default 60s).
 * Out-of-range single-sided LPs may still be copied after this window —
 * they remain the intended bid/ask shape until price enters the range.
 */
export const COPY_MAX_AGE_MS = Math.max(5_000, Number(process.env.COPY_FARM_MAX_AGE_MS) || 60_000);

/**
 * Dual-side (strategy='dual') meme-exposure cap: max % of position VALUE that may sit
 * on the non-core (meme) token at entry. Default 60% — keeps the copy from being
 * mostly meme inventory when the target's range is near one edge. Set CF_DUAL_MAX_MEME_PCT
 * (0–100) to tune; 100 = no cap.
 */
export const CF_DUAL_MAX_MEME_PCT = Math.min(100, Math.max(0, Number(process.env.CF_DUAL_MAX_MEME_PCT ?? 60)));

/** Immediate close retries inside one closeCopiedLink call. */
const CLOSE_IMMEDIATE_TRIES = Math.max(2, Number(process.env.COPY_FARM_CLOSE_TRIES) || 8);
const CLOSE_IMMEDIATE_BACKOFF_MS = Math.max(500, Number(process.env.COPY_FARM_CLOSE_BACKOFF_MS) || 1_500);
/** Min gap between poll retries for status=close_failed (avoid RPC/Telegram spam). */
export const CLOSE_FAILED_RETRY_MS = Math.max(5_000, Number(process.env.COPY_FARM_CLOSE_RETRY_MS) || 15_000);

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;
/**
 * Head window for eth_getLogs — limit NYATA terukur di chain 4663 (block time ≈0,10s):
 *   drpc       : OK ≤100 blok, ≥128 ditolak ("ranges over 10000 blocks … free plan")
 *   publicnode : OK ≤50 blok,  ≥100 ditolak ("Archive requests require a personal token")
 * Jadi window LIVE dipatok 50 blok (≈5s) — aman di KEDUA hop. Gap akibat poll terlewat
 * ditutup oleh scan cursor di bawah (dijalan bertahap per LOG_CHUNK_BLOCKS), bukan dengan
 * melebarkan window. Env: CF_LOG_LOOKBACK, CF_LOG_CHUNK, CF_LOG_BACKFILL.
 */
const LOG_LOOKBACK_BLOCKS = BigInt(Math.max(1, Number(process.env.CF_LOG_LOOKBACK) || 50));
/** Blok per satu request eth_getLogs saat menutup gap (≤50 = aman di drpc & publicnode). */
const LOG_CHUNK_BLOCKS = BigInt(
  Math.max(1, Number(process.env.CF_LOG_CHUNK) || Math.min(50, Number(LOG_LOOKBACK_BLOCKS))),
);
/** Seberapa jauh SATU poll menutup gap (chunked). 300 blok ≈ 30s chain 4663. */
const LOG_MAX_BACKFILL_BLOCKS = BigInt(
  Math.max(Number(LOG_CHUNK_BLOCKS), Number(process.env.CF_LOG_BACKFILL) || 300),
);
/** Last fully-scanned block per log query (chain:nft:from:to) → polls are gap-free. */
const logScanCursor = new Map<string, bigint>();
let logCursorHydrated = false;

/**
 * Muat kursor tersimpan (bot.json → copy_farm.scanCursor) sekali per proses. Efeknya:
 * gap blok selama container restart ikut dipindai lagi — dibatasi LOG_MAX_BACKFILL_BLOCKS
 * supaya tidak ada banjir mint basi.
 */
function hydrateLogCursor(): void {
  if (logCursorHydrated) return;
  logCursorHydrated = true;
  const saved = getCopyFarm().scanCursor;
  if (!saved) return;
  for (const [k, v] of Object.entries(saved)) {
    try {
      logScanCursor.set(k, BigInt(v));
    } catch {
      /* nilai rusak → abaikan */
    }
  }
}

/** Snapshot kursor untuk dipersist (string, aman untuk JSON). */
function serializeLogCursor(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of logScanCursor) {
    if (v > 0n) out[k] = v.toString();
  }
  return out;
}

function topicAddress(addr: Address): Hex {
  return `0x${addr.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
}

async function recentLogWindow(chainId: SupportedChainId): Promise<{ fromBlock: bigint; toBlock: bigint }> {
  const client = getPublicClient(chainId);
  const toBlock = await client.getBlockNumber();
  const fromBlock = toBlock > LOG_LOOKBACK_BLOCKS ? toBlock - LOG_LOOKBACK_BLOCKS : 0n;
  return { fromBlock, toBlock };
}

/**
 * ERC-721 Transfer logs. Never send a 4th (tokenId) topic — some RPCs reject it.
 * Keep the range short so this is a head query, not archive.
 */
async function nftTransferLogs(params: {
  chainId: SupportedChainId;
  nft: Address;
  from?: Address;
  to?: Address;
  fromBlock: bigint;
  toBlock: bigint;
}): Promise<{ tokenId: bigint; blockNumber: bigint; from: Address; to: Address }[]> {
  const topics: (Hex | null)[] = [TRANSFER_TOPIC];
  if (params.from !== undefined) {
    topics[1] = topicAddress(params.from);
  }
  if (params.to !== undefined) {
    if (topics.length === 1) topics.push(null);
    topics[2] = topicAddress(params.to);
  }
  const client = getPublicClient(params.chainId);
  hydrateLogCursor();

  // Cursor: only scan blocks that were never scanned. This closes gaps left by a missed
  // poll or a restart, using request sizes small enough for free RPC plans.
  const cursorKey = `${params.chainId}:${params.nft.toLowerCase()}:${params.from?.toLowerCase() ?? "*"}:${params.to?.toLowerCase() ?? "*"}`;
  const cursor = logScanCursor.get(cursorKey);
  // Lanjut TEPAT setelah blok terakhir yang sudah dipindai (walau itu di belakang window),
  // supaya gap kecil ikut tertutup; floor di bawah yang membatasi seberapa jauh.
  let start =
    cursor !== undefined && cursor + 1n <= params.toBlock ? cursor + 1n : params.fromBlock;
  const floor =
    params.toBlock > LOG_MAX_BACKFILL_BLOCKS ? params.toBlock - LOG_MAX_BACKFILL_BLOCKS : 0n;
  if (start < floor) {
    console.warn(
      `[copyfarm] getLogs gap ${params.nft.slice(0, 10)}… ${(floor - start).toString()} blok > backfill cap ${LOG_MAX_BACKFILL_BLOCKS.toString()} — mulai blok ${floor.toString()}`,
    );
    start = floor;
  }
  if (start > params.toBlock) return [];

  const out: { tokenId: bigint; blockNumber: bigint; from: Address; to: Address }[] = [];
  let scannedUpTo = start - 1n;
  for (let from = start; from <= params.toBlock; from += LOG_CHUNK_BLOCKS) {
    const rawTo = from + LOG_CHUNK_BLOCKS - 1n;
    const to = rawTo > params.toBlock ? params.toBlock : rawTo;
    try {
      const logs = (await client.request({
        method: "eth_getLogs",
        params: [
          {
            address: params.nft,
            fromBlock: numberToHex(from),
            toBlock: numberToHex(to),
            topics,
          },
        ],
      })) as Log[];
      for (const log of logs) {
        const idTopic = log.topics[3];
        if (!idTopic) continue;
        out.push({
          tokenId: BigInt(idTopic),
          blockNumber: BigInt(log.blockNumber as unknown as string | number | bigint),
          from: log.topics[1] ? (`0x${log.topics[1].slice(26)}` as Address) : ZERO,
          to: log.topics[2] ? (`0x${log.topics[2].slice(26)}` as Address) : ZERO,
        });
      }
      scannedUpTo = to;
    } catch (e) {
      // Chunk gagal → cursor TIDAK dimajukan, jadi chunk ini dicoba lagi di poll berikutnya.
      console.warn(
        "[copyfarm] eth_getLogs",
        params.nft,
        `${from.toString()}-${to.toString()}`,
        e instanceof Error ? e.message.slice(0, 180) : e,
      );
      break;
    }
  }
  if (scannedUpTo >= start) logScanCursor.set(cursorKey, scannedUpTo);
  return out;
}

export type RangeSide = "above" | "below" | "in-range";

export type SecurityVerdict = {
  ok: boolean;
  /** True bila kegagalan keamanan diloloskan CF_COPY_SEC_BYPASS (tercatat di jurnal & alert). */
  bypassed?: boolean;
  reason?: string;
  /** True bila kegagalan bersifat sementara (GMGN rate-limit/ban IP) — bukan sifat token. */
  transient?: boolean;
  lines: string[];
  meme?: Address;
  symbol?: string;
  stats?: {
    honeypot: boolean;
    cantSell: boolean;
    buyTaxPct: number;
    sellTaxPct: number;
    openSource: boolean;
    renounced: boolean;
    blacklist: boolean;
    top10Pct: number;
    rugRatioPct?: number;
  };
};

/** Input gerbang kelayakan copy (murni — tanpa RPC, bisa diuji deterministik). */
export type GateInput = {
  securityOk: boolean;
  securityReason?: string;
  side: RangeSide;
  isEthDeposit: boolean;
  isCoreAsset: boolean;
  depositSymbol: string;
  sideRangePct: number;
  widthPercent: number;
  minSideRangePct: number;
  copyHuman: number;
  /** true when operator prefs strategy='dual' — allows in-range copy (both tokens) */
  dualInRange?: boolean;
  /** true when prefs strategy='bidask' — in-range copied as split single-sided bid/ask legs */
  splitInRange?: boolean;
};

/**
 * Gerbang kelayakan copy (PURE). URUTAN PENTING: **keamanan token lebih dulu**
 * daripada bentuk range.
 *
 * Bug 2026-10-09: `!security.ok` dulu berada di UJUNG rantai else-if, sehingga
 * kandidat `side=below` + deposit core + dump dalam + range lebar mencocokkan
 * cabang lebih awal dan **lolos tanpa cek keamanan**. Bukti journal:
 * 5 baris kind=copied dgn `securityOk=false` (1 honeypot $SHIT 23/09,
 * 4 GMGN-unavailable 25/09 & 03/10). Sekarang keamanan gagal = selalu skip.
 */
export function gateFailure(g: GateInput): string | undefined {
  if (!g.securityOk) return g.securityReason || "security check failed (token tidak terverifikasi)";
  if (g.side === "in-range") {
    if (g.dualInRange) {
      // Dual-side: in-range is the whole point — but the deposit still has to be a
      // non-ETH core asset and the target must be priceable.
      if (g.isEthDeposit) return `deposit is ${g.depositSymbol}/ETH — dual-side butuh deposit stable (ERC20)`;
      if (!g.isCoreAsset) return `deposit is meme ${g.depositSymbol} — dual-side entry harus dari aset core`;
      if (g.copyHuman <= 0) return "could not price deposit token";
      return undefined;
    }
    if (g.splitInRange) {
      // Bid-ask split: in-range copied as two single-sided legs cut at spot
      // (bid leg funded from core, ask leg funded from the token already held).
      if (g.copyHuman <= 0) return "could not price deposit token";
      return undefined;
    }
    return "in-range (spot inside ticks — needs both tokens; mint tx may have been USDG-only before price entered)";
  }
  if (g.isEthDeposit) return `deposit is ${g.depositSymbol}/ETH — ETH LP copies disabled`;
  if (!g.isCoreAsset) return `deposit is meme ${g.depositSymbol} — not copying`;
  if (g.side === "below") {
    if (g.sideRangePct > -g.minSideRangePct) {
      return `bid dump ${formatSideRange(g.sideRangePct)} too shallow (min −${g.minSideRangePct}%)`;
    }
    if (g.widthPercent < g.minSideRangePct) {
      return `range width ${g.widthPercent.toFixed(1)}% too narrow (min ${g.minSideRangePct}%)`;
    }
  }
  if (g.copyHuman <= 0) return "could not price deposit token";
  return undefined;
}

/** Aksi gerbang mint manual. */
export type ManualMintAction = "pass" | "warn" | "block";

/**
 * Penilai gerbang mint MANUAL (PURE — tanpa RPC, bisa diuji deterministik).
 *
 * Beda filosofi dgn jalur copy-farm:
 *  - copy-farm  → fail-closed: GMGN tak bisa dicek = copy DITOLAK.
 *  - mint manual → token dipilih operator sendiri, jadi:
 *      `block` = token TERBUKTI buruk (honeypot / can't sell / blacklist / tax / top10 / rug)
 *                → butuh bypass eksplisit (tombol "Mint anyway").
 *      `warn`  = GMGN TIDAK DAPAT dicek (rate-limit / not-found / error lain)
 *                → diperingatkan, tapi mint tetap boleh (jangan matikan fitur saat GMGN 429).
 *      `pass`  = lolos.
 *
 * Default untuk alasan tak dikenal = `warn` (jangan blokir manual krn alasan misterius);
 * jalur copy-farm tetap fail-closed lewat gateFailure().
 */
const HARD_SECURITY_REASON = /^(honeypot|can't sell|blacklist flag|tax |top10 |rug ratio)/i;

export function manualMintGate(v: {
  ok: boolean;
  reason?: string;
  /** true bila gagalnya sementara (GMGN rate-limit / ban IP) — bukan sifat token. */
  transient?: boolean;
  /**
   * Nilai "token aman SEKARANG, jebakan BESOK" — hanya dihormati bila `strict` true
   * (saklar `CF_MINT_SEC_STRICT`). Hasilnya WARN, BUKAN block: keputusan risiko tetap
   * di tangan operator, gerbang ini cuma menaikkan visibilitas. `undefined` (GMGN tak
   * melaporkan) sengaja TIDAK dianggap risiko — jangan bikin peringatan tanpa data.
   */
  renounced?: boolean;
  openSource?: boolean;
  strict?: boolean;
}): { action: ManualMintAction; reason?: string } {
  if (v.ok) {
    if (v.strict) {
      const soft: string[] = [];
      if (v.renounced === false) {
        soft.push("owner belum renounce — tax/hak bisa diubah setelah mint");
      }
      if (v.openSource === false) {
        soft.push("kontrak belum open-source — hak tersembunyi tak terbaca");
      }
      if (soft.length) return { action: "warn", reason: soft.join(" · ") };
    }
    return { action: "pass" };
  }
  const reason = (v.reason ?? "").trim();
  if (v.transient) return { action: "warn", reason: reason || "GMGN rate-limit" };
  if (HARD_SECURITY_REASON.test(reason)) return { action: "block", reason };
  return { action: "warn", reason: reason || "security tidak dapat diverifikasi (GMGN tanpa data)" };
}

/**
 * Baris RINGKAS hasil cek keamanan token untuk pesan mint manual (PURE, tanpa RPC).
 *
 * Dipakai supaya hasil `pass` TIDAK PERNAH senyap: operator harus bisa membedakan
 * "gerbang jalan lalu lolos" dari "gerbang tidak jalan". Labelnya menyebut sumbernya
 * (GMGN) — gerbang ini hanya level TOKEN (honeypot/tax/top10/renounce/blacklist),
 * BUKAN LP burn/lock, owner privilege, atau hooks; teksnya sengaja TIDAK memakai kata
 * "aman" supaya `pass` tak dibaca sebagai jaminan penuh.
 *
 *  - `block` → null (kartu ⛔ + keyboard bypass sudah menangani sendiri)
 *  - skipped → null (pasangan tak terdeteksi → jangan bikin klaim)
 *  - `warn`  → "⚠️ Cek token: <alasan>"
 *  - `pass`  → "🛡️ Cek token (GMGN): honeypot no · tax 0.0% · top10 24.8% · renounced yes"
 */
export function securityLineFromVerdict(v: {
  action: ManualMintAction;
  reason?: string;
  stats?: SecurityVerdict["stats"];
  skipped?: boolean;
}): string | null {
  if (v.action === "block") return null;
  if (v.skipped) return null;
  if (v.action === "warn") {
    const why = v.reason ?? "tidak dapat diverifikasi (GMGN tanpa data)";
    // Statistik ADA (mis. warn dari flag lunak: renounce/open-source) → jangan buang hasil
    // cek yang berhasil; tampilkan angkanya + alasan peringatannya.
    if (v.stats) return `🛡️ Cek token (GMGN): ${statsParts(v.stats)} · ⚠️ ${why}`;
    return `⚠️ Cek token: ${why}`;
  }
  if (!v.stats) return "🛡️ Cek token: tak ada token meme di pasangan ini (core/core) — tak dipindai";
  return `🛡️ Cek token (GMGN): ${statsParts(v.stats)}`;
}

/** Bagian angka dari baris cek token (dipakai jalur `pass` maupun `warn`). */
function statsParts(st: NonNullable<SecurityVerdict["stats"]>): string {
  const parts: string[] = [`honeypot ${st.honeypot ? "YES" : "no"}`];
  if (st.cantSell) parts.push("can't sell YES");
  parts.push(`tax ${Math.max(st.buyTaxPct, st.sellTaxPct).toFixed(1)}%`);
  if (st.blacklist) parts.push("blacklist YES");
  if (st.top10Pct > 0) parts.push(`top10 ${st.top10Pct.toFixed(1)}%`);
  if (st.rugRatioPct != null) parts.push(`rug ${st.rugRatioPct.toFixed(1)}%`);
  parts.push(`renounced ${st.renounced ? "yes" : "no"}`);
  if (st.openSource === false) parts.push("open-source NO");
  return parts.join(" · ");
}

/** Baris alasan saat gerbang MENAHAN mint — dipakai render ringkas (preview + tombol cek). */
export function blockReasonLine(reason?: string): string {
  return `⛔ Cek token GAGAL: ${reason ?? "tidak lolos cek keamanan"} — mint DITAHAN`;
}

/** Gabung baris kepala (GMGN / alasan block) dengan bukti on-chain. `null` bila dua-duanya kosong. */
export function joinGateLines(head: string | null, privLine?: string | null): string | null {
  if (head && privLine) return `${head}\n${privLine}`;
  return head ?? privLine ?? null;
}

/**
 * Baris gerbang RINGKAS untuk preview + tombol `🔍 Cek keamanan` (3 titik render di `bot.ts`).
 *
 * Beda dengan `securityLineFromVerdict` HANYA di `block`: di situ alasan tetap ditampilkan
 * (`⛔ Cek token GAGAL: <alasan> — mint DITAHAN`). Sebelumnya `block` → null sehingga render
 * ringkas menampilkan keyboard bypass TANPA alasan (bug 2026-10-10, terlihat di kartu user:
 * tombol "Mint anyway — bypass security" padahal tak ada penjelasan apa yang gagal).
 * Kartu ⛔ penuh di jalur `mint:confirm` tidak berubah — ini murni render ringkas.
 */
export function compactGateLine(v: {
  action: ManualMintAction;
  reason?: string;
  stats?: SecurityVerdict["stats"];
  skipped?: boolean;
  privLine?: string | null;
}): string | null {
  const head = v.action === "block" ? blockReasonLine(v.reason) : securityLineFromVerdict(v);
  return joinGateLines(head, v.privLine ?? null);
}

export type CopyAnalysis = {
  position: OnChainPosition;
  key: string;
  /** Wallet whose LP this analysis came from (multi-target). */
  target: string;
  side: RangeSide;
  widthPercent: number;
  /** Dump coverage in meme/quote price (−60 = meme 60% cheaper). Independent of token0/token1 order. */
  sideRangePct: number;
  depositToken: Address;
  depositSymbol: string;
  positionUsd: number;
  targetPortfolioUsd: number;
  targetPct: number;
  ourPortfolioUsd: number;
  copyUsd: number;
  copyHuman: number;
  copyCapped?: boolean;
  /** When copyCapped, the max USDG/ETH limit that applied. */
  copyCapHuman?: number;
  security: SecurityVerdict;
  sideNote: string;
  rangeLine: string;
  skipReason?: string;
  /** Milliseconds since the NFT was minted; null if mint tx not found in the lookback window. */
  ageMs?: number | null;
  /** Human study note: why we copied or skipped. */
  why: string;
  /** GMGN snapshot filled after a successful copy mint. */
  gmgn?: CopyFarmGmgnStudy;
  /**
   * Bid-ask split legs for an in-range target: two single-sided positions cut at
   * spot, each funded from its own token (no swap). Present only when prefs
   * strategy='bidask' and the target range was split.
   */
  splitLegs?: CopySplitLeg[];
};

/** One single-sided half of an in-range bid-ask split copy. */
export type CopySplitLeg = {
  kind: "bid" | "ask";
  depositToken: Address;
  depositSymbol: string;
  depositIsToken0: boolean;
  tickLower: number;
  tickUpper: number;
  /** Share of total copyUsd allocated to this leg (0..1, sums to 1). */
  usdFrac: number;
  /** USD budget actually allocated (after cap on the core leg). */
  usd: number;
  /** Human-unit budget for the deposit token (0 = unpriced → leg skipped). */
  human: number;
};

export function positionKey(p: Pick<OnChainPosition, "protocol" | "dex" | "tokenId">): string {
  return `${p.protocol}:${p.dex ?? "uniswap"}:${p.tokenId.toString()}`;
}

function isCoreAsset(chainId: SupportedChainId, token: Address): boolean {
  const c = CHAINS[chainId];
  const a = token.toLowerCase();
  if (a === ZERO) return true;
  if (a === c.wrapped.toLowerCase()) return true;
  if (c.usdg && a === c.usdg.toLowerCase()) return true;
  if (c.usdc && a === c.usdc.toLowerCase()) return true;
  if (c.usdt && a === c.usdt.toLowerCase()) return true;
  return false;
}

/** Native / wrapped ETH (or chain native) — copy farm skips these deposits. */
function isEthDeposit(chainId: SupportedChainId, token: Address): boolean {
  const c = CHAINS[chainId];
  const a = token.toLowerCase();
  return a === ZERO || a === c.wrapped.toLowerCase();
}

function asToken(token: Address, chainId: SupportedChainId): Address {
  if (token.toLowerCase() === ZERO) return CHAINS[chainId].wrapped;
  return token;
}

function pickMemeToken(chainId: SupportedChainId, token0: Address, token1: Address): Address | null {
  if (!isCoreAsset(chainId, token0)) return asToken(token0, chainId);
  if (!isCoreAsset(chainId, token1)) return asToken(token1, chainId);
  return null;
}

/** Cap in deposit-token units: ETH bids vs USDG bids. 0 = no cap. */
function maxHumanForDeposit(chainId: SupportedChainId, depositToken: Address, maxEth: number, maxUsdg: number): number {
  const c = CHAINS[chainId];
  const a = depositToken.toLowerCase();
  if (c.usdg && a === c.usdg.toLowerCase()) return maxUsdg;
  if (c.usdc && a === c.usdc.toLowerCase()) return maxUsdg;
  if (c.usdt && a === c.usdt.toLowerCase()) return maxUsdg;
  if (a === ZERO || a === c.wrapped.toLowerCase()) return maxEth;
  return 0;
}

/** Copy-farm zap: return to the same asset we deposited (ETH or USDG). */
function zapModeForDeposit(chainId: SupportedChainId, depositToken: Address | string | undefined): "eth" | "usdg" | null {
  if (!depositToken) return null;
  const c = CHAINS[chainId];
  const a = depositToken.toLowerCase();
  if (c.usdg && a === c.usdg.toLowerCase()) return "usdg";
  if (c.usdc && a === c.usdc.toLowerCase()) return "usdg";
  if (c.usdt && a === c.usdt.toLowerCase()) return "usdg";
  if (a === ZERO || a === c.wrapped.toLowerCase()) return "eth";
  return isCoreAsset(chainId, depositToken as Address) ? "eth" : null;
}

export function rangeSide(p: OnChainPosition): RangeSide {
  if (p.currentTick < p.tickLower) return "above";
  if (p.currentTick >= p.tickUpper) return "below";
  // Tick says in-range, but holdings can still be one-sided (just entered / dust).
  // Mint tx "only USDG" matches amount0==0; copying that is still single-sided.
  if (p.amount0 > 0n && p.amount1 === 0n) return "above";
  if (p.amount1 > 0n && p.amount0 === 0n) return "below";
  return "in-range";
}

/** True when live tick is outside [lower, upper) — safe to mint exact target ticks. */
export function ticksAreOutOfRange(p: OnChainPosition): boolean {
  return p.currentTick < p.tickLower || p.currentTick >= p.tickUpper;
}

/** Invert ticksForPriceRatio: span ticks → width % used by computeSingleSidedRange. */
export function widthPercentFromTicks(tickLower: number, tickUpper: number): number {
  const span = Math.max(1, tickUpper - tickLower);
  const ratio = Math.pow(1.0001, span);
  const w = (1 - 1 / ratio) * 100;
  return Math.min(99, Math.max(1, Math.round(w * 10) / 10));
}

/**
 * Dump/pump coverage in meme price (quote per 1 meme), not raw tick direction.
 * Uniswap token0/token1 order flips with address sort (WETH/token vs token/WETH).
 * Negative = how far the meme can dump into this range (−60 = 60% cheaper).
 */
export function sideRangePercent(p: OnChainPosition): number {
  const orientation = resolvePriceOrientation({
    symbol0: p.symbol0,
    symbol1: p.symbol1,
  });
  const tickArgs = {
    chainId: p.chainId,
    token0: p.token0,
    token1: p.token1,
    decimals0: p.decimals0,
    decimals1: p.decimals1,
    symbol0: p.symbol0,
    symbol1: p.symbol1,
    orientation,
  };
  const now = orientedPriceAtTick({ ...tickArgs, tick: p.currentTick }).value;
  const lo = orientedPriceAtTick({ ...tickArgs, tick: p.tickLower }).value;
  const hi = orientedPriceAtTick({ ...tickArgs, tick: p.tickUpper }).value;
  if (!(now > 0) || !Number.isFinite(now)) return 0;
  const cheap = Math.min(lo, hi);
  const expensive = Math.max(lo, hi);
  const far = cheap < now ? cheap : expensive;
  if (!(far > 0) || !Number.isFinite(far)) return 0;
  return Math.round((far / now - 1) * 1000) / 10;
}

function formatSideRange(pct: number): string {
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

/**
 * Baris kalkulator IL pre-open (29/12): potensi rugi eksak dari geometri range,
 * tampil di kartu OPEN/SKIP copy. Null-safe: ask-side/aneh → tanpa baris.
 */
function ilCardLine(sideRangePct: number, widthPercent: number): string | null {
  try {
    const tag = ilCardTag(sideRangePct, widthPercent, [50, 70]);
    return tag ? `IL-skenario  ${escHtml(tag.replace("📉 IL: ", ""))}` : null;
  } catch {
    return null;
  }
}

function parseTaxPct(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n <= 1) return n * 100;
  return n;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function truthy(obj: Record<string, unknown>, keys: string[]): boolean {
  for (const k of keys) {
    const v = obj[k];
    if (v === true || v === 1 || v === "1" || v === "true") return true;
    if (typeof v === "number" && v > 0) return true;
  }
  return false;
}

export async function checkMemeSecurity(
  chainId: SupportedChainId,
  token0: Address,
  token1: Address,
  maxTaxPct: number,
  opts: { maxTop10Pct?: number } = {},
): Promise<SecurityVerdict> {
  const meme = !isCoreAsset(chainId, token0) ? asToken(token0, chainId) : !isCoreAsset(chainId, token1) ? asToken(token1, chainId) : null;
  const maxTop10Pct = opts.maxTop10Pct ?? 0;

  if (!meme) {
    return { ok: true, lines: ["Pair is core/core — no meme scan"] };
  }

  let meta;
  try {
    meta = await getTokenMeta(chainId, meme);
  } catch {
    meta = { symbol: meme.slice(0, 8), decimals: 18, address: meme };
  }

  try {
    const raw = rec(await gmgnTokenSecurity(chainId, meme));
    const honeypot = truthy(raw, ["is_honeypot", "isHoneypot"]);
    const cantSell = truthy(raw, ["can_not_sell", "cannotSell"]) || Number(raw.can_not_sell ?? 0) > 0;
    const buy = parseTaxPct(raw.buy_tax ?? raw.buyTax);
    const sell = parseTaxPct(raw.sell_tax ?? raw.sellTax);
    const open = truthy(raw, ["is_open_source", "isOpenSource"]);
    const renounced = truthy(raw, ["is_renounced", "isRenounced"]);
    const black = truthy(raw, ["is_blacklist", "isBlacklist"]);
    const top10 = Number(raw.top_10_holder_rate ?? raw.top10HolderPercent ?? 0);
    const top10Pct = top10 <= 1 ? top10 * 100 : top10;
    const rugRaw = Number(raw.rug_ratio ?? raw.rugRatio ?? NaN);
    const rugRatioPct = Number.isFinite(rugRaw) ? (rugRaw <= 1 ? rugRaw * 100 : rugRaw) : undefined;

    const lines = [
      `$${meta.symbol} ${meme}`,
      `honeypot ${honeypot ? "YES" : "no"} · can't sell ${cantSell ? "YES" : "no"}`,
      `buy tax ${buy.toFixed(1)}% · sell tax ${sell.toFixed(1)}%`,
      `open source ${open ? "yes" : "no"} · renounced ${renounced ? "yes" : "no"}`,
      `top10 ${top10Pct.toFixed(1)}% · blacklist ${black ? "YES" : "no"}`,
    ];
    if (rugRatioPct != null) lines.push(`rug ${rugRatioPct.toFixed(1)}%`);

    const stats = {
      honeypot,
      cantSell,
      buyTaxPct: buy,
      sellTaxPct: sell,
      openSource: open,
      renounced,
      blacklist: black,
      top10Pct,
      rugRatioPct,
    };

    if (honeypot) {
      return { ok: false, reason: "honeypot", lines, meme, symbol: meta.symbol, stats };
    }
    if (cantSell) {
      return { ok: false, reason: "can't sell", lines, meme, symbol: meta.symbol, stats };
    }
    if (buy > maxTaxPct || sell > maxTaxPct) {
      return {
        ok: false,
        reason: `tax ${Math.max(buy, sell).toFixed(1)}% > ${maxTaxPct}%`,
        lines,
        meme,
        symbol: meta.symbol,
        stats,
      };
    }
    if (black) {
      return { ok: false, reason: "blacklist flag", lines, meme, symbol: meta.symbol, stats };
    }
    if (maxTop10Pct > 0 && top10Pct > maxTop10Pct) {
      return {
        ok: false,
        reason: `top10 ${top10Pct.toFixed(1)}% > ${maxTop10Pct}%`,
        lines,
        meme,
        symbol: meta.symbol,
        stats,
      };
    }
    // High GMGN rug score — refuse even when honeypot flag is clear.
    if (rugRatioPct != null && rugRatioPct >= 50) {
      return {
        ok: false,
        reason: `rug ratio ${rugRatioPct.toFixed(1)}%`,
        lines,
        meme,
        symbol: meta.symbol,
        stats,
      };
    }

    return { ok: true, lines, meme, symbol: meta.symbol, stats };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Rate-limit GMGN = ban per-IP dan sifatnya sementara → tandai `transient`
    // supaya notifikasi jujur (bukan "token gagal security") dan operator tahu
    // ini soal kuota, bukan soal tokennya. Tetap fail-closed (copy ditolak).
    if (e instanceof GmgnRateLimitError) {
      return {
        ok: false,
        transient: true,
        reason: `GMGN rate-limit (ban IP) — ${msg.slice(0, 140)}`,
        lines: [`$${meta.symbol} — GMGN rate-limit, security tak dapat dicek (copy ditolak)`],
        meme,
        symbol: meta.symbol,
      };
    }
    return {
      ok: false,
      reason: `GMGN security failed: ${msg.slice(0, 180)}`,
      lines: [`$${meta.symbol} — security lookup failed (refusing copy)`],
      meme,
      symbol: meta.symbol,
    };
  }
}

async function tokenUsd(chainId: SupportedChainId, token: Address, owner: Address): Promise<number> {
  const addr = asToken(token, chainId);
  try {
    const [meta, bal, px] = await Promise.all([getTokenMeta(chainId, addr), getTokenBalance(chainId, addr, owner), getTokenPriceUsd(chainId, addr)]);
    if (!px || px <= 0) return 0;
    return humanToFloat(bal, meta.decimals) * px;
  } catch {
    return 0;
  }
}

async function nativeUsd(chainId: SupportedChainId, owner: Address): Promise<number> {
  const client = getPublicClient(chainId);
  try {
    const [bal, px] = await Promise.all([client.getBalance({ address: owner }), getTokenPriceUsd(chainId, CHAINS[chainId].wrapped)]);
    if (!px || px <= 0) return 0;
    return humanToFloat(bal, 18) * px;
  } catch (e) {
    console.warn("[copyfarm] native balance", owner, e instanceof Error ? e.message.slice(0, 160) : e);
    return 0;
  }
}

async function blockscoutTokenUsd(chainId: SupportedChainId, owner: Address): Promise<number> {
  const base = CHAINS[chainId].explorer.replace(/\/$/, "");
  try {
    const res = await fetch(`${base}/api/v2/addresses/${owner}/token-balances`, { headers: { accept: "application/json" } });
    if (!res.ok) return 0;
    const json = (await res.json()) as unknown;
    const items = Array.isArray(json) ? json : rec(json).items && Array.isArray(rec(json).items) ? (rec(json).items as unknown[]) : [];
    let sum = 0;
    for (const it of items.slice(0, 40)) {
      const row = rec(it);
      const token = rec(row.token);
      const addr = String(token.address_hash ?? token.address ?? row.token?.toString() ?? "");
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) continue;
      if (isCoreAsset(chainId, addr as Address)) continue;
      const decimals = Number(token.decimals ?? 18);
      const raw = BigInt(String(row.value ?? row.token_balance ?? "0"));
      if (raw === 0n) continue;
      const px = await getTokenPriceUsd(chainId, addr as Address);
      if (!px || px <= 0) continue;
      const usd = humanToFloat(raw, Number.isFinite(decimals) ? decimals : 18) * px;
      if (!Number.isFinite(usd) || usd < 0.5 || usd > MAX_SANE_PORTFOLIO_USD) continue;
      sum += usd;
    }
    return sum;
  } catch {
    return 0;
  }
}

export async function estimateWalletUsd(chainId: SupportedChainId, owner: Address, lpUsd: number): Promise<number> {
  try {
    const c = CHAINS[chainId];
    const cores: Address[] = [c.wrapped];
    if (c.usdg) cores.push(c.usdg);
    if (c.usdc) cores.push(c.usdc);
    if (c.usdt) cores.push(c.usdt);
    const parts = await Promise.all([nativeUsd(chainId, owner), ...cores.map((t) => tokenUsd(chainId, t, owner)), blockscoutTokenUsd(chainId, owner)]);
    return parts.reduce((a, b) => a + b, 0) + lpUsd;
  } catch (e) {
    console.warn("[copyfarm] portfolio estimate", owner, e instanceof Error ? e.message.slice(0, 160) : e);
    return lpUsd;
  }
}

/**
 * Gate "no copy" berbasis saldo USDG wallet (aturan operator: stop buka copy baru
 * kalau saldo USDG < CF_MIN_WALLET_USD, default $200). Dibaca langsung on-chain
 * (balanceOf, bukan harga oracle) dan di-memo 60s supaya poll 10s tidak membanjiri RPC.
 */
const MIN_COPY_USDG = parseMinUsdg(process.env.CF_MIN_WALLET_USD);
const USDG_MEMO_MS = Math.max(5_000, Number(process.env.CF_MIN_USDG_MEMO_MS) || 60_000);
/** Kalau read gagal: pakai nilai terakhir sampai batas ini sebelum gate dianggap "unknown". */
const USDG_STALE_MAX_MS = Math.max(USDG_MEMO_MS, Number(process.env.CF_MIN_USDG_STALE_MS) || 10 * 60_000);
let usdgMemo: { at: number; usd: number } | null = null;

/** Ambang gate no-copy dalam USD (0 = gate off). */
export function minCopyUsdg(): number {
  return MIN_COPY_USDG;
}

/** Nilai USDG terakhir yang terbaca (sync — untuk status text). */
export function cachedUsdgUsd(): { usd: number; ageMs: number } | null {
  return usdgMemo ? { usd: usdgMemo.usd, ageMs: Date.now() - usdgMemo.at } : null;
}

/**
 * Saldo USDG on-chain hot wallet (USDG ≈ $1). Memo 60s.
 * Gagal baca → pakai memo (≤10 menit); kalau belum ada sama sekali → Infinity
 * (gate off) + warn: RPC blip sesaat tidak boleh diam-diam menghentikan copy,
 * dan nilai lama yang sudah basi tidak boleh dipakai sebagai pembenaran.
 */
export async function walletUsdgUsd(chainId: SupportedChainId = COPY_CHAIN, owner?: Address): Promise<number> {
  const who = owner ?? (getHotWalletAddress() as Address);
  if (owner == null && usdgMemo && Date.now() - usdgMemo.at < USDG_MEMO_MS) return usdgMemo.usd;
  const token = CHAINS[chainId].usdg;
  if (!token) return Number.POSITIVE_INFINITY; // chain tanpa USDG → gate dimatikan
  try {
    const [meta, bal] = await Promise.all([getTokenMeta(chainId, token), getTokenBalance(chainId, token, who)]);
    const usd = clampSaneUsd(humanToFloat(bal, meta.decimals));
    if (owner == null) usdgMemo = { at: Date.now(), usd };
    return usd;
  } catch (e) {
    console.warn(
      `[copyfarm] saldo USDG gagal dibaca (${who.slice(0, 8)}…):`,
      e instanceof Error ? e.message.slice(0, 120) : e,
    );
    if (owner == null && usdgMemo && Date.now() - usdgMemo.at <= USDG_STALE_MAX_MS) return usdgMemo.usd;
    return Number.POSITIVE_INFINITY;
  }
}

function sumLpUsd(positions: OnChainPosition[]): number {
  let sum = 0;
  for (const p of positions) {
    if (p.liquidity === 0n) continue;
    const v = (p.valueUsd || 0) + (p.unclaimedFeesUsd || 0);
    if (!Number.isFinite(v) || v < 0) continue;
    if (v > MAX_SANE_PORTFOLIO_USD) {
      console.warn(`[copyfarm] skip absurd LP value $${v} nft=${p.protocol}:${p.tokenId} ${p.symbol0}/${p.symbol1}`);
      continue;
    }
    sum += v;
  }
  return clampSaneUsd(sum);
}

/**
 * Idle wallet (native + tokens) plus every open v3/v4 LP, including the
 * newly minted NFT (passed as extraV4Ids when Blockscout hasn't indexed it yet).
 */
export async function estimatePortfolioUsd(
  chainId: SupportedChainId,
  owner: Address,
  extraV4Ids: bigint[] = [],
  extraV3Ids: bigint[] = [],
  opts?: { force?: boolean; knownSlot?: 1 | 2 },
): Promise<number> {
  if (!opts?.force) {
    const hit = getCachedPortfolio(owner, chainId);
    if (hit) {
      console.log(
        `[copyfarm] portfolio cache ${owner.slice(0, 8)}… $${hit.usd.toLocaleString("en-US", { maximumFractionDigits: 0 })} age=${Math.round(
          (Date.now() - hit.at) / 60_000,
        )}m`,
      );
      return hit.usd;
    }
  }

  let lpUsd = 0;
  try {
    const hot = getHotWalletAddress();
    const positions =
      owner.toLowerCase() === hot.toLowerCase()
        ? await listPositions(chainId)
        : await listTargetPositions(chainId, owner, extraV4Ids, extraV3Ids, {
            // refresh manual (force) boleh menunggu scout; lane polling 2s tidak.
            scoutBudgetMs: opts?.force ? CF_SCOUT_WAIT_MS : 0,
          });
    lpUsd = sumLpUsd(positions);
    if (owner.toLowerCase() !== hot.toLowerCase() && positions.length > 0) {
      const known = {
        knownTargetNfts: positions
          .map((p) => ({
            protocol: p.protocol,
            tokenId: p.tokenId.toString(),
          }))
          .slice(0, 80),
      };
      // Slot 1 = primary target, slot 2 = target2. Never cross-contaminate sizing.
      setCopyFarm(opts?.knownSlot === 2 ? { knownTargetNfts2: known.knownTargetNfts } : known);
    }
  } catch (e) {
    console.warn("[copyfarm] open LP sum", owner, e instanceof Error ? e.message.slice(0, 160) : e);
  }
  const total = await estimateWalletUsd(chainId, owner, lpUsd);
  // Otoritas scan target (bukan wallet sendiri): scan lengkap & sukses → angka LP
  // (termasuk 0) boleh menimpa cache; selain itu perilaku lama (tahan prev).
  const hotAddr = getHotWalletAddress();
  const authoritative = owner.toLowerCase() === hotAddr.toLowerCase() ? undefined : getScanAuthority(chainId, owner);
  const snap = putCachedPortfolio(
    {
      address: owner,
      chainId,
      usd: total,
      walletUsd: Math.max(0, total - lpUsd),
      lpUsd,
      at: Date.now(),
    },
    { authoritative },
  );
  return snap.usd;
}

/** Force-refresh and persist target(s) + our wallet snapshots (hourly). */
export async function refreshCopyFarmPortfolios(): Promise<void> {
  const cf = getCopyFarm();
  const targets: { addr: Address; slot: 1 | 2 }[] = [{ addr: getAddress(cf.target) as Address, slot: 1 }];
  if (cf.target2 && cf.target2.toLowerCase() !== cf.target.toLowerCase()) {
    targets.push({ addr: getAddress(cf.target2) as Address, slot: 2 });
  }
  for (const { addr, slot } of targets) {
    const known = slot === 2 ? cf.knownTargetNfts2 ?? [] : cf.knownTargetNfts ?? [];
    const extraV4 = known.filter((n) => n.protocol === "v4").map((n) => BigInt(n.tokenId));
    const extraV3 = known.filter((n) => n.protocol === "v3").map((n) => BigInt(n.tokenId));
    try {
      const usd = await estimatePortfolioUsd(COPY_CHAIN, addr, extraV4, extraV3, { force: true, knownSlot: slot });
      console.log(`[copyfarm] portfolio refresh target${slot === 2 ? "2" : ""} ${addr.slice(0, 8)}… $${usd.toFixed(0)}`);
    } catch (e) {
      console.warn("[copyfarm] portfolio refresh target", addr, e instanceof Error ? e.message.slice(0, 160) : e);
    }
  }
  try {
    const hot = getHotWalletAddress();
    const usd = await estimatePortfolioUsd(COPY_CHAIN, hot, [], [], { force: true });
    console.log(`[copyfarm] portfolio refresh ours ${hot.slice(0, 8)}… $${usd.toFixed(0)}`);
  } catch (e) {
    console.warn("[copyfarm] portfolio refresh ours", e instanceof Error ? e.message.slice(0, 160) : e);
  }
}

const nftIdMemo = new Map<string, { at: number; ids: bigint[] }>();

/** Explorer WAF/API-key block (403) atau down → skip explorer sementara. Anti retry-storm. */
let explorerDownUntil = 0;
/** 401/403/451 = WAF/API-key: bertahan sampai proses restart, bukan gangguan jaringan. */
let explorerBlocked = false;
/** Transisi ke blocked di-log sekali per proses (hindari spam 1x/15m). */
let explorerWarned = false;
/** HTTP terakhir dari fetchJsonRetry — untuk membedakan WAF vs gangguan. */
let explorerLastStatus = 0;

/** Scout pengganti explorer (WAF-blokir): Alchemy transfers + ownerOf, bounded & cached. */
const CF_SCOUT_MAX_IDS = Math.max(50, Number(process.env.CF_SCOUT_MAX_IDS) || 6000);
const CF_SCOUT_TTL_MS = Math.max(60_000, Number(process.env.CF_SCOUT_TTL_MS) || 30 * 60_000);
const CF_SCOUT_MIN_GAP_MS = Math.max(0, Number(process.env.CF_SCOUT_MIN_GAP_MS) || 60_000);
/** Batas tunggu scout di jalur refresh (force). Lane polling pakai 0 = background-only. */
const CF_SCOUT_WAIT_MS = Math.max(2_000, Number(process.env.CF_SCOUT_WAIT_MS) || 25_000);
const scoutMemo = new Map<string, { at: number; ids: bigint[] }>();
/** Throttle PER WALLET (bukan global): target1 yang lambat tak boleh bikin target2 buta. */
const scoutLastAt = new Map<string, number>();
const scoutInflight = new Set<string>();

/**
 * Ids yang BENAR-BENAR dipegang `owner` (bukan sekadar pernah ditransfer):
 * Alchemy transfers (bounded, newest-first) → verifikasi ownerOf via multicall.
 * budgetMs > 0 = tunggu (jalur force/refresh); 0 = jangan tahan lane polling,
 * cukup hangatkan di background lalu pakai cache yang ada.
 */
async function alchemyScoutNftIds(
  chainId: SupportedChainId,
  owner: Address,
  nftContract: Address,
  budgetMs = 0,
): Promise<bigint[]> {
  const key = `alchemy:${chainId}:${owner.toLowerCase()}:${nftContract.toLowerCase()}`;
  const memo = scoutMemo.get(key);
  if (memo && Date.now() - memo.at < CF_SCOUT_TTL_MS) return memo.ids;
  if (scoutInflight.has(key)) return memo?.ids ?? [];
  if (Date.now() - (scoutLastAt.get(key) ?? 0) < CF_SCOUT_MIN_GAP_MS) return memo?.ids ?? [];

  if (budgetMs <= 0) {
    // Lane polling (2s): nol blocking — hangatkan background, hasil masuk cache.
    scoutLastAt.set(key, Date.now());
    void alchemyScoutNftIds(chainId, owner, nftContract, CF_SCOUT_WAIT_MS).catch(() => [] as bigint[]);
    return memo?.ids ?? [];
  }

  scoutLastAt.set(key, Date.now());
  scoutInflight.add(key);
  const t0 = Date.now();
  try {
    const candidates = await alchemyContractTransferIds(chainId, nftContract, owner, {
      maxIds: CF_SCOUT_MAX_IDS,
      order: "desc",
      deadlineMs: budgetMs,
    });
    if (!candidates.length) return memo?.ids ?? [];
    const owned = await filterOwnedTokenIds(chainId, nftContract, owner.toLowerCase(), candidates.map((id) => id.toString()));
    scoutMemo.set(key, { at: Date.now(), ids: owned });
    if (owned.length) {
      saveV4IdIndex({
        owner: owner.toLowerCase(),
        chainId,
        ids: owned.map((id) => id.toString()),
        next: null,
        done: false,
        at: Date.now(),
      });
    }
    console.log(
      `[copyfarm] alchemy scout ${owner.slice(0, 8)}… candidates=${candidates.length} owned=${owned.length} ${Date.now() - t0}ms`,
    );
    return owned;
  } catch (e) {
    console.warn("[copyfarm] alchemy scout", e instanceof Error ? e.message.slice(0, 140) : e);
    return memo?.ids ?? [];
  } finally {
    scoutInflight.delete(key);
  }
}

async function fetchJsonRetry(url: string, tries = 4): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(6_000),
      });
      explorerLastStatus = res.status;
      // 401/403/451 = WAF / butuh API key → retry tidak akan menolong.
      if (res.status === 401 || res.status === 403 || res.status === 451) {
        explorerBlocked = true;
        return null;
      }
      if (res.status === 429 || res.status === 503) {
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
        continue;
      }
      if (!res.ok) return null;
      // Explorer hidup lagi → reset penanda blokir supaya peringatan bisa muncul lagi.
      if (explorerBlocked) {
        explorerBlocked = false;
        explorerWarned = false;
      }
      return rec(await res.json());
    } catch {
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  return null;
}

/** All v4 PositionManager tokenIds currently held by owner (Blockscout holder index). */
async function blockscoutNftIds(
  chainId: SupportedChainId,
  owner: Address,
  nftContract: Address,
  scoutBudgetMs = 0,
): Promise<bigint[]> {
  const key = `${chainId}:${owner.toLowerCase()}:${nftContract.toLowerCase()}`;
  const memo = nftIdMemo.get(key);
  if (memo && Date.now() - memo.at < 30 * 60 * 1000 && memo.ids.length >= 2000) {
    return memo.ids;
  }

  const disk = loadV4IdIndex(owner, chainId);
  // Explorer terblokir/down → index disk dulu; kalau tipis, scout Alchemy (bounded + cached).
  if (Date.now() < explorerDownUntil) {
    const fromDisk = (disk?.ids ?? []).map((id) => BigInt(id));
    const scout = await alchemyScoutNftIds(chainId, owner, nftContract, scoutBudgetMs).catch(() => [] as bigint[]);
    if (scout.length > fromDisk.length) {
      saveV4IdIndex({
        owner: owner.toLowerCase(),
        chainId,
        ids: scout.map((id) => id.toString()),
        next: null,
        done: false,
        at: Date.now(),
      });
      nftIdMemo.set(key, { at: Date.now(), ids: scout });
      return scout;
    }
    return fromDisk;
  }
  const base = CHAINS[chainId].explorer.replace(/\/$/, "");
  const seen = new Set<string>(disk?.ids ?? []);
  const ids: bigint[] = [...seen].map((id) => BigInt(id));
  let url: string | null =
    disk?.next && !disk.done
      ? `${base}/api/v2/tokens/${nftContract}/instances?${new URLSearchParams(disk.next).toString()}`
      : disk?.done && ids.length > 0
      ? null
      : `${base}/api/v2/tokens/${nftContract}/instances?holder_address_hash=${owner}`;
  let nextParams: Record<string, string> | null = disk?.next ?? null;
  for (let page = 0; page < 80 && url; page++) {
    let json = await fetchJsonRetry(url);
    if (!json) {
      // WAF/API-key (403) tidak sembuh dengan retry → jangan buang 5 request lagi.
      if (!explorerBlocked) {
        await new Promise((r) => setTimeout(r, 800));
        json = await fetchJsonRetry(url, 5);
      }
      if (!json) {
        explorerDownUntil = Date.now() + 15 * 60 * 1000;
        if (!explorerWarned) {
          explorerWarned = true;
          if (explorerBlocked) {
            console.warn(
              `[copyfarm] explorer WAF/API-key block (HTTP ${explorerLastStatus || 403}) → scout OFF, pakai Alchemy/RPC (15m)`,
            );
          } else {
            console.warn("[copyfarm] explorer tak terjangkau (gangguan) → skip explorer 15m", page, ids.length);
          }
        }
        // Explorer mati → jangan menyerah dengan 0 id: pakai scout Alchemy (bounded + cached).
        const scout = await alchemyScoutNftIds(chainId, owner, nftContract, scoutBudgetMs).catch(() => [] as bigint[]);
        for (const id of scout) {
          const s = id.toString();
          if (!seen.has(s)) {
            seen.add(s);
            ids.push(id);
          }
        }
        break;
      }
    }
    const items = Array.isArray(json.items) ? json.items : [];
    if (items.length === 0) break;
    for (const it of items) {
      const row = rec(it);
      const id = String(row.id ?? row.token_id ?? row.tokenId ?? "");
      if (!/^\d+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      ids.push(BigInt(id));
    }
    const next = rec(json.next_page_params);
    if (Object.keys(next).length === 0) {
      nextParams = null;
      url = null;
      break;
    }
    const qs = new URLSearchParams();
    const recNext: Record<string, string> = {};
    for (const [k, v] of Object.entries(next)) {
      if (v == null) continue;
      recNext[k] = String(v);
      qs.set(k, String(v));
    }
    nextParams = recNext;
    url = `${base}/api/v2/tokens/${nftContract}/instances?${qs.toString()}`;
    if (page % 5 === 0) {
      console.log(`[copyfarm] blockscout POSM page ${page} nfts=${ids.length}`);
      saveV4IdIndex({
        owner: owner.toLowerCase(),
        chainId,
        ids: [...seen],
        next: nextParams,
        done: false,
        at: Date.now(),
      });
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const done = url == null;
  saveV4IdIndex({
    owner: owner.toLowerCase(),
    chainId,
    ids: [...seen],
    next: nextParams,
    done,
    at: Date.now(),
  });
  console.log(
    `[copyfarm] v4 id-index ${owner.slice(0, 8)}… ${ids.length} (sumber=${explorerBlocked ? "alchemy-scout" : "blockscout"}${done ? " done" : " resume later"})`,
  );
  nftIdMemo.set(key, { at: Date.now(), ids });
  return ids;
}

function parseTimeMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v < 1e12 ? v * 1000 : v;
  }
  if (typeof v === "string" && v.trim()) {
    if (/^\d+$/.test(v)) {
      const n = Number(v);
      return n < 1e12 ? n * 1000 : n;
    }
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

async function blockscoutNftMintedAtMs(chainId: SupportedChainId, nft: Address, tokenId: bigint): Promise<number | null> {
  const base = CHAINS[chainId].explorer.replace(/\/$/, "");
  const instUrl = `${base}/api/v2/tokens/${nft}/instances/${tokenId.toString()}`;
  try {
    const res = await fetch(instUrl, { headers: { accept: "application/json" } });
    if (res.ok) {
      const j = rec(await res.json());
      const ms = parseTimeMs(j.timestamp) ?? parseTimeMs(j.created_at) ?? parseTimeMs(j.inserted_at) ?? parseTimeMs(rec(j.metadata).timestamp);
      if (ms) return ms;
    }
  } catch {
    /* try transfers */
  }
  try {
    const res = await fetch(`${base}/api/v2/tokens/${nft}/instances/${tokenId.toString()}/transfers?type=token_minting`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const j = rec(await res.json());
    const items = Array.isArray(j.items) ? j.items : [];
    const last = items[items.length - 1] ?? items[0];
    if (!last) return null;
    const row = rec(last);
    return parseTimeMs(row.timestamp) ?? parseTimeMs(rec(row.block).timestamp) ?? null;
  } catch {
    return null;
  }
}

async function blockscoutNativeUsd(chainId: SupportedChainId, owner: Address): Promise<number> {
  const base = CHAINS[chainId].explorer.replace(/\/$/, "");
  try {
    const res = await fetch(`${base}/api/v2/addresses/${owner}`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) return 0;
    const j = rec(await res.json());
    const raw = BigInt(String(j.coin_balance ?? j.coin_balance_usd ?? "0"));
    const px = (await getTokenPriceUsd(chainId, CHAINS[chainId].wrapped)) ?? 0;
    if (!px || raw === 0n) return 0;
    return humanToFloat(raw, 18) * px;
  } catch {
    return 0;
  }
}

type HeldNft = {
  key: string;
  protocol: "v3" | "v4";
  dex: DexId;
  tokenId: bigint;
  mintedAtMs?: number | null;
};

async function blockTimestampMs(chainId: SupportedChainId, blockNumber: bigint): Promise<number | null> {
  try {
    const block = await getPublicClient(chainId).getBlock({ blockNumber });
    return Number(block.timestamp) * 1000;
  } catch {
    return null;
  }
}

/** Recent mints to `owner` via eth_getLogs (Transfer from 0x0). Head range only. */
async function listRecentMints(chainId: SupportedChainId, owner: Address): Promise<HeldNft[]> {
  const { fromBlock, toBlock } = await recentLogWindow(chainId);
  const npm = resolveV3Contracts(chainId, "uniswap").npm;
  const posm = CHAINS[chainId].v4PositionManager;
  const [v3logs, v4logs] = await Promise.all([
    nftTransferLogs({
      chainId,
      nft: npm,
      from: ZERO,
      to: owner,
      fromBlock,
      toBlock,
    }),
    nftTransferLogs({
      chainId,
      nft: posm,
      from: ZERO,
      to: owner,
      fromBlock,
      toBlock,
    }),
  ]);
  const tsCache = new Map<string, number | null>();
  const stamp = async (bn: bigint) => {
    const k = bn.toString();
    if (!tsCache.has(k)) tsCache.set(k, await blockTimestampMs(chainId, bn));
    return tsCache.get(k) ?? null;
  };
  const out: HeldNft[] = [];
  const seen = new Set<string>();
  for (const [protocol, logs] of [
    ["v3", v3logs],
    ["v4", v4logs],
  ] as const) {
    for (const log of logs) {
      const key = `${protocol}:uniswap:${log.tokenId.toString()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        protocol,
        dex: "uniswap",
        tokenId: log.tokenId,
        mintedAtMs: await stamp(log.blockNumber),
      });
    }
  }
  return out;
}

async function loadHeldPosition(chainId: SupportedChainId, owner: Address, n: HeldNft): Promise<OnChainPosition | null> {
  if (n.protocol === "v4") {
    return getV4Position(chainId, n.tokenId, { owner });
  }
  const [p] = await loadV3PositionsBatched(chainId, [n.tokenId], n.dex);
  return p ?? null;
}

/** Mint time via recent eth_getLogs (Transfer from 0x0). Missing = older than lookback. */
async function nftMintedAtMs(chainId: SupportedChainId, protocol: "v3" | "v4", dex: DexId, tokenId: bigint): Promise<number | null> {
  const nft = protocol === "v4" ? CHAINS[chainId].v4PositionManager : resolveV3Contracts(chainId, dex).npm;
  const { fromBlock, toBlock } = await recentLogWindow(chainId);
  const logs = await nftTransferLogs({
    chainId,
    nft,
    from: ZERO,
    fromBlock,
    toBlock,
  });
  const hit = logs.filter((l) => l.tokenId === tokenId).at(-1);
  if (!hit) return null;
  return blockTimestampMs(chainId, hit.blockNumber);
}

export async function listTargetV3Positions(chainId: SupportedChainId, owner: Address, extraIds: bigint[] = []): Promise<OnChainPosition[]> {
  const fromNpm = await listNpmTokenIds(chainId, "uniswap", owner).catch(() => [] as bigint[]);
  const uniq = new Set<string>();
  const ids: bigint[] = [];
  for (const id of [...fromNpm, ...extraIds]) {
    const k = id.toString();
    if (uniq.has(k)) continue;
    uniq.add(k);
    ids.push(id);
  }
  if (ids.length === 0) return [];
  return loadV3PositionsBatched(chainId, ids, "uniswap");
}

type ClassifyDeps = {
  probe: typeof probeLiveLiquidity;
  load: typeof loadV4IdIndex;
  save: typeof saveV4IdIndex;
  now: () => number;
};

/**
 * Klasifikasi liveness INKREMENTAL untuk id-index target (anti hidrasi shell kosong).
 *
 * Masalah: id-index target bisa berisi ribuan POSM NFT yang sudah kosong
 * (liquidity 0) — contoh terukur 2026-10-09: 4.534 id shell → `getV4PositionsBatch`
 * membakar 28.134 ms tiap refresh per jam, padahal live = 0.
 *
 * Aturan klasifikasi (dipersist di file index, tanpa menghapus daftar kandidat):
 *  - id BARU (belum pernah diklasifikasi) → selalu diprobe;
 *  - id live lama → diprobe ulang setiap CF_IDINDEX_LIVE_TTL_MS (default 10 mnt);
 *  - id mati lama → diprobe ulang setiap CF_DEAD_REPROBE_MS (default 6 jam)
 *    agar shell yang dihidupkan lagi tetap tertangkap;
 *  - bila probe TIDAK otoritatif (readFails > 0) → klasifikasi lama dipertahankan
 *    (tanpa trim) = perilaku lama, nol regresi.
 *
 * Saklar: CF_IDINDEX_TRIM=off → jalur lama (probe penuh tiap panggilan).
 */
export async function classifyTargetIds(
  chainId: SupportedChainId,
  owner: Address,
  posm: Address,
  candidates: bigint[],
  deps: Partial<ClassifyDeps> = {},
): Promise<{ live: bigint[]; authoritative: boolean; probed: number }> {
  const probe = deps.probe ?? probeLiveLiquidity;
  const load = deps.load ?? loadV4IdIndex;
  const save = deps.save ?? saveV4IdIndex;
  const now = deps.now ?? (() => Date.now());
  const flag = String(process.env.CF_IDINDEX_TRIM ?? "on").toLowerCase();
  const trim = !(flag === "off" || flag === "0" || flag === "false");
  const liveTtl = Math.max(0, Number(process.env.CF_IDINDEX_LIVE_TTL_MS ?? 10 * 60 * 1000));
  const deadReprobe = Math.max(liveTtl, Number(process.env.CF_DEAD_REPROBE_MS ?? 6 * 60 * 60 * 1000));
  const tag = `${owner.slice(0, 8)}…`;

  const idx = trim ? load(owner, chainId) : null;
  if (!idx) {
    const p = await probe(chainId, posm, candidates);
    return { live: p.live, authoritative: p.readFails === 0, probed: candidates.length };
  }

  const livePrev = new Set(idx.live ?? []);
  const deadPrev = new Set(idx.dead ?? []);
  const liveNow = candidates.filter((id) => livePrev.has(id.toString()));
  const fresh = candidates.filter((id) => !livePrev.has(id.toString()) && !deadPrev.has(id.toString()));
  const stamp = idx.liveAt ?? 0;

  const toProbe: bigint[] = [...fresh];
  if (now() - stamp > liveTtl) toProbe.push(...liveNow);
  if (now() - stamp > deadReprobe) for (const d of deadPrev) toProbe.push(BigInt(d));
  const uniq = [...new Map(toProbe.map((id) => [id.toString(), id])).values()];

  if (!uniq.length) {
    console.log(
      `[copyfarm] v4 liveness ${tag} candidat=${candidates.length} live=${liveNow.length} probe=0 (cache ${Math.round((now() - stamp) / 1000)}s)`,
    );
    return { live: liveNow, authoritative: true, probed: 0 };
  }

  let p: LivenessProbe | null = null;
  try {
    p = await probe(chainId, posm, uniq);
  } catch (e) {
    console.warn("[copyfarm] v4 liveness probe", e instanceof Error ? e.message.slice(0, 100) : e);
  }
  if (!p || p.readFails > 0) {
    console.warn(
      `[copyfarm] v4 liveness ${tag} probe tak otoritatif (fails=${p ? p.readFails : "err"} probe=${uniq.length}) → klasifikasi lama dipertahankan`,
    );
    return {
      live: [...new Set([...liveNow, ...(p?.live ?? [])].map((id) => id.toString()))].map((s) => BigInt(s)),
      authoritative: false,
      probed: uniq.length,
    };
  }

  const probedSet = new Set(uniq.map((id) => id.toString()));
  const liveNext = new Set<string>();
  for (const id of liveNow) if (!probedSet.has(id.toString())) liveNext.add(id.toString());
  for (const id of p.live) liveNext.add(id.toString());
  const deadNext = new Set<string>();
  for (const d of deadPrev) if (!probedSet.has(d) && !liveNext.has(d)) deadNext.add(d);
  for (const s of probedSet) if (!liveNext.has(s)) deadNext.add(s);

  const live = [...liveNext].map((s) => BigInt(s)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  save({ ...idx, live: live.map((id) => id.toString()), dead: [...deadNext], liveAt: now(), at: now() });
  console.log(
    `[copyfarm] v4 liveness ${tag} candidat=${candidates.length} probe=${uniq.length} live=${live.length} dead=${deadNext.size} ${p.ms}ms otoritatif`,
  );
  return { live, authoritative: true, probed: uniq.length };
}

/**
 * Otoritas scan posisi target (per owner+chain).
 *
 * `true` HANYA bila jalur discovery membuktikan set id live lengkap (liveness probe
 * readFails === 0) DAN hidrasi posisi sukses. Dipakai `putCachedPortfolio` untuk
 * memutuskan apakah angka LP (termasuk 0) boleh menimpa cache lama — tanpa ini,
 * target yang benar-benar keluar semua akan terus tampil dengan LP hantu.
 */
const scanAuthority = new Map<string, { at: number; authoritative: boolean }>();
const SCAN_AUTH_TTL_MS = 10 * 60_000;

function scanKey(chainId: SupportedChainId, owner: Address): string {
  return `${chainId}:${owner.toLowerCase()}`;
}

/** Catat otoritas hasil scan terakhir untuk owner. */
export function markScanAuthority(chainId: SupportedChainId, owner: Address, authoritative: boolean): void {
  scanAuthority.set(scanKey(chainId, owner), { at: Date.now(), authoritative });
}

/** Otoritas scan terakhir bila masih segar, else undefined = perilaku lama. */
export function getScanAuthority(chainId: SupportedChainId, owner: Address): boolean | undefined {
  const hit = scanAuthority.get(scanKey(chainId, owner));
  if (!hit) return undefined;
  if (Date.now() - hit.at > SCAN_AUTH_TTL_MS) return undefined;
  return hit.authoritative;
}

export async function listTargetV4Positions(
  chainId: SupportedChainId,
  owner: Address,
  extraIds: bigint[] = [],
  opts: { scoutBudgetMs?: number } = {},
): Promise<OnChainPosition[]> {
  const posm = CHAINS[chainId].v4PositionManager;
  const fromScout = await blockscoutNftIds(chainId, owner, posm, opts.scoutBudgetMs ?? 0).catch(() => [] as bigint[]);
  const extra = [...new Set([...extraIds, ...fromScout].map((id) => id.toString()))].map((id) => BigInt(id));
  let ids: bigint[] = extra;
  let enumOk = true;
  if (fromScout.length < 50) {
    try {
      ids = await listOwnedV4TokenIds(chainId, owner, extra);
    } catch (e) {
      console.warn("[copyfarm] v4 owned ids", e instanceof Error ? e.message.slice(0, 120) : e);
      enumOk = false; // enumerasi id gagal → daftar kandidat bisa tak lengkap
    }
  }
  let authoritative = false;
  try {
    const cls = await classifyTargetIds(chainId, owner, posm, ids);
    if (cls.authoritative || cls.live.length) ids = cls.live;
    authoritative = enumOk && cls.authoritative;
  } catch (e) {
    console.warn("[copyfarm] v4 liquidity filter", e instanceof Error ? e.message.slice(0, 120) : e);
    authoritative = false;
  }
  console.log(
    `[copyfarm] v4 ${owner.slice(0, 8)}… scout=${fromScout.length} liveIds=${ids.length}${ids.length ? "" : " (tak ada id live → hidrasi dilewati)"} auth=${authoritative ? "yes" : "no"}`,
  );
  if (!ids.length) {
    markScanAuthority(chainId, owner, authoritative);
    return [];
  }
  const out: OnChainPosition[] = [];
  const skipOwnerCheck = fromScout.length >= 50;
  // Multicall3: semua id sekaligus (~4 panggilan RPC) alih-alih 5-6 read per posisi.
  try {
    const { getV4PositionsBatch } = await import('./v4Batch.js');
    const map = await getV4PositionsBatch(chainId, ids, { owner, skipOwnerCheck });
    for (const id of ids) {
      const p = map.get(id.toString());
      if (p && p.liquidity > 0n) out.push(p);
    }
    markScanAuthority(chainId, owner, authoritative);
    return out;
  } catch (e) {
    console.warn("[copyfarm] v4 batch", e instanceof Error ? e.message.slice(0, 120) : e);
    out.length = 0;
    authoritative = false; // hidrasi gagal → hasil bisa parsial, jangan klaim lengkap
  }
  // Fallback: jalur lama per-posisi (semantik error identik).
  let fallbackErr = false;
  const CONC = 6;
  for (let i = 0; i < ids.length; i += CONC) {
    const chunk = ids.slice(i, i + CONC);
    const got = await Promise.all(
      chunk.map(async (id) => {
        try {
          const p = await getV4Position(chainId, id, { owner, skipOwnerCheck });
          return p && p.liquidity > 0n ? p : null;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn("[copyfarm] v4 pos", id.toString(), msg.slice(0, 80));
          fallbackErr = true; // satu read gagal → set hasil tak otoritatif
          return null;
        }
      }),
    );
    for (const p of got) if (p) out.push(p);
  }
  markScanAuthority(chainId, owner, authoritative && !fallbackErr);
  return out;
}

export async function listTargetPositions(
  chainId: SupportedChainId,
  owner: Address,
  extraV4Ids: bigint[] = [],
  extraV3Ids: bigint[] = [],
  opts: { scoutBudgetMs?: number } = {},
): Promise<OnChainPosition[]> {
  let v3Ok = true;
  const [v3, v4] = await Promise.all([
    listTargetV3Positions(chainId, owner, extraV3Ids).catch((e) => {
      console.warn("[copyfarm] v3 list", e instanceof Error ? e.message : e);
      v3Ok = false;
      return [] as OnChainPosition[];
    }),
    listTargetV4Positions(chainId, owner, extraV4Ids, opts).catch((e) => {
      console.warn("[copyfarm] v4 list", e instanceof Error ? e.message : e);
      markScanAuthority(chainId, owner, false);
      return [] as OnChainPosition[];
    }),
  ]);
  // v3 gagal → set posisi tidak lengkap, walau v4 otoritatif.
  if (!v3Ok) markScanAuthority(chainId, owner, false);
  return [...v3, ...v4];
}

function isRpcBlip(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /RPC Request failed|HTTP request failed|timeout|timed out|429|403|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed|Failed to fetch|network|Just a moment|Cloudflare/i.test(
    msg,
  );
}

async function positionLiquidity(chainId: SupportedChainId, protocol: "v3" | "v4", dex: DexId, tokenId: bigint): Promise<bigint> {
  const client = getPublicClient(chainId);
  if (protocol === "v4") {
    return (await client.readContract({
      address: CHAINS[chainId].v4PositionManager,
      abi: v4PositionManagerAbi,
      functionName: "getPositionLiquidity",
      args: [tokenId],
    })) as bigint;
  }
  const pos = (await client.readContract({
    address: resolveV3Contracts(chainId, dex).npm,
    abi: npmAbi,
    functionName: "positions",
    args: [tokenId],
  })) as readonly unknown[];
  return pos[7] as bigint;
}

/** True if the target still has a live LP (owns the NFT *and* liquidity > 0).
 * v4 close is usually DECREASE+TAKE, not burn — ownerOf stays the target. */
async function stillOwned(chainId: SupportedChainId, protocol: "v3" | "v4", dex: DexId, tokenId: bigint, owner: Address): Promise<boolean> {
  const client = getPublicClient(chainId);
  const nft = protocol === "v4" ? CHAINS[chainId].v4PositionManager : resolveV3Contracts(chainId, dex).npm;
  try {
    const who = await client.readContract({
      address: nft,
      abi: npmAbi,
      functionName: "ownerOf",
      args: [tokenId],
    });
    if ((who as string).toLowerCase() !== owner.toLowerCase()) return false;
  } catch (e) {
    // RPC flake ≠ burned NFT. Only treat revert (token gone / not owner) as closed.
    if (isRpcBlip(e)) {
      console.warn("[copyfarm] ownerOf rpc, assuming still open", tokenId.toString(), e instanceof Error ? e.message.slice(0, 120) : e);
      return true;
    }
    return false;
  }
  try {
    const liq = await positionLiquidity(chainId, protocol, dex, tokenId);
    if (liq === 0n) {
      console.log(`[copyfarm] target #${tokenId.toString()} empty shell (liq=0) — treating as closed`);
      return false;
    }
    return true;
  } catch (e) {
    // Any failed liquidity read (RPC, ABI, revert) → keep open.
    // Only a successful liq=0 means the target actually exited.
    console.warn("[copyfarm] liquidity read failed, assuming still open", tokenId.toString(), e instanceof Error ? e.message.slice(0, 120) : e);
    return true;
  }
}

const RECONCILE_MS = Math.max(60_000, Number(process.env.COPY_FARM_RECONCILE_MS) || 5 * 60_000);
const reconcileCheckedAt = new Map<string, number>();
/** Cross-target sweep: link milik target yang tidak lagi dipantau tetap harus dipensiunkan
 * kalau NFT kita sudah gone on-chain — kalau tidak, link stuck "open" selamanya dan memakan
 * slot maxOpenCopies (kasus 24/10: 14 link basi mengunci gate padahal real open 1).
 * Cadence lebih jarang dari reconcile aktif karena ini sweep latar, bukan jalur utama. */
const RECONCILE_X_MS = Math.max(RECONCILE_MS, Number(process.env.COPY_FARM_RECONCILE_X_MS) || 60 * 60_000);

/**
 * True when every NFT behind a copy link is gone on-chain — the position was exited outside
 * copy-farm (manual /close, TP, ladder) while the target kept its LP. A failed read returns
 * "unknown": never retire a link on an RPC blip, and never while `tokensOwed` remains
 * (those tokens still need the close path's zapout).
 */
async function ourSideStatus(link: CopyFarmLink): Promise<"gone" | "live" | "unknown"> {
  let alive = 0;
  for (const id of link.ourTokenIds) {
    try {
      const p =
        link.protocol === "v4"
          ? await getV4Position(link.chainId, BigInt(id))
          : await getPosition(link.chainId, BigInt(id), link.dex ?? "uniswap");
      if (!p) continue;
      const owed = (p.tokensOwed0 ?? 0n) + (p.tokensOwed1 ?? 0n);
      if (p.liquidity > 0n || owed > 0n) alive++;
    } catch {
      return "unknown";
    }
  }
  return alive === 0 ? "gone" : "live";
}

/**
 * Local bookkeeping still says one of our NFTs is open → no need to read the chain. Keeps the
 * reconcile probe cheap: it only fires when the local state already looks exited. On any
 * doubt (db error) it returns true = "still open" so we skip the probe instead of guessing.
 */
function ourSideLooksOpenLocally(link: CopyFarmLink): boolean {
  try {
    const open = new Set(listTrackedTokenIds(link.chainId, "open"));
    return link.ourTokenIds.some((id) => open.has(id));
  } catch {
    return true;
  }
}

/**
 * Cross-target stale sweep (fix 24/10): link milik wallet target yang TIDAK lagi dipantau
 * tidak pernah disentuh reconcile per-target di pollCopyFarmForTarget (filter target-skip),
 * jadi kalau NFT kita diburn di luar bot (manual /close, TP, dst) link-nya stuck "open"
 * selamanya dan memakan slot maxOpenCopies. Sweep ini memensiunkan link begitu semua NFT
 * kita gone on-chain — bookkeeping only, tanpa notifikasi, fail-closed (probe "unknown"
 * membiarkan link open), dan link close_failed tetap di antrean retry. Cadence pakai
 * RECONCILE_X_MS (default 1 jam) via map reconcileCheckedAt yang sama (id link unik,
 * tak pernah diproses dua jalur sekaligus karena watched vs non-watched saling eksklusif).
 */
async function retireStaleCrossTargetLinks(): Promise<string[]> {
  const notes: string[] = [];
  const cf = getCopyFarm();
  const watched = new Set(copyFarmTargets());
  const now = Date.now();
  for (const link of cf.links) {
    if (link.status !== "open") continue;
    if (watched.has(link.target.toLowerCase())) continue;
    if (now - (reconcileCheckedAt.get(link.id) ?? 0) < RECONCILE_X_MS) continue;
    reconcileCheckedAt.set(link.id, now);
    if ((await ourSideStatus(link)) !== "gone") continue;
    const retired: CopyFarmLink = {
      ...link,
      status: "closed",
      closedAt: now,
      closeAttempts: 0,
    };
    delete retired.closeError;
    delete retired.lastCloseAttemptAt;
    upsertCopyFarmLink(retired);
    appendCopyFarmLog({
      kind: "closed",
      target: link.target,
      key: `${link.protocol}:${link.dex}:${link.targetTokenIds[0] ?? ""}`,
      chainId: link.chainId,
      protocol: link.protocol,
      dex: link.dex,
      targetTokenId: link.targetTokenIds[0],
      ourTokenIds: link.ourTokenIds,
      pool: link.pool,
      side: link.side,
      widthPercent: link.widthPercent,
      targetPct: link.targetPct,
      why: "OUT — ours already closed outside copy-farm (cross-target stale sweep)",
    });
    notes.push(
      `sweep: ours ${link.ourTokenIds.map((x) => `#${x}`).join(", ")} gone on-chain (target ${link.target.slice(0, 10)}… tak dipantau) → link closed`,
    );
    console.log(`[copyfarm] sweep link ${link.id} — ours gone, target tak dipantau, marked closed`);
  }
  return notes;
}

/**
 * Our-position links for a copy link — the manual exit path (survives a dead bot path,
 * a position missing from the /close menu, or an auto-close that will not retry).
 * Pool links are intentionally NOT shown (operator preference: position link only).
 */
export function copyFarmManualLinks(
  l: Pick<CopyFarmLink, "chainId" | "protocol" | "dex" | "pool" | "ourTokenIds">,
): string[] {
  const out: string[] = [];
  const ids = l.ourTokenIds.filter((x) => /^\d+$/.test(x));
  if (ids.length) {
    out.push(
      `🔗 ` +
        ids
          .map((id) => `<a href="${uniswapPositionUrl(l.chainId, id, l.protocol, l.dex)}">ours #${id}</a>`)
          .join("  ·  "),
    );
  }
  return out;
}

export async function analyzePosition(
  p: OnChainPosition,
  target: Address,
  targetPortfolioUsd: number,
  ourPortfolioUsd: number,
  maxTaxPct: number,
  minUsd: number,
  minSideRangePct = 50,
  mintedAtMsHint?: number | null,
  maxCopyEth = 0,
  maxCopyUsdg = 0,
  maxTop10Pct = 0,
): Promise<CopyAnalysis> {
  const side = rangeSide(p);
  const widthPercent = widthPercentFromTicks(p.tickLower, p.tickUpper);
  const sideRangePct = sideRangePercent(p);
  // Dual-side mode (operator pref strategy='dual'): in-range targets become copyable
  // (both tokens, exact target ticks). Off = legacy behaviour (in-range always skipped).
  const cfPrefs = getCopyFarm().operatorUserId != null ? getUserPrefs(getCopyFarm().operatorUserId!) : null;
  const dualMode = cfPrefs?.strategy === "dual";
  const dualInRange = dualMode && side === "in-range";
  const bidaskMode = cfPrefs?.strategy === "bidask";
  const bidaskSplit = bidaskMode && side === "in-range" && !dualInRange;
  const t0As = asToken(p.token0, p.chainId);
  const t1As = asToken(p.token1, p.chainId);
  const core0 = isCoreAsset(p.chainId, t0As);
  const core1 = isCoreAsset(p.chainId, t1As);
  let depositIsToken0 = side === "above";
  if (dualInRange) {
    // Fund dual from the stable core side (USDG/USDC/USDT). WETH falls through on purpose:
    // ETH-side deposits are gated off for copy-farm ("ETH LP copies disabled").
    const stable0 = core0 && !isEthDeposit(p.chainId, t0As);
    const stable1 = core1 && !isEthDeposit(p.chainId, t1As);
    if (stable0 && !stable1) depositIsToken0 = true;
    else if (stable1 && !stable0) depositIsToken0 = false;
    else if (core0 && !core1) depositIsToken0 = true;
    else if (core1 && !core0) depositIsToken0 = false;
    else if (!core0) depositIsToken0 = false;
    else depositIsToken0 = true;
  }
  // Bid-ask in-range split (operator pref strategy='bidask'): copy the range as two
  // single-sided halves cut at spot — bid leg funded from core (USDG), ask leg funded
  // from the token already held — each minted as its own single-sided ladder.
  let splitLegs: CopySplitLeg[] | undefined;
  let splitError: string | undefined;
  if (bidaskSplit) {
    try {
      let ts = Number(p.poolKey?.tickSpacing ?? 0);
      if (!ts && p.poolId) ts = (await resolveV4PoolKeyFromId(p.chainId, p.poolId))?.tickSpacing ?? 0;
      if (!ts) throw new Error("pool tickSpacing unavailable");
      const plan = splitInRangeLegs({
        currentTick: p.currentTick,
        tickSpacing: ts,
        tickLower: p.tickLower,
        tickUpper: p.tickUpper,
      });
      const halves = [plan.lower, plan.upper];
      const tokens = halves.map((h) => asToken(h.depositIsToken0 ? p.token0 : p.token1, p.chainId));
      const coreIdx = tokens.findIndex((t) => isCoreAsset(p.chainId, t) && !isEthDeposit(p.chainId, t));
      if (coreIdx < 0) throw new Error("tidak ada leg stable/core (ETH leg disabled)");
      const metas = await Promise.all(tokens.map((t) => getTokenMeta(p.chainId, t)));
      splitLegs = halves.map((h, i) => ({
        kind: i === coreIdx ? ("bid" as const) : ("ask" as const),
        depositToken: tokens[i]!,
        depositSymbol: metas[i]!.symbol,
        depositIsToken0: h.depositIsToken0,
        tickLower: h.tickLower,
        tickUpper: h.tickUpper,
        usdFrac: h.valueFrac,
        usd: 0,
        human: 0,
      }));
      // Legacy gate/messaging fields (deposit token, human size) follow the core leg.
      depositIsToken0 = halves[coreIdx]!.depositIsToken0;
    } catch (e) {
      splitError = e instanceof Error ? e.message : String(e);
      splitLegs = undefined;
    }
  }
  const depositToken = asToken(depositIsToken0 ? p.token0 : p.token1, p.chainId);
  const depMeta = await getTokenMeta(p.chainId, depositToken);
  const orientation = resolvePriceOrientation({
    symbol0: p.symbol0,
    symbol1: p.symbol1,
  });
  const sideNote =
    side === "in-range"
      ? dualInRange
        ? "IN RANGE — dual-side copy (both tokens, target ticks)"
        : splitLegs
          ? `IN RANGE — bid-ask split: bid ${splitLegs.find((l) => l.kind === "bid")?.depositSymbol ?? "?"} + ask ${splitLegs.find((l) => l.kind === "ask")?.depositSymbol ?? "?"} (single-sided halves, no swap)`
          : "IN RANGE (both tokens) — skip single-sided copy"
      : describeSingleSidedSide({
          side,
          orientation,
          depositSymbol: depMeta.symbol,
          baseSymbol: orientation.baseSymbol,
          quoteSymbol: orientation.quoteSymbol,
        });
  const rangeLine = formatCompactRange({
    chainId: p.chainId,
    token0: p.token0,
    token1: p.token1,
    decimals0: p.decimals0,
    decimals1: p.decimals1,
    symbol0: p.symbol0,
    symbol1: p.symbol1,
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    currentTick: p.currentTick,
  });

  const positionUsd = p.valueUsd;
  const targetPct = targetPortfolioUsd > 0 ? (positionUsd / targetPortfolioUsd) * 100 : 0;
  let copyUsd = ourPortfolioUsd * (targetPct / 100);
  const px = (await getTokenPriceUsd(p.chainId, depositToken)) ?? 0;
  let copyHuman = px > 0 ? copyUsd / px : 0;
  let copyCapped = false;
  let copyCapHuman: number | undefined;
  const capHuman = maxHumanForDeposit(p.chainId, depositToken, maxCopyEth, maxCopyUsdg);
  if (!splitLegs && capHuman > 0 && copyHuman > capHuman) {
    copyCapHuman = capHuman;
    copyHuman = capHuman;
    copyUsd = px > 0 ? copyHuman * px : copyUsd;
    copyCapped = true;
  }
  if (splitLegs) {
    // Per-leg budgets follow the target's token-value split at the live tick;
    // the max-copy cap applies to the core (bid) leg only.
    const legPx = await Promise.all(splitLegs.map((l) => getTokenPriceUsd(p.chainId, l.depositToken)));
    const legPrices = legPx.map((x) => x ?? 0);
    for (const [i, leg] of splitLegs.entries()) {
      leg.usd = copyUsd * leg.usdFrac;
      leg.human = legPrices[i]! > 0 ? leg.usd / legPrices[i]! : 0;
    }
    const coreIdx = splitLegs.findIndex((l) => l.kind === "bid");
    const coreLeg = splitLegs[coreIdx]!;
    if (capHuman > 0 && coreLeg.human > capHuman) {
      coreLeg.usd *= capHuman / coreLeg.human;
      coreLeg.human = capHuman;
      copyCapHuman = capHuman;
      copyCapped = true;
    }
    copyUsd = splitLegs.reduce((s, l) => s + l.usd, 0);
    copyHuman = coreLeg.human;
  }

  const mintedAt = mintedAtMsHint !== undefined ? mintedAtMsHint : await nftMintedAtMs(p.chainId, p.protocol, p.dex ?? "uniswap", p.tokenId);
  const ageMs = mintedAt == null ? null : Math.max(0, Date.now() - mintedAt);
  const maxAgeSec = Math.round(COPY_MAX_AGE_MS / 1000);
  const outOfRange = side === "above" || side === "below";

  let skipReason: string | undefined = splitError ? `bid-ask split: ${splitError}` : undefined;
  // Age gate only for in-range (or unknown-side) mints. OOR bids stay copyable
  // past COPY_MAX_AGE_MS while still outside the range.
  if (!skipReason && !outOfRange) {
    if (ageMs == null) {
      skipReason = `mint older than ${maxAgeSec}s (or mint tx not in recent blocks)`;
    } else if (ageMs > COPY_MAX_AGE_MS) {
      skipReason = `age ${Math.round(ageMs / 1000)}s > ${maxAgeSec}s`;
    }
  }

  const security: SecurityVerdict = skipReason
    ? { ok: true, lines: [] }
    : await checkMemeSecurity(p.chainId, p.token0, p.token1, maxTaxPct, {
        maxTop10Pct,
      });

  // CF_COPY_SEC_BYPASS: loloskan kategori kegagalan cek keamanan yang diizinkan
  // operator (default OFF = fail-closed, perilaku lama). Flag keras honeypot /
  // can't sell / blacklist TIDAK PERNAH diloloskan — lihat src/chain/copySecBypass.ts.
  const secBypassMode = effectiveSecBypassMode(getCopyFarm().secBypassMode);
  if (!skipReason && security.ok === false && copySecBypassMatches(secBypassMode, security)) {
    console.warn(`[copyfarm] security bypass dipakai (${secBypassMode.join(",")}) · ${security.reason ?? "?"} · ${security.symbol ?? security.meme ?? "?"}`);
    Object.assign(security, { ok: true, bypassed: true });
  }

  if (!skipReason) {
    // Keamanan token diperiksa LEBIH DULU oleh gateFailure() — jangan pernah
    // menaruh cek keamanan di ujung rantai else-if (bug 2026-10-09).
    skipReason = gateFailure({
      securityOk: security.ok,
      securityReason: security.reason,
      side,
      isEthDeposit: isEthDeposit(p.chainId, depositToken),
      isCoreAsset: isCoreAsset(p.chainId, depositToken),
      depositSymbol: depMeta.symbol,
      sideRangePct,
      widthPercent,
      minSideRangePct,
      copyHuman,
      dualInRange,
      splitInRange: !!splitLegs,
    });
    // Dual-side meme-exposure cap: value share of the meme side at live tick must
    // stay under CF_DUAL_MAX_MEME_PCT (pure math, no RPC). Range near one edge =
    // almost all value in one token → skip even though the shape is copyable.
    if (!skipReason && dualInRange) {
      try {
        const sh = dualValueShares({ currentTick: p.currentTick, tickLower: p.tickLower, tickUpper: p.tickUpper });
        const memoFrac = core0 && core1 ? 0 : core0 ? sh.token1Frac : core1 ? sh.token0Frac : sh.token1Frac;
        if (memoFrac * 100 > CF_DUAL_MAX_MEME_PCT) {
          skipReason = `dual meme exposure ${(memoFrac * 100).toFixed(0)}% > cap ${CF_DUAL_MAX_MEME_PCT}%`;
        }
      } catch (e) {
        skipReason = `dual share error: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }

  const meme = security.meme ?? pickMemeToken(p.chainId, p.token0, p.token1);
  const gmgn = meme
    ? await fetchGmgnStudyForToken({
        chainId: p.chainId,
        token: meme,
        poolFee: p.fee,
        poolAddress: p.poolAddress ? String(p.poolAddress) : undefined,
        symbol: security.symbol,
        stats: security.stats,
      })
    : undefined;
  // Gate #3 (audit 02/11 probe 9-13): pool fee/TVL 24h zona 30-45% = fill-bait (−$19/pos vs −$5
  // luar zona; replay kausal +$1.388, Okt murni −$2,3). Data diambil dari studi GMGN yang SAMA
  // dgn yang dicatat di jurnal — causal by construction. Fail-open: data hilang = lolos.
  if (!skipReason && gmgn?.feeTvl24hPct != null) {
    skipReason = feeTvlSkipReason(gmgn.feeTvl24hPct);
  }
  const draft: Omit<CopyAnalysis, "why"> = {
    position: p,
    key: positionKey(p),
    target: String(target),
    side,
    widthPercent,
    sideRangePct,
    depositToken,
    depositSymbol: depMeta.symbol,
    positionUsd,
    targetPortfolioUsd,
    targetPct,
    ourPortfolioUsd,
    copyUsd,
    copyHuman,
    copyCapped,
    copyCapHuman,
    security,
    sideNote,
    rangeLine,
    skipReason,
    ageMs,
    gmgn,
    splitLegs,
  };
  const splitWhy =
    splitLegs && !skipReason
      ? `split bid/ask (` +
        splitLegs
          .map((l) => `${l.kind} ${l.depositSymbol} $${l.usd.toFixed(l.usd >= 10 ? 0 : 2)}${l.human > 0 ? "" : " — unpriced, leg skipped"}`)
          .join(" + ") +
        `)`
      : "";
  const why = [buildEntryWhy(draft), splitWhy, gmgn?.why].filter(Boolean).join("\n");
  return { ...draft, why };
}

/** One-line study note: why we entered or skipped. */
export function buildEntryWhy(
  a: Pick<
    CopyAnalysis,
    "skipReason" | "sideRangePct" | "widthPercent" | "depositSymbol" | "targetPct" | "positionUsd" | "targetPortfolioUsd" | "copyCapped" | "security" | "ageMs"
  >,
): string {
  if (a.skipReason) return `SKIP — ${a.skipReason}`;
  const dump = a.sideRangePct < 0 ? `dump ${a.sideRangePct.toFixed(1)}% into range` : `pump +${a.sideRangePct.toFixed(1)}% into range`;
  const ageSec = a.ageMs != null ? Math.round(a.ageMs / 1000) : null;
  const lateOor = a.ageMs != null && a.ageMs > COPY_MAX_AGE_MS ? " (late OOR ok)" : "";
  const age = ageSec != null ? `${ageSec}s old${lateOor}` : "age unknown";
  const cap = a.copyCapped ? "; our size capped" : "";
  return (
    `IN — single-sided ${a.depositSymbol} bid, ${dump}, ` +
    `width ${a.widthPercent.toFixed(1)}%, ` +
    `${a.targetPct.toFixed(2)}% of their AUM ` +
    `(${formatUsd(a.positionUsd)} / ${formatUsd(a.targetPortfolioUsd)}), ` +
    `security ${a.security.ok ? "PASS" : "FAIL"}, ${age}${cap}`
  );
}

function compactUsd(n: number | undefined): string | undefined {
  if (n == null || !Number.isFinite(n) || n <= 0) return undefined;
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}k`;
  return `$${n >= 1 ? n.toFixed(0) : n.toFixed(2)}`;
}

function signedPct(n: number | undefined): string | undefined {
  if (n == null || !Number.isFinite(n)) return undefined;
  return `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
}

function tokenAgeLabel(hours: number | undefined): string | undefined {
  if (hours == null || !Number.isFinite(hours) || hours < 0) return undefined;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m old`;
  if (hours < 48) return `${hours.toFixed(1)}h old`;
  return `${(hours / 24).toFixed(1)}d old`;
}

function numField(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (v == null || v === "") continue;
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function gmgnErrorShort(msg: string): string {
  if (/AUTH_TIMESTAMP_EXPIRED|timestamp expired/i.test(msg)) {
    return "AUTH_TIMESTAMP_EXPIRED (sync Windows clock)";
  }
  if (/401|unauthorized|api.?key/i.test(msg)) return "GMGN auth failed";
  return msg.replace(/\s+/g, " ").slice(0, 120);
}

function formatGmgnWhy(s: CopyFarmGmgnStudy): string {
  const bits: string[] = [];
  if (s.symbol) bits.push(`$${s.symbol}`);
  if (s.feeTvl24hPct != null) bits.push(`fee/TVL 24h ${s.feeTvl24hPct.toFixed(2)}%`);
  if (s.feeAprPct != null) {
    bits.push(`APR ~${s.feeAprPct >= 10 ? s.feeAprPct.toFixed(0) : s.feeAprPct.toFixed(1)}%`);
  }
  if (s.volTvl24h != null) bits.push(`vol/TVL ${s.volTvl24h.toFixed(1)}x`);
  const liq = compactUsd(s.liquidityUsd);
  if (liq) bits.push(`liq ${liq}`);
  const vol24 = compactUsd(s.volume24hUsd);
  if (vol24) bits.push(`vol24h ${vol24}`);
  const fees = compactUsd(s.feesUsd);
  if (fees) bits.push(`fees(cum) ${fees}`);
  const mcap = compactUsd(s.mcapUsd);
  if (mcap) bits.push(`mcap ${mcap}`);
  const c1 = signedPct(s.change1hPct);
  if (c1) bits.push(`1h ${c1}`);
  const c24 = signedPct(s.change24hPct);
  if (c24) bits.push(`24h ${c24}`);
  if (s.holders != null && s.holders > 0) {
    bits.push(`holders ${s.holders >= 1000 ? `${(s.holders / 1000).toFixed(1)}k` : String(s.holders)}`);
  }
  const age = tokenAgeLabel(s.tokenAgeHours);
  if (age) bits.push(age);
  if (s.buyTaxPct != null || s.sellTaxPct != null) {
    bits.push(`tax ${(s.buyTaxPct ?? 0).toFixed(1)}/${(s.sellTaxPct ?? 0).toFixed(1)}%`);
  }
  if (s.top10Pct != null) bits.push(`top10 ${s.top10Pct.toFixed(1)}%`);
  if (s.error) bits.push(`snapshot failed: ${s.error}`);
  return bits.length ? `GMGN — ${bits.join(" · ")}` : "GMGN — no snapshot";
}

function applyLpYield(s: CopyFarmGmgnStudy): CopyFarmGmgnStudy {
  const tvl = s.liquidityUsd;
  const vol = s.volume24hUsd;
  const fee = s.poolFee;
  let feeTvl24hPct: number | undefined;
  let volTvl24h: number | undefined;
  let feeAprPct: number | undefined;
  if (tvl != null && tvl > 0 && vol != null && vol > 0 && fee != null && fee > 0) {
    const fee24hUsd = vol * (fee / 1_000_000);
    feeTvl24hPct = (fee24hUsd / tvl) * 100;
    volTvl24h = vol / tvl;
    feeAprPct = feeTvl24hPct * 365;
  } else if (tvl != null && tvl > 0 && vol != null && vol > 0) {
    volTvl24h = vol / tvl;
  }
  const next: CopyFarmGmgnStudy = {
    ...s,
    feeTvl24hPct,
    volTvl24h,
    feeAprPct,
    why: "",
  };
  return { ...next, why: formatGmgnWhy(next) };
}

async function dexLpOverlay(chainId: SupportedChainId, token: Address, poolAddress?: string): Promise<Partial<CopyFarmGmgnStudy>> {
  try {
    const slug = CHAINS[chainId].dexscreenerSlug.toLowerCase();
    const pairs = await fetchTokenPairs(token);
    const onChain = pairs.filter((p) => (p.chainId ?? "").toLowerCase() === slug);
    const want = poolAddress?.toLowerCase();
    let pair = want ? onChain.find((p) => p.pairAddress?.toLowerCase() === want) : undefined;
    if (!pair) {
      pair = [...onChain].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
    }
    if (!pair) return {};
    return {
      liquidityUsd: pair.liquidity?.usd || undefined,
      volume24hUsd: pair.volume?.h24 || undefined,
    };
  } catch {
    return {};
  }
}

function arrowFmt(from: number | undefined, to: number | undefined, fmt: (n: number) => string): string | undefined {
  if (from == null && to == null) return undefined;
  if (from == null) return fmt(to!);
  if (to == null) return fmt(from);
  if (Math.abs(from - to) < 1e-9) return fmt(to);
  return `${fmt(from)} → ${fmt(to)}`;
}

function holdLabel(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const r = mins % 60;
  if (h < 48) return r ? `${h}h${r}m` : `${h}h`;
  return `${(h / 24).toFixed(1)}d`;
}

export type CopyCloseStudy = {
  pnlUsd: number;
  pnlPct?: number;
  depositUsd: number;
  withdrawnUsd: number;
  claimedFeesUsd: number;
  rangeFill: CopyRangeFill;
  dumpToFillPct?: number;
  ourFeeAprPct?: number;
  poolFeeAprPct?: number;
};

function dumpToFillPct(p: OnChainPosition, side: RangeSide): number | undefined {
  if (p.inRange || side === "in-range") return 0;
  const orientation = resolvePriceOrientation({
    symbol0: p.symbol0,
    symbol1: p.symbol1,
  });
  const tickArgs = {
    chainId: p.chainId,
    token0: p.token0,
    token1: p.token1,
    decimals0: p.decimals0,
    decimals1: p.decimals1,
    symbol0: p.symbol0,
    symbol1: p.symbol1,
    orientation,
  };
  const now = orientedPriceAtTick({ ...tickArgs, tick: p.currentTick }).value;
  const lo = orientedPriceAtTick({ ...tickArgs, tick: p.tickLower }).value;
  const hi = orientedPriceAtTick({ ...tickArgs, tick: p.tickUpper }).value;
  if (!(now > 0) || !Number.isFinite(now)) return undefined;
  const cheap = Math.min(lo, hi);
  const expensive = Math.max(lo, hi);
  const near = side === "below" ? expensive : cheap;
  if (!(near > 0) || !Number.isFinite(near)) return undefined;
  return Math.round((near / now - 1) * 1000) / 10;
}

function fillFromPosition(p: OnChainPosition, side: RangeSide): CopyRangeFill {
  if (p.inRange || side === "in-range") return "in-range";
  if (side === "below" && p.currentTick < p.tickLower) return "filled-through";
  if (side === "above" && p.currentTick >= p.tickUpper) return "filled-through";
  if (p.amount0 > 0n && p.amount1 > 0n) return "in-range";
  return "unfilled";
}

function fillLabel(fill: CopyRangeFill, dumpPct?: number): string {
  if (fill === "in-range") return "range in-range (filling)";
  if (fill === "filled-through") return "range filled through";
  if (dumpPct == null) return "range unfilled";
  const n = `${dumpPct > 0 ? "+" : ""}${dumpPct.toFixed(0)}%`;
  return `range unfilled (still ${n} to fill)`;
}

function sumLedgerUsd(chainId: SupportedChainId, tokenIds: string[], kind: "deposit" | "withdrawal" | "fee_claim"): number {
  let n = 0;
  for (const id of tokenIds) {
    for (const e of getLedgerEntries(chainId, id, kind)) n += e.usd;
  }
  return n;
}

async function loadOurCopyPosition(link: CopyFarmLink, tokenId: string): Promise<OnChainPosition | null> {
  // FIX 02/10 (ghost-close bug): JANGAN telan error di sini. getV4Position/getPosition
  // sudah membedakan "posisi pergi" (null: burn / bukan milik kita / liq=0 terkonfirmasi)
  // vs "RPC/rate-limit gagal" (rethrow). Menelan error membuat RPC-down terbaca
  // "posisi sudah pergi" → markClosed + PnL palsu, padahal NFT masih pegang likuiditas
  // (kasus nyata: #3435014 USDG/PAIR, likuiditas nyangkut tak terclose dari menu).
  try {
    if (link.protocol === "v4") {
      return await getV4Position(link.chainId, BigInt(tokenId));
    }
    return await getPosition(link.chainId, BigInt(tokenId), link.dex ?? "uniswap");
  } catch (e) {
    console.warn(
      `[copyfarm] loadOurCopyPosition #${tokenId} inconclusive (RPC/transient) — rethrow:`,
      e instanceof Error ? e.message.slice(0, 120) : e,
    );
    throw e;
  }
}

function buildCloseStudy(link: CopyFarmLink, snaps: OnChainPosition[], claimedFeesUsd: number, exit: CopyFarmGmgnStudy | undefined): CopyCloseStudy {
  const depositUsd = sumLedgerUsd(link.chainId, link.ourTokenIds, "deposit");
  const withdrawnUsd = sumLedgerUsd(link.chainId, link.ourTokenIds, "withdrawal") + claimedFeesUsd;
  const pnlUsd = withdrawnUsd - depositUsd;
  const pnlPct = depositUsd > 0 ? (pnlUsd / depositUsd) * 100 : undefined;
  let rangeFill: CopyRangeFill = "unfilled";
  let toFill: number | undefined;
  if (snaps.length) {
    const fills = snaps.map((s) => fillFromPosition(s, link.side));
    if (fills.includes("filled-through")) rangeFill = "filled-through";
    else if (fills.includes("in-range")) rangeFill = "in-range";
    toFill = dumpToFillPct(snaps[0]!, link.side);
  }
  const holdMs = Date.now() - link.openedAt;
  let ourFeeAprPct: number | undefined;
  if (depositUsd > 0 && holdMs >= 30 * 60_000) {
    const years = holdMs / (365.25 * 86_400_000);
    ourFeeAprPct = (claimedFeesUsd / depositUsd / years) * 100;
  }
  return {
    pnlUsd,
    pnlPct,
    depositUsd,
    withdrawnUsd,
    claimedFeesUsd,
    rangeFill,
    dumpToFillPct: toFill,
    ourFeeAprPct,
    poolFeeAprPct: exit?.feeAprPct ?? link.gmgn?.feeAprPct,
  };
}

export function buildExitWhy(link: CopyFarmLink, exit: CopyFarmGmgnStudy, claimedFeesUsd: number, study?: CopyCloseStudy): string {
  const hold = holdLabel(Date.now() - link.openedAt);
  const inn = link.gmgn;
  const bits = [`OUT — target closed LP after ${hold}`];
  if (study) {
    const pnl = study.pnlUsd >= 0 ? `PnL +${compactUsd(study.pnlUsd) ?? "$0"}` : `PnL −${(compactUsd(Math.abs(study.pnlUsd)) ?? "$0").replace(/^\$/, "")}`;
    const pct = study.pnlPct != null ? ` (${study.pnlPct >= 0 ? "+" : ""}${study.pnlPct.toFixed(0)}%)` : "";
    bits.push(`${pnl}${pct}`);
    bits.push(fillLabel(study.rangeFill, study.dumpToFillPct));
    if (study.ourFeeAprPct != null) {
      const pool =
        study.poolFeeAprPct != null ? ` vs pool ~${study.poolFeeAprPct >= 10 ? study.poolFeeAprPct.toFixed(0) : study.poolFeeAprPct.toFixed(1)}%` : "";
      bits.push(`our fee APR ~${study.ourFeeAprPct >= 10 ? study.ourFeeAprPct.toFixed(0) : study.ourFeeAprPct.toFixed(1)}%${pool}`);
    } else if (claimedFeesUsd > 0) {
      bits.push(`claimed ${compactUsd(claimedFeesUsd)}`);
    }
  } else if (claimedFeesUsd > 0) bits.push(`claimed ${compactUsd(claimedFeesUsd)}`);
  const fee = arrowFmt(inn?.feeTvl24hPct, exit.feeTvl24hPct, (n) => `${n.toFixed(2)}%`);
  if (fee) bits.push(`fee/TVL 24h ${fee}`);
  const apr = arrowFmt(inn?.feeAprPct, exit.feeAprPct, (n) => `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}%`);
  if (apr) bits.push(`APR ~${apr}`);
  const vt = arrowFmt(inn?.volTvl24h, exit.volTvl24h, (n) => `${n.toFixed(1)}x`);
  if (vt) bits.push(`vol/TVL ${vt}`);
  const liq = arrowFmt(inn?.liquidityUsd, exit.liquidityUsd, (n) => compactUsd(n) ?? "$0");
  if (liq) bits.push(`liq ${liq}`);
  const vol = arrowFmt(inn?.volume24hUsd, exit.volume24hUsd, (n) => compactUsd(n) ?? "$0");
  if (vol) bits.push(`vol24h ${vol}`);
  const px = signedPct(exit.change24hPct);
  if (px) bits.push(`24h ${px}`);
  if (exit.error) bits.push(`snapshot failed: ${exit.error}`);
  return bits.join(" · ");
}

function parseGmgnTokenInfo(info: unknown): Partial<CopyFarmGmgnStudy> {
  const r = rec(info);
  const priceObj = rec(r.price);
  const decimals = numField(r.decimals) ?? 18;
  const price = numField(priceObj.price, r.usd_price, r.price);
  const price1h = numField(priceObj.price_1h, r.price_1h);
  const price24h = numField(priceObj.price_24h, r.price_24h);
  const change1h =
    numField(priceObj.price_change_percent1h, r.price_change_percent1h) ??
    (price != null && price1h != null && price1h > 0 ? ((price - price1h) / price1h) * 100 : undefined);
  const change24h =
    numField(priceObj.price_change_percent, r.price_change_percent) ??
    (price != null && price24h != null && price24h > 0 ? ((price - price24h) / price24h) * 100 : undefined);
  let circ = numField(r.circulating_supply, r.total_supply);
  if (circ != null && circ > 1e15) circ = circ / 10 ** decimals;
  let mcap = numField(r.market_cap, r.usd_market_cap, r.fdv);
  if ((mcap == null || mcap <= 0) && price != null && circ != null && circ > 0) {
    mcap = price * circ;
  }
  const created = numField(r.open_timestamp, r.creation_timestamp);
  let tokenAgeHours: number | undefined;
  if (created != null && created > 0) {
    tokenAgeHours = created > 1e12 ? (Date.now() - created) / 3_600_000 : (Date.now() / 1000 - created) / 3600;
  }
  const launchpad =
    typeof r.launchpad === "string" && r.launchpad.trim()
      ? r.launchpad.trim().slice(0, 40)
      : typeof r.launchpad_platform === "string"
      ? r.launchpad_platform.trim().slice(0, 40)
      : undefined;
  const symbol = typeof r.symbol === "string" ? r.symbol.replace(/[^\w.$+-]/g, "").slice(0, 16) : undefined;
  return {
    symbol: symbol || undefined,
    address: typeof r.address === "string" ? r.address : undefined,
    mcapUsd: mcap != null && mcap > 0 ? mcap : undefined,
    liquidityUsd: numField(r.liquidity, rec(r.pool).liquidity, r.liquidity_usd),
    volume1hUsd: numField(priceObj.volume_1h, r.volume_1h),
    volume24hUsd: numField(priceObj.volume_24h, r.volume_24h, r.volume),
    priceUsd: price,
    change1hPct: change1h,
    change24hPct: change24h,
    holders: numField(r.holder_count, r.holders),
    buys24h: numField(priceObj.buys_24h, r.buys),
    sells24h: numField(priceObj.sells_24h, r.sells),
    tokenAgeHours,
    launchpad,
    feesNative: (() => {
      let n = numField(r.total_fee, r.total_fee, r.gas_fee);
      if (n != null && n > 1e12) n = n / 1e18;
      return n != null && n > 0 ? n : undefined;
    })(),
  };
}

export async function fetchGmgnStudyForToken(opts: {
  chainId: SupportedChainId;
  token: Address;
  poolFee?: number;
  poolAddress?: string;
  symbol?: string;
  stats?: SecurityVerdict["stats"];
}): Promise<CopyFarmGmgnStudy> {
  const st = opts.stats;
  const base: CopyFarmGmgnStudy = {
    symbol: opts.symbol,
    address: opts.token,
    poolFee: opts.poolFee,
    buyTaxPct: st?.buyTaxPct,
    sellTaxPct: st?.sellTaxPct,
    top10Pct: st?.top10Pct,
    honeypot: st?.honeypot,
    cantSell: st?.cantSell,
    openSource: st?.openSource,
    renounced: st?.renounced,
    blacklist: st?.blacklist,
    why: "",
  };
  const finish = (snap: CopyFarmGmgnStudy, error?: string) => applyLpYield({ ...snap, error, why: "" });
  try {
    const [info, dex, ethPx] = await Promise.all([
      gmgnTokenInfo(opts.chainId, opts.token),
      dexLpOverlay(opts.chainId, opts.token, opts.poolAddress),
      getTokenPriceUsd(opts.chainId, CHAINS[opts.chainId].wrapped).catch(() => null),
    ]);
    const parsed = parseGmgnTokenInfo(info);
    const feesNative = parsed.feesNative;
    const feesUsd = feesNative != null && ethPx && ethPx > 0 ? feesNative * ethPx : undefined;
    return finish({
      ...base,
      ...parsed,
      liquidityUsd: parsed.liquidityUsd || dex.liquidityUsd,
      volume24hUsd: parsed.volume24hUsd || dex.volume24hUsd,
      feesUsd,
      symbol: parsed.symbol || base.symbol,
      address: parsed.address || opts.token,
      poolFee: opts.poolFee,
      why: "",
    });
  } catch (e) {
    const error = gmgnErrorShort(e instanceof Error ? e.message : String(e));
    const dex = await dexLpOverlay(opts.chainId, opts.token, opts.poolAddress);
    return finish({ ...base, ...dex, why: "" }, error);
  }
}

/** After a copy mint: pull GMGN + DexScreener LP stats. Never throws. */
export async function fetchGmgnStudy(a: CopyAnalysis): Promise<CopyFarmGmgnStudy> {
  const token = a.security.meme ?? pickMemeToken(a.position.chainId, a.position.token0, a.position.token1);
  if (!token) {
    return applyLpYield({
      symbol: a.security.symbol,
      why: "",
      error: "no meme token",
    });
  }
  return fetchGmgnStudyForToken({
    chainId: a.position.chainId,
    token,
    poolFee: a.position.fee,
    poolAddress: a.position.poolAddress ? String(a.position.poolAddress) : undefined,
    symbol: a.security.symbol,
    stats: a.security.stats,
  });
}

export function logCopyFarmAnalysis(
  kind: CopyFarmLogKind,
  a: CopyAnalysis,
  extra: { txLink?: string; error?: string; ourTokenIds?: string[]; note?: string } = {},
): void {
  const p = a.position;
  appendCopyFarmLog({
    kind,
    target: a.target || getCopyFarm().target,
    key: a.key,
    chainId: p.chainId,
    protocol: p.protocol,
    dex: p.dex ?? "uniswap",
    targetTokenId: p.tokenId.toString(),
    ourTokenIds: extra.ourTokenIds,
    pair: `${p.symbol0}/${p.symbol1}`,
    pool: p.poolAddress ? String(p.poolAddress) : undefined,
    fee: p.fee,
    side: a.side,
    sideRangePct: a.sideRangePct,
    widthPercent: a.widthPercent,
    depositSymbol: a.depositSymbol,
    depositToken: a.depositToken,
    positionUsd: a.positionUsd,
    targetPct: a.targetPct,
    targetPortfolioUsd: a.targetPortfolioUsd,
    ourPortfolioUsd: a.ourPortfolioUsd,
    copyUsd: a.copyUsd,
    copyHuman: a.copyHuman,
    securityOk: a.security.ok,
    securityReason: a.security.reason,
    securityLines: a.security.lines,
    skipReason: a.skipReason,
    why: a.why,
    gmgn: a.gmgn,
    txLink: extra.txLink,
    error: extra.error,
    note: extra.note ?? (a.ageMs != null ? `age ${Math.round(a.ageMs / 1000)}s` : undefined),
  });
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function feeLabel(fee: number): string {
  if (!Number.isFinite(fee) || fee <= 0) return "";
  return `${(fee / 10_000).toFixed(2)}%`;
}

function ageLabel(ageMs: number | null | undefined): string {
  if (ageMs == null) return "unknown";
  const s = Math.round(ageMs / 1000);
  return s < 60 ? `${s}s` : `${(s / 60).toFixed(1)}m`;
}

function formatHumanAmt(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "0";
  const abs = Math.abs(n);
  const s = abs >= 1 ? n.toFixed(4) : abs >= 0.001 ? n.toFixed(6) : n.toFixed(10);
  return s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

export function copyPairLabel(a: Pick<CopyAnalysis, "position">): string {
  const p = a.position;
  const o = resolvePriceOrientation({ symbol0: p.symbol0, symbol1: p.symbol1 });
  return `${o.baseSymbol}/${o.quoteSymbol}`;
}

function securitySummary(a: CopyAnalysis): string | undefined {
  const bits: string[] = [];
  const tax = a.security.lines.find((l) => /buy tax/i.test(l));
  const top = a.security.lines.find((l) => /top10/i.test(l));
  const hp = a.security.lines.find((l) => /honeypot/i.test(l));
  const src = a.security.lines.find((l) => /open source/i.test(l));
  if (tax) {
    const buy = tax.match(/buy tax\s+([\d.]+)/i)?.[1];
    const sell = tax.match(/sell tax\s+([\d.]+)/i)?.[1];
    if (buy && sell) bits.push(`tax ${buy}/${sell}%`);
  }
  if (top) {
    const t = top.match(/top10\s+([\d.]+%)/i)?.[1];
    if (t) bits.push(`top10 ${t}`);
    if (/blacklist\s+YES/i.test(top)) bits.push("blacklist");
  }
  if (hp && /honeypot\s+YES/i.test(hp)) bits.push("honeypot");
  if (hp && /can't sell\s+YES/i.test(hp)) bits.push("can't sell");
  if (src && /open source\s+yes/i.test(src)) bits.push("source");
  if (src && /renounced\s+yes/i.test(src)) bits.push("renounced");
  return bits.length ? bits.join("  ·  ") : undefined;
}

/** Compact HTML card for Telegram (parse_mode HTML). */
export function formatAnalysis(a: CopyAnalysis, target: string): string {
  const p = a.position;
  const chain = CHAINS[p.chainId].name;
  const ver = p.protocol === "v4" ? "v4" : "v3";
  const orientation = resolvePriceOrientation({
    symbol0: p.symbol0,
    symbol1: p.symbol1,
  });
  const pair = copyPairLabel(a);
  const tokenLabel = a.security.symbol ?? orientation.baseSymbol;
  const role = isCoreAsset(p.chainId, a.depositToken) ? "BID" : "ASK";
  const dump = a.sideRangePct < 0;
  const move = dump ? `Dump ${formatSideRange(a.sideRangePct)}` : `Pump ${formatSideRange(a.sideRangePct)}`;
  const fills = dump ? `fills if ${orientation.baseSymbol} dumps` : `fills if ${orientation.baseSymbol} pumps`;
  const title = a.skipReason ? "SKIP" : "OPEN";
  const memeLink = a.security.meme
    ? `<a href="${addressUrl(p.chainId, a.security.meme)}">$${escHtml(tokenLabel)}</a>`
    : tokenLabel
    ? `$${escHtml(tokenLabel)}`
    : "";
  const lines = [
    `<b>${title} · ${role}</b>  ${escHtml(pair)}`,
    `${escHtml(chain)}  ·  ${ver} ${feeLabel(p.fee)}  ·  #${p.tokenId}  ·  ${ageLabel(a.ageMs)}`,
    `<code>${escHtml(shortTarget(target))}</code>`,
    "",
    `<b>${escHtml(move)}</b>  ·  width ${a.widthPercent.toFixed(1)}%`,
    `<code>${escHtml(a.rangeLine)}</code>`,
    `Deposit ${escHtml(a.depositSymbol)}  ·  ${escHtml(fills)}`,
    ilCardLine(a.sideRangePct, a.widthPercent),
    "",
    `Target  ${formatUsd(a.positionUsd)}  ·  ${a.targetPct.toFixed(2)}% of ${formatUsd(a.targetPortfolioUsd)}  (wallet+LP)`,
    `Copy    ${formatUsd(a.copyUsd)}  ·  ${formatHumanAmt(a.copyHuman)} ${escHtml(a.depositSymbol)}` +
      (a.copyCapped && a.copyCapHuman != null ? `  <i>(max ${formatHumanAmt(a.copyCapHuman)} cap)</i>` : a.copyCapped ? "  <i>(capped)</i>" : ""),
    "",
  ];
  for (const [i, w] of a.why.split("\n").filter(Boolean).entries()) {
    const gmgnLine = /^GMGN — /.test(w);
    const label = i === 0 ? "Why" : gmgnLine ? "GMGN" : "Why";
    const body = w.replace(/^GMGN — /, "");
    lines.push(`<b>${label}</b>  ${escHtml(body)}`);
  }
  lines.push("", `Security  ${a.security.ok ? "PASS" : "FAIL"}` + (memeLink ? `  ·  ${memeLink}` : ""));
  const sec = securitySummary(a);
  if (sec) lines.push(escHtml(sec));
  if (a.skipReason) {
    lines.push("");
    lines.push(`<b>Skip</b>  ${escHtml(a.skipReason)}`);
  }
  return lines.join("\n");
}

export function formatCopyMinted(opts: {
  targetTokenId: string;
  ourTokenId: string;
  txLink: string;
  pair?: string;
  why?: string;
  gmgn?: CopyFarmGmgnStudy;
  chainId?: SupportedChainId;
}): string {
  const head = opts.pair ? `<b>COPIED</b>  ${escHtml(opts.pair)}` : "<b>COPIED</b>";
  const lines = [head, `Target #${escHtml(opts.targetTokenId)}  →  ours #${escHtml(opts.ourTokenId)}`, `<a href="${escHtml(opts.txLink)}">tx</a>`];
  const entry = opts.why?.split("\n")[0];
  if (entry) lines.push("", `<b>Why</b>  ${escHtml(entry)}`);
  if (opts.gmgn?.why) {
    const body = opts.gmgn.why.replace(/^GMGN — /, "");
    const url = opts.gmgn.address && opts.chainId != null ? gmgnTokenUrl(opts.chainId, opts.gmgn.address as Address) : undefined;
    lines.push(`<b>GMGN</b>  ${escHtml(body)}` + (url ? `  ·  <a href="${escHtml(url)}">chart</a>` : ""));
  }
  return lines.join("\n");
}

export function formatCopyClosed(opts: {
  targetTokenIds: string[];
  ourTokenIds: string[];
  txLink?: string;
  extra?: string;
  pair?: string;
  why?: string;
}): string {
  const lines = [
    opts.pair ? `<b>CLOSED</b>  ${escHtml(opts.pair)}` : "<b>CLOSED</b>",
    `Target #${escHtml(opts.targetTokenIds.join(", #"))}`,
    `Ours #${escHtml(opts.ourTokenIds.join(", #"))}`,
  ];
  if (opts.txLink) lines.push(`<a href="${escHtml(opts.txLink)}">tx</a>`);
  if (opts.why) {
    for (const w of opts.why.split("\n").filter(Boolean)) {
      const body = w.replace(/^OUT — /, "");
      lines.push(`<b>Why</b>  ${escHtml(body)}`);
    }
  }
  if (opts.extra) lines.push(escHtml(opts.extra));
  return lines.join("\n");
}

export function formatCopyFailed(tokenId: string, msg: string): string {
  return `<b>COPY FAILED</b>  #${escHtml(tokenId)}\n${escHtml(msg.slice(0, 400))}`;
}

export function firstHttpUrl(text: string): string | undefined {
  const m = text.match(/https?:\/\/[^\s<]+/);
  return m?.[0];
}

function recordMint(result: MintResult, analysis: CopyAnalysis, depositDecimals: number): string[] {
  const chainId = analysis.position.chainId;
  const isLadder = (result.legs?.length ?? 0) > 1;
  const ladderId = isLadder ? `cf_${result.hash.slice(2, 12)}` : undefined;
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
  const ourIds: string[] = [];
  const totalRaw = result.depositAmount > 0n ? result.depositAmount : 0n;
  const totalHuman = humanToFloat(totalRaw, depositDecimals);
  // USD from actual size; keep analysis price if known, else 1:1 for stables-ish
  const px = analysis.copyHuman > 0 && analysis.copyUsd > 0 ? analysis.copyUsd / analysis.copyHuman : 1;
  const totalUsd = totalHuman * px;

  for (const [i, leg] of rungs.entries()) {
    const id = leg.tokenId.toString();
    ourIds.push(id);
    recordOpenPosition({
      chainId,
      tokenId: id,
      poolAddress: String(result.poolAddress),
      token0: result.token0,
      token1: result.token1,
      fee: result.fee,
      tickLower: leg.tickLower,
      tickUpper: leg.tickUpper,
      protocol: result.protocol ?? analysis.position.protocol,
      dex: result.dex ?? analysis.position.dex ?? "uniswap",
      ladderId,
      rungIndex: ladderId ? i : undefined,
      side: analysis.side === "below" ? "bid" : "ask",
    });
    setPositionLabel(chainId, id, analysis.why.slice(0, 280));
    const share = totalRaw > 0n ? (totalUsd * Number(leg.amount)) / Number(totalRaw) : totalUsd / rungs.length;
    const legHuman = totalRaw > 0n ? (totalHuman * Number(leg.amount)) / Number(totalRaw) : humanToFloat(leg.amount, depositDecimals);
    recordLedger({
      chainId,
      tokenId: id,
      kind: "deposit",
      tokenAddress: result.depositToken,
      amountRaw: leg.amount.toString(),
      amountHuman: legHuman,
      usd: share,
      txHash: result.hash,
    });
  }
  return ourIds;
}

export async function executeCopy(analysis: CopyAnalysis): Promise<{
  result: MintResult;
  ourTokenIds: string[];
  analysis: CopyAnalysis;
  /** Per-leg summary when the copy was an in-range bid-ask split (2 legs). */
  split?: CopySplitResult[];
}> {
  const p = analysis.position;
  const cf = getCopyFarm();
  // Pertahanan berlapis: mint TIDAK boleh jalan kalau verifikasi keamanan token
  // tidak lolos — apa pun jalur yang memanggilnya (auto-mint / konfirmasi manual).
  if (!analysis.security.ok) {
    throw new Error(`security not ok (${analysis.security.reason ?? "unknown"}) — refuse copy`);
  }
  const eff = await getEffectiveDepositBalance(p.chainId, analysis.depositToken);
  const meta = await getTokenMeta(p.chainId, analysis.depositToken);
  let human = analysis.copyHuman;
  const haveHuman = humanToFloat(eff.effective, meta.decimals);
  if (human > haveHuman * 0.98) {
    console.warn(`[copyfarm] size capped by balance: want ${human} ${meta.symbol} have ~${haveHuman.toFixed(4)} → ${haveHuman * 0.98}`);
    human = haveHuman * 0.98;
  }
  if (human <= 0) throw new Error(`No ${analysis.depositSymbol} to copy with`);

  if (CHAINS[p.chainId].usdg && analysis.depositToken.toLowerCase() === CHAINS[p.chainId].usdg!.toLowerCase()) {
    const need = humanToRaw(human, meta.decimals);
    try {
      const prep = await ensureStableFromEth({
        chainId: p.chainId,
        stableToken: analysis.depositToken,
        needAmount: need,
      });
      if (prep.lines?.length) {
        console.log("[copyfarm] stable prep", prep.lines.join(" | "));
      }
    } catch (e) {
      console.warn("[copyfarm] stable prep", e instanceof Error ? e.message : e);
    }
  }

  const split = analysis.splitLegs;
  let result: MintResult;
  let ourTokenIds: string[];
  let splitResults: CopySplitResult[] | undefined;
  if (split?.length) {
    // Bid-ask in-range split: mint each single-sided half as its own ladder
    // (bid leg from core, ask leg from the token already held — no swap).
    const legOut: CopySplitResult[] = [];
    let first: MintResult | undefined;
    const allIds: string[] = [];
    for (const leg of split) {
      try {
        const legMeta = await getTokenMeta(p.chainId, leg.depositToken);
        const legEff = await getEffectiveDepositBalance(p.chainId, leg.depositToken);
        const have = humanToFloat(legEff.effective, legMeta.decimals);
        let legHuman = leg.kind === "bid" ? human : leg.human;
        if (legHuman > have * 0.98) {
          console.warn(`[copyfarm] split ${leg.kind} capped by balance: want ${legHuman} ${legMeta.symbol} have ~${have.toFixed(4)} → ${have * 0.98}`);
          legHuman = have * 0.98;
        }
        if (legHuman <= 0) throw new Error(`No ${legMeta.symbol} to fund ${leg.kind} leg`);
        const legRes = await mintSingleSided({
          chainId: p.chainId,
          poolAddress: p.poolAddress ?? "",
          depositToken: leg.depositToken,
          balancePercent: analysis.targetPct,
          sizeMode: "fixed",
          fixedAmountHuman: legHuman,
          widthPercent: analysis.widthPercent,
          protocol: p.protocol,
          dex: p.dex ?? "uniswap",
          strategy: "bidask",
          poolKey: p.poolKey,
          poolId: p.poolId as Hex | undefined,
          exactTickLower: leg.tickLower,
          exactTickUpper: leg.tickUpper,
        });
        // Leg-scoped sub-analysis so ledger/labels record the right deposit asset/size.
        const legSub: CopyAnalysis = {
          ...analysis,
          side: leg.depositIsToken0 ? "above" : "below",
          depositToken: leg.depositToken,
          depositSymbol: leg.depositSymbol,
          copyHuman: legHuman,
          copyUsd: leg.usd,
          splitLegs: undefined,
        };
        const ids = recordMint(legRes, legSub, legMeta.decimals);
        allIds.push(...ids);
        if (!first) first = legRes;
        legOut.push({
          kind: leg.kind,
          depositSymbol: legMeta.symbol,
          usd: leg.usd,
          human: legHuman,
          txLink: legRes.txLink,
          tokenIds: ids,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[copyfarm] split ${leg.kind} leg skipped: ${msg}`);
        legOut.push({ kind: leg.kind, depositSymbol: leg.depositSymbol, usd: leg.usd, human: leg.human, tokenIds: [], skipped: msg });
      }
    }
    if (!first || allIds.length === 0) {
      throw new Error(`bid-ask split mint failed: ${legOut.map((l) => `${l.kind} ${l.skipped ?? "ok"}`).join("; ")}`);
    }
    result = first;
    ourTokenIds = allIds;
    splitResults = legOut;
  } else {
    const dual = analysis.side === "in-range";
    const useExactTicks = ticksAreOutOfRange(p) || dual;
    result = await mintSingleSided({
      chainId: p.chainId,
      poolAddress: p.poolAddress ?? "",
      depositToken: analysis.depositToken,
      balancePercent: analysis.targetPct,
      sizeMode: "fixed",
      fixedAmountHuman: human,
      widthPercent: analysis.widthPercent,
      protocol: p.protocol,
      dex: p.dex ?? "uniswap",
      strategy: dual ? "dual" : "spot",
      poolKey: p.poolKey,
      poolId: p.poolId as Hex | undefined,
      // Exact ticks only while still OOR; if we inferred side from balances while
      // tick is in-range, remint via width% against live spot.
      exactTickLower: useExactTicks ? p.tickLower : undefined,
      exactTickUpper: useExactTicks ? p.tickUpper : undefined,
    });
    ourTokenIds = recordMint(result, analysis, meta.decimals);
  }

  const gmgn = analysis.gmgn && !analysis.gmgn.error ? analysis.gmgn : await fetchGmgnStudy(analysis);
  const entryWhy = analysis.why.split("\n")[0] ?? analysis.why;
  const skippedSplit = splitResults?.filter((l) => l.skipped) ?? [];
  const splitNote = skippedSplit.map((l) => `${l.kind} leg skipped: ${l.skipped}`).join(" | ");
  const why = [entryWhy, splitNote, gmgn.why].filter(Boolean).join("\n");
  const enriched: CopyAnalysis = { ...analysis, gmgn, why };
  for (const id of ourTokenIds) {
    setPositionLabel(p.chainId, id, why.slice(0, 280));
  }
  const link: CopyFarmLink = {
    id: `cf_${p.protocol}_${p.tokenId.toString()}`,
    target: analysis.target || cf.target,
    chainId: p.chainId,
    protocol: p.protocol,
    dex: p.dex ?? "uniswap",
    targetTokenIds: [p.tokenId.toString()],
    ourTokenIds,
    pool: p.poolAddress ? String(p.poolAddress).toLowerCase() : undefined,
    status: "open",
    openedAt: Date.now(),
    targetPct: analysis.targetPct,
    side: analysis.side,
    widthPercent: analysis.widthPercent,
    meme: analysis.security.meme,
    depositToken: analysis.depositToken,
    why,
    gmgn,
    poolFee: p.fee,
  };
  upsertCopyFarmLink(link);
  addCopyFarmSeen([analysis.key]);
  logCopyFarmAnalysis("copied", enriched, {
    txLink: result.txLink,
    ourTokenIds,
    note: enriched.security.bypassed
      ? `security-bypass (${effectiveSecBypassMode(getCopyFarm().secBypassMode).join(",")}) — ${enriched.security.reason ?? "?"}`
      : undefined,
  });
  return { result, ourTokenIds, analysis: enriched, split: splitResults };
}

/** Per-leg outcome of an in-range bid-ask split copy. */
export type CopySplitResult = {
  kind: "bid" | "ask";
  depositSymbol: string;
  usd: number;
  human: number;
  txLink?: string;
  tokenIds: string[];
  skipped?: string;
};

export async function closeCopiedLink(link: CopyFarmLink): Promise<{ lines: string[]; why?: string; retried?: boolean }> {
  const lines: string[] = [];
  const cf = getCopyFarm();
  const prefs = cf.operatorUserId != null ? getUserPrefs(cf.operatorUserId) : null;
  let claimedFeesUsd = 0;
  const snaps: OnChainPosition[] = [];
  const { withRetries } = await import("./retry.js");
  const attemptAt = Date.now();
  const attemptNo = (link.closeAttempts ?? 0) + 1;
  const wasRetry = link.status === "close_failed";

  /** Position already gone (manual close / burn / empty) — stop retrying. */
  const isAlreadyClosedErr = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err);
    return /not found|already empty|\bempty\b|not owner|ownerOf|does not exist|invalid token|NotApproved|ERC721Nonexistent/i.test(msg);
  };

  /** Copy-farm always zaps back to deposit asset (USDG/ETH); ignore /settings Close OFF. */
  const resolveZapMode = (): "eth" | "usdg" | null => {
    const fromDep = zapModeForDeposit(link.chainId, link.depositToken);
    if (fromDep) return fromDep;
    if (prefs && prefs.closeSwapTarget !== "off") {
      return prefs.closeSwapTarget === "usdg" ? "usdg" : "eth";
    }
    // Default for Robinhood copy farm (ETH LP copies disabled)
    return link.chainId === 4663 ? "usdg" : "eth";
  };

  const runZapout = async (
    balBefore: Map<string, bigint>,
    parts: {
      token0: Address;
      token1: Address;
      symbol0: string;
      symbol1: string;
      amount0: bigint;
      amount1: bigint;
    },
  ): Promise<void> => {
    const mode = resolveZapMode();
    if (!mode) {
      lines.push("zapout skipped — no deposit/zap mode");
      return;
    }
    try {
      let rec0 = await recoveredAmountAfterClose(link.chainId, balBefore, parts.token0, parts.amount0);
      let rec1 = await recoveredAmountAfterClose(link.chainId, balBefore, parts.token1, parts.amount1);
      // FIX 18/10: per-token balance-based fallback (sebelumnya hanya jalan jika KEDUA rec=0 —
      // posisi out-of-range dengan rec0>0 membuat rec1 nyangkut sebagai principal token).
      const { getTokenBalance: _gtb } = await import("./tokens.js");
      for (const side of [0, 1] as const) {
        const tok = side === 0 ? parts.token0 : parts.token1;
        const est = side === 0 ? parts.amount0 : parts.amount1;
        let rec = side === 0 ? rec0 : rec1;
        if (rec > 0n) continue;
        try {
          const after = await _gtb(link.chainId, tok);
          const before = balBefore.get(tok.toLowerCase()) ?? 0n;
          if (after > before) {
            rec = after - before;
          } else if (est > 0n && after > 0n) {
            rec = est < after ? est : after;
          }
        } catch {
          /* ignore */
        }
        if (side === 0) rec0 = rec;
        else rec1 = rec;
      }
      rec0 = await wrapRecoveredForSwap(link.chainId, parts.token0, rec0);
      rec1 = await wrapRecoveredForSwap(link.chainId, parts.token1, rec1);
      console.log(`[copyfarm zapout] #${link.ourTokenIds.join(",")} mode=${mode} ` + `rec0=${rec0} rec1=${rec1} ${parts.symbol0}/${parts.symbol1}`);
      if (rec0 <= 0n && rec1 <= 0n) {
        lines.push("zapout: nothing recovered (0 delta) — check wallet / dust");
        return;
      }
      const { swapAfterClose } = await import("./swap.js");
      const { lines: z } = await swapAfterClose(link.chainId, mode, [
        { address: parts.token0, symbol: parts.symbol0, amount: rec0 },
        { address: parts.token1, symbol: parts.symbol1, amount: rec1 },
      ]);
      if (z.length) lines.push(...z);
      else lines.push("zapout: no swap lines (already stable / dust)");
    } catch (e) {
      lines.push(`zapout failed: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  };

  for (const id of link.ourTokenIds) {
    const snap = await loadOurCopyPosition(link, id);
    if (snap) snaps.push(snap);

    const snapTokens: Address[] = snap ? [snap.token0, snap.token1] : [];
    const addSnap = (a: string | undefined) => {
      if (!a) return;
      try {
        const addr = getAddress(a) as Address;
        if (!snapTokens.some((t) => t.toLowerCase() === addr.toLowerCase())) {
          snapTokens.push(addr);
        }
      } catch {
        /* invalid */
      }
    };
    addSnap(link.meme);
    addSnap(link.depositToken);
    const balBefore = await snapshotBalancesForCloseSwap(link.chainId, snapTokens);

    // Already gone (manual close / burn / empty shell) — still zap recovered tokens
    if (!snap || snap.liquidity === 0n) {
      markClosed(link.chainId, id);
      lines.push(`already closed #${id} (manual/empty — skip close retry)`);
      console.log(`[copyfarm] #${id} already empty/missing — mark closed, still zapout`);
      const snapAmt0 = snap ? snap.amount0 + snap.tokensOwed0 : 0n;
      const snapAmt1 = snap ? snap.amount1 + snap.tokensOwed1 : 0n;
      if (snap && (snapAmt0 > 0n || snapAmt1 > 0n)) {
        await runZapout(balBefore, {
          token0: snap.token0,
          token1: snap.token1,
          symbol0: snap.symbol0,
          symbol1: snap.symbol1,
          amount0: snapAmt0,
          amount1: snapAmt1,
        });
      } else if (link.meme || link.depositToken) {
        // Tokens already in wallet (close landed earlier / manual). Use live balances as estimate
        // because balBefore was taken after recovery → delta would be 0.
        const { getTokenBalance, getTokenMeta } = await import("./tokens.js");
        const meme = link.meme ? (getAddress(link.meme) as Address) : null;
        const dep = link.depositToken ? (getAddress(link.depositToken) as Address) : null;
        const t0 = (meme ?? dep)!;
        const t1 = (dep && meme ? dep : t0)!;
        let a0 = 0n;
        let a1 = 0n;
        let s0 = "TOKEN";
        let s1 = "TOKEN";
        try {
          a0 = await getTokenBalance(link.chainId, t0);
          s0 = (await getTokenMeta(link.chainId, t0)).symbol;
        } catch {
          /* ignore */
        }
        if (t1.toLowerCase() !== t0.toLowerCase()) {
          try {
            a1 = await getTokenBalance(link.chainId, t1);
            s1 = (await getTokenMeta(link.chainId, t1)).symbol;
          } catch {
            /* ignore */
          }
        }
        // Empty balBefore so recoveredAmountAfterClose uses estimate (= live bal)
        const emptyBefore = new Map<string, bigint>();
        await runZapout(emptyBefore, {
          token0: t0,
          token1: t1,
          symbol0: s0,
          symbol1: s1,
          amount0: a0,
          amount1: a1,
        });
      }
      continue;
    }

    try {
      const r = await withRetries(() => closePosition(link.chainId, BigInt(id), link.protocol, link.dex), {
        times: CLOSE_IMMEDIATE_TRIES,
        backoffMs: CLOSE_IMMEDIATE_BACKOFF_MS,
        label: `copyfarm close #${id}`,
        shouldRetry: (err) => !isAlreadyClosedErr(err),
      });
      recordLedger({
        chainId: link.chainId,
        tokenId: id,
        kind: "withdrawal",
        usd: r.withdrawalUsd - r.feesPortionUsd,
        amountHuman: r.amount0Human + r.amount1Human,
        txHash: r.hash,
      });
      claimedFeesUsd += r.feesPortionUsd;
      if (r.feesPortionUsd > 0) {
        recordLedger({
          chainId: link.chainId,
          tokenId: id,
          kind: "fee_claim",
          usd: r.feesPortionUsd,
          txHash: r.hash,
        });
      }
      markClosed(link.chainId, id);
      lines.push(`closed #${id} ${r.txLink}`);
      await runZapout(balBefore, {
        token0: r.token0,
        token1: r.token1,
        symbol0: r.symbol0,
        symbol1: r.symbol1,
        amount0: r.amount0,
        amount1: r.amount1,
      });
    } catch (e) {
      if (isAlreadyClosedErr(e)) {
        markClosed(link.chainId, id);
        lines.push(`already closed #${id} (manual/empty — skip close retry)`);
        console.log(`[copyfarm] #${id} not found/empty after close attempt — mark closed, still zapout`);
        await runZapout(balBefore, {
          token0: snap.token0,
          token1: snap.token1,
          symbol0: snap.symbol0,
          symbol1: snap.symbol1,
          amount0: snap.amount0 + snap.tokensOwed0,
          amount1: snap.amount1 + snap.tokensOwed1,
        });
        continue;
      }
      lines.push(`close #${id} failed: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
  }

  const closeFailed = lines.some((l) => /^close #\S+ failed/i.test(l));
  let whyOut: string | undefined;
  let gmgnExit: CopyFarmGmgnStudy | undefined;
  let study: CopyCloseStudy | undefined;
  if (!closeFailed) {
    if (link.meme) {
      gmgnExit = await fetchGmgnStudyForToken({
        chainId: link.chainId,
        token: link.meme as Address,
        poolFee: link.poolFee ?? link.gmgn?.poolFee,
        symbol: link.gmgn?.symbol,
      });
    }
    study = buildCloseStudy(link, snaps, claimedFeesUsd, gmgnExit);
    whyOut = buildExitWhy(link, gmgnExit ?? link.gmgn ?? { why: "", error: "no meme token" }, claimedFeesUsd, study);
  }
  const closeErr = closeFailed ? lines.find((l) => /^close #\S+ failed/i.test(l))?.slice(0, 240) : undefined;
  upsertCopyFarmLink({
    ...link,
    // close_failed stays queued for poll retries (throttled) until success.
    status: closeFailed ? "close_failed" : "closed",
    closedAt: closeFailed ? link.closedAt : Date.now(),
    closeError: closeErr,
    lastCloseAttemptAt: attemptAt,
    closeAttempts: closeFailed ? attemptNo : 0,
    gmgnExit,
    whyOut,
    depositUsd: study?.depositUsd,
    withdrawnUsd: study?.withdrawnUsd,
    pnlUsd: study?.pnlUsd,
    pnlPct: study?.pnlPct,
    rangeFill: study?.rangeFill,
    dumpToFillPct: study?.dumpToFillPct,
    ourFeeAprPct: study?.ourFeeAprPct,
  });
  const failed = closeFailed;
  appendCopyFarmLog({
    kind: failed ? "close_failed" : "closed",
    target: link.target,
    key: `${link.protocol}:${link.dex}:${link.targetTokenIds[0] ?? ""}`,
    chainId: link.chainId,
    protocol: link.protocol,
    dex: link.dex,
    targetTokenId: link.targetTokenIds[0],
    ourTokenIds: link.ourTokenIds,
    side: link.side,
    widthPercent: link.widthPercent,
    targetPct: link.targetPct,
    why: whyOut,
    gmgn: gmgnExit,
    gmgnExit,
    pnlUsd: study?.pnlUsd,
    pnlPct: study?.pnlPct,
    rangeFill: study?.rangeFill,
    dumpToFillPct: study?.dumpToFillPct,
    ourFeeAprPct: study?.ourFeeAprPct,
    note: lines.join(" | ").slice(0, 500),
    error: failed ? lines.find((l) => /failed/i.test(l)) : undefined,
  });
  if (failed) {
    console.warn(`[copyfarm] close retry queued #${link.targetTokenIds[0] ?? "?"} attempt=${attemptNo} next≥${Math.round(CLOSE_FAILED_RETRY_MS / 1000)}s`);
  } else if (wasRetry) {
    console.log(`[copyfarm] close retry OK #${link.targetTokenIds[0] ?? "?"} after ${attemptNo} attempt(s)`);
  }
  return { lines, why: whyOut, retried: wasRetry };
}

export async function snapshotTarget(owner: Address): Promise<number> {
  const v3ids = await listNpmTokenIds(COPY_CHAIN, "uniswap", owner).catch(() => [] as bigint[]);
  const recent = await listRecentMints(COPY_CHAIN, owner);
  const keys = [...v3ids.map((id) => `v3:uniswap:${id.toString()}`), ...recent.map((h) => h.key)];
  addCopyFarmSeen(keys);
  setCopyFarm({ lastError: null });
  appendCopyFarmLog({
    kind: "snapshot",
    target: owner,
    chainId: COPY_CHAIN,
    nftCount: keys.length,
    note: `snapshotted ${keys.length} NFTs via eth_getLogs + v3 enumerable (not copied)`,
  });
  return keys.length;
}

export async function pollCopyFarm(): Promise<{
  opened: CopyAnalysis[];
  closed: CopyFarmLink[];
  notes: string[];
}> {
  const cf = getCopyFarm();
  const notes: string[] = [];
  if (!cf.enabled) return { opened: [], closed: [], notes: ["disabled"] };

  const opened: CopyAnalysis[] = [];
  const closed: CopyFarmLink[] = [];
  const targets = copyFarmTargets();
  // Cross-target stale sweep dulu (non-blocking bagi jalur utama bila kosong) supaya link
  // milik target lama tidak memakan slot maxOpenCopies selamanya (kasus 24/10).
  try {
    notes.push(...(await retireStaleCrossTargetLinks()));
  } catch (e) {
    console.warn("[copyfarm] stale sweep error (diabaikan, poll lanjut)", e instanceof Error ? e.message : e);
  }
  for (const t of targets) {
    const r = await pollCopyFarmForTarget(t);
    opened.push(...r.opened);
    closed.push(...r.closed);
    notes.push(...r.notes.map((n) => (targets.length > 1 ? `${shortTarget(t)}: ${n}` : n)));
  }
  setCopyFarm({ lastPollAt: Date.now(), lastError: null, scanCursor: serializeLogCursor() });
  return { opened, closed, notes };
}

/**
 * One poll pass for ONE target wallet. Close detection is per-link (uses the
 * link's own target, so stale links from a removed target still resolve), and
 * mint discovery + portfolio sizing are scoped to this target only.
 */
async function pollCopyFarmForTarget(targetStr: string): Promise<{
  opened: CopyAnalysis[];
  closed: CopyFarmLink[];
  notes: string[];
}> {
  const cf = getCopyFarm();
  const notes: string[] = [];
  const target = getAddress(targetStr) as Address;

  // Detect target closes FIRST so exit is not stuck behind mint discovery / GMGN / portfolio.
  const closed: CopyFarmLink[] = [];
  const now = Date.now();
  for (const link of cf.links.filter((l) => l.status === "open" || l.status === "close_failed")) {
    // Multi-target: verify against the link's own target, not the global one.
    if (link.target.toLowerCase() !== targetStr.toLowerCase()) continue;
    if (link.status === "close_failed") {
      const last = link.lastCloseAttemptAt ?? 0;
      if (now - last < CLOSE_FAILED_RETRY_MS) continue;
    }
    let live = false;
    for (const id of link.targetTokenIds) {
      if (await stillOwned(link.chainId, link.protocol, link.dex, BigInt(id), target)) {
        live = true;
        break;
      }
    }
    if (!live) {
      closed.push(link);
      continue;
    }
    // Target is still in its LP but OUR side already looks exited locally (manual /close, TP or
    // a ladder exit) → confirm on-chain (throttled) and retire the link so it stops reporting
    // "open" forever and never enters the close-retry queue. Bookkeeping only: no notification.
    if (now - (reconcileCheckedAt.get(link.id) ?? 0) >= RECONCILE_MS && !ourSideLooksOpenLocally(link)) {
      reconcileCheckedAt.set(link.id, now);
      if ((await ourSideStatus(link)) !== "gone") continue;
      const retired: CopyFarmLink = {
        ...link,
        status: "closed",
        closedAt: Date.now(),
        closeAttempts: 0,
      };
      delete retired.closeError;
      delete retired.lastCloseAttemptAt;
      upsertCopyFarmLink(retired);
      appendCopyFarmLog({
        kind: "closed",
        target: link.target,
        key: `${link.protocol}:${link.dex}:${link.targetTokenIds[0] ?? ""}`,
        chainId: link.chainId,
        protocol: link.protocol,
        dex: link.dex,
        targetTokenId: link.targetTokenIds[0],
        ourTokenIds: link.ourTokenIds,
        pool: link.pool,
        side: link.side,
        widthPercent: link.widthPercent,
        targetPct: link.targetPct,
        why: "OUT — ours already closed outside copy-farm (manual/TP)",
      });
      notes.push(
        `reconcile: ours ${link.ourTokenIds.map((x) => `#${x}`).join(", ")} gone on-chain while target #${link.targetTokenIds.join(", #")} still in LP → link closed`,
      );
      console.log(`[copyfarm] reconcile link ${link.id} — our side gone, marked closed (no close attempt)`);
    }
  }

  const mints = await listRecentMints(COPY_CHAIN, target);

  const seen = new Set(cf.seenKeys);
  if (seen.size === 0) {
    const n = await snapshotTarget(target);
    notes.push(`first snapshot: ${n} existing NFTs (not copied)`);
    setCopyFarm({ lastPollAt: Date.now(), scanCursor: serializeLogCursor() });
    // Still return any closes found above (rare on first snapshot).
    return { opened: [], closed, notes };
  }

  const hot = getHotWalletAddress();
  const isTarget2 = targetStr.toLowerCase() !== cf.target.toLowerCase();
  const knownNfts = isTarget2 ? cf.knownTargetNfts2 ?? [] : cf.knownTargetNfts ?? [];
  const unseen = mints.filter((n) => !seen.has(n.key));
  const extraFrom = (protocol: "v3" | "v4") => {
    const ids: bigint[] = [];
    const add = (id: bigint | string) => ids.push(typeof id === "bigint" ? id : BigInt(id));
    for (const n of mints) if (n.protocol === protocol) add(n.tokenId);
    for (const k of knownNfts) if (k.protocol === protocol) add(k.tokenId);
    for (const l of cf.links.filter((x) => x.status === "open" && x.protocol === protocol && x.target.toLowerCase() === targetStr.toLowerCase())) {
      for (const id of l.targetTokenIds) add(id);
    }
    return ids;
  };
  const extraV4 = extraFrom("v4");
  const extraV3 = extraFrom("v3");
  const [targetUsd, ourUsd] =
    unseen.length === 0
      ? [0, 0]
      : await Promise.all([
          estimatePortfolioUsd(COPY_CHAIN, target, extraV4, extraV3, { knownSlot: isTarget2 ? 2 : 1 }),
          estimatePortfolioUsd(COPY_CHAIN, hot),
        ]);

  const opened: CopyAnalysis[] = [];
  for (const n of mints) {
    if (seen.has(n.key)) continue;
    let p: OnChainPosition | null = null;
    try {
      p = await loadHeldPosition(COPY_CHAIN, target, n);
    } catch (e) {
      console.warn("[copyfarm] load", n.key, e instanceof Error ? e.message : e);
      addCopyFarmSeen([n.key]);
      continue;
    }
    if (!p || p.liquidity === 0n) {
      addCopyFarmSeen([n.key]);
      continue;
    }
    const analysis = await analyzePosition(
      p,
      target,
      targetUsd,
      ourUsd,
      cf.maxTaxPct,
      0,
      cf.minSideRangePct,
      n.mintedAtMs,
      cf.maxCopyEth ?? 0,
      cf.maxCopyUsdg ?? 0,
      cf.maxTop10Pct ?? 0,
    );
    opened.push(analysis);
  }

  return { opened, closed, notes };
}

export function shortTarget(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
}

export { txUrl };
