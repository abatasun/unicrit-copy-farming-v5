// bench-target.mjs — READ-ONLY. Biaya jalur panas watcher.
import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('.env','utf8').split(/\r?\n/)
  .filter(l=>/^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]));
Object.assign(process.env, env);
const { CHAINS } = await import('../dist/config.js');
const { listTargetPositions } = await import('../dist/chain/copyFarm.js');
const db = JSON.parse(fs.readFileSync('data/bot.json','utf8'));
const cf = db.copy_farm || db.copyFarm || {};
const owners = [cf.target, cf.target2].filter(Boolean);
const posm = CHAINS[4663].v4PositionManager;
const base = CHAINS[4663].explorer.replace(/\/$/,'');
console.log('explorer =', base);
for (const o of owners) {
  const u = `${base}/api/v2/tokens/${posm}/instances?holder_address_hash=${o}`;
  const t0 = Date.now();
  let st = -1, n = -1, err = '';
  try { const r = await fetch(u, { headers:{accept:'application/json'}, signal: AbortSignal.timeout(15000) }); st = r.status; const j = await r.json(); n = Array.isArray(j.items) ? j.items.length : -1; }
  catch (e) { err = e.name + ':' + String(e.message).slice(0,60); }
  console.log(`blockscout ${o.slice(0,10)}… status=${st} items=${n} ${Date.now()-t0}ms ${err}`);
}
for (const o of owners) {
  const t0 = Date.now();
  let n = -1;
  try { n = (await listTargetPositions(4663, o)).length; } catch (e) { n = -2; console.log('  err', String(e.message).slice(0,80)); }
  console.log(`listTargetPositions ${o.slice(0,10)}… n=${n} ${Date.now()-t0}ms`);
}
process.exit(0);
