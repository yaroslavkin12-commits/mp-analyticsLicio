'use strict'
const cache = new Map()
async function memo(key,ms,work) {
  const prior=cache.get(key)
  if(prior && prior.expiry>Date.now())return prior.promise
  const promise=Promise.resolve().then(work)
  cache.set(key,{promise,expiry:Date.now()+ms})
  return promise
}
async function request(host,path,headers,data,method){
  const res=await fetch('https://'+host+path,{method:method||(data?'POST':'GET'),headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(18000)})
  if(!res.ok){
   const e=Error('HTTP '+res.status)
   // Expose only fixed, safe descriptions, never raw API responses or credentials.
   if(host==='api-seller.ozon.ru'&&res.status===403){
    try{
     const message=String((await res.json()).message||'').toLowerCase()
     if(message.includes('missing a required role'))e.reason='У ключа нет необходимой роли'
     else if(message.includes('restricted to specific ip'))e.reason='IP сервера не разрешён для ключа'
     else if(message.includes('offer not signed'))e.reason='Не принята оферта Ozon'
     else if(message.includes('deactivated'))e.reason='Ключ деактивирован или истёк'
    }catch{}
   }
   throw e
  }
  return res.status===204?{}:res.json()
}
const wb=async(host,path,data)=>{
 const token=(await require('./credentials').get('WB')).read
 if(!token)throw Error('нет токена')
 return request(host+'-api.wildberries.ru',path,{Authorization:token},data)
}
const oz=async(path,data)=>{
 const {clientId:id,read:key}=await require('./credentials').get('Ozon')
 if(process.env.RENDER||!id||!key)throw Error('нет подключения')
 return request('api-seller.ozon.ru',path,{'Client-Id':id,'Api-Key':key},data)
}
async function warehouses(){
 let all=[],cursor=''
 for(let i=0;i<100;i++){
   const r=await oz('/v2/warehouse/list',{cursor,limit:100})
   for(const w of r.warehouses){if(!w.warehouse_id||!w.name)throw Error();all.push({id:String(w.warehouse_id),name:w.name})}
   if(!r.has_next)return all
   if(!r.cursor||cursor===r.cursor)throw Error()
   cursor=r.cursor
 }
 throw Error()
}
async function catalog(){
 const out=[];let last_id=''
 for(let i=0;i<100;i++){
   const {result}=await oz('/v3/product/list',{filter:{visibility:'ALL'},last_id,limit:500})
   if(!result.items.length)return out
   const r=await oz('/v3/product/info/list',{offer_id:result.items.map(x=>x.offer_id)})
   for(const p of r.items)out.push({sku:p.offer_id,name:p.name,bars:p.barcodes||[]})
   if(!result.last_id||result.items.length<500)return out
   if(last_id===result.last_id)throw Error()
   last_id=result.last_id
 }
 throw Error()
}
async function cards(){
 let cursor={limit:100},out=[]
 for(let i=0;i<100;i++){
  const r=await wb('content','/content/v2/get/cards/list',{settings:{cursor,filter:{withPhoto:-1}}})
  for(const p of r.cards)for(const z of p.sizes||[])out.push({wb:p.vendorCode,name:p.title,ch:String(z.chrtID),bars:z.skus||[]})
  if(r.cards.length<100)return out
  cursor={limit:100,updatedAt:r.cursor.updatedAt,nmID:r.cursor.nmID}
  await new Promise(resolve=>setTimeout(resolve,700))
 }
 throw Error()
}
function link(A,B){
 const index=rows=>{const m=new Map;for(const x of rows)for(const b of new Set(x.bars.map(String).filter(Boolean)))m.set(b,m.has(b)?null:x);return m}
 const a=index(A),b=index(B),paired=new Map
 for(const x of A)for(const k of x.bars){const y=b.get(k);if(y){if(!paired.has(y))paired.set(y,new Set);paired.get(y).add(x)}}
 return A.map(x=>{
  const z=x.bars.filter(k=>a.get(k)===x&&b.get(k)),y=b.get(z[0])
  const safe=y&&paired.get(y).size===1&&z.every(k=>b.get(k)===y)&&!x.bars.some(k=>b.get(k)===null||a.get(k)===null)
  return {sku:x.sku,name:x.name,bar:safe?z[0]:x.bars.length===1&&a.get(x.bars[0])===x?x.bars[0]:'',wb:safe?y.wb:'',ch:safe?y.ch:''}
 })
}
const stamp=d=>new Date(new Date(d).getTime()+10800000).toISOString().slice(0,19).replace('T',' ')
async function feed(){
 const to=new Date(),from=new Date(to.getTime()-30*86400000),items=[]
 let snapshotTime
 for(let i=0;i<25;i++){
 const {data}=await wb('seller-analytics','/api/analytics/v1/order-feed',{selectedPeriod:{start:from.toISOString(),end:to.toISOString()},pagination:{limit:5000,offset:i*5000,snapshotTime}})
 items.push(...data.orders)
 if(data.orders.length<5000)return {items,at:stamp(to)}
 snapshotTime=data.snapshotTime
 if(!snapshotTime)throw Error()
 await new Promise(resolve=>setTimeout(resolve,61000))
 }
 throw Error()
}
module.exports={memo,warehouses,catalog,cards,link,stamp,feed,wb}
async function wbDetails(){
 const today=new Date(Date.now()+10800000).toISOString().slice(0,10)
 const from=Date.parse(today+'T00:00:00+03:00')/1000,to=Math.floor(Date.now()/1000)
 const found=new Map()
 let cursor=0
 for(let i=0;i<50;i++){
  const r=await wb('marketplace','/api/v3/orders?limit=1000&next='+cursor+'&dateFrom='+from+'&dateTo='+to)
  if(!r.orders.length)break
  for(const order of r.orders)found.set(order.id,order)
  if(!r.next||r.next===cursor||r.orders.length<1000)break
  cursor=r.next
 }
 const result=new Map(),ids=[...found.keys()]
 for(let i=0;i<ids.length;i+=500){
  const r=await wb('marketplace','/api/v3/orders/status',{orders:ids.slice(i,i+500)})
  for(const s of r.orders){
   const o=found.get(s.id)
   const k=o?.srid||o?.rid
   if(k)result.set(String(k),{status:[s.supplierStatus,s.wbStatus].filter(Boolean).join(' / '),supplierStatus:s.supplierStatus,wbStatus:s.wbStatus,warehouseId:String(o.warehouseId),createdAt:o.createdAt,chrtId:o.chrtId??o.product?.chrtId,article:o.article??o.product?.article,at:stamp(new Date())})
  }
 }
 return result
}
module.exports.wbDetails=wbDetails
module.exports.oz=oz
module.exports.request=request
module.exports.clearCache=()=>cache.clear()

