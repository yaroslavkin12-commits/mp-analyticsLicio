'use strict'
const {oz,wb,request}=require('./source')
function id(s){if(!/^\d+$/.test(String(s))||!Number.isSafeInteger(Number(s)))throw Error('Неверный ID');return Number(s)}
async function readDetailed(rows){
 const m=rows[0].m,wh=rows[0].wh,out=new Map
 if(m==='WB'){
  const r=await wb('marketplace','/api/v3/stocks/'+id(wh),{chrtIds:rows.map(x=>id(x.id))})
  for(const x of r.stocks)if(Number.isSafeInteger(x.amount)&&x.amount>=0)out.set(String(x.chrtId),{free:x.amount,reserved:null})
 }else{
  let cursor=''
  for(let i=0;i<100;i++){
   const r=await oz('/v2/product/info/stocks-by-warehouse/fbs',{offer_id:rows.map(x=>x.id),limit:1000,cursor})
   for(const p of r.products)if(String(p.warehouse_id)===String(wh)&&Number.isSafeInteger(p.free_stock)&&p.free_stock>=0)out.set(String(p.offer_id),{free:p.free_stock,reserved:Number.isSafeInteger(p.reserved)&&p.reserved>=0?p.reserved:Number.isSafeInteger(p.reserved_stock)&&p.reserved_stock>=0?p.reserved_stock:null})
   if(!r.has_next)return out
   if(!r.cursor||r.cursor===cursor)throw Error('Неполная выдача')
   cursor=r.cursor
  }
  throw Error('Неполная выдача')
 }
 return out
}
async function read(rows){return new Map([...await readDetailed(rows)].map(([k,v])=>[k,v.free]))}
async function write(rows){
 const m=rows[0].m,wh=rows[0].wh,errors=new Set
 if(m==='WB'){
  const token=(await require('./credentials').get('WB')).write
  if(!token)throw Error('Нет ключа записи WB')
  await request('marketplace-api.wildberries.ru','/api/v3/stocks/'+id(wh),{Authorization:token},{stocks:rows.map(x=>({chrtId:id(x.id),amount:x.target}))},'PUT')
 }else{
  const {write:key,clientId:client}=await require('./credentials').get('Ozon')
  if(process.env.RENDER||!key||!client)throw Error('Нет ключа записи Ozon')
  const r=await request('api-seller.ozon.ru','/v2/products/stocks',{'Client-Id':client,'Api-Key':key},{stocks:rows.map(x=>({offer_id:x.id,warehouse_id:id(wh),stock:x.target}))})
  for(const x of rows)if(!r.result?.some(y=>y.offer_id===x.id&&String(y.warehouse_id)===String(wh)&&y.updated===true&&Array.isArray(y.errors)&&!y.errors.length))errors.add(String(x.id))
 }
 return errors
}
module.exports={read,write,readDetailed}
