/**
 * Cek HAK ISTIMEWA token langsung dari bytecode ON-CHAIN — bukan dari label GMGN.
 *
 * Kenapa perlu (opsi #3, 2026-10-10): `renounced` / `openSource` dari GMGN hanya label.
 * Bukti yang bisa diverifikasi sendiri ada tiga:
 *   (a) siapa `owner()` sekarang (0x0 = benar-benar sudah renounce),
 *   (b) apakah bytecode memuat setter berbahaya (`setTax` / `blacklist` / `mint` / `upgrade`…),
 *   (c) apakah kontraknya proxy → logika bisa diganti owner kapan saja tanpa jejak.
 *
 * PENTING — temuan 2026-10-10 (`$SHIT` 0x22Eb9f…): honeypot lazim dideploy sebagai
 * CLONE minimal (EIP-1167 standar 45 byte, dan varian gas-optimized 44 byte) sehingga
 * bytecode on-chain cuma stub ±44 byte. Tanpa resolve implementasi, `owner()` tetap
 * terjawab lewat delegatecall tapi setter bahaya TAK terlihat → hasil "aman" PALSU.
 * Karena itu probe SELALU menembus clone/EIP-1967 dulu (kedalaman maks 3).
 *
 * Semua I/O lewat `PrivRead` yang diinjeksi → logika bisa dites offline dengan fixture
 * deterministik (tanpa RPC, tanpa API key). Modul ini TIDAK pernah melempar untuk
 * gangguan RPC: hasilnya `unknown` + alasan, dan pemanggil memutuskan.
 */
import { getAddress, keccak256, toHex } from 'viem';
import type { Address, Hex } from 'viem';

/** Klien minimal yang dibutuhkan probe — sengaja sesempit mungkin supaya mudah dimock. */
export type PrivRead = {
  getCode(token: Address): Promise<Hex | undefined>;
  getStorageAt(token: Address, slot: Hex): Promise<Hex | undefined>;
  call(token: Address, data: Hex): Promise<Hex | undefined>;
};

/** Signature yang dipakai meme/honeypot di lapangan untuk mengubah aturan SETELAH deploy. */
export const PRIV_SIGS: readonly string[] = [
  'owner()',
  'getOwner()',
  'renounceOwnership()',
  'transferOwnership(address)',
  'setTax(uint256)',
  'setTaxes(uint256,uint256)',
  'setBuyTax(uint256)',
  'setSellTax(uint256)',
  'setFee(uint256)',
  'setFees(uint256,uint256)',
  'setMarketingFee(uint256)',
  'setLpFee(uint256)',
  'setTaxWallet(address)',
  'setRouter(address)',
  'setPair(address)',
  'blacklist(address,bool)',
  'setBlacklist(address,bool)',
  'addBlacklist(address)',
  'removeBlacklist(address)',
  'setLimits(uint256,uint256)',
  'setMaxTxAmount(uint256)',
  'setMaxWalletAmount(uint256)',
  'enableTrading()',
  'openTrading()',
  'pause()',
  'unpause()',
  'mint(address,uint256)',
  'excludeFromFee(address,bool)',
  'upgradeTo(address)',
  'upgradeToAndCall(address,bytes)',
  'setImplementation(address)',
];

/** Selector 4-byte (hex tanpa 0x) dari signature — dipakai mencocokkan PUSH4 di bytecode. */
export function selectorOf(sig: string): string {
  return keccak256(toHex(sig)).slice(2, 10).toLowerCase();
}

/** Slot EIP-1967 (implementasi / admin / beacon). */
export const EIP1967_SLOTS: Record<'impl' | 'admin' | 'beacon', Hex> = {
  impl: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
};

const ZERO = '0x0000000000000000000000000000000000000000';

/** Selector yang dianggap "bisa mengubah aturan/uang setelah kita masuk". */
const HARD_RE = /settax|settax|setfee|setmarketing|setlp|settaxwallet|setrouter|setpair|blacklist|setlimits|setmax|pause|^mint\(|upgrade|setimplementation|enabletrading|opentrading/i;

/** Bytecode stub (clone) tidak pernah > 200 byte — di atas itu pasti kontrak biasa. */
const MAX_STUB_BYTES = 200;

export type PrivHop = {
  addr: Address;
  size: number;
  kind: 'kontrak' | 'clone' | 'proxy1967' | 'beacon';
  impl?: Address;
};

export type PrivReport = {
  token: Address;
  /** Alamat yang bytecode-nya benar-benar diperiksa (ujung rantai proxy). */
  effective: Address;
  size: number;
  hops: PrivHop[];
  /** Upgradeable (EIP-1967 impl/beacon) — satu-satunya bentuk yang bikin WARN. */
  proxy: boolean;
  /** Deploy sebagai clone minimal (EIP-1167 45B / varian 44B) — info, bukan risiko upgrade. */
  clone: boolean;
  hasOwnerFn: boolean;
  owner: Address | null;
  /** `true` hanya bila owner() benar-benar 0x0 (renounce terverifikasi). */
  ownerRenounced: boolean | null;
  found: string[];
  dangerous: string[];
  verdict: 'pass' | 'warn' | 'unknown';
  reasons: string[];
};

const asAddrOrNull = (h: string | undefined | null): Address | null => {
  if (typeof h !== 'string') return null;
  const t = h.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(t) || t === ZERO) return null;
  try {
    return getAddress(t);
  } catch {
    return t as Address;
  }
};

const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Body bytecode tanpa 0x, huruf kecil. */
const strip = (code: Hex | undefined): string => (code ?? '0x').replace(/^0x/, '').toLowerCase();

/**
 * Ambil alamat implementasi dari bytecode STUB clone (EIP-1167 standar & varian 44 byte).
 * MURNI supaya bisa dites tanpa RPC.
 */
export function implFromStub(body: string): Address | null {
  const b = (body ?? '').replace(/^0x/, '').toLowerCase();
  if (!b || b.length / 2 > MAX_STUB_BYTES) return null;
  const m = /363d73([0-9a-f]{40})/.exec(b) ?? /73([0-9a-f]{40})5af43d/.exec(b);
  if (!m) return null;
  return asAddrOrNull('0x' + m[1]);
}

/** Baca slot EIP-1967 → alamat impl/beacon (null bila kosong). */
async function readProxySlot(
  read: PrivRead,
  addr: Address,
): Promise<{ kind: 'proxy1967' | 'beacon'; impl: Address } | null> {
  for (const key of ['impl', 'beacon'] as const) {
    try {
      const v = await read.getStorageAt(addr, EIP1967_SLOTS[key]);
      const a = asAddrOrNull(v ? '0x' + v.slice(-40) : undefined);
      if (a) return { kind: key === 'beacon' ? 'beacon' : 'proxy1967', impl: a };
    } catch {
      /* slot tak terbaca — lanjut */
    }
  }
  return null;
}

/**
 * Telusuri rantai proxy sampai bytecode "asli", lalu nilai hak istimewanya.
 * Tidak pernah melempar untuk gangguan RPC: hasilnya `verdict: 'unknown'`.
 */
export async function privilegeReport(
  read: PrivRead,
  token: Address,
  maxDepth = 3,
): Promise<PrivReport> {
  // Normalisasi dulu: viem MENOLAK alamat ber-checksum salah dengan throw → tanpa ini,
  // alamat yang cuma salah huruf besar/kecil akan salah dilaporkan sebagai "RPC gagal".
  let tokenN: Address;
  try {
    tokenN = getAddress(String(token).trim().toLowerCase()) as Address;
  } catch {
    return {
      token, effective: token, size: 0, hops: [], proxy: false, clone: false,
      hasOwnerFn: false, owner: null, ownerRenounced: null, found: [], dangerous: [],
      verdict: 'unknown', reasons: ['alamat tidak valid'],
    };
  }
  token = tokenN;
  const hops: PrivHop[] = [];
  let cur: Address = token;
  let effective: Address = token;
  let body = '';
  let rpcErr = false;

  for (let depth = 0; depth <= maxDepth; depth++) {
    let code: Hex | undefined;
    try {
      code = await read.getCode(cur);
    } catch {
      rpcErr = true;
      break;
    }
    const b = strip(code);
    const size = b.length / 2;
    if (size === 0) {
      hops.push({ addr: cur, size, kind: 'kontrak' });
      effective = cur;
      body = '';
      break;
    }
    const impl = implFromStub(b);
    if (impl) {
      hops.push({ addr: cur, size, kind: 'clone', impl });
      cur = impl;
      continue;
    }
    const slot = await readProxySlot(read, cur);
    if (slot) {
      hops.push({ addr: cur, size, kind: slot.kind, impl: slot.impl });
      cur = slot.impl;
      continue;
    }
    hops.push({ addr: cur, size, kind: 'kontrak' });
    effective = cur;
    body = b;
    break;
  }

  // Kalau rantai berakhir karena batas kedalaman, pastikan bytecode efektif tetap dibaca.
  if (!rpcErr && !body.length) {
    try {
      body = strip(await read.getCode(effective));
    } catch {
      rpcErr = true;
    }
  }

  const base: PrivReport = {
    token,
    effective,
    size: body.length / 2,
    hops,
    proxy: hops.some((h) => h.kind === 'proxy1967' || h.kind === 'beacon'),
    clone: hops.some((h) => h.kind === 'clone'),
    hasOwnerFn: false,
    owner: null,
    ownerRenounced: null,
    found: [],
    dangerous: [],
    verdict: 'unknown',
    reasons: [],
  };

  if (rpcErr) return { ...base, reasons: ['RPC gagal — tak terbaca'] };
  if (!body.length) return { ...base, reasons: ['bytecode kosong (EOA/bukan kontrak)'] };

  // owner() / getOwner() pada bytecode EFEKTIF (bukan stub) — wajib, kalau tidak
  // owner yang tampak "renounced" bisa cuma efek delegatecall ke impl.
  let owner: Address | null = null;
  let hasOwnerFn = false;
  for (const sig of ['owner()', 'getOwner()']) {
    try {
      const d = await read.call(effective, (`0x${selectorOf(sig)}`) as Hex);
      if (d && d.length >= 42) {
        // owner() harus mengembalikan SATU word ber-padding kiri. Bentuk lain → jangan
        // mengklaim apa pun (menghindari "renounced" palsu dari data yang bukan alamat).
        const tail = d.replace(/^0x/, '').toLowerCase().slice(-64);
        if (tail.length !== 64 || tail.slice(0, 24) !== '0'.repeat(24)) continue;
        hasOwnerFn = true;
        owner = asAddrOrNull('0x' + tail.slice(24));
        break;
      }
    } catch {
      /* selector tidak ada / revert */
    }
  }

  const found = PRIV_SIGS.filter((s) => body.includes('63' + selectorOf(s)));
  const dangerous = found.filter((s) => HARD_RE.test(s));
  const ownerLive = owner !== null;
  const ownerZero = hasOwnerFn && owner === null;

  const reasons: string[] = [];
  if (base.proxy) reasons.push('proxy/upgradeable — logika bisa diganti owner kapan saja');
  if (ownerLive && dangerous.length) reasons.push(`owner HIDUP + setter: ${dangerous.join(', ')}`);
  else if (ownerLive) reasons.push(`owner hidup (${short(owner as string)}) — setter bahaya tak terdeteksi`);
  else if (ownerZero) reasons.push('owner sudah renounce (0x0)');
  else reasons.push('tanpa owner() — tak ada jalur owner');

  // WARN hanya untuk risiko keras: proxy (bisa diganti) atau owner hidup + setter bahaya.
  const warn = base.proxy || (ownerLive && dangerous.length > 0);
  return { ...base, hasOwnerFn, owner, ownerRenounced: hasOwnerFn ? owner === null : null, found, dangerous, verdict: warn ? 'warn' : 'pass', reasons };
}

/** Baris ringkas untuk kartu Telegram. `null` = jangan tampilkan apa pun. */
export function privilegeLine(r: PrivReport | null | undefined): string | null {
  if (!r) return null;
  if (r.verdict === 'unknown') {
    if (r.reasons[0] === 'RPC gagal — tak terbaca') return '⚠️ On-chain: tak terbaca (RPC gagal)';
    if (r.reasons[0] === 'alamat tidak valid') return '⚠️ On-chain: alamat tidak valid';
    return '⚠️ On-chain: bytecode kosong (bukan kontrak?)';
  }
  const bits: string[] = [];
  if (r.clone) bits.push(`clone ${r.hops[0]?.size ?? 0}B→${short(r.hops[0]?.impl ?? r.effective)}`);
  if (r.proxy) bits.push(`PROXY/upgradeable (${r.hops.map((h) => h.kind).join('→')})`);
  if (r.ownerRenounced === true) bits.push('owner renounced 0x0');
  else if (r.owner) bits.push(`owner ${short(r.owner)} MASIH HIDUP`);
  else bits.push(r.hasOwnerFn ? 'owner tak terbaca' : 'tanpa owner()');
  bits.push(r.dangerous.length ? `setter bahaya: ${r.dangerous.join(', ')}` : 'tanpa setter bahaya terdeteksi');
  return `🔗 On-chain (${r.size}B): ${bits.join(' · ')}`;
}

/** Keluaran yang cocok untuk log/diagnostik. */
export function privilegeDetail(r: PrivReport): string {
  const hops = r.hops.map((h) => `${h.addr}=${h.kind}${h.size ? `(${h.size}B)` : ''}`).join(' → ');
  return `token=${r.token} efektif=${r.effective} ${hops} verdict=${r.verdict} ${r.reasons.join(' | ')}`;
}

/**
 * --- Baris silang: label GMGN vs bukti on-chain (opsi #1, 2026-10-10) ------------
 * Dua sumber ini bisa SALING MENYALAHKAN, dan itu justru sinyal:
 *  (a) GMGN bilang honeypot, tapi on-chain owner sudah hilang & tak ada setter
 *      => jebakan tidak dijalankan lewat hak owner: kemungkinan besar HARDCODED di impl
 *         (owner tak bisa mencabutnya — dan kita juga tak bisa berharap ia diperbaiki).
 *  (b) GMGN bilang renounced, tapi on-chain owner() MASIH HIDUP + setter bahaya
 *      => label GMGN kemungkinan salah/basi; yang benar = bytecode.
 * TIDAK menahan apa pun: hanya catatan. Tanpa data (undefined) => tidak ada klaim.
 */
export type PrivStats = {
  honeypot?: boolean;
  cantSell?: boolean;
  renounced?: boolean;
  openSource?: boolean;
} | undefined;

export function crossCheckNote(stats: PrivStats, r: PrivReport | null): string | null {
  if (!stats || !r || r.verdict === 'unknown') return null;
  const trapFlag = stats.honeypot === true || stats.cantSell === true;
  const onchainBersih = r.dangerous.length === 0 && !r.proxy;
  const ownerHilang = r.ownerRenounced === true || r.hasOwnerFn === false;
  if (trapFlag && onchainBersih && ownerHilang) {
    return '🔎 GMGN bilang honeypot, tapi on-chain owner sudah hilang & tanpa setter → jebakan kemungkinan HARDCODED di impl (tak bisa dicabut owner)';
  }
  if (stats.renounced === true && r.ownerRenounced === false && r.dangerous.length > 0) {
    return '🔎 GMGN bilang renounced, tapi on-chain owner() masih HIDUP + setter bahaya → label GMGN kemungkinan SALAH (percayai bytecode)';
  }
  return null;
}
