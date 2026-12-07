import React, { useMemo, useState } from 'react';
import { useReadOnly } from '../lib/AccessContext';
import { formatPlanValue, PLAN_METRICS, planIdentity, planShops, preparePlanComparison } from '../lib/planComparison';
import { PlanFactValue, PlanGoalForm, usePlanReports } from './PlanComparison';

export function useRnpPlan({ active, allowed, dates, category, scope, cabinet }) {
  const readOnly = useReadOnly();
  const [enabled,setEnabled] = useState(false);
  const [target,setTarget] = useState('');
  const [editor,setEditor] = useState(null);
  const [saved,setSaved] = useState(false);
  const show = enabled && allowed;
  const {reports,error,reload} = usePlanReports({
    enabled:active && show && dates.length > 0, from:dates[0], to:dates.at(-1), category, view:'rnp',
    bundle:cabinet?.replace(/_wb$/,'') || 'all',
  });
  const shops = useMemo(() => planShops(scope,[...new Map((reports || []).flatMap(report => report.shops).map(shop => [shop.id,shop])).values()]),[reports,scope]);
  const selected = shops.some(shop => shop.id === target) ? target : scope;
  const identity = planIdentity(selected,shops);
  const label = shops.find(shop => shop.id === selected)?.label || ({all:'Все кабинеты',ozon:'Ozon',wb:'WB'})[selected] || selected;
  const key = JSON.stringify([category,selected,dates[0],dates.at(-1)]);
  const compare = useMemo(() => preparePlanComparison(reports || [],category,selected),[reports,category,selected]);
  return { allowed, show, enabled, setEnabled, reports, error, reload, shops, label, scope, selected, setTarget, compare, readOnly,
    editor: editor === key, openEditor:() => { setSaved(false);setEditor(key); }, closeEditor:() => setEditor(null),
    onSaved:() => { setEditor(null);setSaved(true);reload(); }, saved, identity, category };
}

export function RnpPlanControls({ plan }) {
  return <>
    <button className={`a-btn ${plan.enabled ? 'primary' : ''}`} type="button" aria-pressed={plan.enabled}
      onClick={() => plan.setEnabled(!plan.enabled)}>План / Факт</button>
    {plan.show && plan.shops.length > 0 && plan.scope !== plan.shops[0]?.id && <select className="a-sel" aria-label="Кабинет плана РНП"
      value={plan.selected} onChange={e => plan.setTarget(e.target.value)}>
      <option value={plan.scope}>{({all:'Все кабинеты',ozon:'Весь Ozon',wb:'Весь WB'})[plan.scope]}</option>
      {plan.shops.map(shop => <option key={shop.id} value={shop.id}>{shop.label}</option>)}
    </select>}
    {plan.show && plan.reports && plan.identity && !plan.readOnly && <button className="a-btn" type="button"
      onClick={plan.openEditor} disabled={plan.editor}>Настроить план</button>}
  </>;
}

export function RnpPlanStatus({ plan }) {
  if (plan.enabled && !plan.allowed) return <p className="a-hint">План доступен при просмотре категорий. Сбросьте поиск по артикулу или выберите категории.</p>;
  if (!plan.show) return null;
  if (plan.error) return <p role="alert" className="s-down">{plan.error} <button type="button" className="a-btn ghost" onClick={plan.reload}>Повторить</button></p>;
  if (!plan.reports) return <p role="status" className="a-hint">{plan.saved ? 'План сохранён. Обновляем таблицу…' : 'Загружаем план и факт…'}</p>;
  if (plan.editor) return <PlanGoalForm reports={plan.reports} category={plan.category} identity={plan.identity}
    label={plan.label} onSaved={plan.onSaved} onClose={plan.closeEditor} />;
  return plan.saved ? <p role="status" className="a-hint">План сохранён</p> : null;
}

export function RnpPlanRows({ plan, dates, buckets }) {
  if (!plan.show || !plan.reports) return null;
  return <tbody className="rnp-sec rnp-plan-section">
    <tr className="rnp-sech"><td colSpan={4 + buckets.length}>
      <b>План / Факт · {plan.label}</b>
    </td></tr>
    {PLAN_METRICS.map(metric => {
      const total = plan.compare(metric,dates);
      const periods = buckets.map(bucket => plan.compare(metric,bucket.idx.map(i => dates[i])));
      return <React.Fragment key={metric.id}>
        <tr className="rnp-plan-target">
          <td className="rnp-m" title={metric.label + ' · План'}>{metric.label} · План</td>
          <td className="n r rnp-tot">{formatPlanValue(total.plan,metric)}</td><td colSpan={2} />
          {periods.map((value,i) => <td className="n r" key={buckets[i].key}>{formatPlanValue(value.plan,metric)}</td>)}
        </tr>
        <tr className="rnp-plan-result">
          <td className="rnp-m" title={metric.label + ' · Факт'}>{metric.label} · Факт</td>
          <td className="n r rnp-tot"><PlanFactValue comparison={total} metric={metric} variance /></td><td colSpan={2} />
          {periods.map((value,i) => <td className="n r" key={buckets[i].key}><PlanFactValue comparison={value} metric={metric} variance /></td>)}
        </tr>
      </React.Fragment>;
    })}
  </tbody>;
}
