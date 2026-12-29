/**
 * Experimental TP/SL watcher.
 *
 * - Global toggle: settings tpSlEnabled
 * - Per-position: /tp #id (optional tp% sl%)
 * - Every POLL_MS: compute PnL for enrolled open positions
 * - On hit: notify → wait CONFIRM_MS → recheck; if still hit → close
 */
import type { Bot } from 'grammy';
import { config, CHAINS, type SupportedChainId, isSupportedChainId } from '../config.js';
import {
  DEFAULT_PREFS,
  listPrefsWithAutoFlipEnabled,
  listOpenBidLadders,
  listPrefsWithTpSlEnabled,
  listTpSlEnrolledPositions,
  markClosed,
  recordLedger,
  setPositionTpSl,
  listLadderPositions,
  getCopyFarm,
  getPositionOpenedAt,
  type PositionTpSl,
} from '../db/index.js';
import { closeLadder, closePosition } from '../chain/close.js';
import { formatPositionLine, getPosition, listPositionsFast } from '../chain/positions.js';
import type { OnChainPosition } from '../chain/positions.js';
import { computePositionPnl } from '../pnl/compute.js';
import { computeLadderFill } from '../chain/flip.js';
import { executeFlipLadder, resumeAllPendingFlips } from './flipService.js';
import { formatUsd } from '../price/dexscreener.js';
import path from 'node:path';
import {
  classify,
  disposition,
  resolveLevels,
  suppressTpForCopyFarm,
  type ResolvedLevels,
  type TriggerKind,
} from './tpslPolicy.js';
import { feeTpDecision, feeTpBaseFromEnv, feeTpBaseResolved, type FeeTpBase } from './feeTpPolicy.js';
import {
  hotCutDecision,
  sleepyCutDecision,
  cutBaseFromEnv,
  cutBaseResolved,
  liveYieldPct,
  type CutBase,
} from './exitCutPolicy.js';
import {
  snapshotKrystalHistory,
  shouldSnapshotToday,
} from './krystalHistory.js';
import {
  computeVol15,
  logVolRow,
  pickNonStable,
  volSlRecommendation,
  computeVolSinceOpen,
  computeWouldFire,
  logOpenPosRow,
  readEntryVol15,
  rehydrateOpenPosStats,
  volAlertOn,
  volMintAlertText,
  volMaeAlertText,
  newVolLevels,
  hasVolRow,
  rehydrateReportedSlLevels,
  type RunningStats,
} from './tpslVolShadow.js';
import { nextDeepState, deepBagAlertText, cutAdvice, type DeepBagState } from './deepBag.js';
import { valueFracAt } from './ilCalculator.js';
import { sideRangePercent, widthPercentFromTicks } from '../chain/copyFarm.js';
import { antiLvrDaily } from './lpAntiLvrGate.js';
import { isStableAddr } from '../chain/tokens.js';

const POLL_MS = 30_000;
const CONFIRM_MS = 5_000;

/**
 * Fee-harvest TP (perilaku operator, 2026-10-15): exit bila fee kumulatif mencapai
 * ~1,2% deposit ATAU umur >= 24 jam — HANYA untuk posisi copy-farm. Posisi manual
 * operator tidak disentuh (dia sudah menjalankan disiplin ini sendiri).
 * Saklar env CF_FEE_TP (default off = perilaku pra-patch); dibaca sekali per proses.
 */
/**
 * HOT-CUT / SLEEPY-CUT (perilaku exit non-whale operator, 2026-10-15):
 *  - HOT: pool panas (yield live >= 30%/dep-h), fee >= 0,4%, umur < 4h → cut cepat.
 *  - SLEEPY: umur >= 6h, yield kumulatif < 0,5%/dep-h → cut pool sepi.
 * HANYA posisi copy-farm. SHADOW (CF_EXIT_SHADOW=on): log keputusan saja, TIDAK menutup.
 * Yield live diukur dari delta unclaimed-fee USD antar tick (yieldTrack di bawah).
 */

/** fee USD (claimed+unclaimed) terakhir per unit key → delta antar tick = laju fee live */
/** Override TG (bot.json) — dibaca tiap keputusan supaya tombol hidup tanpa restart. */
function exitOvr() {
  try {
    return getCopyFarm().exitPanel ?? null;
  } catch {
    return null;
  }
}
function feeTpBase(): FeeTpBase {
  return feeTpBaseResolved(process.env, exitOvr()?.feeTp);
}
function cutBase(): CutBase {
  return cutBaseResolved(process.env, exitOvr()?.cut);
}
function shadowOn(): boolean {
  const o = exitOvr()?.cut?.shadow;
  if (typeof o === "boolean") return o;
  const v = String(process.env.CF_EXIT_SHADOW ?? "").trim().toLowerCase();
  return v === "on" || v === "1" || v === "true";
}
const yieldTrack = new Map<string, { feeUsd: number; at: number }>();

/** Posisi ini lahir dari copy-farm? (link open/close_failed masih memegang NFT) */
function isCopyFarmPosition(tokenId: string): boolean {
  try {
    const cf = getCopyFarm();
    for (const l of cf.links ?? []) {
      if (l.status !== "open" && l.status !== "close_failed") continue;
      if (l.ourTokenIds.some((id) => String(id) === tokenId)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

type Pending = {
  key: string;
  kind: TriggerKind;
  pnlPct: number;
  at: number;
  /** asal trigger: 'price'|'fee'=fee-TP|'cut'=hot/sleepy (dibedakan utk suppress shadow) */
  source: 'price' | 'fee' | 'cut';
  cutKind?: 'hot' | 'sleepy' | null;
};

const pending = new Map<string, Pending>();
/** Prevent concurrent close of same position */
const closing = new Set<string>();
/** Unit yang sudah dikirim peringatan SL (mode alert saja) — dedupe, agar tak spam tiap 30s */
const alerted = new Set<string>();
/** Unit yang sudah di-snapshot vol15 pra-entry (shadow 21/12) — sekali per posisi */
const volShadowDone = new Set<string>();
/**
 * Lane-2 (21/12 malam): statistik berjalan utk posisi yang SUDAH open.
 * Rehydrate sekali saat modul load — MAE/MFE tidak hilang antar-restart.
 */
const openPosStats: Map<string, RunningStats> = rehydrateOpenPosStats();
/**
 * Deep-bag detector (29/12, shadow): episode ≤ CF_DEEP_BAG_PCT per unit.
 * State di-memori (episode = hidup proses; restart = episode baru, worst di-reset —
 * konsisten dengan openPosStats yang rehydrate-nya MAE-only).
 */
const deepBagStates: Map<string, DeepBagState> = new Map();
/** Lane-2: token info per unit (diambil sekali, dipakai tiap tick) */
const openPosToken: Map<string, { ca: string; symbol: string | null }> = new Map();
/** Lane-2: vol pasca-entry direfresh tiap ~30 menit per unit (bukan tiap 30s) */
const VOL_REFRESH_MS = 30 * 60_000;
const openPosVolAt: Map<string, { vol: number | null; windowH: number | null; nBars: number; at: number }> = new Map();
/**
 * Alert lane (opsi c 21/12): level SL grid yang SUDAH dilaporkan per unit
 * (rehydrate dari open_pos_shadow.jsonl → dedupe antar-restart, 1 pesan/level).
 */
const reportedSlLevels: Map<string, number[]> = rehydrateReportedSlLevels();

let timer: ReturnType<typeof setInterval> | null = null;

// Prefetch batch per tick: 1 panggilan Multicall3 untuk semua posisi v4 unit.
// Tanpa ini, measurePnl memanggil getV4Position per posisi (~60 RPC/30s) → saturasi provider.
let liveV4 = new Map<string, OnChainPosition | null>();
let running = false;

/**
 * One thing the watcher can trigger on. A bid-ask ladder is a single unit holding all its
 * rungs: PnL is measured across the whole ladder and closing takes every rung at once.
 * Evaluating rungs separately would fire on a rung that reads -100% simply because the
 * market has not reached it yet, and close one leg out of the shape.
 */
type Unit = {
  key: string;
  chainId: number;
  ladderId: string | null;
  protocol: 'v3' | 'v4';
  dex: import('../config.js').DexId;
  tokenIds: string[];
  head: PositionTpSl;
};

function unitKey(p: Pick<PositionTpSl, 'chainId' | 'tokenId' | 'ladderId'>): string {
  return `${p.chainId}:${p.ladderId ?? p.tokenId}`;
}

function unitsFor(enrolled: PositionTpSl[]): Unit[] {
  const out: Unit[] = [];
  const seen = new Set<string>();
  for (const p of enrolled) {
    const key = unitKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    const tokenIds = p.ladderId
      ? listLadderPositions(p.chainId as SupportedChainId, p.ladderId, 'open').map((r) => r.tokenId)
      : [p.tokenId];
    out.push({
      key,
      chainId: p.chainId,
      ladderId: p.ladderId,
      protocol: p.protocol,
      dex: p.dex ?? 'uniswap',
      tokenIds: tokenIds.length > 0 ? tokenIds : [p.tokenId],
      head: p,
    });
  }
  return out;
}

/** Label a unit for notifications: "PEPE" or "PEPE (5 rungs)". */
function unitLabel(u: Unit, label: string): string {
  return u.ladderId ? `${label} (${u.tokenIds.length} rungs)` : `${label} #${u.tokenIds[0]}`;
}

/**
 * Level efektif satu posisi: nilai posisi bila > 0, else default global (semantik lama),
 * plus saklar global `slAlertOnly`. Logika murni ada di ./tpslPolicy.ts supaya bisa diuji
 * deterministik tanpa RPC.
 */
/**
 * Resolve OnChainPosition untuk unit (v3 via positions.js, v4 via v4.js).
 * liveV4 prefetch sudah dikonsumsi measurePnl (delete saat dipakai) → panggil
 * langsung; sekali per unit (di-cache pemanggil). Fail-open → null.
 */
async function resolveUnitPos(
  chainId: SupportedChainId,
  u: Unit,
): Promise<import('../chain/positions.js').OnChainPosition | null> {
  try {
    const tid = BigInt(u.tokenIds[0]);
    if (u.head.protocol === 'v4') {
      const { getV4Position } = await import('../chain/v4.js');
      return await getV4Position(chainId, tid);
    }
    const { getPosition } = await import('../chain/positions.js');
    return await getPosition(chainId, tid, u.head.dex);
  } catch {
    return null;
  }
}

function nonStableOf(
  chainId: SupportedChainId,
  pos: import('../chain/positions.js').OnChainPosition,
): { address: string; symbol: string } | null {
  return pickNonStable(
    { address: pos.token0, symbol: pos.symbol0 },
    { address: pos.token1, symbol: pos.symbol1 },
    (a) => isStableAddr(chainId, a as never),
  );
}

/**
 * Param kalkulator IL dari posisi live (sideRangePct + widthPercent, orientation-
 * correct via sideRangePercent). Fail-open → null (advice jadi watch, fail-safe).
 */
function ilRangeParams(u: Unit): { sideRangePct: number; widthPercent: number } | null {
  try {
    // Cache per unit agar tidak RPC tiap poll — deep-bag jarang, cukup sekali.
    void u;
    const cached = ilParamsCache.get(String(u.tokenIds[0]));
    if (cached) return cached;
    return null;
  } catch {
    return null;
  }
}

const ilParamsCache: Map<string, { sideRangePct: number; widthPercent: number }> = new Map();

/** Proyeksi rugi USD bila meme dump tambahan X% (kalkulator IL, fail-open). */
function projLossForDumpPct(
  depositUsd: number | null,
  params: { sideRangePct: number; widthPercent: number } | null,
): number | null {
  if (depositUsd == null || !(depositUsd > 0) || !params) return null;
  try {
    const cur = valueFracAt(params.sideRangePct, params.widthPercent, 0);
    const after = valueFracAt(params.sideRangePct, params.widthPercent, -10);
    if (cur == null || after == null) return null;
    return (cur - after) * depositUsd;
  } catch {
    return null;
  }
}

function levelsFor(p: PositionTpSl): ResolvedLevels {
  const users = listPrefsWithTpSlEnabled();
  const base = users[0]?.prefs ?? DEFAULT_PREFS;
  return resolveLevels(base, p);
}

async function notifyAll(bot: Bot, text: string): Promise<void> {
  const ids = [...config.allowedUserIds];
  for (const uid of ids) {
    try {
      await bot.api.sendMessage(uid, text, {
        link_preview_options: { is_disabled: true },
      });
    } catch (e) {
      console.warn('[tpsl] notify', uid, e instanceof Error ? e.message : e);
    }
  }
}

async function measurePnl(
  chainId: SupportedChainId,
  tokenId: string,
  protocol: 'v3' | 'v4',
  dex: import('../config.js').DexId = 'uniswap',
): Promise<{
  pnlPct: number | null;
  pnlUsd: number;
  depositsUsd: number;
  feesClaimedUsd: number;
  unclaimedFeesUsd: number;
  label: string;
} | null> {
  try {
    let live = null as Awaited<ReturnType<typeof getPosition>>;
    if (protocol === 'v4') {
      const prefetched = liveV4.get(tokenId);
      if (prefetched !== undefined) {
        liveV4.delete(tokenId);
        live = prefetched;
      } else {
        const { getV4Position } = await import('../chain/v4.js');
        live = await getV4Position(chainId, BigInt(tokenId));
      }
    } else {
      live = await getPosition(chainId, BigInt(tokenId), dex);
    }
    if (!live) return null;
    // Price-correct via format path
    await formatPositionLine(live);
    const pnl = await computePositionPnl(chainId, tokenId, live);
    const label =
      live.symbol0 && live.symbol1
        ? !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(live.symbol0.toUpperCase())
          ? live.symbol0
          : !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(live.symbol1.toUpperCase())
            ? live.symbol1
            : `#${tokenId}`
        : `#${tokenId}`;
    return {
      pnlPct: pnl.pnlPct,
      pnlUsd: pnl.pnlUsd,
      depositsUsd: pnl.depositsUsd,
      feesClaimedUsd: pnl.feesClaimedUsd,
      unclaimedFeesUsd: pnl.unclaimedFeesUsd,
      label,
    };
  } catch (e) {
    console.warn(
      `[tpsl] measure ${chainId}:${tokenId}`,
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

/**
 * PnL for a whole unit. Sums the USD figures across rungs and recomputes the percentage
 * from summed deposits — averaging per-rung percentages would be meaningless, since an
 * unfilled far rung sits at ~0% while a filled near rung is deeply negative.
 */
async function measureUnit(
  u: Unit,
): Promise<{
  pnlPct: number | null;
  pnlUsd: number;
  depositsUsd: number;
  feesClaimedUsd: number;
  unclaimedFeesUsd: number;
  ageMs: number | null;
  label: string;
} | null> {
  const chainId = u.chainId as SupportedChainId;
  if (!isSupportedChainId(chainId)) return null;

  let depositsUsd = 0;
  let pnlUsd = 0;
  let feesClaimedUsd = 0;
  let unclaimedFeesUsd = 0;
  let label = `#${u.tokenIds[0]}`;
  let found = 0;

  for (const tokenId of u.tokenIds) {
    const m = await measurePnl(chainId, tokenId, u.protocol, u.dex);
    if (!m) continue;
    found += 1;
    depositsUsd += m.depositsUsd;
    pnlUsd += m.pnlUsd;
    feesClaimedUsd += m.feesClaimedUsd;
    unclaimedFeesUsd += m.unclaimedFeesUsd;
    label = m.label;
  }

  // Every rung gone — the caller unenrolls the unit.
  if (found === 0) return null;

  const openedAt = getPositionOpenedAt(chainId, u.tokenIds[0]);
  const ageMs = openedAt != null && openedAt > 0 ? Date.now() - openedAt : null;

  return {
    pnlPct: depositsUsd > 1e-6 ? (pnlUsd / depositsUsd) * 100 : null,
    pnlUsd,
    depositsUsd,
    feesClaimedUsd,
    unclaimedFeesUsd,
    ageMs,
    label: unitLabel(u, label),
  };
}

async function executeClose(
  bot: Bot,
  u: Unit,
  kind: TriggerKind,
  pnlPct: number,
  pnlUsd: number,
  label: string,
): Promise<void> {
  const key = u.key;
  if (closing.has(key)) return;
  closing.add(key);
  try {
    const chainId = u.chainId as SupportedChainId;
    if (!isSupportedChainId(chainId)) throw new Error(`bad chain ${u.chainId}`);

    await notifyAll(
      bot,
      `🔒 TP/SL confirmed — closing ${label} [${u.protocol}]\n` +
        `${kind.toUpperCase()} · PnL ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}% (${formatUsd(pnlUsd)})`,
    );

    const record = (tokenId: string, r: { withdrawalUsd: number; feesPortionUsd: number; amount0Human: number; amount1Human: number; hash: string }) => {
      recordLedger({
        chainId,
        tokenId,
        kind: 'withdrawal',
        usd: r.withdrawalUsd - r.feesPortionUsd,
        amountHuman: r.amount0Human + r.amount1Human,
        txHash: r.hash,
      });
      if (r.feesPortionUsd > 0) {
        recordLedger({ chainId, tokenId, kind: 'fee_claim', usd: r.feesPortionUsd, txHash: r.hash });
      }
      markClosed(chainId, tokenId);
    };

    let received0 = 0;
    let received1 = 0;
    let withdrawalUsd = 0;
    let symbol0 = '';
    let symbol1 = '';
    let txLink = '';

    if (u.ladderId) {
      // Every rung, sequentially — a partial close leaves the ladder unbalanced, so a
      // failure is surfaced rather than reported as success.
      const res = await closeLadder(
        chainId,
        u.ladderId,
        u.tokenIds.map((id) => ({ tokenId: BigInt(id), protocol: u.protocol, dex: u.dex })),
      );
      for (const c of res.closed) record(c.tokenId.toString(), { ...c, hash: c.hash });
      received0 = res.closed.reduce((a, c) => a + c.amount0Human, 0);
      received1 = res.closed.reduce((a, c) => a + c.amount1Human, 0);
      withdrawalUsd = res.withdrawalUsd;
      symbol0 = res.closed[0]?.symbol0 ?? '';
      symbol1 = res.closed[0]?.symbol1 ?? '';
      txLink = res.closed[res.closed.length - 1]?.txLink ?? '';
      if (res.failed.length > 0) {
        throw new Error(
          `closed ${res.closed.length}/${u.tokenIds.length} rungs — still open: ` +
            res.failed.map((f) => `#${f.tokenId} (${f.error})`).join('; '),
        );
      }
    } else {
      const r = await closePosition(chainId, BigInt(u.tokenIds[0]), u.protocol, u.dex);
      record(u.tokenIds[0], { ...r, hash: r.hash });
      received0 = r.amount0Human;
      received1 = r.amount1Human;
      withdrawalUsd = r.withdrawalUsd;
      symbol0 = r.symbol0;
      symbol1 = r.symbol1;
      txLink = r.txLink;
    }

    for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });

    await notifyAll(
      bot,
      `✅ TP/SL closed ${label} [${kind.toUpperCase()}]\n` +
        `Received ~${received0.toFixed(6)} ${symbol0} + ${received1.toFixed(6)} ${symbol1}\n` +
        `~${formatUsd(withdrawalUsd)}\n` +
        `tx: ${txLink}\n` +
        `_(leftover tokens: /tokens if needed)_`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[tpsl] close failed', key, msg);
    await notifyAll(
      bot,
      `❌ TP/SL close failed ${label}:\n${msg.slice(0, 400)}\n` +
        `Watching continues — fix or /tp #${u.tokenIds[0]} off`,
    );
  } finally {
    closing.delete(key);
    pending.delete(key);
  }
}

/** ladders already flipped or in flight, so a slow flip is not started twice */
const flipping = new Set<string>();

/**
 * Auto-flip pass: flip bid ladders that have filled past the user's threshold.
 *
 * Runs independently of TP/SL enrollment — auto-flip is a property of the ladder shape,
 * not of a stop level, and a user may well want one without the other. Off by default.
 */
async function autoFlipPass(bot: Bot): Promise<void> {
  const users = listPrefsWithAutoFlipEnabled();
  if (!users.length) return;

  // One flip per ladder regardless of how many users have it on; prefs come from the
  // first user watching that chain.
  const byChain = new Map<SupportedChainId, (typeof users)[number]['prefs']>();
  for (const u of users) {
    if (!byChain.has(u.prefs.chainId)) byChain.set(u.prefs.chainId, u.prefs);
  }

  for (const [chainId, prefs] of byChain) {
    const threshold = prefs.autoFlipFillPercent / 100;
    let open: Awaited<ReturnType<typeof listPositionsFast>>;
    try {
      open = await listPositionsFast(chainId);
    } catch (e) {
      console.warn('[autoflip] list', e instanceof Error ? e.message : e);
      continue;
    }

    for (const ladder of listOpenBidLadders(chainId)) {
      const key = `${chainId}:${ladder.ladderId}`;
      if (flipping.has(key) || closing.has(key)) continue;

      const wanted = new Set(ladder.rungs.map((r) => r.tokenId));
      const members = open.filter((p) => wanted.has(p.tokenId.toString()));
      if (members.length === 0) continue;
      if (members.some((m) => m.protocol !== 'v4')) continue;

      const fill = computeLadderFill(
        chainId,
        members,
        members.map((m) => m.tokenId.toString()),
      );
      // `>=` on a clamped fraction: a 100% threshold means a fully converted bid, and
      // dust left in the last rung must not keep it armed forever.
      if (!fill || fill.baseAcquired <= 0n || fill.filled + 1e-9 < threshold) continue;

      flipping.add(key);
      console.log(
        `[autoflip] ${key} filled ${(fill.filled * 100).toFixed(1)}% >= ${prefs.autoFlipFillPercent}% — flipping`,
      );
      try {
        const res = await executeFlipLadder({
          chainId,
          tokenId: BigInt(ladder.rungs[0].tokenId),
          protocol: 'v4',
          dex: ladder.rungs[0].dex,
          askWidthMode: prefs.askWidthMode,
          askWidthPercent: prefs.askWidthPercent,
          notify: async (t) => notifyAll(bot, `🤖 Auto-flip\n${t}`),
        });
        if (!res.ok) await notifyAll(bot, `🤖 Auto-flip skipped\n${res.message}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error('[autoflip] failed', key, msg);
        await notifyAll(bot, `❌ Auto-flip failed for ${key}:\n${msg.slice(0, 400)}`);
      } finally {
        flipping.delete(key);
      }
    }
  }
}

async function tick(bot: Bot): Promise<void> {
  if (running) return;
  running = true;
  try {
    // A flip whose ask mint failed left tokens sitting in the wallet with a saved cost
    // basis. Resuming is the highest-value thing this tick can do — the position is
    // undeployed and earning nothing — so it runs first, and unconditionally: the user
    // may have neither TP/SL nor auto-flip on and still be owed the second half of a
    // flip they asked for.
    try {
      await resumeAllPendingFlips((t) => notifyAll(bot, t));
    } catch (e) {
      console.error('[flip] resume pass', e);
    }

    // Auto-flip is independent of TP/SL — run it before the early return below.
    try {
      await autoFlipPass(bot);
    } catch (e) {
      console.error('[autoflip] pass', e);
    }

    // Snapshot Krystal APR sekali per hari (OOS data untuk lane fee-farm; read-only).
    if (shouldSnapshotToday()) {
      try {
        const { config } = await import('../config.js');
        const dir = path.join(process.cwd(), 'data', 'krystal-apr-history');
        const r = await snapshotKrystalHistory(dir);
        console.log(`[kryhist] ${r.skipped ? 'sudah ada' : 'tersimpan'} ${r.file} rows=${r.rows} passed=${r.passed}`);
      } catch (e) {
        console.warn('[kryhist] gagal (dilanjutkan besok):', e instanceof Error ? e.message : e);
      }
    }

    // Anti-LVR triage harian (shadow, read-only; 29/12/2026 — lihat lp_journal.jsonl).
    try {
      await antiLvrDaily(path.join(process.cwd(), 'data', 'lp-antilvr'), async (text) => {
        await notifyAll(bot, text);
      });
    } catch (e) {
      console.warn('[antilvr] gagal (fail-open):', e instanceof Error ? e.message : e);
    }


    const watchers = listPrefsWithTpSlEnabled();
    if (!watchers.length) {
      // Global off for everyone — clear pending
      pending.clear();
      alerted.clear();
      volShadowDone.clear();
      return;
    }

    const enrolled = listTpSlEnrolledPositions();
    if (!enrolled.length) return;

    // Collapse ladders into single units, then group by chain
    const byChain = new Map<number, Unit[]>();
    for (const u of unitsFor(enrolled)) {
      const arr = byChain.get(u.chainId) ?? [];
      arr.push(u);
      byChain.set(u.chainId, arr);
    }

    for (const [chainIdNum, units] of byChain) {
      if (!isSupportedChainId(chainIdNum)) continue;
      const chainId = chainIdNum as SupportedChainId;

      // 1 panggilan batch (Multicall3) untuk semua posisi v4 unit → measurePnl tidak per-posisi.
      liveV4 = new Map<string, OnChainPosition | null>();
      const v4Ids: bigint[] = [];
      for (const u of units) {
        if (u.head.protocol === 'v4') v4Ids.push(BigInt(u.head.tokenId.toString()));
      }
      if (v4Ids.length > 1) {
        try {
          const { getV4PositionsBatch } = await import('../chain/v4Batch.js');
          liveV4 = (await getV4PositionsBatch(chainId, v4Ids)) as Map<string, OnChainPosition | null>;
        } catch (e) {
          console.warn('[tpsl] prefetch batch', e instanceof Error ? e.message : e);
        }
      }

      for (const u of units) {
        const p = u.head;
        const key = u.key;
        if (closing.has(key)) continue;

        // ── VOL15 SHADOW (21/12, prereg) ──
        // Snapshot volatilitas pra-entry SEKALI per unit (tick pertama posisi
        // ter-enroll), read-only: tidak mengubah tp/sl live. Basis: skill
        // lp-tpsl-vol-gate (vol15 leak-fixed 2h → MAE, pooled t=-8,19; PnL OOS
        // gugur ⇒ risk-sizer). Data dipakai utk eval "rekomendasi vs SL live".
        const { sl } = levelsFor(p);
        try {
          if (!volShadowDone.has(key)) {
            volShadowDone.add(key);
            // dedupe antar-restart: sudah ada baris lane-1 utk unit ini → lewati
            if (hasVolRow(key)) {
              // tetap cache token utk lane-2
            } else {
            const openedAt = getPositionOpenedAt(chainId, u.tokenIds[0]);
            if (openedAt != null && openedAt > 0 && Date.now() - openedAt < 2 * 3600_000) {
              // posisi muda: fitur pra-entry masih tersedia di kline
              let tokenCa: string | null = null;
              let symbol: string | null = null;
              try {
                const pos0 = await resolveUnitPos(chainId, u);
                const ns = pos0 ? nonStableOf(chainId, pos0) : null;
                if (ns) { tokenCa = ns.address; symbol = ns.symbol; }
              } catch { /* fail-open: posisi tetap dinilai normal */ }
              if (tokenCa) {
                const f = await computeVol15(chainId, tokenCa, openedAt);
                const rec = volSlRecommendation(f.vol15);
                logVolRow({
                  ts: Date.now(),
                  unitKey: key,
                  chainId,
                  tokenId: String(u.tokenIds[0]),
                  tokenCa,
                  symbol,
                  openedAt,
                  nBars: f.nBars,
                  vol15: f.vol15,
                  range15: f.range15,
                  volUsdMean: f.volUsdMean,
                  slRecommended: rec.sl,
                  volGate: rec.gate,
                  mode: 'shadow',
                });
                if (f.vol15 != null) {
                  console.log(
                    `[tpsl-vol] shadow ${key} vol15=${f.vol15.toFixed(4)} → SL rec ${rec.sl} (gate ${rec.gate}) — log-only`,
                  );
                  // ALERT (opsi c): kirim HANYA bila rekomendasi ≠ SL live posisi
                  if (volAlertOn()) {
                    const txt = volMintAlertText(symbol, String(u.tokenIds[0]), f.vol15, rec.gate, rec.sl, sl);
                    if (txt) await notifyAll(bot, txt);
                  }
                }
              }
            }
            }
          }
        } catch { /* fail-open */ }

        const { tp, slAlertOnly } = levelsFor(p);
        const m = await measureUnit(u);
        if (!m) {
          // Position gone — unenroll every rung
          for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });
          pending.delete(key);
          alerted.delete(key);
          openPosStats.delete(key);
          openPosToken.delete(key);
          openPosVolAt.delete(key);
          deepBagStates.delete(key);
          continue;
        }

        // ── LANE-2 (shadow, log-only): rekomendasi TP/SL utk posisi yang SUDAH open ──
        // Running MAE/MFE dari poll 30s + vol pasca-entry (refresh 30m) + counterfactual
        // level SL/TP mana yang SUDAH akan terpicu. Tidak mengubah tp/sl live.
        try {
          const prev = openPosStats.get(key);
          const st: RunningStats = {
            mae: Math.min(prev?.mae ?? Number.POSITIVE_INFINITY, m.pnlPct ?? Number.POSITIVE_INFINITY),
            mfe: Math.max(prev?.mfe ?? Number.NEGATIVE_INFINITY, m.pnlPct ?? Number.NEGATIVE_INFINITY),
            ticks: (prev?.ticks ?? 0) + 1,
          };
          if (!Number.isFinite(st.mae)) st.mae = m.pnlPct ?? 0;
          if (!Number.isFinite(st.mfe)) st.mfe = m.pnlPct ?? 0;
          openPosStats.set(key, st);

          // ── Deep-bag detector (29/12, shadow — tanpa close otomatis): ──
          // episode ≤ CF_DEEP_BAG_PCT → alert 1× + worse/recover event. Data ini
          // jadi basis keputusan cut-vs-hold (studi: 62/866 episode, 78% loss bot).
          try {
            const dbPrev = deepBagStates.get(key) ?? null;
            const db = nextDeepState(dbPrev, m.pnlPct, { now: Date.now() });
            deepBagStates.set(key, db.state);
            if (db.events.includes("cross")) {
              const tokDb = openPosToken.get(key);
              // Rekomendasi close (BUKAN auto-close): worst + konfirmasi low baru
              // + proyeksi dump -10% dari kalkulator IL (sideRangePct/width kandidat
              // tersimpan saat entry lewat logCopyFarmAnalysis; live pakai range posisi).
              const proj10 = projLossForDumpPct(m.depositsUsd, ilRangeParams(u));
              const adv = cutAdvice({ worst: db.state.worst, newLow: false, depositUsd: m.depositsUsd, projLoss10Usd: proj10 });
              const advTxt = adv.action === "cut" ? `\n✂️ <b>Rekomendasi: CUT</b> — ${adv.why}\nClose via /list → pilih posisi → Close.` : `\n👁 Watch — ${adv.why}.`;
              await notifyAll(
                bot,
                deepBagAlertText({
                  symbol: tokDb?.symbol ?? null,
                  tokenId: String(u.tokenIds[0]),
                  pnlPct: m.pnlPct ?? 0,
                  worst: db.state.worst,
                  mae: st.mae,
                  feeUsd: m.unclaimedFeesUsd != null ? m.unclaimedFeesUsd : null,
                  depositsUsd: m.depositsUsd,
                }) + advTxt,
              );
              console.log(`[tpsl] deep-bag cross ${key} pnl=${(m.pnlPct ?? 0).toFixed(1)}% worst=${db.state.worst.toFixed(1)}% advice=${adv.action} (proj10=${proj10?.toFixed(1) ?? "n/a"})`);
            } else if (db.events.includes("worse")) {
              // Low baru = konfirmasi trend → re-evaluasi advice (log + notif ringan)
              const proj10 = projLossForDumpPct(m.depositsUsd, ilRangeParams(u));
              const adv = cutAdvice({ worst: db.state.worst, newLow: true, depositUsd: m.depositsUsd, projLoss10Usd: proj10 });
              console.log(`[tpsl] deep-bag worse ${key} pnl=${(m.pnlPct ?? 0).toFixed(1)}% worst=${db.state.worst.toFixed(1)}% advice=${adv.action} — ${adv.why}`);
              if (adv.action === "cut") {
                const tokDb = openPosToken.get(key);
                await notifyAll(
                  bot,
                  `🎒 <b>Deep bag</b> ${tokDb?.symbol ? "$" + tokDb.symbol : "posisi"} #${u.tokenIds[0]} — low baru ${(m.pnlPct ?? 0).toFixed(1)}% (worst ${db.state.worst.toFixed(1)}%)\n` +
                    `✂️ <b>Rekomendasi: CUT</b> — ${adv.why}\nClose via /list.`,
                );
              }
            } else if (db.events.includes("recover")) {
              console.log(`[tpsl] deep-bag recover ${key} pnl=${(m.pnlPct ?? 0).toFixed(1)}% worst=${db.state.worst.toFixed(1)}%`);
            }
          } catch { /* deep-bag fail-open: watcher utama tak terganggu */ }

          const openedAt = getPositionOpenedAt(chainId, u.tokenIds[0]);

          // token info sekali per unit (resolve v3/v4 benar; liveV4 sudah dikonsumsi measurePnl)
          if (!openPosToken.has(key)) {
            try {
              const pos0 = await resolveUnitPos(chainId, u);
              const ns = pos0 ? nonStableOf(chainId, pos0) : null;
              if (ns) openPosToken.set(key, { ca: ns.address, symbol: ns.symbol });
              // Param IL (sideRange/width) sekali per unit — dipakai advice cut.
              if (pos0) {
                try {
                  const srp = sideRangePercent(pos0);
                  const wp = widthPercentFromTicks(pos0.tickLower, pos0.tickUpper);
                  ilParamsCache.set(String(u.tokenIds[0]), { sideRangePct: srp, widthPercent: wp });
                } catch { /* param n/a → proj null → advice watch (fail-safe) */ }
              }
            } catch { /* fail-open */ }
          }

          // vol pasca-entry: refresh tiap 30 menit (hemat kuota gmgn), cache di memori
          let volRec = openPosVolAt.get(key);
          const tok = openPosToken.get(key);
          if (tok && openedAt != null && openedAt > 0 && (!volRec || Date.now() - volRec.at > VOL_REFRESH_MS)) {
            const v = await computeVolSinceOpen(chainId, tok.ca, openedAt);
            volRec = { vol: v.vol, windowH: v.windowH, nBars: v.nBars, at: Date.now() };
            openPosVolAt.set(key, volRec);
          }

          const entryVol15 = readEntryVol15(key);
          const rec = volSlRecommendation(entryVol15);
          const wf = computeWouldFire(st.mae, st.mfe);

          logOpenPosRow({
            ts: Date.now(),
            unitKey: key,
            chainId,
            tokenId: String(u.tokenIds[0]),
            tokenCa: tok?.ca ?? null,
            symbol: tok?.symbol ?? null,
            openedAt,
            ageH: openedAt != null && openedAt > 0 ? (Date.now() - openedAt) / 3.6e6 : null,
            pnlPct: m.pnlPct,
            pnlUsd: m.pnlUsd,
            depositsUsd: m.depositsUsd,
            runningMae: st.mae,
            runningMfe: st.mfe,
            observedTicks: st.ticks,
            volSinceOpen: volRec?.vol ?? null,
            volWindowH: volRec?.windowH ?? null,
            nBars: volRec?.nBars ?? 0,
            entryVol15,
            slRecommended: entryVol15 != null ? rec.sl : null,
            volGate: entryVol15 != null ? rec.gate : 'no-entry-data',
            slCurrent: sl,
            wouldFireSl: wf.sl,
            wouldFireTp: wf.tp,
            mode: 'shadow',
          });

          // ALERT (opsi c): level SL grid yang BARU terpicu MAE berjalan —
          // 1 pesan per level per posisi (dedupe rehydrate antar-restart).
          if (volAlertOn() && wf.sl.length > 0) {
            const reported = reportedSlLevels.get(key) ?? [];
            const fresh = newVolLevels(reported, wf.sl);
            if (fresh.length > 0) {
              reportedSlLevels.set(key, [...new Set([...reported, ...fresh])]);
              const tok = openPosToken.get(key);
              for (const lvl of fresh) {
                const txt = volMaeAlertText(tok?.symbol ?? null, String(u.tokenIds[0]), st.mae, lvl, sl);
                await notifyAll(bot, txt);
              }
            }
          }
        } catch { /* lane-2 fail-open: watcher utama tak terganggu */ }

        let priceHit = classify(m.pnlPct, { tp, sl });

        // Copy-farm: TP harga TIDAK auto-close (operator 2026-11-20) — exit tetap lewat
        // mirror target / SL alert / fee-TP / cut. Posisi manual tidak tersentuh.
        // SL dari harga TETAP dinilai (alert-only global), hanya 'tp' yang dibuang.
        if (priceHit && isCopyFarmPosition(String(u.tokenIds[0]))) {
          const kept = suppressTpForCopyFarm(priceHit);
          if (kept !== priceHit) {
            console.log(`[tpsl] copy-farm TP suppressed ${key} pnl=${m.pnlPct?.toFixed(2)}% (no auto-close)`);
          }
          priceHit = kept;
        }

        // Fee-harvest TP: HANYA posisi copy-farm, dievaluasi SETELAH tp/sl harga
        // klasik — kalau harga sudah fire, fee-TP tidak perlu menilai lagi.
        let feeDec: ReturnType<typeof feeTpDecision> | null = null;
        if (!priceHit && feeTpBase().enabled && isCopyFarmPosition(String(u.tokenIds[0]))) {
          const d = feeTpDecision(feeTpBase(), {
            feesClaimedUsd: m.feesClaimedUsd,
            unclaimedFeesUsd: m.unclaimedFeesUsd,
            depositsUsd: m.depositsUsd,
            ageMs: m.ageMs,
          });
          if (d.fire) feeDec = d;
        }
        // Gabungan: trigger harga menang; kalau tidak ada, fee-TP boleh fire.

        // ── HOT-CUT / SLEEPY-CUT ──
        // yield live: delta fee (claimed+unclaimed) vs pengukuran tick sebelumnya.
        let cutDec: ReturnType<typeof hotCutDecision> | null = null;
        let cutKind: "hot" | "sleepy" | null = null;
        if (!priceHit && cutBase().enabled && isCopyFarmPosition(String(u.tokenIds[0]))) {
          const nowFeeUsd = m.feesClaimedUsd + Math.max(0, m.unclaimedFeesUsd);
          const prev = yieldTrack.get(key);
          let liveY: number | null = null;
          if (prev && nowFeeUsd > prev.feeUsd) {
            liveY = liveYieldPct(nowFeeUsd - prev.feeUsd, m.depositsUsd, Date.now() - prev.at);
          }
          yieldTrack.set(key, { feeUsd: nowFeeUsd, at: Date.now() });
          const cumY = m.depositsUsd > 1e-6 && m.ageMs != null
            ? ((nowFeeUsd / m.depositsUsd) * 100) / (m.ageMs / 3.6e6 / 24)
            : null;
          const feePctNow2 = m.depositsUsd > 1e-6 ? (nowFeeUsd / m.depositsUsd) * 100 : 0;
          const ageH = m.ageMs != null ? m.ageMs / 3.6e6 : null;
          const xin = { liveYieldPct: liveY, cumYieldPct: cumY, feePct: feePctNow2, ageHours: ageH };
          const hot = hotCutDecision(cutBase(), xin);
          const sleepy = sleepyCutDecision(cutBase(), xin);
          if (hot.fire) { cutDec = hot; cutKind = "hot"; }
          else if (sleepy.fire) { cutDec = sleepy; cutKind = "sleepy"; }
          if (cutDec?.fire) {
            console.log(
              `[exitcut] ${shadowOn() ? "SHADOW " : ""}${cutKind?.toUpperCase()} ${key} ${cutDec.detail} (fee=${feePctNow2.toFixed(2)}% cumY=${cumY != null ? cumY.toFixed(2) : "?"} liveY=${liveY != null ? liveY.toFixed(0) : "?"})`,
            );
          }
        }
        // Cut diperlakukan sebagai trigger tambahan: masuk pipeline arm/recheck yang sama.
        const hit: TriggerKind | null = priceHit ?? (feeDec ? "fee" : null) ?? (cutDec?.fire ? "fee" : null);
        const pend = pending.get(key);

        // Mode "SL alert saja": peringatkan SEKALI per pelanggaran, JANGAN menutup posisi.
        if (hit !== 'sl' && alerted.has(key)) alerted.delete(key);
        if (hit && disposition(hit, slAlertOnly) === 'alert') {
          if (alerted.has(key)) continue;
          alerted.add(key);
          console.log(`[tpsl] SL alert-only ${key} pnl=${m.pnlPct?.toFixed(2)}%`);
          await notifyAll(
            bot,
            `🔔 SL kena (mode ALERT SAJA) — posisi TIDAK ditutup\n` +
              `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\n` +
              `PnL ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} (${formatUsd(m.pnlUsd)})\n` +
              `Level SL -${sl}% tercapai. Tutup manual dari /list kalau perlu.\n` +
              `_Mode diubah di /settings · TP +${tp}% tetap auto-close_`,
          );
          continue;
        }

        if (!hit) {
          if (pend) {
            console.log(`[tpsl] cleared pending ${key} (pnl=${m.pnlPct?.toFixed(2)}%)`);
            pending.delete(key);
            await notifyAll(
              bot,
              `↩️ TP/SL cancelled for ${m.label}\n` +
                `PnL back to ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} ` +
                `(need TP +${tp}% / SL -${sl}%)`,
            );
          }
          continue;
        }

        // First hit → arm. CUT saat SHADOW: cukup log console — TANPA pending, TANPA
        // notifikasi Telegram, TANPA recheck (insiden spam 15 Okt 05:2x WIB: arm→recheck
        // gagal→arm ulang tiap 30s = 49 alert Telegram per posisi per 90 menit).
        if (!pend || pend.kind !== hit) {
          if (shadowOn() && cutDec?.fire) {
            console.log(
              `[exitcut] SHADOW arm-skip ${key} ${cutKind?.toUpperCase()} ${cutDec.detail} — tidak di-arm (log only)`,
            );
            continue;
          }
          pending.set(key, {
            key,
            kind: hit,
            pnlPct: m.pnlPct ?? 0,
            at: Date.now(),
            source: priceHit ? 'price' : feeDec ? 'fee' : 'cut',
            cutKind: cutKind ?? null,
          });
          const feePctNow = m.depositsUsd > 1e-6
            ? ((m.feesClaimedUsd + Math.max(0, m.unclaimedFeesUsd)) / m.depositsUsd) * 100
            : 0;
          console.log(
            `[tpsl] arm ${hit} ${key} pnl=${m.pnlPct?.toFixed(2)}% fee=${feePctNow.toFixed(2)}% — recheck in ${CONFIRM_MS}ms`,
          );
          await notifyAll(
            bot,
            hit === 'fee'
              ? (cutDec?.fire
                  ? `⚠️ ${cutKind === 'hot' ? '🔥 Hot-cut' : '😴 Sleepy-cut'} trigger (SHADOW — TIDAK ditutup)\n` +
                    `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\n` +
                    `${cutDec?.detail ?? ''}\n` +
                    `Fee ${feePctNow.toFixed(2)}% dari deposit ${formatUsd(m.depositsUsd)}\n` +
                    `_(mode shadow: hanya catat — eksekusi menyusul setelah verifikasi)_`
                  : `⚠️ Fee-TP trigger (FEE) — rechecking in 5s\n` +
                    `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\n` +
                    `Fee ${feeDec?.feePct?.toFixed(2) ?? feePctNow.toFixed(2)}% dari deposit ${formatUsd(m.depositsUsd)}\n` +
                    `Umur ${m.ageMs != null ? `${(m.ageMs / 3.6e6).toFixed(1)}h` : '?'} · ambang: fee ≥${feeTpBase().feePercent}% ATAU umur ≥${feeTpBase().maxHours}h\n` +
                    `_(fee-harvest: perilaku manual operator — bukan TP harga)_`)
              : `⚠️ TP/SL trigger (${hit.toUpperCase()}) — rechecking in 5s\n` +
                `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\n` +
                `PnL ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} ` +
                `(${formatUsd(m.pnlUsd)})\n` +
                `Levels: TP +${tp}% · SL -${sl}%\n` +
                `_Experimental: closes only if still beyond level after 5s_`,
          );

          // Dedicated recheck after 5s (don't wait for next 30s tick)
          setTimeout(() => {
            void recheckAndMaybeClose(bot, u, hit, tp, sl);
          }, CONFIRM_MS);
          continue;
        }

        // Already pending same kind — recheck handled by setTimeout
      }
    }
  } catch (e) {
    console.error('[tpsl] tick', e);
  } finally {
    running = false;
  }
}

async function recheckAndMaybeClose(
  bot: Bot,
  u: Unit,
  expected: TriggerKind,
  tp: number,
  sl: number,
): Promise<void> {
  const key = u.key;
  const pend = pending.get(key);
  if (!pend || pend.kind !== expected) return;
  if (closing.has(key)) return;

  // SHADOW mode (CF_EXIT_SHADOW=on): cut hot/sleepy hanya boleh LOG, tidak pernah close.
  // Posisi yang di-arm oleh cut (fee 0%, umur <24h) TIDAK lolos feeTpDecision → tanpa guard ini
  // recheck selalu gagal → arm ulang tiap tick = spam alert (insiden 15 Okt 05:2x WIB).
  if (shadowOn() && pend.source === 'cut') {
    pending.delete(key);
    console.log(`[exitcut] SHADOW suppress close ${key} (${pend.cutKind ?? 'cut'}) — log only`);
    return;
  }

  // Re-read enrollment — any rung still enrolled keeps the unit alive
  const enrolled = listTpSlEnrolledPositions();
  const still = enrolled.some(
    (x) => x.chainId === u.chainId && u.tokenIds.includes(x.tokenId),
  );
  if (!still) {
    pending.delete(key);
    return;
  }
  if (!listPrefsWithTpSlEnabled().length) {
    pending.delete(key);
    return;
  }

  const chainId = u.chainId as SupportedChainId;
  const m = await measureUnit(u);
  if (!m) {
    pending.delete(key);
    for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });
    return;
  }

  // Fee kind dinilai ulang dengan keputusan fee (bukan classify harga).
  const stillHit =
    expected === 'fee'
      ? feeTpDecision(feeTpBase(), {
          feesClaimedUsd: m.feesClaimedUsd,
          unclaimedFeesUsd: m.unclaimedFeesUsd,
          depositsUsd: m.depositsUsd,
          ageMs: m.ageMs,
        }).fire
      : classify(m.pnlPct, { tp, sl }) === expected;
  if (!stillHit) {
    pending.delete(key);
    console.log(
      `[tpsl] recheck failed ${key}: now ${m.pnlPct?.toFixed(2)}% (wanted ${expected})`,
    );
    await notifyAll(
      bot,
      `↩️ TP/SL not confirmed for ${m.label}\n` +
        `After 5s PnL is ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} — still watching`,
    );
    return;
  }

  // Persist → close
  await executeClose(bot, u, expected, m.pnlPct ?? 0, m.pnlUsd, m.label);
}

export function startTpslWatcher(bot: Bot): void {
  if (timer) return;
  console.log(
    `[tpsl] experimental watcher started (poll ${POLL_MS / 1000}s, confirm ${CONFIRM_MS / 1000}s)`,
  );
  // First tick delayed so bot is fully up
  setTimeout(() => void tick(bot), 8_000);
  timer = setInterval(() => void tick(bot), POLL_MS);
}

export function stopTpslWatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  pending.clear();
  closing.clear();
  alerted.clear();
}
