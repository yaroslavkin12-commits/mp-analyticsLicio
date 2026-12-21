'use strict'
const mkkey=(w,s)=>JSON.stringify([w,s])
const enabled=(D,w,m)=>D.exchange?.platforms?.[m]===true&&D.exchange?.warehouses?.[w]?.[m]===true
function plan(D){
 const sums=new Map
 for(const e of D.E){const k=mkkey(e.w,e.sku),s=sums.get(k)||{w:e.w,sku:e.sku,n:0,r:0};s.n+=e.n;s.r+=e.r;sums.set(k,s)}
 const rows=[]
 for(const s of sums.values()){
  const w=D.W.find(w=>w.id===s.w),p=D.P.find(p=>p.sku===s.sku),rule=Object.hasOwn(D.rules,s.sku)?D.rules[s.sku]:{limit:2,priority:'Ozon'}
  for(const m of ['Ozon','WB']){
   const wh=m==='Ozon'?w?.o:w?.b
   const id=m==='Ozon'?p?.sku:p?.ch
   const n=s.n-s.r
   const target=n>=0&&n<rule.limit&&rule.priority!==m?0:n
   let status='Готов к сверке'
   if(!enabled(D,s.w,m))status='Выключен'
   else if(!w||!wh||!(m==='Ozon'?D.A:D.B).some(x=>x.id===wh)||!p||!p.bar||!p.ch||!id)status='Нет однозначной связи'
   else if(!Number.isSafeInteger(target)||target<0||s.r<0||s.n<0)status='Ошибка остатков'
   rows.push({w:s.w,name:w?.name||s.w,m,wh,sku:s.sku,id,target,status})
  }
 }
 return rows.sort((a,b)=>a.w.localeCompare(b.w)||a.m.localeCompare(b.m)||a.sku.localeCompare(b.sku))
}
function groups(rows){
 const map=new Map
 for(const r of rows.filter(x=>x.status==='Готов к сверке')){
  const k=mkkey(r.m,r.wh);if(!map.has(k))map.set(k,[]);map.get(k).push(r)
 }
 return [...map.values()].flatMap(list=>Array.from({length:Math.ceil(list.length/100)},(_,i)=>list.slice(i*100,i*100+100)))
}
async function run(rows,transport,{write=false,baseline=null,checkpoint=async()=>{}}={}){
 let stop=false
 for(const batch of groups(rows)){
  if(stop){for(const r of batch)r.status='Пропущен после ошибки';continue}
  try{
   const before=await transport.read(batch)
   for(const r of batch){
    r.before=before.get(String(r.id))??null
    if(r.before===null)r.status='Нет подтверждённого остатка API'
    else {r.actual=r.before;r.status=r.before===r.target?'Совпадает':'Расхождение'}
   }
   if(write){
    if(batch.some(r=>r.before===null||baseline?.get(JSON.stringify([r.w,r.m,r.sku]))!==r.before)){for(const r of batch)r.status='Остаток изменился после сверки';stop=true;continue}
    const changed=batch.filter(r=>r.status==='Расхождение')
    if(changed.length){
     // Persist intent before external mutation.
     for(const r of changed)r.status='Отправка начата'
     await checkpoint(rows)
     const errors=await transport.write(changed)
     const after=await transport.read(batch)
     for(const r of batch){
      r.actual=after.get(String(r.id))??null
      r.status=errors.has(String(r.id))?'Ошибка записи':r.actual===r.target?'Подтверждено':'Не подтверждено'
      if(r.status!=='Подтверждено')stop=true
     }
    }
   }
  }catch(e){for(const r of batch)r.status='Ошибка API'+(/^HTTP \d+$/.test(e.message)?' '+e.message:'');if(write)stop=true}
  finally{await checkpoint(rows)}
 }
 return rows
}
module.exports={plan,run,enabled}
