'use strict'
const {wbMode}=require('./check')
const errorText=e=>/^HTTP \d{3}$/.test(e?.message||'')?e.message:'API не вернул ожидаемый ответ'
function selectRows(D,prefix,selected){
 if(typeof prefix!=='string'||prefix.trim().length<3||prefix.length>60||!Array.isArray(selected)||!selected.length||selected.length>10)throw Error('Выберите артикулы и склады')
 const products=D.P.filter(p=>p.sku.toLowerCase().startsWith(prefix.trim().toLowerCase()))
 if(!products.length||products.length>15)throw Error('Найдено '+products.length+' артикулов. Уточните начало артикула (до 15 позиций).')
 const rows=[],seen=new Set()
 for(const x of selected){
  if(!['Ozon','WB'].includes(x?.m))throw Error('Неверная площадка')
  const wh=(x.m==='Ozon'?D.A:D.B).find(w=>w.id===String(x.wh))
  if(!wh)throw Error('Склад не найден, обновите страницу')
  const k=JSON.stringify([x.m,wh.id])
  if(seen.has(k))continue
  seen.add(k)
  for(const p of products)rows.push({m:x.m,wh:wh.id,name:wh.name,sku:p.sku,id:x.m==='Ozon'?p.sku:p.ch,bar:p.bar||'',status:'Ожидает проверки'})
 }
 return rows
}
async function inspect(rows,transport,credentials){
 for(const m of ['Ozon','WB']){
  const c=credentials[m]||{}
  const permission=!c.write?'Нет ключа записи':m==='WB'&&wbMode(c.write)==='read'?'Только чтение':'Запись ещё не проверена'
  for(const r of rows.filter(x=>x.m===m)){
   r.permission=permission
   if(!r.id||(r.m==='WB'&&!r.bar))r.status='Нет однозначной связи'
  }
 }
 const groups=new Map()
 for(const r of rows.filter(x=>x.status==='Ожидает проверки')){const k=JSON.stringify([r.m,r.wh]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r)}
 for(const batch of groups.values()){
  try{const values=await transport.read(batch);for(const r of batch){r.before=values.get(String(r.id))??null;r.actual=r.before;r.status=r.before===null?'Нет подтверждённого остатка':'Чтение подтверждено'}}
  catch(e){for(const r of batch)r.status='Ошибка чтения: '+errorText(e)}
 }
 return rows
}
function proposed(r,action){
 if(action==='reduce'&&r.status==='Чтение подтверждено'&&Number.isSafeInteger(r.before)&&r.before>=3)return {expected:r.before,target:r.before-1}
 if(action==='restore'&&r.status==='Тест подтверждён'&&Number.isSafeInteger(r.before)&&r.actual===r.before-1)return {expected:r.actual,target:r.before}
 throw Error('Эта строка недоступна для выбранного действия')
}
module.exports={selectRows,inspect,proposed,errorText}
