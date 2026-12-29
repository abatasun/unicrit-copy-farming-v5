
const fs=require('fs');const {getPublicClient}=require('/app/dist/chain/clients.js');
(async()=>{
  const cl=getPublicClient(4663);
  const code=await cl.getCode({address:'0xdc453b1405CfE25e2afBA8E7F4272b0a00437777'});
  const s=code.slice(2); console.log('code bytes:', s.length/2, '| prefix:', s.slice(0,20));
  const i=s.indexOf('363d73'); console.log('pattern 363d73@', i, '| impl=', '0x'+s.slice(i+6,i+46));
  const b=JSON.parse(fs.readFileSync('/app/data/bot.json','utf8'));
  const pos=Object.values(b.positions||{}).flat().filter(p=>p&&p.token_id);
  const open=pos.filter(p=>p.status==='open');
  console.log('posisi total:',pos.length,'| open:',open.length);
  console.log('open TANPA tp_sl true:', open.filter(p=>p.tp_sl_enabled!==true).length);
  console.log(JSON.stringify(open.map(p=>({id:p.token_id,label:p.label,chain:p.chain_id,tpsl:p.tp_sl_enabled,ticks:[p.tick_lower,p.tick_upper],opened:new Date(p.opened_at).toISOString()})),null,1));
})();
