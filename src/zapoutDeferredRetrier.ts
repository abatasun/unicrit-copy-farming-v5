/**
 * Zapout deferred retrier — VRAX lesson (2026-11-19).
 *
 * Entry deferred (token menolak transferFrom saat zapout pasca-close) disapu
 * berkala di sini, DI LUJAR jalur tick. Logika murni ada di zapoutDefer.ts
 * (dueDeferred / mergeDeferred / isDeferredDone); modul ini hanya wiring:
 * read state → coba swap → tulis balik → notify operator.
 * Env:
 *   ZAPOUT_DEFER_INTERVAL_MS   (default 6h; 0 = off)
 *   ZAPOUT_DEFER_RETRY_GAP_MS  (default 30m antar percobaan per entri)
 */

import type { SupportedChainId } from "./config.js";
import type { DeferredZapout } from "./chain/zapoutDefer.js";

const log = (...a: unknown[]) => console.log("[zapout-defer]", ...a);

type BotRef = {
  api: {
    sendMessage(id: number, text: string, o?: object): Promise<unknown>;
  };
};

/** 1 siklus sweep. Return list entri yang masih tertahan (untuk persist). */
export async function sweepDeferredZapoutsOnce(botRef?: BotRef): Promise<DeferredZapout[]> {
  const { deferIntervalMs, dueDeferred, isDeferredDone } = await import("./chain/zapoutDefer.js");
  const { getDeferredZapouts, setDeferredZapouts } = await import("./db/index.js");
  const { swapExactInOnce } = await import("./chain/swap.js");
  const { CHAINS, primaryStableSymbol } = await import("./config.js");
  const { getTokenMeta, getTokenBalance, formatUnits } = await import("./chain/tokens.js");

  if (deferIntervalMs() === 0) return getDeferredZapouts();

  const all = getDeferredZapouts();
  if (!all.length) return all;
  const { due, waiting } = dueDeferred(all, Date.now());
  if (!due.length) return all;

  const remaining: DeferredZapout[] = [...waiting];
  const doneLines: string[] = [];
  const failLines: string[] = [];

  for (const d of due) {
    const chainId = d.chainId as SupportedChainId;
    try {
      const c = CHAINS[chainId];
      const destSym = d.mode === "usdg" ? primaryStableSymbol(chainId) : c.nativeSymbol;
      const target = d.mode === "usdg" ? c.usdg : c.wrapped;
      if (!target) {
        log(`${d.symbol}: chain ${chainId} tanpa target ${d.mode} — entri dibuang`);
        continue;
      }
      const meta = await getTokenMeta(chainId, d.token as `0x${string}`);
      const balRaw = await getTokenBalance(chainId, d.token as `0x${string}`);
      const dustRaw = 10n ** BigInt(Math.max(0, meta.decimals - 4));
      if (isDeferredDone(d.amountRaw, balRaw.toString(), dustRaw.toString())) {
        doneLines.push(`✅ ${d.symbol} → ${destSym} (saldo habis/dust — tuntas)`);
        continue;
      }
      // cap ke saldo aktual (fee/faktor lain bisa menggerus)
      const use = balRaw < BigInt(d.amountRaw) ? balRaw : BigInt(d.amountRaw);
      if (use <= 0n) {
        doneLines.push(`✅ ${d.symbol} (saldo 0 — tuntas)`);
        continue;
      }
      const r = await swapExactInOnce(
        chainId,
        d.token as `0x${string}`,
        target as `0x${string}`,
        use,
        500,
      );
      doneLines.push(
        `✅ ${r.routeLabel ?? "swap"} ${formatUnits(use, meta.decimals)} ${d.symbol} → ${destSym}: ${r.txLink}`,
      );
      log(`${d.symbol} sukses ${r.txLink}`);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      remaining.push({
        ...d,
        tries: (d.tries ?? 0) + 1,
        lastTryAt: new Date().toISOString(),
        lastError: msg,
      });
      failLines.push(`• ${d.symbol}: ${msg}`);
      log(`${d.symbol} masih gagal: ${msg}`);
    }
  }

  setDeferredZapouts(remaining);
  if ((doneLines.length || failLines.length) && botRef?.api) {
    const { config } = await import("./config.js");
    const text =
      `⏸→🔁 Zapout deferred sweep\n` +
      [...doneLines, ...failLines].slice(0, 12).join("\n");
    for (const uid of config.allowedUserIds) {
      try {
        await botRef.api.sendMessage(uid, text.slice(0, 3900), {
          link_preview_options: { is_disabled: true },
        });
      } catch {
        /* notify best-effort */
      }
    }
  }
  return remaining;
}

/** Loop berkala — dipanggil dari index.ts setelah watcher start. */
export function startZapoutDeferredRetrier(botRef: BotRef): void {
  void (async () => {
    const { deferIntervalMs } = await import("./chain/zapoutDefer.js");
    const iv = deferIntervalMs();
    if (iv === 0) {
      log("off (ZAPOUT_DEFER_INTERVAL_MS=0)");
      return;
    }
    log(`ON setiap ${Math.round(iv / 60000)} menit`);
    setInterval(() => {
      sweepDeferredZapoutsOnce(botRef).catch((e) =>
        log("sweep error:", e instanceof Error ? e.message : e),
      );
    }, iv);
    // sekali di boot juga (entri yang menunggu lintas restart)
    setTimeout(() => {
      sweepDeferredZapoutsOnce(botRef).catch((e) =>
        log("sweep error:", e instanceof Error ? e.message : e),
      );
    }, 90_000);
  })();
}
