/*
 * Добавляется отдельным файлом в действующий проект LICIO Ozon.
 * Использует его Seller API и не меняет триггеры других кабинетов.
 * LICIO_FBS_SYNC_SECRET — отдельный секрет отправки в Defly, минимум 32 символа.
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
function licioFbsPostings_(cab, since, to) {
  const result = {};
  let cursor = '';
  for (let page = 0; page < 150; page++) {
    const data = licioFbsApi_(cab,'/v4/posting/fbs/list',{
      filter:{since:since,to:to}, cursor:cursor, limit:100, with:{analytics_data:true,financial_data:true}
    });
    const envelope = data.result || data;
    if (!Array.isArray(envelope.postings)) throw new Error('В ответе Ozon нет списка отправлений');
    envelope.postings.forEach(function (p) {
      if (!p.posting_number || p.tpl_integration_type && p.tpl_integration_type !== 'ozon') return;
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
  const party = String(c.cancellation_initiator || '').toLowerCase();
  const parties = {seller:'seller',client:'buyer',customer:'buyer',buyer:'buyer',ozon:'ozon'};
  const warehouseId = String(d.warehouse_id || a.warehouse_id || '');
  return {
    id:String(p.posting_number), order:String(p.order_number || ''),
    createdAt:p.created_at || p.in_process_at,
    status:p.status, substatus:p.substatus,
    deadline:p.shipment_date_without_delay || null,
    handedAt:p.fact_delivery_date || null,
    cancelReason:String(c.cancel_reason || ''),
    cancelParty:p.status === 'cancelled' ? parties[party] || 'unknown' : '',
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
      if ((scheme && scheme !== 'FBS') || (!scheme && !postingId)) return;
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
        if (!sub && amount !== null && licioFbsCostCandidate_(name)) {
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
  const signature = hex_(Utilities.computeHmacSha256Signature(ts+'.'+body,secret,Utilities.Charset.UTF_8));
  const response = UrlFetchApp.fetch(LICIO_FBS_URL_,{
    method:'post',contentType:'application/json; charset=utf-8',payload:body,muteHttpExceptions:true,
    headers:{'X-Sync-Timestamp':ts,'X-Sync-Signature':signature}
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
function licioFbsNormalizeRows_(rows) {
  const prop = PropertiesService.getScriptProperties().getProperty('LICIO_FBS_WAREHOUSE_ZONES');
  const zones = prop ? JSON.parse(prop) : {};
  return rows.map(function(row) { return licioFbsNormalizePosting_(row,zones); });
}
function licioFbsRange_(cab, day) {
  const since = new Date(day+'T00:00:00+03:00');
  const to = new Date(Math.min(Date.now(),since.getTime()+86400000-1));
  return licioFbsNormalizeRows_(licioFbsPostings_(cab,since.toISOString(),to.toISOString()));
}
function syncLicioFbsLive() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(750)) return;
  try {
    const cab = licioFbsCabinet_();
    const props = PropertiesService.getScriptProperties();
    const today = mskDate_(0);
    const archive = props.getProperty('LICIO_FBS_POSTINGS_DAY') || LICIO_FBS_START_;
    const latest = licioFbsSafe_('live','current',function () {
      const since = new Date(mskDate_(3)+'T00:00:00+03:00');
      const rows = licioFbsNormalizeRows_(licioFbsPostings_(cab,since.toISOString(),new Date().toISOString()));
      const report = licioFbsSend_('live','current',rows);
      const days = [0,1,2,3].map(mskDate_);
      days.filter(function(day) { return day >= LICIO_FBS_START_; }).forEach(function(day) {
        licioFbsSend_('postings',day,rows.filter(function(row) {
          return Utilities.formatDate(new Date(row.createdAt),'GMT+3','yyyy-MM-dd') === day;
        }));
      });
      return report;
    });
    if (archive < mskDate_(3)) {
      const loaded = licioFbsSafe_('postings',archive,function () {
        return licioFbsSend_('postings',archive,licioFbsRange_(cab,archive));
      });
      if (loaded) props.setProperty('LICIO_FBS_POSTINGS_DAY',licioFbsNextDay_(archive,today));
    }
    const last = Number(props.getProperty('LICIO_FBS_FINANCE_AT') || 0);
    if (Date.now() - last >= 60*60000 || latest && latest.refreshRequestedAt) {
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
  const backlog = Array.from({length:4},function(_,i){ return new Date(Date.parse(history)+i*86400000).toISOString().slice(0,10); });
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
    // Пока нет подтверждённого поля процента LICIO. В пробе оставляем только схему.
    licioFbsSend_('rating','current',[],{index:null});
    console.log('Ключи ответа Ozon по индексу: '+JSON.stringify(licioFbsShape_(result,3)));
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
        return [status,licioFbsShape_(rows.find(function(p) { return p.status === status; }),4)];
      })};
    }),
    finance:['2026-11-30',mskDate_(1)].map(function(day) {
      return [day,probe(function() {
        const input = licioFbsApi_(cab,'/v1/finance/accrual/by-day',{date:day,last_id:''});
        const data = input.result || input;
        return licioFbsShape_(data.accruals || data.items || data.operations,6);
      })];
    }),
    rating:probe(function() { return licioFbsShape_(licioFbsApi_(cab,'/v1/rating/index/fbs/info',{}),4); }),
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
