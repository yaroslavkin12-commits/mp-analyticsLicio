import React, { useEffect, useState } from 'react';
import { accessStorage } from '../lib/accessClient';
import { PLAN_METRICS } from '../lib/planComparison';

const KEY = 'mp-plan-fact-metrics';
const CHANGE = 'mp-plan-metrics-change';
const DEFAULTS = ['orders','buyouts','payout'];
export function usePlanMetrics() {
  const [selected,setSelection] = useState(() => {
    try {
      const saved = JSON.parse(accessStorage.getItem(KEY));
      if (Array.isArray(saved)) return saved.filter(id => PLAN_METRICS.some(metric => metric.id === id));
    } catch { /* Используем исходный набор метрик. */ }
    return DEFAULTS;
  });
  useEffect(() => {
    const sync = event => setSelection(event.detail);
    window.addEventListener(CHANGE,sync);
    return () => window.removeEventListener(CHANGE,sync);
  },[]);
  const setSelected = next => {
    const ids = typeof next === 'function' ? next(selected) : next;
    setSelection(ids);
    try { accessStorage.setItem(KEY,JSON.stringify(ids)); } catch { /* Настройка действует до закрытия страницы. */ }
    window.dispatchEvent(new CustomEvent(CHANGE,{detail:ids}));
  };
  return {selected,setSelected,metrics:PLAN_METRICS.filter(metric => selected.includes(metric.id))};
}

export default function PlanMetricsPicker({ selected, setSelected }) {
  return <details className="sales-table-menu">
    <summary className="a-btn">Метрики плана</summary>
    <div className="sales-table-popover">
      <div className="a-bar"><b>Строки плана и факта</b>
        <button type="button" className="a-btn ghost" onClick={() => setSelected(DEFAULTS)}>По умолчанию</button></div>
      <div className="sales-table-options">{PLAN_METRICS.map(metric => <label key={metric.id}>
        <input type="checkbox" checked={selected.includes(metric.id)} onChange={e => setSelected(ids =>
          e.target.checked ? [...ids,metric.id] : ids.filter(id => id !== metric.id))} />{metric.label}
      </label>)}</div>
    </div>
  </details>;
}
