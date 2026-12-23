// Отчёт агрегируется по дню и артикулу; количество берётся только из реализации и возврата.
export function aggregateArchive(rows) {
  const map=new Map();
  for(const row of rows){
    const key=JSON.stringify(row.slice(0,5)), old=map.get(key)||[...row.slice(0,5),0,0,0];
    for(let i=5;i<8;i++)old[i]+=row[i];
    map.set(key,old);
  }
  return [...map.values()].filter(r=>r[5]||r[6]||r[7]).map(r=>[...r.slice(0,5),...r.slice(5).map(v=>Math.round(v*100)/100)]);
}
const realization=/^(сумма реализации|выручка)(?:$|\s*\()/i;
const reversal=/^(возврат суммы реализации|возврат выручки)(?:$|\s*\()/i;
const prefix={commission:'Комиссия',acquiring:'Эквайринг',logistics:'Логистика',storage:'Хранение',ads:'Оплата за клик',promo:'Продвижение',other:'Прочее',adjustment:'Пересчёт стоимости услуг'};
export function ozonFinanceArchive(rows,from,to) {
  const result=[];
  for(const r of rows){
    if(r.d<from||r.d>to)continue;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(r.d)||!Number.isFinite(r.amount)||!Number.isFinite(r.qty))throw Error('Некорректная дата или сумма начисления');
    const sku=String(r.sku||''),offer=String(r.art||'');
    if(offer&&!sku)throw Error('В отчёте отсутствует SKU для артикула '+offer);
    const bucket=r.b, scheme=/^(FBO|FBS)$/i.test(r.scheme)?' '+r.scheme.toUpperCase():'';
    let name,qty=0;
    if(bucket==='sale'||bucket==='return'){
      name=(bucket==='sale'?'Продажа':'Возврат выручки')+scheme;
      if(bucket==='sale'&&realization.test(r.type))qty=Math.abs(r.qty);
      if(bucket==='return'&&reversal.test(r.type))qty=-Math.abs(r.qty);
    }else{
      name=(prefix[bucket]||'Прочее')+' · '+r.type;
      // Расход услуги учитывается один раз, количество берётся из строки самой услуги.
      qty=bucket==='adjustment'?0:Math.abs(r.qty);
    }
    result.push([r.d,sku,offer,name.slice(0,160),bucket,r.amount,qty,0]);
  }
  return aggregateArchive(result);
}
