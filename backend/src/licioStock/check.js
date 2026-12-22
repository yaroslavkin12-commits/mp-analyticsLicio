'use strict'
const {request}=require('./source')
function failure(e){
 const s=/^HTTP (\d{3})$/.exec(e.message||'')?.[1]
 return s==='401'?'Ключ не принят (HTTP 401)':s==='403'?(e.reason||'Доступ запрещён')+' (HTTP 403)':s==='429'?'Лимит запросов (HTTP 429), повторите позже':s?'Ответ API: HTTP '+s:'Не получен ожидаемый ответ API'
}
function array(v){if(!Array.isArray(v))throw Error('format');return v}
function wbMode(token){
 try{const p=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());if(!Number.isSafeInteger(p.s)||p.s<0)return null;return (p.s & (1<<30))?'read':'write'}catch{return null}
}
const stockMethod='/v2/products/stocks'
async function ozonStockPermission(c,ask=request){
 if(!c.write||!c.clientId)return {status:'missing',detail:'Не задан ключ записи или Client ID'}
 try{
  const result=await ask('api-seller.ozon.ru','/v1/roles',{'Client-Id':c.clientId,'Api-Key':c.write},{})
  const roles=array(result.roles)
  const expiry=Date.parse(result.expires_at)
  if(Number.isFinite(expiry)&&expiry<=Date.now())return {status:'error',detail:'Срок действия ключа записи Ozon истёк'}
  if(roles.some(r=>Array.isArray(r.methods)&&r.methods.includes(stockMethod)))return {status:'ok',detail:'Разрешено изменение остатков (Product); реальная запись ещё требует проверки'}
  if(!roles.length||roles.every(r=>Array.isArray(r.methods)&&r.methods.every(m=>typeof m==='string')))return {status:'error',detail:'Ключ не разрешает изменение остатков. Создайте ключ Ozon с ролью Product (не Product read-only)'}
  return {status:'error',detail:'API не вернул список методов ключа; право записи не подтверждено'}
 }catch(e){return {status:'error',detail:'Не удалось проверить права ключа записи: '+failure(e)}}
}
// All probes are read-only, including POST methods used to retrieve data.
async function diagnose(m,c,ask=request,feedProbe=null){
 const checks=[]
 const probe=async(key,label,token,fn)=>{
  if(!token){checks.push({key,label,status:'missing',detail:'Ключ не задан'});return}
  try{const {value,detail,status='ok'}=await fn();checks.push({key,label,status,detail});return value}catch(e){checks.push({key,label,status:'error',detail:failure(e)})}
 }
 const oz=(token,path,body)=>ask('api-seller.ozon.ru',path,{'Client-Id':c.clientId,'Api-Key':token},body)
 const wb=(host,token,path,body)=>ask(host+'-api.wildberries.ru',path,{Authorization:token},body)
 const read=c.read,write=c.write
 const now=new Date(),from=new Date(now.getTime()-86400000)
 const period={since:from.toISOString(),to:now.toISOString(),status:''}
 const skip=(key,label,detail)=>checks.push({key,label,status:'skip',detail})
 if(m==='Ozon'){
  const [ware,products]=await Promise.all([
   probe('read','Склады',read,async()=>{const a=array((await oz(read,'/v2/warehouse/list',{cursor:'',limit:100})).warehouses);return {value:a,detail:'Получено складов: '+a.length}}),
   probe('read','Каталог',read,async()=>{const a=array((await oz(read,'/v3/product/list',{filter:{visibility:'ALL'},last_id:'',limit:1})).result.items);if(a.length)array((await oz(read,'/v3/product/info/list',{offer_id:[a[0].offer_id]})).items);return {value:a,detail:a.length?'Получена карточка товара':'API ответил, каталог пуст'}}),
   probe('read','Заказы FBS',read,async()=>{const a=array((await oz(read,'/v3/posting/fbs/list',{dir:'ASC',filter:period,limit:100,offset:0,with:{financial_data:true,analytics_data:true}})).result.postings);return {detail:a.length?'Заказ получен':'API ответил, заказов за сутки нет'}}),
   probe('read','Заказы FBO',read,async()=>{const a=array((await oz(read,'/v2/posting/fbo/list',{dir:'ASC',filter:period,limit:100,offset:0,with:{financial_data:true,analytics_data:true}})).result);return {detail:a.length?'Заказ получен':'API ответил, заказов за сутки нет'}}),
   probe('write','Право изменения остатков',write,async()=>ozonStockPermission(c,ask))
  ])
  if(ware?.length&&products?.[0]?.offer_id)await probe('read','Чтение остатков FBS',read,async()=>{const a=array((await oz(read,'/v2/product/info/stocks-by-warehouse/fbs',{offer_id:[products[0].offer_id],limit:1000,cursor:''})).products);return {detail:'API ответил, строк: '+a.length}})
  else skip('read','Чтение остатков FBS','Для проверки нужен товар и склад')
 }else{
  const [ware,cards,writeWare]=await Promise.all([
   probe('read','Склады',read,async()=>{const a=array(await wb('marketplace',read,'/api/v3/warehouses'));return {value:a,detail:'Получено складов: '+a.length}}),
   probe('read','Карточки товаров',read,async()=>{const a=array((await wb('content',read,'/content/v2/get/cards/list',{settings:{cursor:{limit:1},filter:{withPhoto:-1}}})).cards);return {value:a,detail:a.length?'Карточка получена':'API ответил, карточек нет'}}),
   probe('write','Авторизация ключа записи',write,async()=>{const a=array(await wb('marketplace',write,'/api/v3/warehouses'));const mode=wbMode(write);return {value:a,status:mode==='read'?'error':'ok',detail:mode==='read'?'Токен разрешает только чтение':mode==='write'?'Ключ принят; токен чтения и записи':'Ключ принят; режим записи не определён'}}),
   probe('read','Заказы FBS',read,async()=>{const a=array((await wb('marketplace',read,'/api/v3/orders?limit=1&next=0&dateFrom='+Math.floor(from.getTime()/1000)+'&dateTo='+Math.floor(now.getTime()/1000))).orders);return {detail:a.length?'Заказ получен':'API ответил, заказов за сутки нет'}}),
   probe('read','Лента заказов FBS/FBO',read,async()=>{const a=array(feedProbe?(await feedProbe()).items:(await wb('seller-analytics',read,'/api/analytics/v1/order-feed',{selectedPeriod:{start:from.toISOString(),end:now.toISOString()},pagination:{limit:5000,offset:0}})).data.orders);return {detail:'Лента получена: '+a.length+' строк'}})
  ])
  if(ware&&writeWare&&JSON.stringify(ware.map(w=>String(w.id)).sort())!==JSON.stringify(writeWare.map(w=>String(w.id)).sort()))checks.push({key:'write',label:'Сопоставление кабинетов',status:'error',detail:'Склады ключей чтения и записи различаются'})
  const wh=ware?.find(w=>!w.isDeleted),ch=cards?.[0]?.sizes?.[0]?.chrtID
  if(wh&&ch)await probe('read','Чтение остатков FBS',read,async()=>{const a=array((await wb('marketplace',read,'/api/v3/stocks/'+Number(wh.id),{chrtIds:[Number(ch)]})).stocks);return {detail:'API ответил, строк: '+a.length}})
  else skip('read','Чтение остатков FBS','Для проверки нужен товар и склад')
 }
 const order=['Склады','Каталог','Карточки товаров','Чтение остатков FBS','Заказы FBS','Заказы FBO','Лента заказов FBS/FBO','Авторизация ключа записи','Право изменения остатков','Сопоставление кабинетов']
 checks.sort((a,b)=>order.indexOf(a.label)-order.indexOf(b.label))
 return {at:new Date().toISOString(),checks}
}
module.exports={diagnose,wbMode,ozonStockPermission}

