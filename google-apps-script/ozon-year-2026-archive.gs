// Разовая история 2026 года. Отдельные вкладки не обрезаются обычным сбором.
// Каждый законченный диапазон записывается до сохранения позиции продолжения.
function year2026Cabinet_() {
  const cabinets = getCabinets_().filter(c => c.id !== 'licio' && sellerHeaders_(c));
  if (cabinets.length !== 1) throw Error('Для архива нужен один автомобильный кабинет в проекте');
  return cabinets[0];
}
function year2026NextDate_(date, days) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}
function year2026Schedule_(handler, minutes) {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === handler).forEach(t => ScriptApp.deleteTrigger(t));
  if (minutes) ScriptApp.newTrigger(handler).timeBased().after(minutes * 60000).create();
}
function year2026Append_(name, headers, rows) {
  if (!rows.length) return;
  const sh = getSheet_(name), width = headers.length;
  if (!sh.getLastRow()) {
    if (sh.getMaxColumns() > width) sh.deleteColumns(width + 1, sh.getMaxColumns() - width);
    sh.getRange(1, 1, 1, width).setValues([headers]);
  }
  const start = sh.getLastRow() + 1, extra = start + rows.length - 1 - sh.getMaxRows();
  if (extra > 0) sh.insertRowsAfter(sh.getMaxRows(), extra);
  const range = sh.getRange(start, 1, rows.length, width);
  range.setNumberFormat('@');
  range.setValues(rows.map(row => row.map(value => value == null ? '' : String(value))));
}
function backfill2026Finance() {
  const handler = 'backfill2026Finance', key = 'HISTORY_2026_FINANCE';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { year2026Schedule_(handler, 5); return; }
  try {
    const cab = year2026Cabinet_(), props = PropertiesService.getScriptProperties();
    const state = JSON.parse(props.getProperty(key) || '{}');
    state.from = state.from || '2026-01-01';
    state.to = state.to || [mskDate_(1),'2026-12-31'].sort()[0];
    if (state.from > state.to) { year2026Schedule_(handler, 0); Logger.log('Архив начислений завершён: ' + JSON.stringify(state)); return; }
    year2026Schedule_(handler, 180);
    const dates = [];
    for (let d=state.from; d <= state.to && dates.length < 7; d=year2026NextDate_(d,1)) dates.push(d);
    const agg = {}, done = {};
    collectFinance_(cab, dates, agg, Date.now(), done);
    const completed = [];
    for (const date of dates) { if (!done[date]) break; completed.push(date); }
    if (!completed.length) { Logger.log(cab.id+' начисления '+state.from+': дата не завершена, продолжение через 3 часа'); return; }
    const datesSet = new Set(completed);
    const rows = Object.values(agg).filter(row => datesSet.has(row[1]));
    year2026Append_('FinanceHistory2026', FINANCE_HEADERS, rows);
    state.from = year2026NextDate_(completed[completed.length-1],1);
    state.days = (state.days || 0) + completed.length;
    state.rows = (state.rows || 0) + rows.length;
    props.setProperty(key, JSON.stringify(state));
    Logger.log(cab.id+' начисления: дней '+state.days+', строк '+state.rows+', следующий '+state.from);
    year2026Schedule_(handler, state.from > state.to ? 0 : completed.length === dates.length ? 3 : 15);
  } finally { lock.releaseLock(); }
}
function backfill2026DailyOrders() {
  const handler = 'backfill2026DailyOrders', key = 'HISTORY_2026_DAILY_ORDERS';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { year2026Schedule_(handler, 5); return; }
  try {
    const cab = year2026Cabinet_(), props = PropertiesService.getScriptProperties();
    const state = JSON.parse(props.getProperty(key) || '{}');
    state.from = state.from || '2026-01-01'; state.to = state.to || [mskDate_(1),'2026-12-31'].sort()[0]; state.offset = state.offset || 0;
    if (state.from > state.to) { year2026Schedule_(handler,0); Logger.log('Архив заказов завершён: '+JSON.stringify(state)); return; }
    year2026Schedule_(handler,180);
    const last = year2026NextDate_(state.from,6), end = last < state.to ? last : state.to;
    const stage = 'History2026DailyStage';
    const free = noPremium_(cab), started = Date.now();
    for (let page=0; page < (free ? 1 : 8) && Date.now()-started < 210000; page++) {
      const res = UrlFetchApp.fetch('https://api-seller.ozon.ru/v1/analytics/data', {method:'post',contentType:'application/json',headers:sellerHeaders_(cab),muteHttpExceptions:true,payload:JSON.stringify({date_from:state.from,date_to:end,metrics:['revenue','ordered_units'],dimension:['sku','day'],limit:1000,offset:state.offset})});
      const code = res.getResponseCode();
      if (code === 429 || code >= 500) { Logger.log(cab.id+' '+state.from+' offset '+state.offset+': HTTP '+code); year2026Schedule_(handler,code===429?180:15); if(code===429&&!props.getProperty('HISTORY_2026_POSTINGS')&&!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='backfill2026PostingOrders'))year2026Schedule_('backfill2026PostingOrders',4); return; }
      if (code >= 400) {
        const message = res.getContentText().slice(0,150);
        Logger.log(cab.id+' '+state.from+': HTTP '+code+' '+message);
        if(code===400 && /date_to must be greater than date_from/.test(message)) {
          state.unavailable=state.unavailable||[]; state.unavailable.push([state.from,end]); state.from=year2026NextDate_(end,1);state.offset=0;props.setProperty(key,JSON.stringify(state));year2026Schedule_(handler,3);
        } else if (code===401 || code===403) year2026Schedule_(handler,0);
        return;
      }
      const data = JSON.parse(res.getContentText()), rows = data.result && data.result.data;
      if(!Array.isArray(rows)) throw Error('Ozon не вернул список дневных строк');
      const batch = rows.map(r => [cab.id,String(r.dimensions[1].id).slice(0,10),String(r.dimensions[0].id),'','','','',Number(r.metrics[1])||0,Number(r.metrics[0])||0,'']);
      if(batch.some(r=>r[1]<state.from || r[1]>end || !r[2])) throw Error('Ozon вернул дату вне запрошенного диапазона');
      const nonzero=batch.filter(r=>r[7]||r[8]);
      if(state.offset===0) writeRows_(stage,ANALYTICS_HEADERS,nonzero);
      else if(nonzero.length) mergeIntoSheet_(stage,ANALYTICS_HEADERS,nonzero,[0,1,2]);
      if(rows.length===1000) {state.offset+=1000;props.setProperty(key,JSON.stringify(state));}
      else {
        const complete=Object.values(readSheetAsMap_(stage,[0,1,2]));
        year2026Append_('AnalyticsOrders2026',ANALYTICS_HEADERS,complete);
        Logger.log(cab.id+' заказы '+state.from+'..'+end+': '+complete.length+' строк');
        state.from=year2026NextDate_(end,1);state.offset=0;state.rows=(state.rows||0)+complete.length;
        props.setProperty(key,JSON.stringify(state));year2026Schedule_(handler,state.from>state.to?0:3);return;
      }
      Utilities.sleep(1000);
    }
    year2026Schedule_(handler,3);
  } finally { lock.releaseLock(); }
}
// Один запуск включает архивы. Обычные триггеры не меняются.
function startYear2026Archive() {
  year2026Cabinet_();
  year2026Schedule_('backfill2026Finance',1);
  year2026Schedule_('backfill2026DailyOrders',2);
  year2026Schedule_('backfill2026PostingOrders',4);
}
// Архив отправлений нужен там, где аналитика Ozon ограничивает даты.
// Сумма берётся только из цены продавца в товаре; при отсутствии цены день
// помечается неполным и не публикуется как денежный итог.
function backfill2026PostingOrders() {
  const handler='backfill2026PostingOrders',key='HISTORY_2026_POSTINGS',lock=LockService.getScriptLock();
  if(!lock.tryLock(1000)){year2026Schedule_(handler,5);return;}
  try{
    const cab=year2026Cabinet_(),props=PropertiesService.getScriptProperties(),state=JSON.parse(props.getProperty(key)||'{}');
    state.from=state.from||'2026-01-01';state.to=state.to||[mskDate_(1),'2026-12-31'].sort()[0];
    if(state.from>state.to){year2026Schedule_(handler,0);return;}
    year2026Schedule_(handler,180);const started=Date.now();
    for(let i=0;i<3&&state.from<=state.to&&Date.now()-started<180000;i++){
      const d=state.from,since=d+'T00:00:00+03:00',to=d+'T23:59:59+03:00',map={},seen=new Set();let missing=0;
      const push=p=>{
        const stamp=String(p.in_process_at||p.created_at||'');if(!stamp||Utilities.formatDate(new Date(stamp),'Europe/Moscow','yyyy-MM-dd')!==d)return;
        (p.products||[]).forEach(prod=>{
          const sku=String(prod.sku||''),offer=String(prod.offer_id||''),id=String(p.posting_number)+'|'+sku;
          if(!sku||!p.posting_number||seen.has(id))return;seen.add(id);
          const q=Number(prod.quantity),raw=prod.price,price=Number(raw&&typeof raw==='object'?(raw.amount??raw.value):raw);
          if(!Number.isInteger(q)||q<=0||!Number.isFinite(price)||price<=0){missing++;return;}
          const row=map[sku]||(map[sku]=[cab.id,d,sku,offer,0,0]);row[4]+=q;row[5]+=q*price;
        });
      };
      year2026PostingPages_(cab,'https://api-seller.ozon.ru/v3/posting/fbo/list',since,to,push);
      year2026PostingPages_(cab,'https://api-seller.ozon.ru/v4/posting/fbs/list',since,to,push);
      if(!missing)year2026Append_('PostingOrders2026',['cabinet','date','sku','offer_id','orders','revenue'],Object.values(map));
      else Logger.log(cab.id+' отправления '+d+': '+missing+' товаров без цены продавца, день не принят');
      state.from=year2026NextDate_(d,1);props.setProperty(key,JSON.stringify(state));
    }
    year2026Schedule_(handler,state.from>state.to?0:3);
  }finally{lock.releaseLock();}
}

function year2026PostingPages_(cab,url,since,to,push){
  let cursor='';
  for(let i=0;i<300;i++){
    const request={filter:{since:since,to:to},limit:100,with:{analytics_data:false,financial_data:false}};
    if(cursor)request.cursor=cursor;
    const data=fetchJson_(url,{method:'post',contentType:'application/json',headers:sellerHeaders_(cab),payload:JSON.stringify(request)},'Архив отправлений');
    const result=data.result&&!Array.isArray(data.result)?data.result:data;
    const postings=Array.isArray(data.result)?data.result:result.postings||data.postings;
    if(!Array.isArray(postings))throw Error('Ozon не подтвердил список отправлений');
    postings.forEach(push);
    const more=result.has_next??data.has_next??(postings.length===100);
    if(!more)return;
    const next=result.cursor||data.cursor||result.last_id||data.last_id;
    if(!next||next===cursor||!postings.length)throw Error('Ozon не подтвердил следующую страницу отправлений');
    cursor=next;Utilities.sleep(250);
  }
  throw Error('Архив отправлений: превышено число страниц; день не сохранён');
}
