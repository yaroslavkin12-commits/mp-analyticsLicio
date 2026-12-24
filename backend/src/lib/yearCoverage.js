const {query}=require('../db');
const {listCabinets}=require('../config/cabinets');
const {ensureFinTables}=require('../collectors/ads/sheetSync');
const n=v=>Number(v)||0;
const money=v=>Math.round(v*100)/100;
function monthlyMap(){return new Map();}
function add(map,month,qty,amount,day){
  const row=map.get(month)||{qty:0,amount:0,days:new Set()};row.qty+=n(qty);if(amount==null||amount==='')row.unknown=true;else row.amount+=n(amount);if(day)row.days.add(day);map.set(month,row);
}
function resultMonths(months,orders,daily,finance){return months.map(month=>{
  const monthOrder=orders.get(month),dailyOrder=daily.get(month),f=finance.get(month),o=monthOrder||dailyOrder;
  return {month,orders:o?o.qty:null,orderRub:o&&!o.unknown?money(o.amount):null,orderAverage:o?.qty>0&&!o.unknown?money(o.amount/o.qty):null,
    orderSource:monthOrder?'monthly':dailyOrder?'daily':null,orderDays:dailyOrder?.days.size||0,
    buyouts:f?f.qty:null,buyoutRub:f?money(f.revenue):null,payout:f?money(f.amount):null,payoutAverage:f?.qty>0?money(f.amount/f.qty):null,financeDays:f?.days.size||0};
});}
async function read(cabinet,year){
 if(!listCabinets().some(c=>c.id===cabinet&&c.family==='defly'&&c.connected)||!/^20\d{2}$/.test(String(year)))throw Error('Выберите автомобильный кабинет и год');
 await ensureFinTables();
 await require('./orderArchive').ensureOrderArchive();
 const from=year+'-01-01',to=year+'-12-31',months=Array.from({length:12},(_,i)=>year+'-'+String(i+1).padStart(2,'0'));
 const monthly=monthlyMap(),daily=monthlyMap(),finance=monthlyMap();
 if(cabinet.endsWith('_wb')){
   const bridge=require('./wbBridge').forCabinet(cabinet), V=require('./wbViews');
   const [ds,prefs,fin]=await Promise.all([bridge.read({kinds:['orders'],projection:'metrics'}),V.preferences(cabinet),bridge.readFinance({dateFrom:from,dateTo:to})]);
   for(const r of ds.find(d=>d.kind==='orders')?.rows||[]){if(r.date<from||r.date>to||r.cancelled||prefs.self[`${r.srid||r.id}|${r.nmId}`])continue;add(daily,r.date.slice(0,7),1,r.price,r.date);}
   const primary=require('./wbHistory').coverageRanges(ds.find(d=>d.kind==='orders')?.meta);
   for(const row of ds.find(d=>d.kind==='orders_archive')?.rows||[]){if(row.date<from||row.date>to||primary.some(([a,b])=>a<=row.date&&row.date<=b))continue;add(daily,row.date.slice(0,7),row.quantity,row.revenue,row.date);}
   const archiveCoverage=require('./wbHistory').mergeCoverage({ranges:primary},ds.find(d=>d.kind==='orders_archive')?.meta);
   for(const row of ds.find(d=>d.kind==='orders_report')?.rows||[]){if(row.date<from||row.date>to||archiveCoverage.some(([a,b])=>a<=row.date&&row.date<=b))continue;add(daily,row.date.slice(0,7),row.quantity,row.revenue,row.date);}
   for(const e of require('./wbFinance').entries(fin?.rows||[])){if(e.date<from||e.date>to)continue;const month=e.date.slice(0,7),row=finance.get(month)||{qty:0,amount:0,revenue:0,days:new Set()};row.amount+=e.amount;if(e.bucket==='sale'||e.bucket==='return'){row.qty+=e.qty;row.revenue+=e.amount;}row.days.add(e.date);finance.set(month,row);}
 }else{
   const [mon,days,fin]=await Promise.all([
     query('SELECT month::text AS month,SUM(orders) AS qty,SUM(revenue) AS amount FROM analytics_monthly_effective WHERE cabinet=$1 AND month BETWEEN $2 AND $3 GROUP BY month',[cabinet,year+'-01',year+'-12']),
     query("SELECT date::text AS date,SUM(orders_item) AS qty,SUM(revenue) AS amount FROM product_analytics_effective_daily WHERE cabinet=$1 AND platform='ozon' AND date BETWEEN $2 AND $3 GROUP BY date",[cabinet,from,to]),
     query(`SELECT date::text AS date,SUM(amount) AS payout,SUM(amount) FILTER(WHERE name ~ '^(Продажа|Возврат выручки)( [A-Za-z0-9_]+)?$') AS revenue,SUM(qty) FILTER(WHERE name ~ '^(Продажа|Возврат выручки)( [A-Za-z0-9_]+)?$') AS qty FROM finance_effective_daily WHERE cabinet=$1 AND date BETWEEN $2 AND $3 GROUP BY date`,[cabinet,from,to])]);
   for(const r of mon)add(monthly,r.month,r.qty,r.amount);
   for(const r of days)add(daily,r.date.slice(0,7),r.qty,r.amount,r.date);
   for(const r of fin){const month=r.date.slice(0,7),row=finance.get(month)||{qty:0,amount:0,revenue:0,days:new Set()};row.qty+=n(r.qty);row.revenue+=n(r.revenue);row.amount+=n(r.payout);row.days.add(r.date);finance.set(month,row);}
   // Самовыкупы из ленты вычитаются из доступного объёма заказа отдельно по месяцу.
   const self=await require('./orderFeed').selfByDay(cabinet,from,to);
   for(const [key,value] of self){const date=String(key).match(/\d{4}-\d{2}-\d{2}/)?.[0];if(!date)continue;for(const map of [monthly,daily]){const r=map.get(date.slice(0,7));if(r && (map===monthly||r.days.has(date))){r.qty=Math.max(0,r.qty-n(value.q));r.amount=Math.max(0,r.amount-n(value.r));}}}
 }
 return {cabinet,year,months:resultMonths(months,monthly,daily,finance)};
}
module.exports={read,resultMonths};
