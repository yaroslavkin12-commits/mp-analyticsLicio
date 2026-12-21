'use strict'
const router=require('express').Router()
const {query,getPool}=require('../db')
const {plan,run}=require('./sync')
const transport=require('./transport')
const creds=require('./credentials')
const {diagnose,wbMode}=require('./check')
const {selectRows,inspect,proposed,errorText}=require('./stockProbe')
const {orderStatus,wbStatus}=require('./orderStatus')
const {request,clearCache}=require('./source')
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
 const warnings=['Пилот. Автоматические резервы ещё не включены. Обмен требует ручной сверки и подтверждения.']
 const safe=async(label,work,fallback=[])=>{try{return await work()}catch(e){warnings.push(label+' недоступно'+(/^HTTP \d+$/.test(e.message)?' ('+e.message+')':''));return fallback}}
 const [A,B,oz,cl,orders,feedO,overrides,extra,details]=await Promise.all([
 safe('Склады Ozon',()=>memo('oa',600000,warehouses)),
 safe('Склады WB',()=>memo('ba',600000,async()=>(await wb('marketplace','/api/v3/warehouses')).filter(w=>!w.isDeleted).map(w=>({id:String(w.id),name:w.name})))),
 safe('Каталог Ozon',()=>memo('oc',900000,catalog)),safe('Карточки WB',()=>memo('bc',900000,cards)),
 safe('Лента WB',()=>memo('feed',Math.max(65000,Number(process.env.LICIO_FEED_INTERVAL_MS)||90000),feed),{items:[]}),
 safe('Лента Ozon',()=>query("SELECT posting_number,offer_id,name,qty,status,warehouse,created_at,updated_at,scheme FROM order_feed WHERE cabinet='licio' AND created_at>=now()-interval '30 days' ORDER BY created_at DESC")),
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
 const O=feedO.map(x=>({at:stamp(x.created_at),sku:x.offer_id,id:x.posting_number,m:'Ozon',name:x.name,sch:String(x.scheme||'—').toUpperCase(),wh:x.warehouse,w:/fbs/i.test(x.scheme)?lookup(A,'o',x.warehouse):'',qty:x.qty,status:orderStatus(x.status),statusRaw:x.status,statusAt:x.updated_at?stamp(x.updated_at):''}))
 const indexed=new Map(O.map(x=>[JSON.stringify([x.id,x.sku]),x]))
 for(const row of extra){
  const info=row.info
  const w=state.W.find(x=>x.o===String(info.warehouseId))?.id
  for(const p of info.products||[]){
   const k=JSON.stringify([row.id,p.offer]),prev=indexed.get(k)
   if(prev&&['delivered','cancelled','Отменён','Доставлен'].includes(prev.status))continue
   const entry={id:row.id,m:'Ozon',sku:p.offer,qty:p.qty,name:p.name,at:stamp(row.created_at),wh:info.warehouse,w:w||lookup(A,'o',info.warehouse),sch:'FBS',status:orderStatus(info.status),statusRaw:info.status,statusAt:stamp(row.observed_at)}
   if(prev)Object.assign(prev,entry)
   else {O.push(entry);indexed.set(k,entry)}
  }
 }
 for(const x of orders.items){
 const k=String(x.chrtId),p=byCh.get(k),q=raw.get(k)
 const detail=details.get(x.srid)
 const mapped=detail&&state.W.find(y=>y.b===detail.warehouseId)?.id
 const warehouse=B.find(y=>y.id===detail?.warehouseId)?.name||x.warehouseName
 const direct=x.isMp&&x.status==='created'&&detail
 O.push({at:stamp(x.createdAt),sku:p?.sku||q?.wb||'WB '+k,name:p?.name||q?.name||'Нет связи',id:x.srid,m:'WB',qty:1,sch:x.isMp?'FBS':'FBO',w:x.isMp?mapped||lookup(B,'b',warehouse):'',wh:warehouse,status:direct?wbStatus(detail.supplierStatus,detail.wbStatus):orderStatus(x.status),statusRaw:direct?detail.status:x.status,statusAt:direct?detail.at:x.updatedAt?stamp(x.updatedAt):''})
 }
 // FBS assembly orders are an independent source. Keep them visible when analytics is rate-limited.
 const wbIds=new Set(O.filter(x=>x.m==='WB').map(x=>String(x.id)))
 for(const [id,d] of details){
  if(wbIds.has(String(id))||!d.createdAt)continue
  const p=byCh.get(String(d.chrtId)),q=raw.get(String(d.chrtId)),warehouse=B.find(y=>y.id===d.warehouseId)?.name||''
  O.push({at:stamp(d.createdAt),sku:p?.sku||q?.wb||d.article||'WB '+d.chrtId,name:p?.name||q?.name||'Нет связи',id,m:'WB',qty:1,sch:'FBS',w:state.W.find(y=>y.b===d.warehouseId)?.id||'',wh:warehouse,status:wbStatus(d.supplierStatus,d.wbStatus),statusRaw:d.status,statusAt:d.at})
 }
 const latestO=feedO.reduce((max,x)=>Math.max(max,new Date(x.updated_at||x.created_at).getTime()||0),0)
 const latestFbs=extra.reduce((max,x)=>Math.max(max,new Date(x.observed_at).getTime()||0),0)
 const [oc,wc]=await Promise.all([safe('Ключ Ozon',()=>creds.get('Ozon'),{}),safe('Токен WB',()=>creds.get('WB'),{})])
 return {...state,version,A,B,P,O,warnings,credentialForm:creds.available(),writeReady:process.env.LICIO_STOCK_WRITE!=='0'&&!process.env.RENDER&&!!(oc.write||wc.write),writeKeys:{Ozon:!!oc.write,WB:!!wc.write},connected:{Ozon:!!(oc.clientId&&oc.read),WB:!!wc.read},categories:[...new Set([...ORDER.licio,...P.map(x=>x.cat)])],sync:'WB · '+(orders.at?'лента '+orders.at:details.size?'FBS получены напрямую; лента FBO недоступна':'нет данных')+'. Ozon · записи аналитики: '+(latestO?stamp(latestO):'нет данных')+'; последнее наблюдение FBS: '+(latestFbs?stamp(latestFbs):'нет данных')+'. Период до 30 дней.'}
}
const initChecks=()=>query("CREATE TABLE IF NOT EXISTS licio_stock_api_checks(platform text PRIMARY KEY, fingerprint text NOT NULL, result jsonb NOT NULL)")
async function savedChecks(){
 if(!creds.available())return {}
 await initChecks()
 const rows=await query("SELECT platform,fingerprint,result FROM licio_stock_api_checks")
 const result={}
 for(const r of rows)if(['Ozon','WB'].includes(r.platform)&&r.fingerprint===creds.fingerprint(r.platform,await creds.get(r.platform)))result[r.platform]=r.result
 return result
}
const checking=new Set()
router.get('/api-check',async(req,res,next)=>{try{res.json(await savedChecks())}catch(e){next(e)}})
router.post('/api-check',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 const {m}=req.body
 if(!['Ozon','WB'].includes(m))return res.status(400).json({error:'Неизвестная площадка'})
 if(checking.has(m))return res.status(409).json({error:'Проверка уже выполняется'})
 checking.add(m)
 try{
  const c=await creds.get(m),fingerprint=creds.fingerprint(m,c)
  // Reuse the same order-feed request as the dashboard, within its rate limit.
  const fp=()=>Promise.race([memo('feed',Math.max(65000,Number(process.env.LICIO_FEED_INTERVAL_MS)||90000),feed),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('timeout')),20000);t.unref()})])
  const result=await diagnose(m,c,request,fp)
  if(fingerprint!==creds.fingerprint(m,await creds.get(m)))return res.status(409).json({error:'Ключи изменились. Повторите проверку.'})
  await initChecks()
  await query("INSERT INTO licio_stock_api_checks(platform,fingerprint,result) VALUES($1,$2,$3::jsonb) ON CONFLICT(platform) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,result=EXCLUDED.result",[m,fingerprint,JSON.stringify(result)])
  res.json(result)
 }catch(e){next(e)}finally{checking.delete(m)}
})
router.post('/connect',async(req,res)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 try{
  const {m}=req.body,{data,save}=await creds.put(m,req.body)
  const client=await getPool().connect()
  try{
   await client.query('BEGIN')
   const lock=await client.query('SELECT pg_try_advisory_xact_lock(61729389) AS ok')
   if(!lock.rows[0].ok){await client.query('ROLLBACK');return res.status(409).json({error:'Дождитесь окончания сверки'})}
   // Never silently switch an existing stock ledger to a different Ozon account.
   const old=await creds.get(m)
   if(m==='Ozon'&&old.clientId&&old.clientId!==data.clientId)throw Error('Client ID отличается от ранее сохранённого')
   if(m==='Ozon'){
    const result=await request('api-seller.ozon.ru','/v2/warehouse/list',{'Client-Id':data.clientId,'Api-Key':data.read},{cursor:'',limit:1})
    if(!Array.isArray(result.warehouses))throw Error('Ozon не вернул склады')
    if(data.write){const probe=await request('api-seller.ozon.ru','/v2/warehouse/list',{'Client-Id':data.clientId,'Api-Key':data.write},{cursor:'',limit:1});if(!Array.isArray(probe.warehouses))throw Error('Ключ записи Ozon не прошёл проверку')}
   }else{
    const result=await request('marketplace-api.wildberries.ru','/api/v3/warehouses',{Authorization:data.read})
    if(!Array.isArray(result))throw Error('WB не вернул склады')
    if(data.write){
     const probe=await request('marketplace-api.wildberries.ru','/api/v3/warehouses',{Authorization:data.write})
     if(!Array.isArray(probe)||!result.length||JSON.stringify(result.map(w=>String(w.id)).sort())!==JSON.stringify(probe.map(w=>String(w.id)).sort()))throw Error('Ключи WB относятся к разным складам')
    }
    const [existing]=await query("SELECT state FROM licio_stock_pilot WHERE id=1")
    if(existing?.state.W.some(w=>!result.some(r=>String(r.id)===w.b)))throw Error('Кабинет не совпадает с текущими складами')
   }
   await save()
   await query('UPDATE licio_stock_pilot SET version=version+1 WHERE id=1')
   clearCache()
   await client.query('COMMIT')
   res.json({ok:true,read:true,write:!!data.write})
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
 }catch(e){res.status(400).json({error:/^HTTP \d+$/.test(e.message)?'API не принял ключ: '+e.message:'Не удалось сохранить ключ. Проверьте права, кабинет и доступность сервера.'})}
})
router.get('/data',async(req,res,next)=>{try{res.json(await data())}catch(e){next(e)}})
router.post('/save',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 try{
 const d=await data()
 const conflict=()=>res.status(409).json({error:'Данные изменились, обновите страницу'})
 if(req.body.version!==d.version)return conflict()
 try{apply(d,req.body.a,stamp(new Date()),randomUUID())}catch(e){return res.status(400).json({error:e.message})}
 const {W,E,rules,exchange}=d
 const saved=await query('UPDATE licio_stock_pilot SET version=version+1,state=$1::jsonb WHERE id=1 AND version=$2 RETURNING version',[JSON.stringify({W,E,rules,exchange}),d.version])
 if(!saved.length)return conflict()
 res.json({...d,version:saved[0].version})
 }catch(e){next(e)}
})
// Preview and send are separate. A server-side advisory lock serializes syncs
// and keeps settings/stock edits from changing the confirmed revision mid-run.
const initRuns=async()=>{
 await query("CREATE TABLE IF NOT EXISTS licio_stock_sync_runs(id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), mode text NOT NULL, finished boolean NOT NULL DEFAULT false, rows jsonb NOT NULL, revision int)")
 await query("ALTER TABLE licio_stock_sync_runs ADD COLUMN IF NOT EXISTS revision int")
}
router.get('/sync-report',async(req,res,next)=>{
 try{await initRuns();const [r]=await query("SELECT id,created_at,mode,finished,rows,revision FROM licio_stock_sync_runs ORDER BY created_at DESC LIMIT 1");res.json(r||null)}catch(e){next(e)}
})
router.post('/sync',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 const write=req.body.mode==='send'
 if(write&&(process.env.LICIO_STOCK_WRITE==='0'||process.env.RENDER||req.body.reconciled!==true))return res.status(403).json({error:'Отправка недоступна до проверки резервов и отключения старого обмена'})
 let client,id
 try{
  await initRuns()
  const d=await data()
  if(d.version!==req.body.version)return res.status(409).json({error:'Остатки изменились, обновите страницу'})
  const rows=plan(d)
  let baseline
  if(write){
   if(!/^[a-f0-9-]{36}$/i.test(req.body.previewId||''))return res.status(400).json({error:'Нужен отчёт сверки'})
   const previous=(await query("SELECT mode,finished,rows,revision FROM licio_stock_sync_runs WHERE id=$1 AND created_at>now()-interval '15 minutes'",[req.body.previewId]))[0]
   const signature=xs=>JSON.stringify(xs.map(({w,m,wh,sku,id,target})=>[w,m,wh,sku,id,target]))
   if(!previous||previous.mode!=='check'||!previous.finished||previous.revision!==d.version||signature(previous.rows)!==signature(rows)||previous.rows.some((r,i)=>(r.status==='Выключен')!==(rows[i].status==='Выключен')))return res.status(409).json({error:'Сначала выполните новую сверку'})
   if(rows.some(r=>r.status!=='Выключен'&&r.status!=='Готов к сверке'))return res.status(409).json({error:'Исправьте ошибки связей и остатков'})
   if(previous.rows.some(r=>!['Выключен','Совпадает','Расхождение'].includes(r.status)))return res.status(409).json({error:'Сначала исправьте ошибки чтения площадок'})
   baseline=new Map(previous.rows.map(r=>[JSON.stringify([r.w,r.m,r.sku]),r.actual]))
   if(rows.some(r=>r.status==='Готов к сверке'&&!d.writeKeys[r.m]))return res.status(400).json({error:'Нет ключа записи для включённой площадки'})
  }
  client=await getPool().connect()
  await client.query('BEGIN')
  const lock=await client.query('SELECT pg_try_advisory_xact_lock(61729389) AS ok')
  if(!lock.rows[0].ok){await client.query('ROLLBACK');client.release();return res.status(409).json({error:'Сверка уже выполняется'})}
  const version=await client.query('SELECT version FROM licio_stock_pilot WHERE id=1 FOR UPDATE')
  if(version.rows[0].version!==d.version){await client.query('ROLLBACK');client.release();return res.status(409).json({error:'Остатки изменились'})}
  id=randomUUID()
  await query("INSERT INTO licio_stock_sync_runs(id,mode,rows,revision) VALUES($1,$2,$3::jsonb,$4)",[id,write?'send':'check',JSON.stringify(rows),d.version])
  res.status(202).json({id})
  try{
   const checkpoint=async rows=>query("UPDATE licio_stock_sync_runs SET rows=$2::jsonb WHERE id=$1",[id,JSON.stringify(rows)])
   await run(rows,transport,{write,baseline,checkpoint})
   await query("UPDATE licio_stock_sync_runs SET finished=true,rows=$2::jsonb WHERE id=$1",[id,JSON.stringify(rows)])
   await client.query('COMMIT')
  }catch(e){await client.query('ROLLBACK').catch(()=>{});console.error('[Licio stocks] sync failed; verify report before retry')}
  finally{client.release()}
 }catch(e){if(client){await client.query('ROLLBACK').catch(()=>{});client.release()}if(!res.headersSent)next(e)}
})
// Isolated manual probe: never turns on the normal stock exchange.
const testTable=()=>query("CREATE TABLE IF NOT EXISTS licio_stock_probe(id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), rows jsonb NOT NULL, fingerprints jsonb NOT NULL)")
router.get('/stock-probe',async(req,res,next)=>{
 try{await testTable();const [r]=await query("SELECT id,created_at,rows FROM licio_stock_probe ORDER BY created_at DESC LIMIT 1");res.json(r||null)}catch(e){next(e)}
})
router.post('/stock-probe',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 try{
  await testTable()
  const [prior]=await query("SELECT rows FROM licio_stock_probe ORDER BY created_at DESC LIMIT 1")
  if(prior?.rows.some(r=>['Тест подтверждён','Тестовая запись начата','Восстановление начато'].includes(r.status)||r.status.startsWith('Результат не подтверждён')||r.status.startsWith('Запись не подтверждена')))return res.status(409).json({error:'Завершите или вручную сверите предыдущий тест перед новой проверкой'})
  const d=await data()
  let rows
  try{rows=selectRows(d,req.body.prefix,req.body.warehouses)}catch(e){return res.status(400).json({error:e.message})}
  const keys={Ozon:await creds.get('Ozon'),WB:await creds.get('WB')}
  await inspect(rows,transport,keys)
  const fingerprints=Object.fromEntries(['Ozon','WB'].map(m=>[m,creds.fingerprint(m,keys[m])]))
  const id=randomUUID()
  const [saved]=await query("INSERT INTO licio_stock_probe(id,rows,fingerprints) VALUES($1,$2::jsonb,$3::jsonb) RETURNING id,created_at,rows",[id,JSON.stringify(rows),JSON.stringify(fingerprints)])
  res.json(saved)
 }catch(e){next(e)}
})
router.post('/stock-probe-action',async(req,res,next)=>{
 if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403)
 const {id,index,action,confirmed}=req.body
 if(process.env.LICIO_STOCK_WRITE==='0'||process.env.RENDER||confirmed!==true||!['reduce','restore'].includes(action)||!Number.isSafeInteger(index)||index<0||!/^[a-f0-9-]{36}$/i.test(id||''))return res.status(400).json({error:'Нужны подтверждение и выбранная строка теста'})
 let client
 try{
  await testTable()
  client=await getPool().connect()
  await client.query('BEGIN')
  const lock=await client.query('SELECT pg_try_advisory_xact_lock(61729389) AS ok')
  if(!lock.rows[0].ok)return res.status(409).json({error:'Дождитесь окончания обмена'})
  const [test]=await query("SELECT id,created_at,rows,fingerprints FROM licio_stock_probe WHERE id=$1 AND id=(SELECT id FROM licio_stock_probe ORDER BY created_at DESC LIMIT 1)",[id])
  const row=test?.rows[index]
  if(!row)return res.status(404).json({error:'Тест не найден'})
  // Explicitly scope this pilot to the user's authorized ZIPHood / Novosibirsk test.
  if(!/^ZIPHood/i.test(row.sku)||!/новосибирск/i.test(row.name))return res.status(403).json({error:'Реальная запись пока разрешена только для ZIPHood на складах Новосибирска'})
  const credential=await creds.get(row.m)
  if(!credential.write||row.m==='WB'&&wbMode(credential.write)!=='write')return res.status(400).json({error:'Ключ записи не подтверждён'})
  if(creds.fingerprint(row.m,credential)!==test.fingerprints[row.m])return res.status(409).json({error:'Ключи изменились. Выполните новую проверку'})
  let target
  try{target=proposed(row,action)}catch(e){return res.status(409).json({error:e.message})}
  if(action==='reduce'&&Date.now()-new Date(test.created_at).getTime()>15*60000)return res.status(409).json({error:'Тест устарел, выполните новую проверку'})
  if(action==='restore'&&Date.now()-Date.parse(row.changedAt)<125000)return res.status(409).json({error:'Подождите минимум 2 минуты после тестовой записи'})
  const actual=(await transport.read([row])).get(String(row.id))
  if(actual!==target.expected)return res.status(409).json({error:'Остаток изменился после проверки. Запись отменена.'})
  // Persist the attempted mutation before sending. If the process crashes, do not replay automatically.
  row.status=action==='reduce'?'Тестовая запись начата':'Восстановление начато'
  row.target=target.target;row.changedAt=new Date().toISOString()
  const save=()=>query("UPDATE licio_stock_probe SET rows=$2::jsonb WHERE id=$1",[id,JSON.stringify(test.rows)])
  await save()
  try{
   const errors=await transport.write([{...row,target:target.target}])
   if(errors.has(String(row.id))){row.status='API отклонил запись'}
   else{
    // One write only; poll readback to allow for delayed application.
    for(const delay of [0,1500,3500,5000]){
     if(delay)await new Promise(resolve=>setTimeout(resolve,delay))
     row.actual=(await transport.read([row])).get(String(row.id))??null
     if(row.actual===target.target)break
    }
    row.status=row.actual===target.target?(action==='reduce'?'Тест подтверждён':'Восстановлено'):'Запись не подтверждена — проверьте кабинет вручную'
   }
  }catch(e){row.status='Результат не подтверждён: '+errorText(e)+' — проверьте кабинет вручную'}
  await save()
  res.json({id,created_at:test.created_at,rows:test.rows})
 }catch(e){if(!res.headersSent)next(e)}
 finally{if(client){await client.query('ROLLBACK').catch(()=>{});client.release()}}
})
require('./marketEditorRoutes')(router,data)
module.exports=router

