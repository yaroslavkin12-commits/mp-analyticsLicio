import React, { useEffect, useMemo, useState } from 'react';
import { getMonthlyPlan, saveMonthlyPlan } from '../api';
import { useReadOnly } from '../lib/AccessContext';
import { planDays, planPeriod } from '../lib/monthlyPlan';
import './ads2.css';
import './monthlyPlan.css';

const fmt = value => Number.isFinite(value) ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(value) : '—';
const rub = value => Number.isFinite(value) ? `${fmt(value)} ₽` : '—';
const shortDate = date => date ? date.slice(8) + '.' + date.slice(5, 7) : '—';
const signed = (value, formatter = fmt) => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${formatter(value)}` : '—';
const marketName = { all: 'Все площадки', ozon: 'Ozon', wb: 'Wildberries' };
const monthNow = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit' }).format(new Date());
const message = error => error.response?.data?.error || error.message;
const selectionOf = (shops, market) => shops.filter(shop => market === 'all' || market === shop.platform);

function GoalEditor({ goal, month, category, market, onSave, onClose }) {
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
      <label>Заказы за месяц, шт.<input type="number" value={orders} onChange={e => setOrders(e.target.value)} required min="0" max="100000000" step="1" /></label>
      <label>Среднее поступление за выкуп, ₽<input type="number" value={payout} onChange={e => setPayout(e.target.value)} required min="0.01" max="100000000" step="0.01" /></label>
    </div>
    {error && <p role="alert" className="mp-plan-error">{error}</p>}
    <div className="mp-plan-controls"><button type="submit" className="a-btn primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить месяц'}</button><button type="button" className="a-btn" disabled={busy} onClick={onClose}>Отмена</button></div>
  </form>;
}

function DailyChart({ days, metric }) {
  const money = metric === 'payout';
  const measure = money ? 'mean' : 'orders';
  const plan = money ? 'payoutGoal' : 'orderGoal';
  const display = money ? rub : fmt;
  const values = days.flatMap(d => [d[measure], d[plan]]).filter(Number.isFinite);
  const low = Math.min(0, ...values), high = Math.max(1, ...values);
  const size = value => Number.isFinite(value) && value !== 0 ? Math.max(1, Math.abs(value) / (high - low) * 100) : 0;
  const zero = -low / (high - low) * 100;
  const bar = value => ({ height: size(value) + '%', bottom: (value < 0 ? zero - size(value) : zero) + '%' });
  return <>
    <div className="mp-plan-legend"><span>План</span><strong>Факт</strong></div>
    <div className="mp-plan-chart-scroll">
      <div className="mp-plan-chart" style={{ '--columns': days.length }} role="img" aria-label={money ? 'Поступление за выкуп по дням. Числа доступны в таблице под графиком.' : 'План и факт заказов по дням. Числа доступны в таблице под графиком.'}>
        {days.map(day => <div key={day.date} className="mp-plan-column" title={`${shortDate(day.date)} · План ${display(day[plan])} · Факт ${display(day[measure])}`}>
          <div className="mp-plan-bars"><i className="mp-plan-zero" style={{ bottom: zero + '%' }} /><i className="mp-plan-planbar" style={bar(day[plan])} /><i className="mp-plan-factbar" style={bar(day[measure])} /></div>
          <span>{shortDate(day.date)}</span>
        </div>)}
      </div>
    </div>
    <details className="mp-plan-days"><summary>Цифры по дням</summary>
      <div className="mp-plan-scroll"><table className="mp-plan-table"><thead><tr><th>Дата</th><th>Заказы · план</th><th>Заказы · факт</th><th>За выкуп · цель</th><th>За выкуп · факт</th></tr></thead><tbody>
        {days.map(d => <tr key={d.date}><td>{shortDate(d.date)}</td><td>{fmt(d.orderGoal)}</td><td>{fmt(d.orders)}</td><td>{rub(d.payoutGoal)}</td><td>{rub(d.mean)}</td></tr>)}
      </tbody></table></div>
    </details>
  </>;
}

export default function MonthlyPlan({ active = true, cabinet, onHistory }) {
  const readOnly = useReadOnly();
  const bundle = cabinet.replace(/_wb$/, '');
  const [month, setMonth] = useState(monthNow);
  const [category, setCategory] = useState('');
  const [market, setMarket] = useState('all');
  const [metric, setMetric] = useState('orders');
  const [interval, setInterval] = useState('week');
  const [week, setWeek] = useState(null);
  const [editing, setEditing] = useState(false);
  const [state, setState] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([bundle, month, category]);
  const data = state?.key === key ? state.data : null;
  const error = state?.key === key ? state.error : '';
  const dates = data?.dates || [];
  const shops = data?.shops || [];
  const goals = data?.goals || {};
  const markets = [...new Set(shops.map(s => s.platform))];
  const selectedMarket = markets.includes(market) ? market : 'all';
  const goal = goals[selectedMarket];
  const effectiveWeek = week ?? Math.floor(Math.max(0, dates.indexOf(data?.to)) / 7);
  const from = interval === 'week' ? effectiveWeek * 7 : 0;
  const to = interval === 'week' ? from + 7 : dates.length;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    getMonthlyPlan({ bundle, month, category }, controller.signal).then(result => {
      if (!controller.signal.aborted) setState({ key, data: result.data.data });
    }).catch(e => {
      if (!controller.signal.aborted) setState(s => ({ key, data: s?.key === key ? s.data : null, error: message(e) }));
    });
    return () => controller.abort();
  }, [active, key, bundle, month, category, refresh]);

  const series = useMemo(() => {
    if (!data) return {};
    return Object.fromEntries(['all', ...new Set(data.shops.map(s => s.platform))].map(id => [id, planDays(data.dates, selectionOf(data.shops, id), data.goals[id])]));
  }, [data]);

  const days = series[selectedMarket] || [];
  const shown = days.slice(from, to);
  const period = planPeriod(shown), monthly = planPeriod(days);
  const orderDifference = period.goalToDate === null ? null : period.orders - period.goalToDate;
  const payoutDifference = goal && period.mean !== null ? period.mean - goal.payout : null;
  const editKey = `${key}:${selectedMarket}`;

  async function save(values) {
    const result = await saveMonthlyPlan({ bundle, month, category, market: selectedMarket, ...values });
    setState(current => current?.key === key && current.data
      ? { ...current, data: { ...current.data, goals: { ...current.data.goals, [selectedMarket]: result.data.data } } }
      : current);
  }
  return <div className="mpui mp-plan">
    <div className="page-sticky mp-plan-heading">
      <div><h1>План / факт</h1><span>{shops.find(s => s.platform === 'ozon')?.label || shops[0]?.label || ''}</span></div>
      <div className="mp-plan-controls">
        <label>Месяц<input type="month" value={month} onChange={e => { if (e.target.value) { setMonth(e.target.value); setWeek(null); setEditing(false); } }} /></label>
        <label>Категория<select value={category} onChange={e => { setCategory(e.target.value); setEditing(false); }}><option value="">Все категории</option>{[...new Set([...(data?.categories || []), ...(category ? [category] : [])])].map(path => <option key={path} value={path}>{path}</option>)}</select></label>
        {!readOnly && <button className="a-btn primary" disabled={!data || editing} onClick={() => setEditing(true)}>{goal ? 'Изменить план' : 'Задать план'}</button>}
        <button className="a-btn" onClick={onHistory}>Прежние планы</button>
      </div>
    </div>
    {error && <p role="alert" className="mp-plan-error">{error} <button className="a-btn" onClick={() => setRefresh(v => v + 1)}>Повторить</button></p>}
    {!data && !error && <p role="status">Загружаем заказы и начисления…</p>}
    {data && <>
      {markets.length > 1 && <div className="mp-plan-controls" role="group" aria-label="Площадка">{['all', ...markets].map(m => <button key={m} className={`a-btn ${m === selectedMarket ? 'primary' : ''}`} aria-pressed={m === selectedMarket} onClick={() => {setMarket(m); setEditing(false);}}>{marketName[m]}</button>)}</div>}
      {editing && <GoalEditor key={editKey} goal={goal} month={month} category={category} market={selectedMarket} onSave={save} onClose={() => setEditing(false)} />}
      <div className="mp-plan-kpis">
        <section className="a-card mp-plan-section"><h2>Заказы за месяц</h2><strong>{fmt(monthly.orders)} <small>/ {fmt(goal?.orders)} шт.</small></strong>{goal?.orders > 0 && monthly.orders !== null && <progress aria-label="Выполнение плана заказов" max={goal.orders} value={Math.max(0, Math.min(goal.orders, monthly.orders))} />}<p>{goal && monthly.orders !== null ? `Осталось ${fmt(Math.max(0, goal.orders - monthly.orders))} шт. · факт за ${monthly.orderDays} дн.` : goal ? 'Ожидаем данные по заказам' : 'Месячный план ещё не задан'}</p></section>
        <section className="a-card mp-plan-section"><h2>Поступление за выкуп за месяц</h2><strong>{rub(monthly.mean)} <small>/ {rub(goal?.payout)}</small></strong><p>{monthly.financeDays} дн. с финансовыми данными{data.to ? ` · срез по ${shortDate(data.to)}` : ''}</p></section>
      </div>
      <section className="a-card mp-plan-section">
        <div className="mp-plan-section-head"><h2>Выполнение по дням</h2><div className="mp-plan-controls">
          <div className="a-seg" role="group" aria-label="Период">{[['week','Неделя'],['month','Месяц']].map(([id,label]) => <button key={id} type="button" className={interval === id ? 'on' : ''} aria-pressed={interval === id} onClick={() => setInterval(id)}>{label}</button>)}</div>
          {interval === 'week' && <><button className="a-btn" aria-label="Предыдущая неделя" disabled={effectiveWeek === 0} onClick={() => setWeek(effectiveWeek - 1)}>‹</button><span>{shortDate(shown[0]?.date)} — {shortDate(shown.at(-1)?.date)}</span><button className="a-btn" aria-label="Следующая неделя" disabled={to >= dates.length} onClick={() => setWeek(effectiveWeek + 1)}>›</button></>}
        </div></div>
        <div className="mp-plan-section-head"><p>{fmt(period.orders)} из {fmt(period.orderGoal)} заказов · {signed(orderDifference)} шт. к плану на дни с данными</p><p>{rub(period.mean)} за выкуп · {signed(payoutDifference, rub)} к цели{period.financeDays < period.orderDays ? ` · финансы за ${period.financeDays} дн.` : ''}</p></div>
        <div className="a-seg" role="group" aria-label="Показатель графика">{[['orders','Заказы'],['payout','Поступление за выкуп']].map(([id,label]) => <button type="button" key={id} className={metric === id ? 'on' : ''} aria-pressed={metric === id} onClick={() => setMetric(id)}>{label}</button>)}</div>
        <DailyChart days={shown} metric={metric} />
        {period.orderDays < shown.length && <p>Заказы доступны за {period.orderDays} из {shown.length} дней. Пустые дни в факт не входят.</p>}
      </section>
      {markets.length > 1 && <section className="a-card mp-plan-section"><h2>По площадкам за выбранный период</h2><div className="mp-plan-scroll"><table className="mp-plan-table"><thead><tr><th>Площадка</th><th>План заказов</th><th>Факт, шт.</th><th>За выкуп</th><th>Цель за выкуп</th></tr></thead><tbody>{markets.map(m => {
        const row = planPeriod(series[m].slice(from, to));
        return <tr key={m}><td><button className="a-btn" onClick={() => {setMarket(m); setEditing(false);}}>{marketName[m]}</button></td><td>{fmt(row.orderGoal)}</td><td>{fmt(row.orders)}</td><td>{rub(row.mean)}</td><td>{rub(goals[m]?.payout)}</td></tr>;
      })}</tbody></table></div></section>}
    </>}
  </div>;
}
