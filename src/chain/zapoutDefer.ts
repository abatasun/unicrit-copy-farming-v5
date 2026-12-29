/**
 * Zapout deferred retry — VRAX lesson (2026-11-19).
 *
 * Gejala: zapout VRAX→USDG gagal 6× berturut-turut dalam ~5 detik pasca-close
 * (Kyber `TransferHelper: TRANSFER_FROM_FAILED` + Uniswap Trading API `reverted: TF`)
 * padahal swap identik SUKSES 24 jam kemudian (tx 0xd9962960…, dapat 11,45 USDG).
 * Akar: gate transfer sementara level token (launchpad pons_v2) — menolak
 * `transferFrom` sesaat setelah token masuk wallet, bukan masalah RPC/route.
 * 6 retry @1s saat token sedang gated = pasti gagal semua, cuma noise alert.
 *
 * Fix: error TF → fail-fast (retry dihentikan), amount DITANDAI deferred
 * (persist di copy_farm.zapout_deferred), lalu retrier berkala menyapu
 * tiap ZAPOUT_DEFER_INTERVAL_MS. Dana tetap milik wallet — tidak pernah hilang,
 * hanya menunggu gate token buka.
 *
 * PURE di sini (tidak ada RPC/API): keputusan + store dibawa sebagai argumen.
 * Wiring: src/chain/swap.ts (fail-fast + tandai), src/index.ts (retrier),
 * src/db/index.ts (field CopyFarmState.zapout_deferred).
 */

/** Pola error "token menolak transferFrom" (TF/TRANSFER_FROM_FAILED/STF). */
const TF_PATTERN = /TRANSFER_FROM_FAILED|\bTF\b|STF|TRANSFER_FROM|transferFrom failed/i;

/** PURE: apakah error ini kategori transfer-gate yang wajib fail-fast? */
export function isTransferFromGateError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return TF_PATTERN.test(msg);
}

export type DeferredZapout = {
  /** chainId (4663, dst). */
  chainId: number;
  /** Alamat ERC-20 yang mau diswap. */
  token: string;
  /** Simbol untuk pesan (meta bisa gagal — simpan dari recovered). */
  symbol: string;
  /** Raw amount (bigint sebagai string JSON-safe). */
  amountRaw: string;
  /** Mode zapout: "usdg" | "eth". */
  mode: "usdg" | "eth";
  /** ISO timestamp pertama kali didefer. */
  deferredAt: string;
  /** ISO timestamp percobaan retrier terakhir (opsional). */
  lastTryAt?: string;
  /** Jumlah percobaan retrier (bukan retry cepat). 0 = belum pernah. */
  tries: number;
  /** Potongan error terakhir (max 200 char) untuk konteks alert. */
  lastError?: string;
};

/** Cap entri deferred supaya state tak membengkak (FIFO buang saat penuh). */
export const DEFERRED_MAX_ENTRIES = 40;

/** Jeda antar percobaan retrier untuk entri yang sama (anti-spam per tick). */
export function deferMinRetryGapMs(): number {
  const n = Number(process.env.ZAPOUT_DEFER_RETRY_GAP_MS ?? 1800000);
  return Number.isFinite(n) && n >= 60000 ? n : 1800000;
}

/** Interval siklus retrier (default 6 jam). 0 = retrier off. */
export function deferIntervalMs(): number {
  const n = Number(process.env.ZAPOUT_DEFER_INTERVAL_MS ?? 21600000);
  return Number.isFinite(n) && n >= 0 ? n : 21600000;
}

/** PURE: gabungkan entri baru ke list lama (dedupe key chain|token|mode, cap FIFO). */
export function mergeDeferred(
  prev: DeferredZapout[],
  next: DeferredZapout,
  nowIso: string,
): DeferredZapout[] {
  const key = `${next.chainId}|${next.token.toLowerCase()}|${next.mode}`;
  const out: DeferredZapout[] = [];
  let merged = false;
  for (const d of prev) {
    const k = `${d.chainId}|${d.token.toLowerCase()}|${d.mode}`;
    if (k === key) {
      merged = true;
      out.push({
        ...d,
        amountRaw: (BigInt(d.amountRaw) + BigInt(next.amountRaw)).toString(),
        deferredAt: d.deferredAt ?? nowIso,
      });
    } else {
      out.push(d);
    }
  }
  if (!merged) out.push({ ...next, deferredAt: nowIso, tries: next.tries ?? 0 });
  // cap FIFO: buang paling tua
  while (out.length > DEFERRED_MAX_ENTRIES) out.shift();
  return out;
}

export type DeferredTick = {
  /** Entri yang layak dicoba sekarang (gap terpenuhi). */
  due: DeferredZapout[];
  /** Entri yang masih menunggu gap. */
  waiting: DeferredZapout[];
};

/** PURE: pilah entri yang jatuh tempo vs menunggu gap. */
export function dueDeferred(list: DeferredZapout[], nowMs: number): DeferredTick {
  const gap = deferMinRetryGapMs();
  const due: DeferredZapout[] = [];
  const waiting: DeferredZapout[] = [];
  for (const d of list) {
    const last = d.lastTryAt ? Date.parse(d.lastTryAt) : Date.parse(d.deferredAt);
    const at = Number.isFinite(last) ? last : 0;
    if (nowMs - at >= gap) due.push(d);
    else waiting.push(d);
  }
  return { due, waiting };
}

/**
 * PURE: anggap entri sukses bila saldo token wallet sudah di bawah amount
 * deferred (sisa ≤ 0,1% amount, atau ≤ ambang dust opsional).
 */
export function isDeferredDone(amountRaw: string, balanceRaw: string, dustRaw?: string): boolean {
  try {
    const amt = BigInt(amountRaw);
    const bal = BigInt(balanceRaw);
    if (amt <= 0n) return true;
    if (bal === 0n) return true;
    if (dustRaw) {
      try {
        if (bal <= BigInt(dustRaw)) return true;
      } catch {
        /* dustRaw tak valid → abaikan */
      }
    }
    // sisa ≤ 0,1% amount → dianggap tuntas
    return bal * 1000n <= amt;
  } catch {
    return false;
  }
}

/** PURE: baris ringkas utk pesan Telegram (1 entri). */
export function deferredLine(d: DeferredZapout, decimals = 18): string {
  const amt = (() => {
    try {
      const raw = BigInt(d.amountRaw);
      const dec = Math.max(0, Math.min(decimals, 36));
      const base = 10n ** BigInt(dec);
      const whole = raw / base;
      const frac = (raw % base).toString().padStart(dec, "0").slice(0, 4);
      return `${whole}.${frac}`;
    } catch {
      return d.amountRaw;
    }
  })();
  return `• ${d.symbol} → ${d.mode === "usdg" ? "USDG" : "native"} · ${amt} (deferred ${d.tries}× · ${d.deferredAt})`;
}
