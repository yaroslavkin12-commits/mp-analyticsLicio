/*
 * Добавляется отдельным файлом в действующий проект LICIO Ozon.
 * Использует его Seller API и не меняет триггеры других кабинетов.
 * LICIO_FBS_SYNC_SECRET — отдельный ключ сборщика из «Контроля FBS» в Defly.
 */
const LICIO_FBS_START_ = '2026-11-01';
const LICIO_FBS_URL_ = 'https://defly-analytics.ru/api/licio-fbs/ingest';

function licioFbsCabinet_() {
  const cab = getCabinets_().find(function (c) { return c.id === 'licio'; });
  if (!cab || !sellerHeaders_(cab)) throw new Error('В проекте отсутствует подключение LICIO Seller API');
  return cab;
}
function licioFbsApi_(cab, path, body) {
  return fetchJson_('https://api-seller.ozon.ru' + path, {
    method:'post', contentType:'application/json', headers:sellerHeaders_(cab), payload:JSON.stringify(body)
  }, 'Контроль FBS: ' + path);
}
function licioFbsPostings_(cab, since, to, filter) {
  const result = {};
  let cursor = '';
  for (let page = 0; page < 150; page++) {
    const data = licioFbsApi_(cab,'/v4/posting/fbs/list',{
      filter:Object.assign({since:since,to:to},filter || {}), cursor:cursor, limit:100, with:{analytics_data:true,financial_data:true}
    });
    const envelope = data.result || data;
    if (!Array.isArray(envelope.postings)) throw new Error('В ответе Ozon нет списка отправлений');
    envelope.postings.forEach(function (p) {
      const scheme = String(p.delivery_schema || '').toUpperCase();
      if (!p.posting_number || (scheme ? scheme !== 'FBS' : p.tpl_integration_type && p.tpl_integration_type !== 'ozon')) return;
      result[String(p.posting_number)] = p;
    });
    if (envelope.has_next === false || (!envelope.cursor && envelope.postings.length < 100 && envelope.has_next !== true)) return Object.values(result);
    if (!envelope.cursor || envelope.cursor === cursor) throw new Error('Ozon вернул неполный список отправлений');
    cursor = envelope.cursor;
    Utilities.sleep(170);
  }
  throw new Error('Превышено число страниц отправлений Ozon');
}
function licioFbsNormalizePosting_(p,zones) {
  const a = p.analytics_data || {};
  const d = p.delivery_method || {};
  const c = p.cancellation || {};
  const parties = {seller:'seller','продавец':'seller',client:'buyer',customer:'buyer',buyer:'buyer','клиент':'buyer','покупатель':'buyer',ozon:'ozon','озон':'ozon'};
  const party = [c.cancellation_type,c.cancellation_initiator].map(function(value) {
    return parties[String(value || '').trim().toLowerCase()];
  }).find(Boolean);
  const warehouseId = String(d.warehouse_id || a.warehouse_id || '');
  const deadline = p.shipment_date_without_delay || null;
  const step = deadline && Array.isArray(p.tariffication_steps) && p.tariffication_steps.find(function (item) {
    return Date.parse(item.tariff_deadline_at) === Date.parse(deadline);
  });
  const rate = step && step.tariff_rate != null && step.tariff_rate !== '' ? Number(step.tariff_rate) : null;
  return {
    id:String(p.posting_number), order:String(p.order_number || ''),
    createdAt:p.created_at || p.in_process_at,
    status:p.status, substatus:p.substatus,
    deadline:deadline,
    onTimeTariffRate:Number.isFinite(rate) && rate >= 0 && (rate === 0 || step.tariff_type === 'extra_charge') ? rate : null,
    handedAt:p.fact_delivery_date || null,
    cancelReason:String(c.cancel_reason || ''),
    cancelParty:p.status === 'cancelled' ? party || 'unknown' : '',
    warehouse:d.warehouse || a.warehouse || a.warehouse_name || '',
    warehouseId:warehouseId, zone:(zones || {})[warehouseId] || '',
    delivery:d.name || '', deliveryId:String(d.id || ''),
    products:(p.products || []).map(function (item, i) {
      const price = postingPrice_(p,item,i);
      const qty = Number(item.quantity);
      return {offer:String(item.offer_id || ''), sku:String(item.sku || ''), name:item.name || '',
        qty:Number.isInteger(qty) && qty > 0 ? qty : null,
        valueCents:price !== '' && Number.isInteger(qty) && qty > 0 ? Math.round(price*qty*100) : null};
    })
  };
}
function licioFbsCostCandidate_(name) {
  if (typeof name !== 'string') return false;
  return /отгруз|штраф|просроч|отмен|операционн.{0,12}ошиб|сторно|пересч[её]т/i.test(name) ||
    /^(?:DefectFine(?:Complaint|Errors|ShipmentDelayRate)|PenaltyFeeShipmentTimeExceeded)$/i.test(name);
}
function licioFbsAccruals_(cab, day, types) {
  let cursor = '';
  const out = {};
  for (let page = 0; page < 100; page++) {
    const data = licioFbsApi_(cab,'/v1/finance/accrual/by-day',{date:day,last_id:cursor});
    const envelope = data.result || data;
    const records = envelope.accruals || envelope.items || envelope.operations;
    if (!Array.isArray(records)) throw new Error('В ответе Ozon нет списка начислений');
    records.forEach(function (rec) {
      const parent = rec.posting || {};
      const originalId = String(rec.accrual_id || '');
      // Проверено по живому журналу LICIO: номер отправления приходит
      // в unit_number, а в posting есть схема и товары.
      const unit = String(rec.unit_number || '');
      const postingId = String(parent.posting_number || rec.posting_number ||
        (/^\d+-\d+-\d+$/.test(unit) ? unit : ''));
      const scheme = String(parent.delivery_schema || '').toUpperCase();
      if (scheme && scheme !== 'FBS') return;
      const walk = function (node, path, sku) {
        if (!node || typeof node !== 'object') return false;
        if (Array.isArray(node)) {
          return node.map(function (item,i) { return walk(item,path+'.'+i,sku); }).some(Boolean);
        }
        const itemSku = String(node.sku || sku || '');
        const typeId = node.type_id == null ? '' : String(node.type_id);
        const name = types[typeId] || node.name || node.type_name || node.title || node.accrued_category || '';
        const sub = Object.keys(node).filter(function(k) { return k !== 'total_amount'; })
          .map(function (k) { return walk(node[k],path+'.'+k,itemSku); }).some(Boolean);
        const amount = finAmount_(node);
        if (!sub && amount !== null && licioFbsCostCandidate_(name) && (scheme || postingId || typeId==='139')) {
          if (!originalId) throw new Error('У операции FBS нет accrual_id');
          const id = originalId + path;
          out[id] = {id:id, originalId:originalId, postingId:postingId, scheme:scheme, sku:itemSku,
            typeId:typeId, name:name, cents:Math.round(amount*100)};
        }
        return sub || (amount !== null && (typeId !== '' || licioFbsCostCandidate_(name)));
      };
      walk(rec,'','');
    });
    if (!envelope.last_id) return Object.values(out);
    if (envelope.last_id === cursor) throw new Error('Ozon вернул неполный список начислений');
    cursor = envelope.last_id;
    Utilities.sleep(150);
  }
  throw new Error('Превышено число страниц начислений Ozon');
}
function licioFbsSend_(stream, day, rows, extra) {
  const config = PropertiesService.getScriptProperties();
  const secret = config.getProperty('LICIO_FBS_SYNC_SECRET');
  if (!secret || secret.length < 32) throw new Error('Не настроен LICIO_FBS_SYNC_SECRET');
  const ts = String(Date.now());
  const body = JSON.stringify(Object.assign({cabinet:'licio',stream:stream,day:day,at:new Date().toISOString(),rows:rows},extra || {}));
  const headers = /^fbs_[a-f0-9]{64}$/.test(secret) ? {'X-Licio-Fbs-Key':secret} :
    {'X-Sync-Timestamp':ts,'X-Sync-Signature':hex_(Utilities.computeHmacSha256Signature(ts+'.'+body,secret,Utilities.Charset.UTF_8))};
  const response = UrlFetchApp.fetch(LICIO_FBS_URL_,{
    method:'post',contentType:'application/json; charset=utf-8',payload:body,muteHttpExceptions:true,
    headers:headers
  });
  if (response.getResponseCode() !== 200) throw new Error('Defly не принял снимок LICIO FBS: HTTP '+response.getResponseCode());
  return JSON.parse(response.getContentText()).data;
}
function licioFbsSafe_(stream, day, work) {
  try { return work(); }
  catch (error) {
    // Ошибка сбора не заменяет последний успешный снимок.
    const msg = String(error.message).split(/\r?\n/)[0].split(/\{/)[0].slice(0,200);
    try { licioFbsSend_(stream,day,[],{error:msg}); } catch (_) {}
    console.error(stream + ' ' + day + ': ' + msg);
    return null;
  }
}
function licioFbsFact_(cab, row, budget) {
  const sent = /^(acceptance_in_progress|driver_pickup|delivered|delivering)$/.test(row.status) ||
    row.status==='cancelled' && row.cancellation?.cancelled_after_ship;
  if (row.fact_delivery_date || !sent || !row.posting_number) return row;
  const cache = CacheService.getScriptCache();
  const key = 'licio-fbs-fact:'+row.posting_number;
  const cached = cache.get(key);
  if (cached) return Object.assign({},row,{fact_delivery_date:cached==='unknown'?null:cached});
  if (!budget.left) return row;
  budget.left--;
  try {
    const response = licioFbsApi_(cab,'/v3/posting/fbs/get',{posting_number:row.posting_number});
    const result = response.result || response;
    const fact = result.fact_delivery_date;
    cache.put(key,fact || 'unknown',fact?21600:900);
    Utilities.sleep(120);
    return Object.assign({},row,{fact_delivery_date:fact});
  } catch(error) {
    if (/429/.test(String(error.message))) budget.left=0;
    return row;
  }
}
function licioFbsNormalizeRows_(cab,rows,limit) {
  const prop = PropertiesService.getScriptProperties().getProperty('LICIO_FBS_WAREHOUSE_ZONES');
  const zones = prop ? JSON.parse(prop) : {};
  const budget = {left:limit};
  return rows.sort(function(a,b) { return String(b.in_process_at||b.created_at).localeCompare(String(a.in_process_at||a.created_at)); })
    .map(function(row) { return licioFbsNormalizePosting_(licioFbsFact_(cab,row,budget),zones); });
}
function licioFbsRange_(cab, day) {
  const since = new Date(day+'T00:00:00+03:00');
  const to = new Date(Math.min(Date.now(),since.getTime()+86400000-1));
  return licioFbsNormalizeRows_(cab,licioFbsPostings_(cab,since.toISOString(),to.toISOString()),40);
}
function licioFbsCancelledDay_(cab, day) {
  const start = new Date(day+'T00:00:00+03:00');
  const now = new Date();
  const end = new Date(Math.min(now.getTime(),start.getTime()+86400000-1));
  const since = new Date(start.getTime()-89*86400000);
  const rows = licioFbsPostings_(cab,since.toISOString(),end.toISOString(),{
    status:'cancelled',last_changed_status_date:{from:start.toISOString(),to:end.toISOString()}
  });
  // Фильтр Ozon по времени смены статуса также возвращает активные и
  // доставленные отправления, поэтому статус проверяем для каждой строки.
  return rows.filter(p=>p.status==='cancelled').map(p=>{
    const row = licioFbsNormalizePosting_(p);
    return {id:row.id,at:start.toISOString(),party:row.cancelParty,reason:row.cancelReason,warehouse:row.warehouse};
  });
}
function syncLicioFbsLive() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(750)) return;
  try {
    const cab = licioFbsCabinet_();
    const props = PropertiesService.getScriptProperties();
    const today = mskDate_(0);
    const lastCancelSync = Number(props.getProperty('LICIO_FBS_CANCELLATIONS_AT') || 0);
    if (Date.now()-lastCancelSync>=20*60000) {
      const reports = [0,1,2].map(mskDate_).filter(day=>day>=LICIO_FBS_START_).map(day=>
        licioFbsSafe_('cancellations',day,()=>licioFbsSend_('cancellations',day,licioFbsCancelledDay_(cab,day))));
      if (reports.every(Boolean)) props.setProperty('LICIO_FBS_CANCELLATIONS_AT',String(Date.now()));
    }
    const archive = props.getProperty('LICIO_FBS_POSTINGS_DAY') || LICIO_FBS_START_;
    const latest = licioFbsSafe_('live','current',function () {
      const since = new Date(mskDate_(45)+'T00:00:00+03:00');
      const recentFrom = new Date(mskDate_(3)+'T00:00:00+03:00').getTime();
      const raw = licioFbsPostings_(cab,since.toISOString(),new Date().toISOString());
      const relevant = raw.filter(function(p) {
        return /^(awaiting_packaging|awaiting_deliver|awaiting_approve|not_accepted|cancelled)$/.test(p.status) ||
          Date.parse(p.created_at||p.in_process_at)>=recentFrom || Date.parse(p.delivering_date)>=recentFrom;
      });
      const rows = licioFbsNormalizeRows_(cab,relevant,28);
      const report = licioFbsSend_('live','current',rows);
      const days = [0,1,2,3].map(mskDate_);
      days.filter(function(day) { return day >= LICIO_FBS_START_; }).forEach(function(day) {
        licioFbsSend_('postings',day,rows.filter(function(row) {
          return Utilities.formatDate(new Date(row.createdAt),'GMT+3','yyyy-MM-dd') === day;
        }));
      });
      return report;
    });
    let archiveDay = archive;
    const backfillStarted = Date.now();
    for (let i=0; i<5 && archiveDay<mskDate_(3) && Date.now()-backfillStarted<85000; i++) {
      const loaded = licioFbsSafe_('postings',archiveDay,function () {
        return licioFbsSend_('postings',archiveDay,licioFbsRange_(cab,archiveDay));
      });
      if (!loaded) break;
      archiveDay = licioFbsNextDay_(archiveDay,today);
      props.setProperty('LICIO_FBS_POSTINGS_DAY',archiveDay);
    }
    const last = Number(props.getProperty('LICIO_FBS_FINANCE_AT') || 0);
    const financeHistory = props.getProperty('LICIO_FBS_FINANCE_DAY') || LICIO_FBS_START_;
    const financeInterval = financeHistory < mskDate_(2) ? 9*60000 : 60*60000;
    if (Date.now() - last >= financeInterval || latest && latest.refreshRequestedAt) {
      props.setProperty('LICIO_FBS_FINANCE_AT',String(Date.now()));
      licioFbsFinance_(cab,props,today);
    }
  } finally { lock.releaseLock(); }
}
function licioFbsNextDay_(day, today) {
  const next = new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
  return next > today ? today : next;
}
function licioFbsFinance_(cab,props,today) {
  const started = Date.now();
  let history = props.getProperty('LICIO_FBS_FINANCE_DAY') || LICIO_FBS_START_;
  const review = props.getProperty('LICIO_FBS_REVIEW_DAY') || LICIO_FBS_START_;
  const types = accrualTypes_(cab);
  const recent = [0,1,2].map(mskDate_);
  const backlog = Array.from({length:8},function(_,i){ return new Date(Date.parse(history)+i*86400000).toISOString().slice(0,10); });
  const days = Array.from(new Set(backlog.concat([review]))).filter(function(d){return recent.indexOf(d)===-1;});
  const completed = [];
  recent.concat(days).filter(function (day) { return day >= LICIO_FBS_START_ && day <= today; }).forEach(function (day) {
    if (Date.now()-started > 160000) return;
    const loaded = licioFbsSafe_('finance',day,function () {
      if (!Object.keys(types).length) throw new Error('Ozon не вернул справочник начислений');
      return licioFbsSend_('finance',day,licioFbsAccruals_(cab,day,types));
    });
    if (loaded) completed.push(day);
    while (completed.indexOf(history)!==-1 && history<today) {
      history = licioFbsNextDay_(history,today);
      props.setProperty('LICIO_FBS_FINANCE_DAY',history);
    }
    if (loaded && day === review) props.setProperty('LICIO_FBS_REVIEW_DAY',day >= mskDate_(3) ? LICIO_FBS_START_ : licioFbsNextDay_(day,today));
  });
  if (recent.every(function(day) { return completed.indexOf(day) !== -1; })) {
    licioFbsSend_('financeRun','current',[]);
  }
  licioFbsSafe_('rating','current',function () {
    const result = licioFbsApi_(cab,'/v1/rating/index/fbs/info',{});
    const data = result.result || result;
    licioFbsSend_('rating','current',[],{
      index:typeof data.index==='number'?data.index*100:null,
      indexFrom:String(data.period_from||'').slice(0,10),indexTo:String(data.period_to||'').slice(0,10)
    });
  });
}
function licioFbsShape_(value, depth) {
  if (depth < 1 || !value || typeof value !== 'object') return typeof value;
  if (Array.isArray(value)) return value.length ? [licioFbsShape_(value[0],depth-1)] : [];
  return Object.keys(value).reduce(function (result, key) {
    result[key] = licioFbsShape_(value[key],depth-1);
    return result;
  },{});
}
function probeLicioFbs() {
  const cab = licioFbsCabinet_();
  const types = accrualTypes_(cab);
  const probe = function (work) {
    try { return work(); }
    catch (error) { return {error:String(error.message).split(/\{|\r?\n/)[0].slice(0,200)}; }
  };
  const names = Object.keys(types).filter(function (id) {
    return licioFbsCostCandidate_(types[id]);
  }).map(function(id) { return [id,types[id]]; });
  const result = {
    postings:probe(function () {
      const rows = licioFbsPostings_(cab,new Date(Date.now()-3*86400000).toISOString(),new Date().toISOString());
      return {count:rows.length, shapes:['awaiting_packaging','awaiting_deliver','delivered','cancelled'].map(function(status) {
        const sample = rows.find(function(p) { return p.status === status; });
        if (!sample) return [status,null];
        const fields = Object.keys(sample).filter(function(k) { return /date|time|ship|cancel|schema|deliver/.test(k); });
        return [status,{fields:fields,hasDeadline:Boolean(sample.shipment_date_without_delay),hasFact:Boolean(sample.fact_delivery_date),
          cancellation:Object.keys(sample.cancellation||{})}];
      })};
    }),
    finance:['2026-11-30',mskDate_(1)].map(function(day) {
      return [day,probe(function() {
        const input = licioFbsApi_(cab,'/v1/finance/accrual/by-day',{date:day,last_id:''});
        const data = input.result || input;
        return licioFbsShape_(data.accruals || data.items || data.operations,3);
      })];
    }),
    rating:probe(function() {
      const result = licioFbsApi_(cab,'/v1/rating/index/fbs/info',{});
      const data = result.result || result;
      return {index:data.index,from:data.period_from,to:data.period_to};
    }),
    types:names
  };
  // Только схема ответа и названия типов. Номера, товары и получатели в журнал не попадают.
  console.log(JSON.stringify(result));
}
function setupLicioFbsControl() {
  licioFbsCabinet_();
  const secret = PropertiesService.getScriptProperties().getProperty('LICIO_FBS_SYNC_SECRET');
  if (!secret || secret.length < 32) throw new Error('Не настроен LICIO_FBS_SYNC_SECRET');
  if (!ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'syncLicioFbsLive'; })) {
    ScriptApp.newTrigger('syncLicioFbsLive').timeBased().everyMinutes(10).create();
  }
  syncLicioFbsLive();
}
