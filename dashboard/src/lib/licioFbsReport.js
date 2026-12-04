export const firstDay = '2026-11-01';
const dayMs = 864e5;
export const dayOf = value => value ? new Date(new Date(value).getTime() + 3*3600000).toISOString().slice(0,10) : '';
export const shiftDay = (day,n) => new Date(Date.parse(day)+n*dayMs).toISOString().slice(0,10);
export const dateRange = (from,to) => Array.from({length:Math.max(0,Math.round((Date.parse(to)-Date.parse(from))/dayMs)+1)}, (_,i)=>shiftDay(from,i));
export const categories = {extended:'Доп. сбор',lateFee:'Штраф за просрочку',cancelFee:'Штраф за отмену',other:'Штрафы без разбивки',discount:'Скидки за отгрузку',unclassified:'Требует сверки'};
export const costs = ['extended','lateFee','cancelFee','other'];
const OPEN = ['awaiting_packaging','awaiting_deliver','awaiting_approve','posting_created','not_accepted'];
export const operationalLabels = {
  packaging:'Ожидают сборки', awaiting:'Ожидают отгрузки', urgent:'Менее 2 часов', overdue:'Просрочено, не отгружено',
  ontime:'Сегодня вовремя', late:'Сегодня с опозданием', cancelled:'Сегодня отменено',
};
export const quickLabels = {
  all:'Все отправления', awaiting:'Ожидают отгрузки', urgent:'Под угрозой просрочки', overdue:'Просроченные',
  cancelled:'Отменённые', penalties:'Со штрафами', extended:'С дополнительным сбором', clear:'Без нарушений',
};
export const statusLabels = {
  awaiting_packaging:'Ожидает сборки', awaiting_deliver:'Ожидает отгрузки', cancelled:'Отменено',
  awaiting_approve:'Ожидает подтверждения', delivering:'В доставке', delivered:'Доставлено',
  acceptance_in_progress:'На приёмке', not_accepted:'Не принято', arbitration:'Арбитраж',
  cancelled_from_split_pending:'Разделено', driver_pickup:'У водителя', awaiting_registration:'Ожидает регистрации',
};
export const partyLabels = {seller:'Продавец',buyer:'Покупатель',ozon:'Ozon',unknown:'Не определено'};

export function shipmentView(row, now) {
  const active = OPEN.includes(row.status) && !row.handedAt;
  const sellerCancel = row.status === 'cancelled' && row.cancelParty === 'seller';
  const remaining = row.deadline ? Date.parse(row.deadline)-now : null;
  let overdue = null;
  if (row.deadline && row.handedAt) overdue = Math.max(0,Date.parse(row.handedAt)-Date.parse(row.deadline));
  else if (active && remaining != null) overdue = Math.max(0,-remaining);
  else if (row.deadline && row.lateObservedAt) overdue = Math.max(0,Date.parse(row.lateObservedAt)-Date.parse(row.deadline));
  return {...row, active, sellerCancel, remaining, overdue,
    urgent:active && remaining > 0 && remaining < 7200000,
    valueCents:row.products.length && row.products.every(p=>p.valueCents!=null)?row.products.reduce((s,p)=>s+p.valueCents,0):null};
}
export function liveGroups(rows, now, today) {
  const groups = Object.fromEntries(Object.keys(operationalLabels).map(k=>[k,[]]));
  for (const p of rows) {
    const localToday = p.zone ? zonedDay(now,p.zone) || today : today;
    const shippedToday = (p.zone ? zonedDay(p.handedAt,p.zone) : dayOf(p.handedAt)) === localToday;
    if (p.active && p.status === 'awaiting_packaging') groups.packaging.push(p);
    if (p.active && p.status === 'awaiting_deliver') groups.awaiting.push(p);
    if (p.urgent) groups.urgent.push(p);
    if (p.active && p.overdue > 0) groups.overdue.push(p);
    if (shippedToday && p.overdue === 0) groups.ontime.push(p);
    if (shippedToday && p.overdue > 0) groups.late.push(p);
    const cancelledAt = p.cancelAt;
    if (p.status === 'cancelled' && (p.zone ? zonedDay(cancelledAt,p.zone) : dayOf(cancelledAt)) === localToday) groups.cancelled.push(p);
  }
  return groups;
}
function zonedDay(value, zone) {
  if (!value) return '';
  try { return new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value)); }
  catch { return dayOf(value); }
}
export function amounts(ops) {
  const out = Object.fromEntries(Object.keys(categories).map(k=>[k,0]));
  for (const op of ops) out[op.kind] += op.kind === 'discount' ? op.cents : -op.cents;
  out.total = costs.reduce((s,k)=>s+out[k],0);
  return out;
}
export function summarize(rows, ops) {
  const valid = rows.filter(r=>r.status !== 'cancelled_from_split_pending');
  const unique = [...new Map(valid.map(r=>[r.id,r])).values()];
  const turnover = rows.some(r=>r.valueCents == null) ? null : rows.reduce((s,r)=>s+r.valueCents,0);
  const ontime = unique.filter(r=>r.handedAt && r.overdue===0).length;
  const shippedLate = unique.filter(r=>r.handedAt && r.overdue>0).length;
  const overdue = unique.filter(r=>r.overdue>0).length;
  const cancelled = unique.filter(r=>r.status === 'cancelled').length;
  const unknownLate = unique.filter(r=>r.handedAt && r.overdue==null).length;
  const unknownCancel = unique.filter(r=>r.status === 'cancelled' && (!r.cancelParty || r.cancelParty === 'unknown')).length;
  const money = amounts(ops);
  const orders = new Set(unique.map(r=>r.order || r.id)).size;
  return {...money, turnover, count:unique.length, orders, overdue, ontime, shippedLate, cancelled,
    problems:unique.filter(r=>r.overdue>0 || r.status === 'cancelled').length,
    latePct:ontime+shippedLate>0 ? shippedLate/(ontime+shippedLate) : null,
    cancelPct:unique.length ? cancelled/unique.length : null,
    lossPct:turnover>0 ? money.total/turnover : null,
    unknownLate, unknownCancel};
}
export function report(data, filters, now) {
  const { warehouses,cats,offers,from,to,measure } = filters;
  const filtered = Boolean(warehouses.length || cats.length || offers.length);
  const within = d => d >= from && d <= to;
  const all = (data?.postings||[]).map(p=>shipmentView(p,now));
  const byId = new Map(all.map(p=>[p.id,p]));
  const productMatch = product => (!cats.length || cats.includes(product.category)) && (!offers.length || offers.includes(product.offer));
  const postingMatch = p => (!warehouses.length || warehouses.includes(warehouse(p))) &&
    ((!cats.length && !offers.length) || p.products.some(productMatch));
  const selected = all.filter(postingMatch);
  const orderRows = selected.filter(p=>within(dayOf(p.createdAt)));
  const salesLines = [];
  for (const p of selected) {
    if (p.eventOnly) continue;
    if (!p.products.length && !cats.length && !offers.length) salesLines.push({...p,index:null,product:null});
    p.products.forEach((product,index)=>{
      if (productMatch(product)) salesLines.push({...p,product,index,valueCents:product.valueCents});
    });
  }
  const ops = [];
  const registryOps = new Map();
  for (const op of data?.charges || []) {
    const p = byId.get(op.postingId);
    if (!p && filtered || p && !postingMatch(p)) continue;
    const eventDate = op.kind === 'lateFee' ? (p?.overdue>0 ? dayOf(p.deadline) : '')
      : op.kind === 'cancelFee' ? dayOf(p?.cancelAt) : '';
    const reportingDate = measure === 'event' ? eventDate : op.date;
    op.allocations.forEach(a=>{
      const product = p?.products[a.index];
      if (product && !productMatch(product) || a.index==null && (cats.length||offers.length)) return;
      const item = {...op, dateKey:reportingDate, eventDate, originalCents:op.cents, cents:a.share, estimated:a.estimated, product, warehouse:p?warehouse(p):null};
      if (within(reportingDate)) ops.push(item);
      if (within(op.date) || (p && within(dayOf(p.createdAt)))) {
        if (!registryOps.has(op.postingId)) registryOps.set(op.postingId,[]);
        registryOps.get(op.postingId).push(item);
      }
    });
  }
  const dailyRows = new Map();
  const dailyOps = new Map();
  for (const p of salesLines) {
    const day = dayOf(p.createdAt);
    if (!dailyRows.has(day)) dailyRows.set(day,[]);
    dailyRows.get(day).push(p);
  }
  for (const op of ops) {
    if (!dailyOps.has(op.dateKey)) dailyOps.set(op.dateKey,[]);
    dailyOps.get(op.dateKey).push(op);
  }
  const daily = dateRange(from,to).map(day=>({day,...summarize(dailyRows.get(day)||[],dailyOps.get(day)||[])}));
  // Число событий по дате нарушения хранится отдельно от доли по дате заказа.
  const events = new Map();
  for (const p of selected) {
    for (const [key,date] of [['overdue',p.overdue>0?dayOf(p.deadline):''],['cancelled',p.status==='cancelled'?dayOf(p.cancelAt):'']]) {
      if (!date) continue;
      const value = events.get(date)||{overdue:0,cancelled:0};
      value[key]++;
      events.set(date,value);
    }
  }
  const cohort = salesLines.filter(p=>within(dayOf(p.createdAt)));
  const registry = new Map(orderRows.map(p=>[p.id,p]));
  for (const p of selected) {
    if (p.status==='cancelled' && within(dayOf(p.cancelAt))) registry.set(p.id,p);
  }
  for (const op of ops) if (byId.has(op.postingId)) registry.set(op.postingId,byId.get(op.postingId));
  const filteredRegistry = [...registry.values()].map(p=>{
    if (!cats.length && !offers.length) return p;
    const products = p.products.filter(productMatch);
    return shipmentView({...p,products},now);
  });
  filteredRegistry.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const liveAt = data?.states?.find(s=>s.stream==='live' && s.day==='current')?.at;
  const live = liveAt ? all.filter(p=>Date.parse(p.liveObservedAt||p.observedAt)>=Date.parse(liveAt)) : [];
  return {all,selected,byId,registry:filteredRegistry,registryOps,cohort,ops,daily,events,live,
    summary:summarize(cohort,ops),groups:liveGroups(live,now,data?.today)};
}
export const warehouse = p => p.warehouse || (p.warehouseId ? 'Склад '+p.warehouseId : 'Склад не указан');
export const groupName = (item,key) => key === 'warehouse' ? (typeof item.warehouse === 'string' ? item.warehouse || 'Склад не указан' : warehouse(item))
  : key === 'category' ? item.product?.category || 'Не распределено' : item.product?.offer || 'Не распределено';

export function grouped(rows, ops, keys) {
  if (!keys.length) return [];
  const [key,...children] = keys;
  const map = new Map();
  const bucket = name => {
    if (!map.has(name)) map.set(name,{name,rows:[],ops:[]});
    return map.get(name);
  };
  rows.forEach(r=>bucket(groupName({...r,warehouse:warehouse(r)},key)).rows.push(r));
  ops.forEach(o=>bucket(groupName(o,key)).ops.push(o));
  return [...map.values()].map(({name,rows:r,ops:o})=>({name,rows:r,ops:o,
    ...summarize(r,o), children:grouped(r,o,children)}));
}
