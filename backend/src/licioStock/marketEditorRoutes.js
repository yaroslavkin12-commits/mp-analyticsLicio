'use strict'
const {query,getPool}=require('../db')
const {randomUUID}=require('node:crypto')
const {memo,warehouses,catalog,cards,wb}=require('./source')
const creds=require('./credentials'),transport=require('./transport')
const {inventory,inspect,edited,changed,send}=require('./marketEditor')
const {xlsx,parseXlsx,changesFromGrid}=require('./editorFile')
const {enabled}=require('./sync'),{wbMode,ozonStockPermission}=require('./check')
const table=()=>query("CREATE TABLE IF NOT EXISTS licio_market_editor(id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), state text NOT NULL, revision int NOT NULL DEFAULT 0, rows jsonb NOT NULL, fingerprints jsonb NOT NULL)")
const latest=()=>query("SELECT id,created_at,state,revision,rows FROM licio_market_editor ORDER BY created_at DESC LIMIT 1").then(r=>r[0]||null)
const get=async id=>/^[a-f0-9-]{36}$/i.test(id||'')?(await query("SELECT id,created_at,state,revision,rows,fingerprints FROM licio_market_editor WHERE id=$1",[id]))[0]:null
const pub=r=>r?{id:r.id,created_at:r.created_at,state:r.state,revision:r.revision,rows:r.rows}:null
const bad=(res,e,code=400)=>res.status(code).json({error:e.message||String(e)})
const csrf=(req,res,next)=>{if(!req.is('application/json')||req.get('X-Licio-Stock')!=='1'||req.get('Sec-Fetch-Site')==='cross-site')return res.sendStatus(403);next()}
function filter(rows,q={}){
 const term=typeof q.q==='string'?q.q.trim().toLowerCase():''
 return rows.filter(r=>(!q.market||r.m===q.market)&&(!q.wh||r.wh===q.wh)&&(!term||[r.sku,r.vendor,r.name,r.bar].join(' ').toLowerCase().includes(term)))
}
module.exports=function mount(router,data){
 let reading=false
 router.get('/market-editor',async(req,res,next)=>{try{await table();res.json(req.query.id?pub(await get(req.query.id)):await latest())}catch(e){next(e)}})
 router.post('/market-editor/read',csrf,async(req,res,next)=>{
  if(reading)return bad(res,Error('Чтение уже выполняется'),409)
  reading=true
  let id
  try{
   await table()
   const old=await latest();if(old?.state==='sending')return bad(res,Error('Дождитесь окончания отправки'),409)
   const d=await data()
   const markets=new Set((req.body.warehouses||[]).map(x=>x.m))
   const [oz,cl,oc,wc]=await Promise.all([markets.has('Ozon')?memo('oc',900000,catalog):[],markets.has('WB')?memo('bc',900000,cards):[],creds.get('Ozon'),creds.get('WB')])
   const keys={Ozon:oc,WB:wc},fingerprints={Ozon:creds.fingerprint('Ozon',oc),WB:creds.fingerprint('WB',wc)}
   let rows;try{rows=inventory(d,oz,cl,req.body.warehouses,keys)}catch(e){return bad(res,e)}
   if(!rows.length)return bad(res,Error('Список товаров пуст'))
   id=randomUUID()
   await query("INSERT INTO licio_market_editor(id,state,rows,fingerprints) VALUES($1,'reading',$2::jsonb,$3::jsonb)",[id,JSON.stringify(rows),JSON.stringify(fingerprints)])
   res.status(202).json({id})
   await inspect(rows,transport)
   await query("UPDATE licio_market_editor SET state='ready',rows=$2::jsonb WHERE id=$1",[id,JSON.stringify(rows)])
  }catch(e){if(id)await query("UPDATE licio_market_editor SET state='error' WHERE id=$1",[id]).catch(()=>{});if(!res.headersSent)next(e)}
  finally{reading=false}
 })
 router.get('/market-editor/file',async(req,res,next)=>{
  try{
   await table();const snap=await get(req.query.id)
   if(!snap||snap.state==='reading'||snap.state==='sending')return bad(res,Error('Дождитесь окончания операции'),409)
   const rows=filter(snap.rows,req.query)
   res.set('Content-Disposition','attachment; filename="licio-mp-stocks.xlsx"').type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(xlsx(snap.id,rows))
  }catch(e){next(e)}
 })
 router.post('/market-editor/import',csrf,async(req,res,next)=>{
  try{
   await table();const snap=await get(req.body.id)
   if(!snap||snap.state!=='ready')return bad(res,Error('Сначала считайте актуальные остатки'),409)
   const {file}=req.body;if(typeof file!=='string'||file.length>7*1024*1024)return bad(res,Error('Файл больше 5 МБ'))
   try{const values=parseXlsx(Buffer.from(file,'base64')),changes=changesFromGrid(values,snap.id,snap.rows);edited(snap.rows,changes);return res.json({changes,scope:values.slice(1).map(r=>String(r[1]))})}catch(e){return bad(res,e)}
  }catch(e){next(e)}
 })
 router.post('/market-editor/save',csrf,async(req,res,next)=>{
  try{
   await table();const snap=await get(req.body.id)
   if(!snap||snap.state!=='ready'||snap.revision!==req.body.revision)return bad(res,Error('Снимок изменился, обновите редактор'),409)
   try{edited(snap.rows,req.body.changes)}catch(e){return bad(res,e)}
   for(const r of changed(snap.rows))r.status='Черновик'
   for(const r of snap.rows)if(r.status==='Черновик'&&r.target===r.available)r.status='Считано'
   const [saved]=await query("UPDATE licio_market_editor SET rows=$2::jsonb,revision=revision+1 WHERE id=$1 AND revision=$3 AND state='ready' RETURNING id,created_at,state,revision,rows",[snap.id,JSON.stringify(snap.rows),snap.revision])
   if(!saved)return bad(res,Error('Снимок изменился'),409)
   res.json(saved)
  }catch(e){next(e)}
 })
 router.post('/market-editor/send',csrf,async(req,res,next)=>{
  if(process.env.LICIO_STOCK_WRITE==='0'||process.env.RENDER||req.body.confirmed!==true)return bad(res,Error('Нужно подтверждение ручной отправки'),403)
  let client,snap
  try{
   await table();client=await getPool().connect();await client.query('BEGIN')
   const lock=await client.query('SELECT pg_try_advisory_xact_lock(61729389) AS ok')
   if(!lock.rows[0].ok)return bad(res,Error('Другой обмен уже выполняется'),409)
   snap=await get(req.body.id)
   if(!snap||snap.state!=='ready'||snap.revision!==req.body.revision)return bad(res,Error('Сначала сохраните изменения и обновите снимок'),409)
   const selected=req.body.keys
   if(!Array.isArray(selected)||!selected.length||selected.length>40000||new Set(selected).size!==selected.length)return bad(res,Error('Нет корректных выбранных изменений'))
   const allChanged=changed(snap.rows),map=new Map(allChanged.map(r=>[r.key,r]))
   if(selected.some(k=>!map.has(k)))return bad(res,Error('Изменения не совпадают с сохранённым черновиком'),409)
   const selection=selected.map(k=>map.get(k)),d=await data()
   for(const m of new Set(selection.map(r=>r.m))){
    const c=await creds.get(m)
    if(!c.write||m==='WB'&&wbMode(c.write)!=='write'||creds.fingerprint(m,c)!==snap.fingerprints[m])return bad(res,Error('Ключ записи '+m+' не подтверждён или изменился'),409)
    if(m==='Ozon'){const rights=await ozonStockPermission(c);if(rights.status!=='ok')return bad(res,Error(rights.detail),403)}
   }
   for(const r of selection){
    const w=d.W.find(w=>(r.m==='Ozon'?w.o:w.b)===r.wh),warehouse=(r.m==='Ozon'?d.A:d.B).find(x=>x.id===r.wh)
    if(!warehouse||r.blocked||!(/новосибирск/i.test(warehouse.name)||w&&enabled(d,w.id,r.m)))return bad(res,Error('Запись закрыта: '+r.warehouse),403)
   }
   const [started]=await query("UPDATE licio_market_editor SET state='sending',revision=revision+1 WHERE id=$1 AND revision=$2 AND state='ready' RETURNING revision",[snap.id,snap.revision])
   if(!started)return bad(res,Error('Снимок изменился'),409)
   res.status(202).json({id:snap.id})
   const checkpoint=()=>query("UPDATE licio_market_editor SET rows=$2::jsonb WHERE id=$1",[snap.id,JSON.stringify(snap.rows)])
   await send(selection,transport,checkpoint)
   // Each send consumes a snapshot; read a fresh snapshot before a subsequent send.
   await query("UPDATE licio_market_editor SET state='finished',rows=$2::jsonb WHERE id=$1",[snap.id,JSON.stringify(snap.rows)])
  }catch(e){if(res.headersSent&&snap)await query("UPDATE licio_market_editor SET state='error' WHERE id=$1",[snap.id]).catch(()=>{});else next(e)}
  finally{if(client){await client.query('ROLLBACK').catch(()=>{});client.release()}}
 })
}
module.exports.filter=filter
