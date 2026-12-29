#!/usr/bin/env python3
"""Reverse-patch gerbang keamanan CREATE V4 (jalur /add) → kembali ke pre-image.

Pakai:
    python scripts/revert-createv4-gate.py <src_dir> [--out <dir>]

Menulis salinan <src_dir>/bot/bot.ts + session.ts yang sudah di-reverse ke <out>
(default: <src_dir>/../revert-out). Setiap blok di-assert tepat 1 kecocokan;
kalau ada yang tidak cocok → exit 3 (JANGAN deploy)."""
import sys
import pathlib

NL = "\r\n"


def L(*lines):
    return NL.join(lines)


BOT_OPS = [
    # 1) keyboard bypass create-v4
    (L(
        "",
        "/** Keyboard shown when CREATE V4 POOL + MINT is blocked by the token security gate. */",
        "function createV4UnsafeKeyboard(): InlineKeyboard {",
        "  return new InlineKeyboard()",
        "    .text('⚠️ Mint anyway — bypass security', 'createv4:unsafe:go')",
        "    .row()",
        "    .text('❌ Cancel', 'createv4:cancel');",
        "}",
    ), ""),
    # 2) fungsi gerbang generik → kembali ke manualMintSecurityGate (pool-based)
    (L(
        "async function securityGateForTokens(",
        "  chainId: SupportedChainId,",
        "  t0?: Address,",
        "  t1?: Address,",
        "): Promise<{ action: ManualMintAction; reason?: string; lines: string[] }> {",
        "  if (!chainId || !t0 || !t1) return { action: 'pass', lines: [] };",
        "  try {",
    ), L(
        "async function manualMintSecurityGate(s: UserSession): Promise<{",
        "  action: ManualMintAction;",
        "  reason?: string;",
        "  lines: string[];",
        "}> {",
        "  const pool = s.selectedPool;",
        "  if (!s.chainId || !pool) return { action: 'pass', lines: [] };",
        "  const t0 = (pool.poolKey?.currency0 ?? pool.token0) as Address | undefined;",
        "  const t1 = (pool.poolKey?.currency1 ?? pool.token1) as Address | undefined;",
        "  if (!t0 || !t1) return { action: 'pass', lines: [] };",
        "  try {",
    )),
    # 3) argumen chainId generic → s.chainId
    ("checkMemeSecurity(chainId, t0, t1,", "checkMemeSecurity(s.chainId, t0, t1,"),
    # 4) dua wrapper gerbang (mint manual + create v4)
    (L(
        "",
        "/** Gerbang MINT MANUAL biasa: token diambil dari pool yang sudah dipilih. */",
        "async function manualMintSecurityGate(s: UserSession): Promise<{",
        "  action: ManualMintAction;",
        "  reason?: string;",
        "  lines: string[];",
        "}> {",
        "  const pool = s.selectedPool;",
        "  const t0 = (pool?.poolKey?.currency0 ?? pool?.token0) as Address | undefined;",
        "  const t1 = (pool?.poolKey?.currency1 ?? pool?.token1) as Address | undefined;",
        "  return securityGateForTokens(s.chainId, t0, t1);",
        "}",
        "",
        "/**",
        " * Gerbang CREATE V4 POOL + MINT (token belum punya pool → meme + deposit).",
        " * Eksposur BARU ke pool yang baru dibuat = paling rawan honeypot/rug, jadi",
        " * aturannya sama dengan mint manual: flag keras → block (+ bypass eksplisit).",
        " */",
        "async function manualCreateV4SecurityGate(s: UserSession): Promise<{",
        "  action: ManualMintAction;",
        "  reason?: string;",
        "  lines: string[];",
        "}> {",
        "  const meme = (s.createV4Meme ?? s.tokenCa) as Address | undefined;",
        "  const quote = (s.depositToken ?? s.createV4Quote) as Address | undefined;",
        "  return securityGateForTokens(s.chainId, meme, quote);",
        "}",
    ), ""),
    # 5) head: fungsi executeCreateV4 → handler createv4:go (pre-image)
    (L(
        "  /**",
        "   * Eksekusi create v4 pool + mint. Dipanggil HANYA lewat `createv4:go` (setelah gerbang",
        "   * keamanan) atau `createv4:unsafe:go` (operator bypass eksplisit).",
        "   */",
        "  async function executeCreateV4(ctx: Context, s: UserSession): Promise<void> {",
        "    const meme = s.createV4Meme ?? s.tokenCa;",
        "    const deposit = s.depositToken;",
        "    if (!meme || !deposit) {",
        "      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });",
        "      return;",
        "    }",
        "    let secLine = s.securityWarnNote;",
        "    s.securityWarnNote = undefined;",
        "    if (s.mintSecurityBypass) {",
        "      s.mintSecurityBypass = undefined;",
        "      secLine = '⚠️ security check di-BYPASS operator (mint anyway)';",
        "      console.warn(`[createv4] security bypass dipakai · ${meme}`);",
        "    }",
        "    await ctx.answerCallbackQuery({ text: 'Creating v4 pool…' });",
    ), L(
        "  bot.callbackQuery('createv4:go', async (ctx) => {",
        "    if (!(await requireAuth(ctx))) return;",
        "    const s = getSession(ctx.from!.id);",
        "    const meme = s.createV4Meme ?? s.tokenCa;",
        "    const deposit = s.depositToken;",
        "    if (!meme || !deposit) {",
        "      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });",
        "      return;",
        "    }",
        "    await ctx.answerCallbackQuery({ text: 'Creating v4 pool…' });",
    )),
    # 6) tail: secLine + handler gerbang/bypass → penutup handler pre-image
    (L(
        "          `<a href=\"${uniLink}\">Position #${result.tokenId}</a>` +",
        "          (secLine ? `\\n${secLine}` : ''),",
        "        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },",
        "      );",
        "    } catch (e) {",
        "      const msg = e instanceof Error ? e.message : String(e);",
        "      console.error('[createv4 failed]', msg);",
        "      await ctx.reply(`Create v4 failed:\\n${msg.slice(0, 500)}`);",
        "    }",
        "  }",
        "",
        "  /**",
        "   * Gerbang keamanan SEBELUM create v4 pool + mint (eksposur BARU ke pool yang baru dibuat).",
        "   * Flag keras → ditahan + tombol `⚠️ Mint anyway` (bypass eksplisit ter-log);",
        "   * GMGN tak tersedia → warn saja (mint tetap jalan).",
        "   */",
        "  bot.callbackQuery('createv4:go', async (ctx) => {",
        "    if (!(await requireAuth(ctx))) return;",
        "    const s = getSession(ctx.from!.id);",
        "    const meme = s.createV4Meme ?? s.tokenCa;",
        "    const deposit = s.depositToken;",
        "    if (!meme || !deposit) {",
        "      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });",
        "      return;",
        "    }",
        "    if (!s.mintSecurityBypass) {",
        "      const sec = await manualCreateV4SecurityGate(s);",
        "      if (sec.action === 'block') {",
        "        const body =",
        "          `⚠️ Token gagal cek keamanan — CREATE POOL + MINT DITAHAN\\n\\n` +",
        "          `${sec.reason ?? 'security check failed'}\\n\\n` +",
        "          (sec.lines.length ? `${sec.lines.join('\\n')}\\n\\n` : '') +",
        "          `Token: ${meme}\\n\\n` +",
        "          `Tekan \"⚠️ Mint anyway\" kalau lo sadar risikonya (bypass eksplisit, tercatat di log).`;",
        "        console.warn(`[createv4] security BLOCK · ${sec.reason} · ${meme}`);",
        "        try {",
        "          await ctx.editMessageText(body, { reply_markup: createV4UnsafeKeyboard() });",
        "        } catch {",
        "          await ctx.reply(body, { reply_markup: createV4UnsafeKeyboard() });",
        "        }",
        "        return;",
        "      }",
        "      if (sec.action === 'warn') {",
        "        s.securityWarnNote = `⚠️ security: ${sec.reason ?? 'tidak dapat diverifikasi (GMGN tanpa data)'}`;",
        "        console.warn(`[createv4] security WARN · ${sec.reason ?? '-'} · ${meme}`);",
        "      }",
        "    }",
        "    await executeCreateV4(ctx, s);",
        "  });",
        "",
        "  /** Operator menerima risiko token pada CREATE V4 POOL + MINT — bypass eksplisit + ter-log. */",
        "  bot.callbackQuery('createv4:unsafe:go', async (ctx) => {",
        "    if (!(await requireAuth(ctx))) return;",
        "    const s = getSession(ctx.from!.id);",
        "    if (!s.createV4Meme && !s.tokenCa) {",
        "      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });",
        "      return;",
        "    }",
        "    s.mintSecurityBypass = true;",
        "    await ctx.answerCallbackQuery({ text: '⚠️ Bypass — creating…' });",
        "    await executeCreateV4(ctx, s);",
        "  });",
    ), L(
        "          `<a href=\"${uniLink}\">Position #${result.tokenId}</a>`,",
        "        { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },",
        "      );",
        "    } catch (e) {",
        "      const msg = e instanceof Error ? e.message : String(e);",
        "      console.error('[createv4 failed]', msg);",
        "      await ctx.reply(`Create v4 failed:\\n${msg.slice(0, 500)}`);",
        "    }",
        "  });",
    )),
]

SESSION_OPS = [
    (L(
        "",
        "  /**",
        "   * Catatan WARN keamanan yang harus ditempel di laporan akhir (mint manual / create v4).",
        "   * Di-set oleh gerbang, dibaca+di-nol-kan oleh jalur eksekusi.",
        "   */",
        "  securityWarnNote?: string;",
    ), ""),
    ("  s.securityWarnNote = undefined;" + NL, ""),
]


def apply(path: pathlib.Path, ops, out: pathlib.Path):
    # newline='' → JANGAN translasi CRLF (byte-exact matters)
    with open(path, "r", encoding="utf-8", newline="") as fh:
        src = fh.read()
    for i, (old, new) in enumerate(ops, 1):
        n = src.count(old)
        if n != 1:
            print(f"  GAGAL op#{i} di {path.name}: {n} kecocokan (harus 1)")
            print(f"    potongan: {old[:90]!r}")
            return False
        src = src.replace(old, new)
    with open(out, "w", encoding="utf-8", newline="") as fh:
        fh.write(src)
    print(f"  ok   {path.name} → {out}")
    return True


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    srcdir = pathlib.Path(sys.argv[1])
    outdir = pathlib.Path(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[2] == "--out" else srcdir.parent / "revert-out"
    outdir.mkdir(parents=True, exist_ok=True)
    ok = apply(srcdir / "bot" / "bot.ts", BOT_OPS, outdir / "bot.ts")
    ok = apply(srcdir / "bot" / "session.ts", SESSION_OPS, outdir / "session.ts") and ok
    print("REVERT_OK" if ok else "REVERT_FAIL")
    return 0 if ok else 3


if __name__ == "__main__":
    sys.exit(main())
