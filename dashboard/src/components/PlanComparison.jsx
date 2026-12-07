import React, { useEffect, useState } from 'react';
import { getMonthlyPlan, saveMonthlyPlan } from '../api';
import { allocatePlan, formatPlanValue, monthsInRange, PLAN_METRICS, planIdentity, planShops, savedGoal } from '../lib/planComparison';

const errorMessage = error => error.response?.data?.error || error.message;
export function usePlanReports({ enabled, from, to, category, bundle = 'all' }) {
  const [state,setState] = useState(null);
  const [retry,setRetry] = useState(0);
  const key = JSON.stringify([from,to,category,bundle,retry]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const months = monthsInRange(from,to);
    if (months.length > 12) {
      setState({key,error:'Выберите период до 12 календарных месяцев'});
      return;
    }
    async function read() {
      const reports = [];
      for (let i = 0; i < months.length && !controller.signal.aborted; i += 2) {
        reports.push(...await Promise.all(months.slice(i,i+2).map(month =>
          getMonthlyPlan({bundle,month,category,layout:'table'},controller.signal))));
      }
      return reports;
    }
    read()
      .then(reports => { if (!controller.signal.aborted) setState({key,reports:reports.map(result => result.data.data)}); })
      .catch(error => { if (!controller.signal.aborted) setState({key,error:errorMessage(error)}); });
    return () => controller.abort();
  },[enabled,key,from,to,category,bundle]);
  const current = state?.key === key ? state : null;
  return { reports:current?.reports, error:current?.error, reload:() => setRetry(n => n+1) };
}

const numericEntries = entries => Object.fromEntries(Object.entries(entries).filter(([,value]) => value !== '').map(([id,value]) => [id,Number(value)]));
const SCOPES = [['all','Все площадки'],['ozon','Весь Ozon'],['wb','Весь WB']];
const scopeOf = identity => identity.bundle === 'all' ? identity.market : identity.bundle + (identity.market === 'wb' ? '_wb' : '');

export function PlanGoalForm({ reports, category, identity, label, onSaved, onClose }) {
  const [month, setMonth] = useState(() => reports.at(-1)?.dates[0].slice(0,7));
  const [scope,setScope] = useState(() => scopeOf(identity));
  const report = reports.find(r => r.dates[0].startsWith(month));
  const shops = report.cabinetOptions || report.shops;
  const scopes = [...SCOPES.filter(([id]) => id === 'all' || shops.some(s => s.platform === id)),...shops.map(shop => [shop.id,shop.label])];
  const selection = planIdentity(scope,shops) || identity;
  const goal = savedGoal(report, category, selection);
  return <GoalFields key={month+'|'+scope} {...{reports,month,setMonth,report,goal,category,scopes,scope,setScope,onSaved,onClose}}
    identity={selection} label={scopes.find(([id]) => id === scope)?.[1] || label} />;
}

function GoalFields({ reports, month, setMonth, report, goal, category, identity, label, scopes, scope, setScope, onSaved, onClose }) {
  const [values,setValues] = useState(() => Object.fromEntries(PLAN_METRICS.map(m => [m.id,goal?.[m.id] ?? ''])));
  const [months,setMonths] = useState(goal?.allocation?.months || 3);
  const [weights,setWeights] = useState(goal?.allocation?.weights || {});
  const [quantities,setQuantities] = useState(goal?.allocation?.quantities || {});
  const [history,setHistory] = useState(report.history);
  const [historyError,setHistoryError] = useState(false);
  const [previewMetric,setPreviewMetric] = useState('orders');
  const [status,setStatus] = useState({busy:false,error:''});
  const aggregate = identity.bundle === 'all';
  const shops = report.cabinetOptions || report.shops;
  useEffect(() => {
    if (!aggregate || report.history) return;
    const controller = new AbortController();
    getMonthlyPlan({bundle:'all',month,category,layout:'table',projection:'allocation'},controller.signal)
      .then(result => {if (!controller.signal.aborted) setHistory(result.data.data.history || {});})
      .catch(() => {if (!controller.signal.aborted) setHistoryError(true);});
    return () => controller.abort();
  },[aggregate,report.history,month,category]);
  const targets = Object.fromEntries(Object.entries(values).map(([field,value]) => [field,value === '' ? null : Number(value)]));
  const allocation = { months, weights:numericEntries(weights),
    quantities:Object.fromEntries(Object.entries(quantities).map(([field, entries]) => [field,numericEntries(entries)])) };
  const paths = report.targets?.[identity.bundle] || {};
  const markets = paths[category] || {};
  const previewReport = { ...report, history, targets:{...report.targets,[identity.bundle]:{...paths,[category]:{
    ...markets,[identity.market]:{ ...goal, ...targets, ...(aggregate ? { allocation } : {}) },
  }}} };
  const preview = allocatePlan(previewReport,category);
  const storeList = planShops(scope,shops);
  const metric = PLAN_METRICS.find(metric => metric.id === previewMetric);
  const countMetric = metric.spread === 1;
  const marketList = [['ozon','Ozon'],['wb','WB']].filter(([id]) => storeList.some(s => s.platform === id));
  const rows = aggregate ? marketList.flatMap(([id,name]) => [
    ...(scope === 'all' ? [{id,label:name, market:true}] : []),
    ...storeList.filter(s => s.platform === id),
  ]) : [];
  async function submit(event) {
    event.preventDefault();
    setStatus({busy:true,error:''});
    try {
      await saveMonthlyPlan({ ...identity, month, category, targets, revision:goal?.revision ?? 0, ...(aggregate ? { allocation } : {}) });
      onSaved();
    } catch (error) {
      setStatus({busy:false,error:errorMessage(error)});
    }
  }
  return <form className="a-card plan-compare-editor" onSubmit={submit}>
    <div className="a-bar"><b>Цели на месяц</b><span>{category.split(' / ').join(' › ') || 'Все категории'}</span>
      <select aria-label="Куда записать план" className="a-sel" disabled={status.busy} value={scope} onChange={e => setScope(e.target.value)}>
        {scopes.map(([id,text]) => <option key={id} value={id}>{text}</option>)}
      </select>
      <select aria-label="Месяц плана" className="a-sel" disabled={status.busy} value={month} onChange={e => setMonth(e.target.value)}>
        {reports.map(r => { const m = r.dates[0].slice(0,7); return <option key={m} value={m}>{m}</option>; })}
      </select>
    </div>
    <div className="plan-compare-fields">{PLAN_METRICS.map(metric => <label key={metric.id}>
      {metric.label}
      <input className="a-input" type="number" disabled={status.busy} min="0" max={metric.id === 'spp' ? 100 : 100000000}
        placeholder={aggregate ? undefined : formatPlanValue(preview.result[metric.id][scope],metric)}
        step={metric.spread === 1 ? '1' : '0.01'} value={values[metric.id]}
        onChange={e => setValues(prev => ({...prev,[metric.id]:e.target.value}))} />
    </label>)}</div>
    {aggregate ? <div className="plan-allocation">
      <div className="a-bar"><b>Распределение · {label}</b>
        <label>История
          <select className="a-sel" value={months} onChange={e => setMonths(Number(e.target.value))}>
            <option value={1}>1 полный месяц</option><option value={2}>2 полных месяца</option><option value={3}>3 полных месяца</option>
          </select>
        </label>
        <select className="a-sel" aria-label="Метрика распределения" value={previewMetric} onChange={e => setPreviewMetric(e.target.value)}>
          {PLAN_METRICS.filter(m => m.spread).map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </div>
      {!history && <p className="a-hint">{historyError ? 'История недоступна. Для оставшихся кабинетов используются равные доли.' : 'Загружаем историю для расчёта долей…'}</p>}
      <div className="a-scroll"><table className="a-t">
        <thead><tr><th>Площадка / магазин</th><th>Доля, %</th><th>Задать долю, %</th>{countMetric && <th>Задать количество, шт.</th>}<th>План на месяц</th></tr></thead>
        <tbody>{rows.map(row => {
          const values = preview.result[metric.id];
          const parent = values[row.market ? 'all' : row.platform];
          const share = parent > 0 && Number.isFinite(values[row.id])
            ? values[row.id] / parent : preview.shares[metric.id][row.id];
          return <tr key={row.id}>
            <td style={!row.market && scope === 'all' ? {paddingInlineStart:26} : undefined}>{row.label}</td>
            <td>{(100*(share ?? 0)).toLocaleString('ru-RU',{maximumFractionDigits:2})}</td>
            <td><input className="a-input" aria-label={`Доля · ${row.label}`} type="number" step="0.01" min="0" max="100"
              placeholder="Авто" value={weights[row.id] ?? ''} disabled={status.busy} onChange={e => setWeights(p => ({...p,[row.id]:e.target.value}))} /></td>
            {countMetric && <td><input className="a-input" aria-label={`Количество · ${row.label}`} type="number" step="1" min="0" max="100000000"
              placeholder="Авто" value={quantities[metric.id]?.[row.id] ?? ''} disabled={status.busy}
              onChange={e => setQuantities(prev => ({...prev,[metric.id]:{...prev[metric.id],[row.id]:e.target.value}}))} /></td>}
            <td>{formatPlanValue(values[row.id],metric)}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <p className="a-hint">Заданное количество фиксирует цель в штуках. Остаток общего плана распределяется по долям. Чтобы план появился при вводе только доли, задайте общую цель для выбранной метрики.</p>
    </div> : <p className="a-hint">Пустое поле берёт цель из распределения площадки или общего плана, если он задан.</p>}
    {!!preview.conflicts && <p className="a-hint" role="status">По некоторым метрикам общий план расходится с вручную заданными целями. Проверьте сумму целей площадок и магазинов.</p>}
    {status.error && <p role="alert" className="s-down">{status.error}</p>}
    <div className="a-bar"><button type="submit" className="a-btn primary" disabled={status.busy}>{status.busy ? 'Сохраняем…' : 'Сохранить план'}</button>
      <button type="button" className="a-btn ghost" disabled={status.busy} onClick={onClose}>Отмена</button></div>
  </form>;
}
