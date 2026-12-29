// Cari ambang rate limit GMGN + bentuk body error 429 (untuk desain retry).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const p = promisify(execFile);
const JS = process.env.APPDATA + '/npm/node_modules/gmgn-cli/dist/index.js';
const toks = [
  '0xdEe52F2ab639b6942B0d0F0565400b93b7a0fbe5',
  '0x20024E485c0B22b42855589700721b28320A7777',
  '0xEb24a2663af4Ee979dCbfE39cB95B5F12D369c4B',
  '0x2cC0FAC44B8252f6B10208B091aFf2c94B4da77D',
];
const one = async (i) => {
  const t = Date.now();
  try {
    const r = await p(process.execPath, [JS, 'token', 'security', '--chain', 'robinhood', '--address', toks[i % 4], '--raw'], { timeout: 30000, maxBuffer: 4e6 });
    return `#${i} OK ${Date.now() - t}ms`;
  } catch (e) {
    return `#${i} FAIL ${Date.now() - t}ms :: ${(e.stdout || '') + (e.stderr || '') + e.message}`.replace(/\s+/g, ' ').slice(0, 260);
  }
};
const t0 = Date.now();
const res = await Promise.all(Array.from({ length: 12 }, (_, i) => one(i)));
console.log(`burst-12 selesai dalam ${Date.now() - t0}ms`);
for (const r of res) console.log(r);
