const {getPool, query} = require('../db');
const {listCabinets} = require('../config/cabinets');
const ensureFinTables = () => require('../collectors/ads/sheetSync').ensureFinTables();
const buckets = new Set(['sale','return','commission','acquiring','logistics','storage','promo','other','ads','adjustment']);
const validDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const supported = cabinet => listCabinets().some(c => c.id === cabinet && c.family === 'defly' && c.connected);

function validate({cabinet,from,to,rows,file}) {
  if (!supported(cabinet) || !validDate(from) || !validDate(to) || from > to || Date.parse(to)-Date.parse(from)>366*86400000 || !Array.isArray(rows) || !rows.length || rows.length>150000) throw Error('Выберите автомобильный кабинет и полный отчёт за период до года');
  const unique = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 8) throw Error('Неверная структура отчёта');
    const [date,sku,offer,name,bucket,amount,qty,taxBase] = row;
    if (!validDate(date) || date<from || date>to || typeof sku!=='string' || (sku && !/^\d{1,20}$/.test(sku)) || typeof offer!=='string' || offer.length>128 || typeof name!=='string' || !name || name.length>160 || !buckets.has(bucket) || ![amount,qty,taxBase].every(v=>Number.isFinite(v)&&Math.abs(v)<1e12)) throw Error('Проверьте даты, артикулы, количества и суммы отчёта');
    const key=JSON.stringify(row.slice(0,5));
    if(unique.has(key))throw Error('Повтор агрегированной строки отчёта');
    unique.set(key,row);
  }
  return {cabinet,from,to,rows:[...unique.values()],file:String(file||'Отчёт').split(/[\\/]/).at(-1).slice(0,255)};
}

async function existingDays(cabinet,from,to) {
  await ensureFinTables();
  const manual = await query('SELECT date::text AS date FROM finance_report_day WHERE cabinet=$1 AND date BETWEEN $2 AND $3',[cabinet,from,to]);
  let automatic;
  if (cabinet.endsWith('_wb')) {
    const sources=await require('./wbBridge').forCabinet(cabinet).readMeta();
    const ranges=require('./wbHistory').mergeCoverage(sources.find(r=>r.kind==='finance')?.meta,sources.find(r=>r.kind==='finance_archive')?.meta);
    automatic=[];
    for(let d=Date.parse(from);d<=Date.parse(to);d+=86400000){const date=new Date(d).toISOString().slice(0,10);if(ranges.some(([a,b])=>a<=date&&date<=b))automatic.push({date});}
  } else automatic=await query('SELECT DISTINCT date::text AS date FROM finance_daily WHERE cabinet=$1 AND date BETWEEN $2 AND $3',[cabinet,from,to]);
  return {manual:new Set(manual.map(r=>r.date)),automatic:new Set(automatic.map(r=>r.date))};
}

async function preview(input) {
  const report=validate(input), days=await existingDays(report.cabinet,report.from,report.to);
  const byDay=new Map();
  for (const r of report.rows) byDay.set(r[0],(byDay.get(r[0])||0)+1);
  const missing=[...byDay.keys()].filter(d=>!days.manual.has(d)&&!days.automatic.has(d)).sort();
  return {from:report.from,to:report.to,days:byDay.size,automatic:[...byDay.keys()].filter(d=>days.automatic.has(d)).length,manual:[...byDay.keys()].filter(d=>days.manual.has(d)&&!days.automatic.has(d)).length,missing,rows:missing.reduce((n,d)=>n+byDay.get(d),0)};
}

async function save(input) {
  const report=validate(input), {cabinet,from,to,rows,file}=report;
  const days=await existingDays(cabinet,from,to);
  const grouped=new Map();
  for(const row of rows){if(!grouped.has(row[0]))grouped.set(row[0],[]);grouped.get(row[0]).push(row);}
  const client=await getPool().connect();let saved=0,acceptedDays=0;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['manual-finance:'+cabinet]);
    for(const [date,items] of [...grouped].sort(([a],[b])=>a.localeCompare(b))) {
      if(days.automatic.has(date))continue;
      const marker=await client.query('INSERT INTO finance_report_day(cabinet,date,source_file,incoming_rows) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING date',[cabinet,date,file,items.length]);
      if(!marker.rowCount)continue;
      for(let offset=0;offset<items.length;offset+=1000) {
        const values=items.slice(offset,offset+1000).map(([date,sku,offer,name,bucket,amount,qty,tax_base])=>({cabinet,date,sku,offer,name,bucket,amount,qty,tax_base}));
        const result=await client.query(`INSERT INTO finance_report_daily(cabinet,date,sku,offer,name,bucket,amount,qty,tax_base) SELECT cabinet,date,sku,offer,name,bucket,amount,qty,tax_base FROM jsonb_populate_recordset(NULL::finance_report_daily,$1::jsonb)`,[JSON.stringify(values)]);
        saved+=result.rowCount;
      }
      acceptedDays++;
    }
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  if(saved)require('./dataVersion').bump();
  return {saved,acceptedDays,skippedDays:grouped.size-acceptedDays};
}
async function wbManual(cabinet,from,to) {
  await ensureFinTables();
  return query(`SELECT date::text,sku,offer,name,bucket,amount,qty,tax_base FROM finance_report_daily WHERE cabinet=$1 AND ($2::date IS NULL OR date >= $2) AND ($3::date IS NULL OR date <= $3) ORDER BY date,sku`,[cabinet,from||null,to||null]);
}
module.exports={preview,save,wbManual,validate};
