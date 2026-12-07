import React, { useMemo, useState } from 'react';
import { useReadOnly } from '../lib/AccessContext';
import { formatPlanValue, planIdentity, planShops, preparePlanComparison } from '../lib/planComparison';
import PlanMetricsPicker, { usePlanMetrics } from './PlanMetricsPicker';
import { PlanGoalForm, usePlanReports } from './PlanComparison';

export function useRnpPlan({ active, allowed, dates, category, scope, cabinet }) {
  const readOnly = useReadOnly();
  const metrics = usePlanMetrics();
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
  const comparisons = useMemo(() => new Map([scope,'ozon','wb',...shops.map(shop => shop.id)].map(id => [
    id,preparePlanComparison(reports || [],category,id),
  ])),[reports,category,scope,shops]);
  return { allowed, show, enabled, setEnabled, reports, error, reload, shops, label, scope, selected, setTarget, comparisons, metrics, readOnly,
    editor: editor === key, openEditor:() => { setSaved(false);setEditor(key); }, closeEditor:() => setEditor(null),
    onSaved:() => { setEditor(null);setSaved(true);reload(); }, saved, identity, category };
}

export function RnpPlanControls({ plan }) {
  return <>
    <button className={`a-btn ${plan.enabled ? 'primary' : ''}`} type="button" aria-pressed={plan.enabled}
      onClick={() => plan.setEnabled(!plan.enabled)}>План / Факт</button>
    {plan.show && <PlanMetricsPicker {...plan.metrics} />}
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
    label={plan.label} view="rnp" onSaved={plan.onSaved} onClose={plan.closeEditor} />;
  return plan.saved ? <p role="status" className="a-hint">План сохранён</p> : null;
}

export function RnpPlanRows({ plan, dates, buckets }) {
  const [expanded,setExpanded] = useState({});
  if (!plan.show || !plan.reports || !plan.metrics.metrics.length) return null;
  const markets = [['ozon','Ozon'],['wb','WB']].filter(([id]) => plan.shops.some(s => s.platform === id));
  const toggle = (id,open) => setExpanded(prev => ({...prev,[id]:!open}));

  function renderPair(metric, scope, label, depth, drill) {
    const compare = plan.comparisons.get(scope);
    const total = compare(metric,dates);
    const periods = buckets.map(bucket => compare(metric,bucket.idx.map(i => dates[i])));
    const indent = depth ? {paddingInlineStart:10+depth*15} : undefined;
    function factCell(value, key, totalCell = false) {
      const color = value.difference == null ? '' : value.difference >= 0 ? 'rnp-plan-good' : 'rnp-plan-bad';
      return <td key={key} className={`n r ${totalCell ? 'rnp-tot' : ''} ${color}`}
        title={value.partial ? 'Часть данных за период отсутствует' : undefined}>
        {formatPlanValue(value.fact,metric)}{value.partial && Number.isFinite(value.fact) && <sup>*</sup>}
      </td>;
    }
    return <React.Fragment key={scope}>
      <tr className="rnp-plan-target">
        <td className="rnp-m" style={indent} title={label + ' · План'}>
          {drill ? <button className="rnp-drill" type="button" aria-expanded={drill.open} onClick={() => toggle(drill.key,drill.open)}>
            <span aria-hidden="true">{drill.open ? '▾' : '▸'}</span> {label} · План
          </button> : label + ' · План'}
        </td>
        <td className="n r rnp-tot">{formatPlanValue(total.plan,metric)}</td><td colSpan={2} />
        {periods.map((value,i) => <td className="n r" key={buckets[i].key}>{formatPlanValue(value.plan,metric)}</td>)}
      </tr>
      <tr className="rnp-plan-result">
        <td className="rnp-m" style={indent} title={label + ' · Факт'}>{label} · Факт</td>
        {factCell(total,'total',true)}<td colSpan={2} />
        {periods.map((value,i) => factCell(value,buckets[i].key))}
      </tr>
    </React.Fragment>;
  }

  return <tbody className="rnp-sec rnp-plan-section">
    <tr className="rnp-sech"><td colSpan={4 + buckets.length}>
      <b>План / Факт · {plan.label}</b>
    </td></tr>
    {plan.metrics.metrics.map(metric => {
      const key = metric.id+'|'+plan.selected;
      const open = expanded[key] ?? (metric.id === 'orders' && plan.selected === 'all');
      const global = plan.selected === 'all';
      const market = ['ozon','wb'].includes(plan.selected);
      return <React.Fragment key={metric.id}>
        {renderPair(metric,plan.selected,metric.label,0,global || market ? {key,open} : null)}
        {open && global && markets.map(([id,label]) => {
          const marketKey = metric.id+'|'+id;
          const marketOpen = !!expanded[marketKey];
          return <React.Fragment key={id}>
            {renderPair(metric,id,label,1,{key:marketKey,open:marketOpen})}
            {marketOpen && plan.shops.filter(s => s.platform === id).map(shop => renderPair(metric,shop.id,shop.label,2))}
          </React.Fragment>;
        })}
        {open && market && plan.shops.map(shop => renderPair(metric,shop.id,shop.label,1))}
      </React.Fragment>;
    })}
  </tbody>;
}
