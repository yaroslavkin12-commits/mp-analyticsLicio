'use strict'
const {enabled}=require('./sync')
const {wbMode}=require('./check')
const pause=ms=>new Promise(r=>setTimeout(r,ms))
const errorText=e=>/^HTTP \d{3}$/.test(e?.message||'')?e.message+(e.reason?' · '+e.reason:''):'API не вернул ожидаемый ответ'
const qty=n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000
function batches(rows,size=100){
 const groups=new Map()
 for(const r of rows){const key=JSON.stringify([r.m,r.wh]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r)}
 return [...groups.values()].flatMap(r=>Array.from({length:Math.ceil(r.length/size)},(_,i)=>r.slice(i*size,(i+1)*size)))
}
// Marketplace stock is not physical stock; never infer a zero when the API omits a row.
function inventory(D,oz,wb,selected,keys){
 if(!Array.isArray(selected)||!selected.length||selected.length>30)throw Error('Выберите склады')
 const out=[],seen=new Set()
 for(const {m,wh} of selected){
  if(!['Ozon','WB'].includes(m))throw Error('Неверная площадка')
  const w=(m==='Ozon'?D.A:D.B).find(x=>x.id===String(wh))
  if(!w)throw Error('Склад не найден')
  const k=JSON.stringify([m,w.id]);if(seen.has(k))continue;seen.add(k)
  const logical=D.W.find(x=>(m==='Ozon'?x.o:x.b)===w.id)
  const key=keys[m]||{}
  const permission=!key.write?'Нет ключа записи':m==='WB'&&wbMode(key.write)!=='write'?'Нет подтверждённых прав записи':null
  const allowed=/новосибирск/i.test(w.name)||logical&&enabled(D,logical.id,m)
  const blocked=permission||(!allowed?'Запись закрыта для этого склада. Включите обмен в настройках после проверки.':'')
  const products=m==='Ozon'?oz.map(p=>({id:p.sku,sku:p.sku,name:p.name,bar:p.bars[0]})):wb.map(p=>({id:p.ch,sku:D.P.find(x=>x.ch===p.ch)?.sku||p.wb,name:p.name,bar:p.bars[0],vendor:p.wb}))
  const unique=new Map()
  for(const p of products)if(p.id)unique.set(String(p.id),unique.has(String(p.id))?null:p)
  for(const p of unique.values())if(p)out.push({key:String(out.length),m,wh:w.id,warehouse:w.name,w:logical?.id||'',...p,blocked,available:null,reserved:null,target:null,status:'Считываем'})
 }
 if(out.length>40000)throw Error('Слишком много строк. Выберите меньше складов.')
 return out
}
async function inspect(rows,transport){
 for(const batch of batches(rows,100)){
  try{const values=await transport.readDetailed(batch);for(const r of batch){const a=values.get(String(r.id));r.available=a?.free??null;r.reserved=a?.reserved??null;r.target=r.available;r.status=r.available===null?'Нет данных API':'Считано';r.readAt=new Date().toISOString()}}
  catch(e){for(const r of batch)r.status='Ошибка чтения: '+errorText(e)}
  await pause(250)
 }
 return rows
}
function edited(rows,changes){
 if(!Array.isArray(changes)||changes.length>40000)throw Error('Неверный список изменений')
 const map=new Map(rows.map(r=>[r.key,r])),seen=new Set()
 for(const c of changes){
  if(!c||typeof c.key!=='string'||seen.has(c.key)||!map.has(c.key)||!qty(c.target))throw Error('Некорректная или повторная строка файла')
  seen.add(c.key)
  const r=map.get(c.key)
  if(r.available===null||r.blocked)throw Error('Нельзя изменить строку '+r.sku+' / '+r.warehouse+': '+(r.blocked||'остаток не подтверждён'))
 }
 for(const r of rows)r.target=r.available
 for(const c of changes)map.get(c.key).target=c.target
 return rows
}
function changed(rows){return rows.filter(r=>r.target!==null&&r.available!==null&&r.target!==r.available)}
async function send(rows,transport,checkpoint=async()=>{},sleep=pause){
 const edits=changed(rows),groups=batches(edits,100)
 // Check all selected cells before the first write.
 let stale=false
 for(const batch of groups){
  try{const fresh=await transport.readDetailed(batch)
   for(const r of batch){const a=fresh.get(String(r.id));if(!a||a.free!==r.available||(r.reserved!==null&&a.reserved!==r.reserved)){r.status='Изменилось после чтения — обновите остатки';r.actual=a?.free??null;stale=true}}
  }catch(e){stale=true;for(const r of batch)r.status='Ошибка сверки: '+errorText(e)}
  await sleep(250)
 }
 if(stale){for(const r of edits)if(r.status==='Считано'||r.status==='Черновик')r.status='Не отправлено: устаревшие остатки';await checkpoint(rows);return}
 let stopped=false
 for(const batch of groups){
  if(stopped){for(const r of batch)r.status='Не отправлено после ошибки';continue}
  try{
   // Recheck each batch immediately before writing, especially on long bulk runs.
   const fresh=await transport.readDetailed(batch)
   if(batch.some(r=>{const a=fresh.get(String(r.id));return !a||a.free!==r.available||(r.reserved!==null&&a.reserved!==r.reserved)})){
    for(const r of batch)r.status='Изменилось перед записью';stopped=true;continue
   }
   for(const r of batch){r.status='Отправка начата';r.sentAt=new Date().toISOString()}
   await checkpoint(rows)
   const errors=await transport.write(batch)
   for(const r of batch)r.status=errors.has(String(r.id))?'Отклонено API':'Отправлено, проверяем'
   await checkpoint(rows)
   for(const delay of [0,2000,5000,10000]){
    if(delay)await sleep(delay)
    const actual=await transport.readDetailed(batch)
    for(const r of batch){const a=actual.get(String(r.id));r.actual=a?.free??null;r.actualReserved=a?.reserved??null;if(r.status!=='Отклонено API')r.status=r.actual===r.target?'Подтверждено':'Отправлено, проверяем'}
    if(batch.every(r=>r.status==='Подтверждено'||r.status==='Отклонено API'))break
   }
   for(const r of batch){if(r.status==='Отправлено, проверяем')r.status='Не подтверждено — обновите остатки';if(r.status!=='Подтверждено')stopped=true}
  }catch(e){for(const r of batch)r.status='Не подтверждено: '+errorText(e);stopped=true}
  finally{await checkpoint(rows);await sleep(1000)}
 }
 await checkpoint(rows)
}
module.exports={inventory,inspect,edited,changed,send,batches,qty}
