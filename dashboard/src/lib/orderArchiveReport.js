const text=v=>String(v??'').trim().replace(/\s+/g,' ');
const number=v=>{if(v===null||v===undefined||v==='')throw Error('В отчёте отсутствует количество или сумма заказов');const n=Number(String(v).replace(/\s/g,'').replace(',','.'));if(!Number.isFinite(n)||n<0)throw Error('Некорректное число заказов');return n;};
const day=v=>v instanceof Date?v.toISOString().slice(0,10):/^\d{2}\.\d{2}\.\d{4}/.test(String(v))?String(v).slice(6,10)+'-'+String(v).slice(3,5)+'-'+String(v).slice(0,2):String(v??'').slice(0,10);
function add(map,date,sku,offer,qty,revenue){if(!/^\d{1,15}$/.test(sku)||!Number.isInteger(qty))throw Error('Некорректный SKU или количество');const k=date+'|'+sku,old=map.get(k)||[date,sku,offer,0,0];old[3]+=qty;old[4]+=revenue;map.set(k,old);}
// Ozon: официальный отчёт «Аналитика по товарам» с двумя строками заголовков.
// Для произвольного более длинного периода не создаём фиктивные ежедневные значения.
export function parseOzonOrders(matrix){
 const info=matrix.slice(0,12).flat().map(text),period=info.find(v=>v.startsWith('Период'))?.match(/(\d{2}\.\d{2}\.\d{4})\s*[–—-]\s*(\d{2}\.\d{2}\.\d{4})/);
 if(!period)throw Error('Не нашёл период в отчёте Ozon');
 const from=day(period[1]),to=day(period[2]),month=from.slice(0,7);const last=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
 const kind=from===to?'day':from===month+'-01'&&to===last?'month':null;
 if(!kind)throw Error('Для восстановления выберите один календарный день или полный календарный месяц');
 const hasFilters=info.some(v=>/^(Товар|Категория|Цена|Признак товара|Платформа):\s*\S/.test(v)&&!/:\s*(Все|Все товары|Любая)$/i.test(v));
 if(hasFilters)throw Error('Выгрузите отчёт по всему ассортименту, без фильтров категории и товара');
 const scheme=info.find(v=>v.startsWith('Схема работы:'))||'';if(scheme&&!(/FBO/i.test(scheme)&&/FBS/i.test(scheme))&&!/Все/i.test(scheme))throw Error('Выгрузите заказы по всем схемам работы');
 const header=matrix.findIndex(r=>r.map(text).includes('SKU')&&r.map(text).includes('Артикул'));
 if(header<0)throw Error('Не найдены SKU и артикул');
 const a=matrix[header].map(text),b=matrix[header+1]?.map(text)||[],sku=a.indexOf('SKU'),offer=a.indexOf('Артикул'),qty=b.findIndex(v=>/^Заказано товаров/i.test(v));
 const price=b.findIndex(v=>/^Заказано на сумму.*предельной цене/i.test(v));const revenue=price>=0?price:b.findIndex(v=>/^Заказано на сумму/i.test(v));
 if(qty<0||revenue<0)throw Error('В отчёте нет заказанного количества и суммы');
 const map=new Map();for(const line of matrix.slice(header+2)){const id=text(line[sku]);if(!/^\d+$/.test(id))continue;const q=number(line[qty]),sum=number(line[revenue]);if(q||sum)add(map,kind==='day'?from:month,id,text(line[offer]),q,sum);}
 if(!map.size)throw Error('В отчёте нет заказов');return {from,to,kind,rows:[...map.values()]};
}
// WB DETAIL_HISTORY_REPORT: официальный CSV, выгрузка по nmID и календарному дню.
export function parseWbOrders(matrix){
 const h=matrix[0].map(text),cols=['nmID','dt','ordersCount','ordersSumRub','currency'].map(c=>h.indexOf(c));if(cols.some(i=>i<0))throw Error('Нужен CSV WB DETAIL_HISTORY_REPORT с дневными заказами');
 const map=new Map(),dates=[];for(const line of matrix.slice(1)){if(!line.some(v=>v!==''&&v!=null))continue;const [sku,date,qty,rub,currency]=cols.map(i=>line[i]),d=day(date);if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||text(currency)!=='RUB')throw Error('В отчёте неверная дата или валюта');dates.push(d);const q=number(qty),sum=number(rub);if(q||sum)add(map,d,text(sku),'',q,sum);}
 dates.sort();if(!map.size)throw Error('В отчёте нет заказов');return {from:dates[0],to:dates.at(-1),kind:'wb',rows:[...map.values()]};
}
