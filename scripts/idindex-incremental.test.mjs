// Deterministik, TANPA RPC: uji klasifikasi liveness inkremental id-index target.
// Deps (probe/load/save/now) di-inject → tidak ada I/O jaringan, tidak ada tulis disk.
import assert from 'node:assert/strict';
import { classifyTargetIds } from '../dist/chain/copyFarm.js';

const CHAIN = 4663;
const OWNER = '0x76450fe69fbf5efe18e014fd19d15202d1b238d0';
const POSM = '0x58daec3116aae6d93017baaea7749052e8fa04fa7';
const NOW = 1791556408781;
const mkIds = (n, from = 1) => Array.from({ length: n }, (_, i) => BigInt(from + i));
const s = (a) => a.map(String);

let pass = 0;
const fails = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok   ${name}`); }
  catch (e) { fails.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
const fork = (probeResult, extra = {}) => {
  const calls = { probe: 0, save: [] };
  return {
    calls,
    deps: {
      probe: async (_c, _p, ids) => { calls.probe++; calls.probeIds = ids.length; return probeResult(ids); },
      load: () => extra.idx ?? null,
      save: (next) => { calls.save.push(next); },
      now: () => extra.now ?? NOW,
    },
  };
};
const setEnv = (o) => {
  process.env.CF_IDINDEX_TRIM = o.trim ?? 'on';
  process.env.CF_IDINDEX_LIVE_TTL_MS = String(o.liveTtl ?? 600000);
  process.env.CF_DEAD_REPROBE_MS = String(o.deadReprobe ?? 21600000);
};

// 1. Klasifikasi pertama: 100 kandidat, semua shell → live=0, dead=100, disimpan.
await t('pertama: 100 shell → live=0 dead=100 (disimpan)', async () => {
  setEnv({});
  const cand = mkIds(100);
  const { calls, deps } = fork(() => ({ live: [], readFails: 0, ms: 4123 }), {
    // index PRODUKSI: kandidat ada, klasifikasi liveness belum pernah (live/dead absen)
    idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(r.authoritative, true, 'otoritatif');
  assert.equal(r.live.length, 0, 'live 0');
  assert.equal(r.probed, 100, 'probe 100');
  assert.equal(calls.probe, 1, 'probe sekali');
  assert.equal(calls.save.length, 1, 'disimpan sekali');
  const snap = calls.save[0];
  assert.equal(snap.dead.length, 100, 'dead 100');
  assert.deepEqual(snap.live, [], 'live kosong');
  assert.equal(snap.liveAt, NOW, 'liveAt diisi');
  assert.equal(snap.ids.length, 100, 'ids (kandidat) TIDAK dipangkas');
});

// 2. Panggilan berikutnya dalam TTL → tidak probe sama sekali (inilah "28 s → ratusan ms").
await t('cache hangat: probe=0, live=0, otoritatif', async () => {
  setEnv({});
  const cand = mkIds(100);
  const { calls, deps } = fork(() => { throw new Error('probe TIDAK boleh dipanggil'); }, {
    idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW, live: [], dead: s(cand), liveAt: NOW - 1000 },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(calls.probe, 0, 'tidak probe');
  assert.equal(r.probed, 0, 'probed 0');
  assert.equal(r.live.length, 0, 'live 0');
  assert.equal(calls.save.length, 0, 'tidak tulis ulang');
});

// 3. Id BARU muncul (mint) → hanya id baru yang diprobe.
await t('id baru: hanya 1 id diprobe, langsung jadi live', async () => {
  setEnv({});
  const cand = [...mkIds(100), 999n];
  const { calls, deps } = fork((ids) => ({ live: ids.filter((i) => i === 999n), readFails: 0, ms: 90 }), {
    idx: { owner: OWNER, chainId: CHAIN, ids: s(mkIds(100)), next: null, done: false, at: NOW, live: [], dead: s(mkIds(100)), liveAt: NOW - 1000 },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(calls.probeIds, 1, 'hanya id baru');
  assert.deepEqual(s(r.live), ['999'], 'live = id baru');
  assert.equal(calls.save[0].dead.length, 100, 'dead lama tetap');
});

// 4. Probe tak otoritatif (readFails>0) → JANGAN trim, jangan simpan.
await t('readFails>0 → tidak otoritatif, tidak menyimpan', async () => {
  setEnv({});
  const cand = mkIds(100);
  const { calls, deps } = fork(() => ({ live: [], readFails: 5, ms: 300 }), {
    idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW, live: ['1', '2'], dead: s(cand.slice(2)), liveAt: NOW - 999999 },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(r.authoritative, false, 'tidak otoritatif');
  assert.equal(calls.save.length, 0, 'tidak menyimpan (klasifikasi lama utuh)');
});

// 5. Re-probe dead setelah CF_DEAD_REPROBE_MS → shell yang dihidupkan lagi terdeteksi.
await t('reprobe dead 7 jam → id revive jadi live', async () => {
  setEnv({ deadReprobe: 21600000 });
  const cand = mkIds(100);
  const { calls, deps } = fork((ids) => ({ live: ids.filter((i) => i === 7n), readFails: 0, ms: 3600 }), {
    idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW, live: [], dead: s(cand), liveAt: NOW - 7 * 3600 * 1000 },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(calls.probeIds, 100, 'reprobe semua dead');
  assert.deepEqual(s(r.live), ['7'], 'revive terdeteksi');
  assert.equal(calls.save[0].dead.length, 99, 'dead berkurang');
});

// 6. Saklar OFF → perilaku lama (probe penuh, tanpa tulis index).
await t('CF_IDINDEX_TRIM=off → perilaku lama', async () => {
  setEnv({ trim: 'off' });
  const cand = mkIds(50);
  const { calls, deps } = fork(() => ({ live: [], readFails: 0, ms: 500 }), { idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW, live: [], dead: s(cand), liveAt: NOW } });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(calls.probeIds, 50, 'probe penuh');
  assert.equal(calls.save.length, 0, 'tidak menulis index');
  assert.equal(r.authoritative, true, 'otoritatif dari probe');
});

// 7. Live lama keluar setelah TTL (posisi ditutup) → pindah ke dead.
await t('TTL lewat: live yang tutup pindah ke dead', async () => {
  setEnv({ liveTtl: 600000 });
  const cand = mkIds(3);
  const { calls, deps } = fork((ids) => ({ live: ids.filter((i) => i === 1n), readFails: 0, ms: 80 }), {
    idx: { owner: OWNER, chainId: CHAIN, ids: s(cand), next: null, done: false, at: NOW, live: ['1', '2'], dead: ['3'], liveAt: NOW - 11 * 60 * 1000 },
  });
  const r = await classifyTargetIds(CHAIN, OWNER, POSM, cand, deps);
  assert.equal(calls.probeIds, 2, 'probe 2 live lama');
  assert.deepEqual(s(r.live), ['1'], '2 sudah tutup');
  assert.deepEqual(s(calls.save[0].dead).sort(), ['2', '3'], '2 → dead');
});

console.log(`\nhasil: ${pass} lulus, ${fails.length} gagal`);
if (fails.length) { for (const f of fails) console.log(' -', f); process.exit(1); }
