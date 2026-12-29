// Stub gmgn-cli untuk uji gerbang rate-limit. Mode dibaca dari file _gate-mode.txt.
// Setiap invokasi dicatat ke _gate-count.txt supaya kita bisa membuktikan
// "request TIDAK dikirim selama ban".
import fs from 'node:fs';
import path from 'node:path';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const countFile = path.join(dir, '_gate-count.txt');
const modeFile = path.join(dir, '_gate-mode.txt');

const n = Number(fs.readFileSync(countFile, 'utf8').trim() || '0') + 1;
fs.writeFileSync(countFile, String(n));

const mode = fs.readFileSync(modeFile, 'utf8').trim();
const sub = process.argv[2] ?? '';
const cmd = process.argv[3] ?? '';

// `ban` = ban asli yang terukur (~80s remaining). `ban-<detik>` = ban sintetis
// dengan sisa detik tertentu (dipakai uji rantai defer: ban pendek vs plafon).
if (mode === 'ban' || mode.startsWith('ban-')) {
  const secs = mode === 'ban' ? 80 : Number(mode.slice(4)) || 0;
  const body = JSON.stringify({
    code: 429,
    error: 'RATE_LIMIT_BANNED',
    message:
      'IP is temporarily banned due to repeated rate limit violations. ' +
      `Rate limit resets at 2026-10-03 09:52:54 GMT+07:00 (~${secs}s remaining). Stop sending requests`,
  });
  process.stderr.write(`HTTP 429 ${body}\n`);
  process.exit(1);
}

if (cmd === 'security') {
  process.stdout.write(
    JSON.stringify({
      address: '0x' + '11'.repeat(20),
      is_honeypot: false,
      is_open_source: true,
      is_blacklist: false,
      is_renounced: true,
      can_not_sell: 0,
      buy_tax: '0.01',
      sell_tax: '0.02',
      top_10_holder_rate: '0.12',
      burn_ratio: '0',
      rug_ratio: '0.05',
    }) + '\n',
  );
  process.exit(0);
}

process.stdout.write(JSON.stringify({ code: 0, data: {} }) + '\n');
