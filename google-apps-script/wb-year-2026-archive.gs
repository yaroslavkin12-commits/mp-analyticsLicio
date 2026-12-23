// Исторические заказы WB собираются отдельным официальным CSV-отчётом.
// Финансы сохраняются по месяцам на независимых вкладках, которые не обрезаются.
function wbYearSchedule_(handler,minutes) {
  ScriptApp.getProjectTriggers().filter(function(t){return t.getHandlerFunction()===handler;}).forEach(function(t){ScriptApp.deleteTrigger(t);});
  if(minutes)ScriptApp.newTrigger(handler).timeBased().after(minutes*60000).create();
}
function startWbYear2026() {
  wbYearSchedule_('backfillWb2026Finance',1);
  wbYearSchedule_('backfillWb2026Orders',2);
}
function wbYearMonthEnd_(date) {
  var d=new Date(date+'T00:00:00Z');d.setUTCMonth(d.getUTCMonth()+1,0);return d.toISOString().slice(0,10);
}
function wbYearNextDay_(date) {return new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10);}
function backfillWb2026Finance() {
  var handler='backfillWb2026Finance';wbYearSchedule_(handler,180);
  wbLock_('finance archive',function(){
    var props=PropertiesService.getScriptProperties(),key='WB_YEAR_2026_FINANCE';
    var state=JSON.parse(props.getProperty(key)||'{}');state.from=state.from||'2026-01-01';state.to=state.to||[ymd_(1),'2026-12-31'].sort()[0];
    if(state.from>state.to){wbYearSchedule_(handler,0);Logger.log('Финансы WB за 2026 год собраны');return;}
    var end=wbYearMonthEnd_(state.from);if(end>state.to)end=state.to;
    var stageName='finance_archive_pending',stage=wbSheet_(stageName);if(stage.getMaxColumns()>3)stage.deleteColumns(4,stage.getMaxColumns()-3);
    if(!state.job){state.job={runId:Utilities.getUuid(),from:state.from,to:end,cursor:'0'};stage.clearContents();stage.getRange(1,1,1,3).setValues([['id','payload','run_id']]);props.setProperty(key,JSON.stringify(state));}
    var job=state.job,existing=stage.getLastRow()>1?stage.getRange(2,1,stage.getLastRow()-1,3).getValues():[],map={};
    existing.forEach(function(r){if(r[2]!==job.runId)throw Error('Страница архива WB относится к другому месяцу');map[r[0]]=JSON.parse(r[1]);});
    for(var i=0;i<3;i++){
      var response=wbFinanceRequest_(job);if(!response)break;
      if(response.done){
        var rows=Object.keys(map).map(function(id){return map[id];});
        var kind='finance_archive_'+job.from.slice(0,7).replace('-','_'),sheet=wbSheet_(kind);if(sheet.getMaxColumns()>3)sheet.deleteColumns(4,sheet.getMaxColumns()-3);
        wbSave_(kind,rows,job.from,job.to,'Архив финансов 2026');
        state.from=wbYearNextDay_(job.to);delete state.job;props.setProperty(key,JSON.stringify(state));
        wbYearSchedule_(handler,state.from>state.to?0:3);return;
      }
      var next=response.rows[response.rows.length-1].rrdId;
      if(next.length<job.cursor.length||next.length===job.cursor.length&&next<=job.cursor)throw Error('Курсор финансов WB не продвинулся');
      response.rows.forEach(function(r){map[r.id]=r;});
      var all=Object.keys(map).map(function(id){return map[id];});if(all.length>150000)throw Error('Слишком много строк за месяц WB');
      var values=[['id','payload','run_id']].concat(all.map(function(r){return [r.id,JSON.stringify(r),job.runId];}));
      if(stage.getMaxRows()<values.length)stage.insertRowsAfter(stage.getMaxRows(),values.length-stage.getMaxRows());
      stage.getRange(1,1,values.length,3).setNumberFormat('@').setValues(values);SpreadsheetApp.flush();
      job.cursor=next;props.setProperty(key,JSON.stringify(state));
    }
    wbYearSchedule_(handler,3);
  });
}
function backfillWb2026Orders() {
  var handler='backfillWb2026Orders';wbYearSchedule_(handler,180);
  wbLock_('orders archive',function(){
    var props=PropertiesService.getScriptProperties(),key='WB_YEAR_2026_ORDERS',job=JSON.parse(props.getProperty(key)||'{}');
    if(job.done){wbYearSchedule_(handler,0);return;}
    var base='https://seller-analytics-api.wildberries.ru/api/v2/nm-report/downloads';
    if(!job.id){
      job={id:Utilities.getUuid(),from:'2026-01-01',to:[ymd_(1),'2026-12-31'].sort()[0]};
      var r=wbRaw_('post',base,{id:job.id,reportType:'DETAIL_HISTORY_REPORT',userReportName:'История заказов 2026',params:{nmIDs:[],subjectIds:[],brandNames:[],tagIds:[],startDate:job.from,endDate:job.to,timezone:'Europe/Moscow',aggregationLevel:'day',skipDeletedNm:false}});
      if(r.code===402||r.code===403){Logger.log('WB '+wbCabinet_()+': архив заказов недоступен, HTTP '+r.code+'; проверьте подписку Джем и право Аналитика');wbYearSchedule_(handler,0);return;}
      if(r.code!==200)throw Error('Создание архива заказов WB: HTTP '+r.code);
      props.setProperty(key,JSON.stringify(job));wbYearSchedule_(handler,60);return;
    }
    var r=wbRaw_('get',base+'?filter%5BdownloadIds%5D='+encodeURIComponent(job.id));
    if(r.code!==200)throw Error('Статус архива заказов WB: HTTP '+r.code);
    var meta=(JSON.parse(r.text).data||[]).find(function(x){return x.id===job.id;});
    if(!meta||meta.status!=='SUCCESS'){
      if(meta&&meta.status==='FAILED'){var retry=wbRaw_('post',base+'/retry',{downloadId:job.id});if(retry.code!==200)throw Error('Повтор отчёта WB: HTTP '+retry.code);}
      wbYearSchedule_(handler,60);return;
    }
    var response=UrlFetchApp.fetch(base+'/file/'+encodeURIComponent(job.id),{method:'get',headers:{Authorization:wbToken_()},muteHttpExceptions:true});
    if(response.getResponseCode()!==200)throw Error('Архив заказов WB: HTTP '+response.getResponseCode());
    var files=Utilities.unzip(response.getBlob()),rows=[],seen={};
    files.filter(function(f){return /\.csv$/i.test(f.getName());}).forEach(function(file){
      var csv=Utilities.parseCsv(file.getDataAsString('UTF-8').replace(/^\uFEFF/,'')),header=csv.shift(),cols=['nmID','dt','ordersCount','ordersSumRub','currency'];
      var indices=cols.map(function(c){return header.indexOf(c);});if(indices.some(function(i){return i<0;}))throw Error('В CSV WB нет обязательных колонок заказов');
      csv.forEach(function(line){var v=indices.map(function(i){return line[i];}),sku=v[0],date=v[1],qty=Number(v[2]),amount=Number(v[3]);if(!/^\d+$/.test(sku)||date<job.from||date>job.to||v[4]!=='RUB'||!Number.isInteger(qty)||qty<0||!isFinite(amount)||amount<0)throw Error('Некорректная строка архива заказов WB');if(!qty&&!amount)return;var id=date+'|'+sku;if(seen[id])throw Error('Повтор даты и SKU в архиве WB');seen[id]=true;rows.push({id:id,nmId:sku,date:date,quantity:qty,revenue:amount});});
    });
    if(!files.some(function(f){return /\.csv$/i.test(f.getName());}))throw Error('Не найден CSV WB');
    if(rows.length>150000)throw Error('Архив WB превышает 150000 строк; разделите период');
    var sheet=wbSheet_('orders_archive');if(sheet.getMaxColumns()>3)sheet.deleteColumns(4,sheet.getMaxColumns()-3);
    wbSave_('orders_archive',rows,job.from,job.to,'Исторические заказы из CSV-воронки WB');
    job.done=true;props.setProperty(key,JSON.stringify(job));wbYearSchedule_(handler,0);
  });
}
