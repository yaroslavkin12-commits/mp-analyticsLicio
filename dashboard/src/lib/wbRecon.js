import { aggregateArchive } from "./financeArchive.js";
// Заголовки старых и новых выгрузок детализации WB. Суммы читаются в браузере.
const columns = {
  date: ['Дата продажи', 'Дата операции'],
  offer: ['Артикул поставщика', 'Артикул продавца'],
  type: ['Тип документа'],
  operation: ['Обоснование для оплаты'],
  reason: ['Виды логистики, штрафов и корректировок', 'Виды логистики, штрафов и доплат', 'Виды доставок, штрафов и корректировок', 'Расшифровка удержания'],
  gross: ['Цена розничная с учетом согласованной скидки'],
  pay: ['К перечислению продавцу за реализованный товар'],
  acquiring: ['Компенсация платежных услуг', 'Эквайринг'],
  logistics: ['Услуги по доставке товара покупателю'],
  storage: ['Хранение'],
  deduction: ['Прочие удержания', 'Удержания'],
  penalty: ['Общая сумма штрафов', 'Штрафы'],
  acceptance: ['Платная приемка', 'Операции на приемке', 'Услуга по обработке товара'],
  additional: ['Доплаты'],
  cashback: ['Сумма удержанная за начисленные баллы программы лояльности', 'Сумма удержанная за начисленные баллы', 'Сумма удержанная за начисленный кешбэк', 'Сумма баллов, удержанных по программе лояльности'],
  loyalty: ['Стоимость участия в программе лояльности'],
  cashbackDiscount: ['Компенсация скидки по программе лояльности'],
  schedule: ['Разовое изменение срока перечисления денежных средств'],
};
const clean = value => String(value ?? '').trim().toLowerCase().replaceAll('ё', 'е').replace(/[\s\u00a0]+/g, ' ');
const lookup = (header, variants) => header.findIndex(value => variants.some(alias => value.startsWith(clean(alias))));

function readAmount(value, field) {
  if (value == null || value === '' || value === '—') return 0;
  const numeric = Number(String(value).replace(/\s/g, '').replace(',', '.').replace('−', '-'));
  if (!Number.isFinite(numeric)) throw new Error('Не удалось прочитать сумму в колонке «' + columns[field][0] + '»');
  return numeric;
}

export function parseWbReport(sheets, dateOf) {
  const rows = [];
  let found = false;
  for (const matrix of sheets) {
    const headers = matrix.map(row => row.map(clean));
    const offset = headers.findIndex(h => lookup(h, columns.pay) >= 0 && lookup(h, columns.operation) >= 0);
    if (offset < 0) continue;
    found = true;
    const indices = Object.fromEntries(Object.entries(columns).map(([key, values]) => [key, lookup(headers[offset], values)]));
    if (['date', 'type', 'operation', 'offer', 'gross'].some(key => indices[key] < 0)) {
      throw new Error('В файле WB нет нужных колонок детализации: дата, артикул, тип документа и цена со скидкой');
    }
    for (const row of matrix.slice(offset + 1)) {
      const text = key => String(row[indices[key]] ?? '').trim();
      if (!text('operation')) continue;
      const d = dateOf(row[indices.date]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('В строке отчёта WB отсутствует дата операции');
      const art = text('offer'), type = text('operation'), sign = clean(text('type')) === 'возврат' ? -1 : 1;
      const value = key => readAmount(row[indices[key]], key);
      const put = (b, amount) => { if (amount) rows.push({ d, art, b, type, group: 'Реализация WB', amount }); };
      if (/^(продажа|возврат)$/i.test(type)) {
        const gross = sign * value('gross'), acquiring = sign * value('acquiring');
        put(sign > 0 ? 'sale' : 'return', gross);
        put('commission', sign * value('pay') - gross + acquiring);
        put('acquiring', -acquiring);
      } else put('other', sign * value('pay'));
      put('logistics', -value('logistics'));
      put('storage', -value('storage'));
      put(/WB Продвижение/i.test(text('reason')) ? 'ads' : 'other', -value('deduction'));
      put('other', -value('penalty') - value('acceptance') - value('additional') - sign * value('cashback') -
        sign * value('loyalty') - value('schedule') + sign * value('cashbackDiscount'));
    }
  }
  if (!found) throw new Error('Выберите XLSX с детализацией отчёта реализации WB');
  if (!rows.length) throw new Error('В детализации WB нет денежных операций');
  const dates = rows.map(row => row.d).sort();
  return { rows, from: dates[0], to: dates.at(-1) };
}

// Ручной отчёт хранится отдельно от строк API: в XLSX нет точных rrdId.
export function parseWbFinanceArchive(sheets,dateOf) {
  const rows=[];
  const allColumns={...columns,sku:['Код номенклатуры','Номенклатура'],qty:['Кол-во','Количество'],taxBase:['Вайлдберриз реализовал Товар (Пр)']};
  for(const matrix of sheets){
    const normalized=matrix.map(r=>r.map(clean));
    const header=normalized.findIndex(h=>lookup(h,columns.pay)>=0&&lookup(h,columns.operation)>=0);
    if(header<0)continue;
    const index=Object.fromEntries(Object.entries(allColumns).map(([k,v])=>[k,lookup(normalized[header],v)]));
    if(['date','type','operation','offer','sku','qty','gross','pay','taxBase'].some(k=>index[k]<0))throw Error('В детализации WB нет обязательных полей реализации, количества или SKU');
    for(const row of matrix.slice(header+1)){
      const text=k=>String(row[index[k]]??'').trim();
      const operation=text('operation');if(!operation)continue;
      const d=dateOf(row[index.date]);if(!/^\d{4}-\d{2}-\d{2}$/.test(d))throw Error('Отсутствует дата продажи или операции WB');
      const sku=text('sku'),offer=text('offer'),sign=clean(text('type'))==='возврат'?-1:1;
      const value=k=>{const v=row[index[k]];if(v==null||v===''||v==='—')return 0;const n=Number(String(v).replace(/\s/g,'').replace(',','.').replace('−','-'));if(!Number.isFinite(n))throw Error('Некорректное число WB: '+k);return n;};
      const put=(bucket,amount,qty=0,taxBase=0)=>{if(amount||qty||taxBase)rows.push([d,sku==='0'?'':sku,offer,operation.slice(0,160),bucket,amount,qty,taxBase]);};
      if(/^(продажа|возврат)$/i.test(operation)){
        const gross=sign*value('gross'),acq=sign*value('acquiring');
        put(sign>0?'sale':'return',gross,sign*Math.abs(value('qty')),sign*value('taxBase'));
        put('commission',sign*value('pay')-gross+acq);put('acquiring',-acq);
      }else put('other',sign*value('pay'));
      put('logistics',-value('logistics'));put('storage',-value('storage'));
      put(/WB Продвижение/i.test(text('reason'))?'ads':'other',-value('deduction'));
      put('other',-value('penalty')-value('acceptance')-value('additional')-sign*value('cashback')-sign*value('loyalty')-value('schedule')+sign*value('cashbackDiscount'));
    }
  }
  if(!rows.length)throw Error('В отчёте WB нет финансовых строк');
  return aggregateArchive(rows);
}
