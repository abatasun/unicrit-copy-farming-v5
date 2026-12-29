// scripts/priv-probe.mjs — probe HAK ISTIMEWA token on-chain (read-only, tanpa API key).
// Jawab: (1) owner masih hidup? (2) ada fungsi berbahaya (setTax/blacklist/mint/upgrade)?
//        (3) proxy / upgradeable? → lebih kuat dari label `renounced` GMGN.
//
// PENTING: honeypot sering dideploy sebagai CLONE (EIP-1167 std 45B / varian 44B gas-optimized)
// atau proxy EIP-1967 → bytecode ON-CHAIN cuma stub. Probe WAJIB resolve implementasi dulu,
// kalau tidak: owner() terjawab via delegatecall tapi selector bahaya tak terlihat (buta).
//
// Pakai: node scripts/priv-probe.mjs <0xtoken> [...]  [--raw]
const { getPublicClient } = await import('/app/dist/chain/clients.js');
const viem = await import('viem');

const CH = 4663;
const pc = getPublicClient(CH);
const RAW = process.argv.includes('--raw');

const DANGER = [
  'owner()', 'getOwner()', 'renounceOwnership()', 'transferOwnership(address)',
  'setTax(uint256)', 'setTaxes(uint256,uint256)', 'setBuyTax(uint256)', 'setSellTax(uint256)',
  'setFee(uint256)', 'setFees(uint256,uint256)', 'setMarketingFee(uint256)', 'setLpFee(uint256)',
  'setTaxWallet(address)', 'setRouter(address)', 'setPair(address)',
  'blacklist(address,bool)', 'setBlacklist(address,bool)', 'addBlacklist(address)', 'removeBlacklist(address)',
  'setLimits(uint256,uint256)', 'setMaxTxAmount(uint256)', 'setMaxWalletAmount(uint256)',
  'enableTrading()', 'openTrading()', 'pause()', 'unpause()',
  'mint(address,uint256)', 'excludeFromFee(address,bool)',
  'upgradeTo(address)', 'upgradeToAndCall(address,bytes)', 'setImplementation(address)',
];
const sel = (sig) => viem.keccak256(viem.toHex(sig)).slice(2, 10);
const SELMAP = DANGER.map((s) => [s, sel(s)]);

const SLOTS = {
  'impl(EIP-1967)': '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  'admin(EIP-1967)': '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  'beacon(EIP-1967)': '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
};
const ZERO = '0x0000000000000000000000000000000000000000';
const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() !== ZERO;

const code = async (a) => {
  try {
    return (await pc.getCode({ address: viem.getAddress(a) })) ?? '0x';
  } catch {
    return '0x';
  }
};

/** Cari alamat impl di dalam bytecode stub (EIP-1167 std 45B & varian 44B: `...363d73<20B>...`). */
function implFromStub(body, size) {
  if (size > 200) return null;
  const m = body.match(/363d73([0-9a-f]{40})/); // PUSH20 tepat setelah rangkaian PUSH/RETURNDATASIZE
  if (m) return viem.getAddress('0x' + m[1]);
  const m2 = body.match(/73([0-9a-f]{40})5af43d/); // varian lain: PUSH20 <impl> ... delegatecall
  if (m2) return viem.getAddress('0x' + m2[1]);
  return null;
}

/** Resolve proxy → daftar alamat (termasuk dirinya) + keterangan. */
async function resolve(target, depth = 0, seen = new Set()) {
  const t = viem.getAddress(target);
  if (seen.has(t) || depth > 3) return { chain: [], effective: t, body: (await code(t)).replace(/^0x/, '').toLowerCase() };
  seen.add(t);
  const c = await code(t);
  const body = c.replace(/^0x/, '').toLowerCase();
  const size = body.length / 2;
  const notes = [];

  // 1) minimal proxy / clone
  if (size > 0 && size <= 200) {
    const impl = implFromStub(body, size);
    if (impl) {
      notes.push(`clone ${size}B → impl ${impl}`);
      const sub = await resolve(impl, depth + 1, seen);
      return { chain: [{ addr: t, size, kind: 'clone', impl }, ...sub.chain], effective: sub.effective, body: sub.body };
    }
  }
  // 2) EIP-1967 impl / beacon
  for (const [name, slot] of Object.entries(SLOTS)) {
    try {
      const v = await pc.getStorageAt({ address: t, slot });
      const a = '0x' + (v ?? '').slice(-40);
      if (isAddr(a)) {
        const kind = name.startsWith('beacon') ? 'beacon' : 'proxy1967';
        notes.push(`${name}=${viem.getAddress(a)}`);
        const sub = await resolve(a, depth + 1, seen);
        return { chain: [{ addr: t, size, kind, impl: viem.getAddress(a) }, ...sub.chain], effective: sub.effective, body: sub.body };
      }
    } catch {
      /* slot tak terbaca */
    }
  }
  return { chain: [{ addr: t, size, kind: 'kontrak', notes }], effective: t, body };
}

const targets = process.argv.slice(2).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a));
if (!targets.length) {
  console.log('pakai: node scripts/priv-probe.mjs <0xtoken> [...]');
  process.exit(2);
}

for (const t of targets) {
  console.log(`\n===== ${t} =====`);
  const r = await resolve(t);
  for (const h of r.chain) {
    const tag = h.kind === 'clone' ? `clone ${h.size}B → ${h.impl}` : h.kind === 'proxy1967' ? `proxy1967 ${h.size}B impl=${h.impl}` : h.kind === 'beacon' ? `beacon ${h.size}B impl=${h.impl}` : `kontrak ${h.size}B`;
    console.log(`  [${h.addr}] ${tag}${h.notes ? ' · ' + h.notes.join(' ') : ''}`);
    if (RAW && h.size <= 200) console.log(`     raw=${'0x' + r.body.slice(0, 90)}`);
  }
  const body = r.body;
  console.log(`  efektif = ${r.effective} (${body.length / 2}B yang diperiksa)`);
  if (!body.length) {
    console.log('  VERDICT  = WARN  (bytecode kosong — EOA/bukan kontrak, tak bisa dinilai)');
    continue;
  }

  let owner = null;
  for (const sig of ['owner()', 'getOwner()']) {
    try {
      const res = await pc.call({ to: viem.getAddress(r.effective), data: `0x${sel(sig)}` });
      if (res?.data && res.data.length >= 42) {
        const a = '0x' + res.data.slice(-40);
        owner = { sig, addr: a, zero: a.toLowerCase() === ZERO };
        break;
      }
    } catch {
      /* tak ada selector-nya */
    }
  }
  console.log(owner ? `  owner()  = ${owner.addr}${owner.zero ? '  ← RENOUNCED (0x0)' : '  ← OWNER MASIH HIDUP'}  [via ${owner.sig}]` : '  owner()  = tak terbit/tak ada (owner() & getOwner() revert)');

  const found = SELMAP.filter(([, s]) => body.includes('63' + s)).map(([n]) => n);
  const hard = found.filter((s) => /setTax|setFee|blacklist|setLimits|setMax|pause|mint\(|upgrade/.test(s));
  console.log(`  selector = ${found.length}/${SELMAP.length}: ${found.join(', ') || '-'}`);
  console.log(`  bahaya   = ${hard.join(', ') || '-'}`);

  const isProxy = r.chain.some((h) => h.kind !== 'kontrak');
  const live = owner ? !owner.zero : false;
  const why = [];
  if (isProxy) why.push('proxy/upgradeable (logika bisa diganti owner)');
  if (live && hard.length) why.push(`owner HIDUP + ${hard.length} setter (${hard.slice(0, 4).join(',')})`);
  else if (live) why.push('owner hidup (tapi setter berbahaya tak terdeteksi di bytecode)');
  const verdict = why.length ? 'WARN' : owner?.zero ? 'PASS (renounced on-chain)' : 'PASS (tak ada owner/setter)';
  console.log(`  VERDICT  = ${verdict}${why.length ? ' → ' + why.join(' · ') : ''}`);
}
