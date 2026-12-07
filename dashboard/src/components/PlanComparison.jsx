import React, { useEffect, useState } from 'react';
import { getMonthlyPlan, saveMonthlyPlan } from '../api';
import { formatPlanValue, monthsInRange, PLAN_METRICS, savedGoal } from '../lib/planComparison';

const errorMessage = error => error.response?.data?.error || error.message;
export function usePlanReports({ enabled, from, to, category, view, bundle = 'all' }) {
  const [state,setState] = useState(null);
  const [retry,setRetry] = useState(0);
  const key = JSON.stringify([from,to,category,view,bundle,retry]);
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
          getMonthlyPlan({bundle,month,category,view,layout:'table'},controller.signal))));
      }
      return reports;
    }
    read()
      .then(reports => { if (!controller.signal.aborted) setState({key,reports:reports.map(result => result.data.data)}); })
      .catch(error => { if (!controller.signal.aborted) setState({key,error:errorMessage(error)}); });
    return () => controller.abort();
  },[enabled,key,from,to,category,view,bundle]);
  const current = state?.key === key ? state : null;
  return { reports:current?.reports, error:current?.error, reload:() => setRetry(n => n+1) };
}

export function PlanGoalForm({ reports, category, identity, label, onSaved, onClose }) {
  const [month, setMonth] = useState(() => reports.at(-1)?.dates[0].slice(0,7));
  const report = reports.find(r => r.dates[0].startsWith(month));
  const goal = savedGoal(report, category, identity);
  return <GoalFields key={month} {...{reports,month,setMonth,goal,category,identity,label,onSaved,onClose}} />;
}

function GoalFields({ reports, month, setMonth, goal, category, identity, label, onSaved, onClose }) {
  const [values,setValues] = useState(() => Object.fromEntries(PLAN_METRICS.map(m => [m.id,goal?.[m.id] ?? ''])));
  const [status,setStatus] = useState({busy:false,error:''});
  async function submit(event) {
    event.preventDefault();
    setStatus({busy:true,error:''});
    try {
      const targets = Object.fromEntries(Object.entries(values).map(([field,value]) => [field,value === '' ? null : Number(value)]));
      await saveMonthlyPlan({ ...identity, month, category, targets, revision:goal?.revision ?? 0 });
      onSaved();
    } catch (error) {
      setStatus({busy:false,error:errorMessage(error)});
    }
  }
  return <form className="a-card plan-compare-editor" onSubmit={submit}>
    <div className="a-bar"><b>Цели на месяц</b><span>{label} · {category.split(' / ').join(' › ') || 'Все категории'}</span>
      <select aria-label="Месяц плана" className="a-sel" disabled={status.busy} value={month} onChange={e => setMonth(e.target.value)}>
        {reports.map(r => { const m = r.dates[0].slice(0,7); return <option key={m} value={m}>{m}</option>; })}
      </select>
    </div>
    <div className="plan-compare-fields">{PLAN_METRICS.map(metric => <label key={metric.id}>
      {metric.label}
      <input className="a-input" type="number" disabled={status.busy} min="0" max={metric.id === 'spp' ? 100 : 100000000}
        step={metric.spread === 1 ? '1' : '0.01'} value={values[metric.id]}
        onChange={e => setValues(prev => ({...prev,[metric.id]:e.target.value}))} />
    </label>)}</div>
    {status.error && <p role="alert" className="s-down">{status.error}</p>}
    <div className="a-bar"><button type="submit" className="a-btn primary" disabled={status.busy}>{status.busy ? 'Сохраняем…' : 'Сохранить план'}</button>
      <button type="button" className="a-btn ghost" disabled={status.busy} onClick={onClose}>Отмена</button></div>
  </form>;
}

export function PlanFactValue({ comparison, metric, variance = false }) {
  const { fact, difference, partial, plan, elapsedPlan } = comparison;
  const color = difference == null ? '' : difference >= 0 ? 'plan-fact-good' : 'plan-fact-bad';
  const label = partial ? 'Часть данных за период отсутствует'
    : elapsedPlan !== plan && Number.isFinite(elapsedPlan) ? 'План за прошедшие дни: ' + formatPlanValue(elapsedPlan,metric) : undefined;
  return <span className={color} title={label}>
    {formatPlanValue(fact,metric)}{partial && Number.isFinite(fact) && <sup>*</sup>}
    {variance && difference != null && <small className="plan-fact-variance">{formatPlanValue(difference,metric,true)}</small>}
  </span>;
}
