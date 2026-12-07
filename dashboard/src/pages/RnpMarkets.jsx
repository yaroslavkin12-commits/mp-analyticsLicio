import { RnpPlanControls, RnpPlanRows, RnpPlanStatus, useRnpPlan } from '../components/RnpPlan';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getSalesMarkets } from '../api';
import ArtSearch from '../components/ArtSearch';
import CategoryNav from '../components/CategoryNav';
import DateRangePicker from '../components/DateRangePicker';
import QuickPeriods from '../components/QuickPeriods';
import { fmtInt, fmtPct } from './AdsStats2';
import { RnpDelta, rnpHeat } from './Rnp';

const SEP = ' / ';
const PERIODS = [['day', 'Дни'], ['week', 'Недели'], ['month', 'Месяцы']];
const SECTIONS = [
  ['Заказы', [
    { label:'Заказы, шт', column:0 },
    { label:'Заказы, ₽', column:1 },
    { label:'Средний чек заказа, ₽', column:1, divisor:0 },
  ]],
  ['Воронка', [
    { label:'Показы', column:8 },
    { label:'Переходы в карточку', column:9 },
    { label:'Корзины, шт', column:10 },
    { label:'CTR, %', column:9, divisor:8, percent:true },
    { label:'CR в корзину, %', column:10, divisor:9, percent:true },
  ]],
  ['Реклама', [
    { label:'Расход, ₽', column:4, direction:0 },
    { label:'ДРР от заказов, %', column:4, divisor:1, percent:true, direction:-1 },
    { label:'Заказы с рекламы, шт', column:5 },
  ]],
  ['Выкупы', [
    { label:'Выкупы, шт', column:2 },
    { label:'Выручка по выкупам, ₽', column:3 },
  ]],
];
const MARKETS = [['ozon', 'Ozon'], ['wb', 'WB']];

function reading(shops, indices, metric, field) {
  let total = 0, base = 0, count = 0;
  let coverage = '';
  for (const shop of shops) {
    for (const index of indices) {
      const row = shop[field]?.[index];
      const value = row?.[metric.column];
      const denominator = metric.divisor == null ? 0 : row?.[metric.divisor];
      const valid = Number.isFinite(value) && Number.isFinite(denominator);
      coverage += valid ? '1' : '0';
      if (!valid) continue;
      total += value;
      base += denominator;
      count++;
    }
  }
  return {
    value: !count ? null : metric.divisor == null ? total : base > 0 ? total / base * (metric.percent ? 100 : 1) : null,
    coverage, count, expected:shops.length * indices.length,
  };
}

function RnpMarketsTable({ data, scope, gran, bucketsOf, plan }) {
  const { dates, shops } = data;
  const scroll = useRef(null);
  const buckets = useMemo(() => bucketsOf(dates, gran), [dates, gran, bucketsOf]);
  const allDays = useMemo(() => dates.map((_, i) => i), [dates]);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone:'Europe/Moscow' });
  const incompleteDays = buckets.map(bucket => bucket.idx.some(i => dates[i] >= today));
  useEffect(() => {
    const node = scroll.current;
    if (node) node.scrollLeft = node.scrollWidth;
  }, [dates[0], dates.at(-1), gran]);
  const [closed, setClosed] = useState({});
  const [expanded, setExpanded] = useState({});
  const toggle = (id, current) => setExpanded(state => ({...state, [id]:!current}));
  const orderMetric = SECTIONS[0][1][0];
  const partialOrders = reading(shops, allDays, orderMetric, 'daily');
  const shopsMissingOrders = shops.filter(shop => reading([shop], allDays, orderMetric, 'daily').count < dates.length);
  const markets = MARKETS.map(([id,label]) => ({id, label, shops:shops.filter(s => s.platform === id)}))
    .filter(group => group.shops.length);

  function row(metric, source, label, depth, drill) {
    const current = reading(source, allDays, metric, 'daily');
    const previous = reading(source, allDays, metric, 'previous');
    const sameCoverage = current.coverage === previous.coverage;
    const values = buckets.map(bucket => reading(source, bucket.idx, metric, 'daily'));
    const direction = metric.direction ?? 1;
    const colors = rnpHeat(values.map(v => v.value), direction,
      incompleteDays.map((partial,i) => partial || values[i].count < values[i].expected));
    const format = metric.percent ? fmtPct : fmtInt;
    const cell = report => <span title={report.count < report.expected ? `Данные за ${report.count} из ${report.expected} дней по кабинетам` : undefined}>
      {Number.isFinite(report.value) ? format(report.value) : '—'}
      {report.value !== null && report.count < report.expected && <sup className="rnp-coverage-mark" aria-label="частичные данные">*</sup>}
    </span>;
    return <tr key={drill?.id || source[0]?.id || label} className={depth ? 'rnp-market-subrow' : metric === orderMetric ? 'rnp-strong' : undefined}>
      <td className="rnp-m" style={depth ? {paddingInlineStart:depth * 15 + 10} : undefined}>
        {drill ? <button type="button" className="rnp-drill" aria-expanded={drill.open} onClick={() => toggle(drill.id, drill.open)}>
          <span aria-hidden="true">{drill.open ? '▾' : '▸'}</span> {label}
        </button> : label}
      </td>
      <td className="n r rnp-tot">{cell(current)}</td>
      <td className="n r rnp-prev">{cell(previous)}</td>
      <td className="n r rnp-dyn" title={sameCoverage ? undefined : 'В периодах разные кабинеты или дни с данными'}>
        <RnpDelta cur={current.value} prev={sameCoverage ? previous.value : null} kind={metric.percent ? 'pct' : 'int'} dir={direction} />
      </td>
      {values.map((entry,i) => <td key={buckets[i].key} className="n r" style={{ background:colors[i] }}>{cell(entry)}</td>)}
    </tr>;
  }

  function metricTree(metric) {
    const id = metric.label;
    const open = expanded[id] ?? metric === orderMetric;
    return <React.Fragment key={id}>
      {row(metric, shops, id, 0, {id,open})}
      {open && markets.map(group => {
        const marketKey = id + '|' + group.id;
        const marketOpen = !!expanded[marketKey];
        return <React.Fragment key={marketKey}>
          {row(metric, group.shops, group.label, 1, {id:marketKey,open:marketOpen})}
          {marketOpen && group.shops.map(shop => row(metric, [shop], shop.label, 2))}
        </React.Fragment>;
      })}
    </React.Fragment>;
  }

  return <div className="rnp">
    <p className="a-hint">* Данные есть за часть дней или кабинетов. Конверсии и ДРР рассчитаны по дням и кабинетам, где доступны оба показателя.</p>
    {shopsMissingOrders.length > 0 && <p className="a-hint" role="status">
      {partialOrders.count ? 'Итог по заказам пока частичный.' : 'Заказы за этот период пока недоступны.'} Пропуски в данных: {shopsMissingOrders.map(s => s.label).join(', ')}.
    </p>}
    <div className="a-card rnp-card"><div className="a-scroll rnp-scroll" ref={scroll}>
      <table className="a-t rnp-t no-sh rnp-one">
        <thead><tr>
          <th className="rnp-m l">Метрика</th>
          <th className="r rnp-tot">Итого</th>
          <th className="r rnp-prev">Пред. период</th>
          <th className="r rnp-dyn">Динамика</th>
          {buckets.map(({key,last},i) => <th key={key} className={`r rnp-d ${incompleteDays[i] ? 'part' : ''}`}>
            <div>{gran === 'month' ? key.slice(0,7).split('-').reverse().join('.') : key.slice(5).split('-').reverse().join('.')}</div>
            {incompleteDays[i] ? <small>неполный</small> : gran === 'week' && <small>до {last.slice(5).split('-').reverse().join('.')}</small>}
          </th>)}
        </tr></thead>
        <RnpPlanRows {...{plan,dates,buckets}} />
        {SECTIONS.map(([title,metrics]) => <tbody className="rnp-sec" key={title}>
          <tr className="rnp-sech"><td colSpan={4 + buckets.length}>
            <button type="button" className="rnp-secb" aria-expanded={!closed[title]} onClick={() => setClosed(p => ({...p,[title]:!p[title]}))}>
              <span className={`rnp-chev ${closed[title] ? '' : 'on'}`}>▶</span>{title}
            </button>
          </td></tr>
          {!closed[title] && metrics.map(metricTree)}
        </tbody>)}
      </table>
    </div></div>
  </div>;
}

export default function RnpMarkets({ scope, search, setSearch, dateFrom, dateTo, setDateRange, gran, setGran, control, active, bucketsOf }) {
  const [category, setCategory] = useState('');
  const [data, setData] = useState(null);
  const [status, setStatus] = useState({ key:null, loading:true, error:null });
  const [retry, setRetry] = useState(0);
  const requestKey = JSON.stringify([scope,dateFrom,dateTo,search,category,retry]);
  useEffect(() => {
    if (!active) return undefined;
    let controller;
    const refresh = async (initial = false) => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      if (initial) setStatus({ key:requestKey, loading:true, error:null });
      try {
        const response = await getSalesMarkets({ dateFrom,dateTo,search,category,market:scope,layout:'rnp' },request.signal);
        if (!request.signal.aborted) {
          setData(response.data.data);
          setStatus({ key:requestKey, loading:false, error:null });
        }
      } catch (error) {
        if (initial && !request.signal.aborted) setStatus({ key:requestKey, loading:false, error:error.response?.data?.error || 'Не удалось загрузить РНП по кабинетам' });
      }
    };
    const timer = setTimeout(() => refresh(true), search ? 220 : 0);
    const interval = setInterval(() => {
      const today = new Date().toLocaleDateString('sv-SE',{ timeZone:'Europe/Moscow' });
      if (!document.hidden && dateFrom <= today && today <= dateTo) refresh();
    }, 5 * 60 * 1000);
    return () => { clearTimeout(timer); clearInterval(interval); controller?.abort(); };
  },[active,scope,dateFrom,dateTo,search,category,requestKey]);
  const ready = !!data && !status.loading && !status.error && status.key === requestKey;
  const plan = useRnpPlan({ active, allowed:!search.trim(), dates:ready ? data.dates : [], category, scope });
  const categories = data?.categories || [];
  const childrenOf = parent => categories.flatMap(path => {
    const prefix = parent ? parent + SEP : '';
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    return rest && !rest.includes(SEP) ? [rest] : [];
  });
  return <div className="mpui sa-page">
    <div className="page-sticky">
      <div className="a-top">
        <h1>РНП</h1>
        <ArtSearch value={search} onChange={setSearch} options={data?.options} style={{ minWidth:200 }} />
        <QuickPeriods from={dateFrom} to={dateTo} onChange={setDateRange} periods={[7,14,30,90]} />
        <DateRangePicker from={dateFrom} to={dateTo} onChange={setDateRange} />
        {control}
      </div>
      {(category || categories.length > 0) && <CategoryNav tops={childrenOf('')} value={category} onChange={setCategory} childrenOf={childrenOf} />}
    </div>
    <div className="a-bar rnp-market-tools">
      <span className="a-seg" role="group" aria-label="Разбивка по времени">{PERIODS.map(([id,label]) =>
        <button key={id} type="button" aria-pressed={gran === id} className={gran === id ? 'on' : ''} onClick={() => setGran(id)}>{label}</button>)}</span>
      <RnpPlanControls plan={plan} />
    </div>
    {ready && <RnpPlanStatus plan={plan} />}
    {status.loading || status.key !== requestKey ? <div className="a-empty" role="status">Загружаем данные кабинетов…</div>
      : status.error ? <div className="a-empty" role="alert">{status.error} <button type="button" className="a-btn" onClick={() => setRetry(n => n+1)}>Повторить</button></div>
      : data?.shops.length && (data.matched || (!search.trim() && !category)) ? <RnpMarketsTable {...{data,scope,gran,bucketsOf,plan}} />
      : <div className="a-empty">{search.trim() || category ? 'По выбранным фильтрам товары не найдены.' : 'Данные выбранных кабинетов недоступны.'}</div>}
  </div>;
}
