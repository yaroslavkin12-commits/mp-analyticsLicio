const crypto = require('crypto');
const { query, getPool } = require('../db');
const CABINET = 'defly_wb';
const { isWb } = require('../config/cabinets');
const KINDS = ['catalog', 'orders', 'sales', 'stocks', 'campaigns', 'ads', 'prices', 'funnel', 'finance', 'finance_archive', 'orders_archive', 'orders_report'];
const isFinance = kind => kind === 'finance' || kind === 'finance_archive';
let ready;
function ensure() {
  if (!ready) ready = (async () => {
    await query(`CREATE TABLE IF NOT EXISTS wb_bridge_data (cabinet TEXT NOT NULL, kind TEXT NOT NULL, run_id TEXT NOT NULL, collected_at TIMESTAMPTZ NOT NULL, meta JSONB NOT NULL, rows JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY(cabinet, kind))`);
    await require('./wbHistory').ensureWbHistory(query);
    await query(`CREATE TABLE IF NOT EXISTS wb_bridge_parts (cabinet TEXT NOT NULL, kind TEXT NOT NULL, run_id TEXT NOT NULL, part INT NOT NULL, hash TEXT NOT NULL, meta JSONB NOT NULL, rows JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY(cabinet,kind,run_id,part))`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}
function verify(raw, timestamp, signature, now = Date.now(), secret = process.env.WB_SYNC_SECRET) {
  if (!secret || secret.length < 32) throw Object.assign(new Error('На сервере не настроен WB_SYNC_SECRET (не менее 32 символов)'), { status: 503 });
  if (!raw || !/^\d{13}$/.test(String(timestamp || '')) || Math.abs(now - Number(timestamp)) > 300000 || !/^[a-f0-9]{64}$/i.test(signature || '')) throw Object.assign(new Error('Подпись синхронизации WB недействительна'), { status: 401 });
  const expected = crypto.createHmac('sha256', secret).update(String(timestamp) + '.' + raw.toString('utf8')).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw Object.assign(new Error('Подпись синхронизации WB недействительна'), { status: 401 });
}
function validate(input) {
  const { cabinet, kind, runId, collectedAt, from, to, part, parts, total, rows } = input || {};
  if (!isWb(cabinet) || !KINDS.includes(kind)) throw new Error('Неизвестный кабинет или набор WB');
  if (!/^[\w-]{8,80}$/.test(runId || '') || !Number.isFinite(Date.parse(collectedAt)) || Date.parse(collectedAt) > Date.now() + 300000) throw new Error('Некорректная версия WB');
  if (![part, parts, total].every(Number.isSafeInteger) || parts < 1 || parts > 200 || part < 0 || part >= parts || total < 0 || total > 150000 || !Array.isArray(rows) || rows.length > 1000) throw new Error('Некорректный пакет WB');
  if (['orders', 'sales', 'ads', 'funnel', 'finance', 'finance_archive', 'orders_archive', 'orders_report'].includes(kind) && (![from, to].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d) || from > to)) throw new Error('Некорректный период WB');
  if (rows.some(r => !r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id || r.id.length > 250)) throw new Error('У строки WB отсутствует идентификатор');
  if (isFinance(kind) && rows.some(r => !/^[1-9]\d*$/.test(r.reportId || '') || !/^[1-9]\d*$/.test(r.rrdId || '') || typeof r.reportId !== 'string' || typeof r.rrdId !== 'string' || r.id !== r.reportId + '|' + r.rrdId)) throw new Error('Некорректные точные идентификаторы финансов WB');
  return { meta: { cabinet, kind, runId, collectedAt, from: from || null, to: to || null, parts, total, warning: String(input.warning || '').slice(0, 500) }, part, rows };
}
async function ingest(input, { deferCommit = false } = {}) {
  const { meta, part, rows } = validate(input); await ensure();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [meta.cabinet + ':' + meta.kind]);
    const current = (await client.query('SELECT run_id, collected_at, meta FROM wb_bridge_data WHERE cabinet=$1 AND kind=$2', [meta.cabinet, meta.kind])).rows[0];
    if (current?.run_id === meta.runId) { await client.query('COMMIT'); return { complete: true, duplicate: true }; }
    if (current && Date.parse(current.collected_at) > Date.parse(meta.collectedAt)) throw new Error('Уже получена более новая версия WB');
    const hash = crypto.createHash('sha256').update(JSON.stringify({ meta, rows })).digest('hex');
    const previous = (await client.query('SELECT hash FROM wb_bridge_parts WHERE cabinet=$1 AND kind=$2 AND run_id=$3 AND part=$4', [meta.cabinet, meta.kind, meta.runId, part])).rows[0];
    if (previous && previous.hash !== hash) throw new Error('Повторный пакет WB отличается от первого');
    await client.query(`INSERT INTO wb_bridge_parts(cabinet,kind,run_id,part,hash,meta,rows) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) ON CONFLICT DO NOTHING`, [meta.cabinet, meta.kind, meta.runId, part, hash, JSON.stringify(meta), JSON.stringify(rows)]);
    const received = Number((await client.query('SELECT COUNT(*)::int AS received FROM wb_bridge_parts WHERE cabinet=$1 AND kind=$2 AND run_id=$3', [meta.cabinet, meta.kind, meta.runId])).rows[0].received);
    let complete = false;
    if (received === meta.parts && !deferCommit) {
      await require('./wbHistory').captureWbHistory(client,meta);
      const chunks = (await client.query(isFinance(meta.kind)
        ? 'SELECT part, meta, jsonb_array_length(rows) AS row_count FROM wb_bridge_parts WHERE cabinet=$1 AND kind=$2 AND run_id=$3 ORDER BY part'
        : 'SELECT part, meta, rows FROM wb_bridge_parts WHERE cabinet=$1 AND kind=$2 AND run_id=$3 ORDER BY part', [meta.cabinet, meta.kind, meta.runId])).rows;
      if (chunks.some((c, i) => c.part !== i || JSON.stringify(c.meta) !== JSON.stringify(chunks[0].meta))) throw new Error('Пакеты WB относятся к разным версиям');
      if (isFinance(meta.kind)) {
        // Большой отчёт объединяет Postgres. Все строки не возвращаются в память Node.js.
        const check = (await client.query(`SELECT COUNT(*)::int AS total, COUNT(DISTINCT e.value->>'id')::int AS unique_count
          FROM wb_bridge_parts p CROSS JOIN LATERAL jsonb_array_elements(p.rows) AS e(value)
          WHERE p.cabinet=$1 AND p.kind=$2 AND p.run_id=$3`, [meta.cabinet,meta.kind,meta.runId])).rows[0];
        if(check.total!==meta.total||check.unique_count!==meta.total)throw new Error('Количество или идентификаторы строк WB не совпадают');
        await client.query(`INSERT INTO wb_bridge_data(cabinet,kind,run_id,collected_at,meta,rows)
          SELECT $1,$2,$3,$4,$5::jsonb,COALESCE(jsonb_agg(e.value ORDER BY p.part,e.ordinality) FILTER (WHERE e.value IS NOT NULL),'[]'::jsonb)
          FROM wb_bridge_parts p LEFT JOIN LATERAL jsonb_array_elements(p.rows) WITH ORDINALITY AS e(value,ordinality) ON TRUE
          WHERE p.cabinet=$1 AND p.kind=$2 AND p.run_id=$3
          ON CONFLICT(cabinet,kind) DO UPDATE SET run_id=EXCLUDED.run_id,collected_at=EXCLUDED.collected_at,meta=EXCLUDED.meta,rows=EXCLUDED.rows,updated_at=NOW()`,
          [meta.cabinet,meta.kind,meta.runId,meta.collectedAt,JSON.stringify(meta)]);
      } else {
        const all = chunks.flatMap(c => c.rows);
        if (all.length !== meta.total || new Set(all.map(r => r.id)).size !== all.length) throw new Error('Количество или идентификаторы строк WB не совпадают');
        await client.query(`INSERT INTO wb_bridge_data(cabinet,kind,run_id,collected_at,meta,rows) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb) ON CONFLICT(cabinet,kind) DO UPDATE SET run_id=EXCLUDED.run_id,collected_at=EXCLUDED.collected_at,meta=EXCLUDED.meta,rows=EXCLUDED.rows,updated_at=NOW()`, [meta.cabinet, meta.kind, meta.runId, meta.collectedAt, JSON.stringify(meta), JSON.stringify(all)]);
      }
      await require('./wbHistory').accumulateWbHistory(client,meta,current);
      await client.query('DELETE FROM wb_bridge_parts WHERE cabinet=$1 AND kind=$2 AND run_id=$3', [meta.cabinet, meta.kind, meta.runId]);
      complete = true;
    }
    await client.query("DELETE FROM wb_bridge_parts WHERE created_at < NOW() - INTERVAL '1 day'");
    await client.query('COMMIT');
    if (complete) {
      const cache = caches.get(meta.cabinet);
      if (cache) cache.invalidate();
      require('./dataVersion').bump();
    }
    return { complete, received, parts: meta.parts };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
const fields=['id','rrDate','vendorCode','nmId','title','currency','docTypeName','sellerOperName','quantity','retailPriceWithDisc','retailAmount','forPay','acquiringFee','deliveryService','paidStorage','deduction','bonusTypeName','penalty','paidAcceptance','additionalPayment','cashbackAmount','cashbackCommissionChange','paymentSchedule','cashbackDiscount','srid'];
const caches = new Map();
function forCabinet(cabinet = CABINET) {
  if (!isWb(cabinet)) throw new Error('Неизвестный кабинет WB');
  if (!caches.has(cabinet)) caches.set(cabinet, createReader(cabinet));
  return caches.get(cabinet);
}
function createReader(cabinet) {
  let operationsCache, operationsLoading, operationsEpoch=0;
  const selectedKinds=new Map();
  async function read({ excludeFinance = false, kinds = null, from = null, to = null, projection = null } = {}) {
    if(kinds)return readSelected(kinds,from,to,projection);
    await ensure();
    if(!excludeFinance)return query('SELECT kind, meta, rows, updated_at FROM wb_bridge_data WHERE cabinet=$1',[cabinet]);
    if(operationsCache && Date.now()-operationsCache.at<300000)return [...operationsCache.rows];
    if(!operationsLoading){const epoch=operationsEpoch;operationsLoading=query("SELECT kind, meta, rows, updated_at FROM wb_bridge_data WHERE cabinet=$1 AND kind <> 'finance' AND kind <> 'finance_archive'",[cabinet]).then(rows=>{if(epoch===operationsEpoch)operationsCache={at:Date.now(),rows};return rows;}).finally(()=>{operationsLoading=null;});}
    const epoch=operationsEpoch,rows=await operationsLoading;
    if(epoch!==operationsEpoch)return read({excludeFinance:true});
    return [...rows];
  }
  // Сводка не должна скачивать всю рекламную статистику и складские строки WB.
  async function readSelected(kinds,from=null,to=null,projection=null){
   await ensure();
   if(!Array.isArray(kinds)||!kinds.length||kinds.some(k=>!KINDS.includes(k)||isFinance(k)))throw Error('Неизвестный набор WB');
   if((from||to)&&![from,to].every(d=>/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d||'')))throw Error('Некорректный период WB');
   if(projection&&!['aliases','metrics'].includes(projection))throw Error('Неизвестный срез WB');
   const wanted=[...new Set(kinds.includes('orders') ? [...kinds,'orders_archive','orders_report'] : kinds)].sort(),epoch=operationsEpoch;
   const aliases=d=>d&&projection&&['orders','sales'].includes(d.kind)?{...d,rows:d.rows.map(r=>projection==='aliases'?{id:r.id,offer:r.offer,nmId:r.nmId,name:r.name}:Object.fromEntries(['id','offer','nmId','name','date','price','srid','cancelled','warehouseType','type'].map(k=>[k,r[k]])))}:d;
   if(operationsCache&&Date.now()-operationsCache.at<300000)return operationsCache.rows.filter(r=>wanted.includes(r.kind)).map(r=>aliases(r.kind==='ads'&&from?{...r,rows:r.rows.filter(v=>v.date>=from&&v.date<=to)}:r));
   const key=k=>JSON.stringify([k,k==='ads'?from:null,k==='ads'?to:null,['orders','sales'].includes(k)?projection:null]);
   const missing=wanted.filter(k=>{const h=selectedKinds.get(key(k));return !h||h.epoch!==epoch||Date.now()-h.at>=300000;});
   if(missing.length){
    const batch=query(`SELECT kind,meta,updated_at,CASE
      WHEN $5::text='aliases' AND kind IN ('orders','sales') THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.value->'id','offer',a.value->'offer','nmId',a.value->'nmId','name',a.value->'name') ORDER BY a.ordinality) FROM jsonb_array_elements(d.rows) WITH ORDINALITY AS a(value,ordinality)),'[]'::jsonb)
      WHEN $5::text='metrics' AND kind IN ('orders','sales') THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.value->'id','offer',a.value->'offer','nmId',a.value->'nmId','name',a.value->'name','date',a.value->'date','price',a.value->'price','srid',a.value->'srid','cancelled',a.value->'cancelled','warehouseType',a.value->'warehouseType','type',a.value->'type') ORDER BY a.ordinality) FROM jsonb_array_elements(d.rows) WITH ORDINALITY AS a(value,ordinality)),'[]'::jsonb)
      WHEN kind='ads' AND $3::text IS NOT NULL THEN COALESCE((SELECT jsonb_agg(item.value ORDER BY item.ordinality) FROM jsonb_array_elements(d.rows) WITH ORDINALITY AS item(value,ordinality) WHERE item.value->>'date' BETWEEN $3 AND $4),'[]'::jsonb)
      ELSE rows END AS rows FROM wb_bridge_data d WHERE cabinet=$1 AND kind=ANY($2::text[])`,[cabinet,missing,from,to,projection]);
    for(const k of missing){const id=key(k),entry={at:Date.now(),epoch,promise:batch.then(rows=>rows.find(r=>r.kind===k)||null)};selectedKinds.set(id,entry);entry.promise.catch(()=>{if(selectedKinds.get(id)===entry)selectedKinds.delete(id);});}
   }
   const entries=wanted.map(k=>selectedKinds.get(key(k)));
   while(selectedKinds.size>32)selectedKinds.delete(selectedKinds.keys().next().value);
   const rows=(await Promise.all(entries.map(e=>e.promise))).filter(Boolean);
   if(epoch!==operationsEpoch)return readSelected(wanted,from,to,projection);
   return [...rows];
  }
  async function readMeta() { await ensure(); return query('SELECT kind, meta, updated_at FROM wb_bridge_data WHERE cabinet=$1', [cabinet]); }

  let financeCache, financeLoading;
  const financeWindows=new Map();
  async function readApiFinance(options={}) {
    const meta=(await readMeta()).find(r=>r.kind==='finance');
    if(!meta)return null;
    if(options.dateFrom||options.latest){
      const to=options.latest?meta.meta.to:options.dateTo,from=options.latest?new Date(Date.parse(to)-29*86400000).toISOString().slice(0,10):options.dateFrom;
      if(![from,to].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d||'')&&Number.isFinite(Date.parse(d)))||from>to)throw Error('Некорректный период финансов WB');
      const key=JSON.stringify([meta.meta.runId,from,to]),hit=financeWindows.get(key);if(hit)return hit;
      // Возвращаем строки потоком протокола PostgreSQL, без построения одного
      // огромного JSON-массива на стороне базы и повторного разбора этого массива.
      const promise=query(`SELECT jsonb_build_array(${fields.map(k=>"item.value->'"+k+"'").join(',')},jsonb_exists(item.value,'bonusTypeName')) AS payload
        FROM wb_bridge_data d CROSS JOIN LATERAL jsonb_array_elements(d.rows) WITH ORDINALITY AS item(value,ordinality)
        WHERE cabinet=$1 AND kind='finance' AND run_id=$4 AND
          (left(item.value->>'rrDate',10) BETWEEN $2 AND $3
            OR NOT COALESCE(left(item.value->>'rrDate',10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false))
        ORDER BY item.ordinality`,[cabinet,from,to,meta.meta.runId]).then(async rows=>{
          if(!rows.length){const current=(await readMeta()).find(r=>r.kind==='finance');if(!current)return null;if(current.meta.runId!==meta.meta.runId){financeWindows.delete(key);return readApiFinance(options);}}
          return {...meta,rows:rows.map(r=>{const item=Object.fromEntries(fields.map((k,i)=>[k,r.payload[i]]));if(!r.payload[fields.length])delete item.bonusTypeName;return item;})};
        });
      financeWindows.set(key,promise);while(financeWindows.size>12)financeWindows.delete(financeWindows.keys().next().value);
      promise.catch(()=>{if(financeWindows.get(key)===promise)financeWindows.delete(key);});return promise;
    }
    if(financeCache?.meta.runId===meta.meta.runId)return financeCache;
    if(!financeLoading)financeLoading=query("SELECT kind, meta, rows, updated_at FROM wb_bridge_data WHERE cabinet=$1 AND kind='finance'",[cabinet]).then(rows=>financeCache=rows[0]||null).finally(()=>financeLoading=null);
    return financeLoading;
  }
  async function readFinance(options={}) {
    const api=await readApiFinance(options);
    const apiRanges=require('./wbHistory').coverageRanges(api?.meta);
    const archive=(await readMeta()).find(r=>r.kind==='finance_archive');
    const archiveRanges=require('./wbHistory').coverageRanges(archive?.meta);
    const last=[api?.meta.to,archive?.meta.to].filter(Boolean).sort().at(-1);
    const to=options.latest ? (last || new Date().toISOString().slice(0,10)) : options.dateTo;
    const from=options.latest ? new Date(Date.parse(to)-29*86400000).toISOString().slice(0,10) : options.dateFrom;
    const archived=archive ? await query(`SELECT value FROM wb_history_rows WHERE cabinet=$1 AND kind='finance_archive'
      AND ($2::text IS NULL OR left(value->>'rrDate',10)>=$2) AND ($3::text IS NULL OR left(value->>'rrDate',10)<=$3)`,[cabinet,from||null,to||null]) : [];
    const archiveRows=archived.map(r=>r.value).filter(r=>!apiRanges.some(([a,b])=>a<=String(r.rrDate).slice(0,10)&&String(r.rrDate).slice(0,10)<=b));
    const mergedRanges=require('./wbHistory').mergeCoverage(api?.meta,archive?.meta);
    const manual=(await require('./manualFinance').wbManual(cabinet,from,to)).filter(r=>!mergedRanges.some(([a,b])=>a<=r.date&&r.date<=b));
    if(!archive&&!manual.length)return api;
    const days=[...new Set(manual.map(r=>r.date))].sort();
    const ranges=require('./wbHistory').mergeCoverage({ranges:mergedRanges},{ranges:days.map(d=>[d,d])});
    const rows=[...(api?.rows||[]),...archiveRows,...manual.map(r=>({manualLedger:true,date:r.date,sku:r.sku||null,offer:r.offer||null,name:r.name,bucket:r.bucket,amount:Number(r.amount),qty:Number(r.qty),taxBase:Number(r.tax_base)}))];
    return {...api,kind:'finance',meta:{...api?.meta,from:ranges[0]?.[0],to:ranges.at(-1)?.[1],ranges,total:rows.length},rows};
  }
  return { read, readMeta, readFinance, invalidate() { operationsEpoch++; operationsCache = null; } };
}
module.exports = { CABINET, KINDS, verify, validate, ingest, forCabinet, ...forCabinet(), FINANCE_WIRE_FIELDS: fields };
