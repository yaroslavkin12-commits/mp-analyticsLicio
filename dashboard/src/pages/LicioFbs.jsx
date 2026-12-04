import React, { useEffect, useMemo, useRef, useState } from 'react';
import DateRangePicker from '../components/DateRangePicker';
import { connectLicioFbs, getLicioFbs, refreshLicioFbs } from '../api';
import {
  amounts, categories, costs, dayOf, firstDay, dateRange, grouped, partyLabels, quickLabels,
  report, shiftDay, statusLabels, warehouse,
} from '../lib/licioFbsReport';
import { useAccess } from '../lib/AccessContext';
import './licio-fbs.css';

const number = new Intl.NumberFormat('ru-RU');
const rubles = new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',minimumFractionDigits:0,maximumFractionDigits:2});
const noData = 'Нет данных';
const money = v => v == null ? noData : rubles.format(v/100);
const count = v => v == null ? noData : number.format(v);
const percent = v => v == null ? noData : number.format(Math.round(v*1000)/10)+'%';
const shortDay = day => day.slice(5).split('-').reverse().join('.');
const errorText = (error, fallback) => error?.response?.data?.error || fallback;
const groupModes = {warehouse:['warehouse','category','offer'],category:['category','offer'],offer:['offer']};
const names = {warehouse:'Склады',category:'Категории',offer:'Артикулы'};
const metrics = [
  ['turnover','Оборот',money], ['count','Отправлений',count], ['overdue','Просрочено',count], ['latePct','Просрочено, %',percent],
  ['cancelled','Отменено',count], ['cancelPct','Отменено, %',percent],
  ...costs.map(key=>[key,categories[key],money]), ['total','Итого',money], ['lossPct','Расходы от оборота',percent],
];
const activityMetrics = [
  ['orders','Заказы'], ['ontime','Вовремя'], ['shippedLate','С опозданием'], ['cancelled','Отменено'],
];
const feeMetrics = [
  ['extended','По тарифу'], ['lateFee','За просрочки'], ['cancelFee','За отмены'], ['other','Штрафы без разбивки'], ['total','Всего'],
];
const tariffPercent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
// Сверено в настройках методов отгрузки Ozon Seller. Тарифы за прошлые периоды
// и фактические списания из этих настроек не восстанавливаем.
const verifiedTariffs = new Map([
  ['Licio - Основной Новосибирск',{hours:9,rate:0.75}],
  ['Licio Казань',{hours:6,rate:0}],
  ['Licio БКНПАК Видное',{hours:20,rate:3}],
]);
function tariffLabel(name, rates) {
  const verified = verifiedTariffs.get(name.trim().replace(/\s+/g,' '));
  if (rates?.size && (!verified || rates.size!==1 || !rates.has(verified.rate))) {
    return [...rates].sort((a,b)=>a-b).map(n=>tariffPercent.format(n)+'%').join(' / ');
  }
  return verified ? verified.hours+' ч · '+tariffPercent.format(verified.rate)+'%' : noData;
}
const warehouseZone = p => p.zone || (/новосибирск/i.test(warehouse(p)) ? 'Asia/Novosibirsk' : 'Europe/Moscow');

const financeKey = key => [...costs,'total','lossPct'].includes(key);
const dateTime = (value, zone) => {
  if (!value) return noData;
  const opts = {dateStyle:'short',timeStyle:'short',timeZone:zone || 'Europe/Moscow'};
  try { return new Intl.DateTimeFormat('ru-RU',opts).format(new Date(value)); }
  catch { return new Intl.DateTimeFormat('ru-RU',{...opts,timeZone:'Europe/Moscow'}).format(new Date(value)); }
};
function warehouseTime(value,p) {
  if (!value) return noData;
  const zone = warehouseZone(p);
  const opts = {day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset',timeZone:zone};
  try { return new Intl.DateTimeFormat('ru-RU',opts).format(new Date(value)); }
  catch { return dateTime(value); }
}
const duration = value => {
  if (value == null) return noData;
  if (!value) return '—';
  const minutes = Math.max(1,Math.floor(Math.abs(value)/60000));
  const hours = Math.floor(minutes/60);
  return [hours ? hours+' ч' : '',minutes%60 ? minutes%60+' мин' : ''].filter(Boolean).join(' ');
};

function Multi({name,options,value,onChange,searchable}) {
  const [q,setQ] = useState('');
  return <details className="fbs-filter">
    <summary className="a-btn">{name}{value.length>0 && <span className="fbs-badge">{value.length}</span>}</summary>
    <div className="fbs-filter-options">
      {searchable && <input className="fbs-input" value={q} onChange={e=>setQ(e.target.value)} placeholder="Найти артикул" aria-label="Найти артикул"/>}
      {value.length>0 && <button className="a-btn" onClick={()=>onChange([])}>Сбросить выбор</button>}
      <div className="fbs-options">
        {options.filter(x=>x.toLowerCase().includes(q.toLowerCase())).map(x=><label key={x}>
          <input type="checkbox" checked={value.includes(x)} onChange={()=>onChange(value.includes(x)?value.filter(v=>v!==x):[...value,x])}/>{x}
        </label>)}
        {!options.length && <span className="fbs-muted">Нет загруженных значений</span>}
      </div>
    </div>
  </details>;
}
function Segment({options,value,onChange,label}) {
  return <div className="fbs-segment" role="group" aria-label={label}>{(Array.isArray(options)?options:Object.entries(options)).map(([v,t])=>
    <button className="a-btn" key={v} aria-pressed={value===v} onClick={()=>onChange(v)}>{t}</button>)}</div>;
}

function AccrualTable({items}) {
  const visible = new Map();
  for (const op of items) {
    const prior = visible.get(op.id);
    visible.set(op.id,prior ? {...prior,cents:prior.cents+op.cents,estimated:prior.estimated||op.estimated} : op);
  }
  return items.length ? <div className="fbs-scroll"><table className="a-t no-sh">
    <thead><tr>{['Дата начисления','Отправление','Операция Ozon','Тип / ID','Сумма Ozon','В выбранном срезе'].map(x=><th key={x}>{x}</th>)}</tr></thead>
    <tbody>{[...visible.values()].map(op=><tr key={op.id}><td>{op.date}</td><td>{op.postingId||'—'}</td>
      <td>{op.name}</td><td>{op.typeId||'—'} / {op.originalId}</td><td>{money(op.originalCents)}</td>
      <td>{money(op.cents)}{op.estimated && op.cents!==op.originalCents ? ' · расчётная доля':''}</td></tr>)}</tbody>
  </table></div> : <p className="fbs-muted">Связанных операций за загруженные даты нет.</p>;
}

const postingColumns = [
  ['Поступил',p=>dateTime(p.createdAt,p.zone)], ['Заказ',p=>p.order||noData], ['Отправление',p=>p.id], ['Склад',warehouse],
  ['Метод доставки',p=>p.delivery||noData],
  ['Категория',(p,op,x)=>x?.category || p.products.map(t=>t.category).join(', ') || noData],
  ['Артикул',(p,op,x)=>x?.offer || p.products.map(t=>t.offer).join(', ') || noData],
  ['SKU Ozon',(p,op,x)=>x?.sku || p.products.map(t=>t.sku).join(', ') || noData],
  ['Товаров',(p,op,x)=>count(x?.qty ?? (p.products.length&&p.products.every(t=>t.qty!=null)?p.products.reduce((s,t)=>s+t.qty,0):null))],
  ['Стоимость',(p,op,x)=>money(x?.valueCents ?? p.valueCents)],
  ['Статус',p=>statusLabels[p.status]||p.status],
  ['Подстатус',p=>p.substatus||'—'],
  ['Срок отгрузки',p=>warehouseTime(p.deadline,p)], ['Передано Ozon',p=>warehouseTime(p.handedAt,p)],
  ['До дедлайна',p=>p.active?duration(p.remaining==null?null:Math.max(0,p.remaining)):'—'], ['Просрочка',p=>duration(p.overdue)],
  ['Время отмены',p=>p.cancelAt ? (p.cancelDateOnly ? shortDay(dayOf(p.cancelAt))+' · без времени' : warehouseTime(p.cancelAt,p))
    : p.status==='cancelled'?'Дата не подтверждена':'—'],
  ['Причина отмены',p=>p.cancelReason||(p.status==='cancelled'?noData:'—')],
  ['Ответственная сторона',p=>partyLabels[p.cancelParty]||(p.status==='cancelled'?noData:'—')],
  ...[...costs,'total'].map(key=>[categories[key]||'Расходы всего',(_,op)=>money(op?.[key])]),
];
const compactColumns = ['Отправление','Склад','Статус','Срок отгрузки','Передано Ozon','Время отмены','Ответственная сторона',
  'Причина отмены',categories.extended,categories.lateFee,categories.cancelFee];

function Registry({rows,operations,complete, compact=false, financeVisible=complete}) {
  const [expanded,setExpanded] = useState(new Set());
  const [page,setPage] = useState(0);
  const pageSize = compact ? 15 : 30;
  const current = Math.min(page,Math.max(0,Math.ceil(rows.length/pageSize)-1));
  const currentRows = rows.slice(current*pageSize,(current+1)*pageSize);
  const columns = compact ? postingColumns.filter(([name])=>compactColumns.includes(name)) : postingColumns;
  return <>
    <div className="fbs-scroll fbs-registry"><table className="a-t no-sh">
      <thead><tr><th aria-label="Финансовые операции"/>{columns.map(([label])=><th key={label}>{label}</th>)}</tr></thead>
      <tbody>{currentRows.map(p=>{
        const isOpen=expanded.has(p.id);
        const ops=operations.get(p.id)||[];
        const balances=financeVisible||ops.length ? amounts(ops):null;
        return <React.Fragment key={p.id}><tr className={p.active&&p.overdue>0?'fbs-late':p.urgent?'fbs-urgent':''}>
          <td><button className="fbs-disclose" aria-label={'Операции '+p.id} aria-expanded={isOpen}
            onClick={()=>setExpanded(old=>{const next=new Set(old); if(next.has(p.id))next.delete(p.id);else next.add(p.id);return next;})}>{isOpen?'▾':'▸'}</button></td>
          {columns.map(([label,render])=><td key={label} title={label==='Статус'?p.status:undefined}>{render(p,balances)}</td>)}
        </tr>{isOpen&&<tr><td className="fbs-details-cell" colSpan={columns.length+1}><AccrualTable items={ops}/></td></tr>}</React.Fragment>;
      })}</tbody>
    </table></div>
    {!rows.length && <p className="fbs-muted">{complete?'Нет отправлений по выбранным условиям.':'За этот период данных пока нет.'}</p>}
    {rows.length>pageSize && <div className="fbs-pager">
      <button className="a-btn" onClick={()=>setPage(current-1)} disabled={!current}>Назад</button>
      {current*pageSize+1}–{Math.min((current+1)*pageSize,rows.length)} из {rows.length}
      <button className="a-btn" onClick={()=>setPage(current+1)} disabled={(current+1)*pageSize>=rows.length}>Дальше</button>
    </div>}
  </>;
}

function filterRegistry(rows,ops,quick,query,financeReady) {
  const matchers = {
    all:()=>true, awaiting:p=>p.active&&p.status==='awaiting_deliver', urgent:p=>p.urgent, overdue:p=>p.overdue>0, cancelled:p=>p.status==='cancelled',
    penalties:(_,a)=>a.some(x=>['lateFee','cancelFee'].includes(x.kind)), extended:(_,a)=>a.some(x=>x.kind==='extended'),
    clear:(p,a)=>financeReady&&p.overdue===0&&p.status!=='cancelled'&&!a.some(x=>costs.includes(x.kind)),
  };
  const q = query.trim().toLowerCase();
  return rows.filter(p=>matchers[quick](p,ops.get(p.id)||[]) &&
    (!q || [p.id,p.order,...p.products.map(t=>t.offer)].some(x=>x.toLowerCase().includes(q))));
}

async function exportRegistry(rows,operations,period,financeReady) {
  const XLSX = await import('xlsx');
  const workbook = XLSX.utils.book_new();
  const values = rows.map(p=>{
    const ops = operations.get(p.id)||[];
    const charges = financeReady||ops.length?amounts(ops):null;
    const financial = new Map([...costs,'total'].map((key,i)=>[postingColumns.length-costs.length-1+i,key]));
    return postingColumns.map(([,render],i)=>financial.has(i) ?
      (charges ? charges[financial.get(i)]/100 : '') : render(p,charges));
  });
  const register = XLSX.utils.aoa_to_sheet([postingColumns.map(([label])=>label),...values]);
  XLSX.utils.book_append_sheet(workbook,register,'Отправления');
  XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([
    ['Отправление','Категория','Артикул','SKU','Товаров','Стоимость, ₽'],
    ...rows.flatMap(p=>p.products.map(x=>[p.id,x.category,x.offer,x.sku,x.qty,x.valueCents==null?'':x.valueCents/100])),
  ]),'Товары');
  const included = new Set(rows.map(p=>p.id));
  const ops = [...operations].filter(([id])=>included.has(id)).flatMap(([,a])=>a);
  XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([
    ['Отправление','Дата','Оригинальный ID','Тип','Начисление','SKU','Артикул','Сумма, ₽','Распределение'],
    ...ops.map(o=>[o.postingId,o.date,o.originalId,o.typeId,o.name,o.sku,o.product?.offer||'',o.cents/100,o.estimated?'Расчётное':'']),
  ]),'Начисления');
  XLSX.writeFile(workbook,'LICIO_FBS_'+period.from+'_'+period.to+'.xlsx');
}

export default function LicioFbs({active}) {
  const user = useAccess();
  const [connectionKey,setConnectionKey] = useState('');
  const [connecting,setConnecting] = useState(false);
  const [copied,setCopied] = useState(false);
  const [now,setNow] = useState(Date.now);
  const today = dayOf(now);
  const [period,setPeriod] = useState(()=>({from:today<firstDay?firstDay:[firstDay,shiftDay(today,-6)].sort().at(-1),to:today}));
  const [loaded,setLoaded] = useState(null);
  const data = loaded?.period === period ? loaded.data : null;
  const [fetchError,setFetchError] = useState('');
  const [actionError,setActionError] = useState('');
  const [loading,setLoading] = useState(false);
  const [queued,setQueued] = useState(false);
  const [warehouseName,setWarehouseName] = useState('');
  const [cats,setCats] = useState([]);
  const [offers,setOffers] = useState([]);
  const [group,setGroup] = useState('warehouse');
  const [order,setOrder] = useState({key:'total',dir:-1});
  const [open,setOpen] = useState({});
  const [quick,setQuick] = useState('all');
  const [search,setSearch] = useState('');
  const [drill,setDrill] = useState(null);
  const dialog = useRef(null);
  const showDetail = (title,rows,ops) => setDrill({title,rows,ops});
  const sources = useMemo(()=>new Map((data?.states||[]).map(s=>[s.stream+':'+s.day,s])),[data]);
  const live = sources.get('live:current');
  const rating = sources.get('rating:current');
  const financeRun = sources.get('financeRun:current');
  const cancellationsThrough = sources.get('cancellations:current')?.at;
  const cancellationsKnown = day => Boolean(sources.get('cancellations:'+day)?.at) || day<dayOf(cancellationsThrough);
  const requestPending = Boolean(sources.get('refresh:current'));
  const allWarehouses = useMemo(()=>report(data,{...period,warehouses:[],cats,offers,measure:'charge'},now),[data,period,cats,offers,now]);
  const r = useMemo(()=>warehouseName
    ? report(data,{...period,warehouses:[warehouseName],cats,offers,measure:'charge'},now) : allWarehouses,
    [data,period,warehouseName,cats,offers,now,allWarehouses]);
  const warehouseRows = useMemo(()=>{
    const groups = grouped(allWarehouses.cohort,allWarehouses.ops,['warehouse']);
    const rows = new Map(groups.map(row=>[row.name,{...row,periodCancels:0}]));
    for (const p of allWarehouses.selected) {
      const day = dayOf(p.cancelAt);
      if (p.status!=='cancelled' || day<period.from || day>period.to) continue;
      const name = warehouse(p);
      if (!rows.has(name)) rows.set(name,{name,...amounts([]),orders:0,shippedLate:0,ops:[],periodCancels:0});
      rows.get(name).periodCancels++;
    }
    return [...rows.values()];
  },[allWarehouses,period]);
  const tariffRates = useMemo(()=>{
    const map = new Map();
    for (const p of allWarehouses.live) {
      if (!p.active || p.onTimeTariffRate == null) continue;
      const name = warehouse(p);
      if (!map.has(name)) map.set(name,new Set());
      map.get(name).add(p.onTimeTariffRate);
    }
    return map;
  },[allWarehouses]);

  const fdays = useMemo(()=>dateRange(period.from,period.to),[period]);
  const postingDays = fdays.filter(d=>sources.get('postings:'+d)?.at).length;
  const financeDays = fdays.filter(d=>sources.get('finance:'+d)?.at).length;
  const postingsReady = postingDays === fdays.length;
  const financeReady = financeDays === fdays.length;
  const readyMoney = financeReady;
  const rows = useMemo(()=>filterRegistry(r.registry,r.registryOps,quick,search,financeReady),[r,quick,search,financeReady]);
  const groupTree = useMemo(()=>grouped(r.cohort,r.ops,groupModes[group]),[r,group]);
  const options = useMemo(()=>{
    const sort = seq=>[...new Set(seq.filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ru'));
    return {warehouses:sort(r.all.map(warehouse)),cats:sort(r.all.flatMap(p=>p.products.map(t=>t.category))),offers:sort(r.all.flatMap(p=>p.products.map(t=>t.offer)))};
  },[r.all]);

  useEffect(()=>{
    if (!active) return undefined;
    let cancelled=false;
    const load = async initial => {
      if (initial) setLoading(true);
      try {
        const response = await getLicioFbs(period);
        if (!cancelled) {setLoaded({period,data:response.data.data});setFetchError('');setQueued(false);}
      } catch(error) {
        if (!cancelled) setFetchError(errorText(error,'Не удалось загрузить данные FBS'));
      } finally { if (!cancelled) setLoading(false); }
    };
    load(true);
    const tick=setInterval(()=>setNow(Date.now()),30000);
    const poll=setInterval(()=>{if(!document.hidden)load(false);},60000);
    return ()=>{cancelled=true;clearInterval(tick);clearInterval(poll);};
  },[active,period]);

  useEffect(()=>{
    if(drill && !dialog.current.open) dialog.current.showModal();
  },[drill]);

  function pickPeriod(from,to) {
    // Календарь принимает произвольный период, API хранит историю с 1 ноября.
    const end = to<firstDay ? firstDay : to>today ? today : to;
    const start = [from,firstDay,shiftDay(end,-366)].sort().at(-1);
    setPeriod(old=>old.from===start && old.to===end ? old : {from:start>end ? end : start,to:end});
  }
  async function createConnection() {
    setConnecting(true);setActionError('');
    try {
      const result = await connectLicioFbs();
      setConnectionKey(result.data.data.credential);
      setCopied(false);
    } catch (error) {setActionError(errorText(error,'Не удалось выпустить ключ сборщика'));}
    finally {setConnecting(false);}
  }
  async function copyConnection() {
    try {await navigator.clipboard.writeText(connectionKey);setCopied(true);}
    catch {setActionError('Не удалось скопировать ключ. Его можно выделить в поле.');}
  }
  async function manualRefresh() {
    setQueued(true);setActionError('');
    try {await refreshLicioFbs();}
    catch(error) {setActionError(errorText(error,'Не удалось запросить обновление'));setQueued(false);}
  }
  async function exportRows() {
    try {setActionError('');await exportRegistry(rows,r.registryOps,period,financeReady);}
    catch {setActionError('Не удалось сохранить Excel');}
  }

  const selectedIds = useMemo(()=>new Set(r.selected.map(p=>p.id)),[r.selected]);
  const atRisk = r.groups.urgent.filter(p=>selectedIds.has(p.id));
  const openWithoutDeadline = r.live.some(p=>selectedIds.has(p.id) && p.active && !p.deadline);
  const knownOrders = postingDays>0 || r.cohort.length>0;
  const cancelledInPeriod = r.selected.filter(p=>p.status==='cancelled' &&
    dayOf(p.cancelAt)>=period.from && dayOf(p.cancelAt)<=period.to);
  const undatedCancels = r.registry.filter(p=>p.status==='cancelled' && !p.cancelAt);
  const dailyOpen = (day,key) => {
    if (financeKey(key)) {
      showDetail('Начисления · '+shortDay(day),[],r.ops.filter(o=>o.dateKey===day&&(key==='total'||o.kind===key)));
      return;
    }
    const items = (key==='cancelled' ? cancelledInPeriod : r.selected).filter(p=>
      key==='cancelled' ? dayOf(p.cancelAt)===day
        : dayOf(p.createdAt)===day && p.status!=='cancelled_from_split_pending' &&
          (key==='ontime' ? p.handedAt && p.overdue===0 : key==='shippedLate' ? p.handedAt && p.overdue>0 : true));
    showDetail('Отправления · '+shortDay(day),items,null);
  };
  function groupRows(nodes,prefix='') {
    return [...nodes].sort((a,b)=>order.dir*(order.key==='name' ? a.name.localeCompare(b.name,'ru') : (a[order.key]??-Infinity)-(b[order.key]??-Infinity)||0)).map(n=>{
      const key=prefix+'/'+n.name, expanded=Boolean(open[key]);
      return <React.Fragment key={key}><tr>
        <th scope="row"><button className="fbs-group-toggle" aria-expanded={expanded} onClick={()=>setOpen(x=>({...x,[key]:!x[key]}))}>
          {expanded?'▾':'▸'} {n.name}</button></th>
        {metrics.map(([k,,format])=><td key={k}>{format(financeKey(k)&&!readyMoney&&!n.ops.length?null:n[k])}</td>)}
      </tr>{expanded&&(n.children.length?groupRows(n.children,key):<tr><td colSpan={metrics.length+1} className="fbs-details-cell">
        <button className="a-btn" onClick={()=>showDetail(n.name,[...new Map(n.rows.map(p=>[p.id,r.byId.get(p.id)])).values()],null)}>Отправления</button>
        <button className="a-btn" onClick={()=>showDetail(n.name+' · начисления',[],n.ops)}>Начисления</button>
      </td></tr>)}</React.Fragment>;
    });
  }
  const lastFinance = [...sources.values()].filter(s=>s.stream==='finance'&&s.at).map(s=>s.at).sort().at(-1);
  const errors = [...new Set([...sources.values()].map(s=>s.error).filter(Boolean))];
  const summaryMetric = (key,value,format) => format(financeKey(key)?(readyMoney||r.ops.length?value:null)
    : (postingsReady||r.cohort.length?value:null));
  const summary = r.summary;

  return <main className="mpui fbs-page">
    <header className="fbs-header">
      <div><h1>Контроль FBS</h1><p className="fbs-muted">LICIO Ozon</p></div>
      <DateRangePicker from={period.from} to={period.to} onChange={pickPeriod} today={today} minDate={firstDay}/>
      <div className="fbs-refresh"><button className="a-btn" disabled={queued||requestPending} onClick={manualRefresh}>
        {queued||requestPending?'Обновление запрошено':'Обновить данные'}</button>
        <div className="fbs-muted">Отправления · {dateTime(live?.at)} МСК<br/>Начисления · {dateTime(financeRun?.at||lastFinance)} МСК</div>
      </div>
    </header>
    {(actionError||fetchError||errors.length>0) && <div className="fbs-error" role="status">{[actionError,fetchError,...errors.slice(0,3)].filter(Boolean).join(' · ')}</div>}
    {!data && loading && <p className="fbs-muted">Загружаем данные…</p>}
    {live?.at && now-Date.parse(live.at)>30*60000 && <div className="fbs-error" role="status">Отправления не обновлялись больше 30 минут. Показан последний снимок.</div>}
    {data && !live?.at && !financeDays && <section className="fbs-card">
      <div className="fbs-section-title"><h2>Подключение сборщика</h2>
        {user?.role==='owner' && !connectionKey && <button className="a-btn" disabled={connecting} onClick={createConnection}>
          {connecting?'Выпускаем…':sources.get('connector:current')?'Выпустить новый ключ':'Выпустить ключ сборщика'}</button>}</div>
      <p className="fbs-muted">Первый снимок LICIO ещё не получен.</p>
      {connectionKey && <div className="fbs-filters">
        <input readOnly type="password" className="fbs-input" value={connectionKey} aria-label="Ключ сборщика LICIO"/>
        <button className="a-btn" onClick={copyConnection}>{copied?'Ключ скопирован':'Скопировать ключ'}</button>
      </div>}
    </section>}

    <section className="fbs-card">
      <div className="fbs-section-title">
        <Segment label="Склад" value={warehouseName} onChange={setWarehouseName}
          options={[[ '', 'Все склады'],...options.warehouses.map(w=>[w,w])]}/>
        <div className="fbs-account-index">
          <span className="fbs-muted" title={rating?.data?.indexFrom ? rating.data.indexFrom+' — '+rating.data.indexTo : undefined}>
            Индекс ошибок LICIO Ozon</span>
          <strong>{Number.isFinite(rating?.data?.index)?number.format(rating.data.index)+'%':noData}</strong>
        </div>
      </div>
      <div className="fbs-section-title">
        <span className="fbs-muted">{warehouseName
          ? 'Тариф для отгрузки вовремя · '+tariffLabel(warehouseName,tariffRates.get(warehouseName))
          : 'Тарифы указаны в сравнении складов'}</span>
        <div className="fbs-filters">
          <Multi name="Категория" options={options.cats} value={cats} onChange={setCats}/>
          <Multi name="Артикул" options={options.offers} value={offers} onChange={setOffers} searchable/>
        </div>
      </div>
      <div className="fbs-tiles">
        {activityMetrics.map(([key,label])=><div className="fbs-tile" key={key}>
          <div>{label}</div><strong>{key==='cancelled' && cancelledInPeriod.length>0
            ? <button className="fbs-number" onClick={()=>showDetail('Отменённые отправления',cancelledInPeriod,null)}>{count(cancelledInPeriod.length)}</button>
            : key==='cancelled' ? (fdays.every(cancellationsKnown) ? '0' : '—')
            : knownOrders ? count(summary[key]) : noData}</strong>
          {key==='cancelled' && cancelledInPeriod.length>0 && <small className="fbs-muted">Продавец · {count(cancelledInPeriod.filter(p=>p.sellerCancel).length)}</small>}
        </div>)}
      </div>
      {undatedCancels.length>0 && <button className="fbs-number fbs-muted" onClick={()=>showDetail('Отмены без подтверждённой даты',undatedCancels,null)}>
        Отмены без подтверждённой даты · {count(undatedCancels.length)}
      </button>}
      <div className="fbs-filters">
        <span className="fbs-urgent">Риск просрочки сейчас</span>
        {live?.at && atRisk.length>0
          ? <button className="fbs-number" onClick={()=>showDetail('До отгрузки менее 2 часов',atRisk,null)}>{count(atRisk.length)}</button>
          : <strong>{live?.at && !openWithoutDeadline ? '0' : noData}</strong>}
        <span className="fbs-muted">До дедлайна менее 2 ч · независимо от периода</span>
      </div>
      <div className="fbs-fees">
        <div className="fbs-section-title"><h2>Начислено Ozon</h2><strong>{summaryMetric('total',summary.total,money)}</strong></div>
        <div className="fbs-fee-items">
          {feeMetrics.filter(([key])=>key!=='total' && (key!=='other'||summary.other!==0)).map(([key,label])=><span key={key}>
            {label} <b>{summaryMetric(key,summary[key],money)}</b>
          </span>)}
        </div>
        {r.ops.some(o=>o.kind==='unclassified') && <button className="fbs-number" onClick={()=>showDetail('Начисления для сверки',[],r.ops.filter(o=>o.kind==='unclassified'))}>
          Операции для сверки · {money(summary.unclassified)}</button>}
      </div>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>По дням</h2>
        <span className="fbs-muted">Данные за {postingDays}/{fdays.length} дн. по отправлениям · {financeDays}/{fdays.length} дн. по начислениям</span>
      </div>
      <p className="fbs-muted">Заказы и сроки отгрузки по дате заказа. Отмены по подтверждённой дате отмены. Списания по дате начисления. Дни по Москве, время отгрузки в реестре по часовому поясу склада.</p>
      <div className="fbs-scroll"><table className="a-t no-sh fbs-detail-table"><thead><tr>
        <th>Дата</th>{activityMetrics.map(([key,label])=><th key={key}>{label}</th>)}
        {feeMetrics.map(([key,label])=><th key={key}>{label}, ₽</th>)}
      </tr></thead><tbody>{[...r.daily].reverse().map(d=>{
        const ordersAvailable = !!sources.get('postings:'+d.day)?.at || d.count>0;
        const cancelled = r.events.get(d.day)?.cancelled || 0;
        const moneyAvailable = !!sources.get('finance:'+d.day)?.at;
        return <tr key={d.day}><th scope="row"><button className="fbs-number" onClick={()=>dailyOpen(d.day,'count')}>{shortDay(d.day)}</button></th>
          {activityMetrics.map(([key])=>{
            const value = key==='cancelled' ? cancelled : d[key];
            return <td key={key}>{(key==='cancelled' ? cancellationsKnown(d.day) : ordersAvailable) || value>0
              ? <button className="fbs-number" onClick={()=>dailyOpen(d.day,key)}>{count(value)}</button> : '—'}</td>;
          })}
          {feeMetrics.map(([key])=><td key={key}>{moneyAvailable || d[key]!==0
            ? <button className="fbs-number" onClick={()=>dailyOpen(d.day,key)}>{money(d[key])}</button> : '—'}</td>)}
        </tr>;
      })}</tbody></table></div>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Сравнение складов</h2></div>
      <p className="fbs-muted">Условия методов сверены 04.12.2026. Ставки по отправлениям обновляются, когда их передаёт Ozon.
        Доля просрочек среди отправлений с известным сроком и фактом отгрузки. Доля отмен среди отправлений, оформленных за период.
        Отдельные штрафы показываем после начисления. Общие списания за нарушения Ozon показывает без разбивки.</p>
      <div className="fbs-scroll"><table className="a-t no-sh fbs-detail-table">
        <thead><tr>{['Склад','Тариф вовремя','Заказы','Просрочки','Отмены по дате','Доля отмен по заказам',...feeMetrics.map(([,label])=>label)].map(label=><th key={label}>{label}</th>)}</tr></thead>
        <tbody>{warehouseRows.map(row=><tr key={row.name}>
          <th scope="row"><button className="fbs-number" onClick={()=>setWarehouseName(row.name)}>{row.name}</button></th>
          <td>{tariffLabel(row.name,tariffRates.get(row.name))}</td><td>{count(row.orders)}</td>
          <td>{count(row.shippedLate)} · {percent(row.latePct)}</td>
          <td>{row.periodCancels || fdays.every(cancellationsKnown) ? count(row.periodCancels) : '—'}</td>
          <td>{percent(row.cancelPct)}</td>
          {feeMetrics.map(([key])=><td key={key}>
            {row[key]!==0 ? <button className="fbs-number" onClick={()=>showDetail(row.name+' · начисления',[],row.ops.filter(o=>key==='total'||o.kind===key))}>{money(row[key])}</button>
              : financeReady && !(['cancelFee','lateFee'].includes(key) && row.other) ? money(0) : '—'}
          </td>)}
        </tr>)}</tbody>
      </table></div>
      {!warehouseRows.length && <p className="fbs-muted">За выбранный период данных для сравнения пока нет.</p>}
    </section>

    <section className="fbs-card">
      <h2>Детализация расходов</h2>
      <div className="fbs-section-title">
        <Segment label="Группировка" value={group} onChange={key=>{setGroup(key);setOpen({});}} options={names}/></div>
      <div className="fbs-scroll"><table className="a-t no-sh fbs-detail-table"><thead><tr>
        {[['name',names[group]],...metrics].map(([key,label])=><th key={key} aria-sort={order.key===key?(order.dir>0?'ascending':'descending'):'none'}>
          <button className="fbs-number" onClick={()=>setOrder({key,dir:order.key===key?-order.dir:key==='name'?1:-1})}>
            {label}{order.key===key?(order.dir>0?' ↑':' ↓'):''}</button>
        </th>)}
      </tr></thead><tbody>{groupRows(groupTree)}<tr className="fbs-total"><th scope="row">Итого</th>
        {metrics.map(([k,,format])=><td key={k}>{summaryMetric(k,summary[k],format)}</td>)}
      </tr></tbody></table></div>
      <p className="fbs-muted">Расчётные доли начислений распределены по стоимости товаров. Отправление с несколькими артикулами учитывается в каждой подходящей строке, в итоге — один раз.</p>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Реестр отправлений</h2><button className="a-btn" disabled={!rows.length} onClick={exportRows}>Скачать Excel</button></div>
      <div className="fbs-filters"><Segment label="Быстрый фильтр реестра" value={quick} onChange={setQuick} options={quickLabels}/>
        <input className="fbs-input" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Номер заказа, отправления или артикул" aria-label="Поиск по отправлениям"/></div>
      <Registry rows={rows} operations={r.registryOps} complete={postingsReady} financeVisible={financeReady}/>
    </section>

    <dialog className="fbs-dialog" ref={dialog} onClose={()=>setDrill(null)}>
      {drill&&<><div className="fbs-section-title"><h2>{drill.title}</h2><form method="dialog"><button className="a-btn">Закрыть</button></form></div>
        {drill.ops ? <AccrualTable items={drill.ops}/> : <Registry key={drill.title} rows={drill.rows} operations={r.registryOps} complete compact financeVisible={financeReady}/>}</>}
    </dialog>
  </main>;
}
