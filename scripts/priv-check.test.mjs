/**
 * Tes deterministik untuk src/chain/priv.ts (opsi #3 - cek hak istimewa ON-CHAIN).
 * Nol jaringan: semua I/O lewat mock `PrivRead` => hasil bisa diulang persis.
 * Jalankan: node scripts/priv-check.test.mjs
 */
import { crossCheckNote, implFromStub, privilegeLine, privilegeReport, selectorOf, PRIV_SIGS } from '../dist/chain/priv.js';
import fs from 'node:fs';

let pass = 0, fail = 0;
const fails = [];
const t = (name, fn) => { try { fn(); pass++; } catch (e) { fail++; fails.push(`${name}: ${e.message}`); } };

const A = (h) => '0x' + h.repeat(20);
const IMPL = A('11'), TOKEN = A('aa'), OWNER = A('bb'), TOKEN2 = A('cc'), IMPL2 = A('dd');
const SEL = (s) => '63' + selectorOf(s);
const ZEROWORD = '0x' + '0'.repeat(64);
const word = (addr) => '0x' + '0'.repeat(24) + addr.slice(2);

/** Mock PrivRead deterministik. */
function mock({ code = {}, storage = {}, calls = {}, throwCode = false, throwCall = false }) {
  return {
    async getCode(a) { if (throwCode) throw new Error('rpc down'); return code[a.toLowerCase()]; },
    async getStorageAt(a, slot) { return storage[a.toLowerCase()]?.[slot.toLowerCase()] ?? ZEROWORD; },
    async call(a, data) {
      if (throwCall) throw new Error('rpc down');
      const fn = calls[a.toLowerCase()];
      if (!fn) throw new Error('revert');
      const r = fn(data.toLowerCase());
      if (r === null) throw new Error('revert');
      return r;
    },
  };
}

/** Bytecode imitasi: panjang + potongan selector (PUSH4). */
function codeWith(selectors, padBytes = 400) {
  const body = ['6080604052', ...selectors.map(SEL), '00'.repeat(padBytes)].join('');
  return '0x' + body;
}

const CLONE_45 = '0x363d3d373d3d3d363d73' + IMPL.slice(2) + '5af43d82803e903d91602b57fd5bf3';
const CLONE_44 = '0x3d3d3d3d363d3d37363d73' + IMPL.slice(2) + '5af43d3d93803e602a57fd5bf3';
const OWNER_SEL = selectorOf('owner()');

// ---------- selector (ground truth independen) ----------
t('selectorOf owner() = 8da5cb5b', () => { if (selectorOf('owner()') !== '8da5cb5b') throw new Error(selectorOf('owner()')); });
t('selectorOf transfer(address,uint256) = a9059cbb', () => { if (selectorOf('transfer(address,uint256)') !== 'a9059cbb') throw new Error(selectorOf('transfer(address,uint256)')); });
t('daftar signature memuat setTax & blacklist', () => {
  if (!PRIV_SIGS.includes('setTax(uint256)') || !PRIV_SIGS.includes('blacklist(address,bool)')) throw new Error('daftar kurang');
});

// ---------- implFromStub ----------
t('clone 45B (EIP-1167 standar) -> impl', () => { if (implFromStub(CLONE_45.slice(2))?.toLowerCase() !== IMPL) throw new Error(String(implFromStub(CLONE_45.slice(2)))); });
t('clone 44B (varian nyata $SHIT) -> impl', () => { if (implFromStub(CLONE_44.slice(2))?.toLowerCase() !== IMPL) throw new Error(String(implFromStub(CLONE_44.slice(2)))); });
t('bytecode besar -> null (bukan stub)', () => { if (implFromStub(codeWith([], 400).slice(2)) !== null) throw new Error('false positive'); });
t('stub tanpa pola -> null', () => { if (implFromStub('3d3d3d3d') !== null) throw new Error('false positive'); });

// ---------- ARSIP 1: clone + owner hidup + setter bahaya ----------
const implDanger = codeWith(['setTax(uint256)', 'blacklist(address,bool)', 'owner()']);
const rLive = await privilegeReport(mock({
  code: { [TOKEN]: CLONE_44, [IMPL]: implDanger },
  calls: { [IMPL]: (d) => (d.startsWith('0x' + OWNER_SEL) ? word(OWNER) : null) },
}), TOKEN);
t('clone: effective = impl, clone=true, proxy=false (clone bukan upgradeable)',
  () => { if (rLive.effective.toLowerCase() !== IMPL || !rLive.clone || rLive.proxy) throw new Error(JSON.stringify({ e: rLive.effective, c: rLive.clone, p: rLive.proxy })); });
t('clone: verdict warn', () => { if (rLive.verdict !== 'warn') throw new Error(rLive.verdict); });
t('clone: owner terbaca & hidup', () => { if (rLive.owner?.toLowerCase() !== OWNER || rLive.ownerRenounced !== false) throw new Error(String(rLive.owner)); });
t('clone: setter bahaya terdeteksi (bukan buta stub)', () => { if (!rLive.dangerous.includes('setTax(uint256)') || !rLive.dangerous.includes('blacklist(address,bool)')) throw new Error(rLive.dangerous.join(',')); });
t('baris: sebut clone + owner hidup + setter', () => {
  const l = privilegeLine(rLive) ?? '';
  for (const s of ['clone 44B', 'MASIH HIDUP', 'setter bahaya: setTax(uint256)']) if (!l.includes(s)) throw new Error(l);
  if (l.includes('PROXY')) throw new Error('clone jangan dilabeli PROXY: ' + l);
});

// ---------- ARSIP 2: clone + owner renounced + tanpa setter -> PASS ----------
const rRen = await privilegeReport(mock({
  code: { [TOKEN]: CLONE_44, [IMPL]: codeWith(['owner()']) },
  calls: { [IMPL]: (d) => (d.startsWith('0x' + OWNER_SEL) ? ZEROWORD : null) },
}), TOKEN);
t('renounced: verdict pass', () => { if (rRen.verdict !== 'pass') throw new Error(rRen.reasons.join('|')); });
t('renounced: ownerRenounced=true', () => { if (rRen.ownerRenounced !== true) throw new Error(String(rRen.ownerRenounced)); });
t('baris renounced: tanpa emoji peringatan', () => {
  const l = privilegeLine(rRen) ?? '';
  if (l.includes('⚠️')) throw new Error(l);
  if (!l.includes('owner renounced 0x0')) throw new Error(l);
});

// ---------- ARSIP 3: proxy EIP-1967 -> WARN walau owner sudah renounce ----------
const rProxy = await privilegeReport(mock({
  code: { [TOKEN]: codeWith([], 300), [IMPL]: codeWith(['owner()']) },
  storage: { [TOKEN]: { ['0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc']: word(IMPL) } },
  calls: { [IMPL]: (d) => (d.startsWith('0x' + OWNER_SEL) ? ZEROWORD : null) },
}), TOKEN);
t('proxy: terdeteksi dari slot EIP-1967', () => { if (!rProxy.proxy || rProxy.effective.toLowerCase() !== IMPL) throw new Error(JSON.stringify({ p: rProxy.proxy, e: rProxy.effective })); });
t('proxy: verdict warn (bisa diganti owner kapan saja)', () => { if (rProxy.verdict !== 'warn') throw new Error(rProxy.verdict); });
t('baris proxy: menyebut PROXY/upgradeable', () => { const l = privilegeLine(rProxy) ?? ''; if (!l.includes('PROXY/upgradeable')) throw new Error(l); });

// ---------- ARSIP 4: immutable (tanpa owner(), tanpa setter) -> PASS ----------
const rImm = await privilegeReport(mock({ code: { [TOKEN]: codeWith([], 500) } }), TOKEN);
t('immutable: pass + hasOwnerFn=false', () => { if (rImm.verdict !== 'pass' || rImm.hasOwnerFn) throw new Error(JSON.stringify(rImm)); });
t('immutable: baris "tanpa owner()"', () => { const l = privilegeLine(rImm) ?? ''; if (!l.includes('tanpa owner()')) throw new Error(l); });

// ---------- ARSIP 5: owner() balas data asing -> JANGAN klaim renounced ----------
const rWeird = await privilegeReport(mock({
  code: { [TOKEN]: codeWith(['owner()']) },
  calls: { [TOKEN]: (d) => (d.startsWith('0x' + OWNER_SEL) ? '0x' + 'f'.repeat(64) : null) },
}), TOKEN);
t('data asing: tidak diklaim renounced (hasOwnerFn=false)', () => { if (rWeird.hasOwnerFn || rWeird.ownerRenounced !== null) throw new Error(JSON.stringify({ h: rWeird.hasOwnerFn, o: rWeird.ownerRenounced })); });

// ---------- ARSIP 6: gangguan RPC / EOA -> unknown + baris jujur ----------
const rErr = await privilegeReport(mock({ throwCode: true }), TOKEN);
t('RPC gagal: verdict unknown', () => { if (rErr.verdict !== 'unknown') throw new Error(rErr.verdict); });
t('RPC gagal: baris "tak terbaca (RPC gagal)"', () => { if (privilegeLine(rErr) !== '⚠️ On-chain: tak terbaca (RPC gagal)') throw new Error(String(privilegeLine(rErr))); });
const rEmpty = await privilegeReport(mock({ code: { [TOKEN]: '0x' } }), TOKEN);
t('bytecode kosong: unknown + baris jujur', () => { if (privilegeLine(rEmpty) !== '⚠️ On-chain: bytecode kosong (bukan kontrak?)') throw new Error(String(privilegeLine(rEmpty))); });
t('privilegeLine(null) = null', () => { if (privilegeLine(null) !== null) throw new Error('harus null'); });

// ---------- ARSIP 7: clone -> proxy (turunan 2 hop) ----------
const rChain = await privilegeReport(mock({
  code: { [TOKEN2]: '0x363d3d373d3d3d363d73' + IMPL2.slice(2) + '5af43d82803e903d91602b57fd5bf3', [IMPL2]: codeWith([], 300), [IMPL]: codeWith(['owner()']) },
  storage: { [IMPL2]: { ['0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc']: word(IMPL) } },
  calls: { [IMPL]: (d) => (d.startsWith('0x' + OWNER_SEL) ? word(OWNER) : null) },
}), TOKEN2);
t('rantai clone->proxy: kinds=[clone,proxy1967,kontrak], effective=impl terdalam', () => {
  const kinds = rChain.hops.map((h) => h.kind).join(',');
  if (kinds !== 'clone,proxy1967,kontrak' || rChain.effective.toLowerCase() !== IMPL) throw new Error(JSON.stringify({ kinds, e: rChain.effective }));
});
t('2 hop: clone=true & proxy=true', () => { if (!rChain.clone || !rChain.proxy) throw new Error(JSON.stringify({ c: rChain.clone, p: rChain.proxy })); });
t('2 hop: owner dinilai dari impl terdalam', () => { if (rChain.owner?.toLowerCase() !== OWNER) throw new Error(String(rChain.owner)); });

// ---------- ARSIP 8: normalisasi alamat (checksum salah != RPC gagal) ----------
const TOKEN_BADCS = '0xAa' + TOKEN.slice(4); // checksum sengaja salah
const rBad = await privilegeReport(mock({ code: { [TOKEN_BADCS.toLowerCase()]: codeWith([], 300) } }), TOKEN_BADCS);
t('checksum salah: tetap terbaca (dinormalisasi), bukan "RPC gagal"', () => {
  if (rBad.verdict !== 'pass' || rBad.reasons.join('|').includes('RPC gagal')) throw new Error(JSON.stringify(rBad));
});
const rBad2 = await privilegeReport(mock({}), '0x123');
t('alamat tak valid: unknown + baris "alamat tidak valid"', () => {
  if (privilegeLine(rBad2) !== '⚠️ On-chain: alamat tidak valid') throw new Error(String(privilegeLine(rBad2)));
});

// ---------- determinisme ----------
const rA = await privilegeReport(mock({ code: { [TOKEN]: CLONE_44, [IMPL]: implDanger }, calls: { [IMPL]: (d) => (d.startsWith('0x' + OWNER_SEL) ? word(OWNER) : null) } }), TOKEN);
t('determinisme: dua kali jalan -> hasil identik', () => { if (JSON.stringify(rA) !== JSON.stringify(rLive)) throw new Error('tidak deterministik'); });

// ---------- wiring statis di dist LIVE ----------
const botJs = fs.readFileSync(new URL('../dist/bot/bot.js', import.meta.url), 'utf8');
t('bot.js: saklar CF_PRIV_CHECK ada', () => { if (!botJs.includes('CF_PRIV_CHECK')) throw new Error('saklar hilang'); });
t('bot.js: gate manual enrich privLine (+ stats untuk baris silang)', () => { if (!/privLine:\s*await privLineForToken\(chainId,\s*verdict\.meme,\s*verdict\.stats\)/.test(botJs)) throw new Error('enrich gate hilang'); });
t('bot.js: render pakai secText (bukan securityLineFromVerdict langsung)', () => { if (!botJs.includes('function secText') || !botJs.includes('secText(sec)')) throw new Error('render hilang'); });
t('bot.js: jalur flip di-guard (pass senyap tetap senyap)', () => { if (!/_privL\s*&&\s*\(g\.action !== 'pass' \|\| _privL\.startsWith\('⚠️'\)\)/.test(botJs)) throw new Error('guard flip hilang'); });
t('bot.js: cache 60 s dipakai', () => { if (!botJs.includes('60_000')) throw new Error('cache hilang'); });
t('bot.js: timeout fail-soft 8 s', () => { if (!botJs.includes('8_000')) throw new Error('timeout hilang'); });
// ---------- baris SILANG GMGN x on-chain (opsi #1) ----------
t('silang: honeypot GMGN + on-chain owner hilang & tanpa setter -> catatan HARDCODED', () => {
  const n = crossCheckNote({ honeypot: true }, rRen);   // rRen = owner renounce, tanpa setter
  if (!n || !/HARDCODED/.test(n)) throw new Error(String(n));
});
t('silang: honeypot GMGN tapi on-chain punya setter bahaya -> TIDAK klaim hardcoded (bukan kebutaan kita)', () => {
  if (crossCheckNote({ honeypot: true }, rLive) !== null) throw new Error('false positive');
});
t('silang: cantSell juga memicu (bukan cuma honeypot)', () => {
  if (!/HARDCODED/.test(String(crossCheckNote({ cantSell: true }, rImm)))) throw new Error('cantSell diabaikan');
});
t('silang: GMGN renounced=yes tapi owner() HIDUP + setter -> label GMGN SALAH', () => {
  const n = crossCheckNote({ renounced: true }, rLive);
  if (!n || !/SALAH/.test(n)) throw new Error(String(n));
});
t('silang: GMGN renounced=yes + on-chain bersih -> tanpa catatan (tidak berisik)', () => {
  if (crossCheckNote({ renounced: true }, rRen) !== null) throw new Error('berisik');
});
t('silang: tanpa data GMGN / verdict unknown -> tanpa klaim', () => {
  if (crossCheckNote(undefined, rRen) !== null || crossCheckNote({ honeypot: true }, rErr) !== null) throw new Error('klaim tanpa data');
});
t('silang: honeypot GMGN + proxy upgradeable -> TIDAK klaim hardcoded', () => {
  if (crossCheckNote({ honeypot: true }, rProxy) !== null) throw new Error('proxy salah diklaim hardcoded');
});
t('bot.js: crossCheckNote diimpor & dipakai di privLineForToken', () => {
  if (!botJs.includes('crossCheckNote') || !/const note = crossCheckNote\(stats, rep\)/.test(botJs)) throw new Error('silang tak terpasang');
});
t('bot.js: 2 jalur (gate + flip) mengirim verdict.stats ke baris on-chain', () => {
  const n = (botJs.match(/privLineForToken\([^)]*verdict\.stats\)/g) ?? []).length;
  if (n !== 2) throw new Error('call site stats = ' + n);
});

console.log(`\npriv-check: ${pass} lulus, ${fail} gagal`);
if (fails.length) { console.log('GAGAL:'); for (const f of fails) console.log(' - ' + f); }
process.exit(fail ? 1 : 0);
