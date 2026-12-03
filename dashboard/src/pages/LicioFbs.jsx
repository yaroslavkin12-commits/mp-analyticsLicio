import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { connectLicioFbs, getLicioFbs, refreshLicioFbs } from '../api';
import {
  amounts, categories, costs, dayOf, firstDay, dateRange, grouped, operationalLabels, partyLabels, quickLabels,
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
const colors = {extended:'#8f83f7',lateFee:'#f97468',cancelFee:'#e7a547',other:'#59a5dd',overdue:'#f97468',cancelled:'#e7a547'};
const groupModes = {warehouse:['warehouse','category','offer'],category:['category','offer'],offer:['offer']};
const names = {warehouse:'Склады',category:'Категории',offer:'Артикулы'};
const metrics = [
  ['turnover','Оборот',money], ['count','Отправлений',count], ['overdue','Просрочено',count], ['latePct','Просрочено, %',percent],
  ['cancelled','Отменил продавец',count], ['cancelPct','Отменено, %',percent],
  ...costs.map(key=>[key,categories[key],money]), ['total','Итого',money], ['lossPct','Расходы от оборота',percent],
];
const periodOptions = [['today','Сегодня'],['yesterday','Вчера'],['7','7 дней'],['14','14 дней'],['30','30 дней'],['custom','Свой период']];
const financeKey = key => [...costs,'total','lossPct'].includes(key);
const dateTime = (value, zone) => {
  if (!value) return noData;
  const opts = {dateStyle:'short',timeStyle:'short',timeZone:zone || 'Europe/Moscow'};
  try { return new Intl.DateTimeFormat('ru-RU',opts).format(new Date(value)); }
  catch { return new Intl.DateTimeFormat('ru-RU',{...opts,timeZone:'Europe/Moscow'}).format(new Date(value)); }
};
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
  ['Срок отгрузки',p=>dateTime(p.deadline,p.zone)], ['Передано Ozon',p=>dateTime(p.handedAt,p.zone)],
  ['До дедлайна',p=>p.active?duration(p.remaining==null?null:Math.max(0,p.remaining)):'—'], ['Просрочка',p=>duration(p.overdue)],
  ['Время отмены',p=>p.cancelAt?dateTime(p.cancelAt,p.zone):p.cancelObservedAt?dateTime(p.cancelObservedAt,p.zone)+' · замечено':p.status==='cancelled'?noData:'—'],
  ['Причина отмены',p=>p.cancelReason||(p.status==='cancelled'?noData:'—')],
  ['Ответственная сторона',p=>partyLabels[p.cancelParty]||(p.status==='cancelled'?noData:'—')],
  ...[...costs,'total'].map(key=>[categories[key]||'Расходы всего',(_,op)=>money(op?.[key])]),
];

function Registry({rows,operations,complete, compact=false, financeVisible=complete}) {
  const [expanded,setExpanded] = useState(new Set());
  const [page,setPage] = useState(0);
  const pageSize = compact ? 15 : 30;
  const current = Math.min(page,Math.max(0,Math.ceil(rows.length/pageSize)-1));
  const currentRows = rows.slice(current*pageSize,(current+1)*pageSize);
  return <>
    <div className="fbs-scroll fbs-registry"><table className="a-t no-sh">
      <thead><tr><th aria-label="Финансовые операции"/>{postingColumns.map(([label])=><th key={label}>{label}</th>)}</tr></thead>
      <tbody>{currentRows.map(p=>{
        const isOpen=expanded.has(p.id);
        const ops=operations.get(p.id)||[];
        const balances=financeVisible||ops.length ? amounts(ops):null;
        return <React.Fragment key={p.id}><tr className={p.active&&p.overdue>0?'fbs-late':p.urgent?'fbs-urgent':''}>
          <td><button className="fbs-disclose" aria-label={'Операции '+p.id} aria-expanded={isOpen}
            onClick={()=>setExpanded(old=>{const next=new Set(old); if(next.has(p.id))next.delete(p.id);else next.add(p.id);return next;})}>{isOpen?'▾':'▸'}</button></td>
          {postingColumns.map(([label,render])=><td key={label} title={label==='Статус'?p.status:undefined}>{render(p,balances)}</td>)}
        </tr>{isOpen&&<tr><td className="fbs-details-cell" colSpan={postingColumns.length+1}><AccrualTable items={ops}/></td></tr>}</React.Fragment>;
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
    all:()=>true, awaiting:p=>p.active&&p.status==='awaiting_deliver', urgent:p=>p.urgent, overdue:p=>p.overdue>0, cancelled:p=>p.sellerCancel,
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

function DynamicsChart({rows,keys,labels}) {
  return <ResponsiveContainer width="100%" height={178}><BarChart data={rows} margin={{top:8,right:8,left:0,bottom:0}}>
    <CartesianGrid vertical={false} stroke="var(--a-border)"/>
    <XAxis dataKey="day" tickFormatter={shortDay} tick={{fontSize:11}} minTickGap={23}/>
    <YAxis width={48} tick={{fontSize:11}}/>
    <Tooltip labelFormatter={shortDay} contentStyle={{background:'var(--a-card)',borderColor:'var(--a-border)'}} cursor={{fill:'transparent'}}/>
    <Legend wrapperStyle={{fontSize:11}}/>
    {keys.map(key=><Bar key={key} stackId="days" dataKey={key} name={labels[key]} fill={colors[key]} isAnimationActive={false}/>)}
  </BarChart></ResponsiveContainer>;
}

export default function LicioFbs({active}) {
  const user = useAccess();
  const [connectionKey,setConnectionKey] = useState('');
  const [connecting,setConnecting] = useState(false);
  const [copied,setCopied] = useState(false);
  const [now,setNow] = useState(Date.now);
  const today = dayOf(now);
  const [period,setPeriod] = useState(()=>({from:today<firstDay?firstDay:[firstDay,shiftDay(today,-6)].sort().at(-1),to:today}));
  const [preset,setPreset] = useState('7');
  const [draft,setDraft] = useState(period);
  const [datesError,setDatesError] = useState('');
  const [data,setData] = useState(null);
  const [fetchError,setFetchError] = useState('');
  const [actionError,setActionError] = useState('');
  const [loading,setLoading] = useState(false);
  const [queued,setQueued] = useState(false);
  const [warehouses,setWarehouses] = useState([]);
  const [cats,setCats] = useState([]);
  const [offers,setOffers] = useState([]);
  const [measure,setMeasure] = useState('charge');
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
  const requestPending = Boolean(sources.get('refresh:current'));
  const r = useMemo(()=>report(data,{...period,warehouses,cats,offers,measure},now),[data,period,warehouses,cats,offers,measure,now]);
  const fdays = useMemo(()=>dateRange(period.from,period.to),[period]);
  const postingDays = fdays.filter(d=>sources.get('postings:'+d)?.at).length;
  const financeDays = fdays.filter(d=>sources.get('finance:'+d)?.at).length;
  const postingsReady = postingDays === fdays.length;
  const financeReady = financeDays === fdays.length;
  const readyMoney = measure === 'charge' ? financeReady : false;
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
        if (!cancelled) {setData(response.data.data);setFetchError('');setQueued(false);}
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

  function pickPeriod(value) {
    setPreset(value);
    if(value==='custom')return;
    const to=value==='yesterday'?shiftDay(today,-1):today;
    const next={from:value==='yesterday'?to:[firstDay,shiftDay(today,-(Number(value)||1)+1)].sort().at(-1),to};
    setDraft(next);setPeriod(next);setDatesError('');
  }
  function applyDates(event) {
    event.preventDefault();
    if (!draft.from || !draft.to || draft.from<firstDay || draft.to>today || draft.from>draft.to ||
      Date.parse(draft.to)-Date.parse(draft.from)>366*864e5) {
      setDatesError('Выберите период не длиннее года, начиная с 01.11.2026.');
      return;
    }
    setPeriod(draft);setDatesError('');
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

  const openWithoutDeadline = r.all.filter(p=>p.active&&!p.deadline).length;
  const liveWarehouses = [...new Set(Object.values(r.groups).flat().map(warehouse))].sort((a,b)=>a.localeCompare(b,'ru'));
  const liveMetric = (key,items) => live?.at ? items.length ?
    <button className={'fbs-number fbs-'+key} onClick={()=>showDetail(operationalLabels[key],items,null)}>{count(items.length)}</button>
    : <span className="fbs-muted">{key==='cancelled'||(['urgent','overdue'].includes(key)&&openWithoutDeadline)?noData:'0'}</span> : <span className="fbs-muted">—</span>;
  const chartDays = r.daily.map(d=>{
    const known = Boolean(sources.get('postings:'+d.day)?.at);
    const value = measure==='event' ? (r.events.get(d.day)||{overdue:0,cancelled:0}) : d;
    return {day:d.day,overdue:known?value.overdue:null,cancelled:known?value.cancelled:null};
  });
  const financeChart = r.daily.map(d=>({day:d.day,...Object.fromEntries(costs.map(k=>[k,(measure==='charge' ? sources.get('finance:'+d.day)?.at : r.ops.some(o=>o.dateKey===d.day)) ? d[k]/100 : null]))}));
  const dailyOpen = (day,key) => {
    const rowPredicate = measure==='event' && key==='overdue' ? p=>p.overdue>0&&dayOf(p.deadline)===day
      : measure==='event' && key==='cancelled' ? p=>p.sellerCancel&&dayOf(p.cancelAt||p.cancelObservedAt)===day
      : p=>dayOf(p.createdAt)===day&&(key==='overdue'?p.overdue>0:key==='cancelled'?p.sellerCancel:true);
    if (financeKey(key)) showDetail('Начисления · '+shortDay(day),[],r.ops.filter(o=>o.dateKey===day&&(key==='total'||o.kind===key)));
    else showDetail('Отправления · '+shortDay(day),r.selected.filter(rowPredicate),null);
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
      <div className="fbs-section-title"><h2>Оперативный контроль</h2><span className="fbs-muted">Без фильтра по периоду</span></div>
      <div className="fbs-tiles">{Object.entries(operationalLabels).map(([key,label])=><div key={key} className="fbs-tile">
        <div>{label}</div><strong>{liveMetric(key,r.groups[key])}</strong>
      </div>)}</div>
      {liveWarehouses.length>0 && <div className="fbs-scroll"><table className="a-t no-sh fbs-live-table">
        <thead><tr><th>Склад</th>{['packaging','awaiting','urgent','overdue','ontime'].map(key=><th key={key}>{operationalLabels[key]}</th>)}</tr></thead>
        <tbody>{liveWarehouses.map(w=><tr key={w}><th scope="row">{w}</th>
          {['packaging','awaiting','urgent','overdue','ontime'].map(key=><td key={key}>{liveMetric(key,r.groups[key].filter(p=>warehouse(p)===w))}</td>)}
        </tr>)}</tbody>
      </table></div>}
      {live?.at && <p className="fbs-muted">Дедлайны сравниваются по времени Ozon. Даты на складах без часового пояса показываются по Москве. Если Ozon не передал время отмены, в реестре указано время, когда сервис её заметил. {openWithoutDeadline>0 && `Ozon не передал дедлайн по ${openWithoutDeadline} активным отправлениям.`}</p>}
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Исторические данные</h2><span className="fbs-muted">Часовой пояс периода · Москва</span></div>
      <div className="fbs-filters">
        <Segment label="Период" value={preset} onChange={pickPeriod} options={periodOptions}/>
        <Multi name="Склад" options={options.warehouses} value={warehouses} onChange={setWarehouses}/>
        <Multi name="Категория" options={options.cats} value={cats} onChange={setCats}/>
        <Multi name="Артикул" options={options.offers} value={offers} onChange={setOffers} searchable/>
      </div>
      {preset==='custom'&&<form className="fbs-filters fbs-dates" onSubmit={applyDates}>
        {['from','to'].map((key,i)=><label key={key}>{i?'По':'С'} <input type="date" className="fbs-input" min={firstDay} max={today}
          value={draft[key]} onChange={e=>setDraft({...draft,[key]:e.target.value})}/></label>)}
        <button type="submit" className="a-btn">Применить</button>{datesError&&<span className="fbs-error">{datesError}</span>}
      </form>}
      <div className="fbs-filters fbs-dates">
        <span className="fbs-muted">Списания</span>
        <Segment label="Дата списаний" value={measure} onChange={setMeasure} options={{charge:'По начислению',event:'По нарушению'}}/>
        <span className="fbs-muted">Загружено дней · отправления {postingDays}/{fdays.length} · начисления {financeDays}/{fdays.length}</span>
      </div>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Финансовая сводка</h2><span className="fbs-muted">{period.from} — {period.to}</span></div>
      <div className="fbs-finance">
        <div className="fbs-loss"><span>Дополнительные расходы</span><strong>{summaryMetric('total',summary.total,money)}</strong>
          <small>{summaryMetric('lossPct',summary.lossPct,percent)} от стоимости заказанных товаров</small></div>
        <div className="fbs-metrics">{[
          ['count','Отправлений',count],['overdue','Просрочено',count],['latePct','Доля просроченных',percent],
          ['cancelled','Отменено продавцом',count],['cancelPct','Доля отменённых',percent],['problems','Проблемных отправлений',count],
          ...costs.map(k=>[k,categories[k],money]),
        ].map(([key,label,format])=><div key={key}><span>{label}</span><b>{summaryMetric(key,summary[key],format)}</b></div>)}
          <div><span title={rating?.data?.indexFrom ? rating.data.indexFrom+' — '+rating.data.indexTo : undefined}>Индекс ошибок Ozon · текущее окно</span><b>{Number.isFinite(rating?.data?.index)?number.format(rating.data.index)+'%':noData}</b></div>
          {r.ops.some(o=>o.kind==='discount') && <div><span>{categories.discount}</span><b>{money(summary.discount)}</b></div>}
          {r.ops.some(o=>o.kind==='unclassified') && <div><button className="fbs-number" onClick={()=>showDetail('Начисления для сверки',[],r.ops.filter(o=>o.kind==='unclassified'))}>
            Требует сверки</button><b>{money(summary.unclassified)}</b></div>}
        </div>
      </div>
      <p className="fbs-muted">{!postingsReady||!readyMoney?'Показаны суммы по загруженным данным. ':''}
        {measure==='event'?'По дате нарушения доступны связанные штрафы с подтверждённой датой. Сборы и другие операции видны по дате начисления. ':''}
        {summary.unknownLate||summary.unknownCancel?`Неизвестен срок или факт по ${summary.unknownLate}, сторона отмены по ${summary.unknownCancel} отправлениям. `:''}
        Скидки и операции для сверки показаны отдельно.
      </p>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Динамика по дням</h2>
        <span className="fbs-muted">{measure==='event'?'События по дате нарушения · доли по дате заказа':'Отправления и доли по дате заказа'}</span></div>
      {(postingDays>0||financeDays>0)&&<div className="fbs-charts">
        <div><h3>Просрочки и отмены</h3><DynamicsChart rows={chartDays} keys={['overdue','cancelled']} labels={{overdue:'Просрочки',cancelled:'Отмены продавца'}}/></div>
        <div><h3>Дополнительные расходы, ₽</h3><DynamicsChart rows={financeChart} keys={costs} labels={categories}/></div>
      </div>}
      <div className="fbs-scroll"><table className="a-t no-sh fbs-detail-table"><thead><tr>
        <th>Дата</th>{metrics.filter(([k])=>!['turnover','lossPct'].includes(k)).map(([k,label])=><th key={k}>{label}</th>)}
      </tr></thead><tbody>{r.daily.map(d=>{
        const postingAvailable=!!sources.get('postings:'+d.day)?.at;
        const entryFinance=!!sources.get('finance:'+d.day)?.at;
        return <tr key={d.day}><th scope="row"><button className="fbs-number" onClick={()=>dailyOpen(d.day,'count')}>{shortDay(d.day)}</button></th>
          {metrics.filter(([k])=>!['turnover','lossPct'].includes(k)).map(([k,,format])=>{
            const event = measure==='event'&&['overdue','cancelled'].includes(k);
            const available = financeKey(k)?(measure==='charge'?entryFinance:r.ops.some(o=>o.dateKey===d.day)):postingAvailable;
            const value=event?r.events.get(d.day)?.[k]||0:d[k];
            const clickKey=k==='latePct'?'overdue':k==='cancelPct'?'cancelled':k;
            return <td key={k}>{available&&value!=null?<button className="fbs-number" onClick={()=>dailyOpen(d.day,clickKey)}>{format(value)}</button>:noData}</td>;
          })}
        </tr>;
      })}</tbody></table></div>
    </section>

    <section className="fbs-card">
      <div className="fbs-section-title"><h2>Детализация расходов</h2>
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
