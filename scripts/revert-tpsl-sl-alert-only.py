#!/usr/bin/env python3
"""Rollback BYTE-EXACT patch "tpsl-sl-alert-only" (SL peringatan saja, bukan auto-close).

Patch: 2026-10-10
- src/bot/tpslPolicy.ts              (BARU — dihapus saat revert)
- src/bot/tpslWatcher.ts             (levelsFor + cabang alert + alerted set)
- src/db/index.ts                    (pref slAlertOnly)
- src/bot/bot.ts                     (saklar + baris status di /settings)

Dipakai: python scripts/revert-tpsl-sl-alert-only.py [--check]
  --check  : pastikan semua anchor ketemu, JANGAN menulis apa pun
Idempoten: kalau file sudah pra-patch, tidak ada yang berubah (anchor `cur` tak ada).
"""
import hashlib
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NEW_FILE = "src/bot/tpslPolicy.ts"

PAIRS = [
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "import { formatUsd } from '../price/dexscreener.js';\n\nconst POLL_MS = 30_000;",
    "cur": "import { formatUsd } from '../price/dexscreener.js';\nimport {\n  classify,\n  disposition,\n  resolveLevels,\n  type ResolvedLevels,\n  type TriggerKind,\n} from './tpslPolicy.js';\n\nconst POLL_MS = 30_000;"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "type TriggerKind = 'tp' | 'sl';\n\ntype Pending = {",
    "cur": "type Pending = {"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "const pending = new Map<string, Pending>();\n/** Prevent concurrent close of same position */\nconst closing = new Set<string>();",
    "cur": "const pending = new Map<string, Pending>();\n/** Prevent concurrent close of same position */\nconst closing = new Set<string>();\n/** Unit yang sudah dikirim peringatan SL (mode alert saja) — dedupe, agar tak spam tiap 30s */\nconst alerted = new Set<string>();"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "function resolveLevels(\n  p: PositionTpSl,\n): { tp: number; sl: number } {\n  // Prefer any prefs with watcher on; else defaults\n  const users = listPrefsWithTpSlEnabled();\n  const base = users[0]?.prefs ?? DEFAULT_PREFS;\n  const tp = p.tpPercent != null && p.tpPercent > 0 ? p.tpPercent : base.tpPercent;\n  const sl = p.slPercent != null && p.slPercent > 0 ? p.slPercent : base.slPercent;\n  return { tp, sl };\n}\n\nfunction classify(\n  pnlPct: number | null,\n  tp: number,\n  sl: number,\n): TriggerKind | null {\n  if (pnlPct == null || !Number.isFinite(pnlPct)) return null;\n  if (pnlPct >= tp) return 'tp';\n  if (pnlPct <= -sl) return 'sl';\n  return null;\n}",
    "cur": "/**\n * Level efektif satu posisi: nilai posisi bila > 0, else default global (semantik lama),\n * plus saklar global `slAlertOnly`. Logika murni ada di ./tpslPolicy.ts supaya bisa diuji\n * deterministik tanpa RPC.\n */\nfunction levelsFor(p: PositionTpSl): ResolvedLevels {\n  const users = listPrefsWithTpSlEnabled();\n  const base = users[0]?.prefs ?? DEFAULT_PREFS;\n  return resolveLevels(base, p);\n}"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "    if (!watchers.length) {\n      // Global off for everyone — clear pending\n      pending.clear();\n      return;\n    }",
    "cur": "    if (!watchers.length) {\n      // Global off for everyone — clear pending\n      pending.clear();\n      alerted.clear();\n      return;\n    }"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "        if (!m) {\n          // Position gone — unenroll every rung\n          for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });\n          pending.delete(key);\n          continue;\n        }\n\n        const hit = classify(m.pnlPct, tp, sl);\n        const pend = pending.get(key);\n\n        if (!hit) {",
    "cur": "        if (!m) {\n          // Position gone — unenroll every rung\n          for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });\n          pending.delete(key);\n          alerted.delete(key);\n          continue;\n        }\n\n        const hit = classify(m.pnlPct, { tp, sl });\n        const pend = pending.get(key);\n\n        // Mode \"SL alert saja\": peringatkan SEKALI per pelanggaran, JANGAN menutup posisi.\n        if (hit !== 'sl' && alerted.has(key)) alerted.delete(key);\n        if (hit && disposition(hit, slAlertOnly) === 'alert') {\n          if (alerted.has(key)) continue;\n          alerted.add(key);\n          console.log(`[tpsl] SL alert-only ${key} pnl=${m.pnlPct?.toFixed(2)}%`);\n          await notifyAll(\n            bot,\n            `🔔 SL kena (mode ALERT SAJA) — posisi TIDAK ditutup\\n` +\n              `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\\n` +\n              `PnL ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} (${formatUsd(m.pnlUsd)})\\n` +\n              `Level SL -${sl}% tercapai. Tutup manual dari /list kalau perlu.\\n` +\n              `_Mode diubah di /settings · TP +${tp}% tetap auto-close_`,\n          );\n          continue;\n        }\n\n        if (!hit) {"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "        const { tp, sl } = resolveLevels(p);",
    "cur": "        const { tp, sl, slAlertOnly } = levelsFor(p);"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "  const hit = classify(m.pnlPct, tp, sl);\n  if (hit !== expected) {",
    "cur": "  const hit = classify(m.pnlPct, { tp, sl });\n  if (hit !== expected) {"
  },
  {
    "rel": "src/bot/tpslWatcher.ts",
    "pre": "  pending.clear();\n  closing.clear();\n}",
    "cur": "  pending.clear();\n  closing.clear();\n  alerted.clear();\n}"
  },
  {
    "rel": "src/db/index.ts",
    "pre": "  /** Default stop-loss PnL % as positive magnitude (e.g. 15 = close when PnL ≤ -15%) */\n  slPercent: number;",
    "cur": "  /** Default stop-loss PnL % as positive magnitude (e.g. 15 = close when PnL ≤ -15%) */\n  slPercent: number;\n  /**\n   * SL hanya memberi PERINGATAN, tidak menutup posisi (TP tetap menutup otomatis).\n   * Permintaan operator 2026-10-10: \"jangan auto close di SL -20%\".\n   */\n  slAlertOnly: boolean;"
  },
  {
    "rel": "src/db/index.ts",
    "pre": "  slPercent: 15,\n  closeConfirm: true,",
    "cur": "  slPercent: 15,\n  slAlertOnly: false,\n  closeConfirm: true,"
  },
  {
    "rel": "src/db/index.ts",
    "pre": "    slPercent: parseTpSlPercent(p.slPercent, DEFAULT_PREFS.slPercent),\n    closeConfirm:",
    "cur": "    slPercent: parseTpSlPercent(p.slPercent, DEFAULT_PREFS.slPercent),\n    slAlertOnly: parseBool(p.slAlertOnly, false),\n    closeConfirm:"
  },
  {
    "rel": "src/bot/bot.ts",
    "pre": "    `TP/SL watcher: ${prefs.tpSlEnabled ? 'ON' : 'OFF'} (experimental)\\n` +\n    `  defaults: TP +${prefs.tpPercent}% · SL -${prefs.slPercent}%\\n` +",
    "cur": "    `TP/SL watcher: ${prefs.tpSlEnabled ? 'ON' : 'OFF'} (experimental)\\n` +\n    `  defaults: TP +${prefs.tpPercent}% · SL -${prefs.slPercent}%\\n` +\n    `  SL mode: ${prefs.slAlertOnly ? 'ALERT SAJA (tidak auto-close)' : `auto-close di -${prefs.slPercent}%`}\\n` +"
  },
  {
    "rel": "src/bot/bot.ts",
    "pre": "    .text(`TP +${prefs.tpPercent}%`, 'set:tpsl:tp')\n    .text(`SL -${prefs.slPercent}%`, 'set:tpsl:sl')\n    .row()",
    "cur": "    .text(`TP +${prefs.tpPercent}%`, 'set:tpsl:tp')\n    .text(`SL -${prefs.slPercent}%`, 'set:tpsl:sl')\n    .row()\n    // SL: tutup otomatis (default) vs peringatan saja — saklar risiko, bukan alpha\n    .text(mark(!prefs.slAlertOnly, `SL auto-close -${prefs.slPercent}%`), 'set:slalertonly:off')\n    .text(mark(prefs.slAlertOnly, 'SL alert saja'), 'set:slalertonly:on')\n    .row()"
  },
  {
    "rel": "src/bot/bot.ts",
    "pre": "  bot.callbackQuery(/^set:closeconfirm:(on|off)$/, async (ctx) => {",
    "cur": "  bot.callbackQuery(/^set:slalertonly:(on|off)$/, async (ctx) => {\n    if (!(await requireAuth(ctx))) return;\n    const on = ctx.match![1] === 'on';\n    setUserPrefs(ctx.from!.id, { slAlertOnly: on });\n    syncSessionFromPrefs(ctx.from!.id);\n    await ctx.answerCallbackQuery({\n      text: on\n        ? 'SL: alert saja — posisi TIDAK ditutup, cuma diperingatkan'\n        : `SL: auto-close aktif di -${getUserPrefs(ctx.from!.id).slPercent}%`,\n    });\n    await replySettings(ctx, true);\n  });\n\n  bot.callbackQuery(/^set:closeconfirm:(on|off)$/, async (ctx) => {"
  }
]

def read_raw(p: str) -> str:
    # newline="" → CRLF/LF dipertahankan apa adanya (anti translasi diam-diam)
    with open(p, "r", encoding="utf-8", newline="") as f:
        return f.read()

def write_raw(p: str, s: str) -> None:
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(s)

def md5(p: str) -> str:
    with open(p, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()

def main() -> int:
    check = "--check" in sys.argv
    changed = 0
    already = 0
    problems = []

    for rel in sorted({p["rel"] for p in PAIRS}):
        path = os.path.join(ROOT, rel)
        s = read_raw(path)
        eol = "\r\n" if "\r\n" in s else "\n"
        before = s
        for pair in [p for p in PAIRS if p["rel"] == rel]:
            cur = pair["cur"].replace("\n", eol)
            pre = pair["pre"].replace("\n", eol)
            n = s.count(cur)
            if n == 1:
                s = s.replace(cur, pre, 1)
                continue
            if n == 0:
                if s.count(pre) >= 1:
                    already += 1  # sudah pra-patch untuk anchor ini
                    continue
                problems.append(f"{rel}: anchor TIDAK ketemu (cur=0, pre=0)")
                continue
            problems.append(f"{rel}: anchor ganda ({n}x)")
        if problems:
            continue
        if s != before:
            changed += 1
            print(f"  revert {rel}  md5 -> {hashlib.md5(s.encode('utf-8')).hexdigest()}")
            if not check:
                write_raw(path, s)

    nf = os.path.join(ROOT, NEW_FILE)
    if os.path.exists(nf):
        print(f"  hapus {NEW_FILE} (file baru milik patch)  md5={md5(nf)}")
        if not check:
            os.remove(nf)
    else:
        print(f"  {NEW_FILE}: sudah tidak ada")

    if problems:
        print("GAGAL:")
        for p in problems:
            print("  -", p)
        return 1
    print(f"{'CHECK' if check else 'REVERT'} selesai — {changed} file diubah, {already} anchor sudah pra-patch")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
