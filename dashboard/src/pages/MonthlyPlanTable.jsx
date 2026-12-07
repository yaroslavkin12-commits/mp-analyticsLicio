import React, { useMemo, useState } from 'react';
import dayjs from 'dayjs';
import PlanMetricsPicker, { usePlanMetrics } from '../components/PlanMetricsPicker';
import CategoryNav from '../components/CategoryNav';
import DateRangePicker from '../components/DateRangePicker';
import QuickPeriods from '../components/QuickPeriods';
import { PlanFactValue, PlanGoalForm, usePlanReports } from '../components/PlanComparison';
import { useReadOnly } from '../lib/AccessContext';
import { formatPlanValue, moscowDate, planIdentity, preparePlanComparison } from '../lib/planComparison';
import { bucketsOf } from './SalesAnalytics';
import './ads2.css';
import './sales.css';

const PERIODS = [['day','День'],['week','Неделя'],['month','Месяц']];
const SCOPES = [['all','Все кабинеты'],['ozon','Ozon'],['wb','WB']];
const SEP = ' / ';
const labelsScope = scope => SCOPES.some(([id]) => id === scope) ? 'all' : scope.replace(/_wb$/,'');
const caption = (dates, gran) => {
  const format = (day, pattern) => dayjs(day).format(pattern);
  if (gran === 'month') return format(dates[0],'MMMM YYYY');
  if (dates.length === 1) return format(dates[0],'DD.MM');
  return format(dates[0],'DD.MM') + ' — ' + format(dates.at(-1),'DD.MM');
};

export default function MonthlyPlanTable({ cabinet, active = true, onDashboard, onHistory }) {
  const readOnly = useReadOnly();
  const visibleMetrics = usePlanMetrics();
  const [range,setRange] = useState(() => {
    const now = dayjs(moscowDate());
    return [now.startOf('month').format('YYYY-MM-DD'),now.endOf('month').format('YYYY-MM-DD')];
  });
  const [scope,setScope] = useState(cabinet);
  const [category,setCategory] = useState('');
  const [gran,setGran] = useState('day');
  const [editing,setEditing] = useState(false);
  const [feedback,setFeedback] = useState('');
  const [from,to] = range;
  const { reports,error,reload } = usePlanReports({enabled:active,from,to,category,bundle:labelsScope(scope)});
  const [catalog,setCatalog] = useState({paths:[],shops:[]});
  React.useEffect(() => {
    if (!reports) return;
    setCatalog({
      shops:[...new Map(reports.flatMap(r => (r.cabinetOptions || r.shops)).map(s => [s.id,{id:s.id, label:s.label, platform:s.platform}])).values()],
      paths:[...new Set(reports.flatMap(r => r.categories))],
    });
  },[reports]);
  const {shops,paths} = catalog;
  const labels = new Map([...SCOPES,...shops.map(s => [s.id,s.label])]);
  const childNames = path => {
    const prefix = path ? path + SEP : '';
    return paths.flatMap(name => {
      const rest = name.startsWith(prefix) ? name.slice(prefix.length) : '';
      return rest && !rest.includes(SEP) ? [rest] : [];
    });
  };
  const select = (setter,value) => { setter(value); setEditing(false); setFeedback(''); };
  const columns = useMemo(() => {
    const dates = (reports || []).flatMap(report => report.dates.filter(day => day >= from && day <= to));
    return bucketsOf(dates,gran).map(bucket => ({ key:bucket.key, dates:bucket.idx.map(i => dates[i]) }));
  },[reports,from,to,gran]);
  const compare = useMemo(() => preparePlanComparison(reports || [],category,scope),[reports,category,scope]);
  const identity = planIdentity(scope,shops);

  return <div className="mpui sa-page">
    <div className="page-sticky">
      <div className="a-top">
        <h1>План / Факт</h1>
        <QuickPeriods from={from} to={to} onChange={(f,t) => select(setRange,[f,t])} periods={[7,14,30,90]} />
        <DateRangePicker from={from} to={to} onChange={(f,t) => select(setRange,[f,t])} />
        <select className="a-sel" aria-label="Кабинет плана" value={scope} onChange={e => select(setScope,e.target.value)}>
          {SCOPES.map(([id,label]) => <option key={id} value={id}>{label}</option>)}
          {!shops.some(s => s.id === cabinet) && <option value={cabinet}>{cabinet}</option>}
          {shops.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        {!readOnly && <button type="button" className="a-btn primary" disabled={!reports || !identity || editing} onClick={() => {setEditing(true);setFeedback('');}}>Настроить план</button>}
        <button type="button" className="a-btn ghost" onClick={onDashboard}>Дашборд</button>
        <button type="button" className="a-btn ghost" onClick={onHistory}>Прежние планы</button>
      </div>
      {(category || paths.length > 0) && <CategoryNav tops={childNames('')} value={category} onChange={path => select(setCategory,path)} childrenOf={childNames} />}
    </div>
    {editing && reports && identity && <PlanGoalForm {...{reports,identity,category}} label={labels.get(scope)}
      onSaved={() => { setEditing(false);setFeedback('План сохранён');reload(); }} onClose={() => setEditing(false)} />}
    {feedback && <p role="status" className="a-hint">{feedback}</p>}
    {error ? <div role="alert" className="a-empty">{error} <button type="button" className="a-btn" onClick={reload}>Повторить</button></div>
      : !reports ? <div role="status" className="a-empty">Загружаем заказы и начисления…</div>
      : <section className="a-card plan-compare-card">
        <div className="a-bar plan-compare-toolbar">
          <PlanMetricsPicker {...visibleMetrics} />
          <b>{category.split(SEP).join(' › ') || 'Все категории'}</b>
          <div className="a-seg" role="group" aria-label="Разбивка плана">{PERIODS.map(([id,label]) =>
            <button type="button" key={id} aria-pressed={gran === id} className={gran === id ? 'on' : ''} onClick={() => setGran(id)}>{label}</button>)}</div>
        </div>
        <div className="a-scroll">
          <table className="a-t no-sh plan-compare-table">
            <thead>
              <tr><th rowSpan={2}>Показатель</th>{columns.map(col => <th key={col.key} colSpan={2} scope="colgroup">{caption(col.dates,gran)}</th>)}</tr>
              <tr>{columns.map(col => <React.Fragment key={col.key}><th scope="col">План</th><th scope="col">Факт</th></React.Fragment>)}</tr>
            </thead>
            <tbody>{visibleMetrics.metrics.map(metric => <tr key={metric.id}>
              <th scope="row">{metric.label}</th>
              {columns.map(col => {
                const value = compare(metric,col.dates);
                return <React.Fragment key={col.key}><td className="n r plan-cell">{formatPlanValue(value.plan,metric)}</td>
                  <td className="n r"><PlanFactValue comparison={value} metric={metric} variance /></td></React.Fragment>;
              })}
            </tr>)}</tbody>
          </table>
        </div>
        <p className="a-hint plan-compare-note">Под фактом показано отклонение от плана за завершённые дни. * Неполные данные. СПП рассчитана по заказам с известной ценой продавца и покупателя.</p>
      </section>}
  </div>;
}
