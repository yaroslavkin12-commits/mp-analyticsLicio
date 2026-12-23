const {getPool,query}=require('../db');
const {listCabinets}=require('../config/cabinets');
const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
let schema;
function ensureOrderArchive(){
 if(!schema)schema=(async()=>{
  await query(`CREATE TABLE IF NOT EXISTS order_report_daily(cabinet VARCHAR(32) NOT NULL,date DATE NOT NULL,sku BIGINT NOT NULL,offer_id VARCHAR(128),orders_item BIGINT NOT NULL,revenue NUMERIC(18,2) NOT NULL,source_file TEXT NOT NULL,created_at TIMESTAMP NOT NULL DEFAULT NOW(),PRIMARY KEY(cabinet,date,sku))`);
  await query(`CREATE TABLE IF NOT EXISTS order_report_monthly(cabinet VARCHAR(32) NOT NULL,month CHAR(7) NOT NULL,sku BIGINT NOT NULL,orders INT NOT NULL,revenue NUMERIC(18,2) NOT NULL,source_file TEXT NOT NULL,PRIMARY KEY(cabinet,month,sku))`);
  await query(`CREATE OR REPLACE VIEW product_analytics_effective_daily AS
    SELECT id,collected_at,cabinet,platform,date,sku,offer_id,hits_view,hits_view_search,hits_view_pdp,hits_tocart,orders_item,revenue::numeric,position_category FROM product_analytics_daily
    UNION ALL SELECT NULL::bigint,m.created_at,m.cabinet,'ozon'::varchar,m.date,m.sku,m.offer_id,NULL::bigint,NULL::bigint,NULL::bigint,NULL::bigint,m.orders_item,m.revenue,NULL::numeric FROM order_report_daily m
    WHERE NOT EXISTS(SELECT 1 FROM product_analytics_daily a WHERE a.cabinet=m.cabinet AND a.platform='ozon' AND a.date=m.date)`);
  await query(`CREATE OR REPLACE VIEW analytics_monthly_effective AS
    SELECT cabinet,month,sku,revenue::numeric,orders FROM analytics_monthly
    UNION ALL SELECT m.cabinet,m.month,m.sku,m.revenue,m.orders FROM order_report_monthly m
    WHERE NOT EXISTS(SELECT 1 FROM analytics_monthly a WHERE a.cabinet=m.cabinet AND a.month=m.month)`);
 })().catch(e=>{schema=null;throw e;});return schema;
}
function validate(cabinet,rows,kind){
 if(!listCabinets().some(c=>c.id===cabinet&&c.family==='defly'&&c.connected&&c.platform==='ozon')||!Array.isArray(rows)||!rows.length||rows.length>150000||!['day','month'].includes(kind))throw Error('Выберите автомобильный кабинет Ozon и отчёт заказов');
 const seen=new Set();for(const r of rows){
  if(!Array.isArray(r)||r.length!==5||!(kind==='day'?validDate(r[0]):validDate(r[0]+'-01'))||typeof r[1]!=='string'||!/^\d{1,15}$/.test(r[1])||Number(r[1])<=0||typeof r[2]!=='string'||r[2].length>128||!Number.isInteger(r[3])||r[3]<0||r[3]>1e8||!Number.isFinite(r[4])||r[4]<0||r[4]>1e13)throw Error('Проверьте даты, SKU, количество и сумму заказов');
  const key=r[0]+'|'+r[1];if(seen.has(key))throw Error('Повтор даты и SKU');seen.add(key);
 }
}
async function save(cabinet,rows,kind,file,preview=false){
 validate(cabinet,rows,kind);await require('../collectors/ads/sheetSync').ensureFinTables();await ensureOrderArchive();
 const dates=[...new Set(rows.map(r=>r[0]))],source=String(file||'Ozon').split(/[\\/]/).at(-1).slice(0,255);
 const dateColumn=kind==='day'?'date':'month',manualTable=kind==='day'?'order_report_daily':'order_report_monthly',autoTable=kind==='day'?'product_analytics_daily':'analytics_monthly';
 const dateType=kind==='day'?'date':'text';
 const sql=`SELECT DISTINCT ${dateColumn}::text AS d FROM ${autoTable} WHERE cabinet=$1 AND ${dateColumn}=ANY($2::${dateType}[])${kind==='day'?" AND platform='ozon'":''} UNION SELECT DISTINCT ${dateColumn}::text FROM ${manualTable} WHERE cabinet=$1 AND ${dateColumn}=ANY($2::${dateType}[])`;
 const existing=new Set((await query(sql,[cabinet,dates])).map(r=>r.d));const pending=rows.filter(r=>!existing.has(r[0]));
 if(preview)return {rows:pending.length,missing:[...new Set(pending.map(r=>r[0]))].sort(),already:dates.length-new Set(pending.map(r=>r[0])).size};
 const client=await getPool().connect();let saved=0;
 try{await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['order-archive:'+cabinet]);const known=new Set((await client.query(sql,[cabinet,dates])).rows.map(r=>r.d));const accepted=rows.filter(r=>!known.has(r[0]));for(let i=0;i<accepted.length;i+=1000){const items=accepted.slice(i,i+1000).map(([d,sku,offer_id,qty,revenue])=>kind==='day'?{cabinet,date:d,sku,offer_id,orders_item:qty,revenue,source_file:source}:{cabinet,month:d,sku,orders:qty,revenue,source_file:source});const cols=kind==='day'?'cabinet,date,sku,offer_id,orders_item,revenue,source_file':'cabinet,month,sku,orders,revenue,source_file';const result=await client.query(`INSERT INTO ${manualTable} (${cols}) SELECT ${cols} FROM jsonb_populate_recordset(NULL::${manualTable},$1::jsonb) ON CONFLICT DO NOTHING`,[JSON.stringify(items)]);saved+=result.rowCount;}
 await client.query('COMMIT');if(saved)require('./dataVersion').bump();return {saved,accepted:dates.filter(d=>!known.has(d)).length};
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}
async function saveWb(cabinet,rows,from,to,file,preview=false){
  if(!listCabinets().some(c=>c.id===cabinet&&c.family==='defly'&&c.connected&&c.platform==='wb')||!validDate(from)||!validDate(to)||from>to||Date.parse(to)-Date.parse(from)>365*86400000||!Array.isArray(rows)||!rows.length||rows.length>150000)throw Error('Выберите автомобильный кабинет WB и полный CSV-отчёт');
  const bridge=require('./wbBridge'),seen=new Set();
  for(const row of rows){if(!Array.isArray(row)||row.length!==5||!validDate(row[0])||row[0]<from||row[0]>to||typeof row[1]!=='string'||!/^\d{1,15}$/.test(row[1])||Number(row[1])<=0||typeof row[2]!=='string'||row[2].length>128||!Number.isInteger(row[3])||row[3]<0||!Number.isFinite(row[4])||row[4]<0)throw Error('Некорректная строка заказов WB');const id=row[0]+'|'+row[1];if(seen.has(id))throw Error('Повтор даты и SKU');seen.add(id);}
  const metadata=await bridge.forCabinet(cabinet).readMeta(),history=require('./wbHistory');
  const coverage=['orders','orders_archive','orders_report'].reduce((ranges,kind)=>history.mergeCoverage({ranges},metadata.find(r=>r.kind===kind)?.meta),[]);
  const missing=d=>!coverage.some(([a,b])=>a<=d&&d<=b),pending=rows.filter(r=>missing(r[0]));
  if(preview)return {rows:pending.length,missing:[...new Set(pending.map(r=>r[0]))].sort(),already:new Set(rows.filter(r=>!missing(r[0])).map(r=>r[0])).size};
  if(!pending.length)return {saved:0,accepted:0};
  const runId=require('crypto').randomUUID(),collectedAt=new Date().toISOString(),data=pending.map(([date,nmId,offer,quantity,revenue])=>({id:date+'|'+nmId,date,nmId,offer,quantity,revenue})),parts=Math.max(1,Math.ceil(data.length/1000));
  const warning='Из отчёта: '+String(file||'CSV WB').slice(0,200);
  for(let part=0;part<parts;part++)await bridge.ingest({cabinet,kind:'orders_report',runId,collectedAt,from,to,warning,total:data.length,parts,part,rows:data.slice(part*1000,(part+1)*1000)});
  return {saved:data.length,accepted:new Set(data.map(row=>row.date)).size};
}
module.exports={ensureOrderArchive,save,saveWb,validate};
