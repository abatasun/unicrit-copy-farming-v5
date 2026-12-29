import { Bot, InlineKeyboard, type Context } from "grammy";
import { getAddress, isAddress, type Address } from "viem";
import { CHAINS, config, type DexId } from "../config.js";
import { getHotWalletAddress } from "../chain/clients.js";
import {
  COPY_CHAIN,
  COPY_MAX_AGE_MS,
  closeCopiedLink,
  copyFarmManualLinks,
  copyPairLabel,
  executeCopy,
  firstHttpUrl,
  formatAnalysis,
  formatCopyClosed,
  formatCopyFailed,
  formatCopyMinted,
  logCopyFarmAnalysis,
  cachedUsdgUsd,
  minCopyUsdg,
  pollCopyFarm,
  refreshCopyFarmPortfolios,
  snapshotTarget,
  walletUsdgUsd,
  type CopyAnalysis,
} from "../chain/copyFarm.js";
import { effectiveSecBypassMode } from "../chain/copySecBypass.js";
import { feeTpBaseResolved } from "../bot/feeTpPolicy.js";
import { cutBaseResolved } from "../bot/exitCutPolicy.js";
import { gateLabel, noCopyReason, shouldSkipCopy } from "../chain/usdgGate.js";
import { recommendStrategy } from "../chain/strategyAdvisor.js";
import { isStableAddr } from "../chain/tokens.js";
import { logAdvisorShadow, type AdvisorShadowRow } from "./advisorShadowLog.js";
import { rivalVerdict, convictionScore, ilRiskVerdict, type RivalPool } from "./copyRivalGate.js";
import { ilCardTag } from "./ilCalculator.js";
import { darwinWeights, matureLane, rankBatch, type TargetStat } from "./copyBatchRank.js";
import { sampleKey, parseOffsets, eligibleClose, dueSamples, buildRow } from "./postCloseSampler.js";
import { fetchTokenPairs, getTokenPriceUsd } from "../price/dexscreener.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { dailyBreak, memeOfPair, reentryBlock, reentryCooldownHours, reentryLossThresholdUsd, dailyLossStopUsd, dailyLossStopUsdResolved,
} from "../chain/copyRiskGate.js";
import {
  DEFAULT_COPY_FARM_TARGET,
  addCopyFarmSeen,
  formatCopyFarmHistory,
  getCopyFarm,
  getLedgerEntries,
  listTrackedPositions,
  readCopyFarmLog,
  recordLedger,
  markClosed,
  setCopyFarm,
  type CopyFarmLink,
  type CopyFarmState,
} from "../db/index.js";
import { closePosition } from "../chain/close.js";
import {
  zombieScan,
  reapCandidates,
  ZOMBIE_ALERT_H,
  ZOMBIE_REAP_H,
  REAPER_MAX_BATCH,
  type ReaperInput,
  type ReaperVerdict,
} from "./zombieReaper.js";
import { cacheAgeLabel, getCachedPortfolio } from "../db/portfolioCache.js";
import { gmgnBanRemainingMs, gmgnGateStats } from "../gmgn/cli.js";
import { GMGN_DEFER_MAX_KEYS, createDeferQueue, decideGmgnDefer } from "./gmgnDefer.js";
import { requireAuth } from "./auth.js";
import { getSession, resetFlow } from "./session.js";
import { isTelegram429, muteTelegramFromError, telegramMuteRemainingSec, telegramSendMuted } from "./telegramLimit.js";

const POLL_MS = Math.max(2_000, Number(process.env.COPY_FARM_POLL_MS) || 10_000);
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

let timer: ReturnType<typeof setInterval> | null = null;
let portfolioTimer: ReturnType<typeof setInterval> | null = null;
let running = false;
let botRef: Bot | null = null;
const pending = new Map<string, { analysis: CopyAnalysis; at: number }>();
const inflight = new Set<string>();

/** Rate-limit GMGN = ban per-IP; notifikasi skip-nya dibatasi 1× / 3 menit. */
const GMGN_BAN_NOTICE_MS = Math.max(0, Number(process.env.GMGN_BAN_NOTICE_MS ?? 180_000));
let lastGmgnBanNoticeAt = 0;

/**
 * Copy-risk gate (audit 02/11): cooldown re-entry pasca-loss + circuit-breaker harian.
 * PURE decision di copyRiskGate.ts; fungsi ini hanya memetakan data store ke bentuknya.
 * Return alasan blokir, atau null kalau lolos / gate OFF (env default OFF = perilaku lama).
 */
function copyRiskGateBlockReason(token0: string, token1: string, nowMs: number): string | null {
  const positions = listTrackedPositions(COPY_CHAIN, "all").map((p) => ({
    tokenId: p.tokenId,
    token0: p.token0,
    token1: p.token1,
    status: p.status,
    closedAt: p.closedAt ?? undefined,
  }));
  const ledger = getLedgerEntries(COPY_CHAIN).map((l) => ({
    tokenId: l.tokenId,
    kind: l.kind,
    usd: l.usd,
    createdAt: l.createdAt,
    internal: l.internal,
  }));
  const isCore = (addr: string) =>
    addr.toLowerCase() === "0x0000000000000000000000000000000000000000" ||
    [CHAINS[COPY_CHAIN]?.wrapped, CHAINS[COPY_CHAIN]?.usdg, CHAINS[COPY_CHAIN]?.usdc, CHAINS[COPY_CHAIN]?.usdt]
      .filter(Boolean)
      .some((c) => String(c).toLowerCase() === String(addr).toLowerCase());
  const meme = memeOfPair(token0, token1, isCore);
  const rb = reentryBlock({
    meme,
    nowMs,
    positions,
    ledger,
    cooldownHours: reentryCooldownHours(),
    lossThresholdUsd: reentryLossThresholdUsd(),
  });
  if (rb.blocked) return rb.reason ?? "re-entry cooldown";
  const db_ = dailyBreak(nowMs, positions, ledger, dailyLossStopUsdResolved(getCopyFarm().exitPanel?.dailyStopUsd));
  if (db_.blocked) return db_.reason ?? "daily loss stop";
  return null;
}

/**
 * Kandidat yang **ditahan** karena GMGN ban (belum ditandai `seen` → poll 2s
 * berikutnya mencoba lagi begitu ban lewat). Sekali tahan saja: kalau setelah ban
 * lewat kandidat tetap gagal (mis. umur >60s), ia dibuang permanen & dilaporkan jujur.
 */
const deferQueue = createDeferQueue({ maxKeys: GMGN_DEFER_MAX_KEYS });

/** Log telemetri defer (C) — selalu tampil (ban = kejadian penting, bukan noise). */
function logDefer(msg: string): void {
  const g = gmgnGateStats();
  const d = deferQueue.stats();
  console.log(
    `[gmgn] defer ${msg} · held=${d.held} won=${d.won} lostAge=${d.lostAge} lostBan=${d.lostBan} ` +
      `evicted=${d.evicted} size=${d.size} banEvents=${g.banEvents} ` +
      `banTotalSec=${Math.round(g.banTotalMs / 1000)} suppressed=${g.suppressed}`,
  );
}

/** Lepas key dari daftar tahan tanpa laporan (mis. same-pool guard menang duluan). */
function releaseDeferred(key: string): void {
  if (deferQueue.release(key)) logDefer(`lepas ${key} (ditangani jalur lain)`);
}


function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type SplitLegOut = NonNullable<Awaited<ReturnType<typeof executeCopy>>["split"]>[number];

/** Bid-ask split copy: one line per single-sided leg (bid/ask) with its own tx. */
function splitMintedText(a: CopyAnalysis, split: SplitLegOut[]): string {
  const lines = [
    `<b>COPIED</b>  ${esc(copyPairLabel(a))} · bid-ask split`,
    `Target #${esc(a.position.tokenId.toString())}`,
  ];
  for (const leg of split) {
    const label = leg.kind === "bid" ? "BID" : "ASK";
    if (leg.skipped) {
      lines.push(`${label} ${esc(leg.depositSymbol)} — <i>skipped: ${esc(leg.skipped)}</i>`);
    } else {
      lines.push(
        `${label} ${esc(leg.depositSymbol)} $${leg.usd.toFixed(2)} → #${esc(leg.tokenIds.join(", #"))} · <a href="${esc(leg.txLink ?? "")}">tx</a>`,
      );
    }
  }
  const entry = a.why?.split("\n")[0];
  if (entry) lines.push("", `<b>Why</b>  ${esc(entry)}`);
  return lines.join("\n");
}

/** Single-sided/minted text for both scan and split copies. */
function copiedText(
  a: CopyAnalysis,
  ex: { analysis: CopyAnalysis; split?: SplitLegOut[] },
  txLink: string,
  tokenId: bigint,
  targetId: string,
): string {
  return ex.split?.length
    ? splitMintedText({ ...a, why: ex.analysis.why ?? a.why }, ex.split)
    : formatCopyMinted({
        targetTokenId: targetId,
        ourTokenId: tokenId.toString(),
        txLink,
        pair: copyPairLabel(a),
        why: ex.analysis.why,
        gmgn: ex.analysis.gmgn,
        chainId: a.position.chainId,
      });
}

/**
 * Tempel link pool + posisi kita ke notifikasi copy-farm. Jalur close manual harus selalu
 * tersedia: auto-close bisa OFF, bisa gagal berkali-kali, dan posisinya bisa sudah tidak
 * muncul di menu /close (mis. sudah ditutup di luar copy-farm).
 */
function withManualExit(
  text: string,
  l: {
    chainId: CopyFarmLink["chainId"];
    protocol: CopyFarmLink["protocol"];
    dex: CopyFarmLink["dex"];
    pool?: string;
    ourTokenIds: string[];
  },
): string {
  const links = copyFarmManualLinks(l);
  return links.length ? `${text}\n\n<i>Manual exit</i>\n${links.join("\n")}` : text;
}

function logCopyShadowRow(a: CopyAnalysis, lane: "copy_pass" | "copy_skip"): void {
  try {
    const pos = a.position;
    const gm = a.gmgn;
    const depStable = isStableAddr(COPY_CHAIN, a.depositToken);
    const advice = recommendStrategy({
      protocol: pos.protocol,
      fee: a.position.fee ?? 0,
      tvlUsd: gm?.liquidityUsd ?? null,
      volume24hUsd: gm?.volume24hUsd ?? null,
      priceChange: {
        m5: null,
        h1: gm?.change1hPct ?? null,
        h6: null,
        h24: gm?.change24hPct ?? null,
      },
      txns: null,
      depositIsStable: depStable,
      poolHasNative: pos.protocol === "v4" &&
        (String(pos.token0).toLowerCase() === ZERO_ADDR || String(pos.token1).toLowerCase() === ZERO_ADDR),
      tickSpacing: pos.protocol === "v4" ? pos.poolKey?.tickSpacing ?? null : null,
      currentWidthPercent: a.widthPercent ?? null,
    });
    const row: AdvisorShadowRow = {
      ts: Math.floor(Date.now() / 1000),
      chainId: COPY_CHAIN,
      poolAddress: String(pos.poolAddress ?? "").toLowerCase(),
      tokenCa: gm ? String(gm.address ?? "").toLowerCase() : null,
      symbol: gm?.symbol ?? null,
      protocol: pos.protocol,
      fee: a.position.fee ?? null,
      tvlUsd: gm?.liquidityUsd ?? null,
      volume24hUsd: gm?.volume24hUsd ?? null,
      priceChange: { h1: gm?.change1hPct ?? null, h24: gm?.change24hPct ?? null } as AdvisorShadowRow["priceChange"],
      buyRatio1h: null,
      depositIsStable: depStable,
      poolHasNative: pos.protocol === "v4" &&
        (String(pos.token0).toLowerCase() === ZERO_ADDR || String(pos.token1).toLowerCase() === ZERO_ADDR),
      tickSpacing: pos.protocol === "v4" ? pos.poolKey?.tickSpacing ?? null : null,
      adviceKey: advice.key,
      adviceLabel: advice.label,
      confidence: advice.confidence,
      direction: advice.direction,
      suggestedWidthPercent: advice.range.widthPercent ?? null,
      rangePlacement: advice.range.placement ?? "",
      userStrategy: "copy",
      userManualBidAskMode: "",
      userWidthPercent: a.widthPercent ?? null,
      userId: getCopyFarm().operatorUserId ?? null,
      lane,
    };
    logAdvisorShadow(row);
  } catch {
    /* shadow log tidak boleh mengganggu jalur copy */
  }
}

/**
 * PVP rival gate + conviction floor (port ide Azimuth, audit 29/12) — SHADOW ONLY:
 * tidak pernah memblokir copy. Verdict dicatat ke jurnal copy-farm (note) dan
 * console; kalau rival mengancam / skor di bawah floor → prefix ⚔️/🧮 di notif
 * supaya operator bisa menilai secara manual selama masa kalibrasi.
 */
async function shadowRivalAndConviction(a: CopyAnalysis): Promise<string> {
  const tags: string[] = [];
  try {
    const gm = a.gmgn;
    const symbol = gm?.symbol ?? "";
    const candCa = gm?.address ? String(gm.address).toLowerCase() : null;
    const candLiq = gm?.liquidityUsd ?? null;
    if (symbol.length >= 2 && candCa && candLiq != null) {
      const pairs = await fetchTokenPairs(candCa);
      const chainStr = `chain-${COPY_CHAIN}`;
      const pools: RivalPool[] = pairs
        .filter((p) => (p.chainId ?? "") === chainStr)
        .map((p) => {
          const baseId = String(p.baseToken?.address ?? "").toLowerCase();
          const createdAt = p.pairCreatedAt ?? null;
          return {
            key: `${p.dexId ?? "?"}:${p.pairAddress ?? ""}`,
            baseToken: baseId,
            isRival: baseId !== candCa,
            liquidityUsd: p.liquidity?.usd ?? 0,
            volume24hUsd: p.volume?.h24 ?? 0,
            ageHours: createdAt ? (Date.now() - createdAt) / 3_600_000 : null,
          };
        });
      const rv = rivalVerdict(symbol, candCa, candLiq, pools);
      if (rv.rivalExists) {
        const ratioTxt = rv.rivalVsCandidate != null ? ` ${(rv.rivalVsCandidate * 100).toFixed(0)}% liq kita` : "";
        const tag = rv.threatening ? "⚔️ PVP rival mengancam" : "⚔️ PVP rival (kita unggul)";
        tags.push(`${tag}: rival liq $${Math.round(rv.strongest?.liquidityUsd ?? 0).toLocaleString("en-US")}${ratioTxt}`);
        logCopyFarmAnalysis("skipped", a, { note: `shadow-rival: ${tag}${ratioTxt}` });
      }
      // Mature lane (port Azimuth mature.go, shadow 29/12): umur pool KITA sendiri
      // (pool isRival=false terbesar) — pool ≥24h yang masih printing fee = kelas
      // risiko lain dibanding launch segar; fee kering = pool mati walau muda.
      const own = pools.filter((p) => !p.isRival);
      const ownBest = own.length ? own.reduce((x, y) => (y.liquidityUsd > x.liquidityUsd ? y : x)) : null;
      if (ownBest) {
        const mv = matureLane(ownBest.ageHours, gm?.feeTvl24hPct ?? null);
        if (mv.lane === "mature") {
          const tag = `🕰️ mature: ${mv.why}`;
          tags.push(tag);
          logCopyFarmAnalysis("skipped", a, { note: `shadow-mature: ${mv.why}` });
        } else if (mv.lane === "fresh" && mv.stillPrinting === false) {
          const tag = `🕯️ fresh fee kering: ${mv.why}`;
          tags.push(tag);
          logCopyFarmAnalysis("skipped", a, { note: `shadow-mature: ${mv.why}` });
        }
      }
    }
    const cv = convictionScore({
      candidatesInCycle: 1,
      securityOk: a.security?.ok !== false,
      feeTvl24hPct: gm?.feeTvl24hPct ?? null,
      liquidityUsd: candLiq,
      tokenAgeHours: gm?.tokenAgeHours ?? null,
      volume24hUsd: gm?.volume24hUsd ?? null,
    });
    if (cv.belowFloor) {
      tags.push(`🧮 conviction ${cv.score}/100 di bawah floor (${cv.why})`);
      logCopyFarmAnalysis("skipped", a, { note: `shadow-conviction: ${cv.score}/100 (${cv.why})` });
    }
    // Anti-IL (studi 29/12: loss besar = harga sudah menembus range saat entry):
    // tag pisau jatuh / dekat-jurang di kartu + jurnal — SHADOW, tanpa blokir.
    const il = ilRiskVerdict({ sideRangePct: a.sideRangePct ?? null, rangeFill: null });
    if (il.catchingKnife || il.nearRange) {
      tags.push(`🗡️ ${il.catchingKnife ? "pisau jatuh" : "dekat range"}: ${il.why}`);
      logCopyFarmAnalysis("skipped", a, { note: `shadow-il: ${il.catchingKnife ? "knife" : "near"} (${il.why})` });
    }
    // IL-skenario pasca-open (kalkulator geometri, 29/12): proyeksi nilai posisi
    // pada dump tambahan 10/20/30% — masuk jurnal supaya bisa dijoin dengan PnL.
    const ilTag = ilCardTag(a.sideRangePct ?? 0, a.widthPercent ?? 0, [10, 20, 30]);
    if (ilTag) {
      console.log(`[copyfarm] shadow-ilskenario ${a.key}: ${ilTag}`);
      logCopyFarmAnalysis("skipped", a, { note: `shadow-ilskenario: ${ilTag}` });
    }
  } catch {
    /* shadow eval tidak boleh mengganggu jalur copy */
  }
  return tags.join(" · ");
}

async function notify(text: string, keyboard?: InlineKeyboard): Promise<void> {
  if (!botRef) return;
  if (telegramSendMuted()) {
    console.warn(`[copyfarm] notify skipped — Telegram rate limit (${telegramMuteRemainingSec()}s left)`);
    return;
  }
  const cf = getCopyFarm();
  const ids = new Set<number>([...config.allowedUserIds]);
  if (cf.operatorUserId) ids.add(cf.operatorUserId);
  for (const uid of ids) {
    try {
      await botRef.api.sendMessage(uid, text.slice(0, 3900), {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: keyboard,
      });
    } catch (e) {
      if (isTelegram429(e)) {
        const sec = muteTelegramFromError(e);
        console.warn(`[copyfarm] Telegram 429 — pausing notify ~${sec}s`);
        return;
      }
      console.warn("[copyfarm] notify", uid, e instanceof Error ? e.message : e);
    }
  }
}

const BYPASS_CHOICES = ["off", "gmgn", "top10", "tax", "rug", "all"] as const;

/** Label mode bypass efektif (override TG kalau ada, else env) utk status/panel. */
function bypassLabel(cf: CopyFarmState): string {
  const mode = effectiveSecBypassMode(cf.secBypassMode);
  const hasOverride = typeof cf.secBypassMode === "string" && cf.secBypassMode.trim() !== "";
  const name = mode.length === 0 ? "off" : mode.join("+");
  return hasOverride ? `${name} (TG)` : `${name} (env)`;
}

/** Label pendek tombol panel: mode efektif + tanda override. */
function bypassShort(cf: CopyFarmState): string {
  const mode = effectiveSecBypassMode(cf.secBypassMode);
  const hasOverride = typeof cf.secBypassMode === "string" && cf.secBypassMode.trim() !== "";
  const name = mode.length === 0 ? "off" : mode.join("+");
  return hasOverride ? name + " •" : name;
}

/** Label circuit-breaker harian: angka efektif + sumber (TG override / env). */
function dailyStopLabel(cf: CopyFarmState): string {
  const raw = cf.exitPanel?.dailyStopUsd;
  const usd = dailyLossStopUsdResolved(raw);
  const src = typeof raw === "number" ? "TG" : "env";
  return usd > 0 ? `$${usd} (${src})` : `off (${src})`;
}
function bypassPanelText(): string {
  const rows = [
    "<b>Security bypass — copy farm</b>",
    "Kategori yang diloloskan saat cek keamanan GMGN gagal:",
    "- <b>gmgn</b> — GMGN tak terjangkau (rate-limit/ban/error lookup)",
    "- <b>top10</b> — konsentrasi top-10 holder di atas ambang",
    "- <b>tax</b> — buy/sell tax di atas ambang",
    "- <b>rug</b> — rug ratio tinggi",
    "- <b>all</b> — SEMUA kategori, termasuk honeypot / can't sell / blacklist",
    "- <b>off</b> — fail-closed (perilaku lama, tanpa bypass)",
    "",
    "Setiap copy-via-bypass tetap: alert Telegram + note jurnal + sizing cap & maxOpen tetap jalan.",
  ];
  return rows.join("\n");
}


/** Label pendek tombol auto-exit: ON jika ada saklar aktif (env atau override TG). */
function exitShort(cf: CopyFarmState): string {
  const o = cf.exitPanel ?? null;
  const ftp = feeTpBaseResolved(process.env, o?.feeTp);
  const cut = cutBaseResolved(process.env, o?.cut);
  const hasOv = !!o && (!!o.feeTp || !!o.cut);
  const parts: string[] = [];
  if (ftp.enabled) parts.push("feeTP");
  if (cut.enabled) parts.push("cut");
  const shadow = typeof o?.cut?.shadow === "boolean" ? o.cut.shadow : String(process.env.CF_EXIT_SHADOW ?? "").trim().toLowerCase() === "on";
  if (shadow) parts.push("shadow");
  const name = parts.length === 0 ? "off" : parts.join("+");
  return hasOv ? name + " •" : name;
}

function exitPanelText(cf: CopyFarmState): string {
  const o = cf.exitPanel ?? null;
  const ftp = feeTpBaseResolved(process.env, o?.feeTp);
  const cut = cutBaseResolved(process.env, o?.cut);
  const shadow = typeof o?.cut?.shadow === "boolean" ? o.cut.shadow : String(process.env.CF_EXIT_SHADOW ?? "").trim().toLowerCase() === "on";
  const src = (on: boolean | null | undefined) => (typeof on === "boolean" ? "TG" : "env");
  const rows = [
    "<b>Auto-exit eksperimen — copy farm</b>",
    "HANYA posisi copy-farm. Sumber: env = CF_* .env, TG = override tombol ini.",
    "",
    `Fee-TP  <b>${ftp.enabled ? "ON" : "OFF"}</b> (${src(o?.feeTp?.on)}) — fee ≥${ftp.feePercent}% dep ATAU umur ≥${ftp.maxHours}h → close`,
    `Hot-cut <b>${cut.enabled ? "ON" : "OFF"}</b> (${src(o?.cut?.hot)}) — yield live ≥30%/dep-h + fee ≥0,4% + umur <4h → cut`,
    `Sleepy  <b>${cut.enabled ? "ON" : "OFF"}</b> (${src(o?.cut?.sleepy)}) — umur ≥6h + yield kum <0,5%/dep-h → cut`,
    `Shadow  <b>${shadow ? "ON" : "OFF"}</b> (${src(o?.cut?.shadow)}) — cut hanya LOG, tidak menutup posisi`,
    "",
    `Daily stop <b>${dailyStopLabel(cf)}</b> — realized posisi yang TUTUP hari-UTC ≤ −ambang → stop copy baru (breaker)`,
    "",
    "Ambang angka tetap dari env (CF_FEE_TP_PCT dll). Catatan: env CF_HOT_CUT/CF_SLEEPY_CUT share flag enabled — override TG memisahkan keduanya.",
  ];
  return rows.join("\n");
}


function statusText(cf: CopyFarmState): string {
  const hot = (() => {
    try {
      return getHotWalletAddress();
    } catch {
      return "—";
    }
  })();
  const open = cf.links.filter((l) => l.status === "open");
  const last = cf.lastPollAt ? new Date(cf.lastPollAt).toISOString().slice(11, 19) + " UTC" : "never";
  const ageSec = Math.round(COPY_MAX_AGE_MS / 1000);
  const usdgGate = minCopyUsdg();
  const usdgSnap = cachedUsdgUsd();
  const usdgLine = usdgSnap
    ? `$${usdgSnap.usd.toFixed(2)} (${Math.round(usdgSnap.ageMs / 1000)}s lalu)`
    : "—";
  const usdgBlocked = usdgGate > 0 && usdgSnap != null && usdgSnap.usd < usdgGate;
  const lines = [
    `<b>Copy farm</b>  ${esc(CHAINS[COPY_CHAIN].name)}`,
    `Status  <b>${cf.enabled ? "ON" : "OFF"}</b>`,
    `Target  <code>${esc(cf.target)}</code>`,
    ...(cf.target2 ? [`Target 2  <code>${esc(cf.target2)}</code>`] : []),
    `Wallet  <code>${esc(hot)}</code>`,
    `Auto mint  ${cf.autoMint ? "ON" : "confirm"}  ·  Auto close  ${cf.autoClose ? "ON" : "OFF"}`,
    `Sec bypass  <b>${esc(bypassLabel(cf))}</b>`,
    `Daily stop  <b>${dailyStopLabel(cf)}</b>`,
    `Bid min −${cf.minSideRangePct}%  ·  tax ≤ ${cf.maxTaxPct}%  ·  age &lt; ${ageSec}s (OOR exempt)`,
    `top10 ≤ ${cf.maxTop10Pct > 0 ? `${cf.maxTop10Pct}%` : "off"}`,
    `ETH LP copies  <b>OFF</b> (USDG/stable only)`,
    `Max USDG  ${cf.maxCopyUsdg > 0 ? `${cf.maxCopyUsdg}` : "off"}  ·  max open ${cf.maxOpenCopies > 0 ? cf.maxOpenCopies : "∞"}`,
    `Saldo USDG  ${usdgLine}  ·  gate no-copy  <b>${gateLabel(usdgGate)}</b>` +
      (usdgBlocked ? "  ⚠️ no-copy aktif (saldo di bawah gate)" : ""),
    `Open copies  ${open.length}  ·  seen ${cf.seenKeys.length}`,
    `Last poll  ${esc(last)}`,
  ];
  const snap = getCachedPortfolio(cf.target, COPY_CHAIN, -1);
  if (snap) {
    lines.push(
      `Target AUM  $${snap.usd.toFixed(0)}  (wallet $${snap.walletUsd.toFixed(0)} + LP $${snap.lpUsd.toFixed(0)}` +
        (snap.lpStale ? " ⚠️stale" : "") +
        (snap.v4Usd != null ? ` · v4 $${snap.v4Usd.toFixed(0)}` : "") +
        ` · ${cacheAgeLabel(snap)})`,
    );
  }
  if (cf.target2) {
    const snap2 = getCachedPortfolio(cf.target2, COPY_CHAIN, -1);
    if (snap2) {
      lines.push(
        `Target2 AUM  $${snap2.usd.toFixed(0)}  (wallet $${snap2.walletUsd.toFixed(0)} + LP $${snap2.lpUsd.toFixed(0)}` +
          (snap2.lpStale ? " ⚠️stale" : "") +
          (snap2.v4Usd != null ? ` · v4 $${snap2.v4Usd.toFixed(0)}` : "") +
          ` · ${cacheAgeLabel(snap2)})`,
      );
    }
  }
  if (cf.lastError) lines.push(`<i>${esc(cf.lastError.slice(0, 200))}</i>`);
  return lines.join("\n");
}

function statusKeyboard(cf: CopyFarmState): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(cf.enabled ? "Stop" : "Start", cf.enabled ? "cf:off" : "cf:on")
    .text(cf.autoMint ? "Auto mint ON" : "Confirm mint", "cf:automint")
    .text(cf.autoClose ? "Auto close ON" : "Auto close OFF", "cf:autoclose")
    .row();
  kb.text("ETH / copy", "cf:noop").row();
  addCapRow(
    kb,
    ETH_CAPS,
    cf.maxCopyEth,
    "cf:eth:",
    (n) => (n > 0 ? `${n}` : "off"),
    (a, b) => Math.abs(a - b) < 1e-12,
  );
  kb.text("USDG / copy", "cf:noop").row();
  addCapRow(
    kb,
    USDG_CAPS,
    cf.maxCopyUsdg,
    "cf:usdg:",
    (n) => (n > 0 ? `${n}` : "off"),
    (a, b) => a === b,
  );
  kb.text("Max open", "cf:noop").row();
  addCapRow(
    kb,
    OPEN_CAPS,
    cf.maxOpenCopies,
    "cf:open:",
    (n) => (n > 0 ? `${n}` : "off"),
    (a, b) => a === b,
  );
  kb.text(customCapLabel(cf.maxCopyEth, ETH_CAPS, "ETH"), "cf:custom:eth")
    .text(customCapLabel(cf.maxCopyUsdg, USDG_CAPS, "USDG"), "cf:custom:usdg")
    .text(customOpenLabel(cf.maxOpenCopies), "cf:custom:open")
    .row();
  kb.text("Snapshot", "cf:snap").text("History", "cf:history").text("Refresh", "cf:status").row();
  kb.text(`🛡️ Bypass: ${bypassShort(cf)}`, "cf:bypass");
  kb.text(`🎛️ Auto-exit: ${exitShort(cf)}`, "cf:exit");
  return kb;
}

const ETH_CAPS = [0.0005, 0.001, 0.002, 0.005, 0.01, 0] as const;
const USDG_CAPS = [2, 5, 10, 20, 50, 0] as const;
const OPEN_CAPS = [3, 5, 8, 12, 0] as const;

function mark(on: boolean, label: string): string {
  return on ? `✓ ${label}` : label;
}

function limitsText(cf: CopyFarmState): string {
  return (
    `<b>Copy farm limits</b>\n` +
    `ETH LP copies  <b>OFF</b> (skipped — USDG/stable only)\n` +
    `USDG / copy  <b>${cf.maxCopyUsdg > 0 ? `${cf.maxCopyUsdg} USDG` : "off"}</b>\n` +
    `Open copies  <b>${cf.maxOpenCopies > 0 ? cf.maxOpenCopies : "unlimited"}</b>\n` +
    `Gate no-copy  <b>${minCopyUsdg() > 0 ? `saldo USDG &lt; ${gateLabel(minCopyUsdg())}` : "off"}</b>` +
    `  <i>(env CF_MIN_WALLET_USD)</i>\n\n` +
    `<i>ETH/WETH deposits from the target are not copied. Tap USDG/open presets, or Custom.</i>`
  );
}

function isPreset(current: number, presets: readonly number[], eps = 0): boolean {
  return presets.some((p) => (eps > 0 ? Math.abs(p - current) < eps : p === current));
}

function customCapLabel(current: number, presets: readonly number[], unit: string): string {
  const preset = isPreset(current, presets, unit === "ETH" ? 1e-12 : 0);
  if (current > 0 && !preset) return `✓ Custom ${current} ${unit}`;
  return `Custom ${unit}`;
}

function customOpenLabel(current: number): string {
  if (current > 0 && !isPreset(current, OPEN_CAPS)) return `✓ Custom ${current}`;
  return "Custom open";
}

function addCapRow(
  kb: InlineKeyboard,
  values: readonly number[],
  current: number,
  prefix: string,
  fmt: (n: number) => string,
  eq: (a: number, b: number) => boolean,
): void {
  for (let i = 0; i < values.length; i++) {
    const n = values[i]!;
    kb.text(mark(eq(current, n), fmt(n)), `${prefix}${n}`);
    if (i === 2 || i === values.length - 1) kb.row();
  }
}

function limitsKeyboard(cf: CopyFarmState): InlineKeyboard {
  const kb = new InlineKeyboard();
  kb.text("ETH / copy", "cf:noop").row();
  addCapRow(
    kb,
    ETH_CAPS,
    cf.maxCopyEth,
    "cf:eth:",
    (n) => (n > 0 ? `${n}` : "off"),
    (a, b) => Math.abs(a - b) < 1e-12,
  );
  kb.text("USDG / copy", "cf:noop").row();
  addCapRow(
    kb,
    USDG_CAPS,
    cf.maxCopyUsdg,
    "cf:usdg:",
    (n) => (n > 0 ? `${n}` : "off"),
    (a, b) => a === b,
  );
  kb.text("Max open", "cf:noop").row();
  addCapRow(
    kb,
    OPEN_CAPS,
    cf.maxOpenCopies,
    "cf:open:",
    (n) => (n > 0 ? `${n}` : "∞"),
    (a, b) => a === b,
  );
  kb.text(customCapLabel(cf.maxCopyEth, ETH_CAPS, "ETH"), "cf:custom:eth")
    .text(customCapLabel(cf.maxCopyUsdg, USDG_CAPS, "USDG"), "cf:custom:usdg")
    .text(customOpenLabel(cf.maxOpenCopies), "cf:custom:open")
    .row();
  kb.text("← Back", "cf:status");
  return kb;
}

const htmlOpts = {
  parse_mode: "HTML" as const,
  link_preview_options: { is_disabled: true },
};

async function replyStatus(ctx: Context): Promise<void> {
  const cf = getCopyFarm();
  await ctx.reply(statusText(cf), {
    reply_markup: statusKeyboard(cf),
    ...htmlOpts,
  });
}

async function editStatus(ctx: Context): Promise<void> {
  try {
    await ctx.editMessageText(statusText(getCopyFarm()), {
      reply_markup: statusKeyboard(getCopyFarm()),
      ...htmlOpts,
    });
  } catch {
    await replyStatus(ctx);
  }
}

async function editLimits(ctx: Context): Promise<void> {
  const cf = getCopyFarm();
  try {
    await ctx.editMessageText(limitsText(cf), {
      reply_markup: limitsKeyboard(cf),
      ...htmlOpts,
    });
  } catch {
    await ctx.reply(limitsText(cf), {
      reply_markup: limitsKeyboard(cf),
      ...htmlOpts,
    });
  }
}

/**
 * Darwinian weight source (port Azimuth learning loop, shadow 29/12): agregasi
 * jurnal copy-farm kind=closed per target → {n, pnlUsd, wins}. Shadow-only:
 * weight dipakai untuk ranking notif, belum mengubah urutan eksekusi.
 */
function targetStatsFromJournal(): TargetStat[] {
  try {
    const events = readCopyFarmLog(600);
    const byTarget = new Map<string, { n: number; pnlUsd: number; wins: number }>();
    for (const ev of events) {
      if (ev.kind !== "closed" || !ev.target || typeof ev.pnlUsd !== "number" || !Number.isFinite(ev.pnlUsd)) continue;
      const key = String(ev.target).toLowerCase();
      const cur = byTarget.get(key) ?? { n: 0, pnlUsd: 0, wins: 0 };
      cur.n += 1;
      cur.pnlUsd += ev.pnlUsd;
      if (ev.pnlUsd > 0) cur.wins += 1;
      byTarget.set(key, cur);
    }
    return [...byTarget.entries()].map(([target, s]) => ({ target, ...s }));
  } catch {
    return [];
  }
}

async function handleNewOpens(opened: CopyAnalysis[]): Promise<void> {
  const cf = getCopyFarm();
  // Batch ranking shadow (port Azimuth ranked.go + darwin loop, 29/12): weight
  // per target dari jurnal closed (smoothing prior, clamp 0.5–1.5), rank
  // kandidat window poll ini — SHADOW ONLY, hanya console log.
  const darwin = darwinWeights(targetStatsFromJournal());
  const wOf = (target: string | undefined) =>
    darwin.find((w) => w.target === String(target ?? cf.target ?? "").toLowerCase())?.weight ?? 1;
  const openedRanked = rankBatch(
    opened.map((a) => ({
      key: a.key,
      conviction: convictionScore({
        candidatesInCycle: opened.length,
        securityOk: a.security?.ok !== false,
        feeTvl24hPct: a.gmgn?.feeTvl24hPct ?? null,
        liquidityUsd: a.gmgn?.liquidityUsd ?? null,
        tokenAgeHours: a.gmgn?.tokenAgeHours ?? null,
        volume24hUsd: a.gmgn?.volume24hUsd ?? null,
      }).score,
      darwinWeight: wOf(a.target),
    })),
  );
  for (const a of opened) {
    const idx = openedRanked.findIndex((r) => r.key === a.key);
    if (idx >= 0) {
      const rk = openedRanked[idx]!;
      console.log(
        `[copyfarm] shadow-rank ${a.key}: rank#${idx + 1}/${openedRanked.length}` +
          ` conv ${rk.conviction} × w ${rk.darwinWeight.toFixed(2)} = ${rk.score.toFixed(1)}` +
          `${darwin.length ? "" : " (tanpa data darwin)"}`,
      );
    }
  }
  // Same-pool guard: skip if we already have an OPEN copy in the same pool
  // (multi-target can surface two targets entering the same pool — one copy per pool).
  const poolOf = (l: CopyFarmLink) => l.pool ?? "";
  const openPools = new Set(
    getCopyFarm()
      .links.filter((l) => l.status === "open" || l.status === "close_failed")
      .map(poolOf)
      .filter((p) => p !== ""),
  );
  for (const a of opened) {
    if (inflight.has(a.key)) continue;
    inflight.add(a.key);
    try {
      const aPool = a.position.poolAddress ? String(a.position.poolAddress).toLowerCase() : "";
      if (aPool && openPools.has(aPool)) {
        logCopyFarmAnalysis("skipped", a, { note: "same-pool guard — open copy exists in this pool" });
        releaseDeferred(a.key);
        addCopyFarmSeen([a.key]);
        await notify(`${formatAnalysis(a, a.target || cf.target)}\n\n<b>Skip</b>  already open in this pool (same-pool guard)`);
        continue;
      }
      const body = formatAnalysis(a, a.target || cf.target);
      // CF_COPY_SEC_BYPASS: kandidat lolos lewat bypass keamanan → alert eksplisit,
      // operator bisa manual-close kalau ternyata nyangkut (exit terkunci dsb).
      if (a.security?.bypassed) {
        const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        await notify(
          `⚠️ <b>security-bypass</b> ${esc(a.security.reason ?? "?")} · ${esc(a.security.symbol ?? `${a.position.symbol0}/${a.position.symbol1}`)} — copy dilanjutkan sesuai CF_COPY_SEC_BYPASS`,
        );
      }
      if (a.skipReason) {
        logCopyFarmAnalysis("skipped", a);
        logCopyShadowRow(a, "copy_skip");
        // Rate-limit GMGN = ban per-IP & sementara. Kandidat yang di-skip permanen
        // (ditandai `seen`) hilang begitu saja — jadi kalau ban-nya pendek dan
        // kandidatnya masih segar saat ban lewat, TAHAN (jangan tandai seen):
        // poll 2s berikutnya otomatis mencoba lagi. Gerbang keamanan tetap sama.
        if (a.security?.transient) {
          const banLeftMs = gmgnBanRemainingMs();
          const ageMs = a.ageMs ?? null;
          const d = decideGmgnDefer({ banLeftMs, ageMs, maxAgeMs: COPY_MAX_AGE_MS });
          if (d.hold) {
            const { first, evicted } = deferQueue.hold(a.key);
            if (first) {
              for (const k of evicted) logDefer(`evict ${k} — antrean penuh (${GMGN_DEFER_MAX_KEYS})`);
              logDefer(`tahan ${a.key} — ${d.reason}`);
            }
            if (Date.now() - lastGmgnBanNoticeAt > GMGN_BAN_NOTICE_MS) {
              lastGmgnBanNoticeAt = Date.now();
              await notify(
                `${body}\n\n<b>Skip sementara</b>  ⚠️ GMGN ban IP ${Math.ceil(banLeftMs / 1000)}s — ` +
                  `kandidat ditahan & dicoba lagi otomatis (${d.reason})`,
              );
            }
            continue;
          }
          deferQueue.lostBan();
          logDefer(`buang ${a.key} — ${d.reason}`);
          addCopyFarmSeen([a.key]);
          if (Date.now() - lastGmgnBanNoticeAt > GMGN_BAN_NOTICE_MS) {
            lastGmgnBanNoticeAt = Date.now();
            await notify(`${body}\n\n<b>Skip</b>  ⚠️ GMGN rate-limit (ban IP) — security tak dapat dicek (${d.reason})`);
          }
          continue;
        }
        // Kandidat yang tadinya ditahan saat ban, lalu tetap gagal setelah ban lewat
        // (umumnya: umur > COPY_MAX_AGE_MS) → lapor jujur bahwa copy-nya hilang
        // karena ban, bukan karena tokennya buruk.
        const heldSince = deferQueue.lostAge(a.key);
        if (heldSince !== null) {
          const heldSec = Math.round((Date.now() - heldSince) / 1000);
          logDefer(`hilang ${a.key} setelah ditahan ${heldSec}s — ${a.skipReason}`);
          addCopyFarmSeen([a.key]);
          await notify(
            `${body}\n\n<b>Skip</b>  ditahan ${heldSec}s menunggu GMGN ban, lalu lewat jendela umur — copy hilang`,
          );
          continue;
        }
        addCopyFarmSeen([a.key]);
        await notify(body);
        continue;
      }
      const heldSince = deferQueue.won(a.key);
      if (heldSince !== null) {
        logDefer(`menang ${a.key} — lolos setelah ditahan ${Math.round((Date.now() - heldSince) / 1000)}s`);
      }
      addCopyFarmSeen([a.key]);
      logCopyShadowRow(a, "copy_pass");
      // Gate no-copy (aturan operator): saldo USDG di bawah ambang → jangan buka copy baru.
      // Read gagal → walletUsdgUsd() balikin Infinity (gate tidak memblokir), sudah di-log.
      const minUsdg = minCopyUsdg();
      if (minUsdg > 0) {
        const usdg = await walletUsdgUsd();
        if (shouldSkipCopy(usdg, minUsdg)) {
          const reason = noCopyReason(usdg, minUsdg);
          logCopyFarmAnalysis("skipped", a, { note: reason });
          await notify(
            `${body}\n\n<b>Skip — no copy</b>  saldo USDG $${usdg.toFixed(2)} &lt; gate ${gateLabel(minUsdg)}` +
              `\n<i>${reason}</i>`,
          );
          continue;
        }
      }
      const live = getCopyFarm();
      const openCount = live.links.filter((l) => l.status === "open").length;
      if (live.maxOpenCopies > 0 && openCount >= live.maxOpenCopies) {
        logCopyFarmAnalysis("skipped", a, {
          note: `max open copies ${live.maxOpenCopies}`,
        });
        await notify(`${body}\n\n<b>Skip</b>  max open copies ${live.maxOpenCopies} reached`);
        continue;
      }
      // Copy-risk gate (audit 02/11): cooldown re-entry pasca-loss + circuit-breaker harian.
      // Default env OFF = perilaku lama. Kandidat TIDAK ditandai seen di sini —
      // poll berikutnya menilai ulang begitu cooldown/breaker lewat (kandidat OOR memang
      // copyable melewati umur; kandidat in-range akan usang sendiri oleh age gate).
      {
        const blockReason = copyRiskGateBlockReason(a.position.token0, a.position.token1, Date.now());
        if (blockReason) {
          logCopyFarmAnalysis("skipped", a, { note: blockReason });
          await notify(`${body}\n\n<b>Skip</b>  🧊 ${blockReason}`);
          continue;
        }
      }
      // PVP rival + conviction floor — SHADOW ONLY (port Azimuth, audit 29/12):
      // verdict dicatat ke jurnal; tag ⚔️/🧮 ditampilkan di notif tanpa memblokir.
      const shadowTags = await shadowRivalAndConviction(a);
      const bodyShadow = shadowTags ? `${body}\n\n<b>Shadow</b>  ${shadowTags}` : body;
      if (!cf.autoMint) {
        const id = a.key.replace(/[^a-z0-9]/gi, "").slice(-12);
        pending.set(id, { analysis: a, at: Date.now() });
        logCopyFarmAnalysis("pending", a, { note: "waiting for confirm" });
        const kb = new InlineKeyboard().text("Copy this LP", `cf:go:${id}`).text("Skip", `cf:no:${id}`);
        await notify(`${bodyShadow}\n\n<i>Tap Copy to mint the same portfolio %.</i>`, kb);
        continue;
      }
      await notify(`${bodyShadow}\n\n<i>Minting…</i>`);
      const { result, analysis, split, ourTokenIds } = await executeCopy(a);
      await notify(
        withManualExit(
          copiedText(a, { analysis, split }, result.txLink, result.tokenId, a.position.tokenId.toString()),
          {
            chainId: a.position.chainId,
            protocol: a.position.protocol,
            dex: a.position.dex ?? "uniswap",
            pool: a.position.poolId ?? (typeof a.position.poolAddress === "string" ? a.position.poolAddress : undefined),
            ourTokenIds,
          },
        ),
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logCopyFarmAnalysis("copy_failed", a, { error: msg });
      await notify(
        withManualExit(formatCopyFailed(a.position.tokenId.toString(), msg), {
          chainId: a.position.chainId,
          protocol: a.position.protocol,
          dex: a.position.dex ?? "uniswap",
          pool: a.position.poolId ?? (typeof a.position.poolAddress === "string" ? a.position.poolAddress : undefined),
          ourTokenIds: [],
        }),
      );
      addCopyFarmSeen([a.key]);
    } finally {
      inflight.delete(a.key);
    }
  }
}

async function handleCloses(closed: Awaited<ReturnType<typeof pollCopyFarm>>["closed"]): Promise<void> {
  const cf = getCopyFarm();
  if (!cf.autoClose) {
    for (const l of closed) {
      await notify(
        withManualExit(
          `<b>TARGET CLOSED</b>\n` +
            `Target #${esc(l.targetTokenIds.join(", #"))}\n` +
            `Ours still open #${esc(l.ourTokenIds.join(", #"))}\n` +
            `<i>Auto-close is OFF — /list to exit.</i>`,
          l,
        ),
      );
    }
    return;
  }
  for (const l of closed) {
    const isRetry = l.status === "close_failed";
    try {
      const { lines, why } = await closeCopiedLink(l);
      const blob = lines.join("\n");
      const failed = lines.some((x) => /^close #\S+ failed/i.test(x));
      const alreadyGone = lines.some((x) => /^already closed #/i.test(x));
      const extra = lines
        .filter((x) => !/^closed #\S+/i.test(x.trim()) && !/^already closed #/i.test(x.trim()))
        .map((x) => x.replace(/https?:\/\/[^\s]+/g, "tx"))
        .join("\n")
        .slice(0, 400);
      if (failed) {
        // First failure: notify once. Later poll retries: log only (avoid Telegram spam).
        if (!isRetry) {
          await notify(
            withManualExit(
              `<b>CLOSE FAILED</b> — will retry\n` + `Target #${esc(l.targetTokenIds.join(", #"))}\n` + `${esc(blob.slice(0, 400))}`,
              l,
            ),
          );
        } else {
          console.warn(`[copyfarm] close still failing #${l.targetTokenIds.join(",")} attempt=${(l.closeAttempts ?? 0) + 1}`);
        }
      } else {
        await notify(
          withManualExit(
            formatCopyClosed({
              targetTokenIds: l.targetTokenIds,
              ourTokenIds: l.ourTokenIds,
              txLink: firstHttpUrl(blob),
              extra: (alreadyGone ? `already closed (manual) · ${extra || ""}` : isRetry ? `retried OK · ${extra || ""}` : extra)?.trim() || undefined,
              why,
            }),
            l,
          ),
        );
      }
    } catch (e) {
      if (!isRetry) {
        await notify(
          `<b>CLOSE FAILED</b> — will retry\n` +
            `Target #${esc(l.targetTokenIds.join(", #"))}\n` +
            `${esc(e instanceof Error ? e.message.slice(0, 400) : String(e))}`,
        );
      } else {
        console.warn("[copyfarm] close retry threw", l.targetTokenIds.join(","), e instanceof Error ? e.message.slice(0, 200) : e);
      }
    }
  }
}

// ─── Post-close price sampler (basis OOS trailing TP, 29/12) ───
const POST_CLOSE_FILE = path.join(process.cwd(), "data", "post_close_price.jsonl");
const postCloseSampled = new Set<string>();
let postCloseLoaded = false;
let postCloseRunning = false;

function loadPostCloseSampled(): void {
  if (postCloseLoaded) return;
  postCloseLoaded = true;
  try {
    if (!fs.existsSync(POST_CLOSE_FILE)) return;
    for (const line of fs.readFileSync(POST_CLOSE_FILE, "utf8").split("\n")) {
      try {
        const row = JSON.parse(line) as { closeTs?: number; offsetMin?: number };
        if (typeof row.closeTs === "number" && typeof row.offsetMin === "number") {
          postCloseSampled.add(sampleKey(row.closeTs, row.offsetMin));
        }
      } catch {
        /* skip baris rusak */
      }
    }
  } catch {
    /* fail-open */
  }
}

/**
 * Sampler harga pasca-close — SHADOW: fetch harga DexScreener token yang
 * barusan di-close pada offset +2m/+15m/+1h/+4h/+24h (env CF_POST_CLOSE_OFFSETS),
 * append ke data/post_close_price.jsonl. Basis OOS untuk evaluasi trailing TP
 * nanti. Best-effort: tidak pernah throw, cap 3 fetch/tick, lookback 72h,
 * price null tetap dicatat (gap terlihat, tidak retry tanpa akhir).
 */
async function runPostCloseSampler(): Promise<void> {
  if (postCloseRunning) return;
  postCloseRunning = true;
  try {
    loadPostCloseSampled();
    const now = Date.now();
    const offsets = parseOffsets(process.env.CF_POST_CLOSE_OFFSETS);
    const events = readCopyFarmLog(600).filter((ev) => ev.kind === "closed");
    let budget = 3;
    const newRows: string[] = [];
    for (const ev of events) {
      if (budget <= 0) break;
      if (!eligibleClose(ev, now, 72)) continue;
      const ca = ev.gmgn?.address;
      if (!ca) continue;
      const due = dueSamples(ev.ts, now, offsets, postCloseSampled);
      for (const d of due) {
        if (budget <= 0) break;
        budget -= 1;
        postCloseSampled.add(d.key);
        let price: number | null = null;
        try {
          price = await getTokenPriceUsd(COPY_CHAIN, ca.toLowerCase() as Address);
        } catch {
          price = null;
        }
        newRows.push(JSON.stringify(buildRow(ev, d.offsetMin, price, Date.now())));
      }
    }
    if (newRows.length > 0) {
      try {
        fs.mkdirSync(path.dirname(POST_CLOSE_FILE), { recursive: true });
        fs.appendFileSync(POST_CLOSE_FILE, newRows.join("\n") + "\n");
        console.log(`[copyfarm] post-close samples +${newRows.length}`);
      } catch (e) {
        console.warn("[copyfarm] post-close write failed", e instanceof Error ? e.message : e);
      }
    }
  } catch (e) {
    console.warn("[copyfarm] post-close sampler", e instanceof Error ? e.message : e);
  } finally {
    postCloseRunning = false;
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { opened, closed, notes } = await pollCopyFarm();
    for (const n of notes) console.log("[copyfarm]", n);
    // Exit first — never let slow auto-mints delay following the target's close.
    await handleCloses(closed);
    await handleNewOpens(opened);
    void runPostCloseSampler();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn("[copyfarm] tick", msg);
    setCopyFarm({ lastError: msg.slice(0, 320) });
  } finally {
    running = false;
  }
}

export function startCopyFarmWatcher(bot: Bot): void {
  botRef = bot;
  if (timer) return;
  const cf = getCopyFarm();
  console.log(`[copyfarm] watcher ${cf.enabled ? "ON" : "OFF"} target=${cf.target} poll=${POLL_MS / 1000}s`);
  {
    const v = String(process.env.CF_IDINDEX_TRIM ?? "on").toLowerCase();
    const trimOn = !(v === "off" || v === "0" || v === "false");
    const liveTtlMs = Math.max(0, Number(process.env.CF_IDINDEX_LIVE_TTL_MS ?? 10 * 60 * 1000));
    const deadMs = Math.max(liveTtlMs, Number(process.env.CF_DEAD_REPROBE_MS ?? 6 * 60 * 60 * 1000));
    console.log(
      `[copyfarm] id-index inkremental trim=${trimOn ? "ON" : "OFF"} liveTtl=${Math.round(liveTtlMs / 60000)}m deadReprobe=${Math.round(deadMs / 60000)}m (off → perilaku lama)`,
    );
    const lpTruth = !(String(process.env.CF_LP_TRUTH ?? "on").toLowerCase() === "off" || String(process.env.CF_LP_TRUTH ?? "on").toLowerCase() === "0" || String(process.env.CF_LP_TRUTH ?? "on").toLowerCase() === "false");
    console.log(
      `[copyfarm] lp truth=${lpTruth ? "ON" : "OFF"} (ON → scan otoritatif menimpa LP lama, termasuk 0)`,
    );
  }
  setTimeout(() => void tick(), 12_000);
  timer = setInterval(() => void tick(), POLL_MS);
  setTimeout(() => void refreshCopyFarmPortfolios(), 25_000);
  if (!portfolioTimer) {
    portfolioTimer = setInterval(() => void refreshCopyFarmPortfolios(), 60 * 60 * 1000);
  }
  // Dead-range + Zombie reaper (audit 02/11 → audit 29/12): open ≥ CF_DEAD_RANGE_H
  // dgn fee akumulasi <$1 = range mati. Tiga tingkat (keputusan murni di
  // zombieReaper.ts, dites 22 PASS):
  //   hold     → alarm sekali per posisi (perilaku lama)
  //   escalate → ≥ CF_ZOMBIE_ALERT_H (default 48h) sejak mati → alarm "siap reap"
  //   reap     → ≥ CF_ZOMBIE_REAP_H (default 72h) → AUTO-CLOSE via closePosition()
  //              jalur tpslWatcher (ledger withdrawal+fee_claim, markClosed) —
  //              membebaskan working capital yang nyangkut (kasus Des: ~$474).
  // Auto-close hanya jika cf.autoClose aktif; ladder multi-rung TIDAK pernah
  // di-reap otomatis; batch dibatasi CF_ZOMBIE_MAX_BATCH (default 3/tick);
  // CF_ZOMBIE_REAP_H=0 = alert-only; CF_DEAD_RANGE_H=0 = semua off.
  const deadHours = Math.max(0, Number(process.env.CF_DEAD_RANGE_H) || 72);
  if (deadHours > 0) {
    const firstDeadAt = new Map<string, number>();
    const deadAlerted = new Set<string>();
    const deadEscalated = new Set<string>();
    const reaperTimer: ReturnType<typeof setInterval> = setInterval(() => {
      void (async () => {
        try {
          const now = Date.now();
          const tracked = listTrackedPositions(COPY_CHAIN, "open");
          const opens: ReaperInput[] = tracked.map((p) => {
            const feeUsd = getLedgerEntries(COPY_CHAIN, p.tokenId, "fee_claim")
              .filter((l) => !l.internal)
              .reduce((a, b) => a + Math.abs(b.usd || 0), 0);
            const ageHours = (now - p.openedAt) / 3_600_000;
            const isDead = ageHours >= deadHours && feeUsd < 1;
            if (isDead && !firstDeadAt.has(p.tokenId)) firstDeadAt.set(p.tokenId, now);
            return {
              tokenId: p.tokenId,
              openedAtMs: p.openedAt,
              feeUsd,
              ageHours,
              hoursSinceDead: firstDeadAt.has(p.tokenId)
                ? (now - firstDeadAt.get(p.tokenId)!) / 3_600_000
                : 0,
              ladderId: p.ladderId,
              protocol: p.protocol,
              dex: p.dex,
            };
          });
          // Prune state posisi yang sudah tidak open (close manual/flip).
          const openIds = new Set(tracked.map((p) => p.tokenId));
          for (const id of [...firstDeadAt.keys()]) if (!openIds.has(id)) firstDeadAt.delete(id);
          for (const id of [...deadAlerted]) if (!openIds.has(id)) deadAlerted.delete(id);
          for (const id of [...deadEscalated]) if (!openIds.has(id)) deadEscalated.delete(id);

          const verdicts = zombieScan(now, opens, deadHours);
          for (const v of verdicts) {
            if (v.status === "hold" && !deadAlerted.has(v.tokenId)) {
              deadAlerted.add(v.tokenId);
              void notify(
                `🪦 <b>Range mati</b> #${v.tokenId} — open ${Math.round(v.ageHours)} jam, fee akumulasi $${v.feeUsd.toFixed(2)} ` +
                  `(pola audit 02/11: fee&lt;$1 dominan loss besar). Cek /list — pertimbangkan close atau flip.`,
              );
              console.log(`[copyfarm] dead-range alert #${v.tokenId} fee=$${v.feeUsd.toFixed(2)}`);
            } else if (v.status === "escalate" && !deadEscalated.has(v.tokenId)) {
              deadEscalated.add(v.tokenId);
              void notify(
                `⏳ <b>Zombie</b> #${v.tokenId} — mati ${Math.round(v.ageHours)} jam, fee $${v.feeUsd.toFixed(2)}. ` +
                  `Auto-close dalam ${ZOMBIE_REAP_H - Math.max(0, Number(process.env.CF_ZOMBIE_ALERT_H) || 48)} jam ` +
                  `(CF_ZOMBIE_REAP_H). Close manual lebih cepat via /list.`,
              );
              console.log(`[copyfarm] zombie escalate #${v.tokenId} fee=$${v.feeUsd.toFixed(2)}`);
            }
          }

          // REAP — auto-close zombie (kecuali ladder). cf.autoClose=false → alert-only.
          const cands = getCopyFarm().autoClose ? reapCandidates(verdicts) : [];
          for (const v of cands) {
            try {
              console.log(`[copyfarm] reaping zombie #${v.tokenId} age=${Math.round(v.ageHours)}h fee=$${v.feeUsd.toFixed(2)}`);
              const r = await closePosition(
                COPY_CHAIN,
                BigInt(v.tokenId),
                v.protocol,
                v.dex as DexId,
              );
              recordLedger({
                chainId: COPY_CHAIN,
                tokenId: v.tokenId,
                kind: "withdrawal",
                usd: r.withdrawalUsd - r.feesPortionUsd,
                amountHuman: r.amount0Human + r.amount1Human,
                txHash: r.hash,
              });
              if (r.feesPortionUsd > 0) {
                recordLedger({
                  chainId: COPY_CHAIN,
                  tokenId: v.tokenId,
                  kind: "fee_claim",
                  usd: r.feesPortionUsd,
                  txHash: r.hash,
                });
              }
              markClosed(COPY_CHAIN, v.tokenId);
              void notify(
                `♻️ <b>Reaper closed zombie</b> #${v.tokenId} — open ${Math.round(v.ageHours)} jam, fee $${v.feeUsd.toFixed(2)}\n` +
                  `~$${r.withdrawalUsd.toFixed(2)} kembali ke wallet\n` +
                  `tx: ${r.txLink}`,
              );
              console.log(`[copyfarm] reaped #${v.tokenId} wd=$${r.withdrawalUsd.toFixed(2)}`);
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              console.error(`[copyfarm] reap failed #${v.tokenId}`, msg.slice(0, 200));
              void notify(`❌ Reaper gagal close #${v.tokenId}: ${msg.slice(0, 200)}`);
            }
          }
          if (cands.length > 0) {
            console.log(`[copyfarm] reaper batch done: ${cands.length} (max ${REAPER_MAX_BATCH}/tick, alert ${ZOMBIE_ALERT_H}h, reap ${ZOMBIE_REAP_H}h)`);
          }
        } catch (e) {
          console.warn("[copyfarm] dead-range/reaper scan", e instanceof Error ? e.message : e);
        }
      })();
    }, 30 * 60 * 1000);
    void reaperTimer; // jalan selama proses hidup; dihentikan otomatis saat container stop
    console.log(
      `[copyfarm] dead-range alarm ON (open ≥ ${deadHours}h & fee <$1, cek 30m) + zombie reaper ` +
        `(escalate ${ZOMBIE_ALERT_H}h, reap ${ZOMBIE_REAP_H}h batch ${REAPER_MAX_BATCH}, cf.autoClose=${getCopyFarm().autoClose})`,
    );
  }
}

export function stopCopyFarmWatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (portfolioTimer) {
    clearInterval(portfolioTimer);
    portfolioTimer = null;
  }
  botRef = null;
}

export function registerCopyFarm(bot: Bot): void {
  bot.command("copyfarm", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const arg = (ctx.match as string | undefined)?.trim() ?? "";
    const uid = ctx.from!.id;
    setCopyFarm({ operatorUserId: uid });

    if (!arg || arg === "status") {
      await replyStatus(ctx);
      return;
    }
    const low = arg.toLowerCase();
    if (low === "on" || low === "start") {
      setCopyFarm({ enabled: true, operatorUserId: uid });
      const n = await snapshotTarget(getAddress(getCopyFarm().target) as Address);
      await ctx.reply(`Copy farm ON.\nSnapshotted ${n} existing NFTs (won't copy those).\nNew opens on Robinhood will be copied.`);
      await replyStatus(ctx);
      return;
    }
    if (low === "off" || low === "stop") {
      setCopyFarm({ enabled: false });
      await ctx.reply("Copy farm OFF.");
      await replyStatus(ctx);
      return;
    }
    if (low === "auto") {
      setCopyFarm({ autoMint: true });
      await ctx.reply("Auto mint ON — copies after security pass.");
      return;
    }
    if (low === "confirm") {
      setCopyFarm({ autoMint: false });
      await ctx.reply("Confirm mode — you must tap Copy on each new LP.");
      return;
    }
    if (low === "history" || low === "log") {
      await ctx.reply(formatCopyFarmHistory(readCopyFarmLog(20)));
      return;
    }
    if (low === "refresh" || low === "portfolio") {
      await ctx.reply("Refreshing target portfolio (v3+v4)…");
      await refreshCopyFarmPortfolios();
      await replyStatus(ctx);
      return;
    }
    if (low === "limits" || low === "max") {
      const cf = getCopyFarm();
      await ctx.reply(limitsText(cf), {
        reply_markup: limitsKeyboard(cf),
        ...htmlOpts,
      });
      return;
    }
    const maxEth = low.match(/^maxeth\s+(\d+(?:\.\d+)?)$/);
    if (maxEth) {
      const n = Number(maxEth[1]);
      setCopyFarm({ maxCopyEth: n });
      await ctx.reply(n > 0 ? `Max ETH copy → ${n} ETH per position.` : "Max ETH copy OFF.");
      await replyStatus(ctx);
      return;
    }
    const maxUsdg = low.match(/^maxusdg\s+(\d+(?:\.\d+)?)$/);
    if (maxUsdg) {
      const n = Number(maxUsdg[1]);
      setCopyFarm({ maxCopyUsdg: n });
      await ctx.reply(n > 0 ? `Max USDG copy → ${n} USDG per position.` : "Max USDG copy OFF.");
      await replyStatus(ctx);
      return;
    }
    const maxOpen = low.match(/^maxopen\s+(\d+)$/);
    if (maxOpen) {
      const n = Math.floor(Number(maxOpen[1]));
      setCopyFarm({ maxOpenCopies: n });
      await ctx.reply(n > 0 ? `Max open copies → ${n}.` : "Max open copies OFF (unlimited).");
      await replyStatus(ctx);
      return;
    }
    const minUsd = low.match(/^minusd\s+(\d+(?:\.\d+)?)$/);
    if (minUsd) {
      const n = Number(minUsd[1]);
      setCopyFarm({ minUsd: n });
      await ctx.reply(
        n > 0 ? `Min target position → $${n} (positions below are skipped).` : "Min target position OFF (copy everything).",
      );
      await replyStatus(ctx);
      return;
    }
    if (low.startsWith("0x") && isAddress(arg)) {
      const addr = getAddress(arg);
      setCopyFarm({ target: addr, operatorUserId: uid, seenKeys: [] });
      const n = await snapshotTarget(addr);
      await ctx.reply(`Target set to ${addr}\nSnapshotted ${n} NFTs. Existing positions are not copied.`);
      await replyStatus(ctx);
      return;
    }
    const t2set = arg.match(/^target2\s+(0x[a-fA-F0-9]{40})$/i);
    if (t2set) {
      const addr = getAddress(t2set[1]);
      const cur = getCopyFarm();
      if (addr.toLowerCase() === cur.target.toLowerCase()) {
        await ctx.reply("target2 must differ from the primary target.");
        return;
      }
      setCopyFarm({ target2: addr, operatorUserId: uid });
      const n = await snapshotTarget(addr);
      await ctx.reply(`Target 2 set to ${addr}\nSnapshotted ${n} NFTs (not copied). Both targets are now polled.`);
      await replyStatus(ctx);
      return;
    }
    if (low === "target2 off" || low === "target2 none" || low === "target2 clear") {
      setCopyFarm({ target2: null, operatorUserId: uid });
      await ctx.reply("Target 2 removed. Polling primary target only.");
      await replyStatus(ctx);
      return;
    }
    await ctx.reply(
      "Usage:\n" +
        "/copyfarm — status\n" +
        "/copyfarm on | off\n" +
        "/copyfarm auto | confirm\n" +
        "/copyfarm limits — ETH / USDG / open caps (buttons)\n" +
        "/copyfarm refresh — force portfolio cache update\n" +
        "/copyfarm maxeth 0.001 — max ETH per copy (0 = off)\n" +
        "/copyfarm maxusdg 10 — max USDG per copy (0 = off)\n" +
        "/copyfarm maxopen 8 — max open copies (0 = unlimited)\n" +
        "/copyfarm minusd 200 — min $ size of target position to copy (0 = off)\n" +
        "/copyfarm history — last 20 log rows\n" +
        "/copyfarm 0x… — set target wallet\n" +
        "/copyfarm target2 0x… — add second target wallet (target2 off to remove)\n\n" +
        `Default target ${DEFAULT_COPY_FARM_TARGET}`,
    );
  });

  bot.callbackQuery("cf:status", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await editStatus(ctx);
  });

  bot.callbackQuery("cf:on", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    setCopyFarm({ enabled: true, operatorUserId: ctx.from!.id });
    const n = await snapshotTarget(getAddress(getCopyFarm().target) as Address);
    await ctx.answerCallbackQuery({ text: `ON · snapshot ${n}` });
    await editStatus(ctx);
  });

  bot.callbackQuery("cf:off", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    setCopyFarm({ enabled: false });
    await ctx.answerCallbackQuery({ text: "OFF" });
    await editStatus(ctx);
  });

  bot.callbackQuery("cf:automint", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const next = !getCopyFarm().autoMint;
    setCopyFarm({ autoMint: next });
    await ctx.answerCallbackQuery({ text: next ? "Auto mint ON" : "Confirm mint" });
    await editStatus(ctx);
  });

  bot.callbackQuery("cf:limits", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await editLimits(ctx);
  });

  bot.callbackQuery("cf:noop", async (ctx) => {
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery("cf:custom:eth", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    getSession(ctx.from!.id).step = "await_copyfarm_eth";
    await ctx.answerCallbackQuery();
    await ctx.reply("Send max <b>ETH</b> per copy (e.g. <code>0.0003</code>).\n<code>0</code> = off · /cancel to abort.", htmlOpts);
  });

  bot.callbackQuery("cf:custom:usdg", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    getSession(ctx.from!.id).step = "await_copyfarm_usdg";
    await ctx.answerCallbackQuery();
    await ctx.reply("Send max <b>USDG</b> per copy (e.g. <code>7.5</code>).\n<code>0</code> = off · /cancel to abort.", htmlOpts);
  });

  bot.callbackQuery("cf:custom:open", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    getSession(ctx.from!.id).step = "await_copyfarm_open";
    await ctx.answerCallbackQuery();
    await ctx.reply("Send max <b>open copies</b> (e.g. <code>4</code>).\n<code>0</code> = unlimited · /cancel to abort.", htmlOpts);
  });

  bot.on("message:text", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid) return next();
    const step = getSession(uid).step;
    if (step !== "await_copyfarm_eth" && step !== "await_copyfarm_usdg" && step !== "await_copyfarm_open") {
      return next();
    }
    const raw = ctx.message.text.trim().replace(",", ".");
    if (raw.startsWith("/")) return next();
    const n = Number(raw.replace(/[^\d.eE+-]/g, ""));
    if (!Number.isFinite(n) || n < 0) {
      await ctx.reply("Send a number ≥ 0 (or /cancel).");
      return;
    }
    resetFlow(uid);
    if (step === "await_copyfarm_eth") {
      setCopyFarm({ maxCopyEth: n });
      await ctx.reply(n > 0 ? `Max ETH copy → <b>${n} ETH</b>` : "Max ETH copy OFF.", htmlOpts);
    } else if (step === "await_copyfarm_usdg") {
      setCopyFarm({ maxCopyUsdg: n });
      await ctx.reply(n > 0 ? `Max USDG copy → <b>${n} USDG</b>` : "Max USDG copy OFF.", htmlOpts);
    } else {
      const open = Math.floor(n);
      setCopyFarm({ maxOpenCopies: open });
      await ctx.reply(open > 0 ? `Max open copies → <b>${open}</b>` : "Max open copies OFF (unlimited).", htmlOpts);
    }
    await replyStatus(ctx);
  });

  bot.callbackQuery(/^cf:eth:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = Number(ctx.match![1]);
    if (!Number.isFinite(n) || n < 0) {
      await ctx.answerCallbackQuery({ text: "Invalid" });
      return;
    }
    setCopyFarm({ maxCopyEth: n });
    await ctx.answerCallbackQuery({
      text: n > 0 ? `Max ${n} ETH / copy` : "Max ETH OFF",
    });
    await editLimits(ctx);
  });

  bot.callbackQuery(/^cf:usdg:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = Number(ctx.match![1]);
    if (!Number.isFinite(n) || n < 0) {
      await ctx.answerCallbackQuery({ text: "Invalid" });
      return;
    }
    setCopyFarm({ maxCopyUsdg: n });
    await ctx.answerCallbackQuery({
      text: n > 0 ? `Max ${n} USDG / copy` : "Max USDG OFF",
    });
    await editLimits(ctx);
  });

  bot.callbackQuery(/^cf:open:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = Math.floor(Number(ctx.match![1]));
    if (!Number.isFinite(n) || n < 0) {
      await ctx.answerCallbackQuery({ text: "Invalid" });
      return;
    }
    setCopyFarm({ maxOpenCopies: n });
    await ctx.answerCallbackQuery({
      text: n > 0 ? `Max ${n} open` : "Open unlimited",
    });
    await editLimits(ctx);
  });

  // 🛡️ Panel security bypass — override env CF_COPY_SEC_BYPASS tanpa recreate.
  bot.callbackQuery("cf:bypass", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const cf = getCopyFarm();
    const kb = new InlineKeyboard();
    for (const c of BYPASS_CHOICES) {
      const mode = effectiveSecBypassMode(cf.secBypassMode);
      const cur = mode.length === 0 ? "off" : mode.join("+");
      kb.text(mark(cur === c, c.toUpperCase()), `cf:bypmode:${c}`).row();
    }
    kb.text("← Back", "cf:status");
    try {
      await ctx.editMessageText(bypassPanelText(), { reply_markup: kb, ...htmlOpts });
    } catch {
      await ctx.reply(bypassPanelText(), { reply_markup: kb, ...htmlOpts });
    }
    await ctx.answerCallbackQuery();
  });

  // 🎛️ Panel auto-exit eksperimen — fee-TP / hot-cut / sleepy-cut / shadow.
  function exitKb(cf: CopyFarmState): InlineKeyboard {
    const o = cf.exitPanel ?? null;
    const ftp = feeTpBaseResolved(process.env, o?.feeTp);
    const cut = cutBaseResolved(process.env, o?.cut);
    const shadow = typeof o?.cut?.shadow === "boolean" ? o.cut.shadow : String(process.env.CF_EXIT_SHADOW ?? "").trim().toLowerCase() === "on";
    const kb = new InlineKeyboard();
    kb.text(mark(ftp.enabled, `Fee-TP ${ftp.enabled ? "ON" : "off"}`), `cf:exit:feetp:${ftp.enabled ? "off" : "on"}`);
    kb.text(mark(shadow, `Shadow ${shadow ? "ON" : "off"}`), `cf:exit:shadow:${shadow ? "off" : "on"}`).row();
    kb.text(mark(cut.enabled, `Hot-cut ${cut.enabled ? "ON" : "off"}`), `cf:exit:hot:${cut.enabled ? "off" : "on"}`);
    kb.text(mark(cut.enabled, `Sleepy-cut ${cut.enabled ? "ON" : "off"}`), `cf:exit:sleepy:${cut.enabled ? "off" : "on"}`).row();
    // Circuit-breaker harian: preset 300 (env) · 150 · 50 · off
    const ds = dailyLossStopUsdResolved(o?.dailyStopUsd);
    kb.text(mark(ds === 300, `Stop $300`), "cf:exit:stop:300");
    kb.text(mark(ds === 150, `Stop $150`), "cf:exit:stop:150");
    kb.text(mark(ds === 50, `Stop $50`), "cf:exit:stop:50");
    kb.text(mark(ds === 0, `Stop off`), "cf:exit:stop:0").row();
    kb.text("← Back", "cf:status");
    return kb;
  }
  bot.callbackQuery("cf:exit", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const cf = getCopyFarm();
    const kb = exitKb(cf);
    try {
      await ctx.editMessageText(exitPanelText(cf), { reply_markup: kb, ...htmlOpts });
    } catch {
      await ctx.reply(exitPanelText(cf), { reply_markup: kb, ...htmlOpts });
    }
    await ctx.answerCallbackQuery();
  });
  bot.callbackQuery(/^cf:exit:stop:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const n = Number(ctx.match![1]);
    if (!Number.isFinite(n) || n < 0) {
      await ctx.answerCallbackQuery({ text: "Nilai tidak valid", show_alert: true });
      return;
    }
    const cf = getCopyFarm();
    const o = cf.exitPanel ?? {};
    const next = { feeTp: o.feeTp ?? {}, cut: o.cut ?? {}, dailyStopUsd: n };
    setCopyFarm({ exitPanel: next });
    console.log(`[copyfarm] daily stop override → $${n} (TG)`);
    await ctx.answerCallbackQuery({ text: n > 0 ? `Daily stop $${n} ✓` : "Daily stop OFF ✓" });
    const cf2 = getCopyFarm();
    const kb = exitKb(cf2);
    try {
      await ctx.editMessageText(exitPanelText(cf2), { reply_markup: kb, ...htmlOpts });
    } catch {
      await replyStatus(ctx);
    }
  });


  bot.callbackQuery(/^cf:exit:(feetp|shadow|hot|sleepy):(on|off)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const what = ctx.match![1]!;
    const val = ctx.match![2] === "on";
    const cf = getCopyFarm();
    const o = cf.exitPanel ?? {};
    const next = { feeTp: o.feeTp ?? {}, cut: o.cut ?? {} };
    if (what === "feetp") next.feeTp = { ...o.feeTp, on: val };
    if (what === "shadow") next.cut = { ...o.cut, shadow: val };
    if (what === "hot") next.cut = { ...o.cut, hot: val };
    if (what === "sleepy") next.cut = { ...o.cut, sleepy: val };
    // Bersihkan override jadi null-safe: simpan apa adanya (null = ikut env).
    setCopyFarm({ exitPanel: next });
    console.log(`[copyfarm] exit panel override → ${what}=${val} (TG)`);
    await ctx.answerCallbackQuery({ text: `${what} → ${val ? "ON" : "OFF"} ✓` });
    const cf2 = getCopyFarm();
    const kb = exitKb(cf2);
    try {
      await ctx.editMessageText(exitPanelText(cf2), { reply_markup: kb, ...htmlOpts });
    } catch {
      await replyStatus(ctx);
    }
  });


  bot.callbackQuery(/^cf:bypmode:(\w+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const mode = ctx.match![1]!.toLowerCase();
    if (!(BYPASS_CHOICES as readonly string[]).includes(mode)) {
      await ctx.answerCallbackQuery({ text: "Mode tidak dikenal", show_alert: true });
      return;
    }
    // "" = off (fail-closed). Nilai lain = override TG tersimpan di bot.json.
    setCopyFarm({ secBypassMode: mode === "off" ? "" : mode });
    console.log(`[copyfarm] sec bypass override → ${mode === "off" ? "OFF" : mode} (TG)`);
    await ctx.answerCallbackQuery({ text: `Sec bypass: ${mode.toUpperCase()} ✓` });
    const cf2 = getCopyFarm();
    const kb = new InlineKeyboard();
    for (const c of BYPASS_CHOICES) {
      const mode2 = effectiveSecBypassMode(cf2.secBypassMode);
      const cur2 = mode2.length === 0 ? "off" : mode2.join("+");
      kb.text(mark(cur2 === c, c.toUpperCase()), `cf:bypmode:${c}`).row();
    }
    kb.text("← Back", "cf:status");
    try {
      await ctx.editMessageText(bypassPanelText(), { reply_markup: kb, ...htmlOpts });
    } catch {
      await replyStatus(ctx);
    }
  });


  bot.callbackQuery("cf:autoclose", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const next = !getCopyFarm().autoClose;
    setCopyFarm({ autoClose: next });
    await ctx.answerCallbackQuery({
      text: next ? "Auto close ON" : "Auto close OFF",
    });
    await editStatus(ctx);
  });

  bot.callbackQuery("cf:history", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.reply(formatCopyFarmHistory(readCopyFarmLog(20)));
  });

  bot.callbackQuery("cf:snap", async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: "Snapshot…" });
    const n = await snapshotTarget(getAddress(getCopyFarm().target) as Address);
    await ctx.reply(`Snapshotted ${n} target NFTs. Those will not be copied.`);
  });

  bot.callbackQuery(/^cf:go:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const item = pending.get(id);
    if (!item) {
      await ctx.answerCallbackQuery({ text: "Expired" });
      return;
    }
    pending.delete(id);
    // Gate no-copy juga berlaku di jalur konfirmasi manual; item dikembalikan ke pending
    // (bukan dibuang) supaya tombolnya masih bisa ditekan setelah top-up.
    const minUsdg = minCopyUsdg();
    if (minUsdg > 0) {
      const usdg = await walletUsdgUsd();
      if (shouldSkipCopy(usdg, minUsdg)) {
        pending.set(id, item);
        const reason = noCopyReason(usdg, minUsdg);
        logCopyFarmAnalysis("skipped", item.analysis, { note: reason });
        await ctx.answerCallbackQuery({ text: `Saldo $${usdg.toFixed(0)} < gate ${gateLabel(minUsdg)}` });
        await ctx.reply(
          `⚠️ <b>No copy</b> — saldo USDG $${usdg.toFixed(2)} di bawah gate ${gateLabel(minUsdg)}. ` +
            `Top-up dulu, lalu tekan Copy lagi.`,
          htmlOpts,
        );
        return;
      }
    }
    // Copy-risk gate (audit 02/11) — jalur konfirmasi manual: item DITAHAN di pending
    // (bisa ditekan lagi setelah cooldown/breaker lewat), konsisten dgn no-copy di atas.
    {
      const blockReason = copyRiskGateBlockReason(
        item.analysis.position.token0,
        item.analysis.position.token1,
        Date.now(),
      );
      if (blockReason) {
        pending.set(id, item);
        logCopyFarmAnalysis("skipped", item.analysis, { note: blockReason });
        await ctx.answerCallbackQuery({ text: "Copy-risk gate aktif" });
        await ctx.reply(`🧊 <b>Copy ditahan</b> — ${blockReason}. Tombol Copy tetap aktif setelah gate lewat.`, htmlOpts);
        return;
      }
    }
    await ctx.answerCallbackQuery({ text: "Minting…" });
    try {
      const { result, analysis, split, ourTokenIds } = await executeCopy(item.analysis);
      await ctx.reply(
        withManualExit(
          copiedText(
            item.analysis,
            { analysis, split },
            result.txLink,
            result.tokenId,
            item.analysis.position.tokenId.toString(),
          ),
          {
            chainId: item.analysis.position.chainId,
            protocol: item.analysis.position.protocol,
            dex: item.analysis.position.dex ?? "uniswap",
            pool:
              item.analysis.position.poolId ??
              (typeof item.analysis.position.poolAddress === "string" ? item.analysis.position.poolAddress : undefined),
            ourTokenIds,
          },
        ),
        htmlOpts,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logCopyFarmAnalysis("copy_failed", item.analysis, { error: msg });
      await ctx.reply(
        withManualExit(formatCopyFailed(item.analysis.position.tokenId.toString(), msg), {
          chainId: item.analysis.position.chainId,
          protocol: item.analysis.position.protocol,
          dex: item.analysis.position.dex ?? "uniswap",
          pool:
            item.analysis.position.poolId ??
            (typeof item.analysis.position.poolAddress === "string" ? item.analysis.position.poolAddress : undefined),
          ourTokenIds: [],
        }),
        htmlOpts,
      );
    }
  });

  bot.callbackQuery(/^cf:no:(.+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = ctx.match![1]!;
    const item = pending.get(id);
    pending.delete(id);
    if (item) {
      addCopyFarmSeen([item.analysis.key]);
      logCopyFarmAnalysis("skipped", item.analysis, { note: "user declined" });
    }
    await ctx.answerCallbackQuery({ text: "Skipped" });
    await ctx.reply("Skipped this copy.");
  });
}
