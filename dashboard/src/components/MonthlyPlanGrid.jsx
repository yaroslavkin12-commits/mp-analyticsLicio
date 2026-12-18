import React, { useMemo, useState } from 'react';
import { formatPlanValue, preparePlanComparison } from '../lib/planComparison';

export default function MonthlyPlanGrid({ reports, category, shops, scope, metrics, columns, comparisonForScope }) {
  const [expanded,setExpanded] = useState({});
  const comparisons = useMemo(() => new Map([scope,'ozon','wb',...shops.map(shop => shop.id)].map(id => [
    id,comparisonForScope ? comparisonForScope(id) : preparePlanComparison(reports,category,id),
  ])), [reports,category,scope,shops,comparisonForScope]);
  const dates = columns.flatMap(column => column.dates);
  const markets = [['ozon','Ozon'],['wb','WB']].filter(([id]) => shops.some(s => s.platform === id));
  const toggle = (id,open) => setExpanded(prev => ({...prev,[id]:!open}));

  function renderPair(metric, scope, label, depth, drill) {
    const compare = comparisons.get(scope);
    const total = compare(metric,dates);
    const periods = columns.map(column => compare(metric,column.dates));
    const indent = depth ? {paddingInlineStart:10+depth*15} : undefined;
    function factCell(value, key, totalCell = false) {
      const color = value.difference == null ? '' : value.difference >= 0 ? 'plan-grid-good' : 'plan-grid-bad';
      return <td key={key} className={`n r ${totalCell ? 'plan-grid-total' : ''} ${color}`}
        title={value.partial ? 'Часть данных за период отсутствует' : undefined}>
        {formatPlanValue(value.fact,metric)}{value.partial && Number.isFinite(value.fact) && <sup>*</sup>}
      </td>;
    }
    return <React.Fragment key={scope}>
      <tr className={`plan-grid-target${depth === 0 ? ' plan-grid-main' : ''}`}>
        <th scope="row" className="plan-grid-label" style={indent} title={label + ' · План'}>
          {drill ? <button className="rnp-drill" type="button" aria-expanded={drill.open} onClick={() => toggle(drill.key,drill.open)}>
            <span aria-hidden="true">{drill.open ? '▾' : '▸'}</span> {label} · План
          </button> : label + ' · План'}
        </th>
        <td className="n r plan-grid-total">{formatPlanValue(total.plan,metric)}</td>
        {periods.map((value,i) => <td className="n r" key={columns[i].key}>{formatPlanValue(value.plan,metric)}</td>)}
      </tr>
      <tr className={`plan-grid-result${depth === 0 ? ' plan-grid-main' : ''}`}>
        <th scope="row" className="plan-grid-label" style={indent} title={label + ' · Факт'}>{label} · Факт</th>
        {factCell(total,'total',true)}
        {periods.map((value,i) => factCell(value,columns[i].key))}
      </tr>
    </React.Fragment>;
  }

  return <div className="a-scroll plan-compare-scroll">
    <table className="a-t no-sh plan-compare-table">
      <thead><tr>
        <th scope="col" className="plan-grid-label">Показатель</th>
        <th scope="col" className="plan-grid-total">Итого</th>
        {columns.map(column => <th key={column.key} scope="col">{column.label}</th>)}
      </tr></thead>
      <tbody>{metrics.map(metric => {
        const key = metric.id+'|'+scope;
        const open = expanded[key] ?? (metric.id === 'orders' && scope === 'all');
        const global = scope === 'all';
        const market = ['ozon','wb'].includes(scope);
        return <React.Fragment key={metric.id}>
          {renderPair(metric,scope,metric.label,0,global || market ? {key,open} : null)}
          {open && global && markets.map(([id,label]) => {
            const marketKey = metric.id+'|'+id;
            const marketOpen = !!expanded[marketKey];
            return <React.Fragment key={id}>
              {renderPair(metric,id,label,1,{key:marketKey,open:marketOpen})}
              {marketOpen && shops.filter(s => s.platform === id).map(shop => renderPair(metric,shop.id,shop.label,2))}
            </React.Fragment>;
          })}
        {open && market && shops.map(shop => renderPair(metric,shop.id,shop.label,1))}
      </React.Fragment>;
      })}
        {!metrics.length && <tr><td className="a-empty" colSpan={2 + columns.length}>Выберите показатели в меню «Метрики плана».</td></tr>}
      </tbody>
    </table>
  </div>;
}
