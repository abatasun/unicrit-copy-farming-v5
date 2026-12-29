
const b=require('/app/data/bot.json');
const pos=Object.values(b.positions||{}).flat().filter(p=>p&&p.token_id);
const open=pos.filter(p=>p.status==='open');
const dep={}; for(const l of (b.ledger||[])) if(l.kind==='deposit') dep[l.token_id]=(dep[l.token_id]||0)+ (l.usd||0);
let tot=0; const rows=[];
for(const p of open){ const u=dep[p.token_id]||dep[String(p.token_id)]||0; tot+=u;
  rows.push({id:p.token_id,label:(p.label||'').split(' ')[0],tpsl:!!p.tp_sl_enabled,usd:u}); }
rows.sort((a,b)=>b.usd-a.usd);
console.log('open=',open.length,'| ter-enroll=',open.filter(p=>p.tp_sl_enabled).length,'| TANPA gas=',open.filter(p=>!p.tp_sl_enabled).length);
console.log('total deposit (open) $=', tot.toFixed(2), '| TANPA TP/SL $=', rows.filter(r=>!r.tpsl).reduce((a,r)=>a+r.usd,0).toFixed(2));
console.log(JSON.stringify(rows,null,0));
const t=open.find(p=>p.label==='TasQ'||String(p.token_id)==='3693778');
console.log('TasQ row:', JSON.stringify(t));
