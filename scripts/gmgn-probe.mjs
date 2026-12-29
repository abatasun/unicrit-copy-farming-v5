import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const p = promisify(execFile);
const JS = process.env.APPDATA + '/npm/node_modules/gmgn-cli/dist/index.js';
const toks = ['0xdEe52F2ab639b6942B0d0F0565400b93b7a0fbe5','0x20024E485c0B22b42855589700721b28320A7777'];
for (let i = 0; i < 6; i++) {
  const t = Date.now();
  try {
    const r = await p(process.execPath, [JS, 'token', 'security', '--chain', 'robinhood', '--address', toks[i % 2], '--raw'], { timeout: 30000, maxBuffer: 4e6 });
    const out = (r.stdout || '').trim();
    let hp = '?';
    try { const j = JSON.parse(out); hp = j.is_honeypot ?? j?.data?.is_honeypot; } catch {}
    console.log(`#${i} OK ${Date.now() - t}ms len=${out.length} honeypot=${hp}`);
  } catch (e) {
    const blob = `${e.stdout || ''}|${e.stderr || ''}|${e.message}`;
    console.log(`#${i} FAIL ${Date.now() - t}ms :: ${blob.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
}
