const assert=require('node:assert/strict')
const {plan,run}=require('./sync'),apply=require('./ops')
async function test(){
 const D={W:[{id:'v',o:'1',b:'1',name:'Видное'},{id:'n',o:'2',b:'2',name:'Новосибирск'}],P:[{sku:'M',bar:'01',ch:'42'},{sku:'L',bar:'02',ch:'43'}],A:[{id:'1'},{id:'2'}],B:[{id:'1'},{id:'2'}],rules:{},E:[{w:'v',sku:'M',n:10,r:0},{w:'n',sku:'M',n:2,r:1}]}
 assert(plan(D).every(r=>r.status==='Выключен'))
 const set=(w,m,on)=>apply(D,{type:'exchange',w,m,on})
 for(const m of ['Ozon','WB']){set('',m,true);set('n',m,true)}
 let p=plan(D);assert.equal(p.length,4);assert(p.filter(r=>r.w==='v').every(r=>r.status==='Выключен'));assert.equal(p.find(r=>r.w==='n'&&r.m==='WB').target,0)
 let values=new Map([['Ozon',4],['WB',3]]),writes=[]
 const transport={read:async batch=>new Map(batch.map(r=>[String(r.id),values.get(r.m)])),write:async batch=>{for(const r of batch){assert.equal(r.w,'n');writes.push(r);values.set(r.m,r.target)}return new Set}}
 const baseline=()=>new Map(p.map(r=>[JSON.stringify([r.w,r.m,r.sku]),r.actual]))
 await run(p,transport);assert.equal(writes.length,0);assert.equal(p.find(r=>r.m==='WB'&&r.w==='n').actual,3)
 const b=baseline();p=plan(D);await run(p,transport,{write:true,baseline:b});assert.equal(writes.length,2);assert(p.filter(r=>r.w==='n').every(r=>r.status==='Подтверждено'))
 p=plan(D);await run(p,transport);const b2=baseline();values.set('Ozon',99);p=plan(D);await run(p,transport,{write:true,baseline:b2});assert.equal(writes.length,2);assert(p.some(r=>r.status==='Остаток изменился после сверки'))
 set('', 'WB',false);assert(plan(D).filter(r=>r.m==='WB').every(r=>r.status==='Выключен'))
 console.log('Sync tests passed: toggles, threshold, scope, read/verify, stale snapshot')
}
test().catch(e=>{console.error(e);process.exitCode=1})
