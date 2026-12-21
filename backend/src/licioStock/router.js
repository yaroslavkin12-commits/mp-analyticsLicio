'use strict'
const router=require('express').Router()
const {query}=require('../db')
const {isOwner}=require('../lib/accessPolicy')
const {ORDER,autoPath,OV_SQL,overrideArgs}=require('../lib/categories')
const {memo,warehouses,catalog,cards,link,stamp,feed,wb,wbDetails}=require('./source')
const apply=require('./ops')
const {randomUUID}=require('node:crypto')
router.use((req,res,next)=>{
 res.set('Cache-Control','private, no-store')
 if(!isOwner(req))return res.status(403).json({error:'Пилот доступен владельцу Licio'})
 next()
})
router.get('/',(req,res)=>res.sendFile(__dirname+'/licio.html'))
async function data(){
 const warnings=['Пилот. Резервы из заказов пока не проведены. Остатки на площадки не отправляются.']
 const safe=async(label,work,fallback=[])=>{try{return await work()}catch(e){warnings.push(label+' недоступно'+(/^HTTP \d+$/.test(e.message)?' ('+e.message+')':''));return fallback}}
 const [A,B,oz,cl,orders,feedO,overrides,extra,details]=await Promise.all([
 safe('Склады Ozon',()=>memo('oa',600000,warehouses)),
 safe('Склады WB',()=>memo('ba',600000,async()=>(await wb('marketplace','/api/v3/warehouses')).filter(w=>!w.isDeleted).map(w=>({id:String(w.id),name:w.name})))),
 safe('Каталог Ozon',()=>memo('oc',900000,catalog)),safe('Карточки WB',()=>memo('bc',900000,cards)),
 safe('Лента WB',()=>memo('feed',Math.max(65000,Number(process.env.LICIO_FEED_INTERVAL_MS)||90000),feed),{items:[]}),
 safe('Лента Ozon',()=>query("SELECT posting_number,offer_id,name,qty,status,warehouse,created_at,scheme FROM order_feed WHERE cabinet='licio' AND created_at>=now()-interval '30 days' ORDER BY created_at DESC")),
 safe('Категории',()=>query(OV_SQL,overrideArgs('licio'))),
 safe('Статусы Ozon FBS',()=>query("SELECT id,created_at,observed_at,info FROM licio_fbs_postings WHERE created_at>=now()-interval '30 days'")),
 safe('Статусы WB FBS',()=>memo('statuses',60000,wbDetails),new Map())])
 const cats=new Map(overrides.map(r=>[r.offer_id,r.path]))
 const P=link(oz,cl).map(x=>({...x,cat:cats.get(x.sku)||autoPath('licio',x.name,x.sku)[0]||'Без категории'}))
 const byCh=new Map(P.filter(x=>x.ch).map(x=>[x.ch,x])),raw=new Map(cl.map(x=>[x.ch,x]))
 await query("CREATE TABLE IF NOT EXISTS licio_stock_pilot(id int PRIMARY KEY, version int NOT NULL, state jsonb NOT NULL)")
 await query("INSERT INTO licio_stock_pilot VALUES(1,0,$1::jsonb) ON CONFLICT DO NOTHING",[JSON.stringify({W:[],rules:{},E:[]})])
 const [{state,version}]=await query("SELECT state,version FROM licio_stock_pilot WHERE id=1")
 const lookup=(list,k,name)=>{const a=list.filter(x=>x.name===name);return a.length===1?state.W.find(x=>x[k]===a[0].id)?.id:''}
 const status={created:'Оформлен',buyout:'Выкуплен',cancel:'Отмена',return:'Возврат',returnDefective:'Брак',cancelled:'Отменён',awaiting_packaging:'Ожидает сборки',awaiting_deliver:'Ожидает отгрузки',delivering:'Доставляется',delivered:'Доставлен'}
 const O=feedO.map(x=>({at:stamp(x.created_at),sku:x.offer_id,id:x.posting_number,m:'Ozon',name:x.name,sch:String(x.scheme||'—').toUpperCase(),wh:x.warehouse,w:/fbs/i.test(x.scheme)?lookup(A,'o',x.warehouse):'',qty:x.qty,status:x.status==='created'&&detail?.status?detail.status:status[x.status]||x.status||'Неизвестен'}))
 const indexed=new Map(O.map(x=>[JSON.stringify([x.id,x.sku]),x]))
 for(const row of extra){
  const info=row.info
  const w=state.W.find(x=>x.o===String(info.warehouseId))?.id
  for(const p of info.products||[]){
   const k=JSON.stringify([row.id,p.offer]),prev=indexed.get(k)
   if(prev&&['delivered','cancelled','Отменён','Доставлен'].includes(prev.status))continue
   const entry={id:row.id,m:'Ozon',sku:p.offer,qty:p.qty,name:p.name,at:stamp(row.created_at),wh:info.warehouse,w:w||lookup(A,'o',info.warehouse),sch:'FBS',status:(status[info.status]||info.status)+' · '+stamp(row.observed_at)}
   if(prev)Object.assign(prev,entry)
   else {O.push(entry);indexed.set(k,entry)}
  }
 }
 for(const x of orders.items){
 const k=String(x.chrtId),p=byCh.get(k),q=raw.get(k)
 const detail=details.get(x.srid)
 const mapped=detail&&state.W.find(y=>y.b===detail.warehouseId)?.id
 O.push({at:stamp(x.createdAt),sku:p?.sku||q?.wb||'WB '+k,name:p?.name||q?.name||'Нет связи',id:x.srid,m:'WB',qty:1,sch:x.isMp?'FBS':'FBO',w:x.isMp?mapped||lookup(B,'b',x.warehouseName):'',wh:x.warehouseName,status:x.status==='created'&&detail?.status?detail.status:status[x.status]||x.status||'Неизвестен'})
 }
 return {...state,version,A,B,P,O,warnings,categories:[...new Set([...ORDER.licio,...P.map(x=>x.cat)])],sync:'WB · '+(orders.at||'нет данных')+'. Ozon · последняя запись аналитики, свежесть не подтверждена. Период до 30 дней.'}
}
router.get('/data',async(req,res,next)=>{try{res.json(await data())}catch(e){next(e)}})
router.post('/save',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 try{
 const d=await data()
 const conflict=()=>res.status(409).json({error:'Данные изменились, обновите страницу'})
 if(req.body.version!==d.version)return conflict()
 try{apply(d,req.body.a,stamp(new Date()),randomUUID())}catch(e){return res.status(400).json({error:e.message})}
 const {W,E,rules}=d
 const saved=await query('UPDATE licio_stock_pilot SET version=version+1,state=$1::jsonb WHERE id=1 AND version=$2 RETURNING version',[JSON.stringify({W,E,rules}),d.version])
 if(!saved.length)return conflict()
 res.json({...d,version:saved[0].version})
 }catch(e){next(e)}
})
module.exports=router
