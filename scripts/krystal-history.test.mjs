// Bersih: tes murni + E2E fetch. Struktur rapi tanpa koleksi ganda.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as kh from '../dist/bot/krystalHistory.js';

let pass = 0, total = 0;
function t(name, fn) {
  total++;
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}
async function ta(name, fn) {
  total++;
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const poolFree = {
  poolAddress: '0xabc',
  token0: { address: '0x5FC5360D0400a0Fd4f2af552ADD042D716F1d168', symbol: 'USDG' },
  token1: { address: '0xAAA0000000000000000000000000000000000001', symbol: 'FOO' },
  stat24h: { apr: 12000, volumeUsd: 900000 },
  stat7d: { apr: 8000 },
  tvlUsd: '6500.5',
  hooks: '0x0000000000000000000000000000000000000000',
  drawdown24h: -12.5,
  lpFee: 15,
};

t('mapPool: token meme terpilih (bukan USDG/ETH), angka string dikonversi', () => {
  const r = kh.mapPool(poolFree);
  assert.equal(r.memeAddr, '0xaaa0000000000000000000000000000000000001');
  assert.equal(r.memeSymbol, 'FOO');
  assert.equal(r.apr24, 12000);
  assert.equal(r.tvl, 6500.5);
});

t('mapPool: meme di token0 + null-safe', () => {
  const r = kh.mapPool({ ...poolFree, token1: { address: '0x5FC5360D0400a0Fd4f2af552ADD042D716F1d168' }, token0: { address: '0xAAA0000000000000000000000000000000000002', symbol: 'BAR' } });
  assert.equal(r.memeSymbol, 'BAR');
  assert.equal(kh.mapPool(null), null);
});

t('passFilter: bebas hooks + APR>=1000 + TVL>=3000 + APR7d>=30%×APR24h', () => {
  assert.equal(kh.passFilter(kh.mapPool(poolFree)), true);
  assert.equal(kh.passFilter(kh.mapPool({ ...poolFree, hooks: '0x1234' })), false);
  assert.equal(kh.passFilter(kh.mapPool({ ...poolFree, stat24h: { apr: 500, volumeUsd: 1 } })), false);
  assert.equal(kh.passFilter(kh.mapPool({ ...poolFree, tvlUsd: '1000' })), false);
  assert.equal(kh.passFilter(kh.mapPool({ ...poolFree, stat7d: { apr: 1200 } })), false);
});

t('passFilter: apr7d null → lolos (tak ada data 7d)', () => {
  assert.equal(kh.passFilter(kh.mapPool({ ...poolFree, stat7d: undefined })), true);
});

t('shouldSnapshotToday: sekali per tanggal', () => {
  assert.equal(kh.shouldSnapshotToday(), true);
  assert.equal(kh.shouldSnapshotToday(), false);
});

console.log('— async:');

await ta('E2E fetch+simpan ke tmp dir (fetch nyata, idempoten per hari)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kry-'));
  const r = await kh.snapshotKrystalHistory(dir);
  assert.ok(r.rows > 0, 'rows > 0');
  assert.ok(existsSync(r.file));
  const body = JSON.parse(readFileSync(r.file, 'utf8'));
  assert.equal(body.chainId, 4663);
  assert.ok(body.rows.length > 50);
  const r2 = await kh.snapshotKrystalHistory(dir);
  assert.equal(r2.skipped, true);
  console.log(`    (fetch nyata: rows=${r.rows}, passed filter=${r.passed})`);
});

console.log(`\n${pass}/${total} passed, ${total - pass} failed`);
