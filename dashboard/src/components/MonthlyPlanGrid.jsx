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

  const incomplete = [];

  function renderPair(metric, scope, label, depth, drill, band = 0) {
    const compare = comparisons.get(scope);
    const total = compare(metric,dates);
    const periods = columns.map(column => compare(metric,column.dates));
    if (total.partial && depth === 0) incomplete.push(metric.label);
    const isMarket = depth > 0 && ['ozon', 'wb'].includes(scope);
    const group = depth === 0 ? 'plan-grid-main' : isMarket ? 'plan-grid-market plan-grid-' + scope
      : 'plan-grid-shop' + (band % 2 ? ' plan-grid-alt' : '');
    function factCell(value, key, totalCell = false) {
      const color = value.difference == null ? '' : value.difference >= 0 ? 'plan-grid-good' : 'plan-grid-bad';
      return <td key={key} className={`n ${totalCell ? 'plan-grid-total' : ''} ${color}`}
        title={value.partial ? 'Показаны данные из доступных источников за этот период' : undefined}>
        {formatPlanValue(value.fact,metric)}
      </td>;
    }
    return <React.Fragment key={scope}>
      <tr className={`plan-grid-target ${group}`}>
        <th scope="row" className="plan-grid-label" title={label + ' · План'}>
          {drill ? <button className="rnp-drill" type="button" aria-expanded={drill.open} onClick={() => toggle(drill.key,drill.open)}>
            <span aria-hidden="true">{drill.open ? '▾' : '▸'}</span> {label} · План
          </button> : label + ' · План'}
        </th>
        <td className="n plan-grid-total">{formatPlanValue(total.plan,metric)}</td>
        {periods.map((value,i) => <td className="n" key={columns[i].key}>{formatPlanValue(value.plan,metric)}</td>)}
      </tr>
      <tr className={`plan-grid-result ${group}`}>
        <th scope="row" className="plan-grid-label" title={label + ' · Факт'}>{label} · Факт</th>
        {factCell(total,'total',true)}
        {periods.map((value,i) => factCell(value,columns[i].key))}
      </tr>
    </React.Fragment>;
  }

  const global = scope === 'all';
  const market = ['ozon','wb'].includes(scope);
  const rows = metrics.map(metric => {
    const key = metric.id+'|'+scope;
    const open = expanded[key] ?? (metric.id === 'orders' && global);
    return <React.Fragment key={metric.id}>
      {renderPair(metric,scope,metric.label,0,global || market ? {key,open} : null)}
      {open && global && markets.map(([id,label]) => {
        const marketKey = metric.id+'|'+id;
        const marketOpen = !!expanded[marketKey];
        return <React.Fragment key={id}>
          {renderPair(metric,id,label,1,{key:marketKey,open:marketOpen})}
          {marketOpen && shops.filter(s => s.platform === id).map((shop,index) => renderPair(metric,shop.id,shop.label,2,null,index))}
        </React.Fragment>;
      })}
      {open && market && shops.map((shop,index) => renderPair(metric,shop.id,shop.label,1,null,index))}
    </React.Fragment>;
  });

  return <>
    <div className="plan-compare-scroll" role="region" aria-label="Таблица плана и факта" tabIndex={0}>
      <table className="plan-compare-table" style={{'--plan-periods': columns.length}}>
        <thead><tr>
          <th scope="col" className="plan-grid-label">Показатель</th>
          <th scope="col" className="plan-grid-total">Итого</th>
          {columns.map(column => <th key={column.key} scope="col">{column.label}</th>)}
        </tr></thead>
        <tbody>{rows}
          {!metrics.length && <tr><td className="a-empty" colSpan={2 + columns.length}>Выберите показатели в меню «Метрики плана».</td></tr>}
        </tbody>
      </table>
    </div>
    {incomplete.length > 0 && <p className="a-hint plan-compare-note">Данные загружены частично по показателям «{incomplete.join('», «')}».</p>}
  </>;
}
