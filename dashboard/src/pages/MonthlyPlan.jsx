import React, { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { getMonthlyPlan, saveMonthlyPlan } from '../api';
import { useReadOnly } from '../lib/AccessContext';
import MonthlyPlanBoard, { marketName } from './MonthlyPlanBoard';
import './ads2.css';
import './monthlyPlan.css';

const SEP = ' / ';
const monthNow = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit' }).format(new Date());
const message = error => error.response?.data?.error || error.message;

function GoalEditor({ goal, month, category, market, volume, onSave, onClose }) {
  const [orders, setOrders] = useState(goal?.orders ?? '');
  const [payout, setPayout] = useState(goal?.payout ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSave({ orders: Number(orders), payout: Number(payout), revision: goal?.revision ?? 0 });
      onClose();
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <form className="a-card mp-plan-section mp-plan-editor" onSubmit={submit}>
    <h2>План на месяц</h2>
    <p>{month} · {marketName[market]} · {category || 'Все категории'}</p>
    <div className="mp-plan-fields">
      <label>{volume === 'buyouts' ? 'Выкупы' : 'Заказы'} за месяц, шт.<input type="number" value={orders} onChange={e => setOrders(e.target.value)} required min="0" max="100000000" step="1" /></label>
      <label>Среднее поступление за выкуп, ₽<input type="number" value={payout} onChange={e => setPayout(e.target.value)} required min="0.01" max="100000000" step="0.01" /></label>
    </div>
    {error && <p role="alert" className="mp-plan-error">{error}</p>}
    <div className="mp-plan-controls"><button type="submit" className="a-btn primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить месяц'}</button><button type="button" className="a-btn" disabled={busy} onClick={onClose}>Отмена</button></div>
  </form>;
}

export default function MonthlyPlan({ active = true, cabinet, onHistory, onTable }) {
  const readOnly = useReadOnly();
  const [bundle, setBundle] = useState(() => cabinet.replace(/_wb$/, ''));
  const [month, setMonth] = useState(monthNow);
  const [category, setCategory] = useState('');
  const [market, setMarket] = useState('all');
  const [volume, setVolume] = useState('orders');
  const [editing, setEditing] = useState(false);
  const [state, setState] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([bundle, month, category, volume]);
  const data = state?.key === key ? state.data : null;
  const error = state?.key === key ? state.error : '';
  const fallbackBundle = {id:bundle, label:bundle};
  const bundles = state?.data?.bundles || (bundle === 'all' ? [] : [fallbackBundle]);
  const paths = state?.data?.categories || [];
  const top = category.split(SEP)[0] || '';
  const tops = [...new Set([...paths.map(p => p.split(SEP)[0]), ...(top ? [top] : [])])];
  const subs = paths.filter(p=>top && p.startsWith(top + SEP));
  const markets = [...new Set((state?.data?.shops || []).map(s => s.platform))];
  const selectedMarket = markets.includes(market) ? market : 'all';
  const goal = data?.goals[selectedMarket];

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    getMonthlyPlan({ bundle, month, category, volume }, controller.signal).then(result => {
      if (!controller.signal.aborted) setState({ key, data: result.data.data });
    }).catch(e => {
      if (!controller.signal.aborted) setState(s => ({ ...s, key, data: s?.key === key ? s.data : null, error: message(e) }));
    });
    return () => controller.abort();
  }, [active, key, bundle, month, category, volume, refresh]);

  const change = (setter,value) => { setter(value); setEditing(false); };
  async function save(values) {
    const result = await saveMonthlyPlan({ bundle, month, category, market:selectedMarket, volume, ...values });
    const target = result.data.data;
    setState(current => {
      if (current?.key !== key || !current.data) return current;
      const goals = { ...current.data.goals, [selectedMarket]: target };
      return { ...current, data: { ...current.data, goals, goalsByPath: { ...current.data.goalsByPath, [category]:goals } } };
    });
  }

  return <div className="mpui op-page mp-plan">
    <div className="page-sticky mp-plan-heading">
      <div className="mp-plan-heading-row">
        <h1>План / Факт</h1>
        <div className="mp-plan-controls">
          <input type="month" aria-label="Месяц плана" value={month} onChange={e => { if(e.target.value) change(setMonth,e.target.value); }} />
          {!readOnly && <button className="a-btn primary mp-plan-configure" disabled={!data || editing} onClick={() => setEditing(true)}><Settings size={16} aria-hidden="true" />Настроить план</button>}
        </div>
      </div>
      <div className="mp-plan-controls mp-plan-filter-row">
        <div className="op-market-filter" role="group" aria-label="Площадка">{['all',...markets].map(m=><button key={m} className={m===selectedMarket?'active':''} aria-pressed={m===selectedMarket} onClick={()=>change(setMarket,m)}>{m==='all'?'Все':marketName[m]}</button>)}</div>
        <select aria-label="Кабинеты" value={bundle} onChange={e=>{change(setBundle,e.target.value);setCategory('');setMarket('all');}}><option value="all">Все кабинеты</option>{bundles.map(b=><option key={b.id} value={b.id}>{b.label}</option>)}</select>
        <select aria-label="Категория" value={top} onChange={e=>change(setCategory,e.target.value)}><option value="">Категория</option>{tops.map(p=><option key={p}>{p}</option>)}</select>
        <select aria-label="Подкатегория" value={category===top?'':category} disabled={!top} onChange={e=>change(setCategory,e.target.value||top)}><option value="">Подкатегория</option>{subs.map(p=><option key={p} value={p}>{p.slice(top.length+SEP.length)}</option>)}</select>
        <div className="a-seg" role="group" aria-label="Что считаем в штуках">{[['orders','Заказы'],['buyouts','Выкупы']].map(([id,label])=><button key={id} type="button" className={volume===id?'on':''} aria-pressed={volume===id} onClick={()=>change(setVolume,id)}>{label}</button>)}</div>
        <button className="a-btn ghost" onClick={onTable}>Таблица</button>
        <button className="a-btn ghost" onClick={onHistory}>Прежние планы</button>
      </div>
    </div>
    {error && <p role="alert" className="mp-plan-error">{error} <button className="a-btn" onClick={() => setRefresh(v => v + 1)}>Повторить</button></p>}
    {!data && !error && <p role="status">Загружаем заказы и начисления…</p>}
    {data && <>
      {editing && <GoalEditor key={key+selectedMarket} goal={goal} month={month} category={category} market={selectedMarket} volume={volume} onSave={save} onClose={()=>setEditing(false)} />}
      <MonthlyPlanBoard key={key} data={data} shops={data.shops.filter(s=>selectedMarket==='all'||s.platform===selectedMarket)} market={selectedMarket} category={category} volume={volume} onMarket={m=>change(setMarket,m)} onPath={p=>change(setCategory,p)} />
    </>}
  </div>;
}
