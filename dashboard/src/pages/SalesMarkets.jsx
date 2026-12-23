import React, { useEffect, useMemo, useState } from 'react';
import ArtSearch from '../components/ArtSearch';
import CategoryNav, { categoryCompare } from '../components/CategoryNav';
import { inSalesBranch, SalesBranchFilter, SalesColumnPicker, useSalesColumns } from '../components/SalesTableControls';
import DateRangePicker from '../components/DateRangePicker';
import QuickPeriods from '../components/QuickPeriods';
import { getSalesMarkets } from '../api';
import { AreaSpark, Delta, heatColor, useTip } from './AdsStats2';
import { CoInvestKpi, OrderMixKpi } from './SalesKpiCards';
import './salesMarkets.css';

const MARKETS = [
  { id: 'ozon', name: 'Ozon', color: '#3989ee' },
  { id: 'wb', name: 'WB', color: '#9a65f2' },
];
const COLORS = ['#3989ee', '#ed7c44', '#1ba680', '#d99924', '#a97bf2', '#d9528b'];
const PERIODS = [['day','Дни'], ['week','Недели'], ['month','Месяцы']];
const KEYS = ['orders', 'revenue', 'buyouts', 'buyoutRub', 'spend', 'adOrders', 'spendCpc', 'spendCpo', 'views', 'pdpViews', 'cart', 'buyoutPriceRub', 'pricedBuyouts', 'missingBuyoutPrices'];
const RATIOS = {
  avgOrder:['revenue','orders',1], avgBuyout:['buyoutPriceRub','pricedBuyouts',1], drr:['spend','revenue',100],
  adShare:['adOrders','orders',100], adCPA:['spend','adOrders',1],
};
const CHART = [['revenue','Заказано, ₽'], ['orders','Заказы, шт'], ['buyoutRub','Выкупы, ₽'], ['buyouts','Выкупы, шт'], ['spend','Расход на рекламу, ₽'], ['views','Показы'], ['pdpViews','Переходы'], ['cart','Корзины']];
const KPI = [
  ['revenue','Заказы, ₽','₽'], ['orders','Заказы, шт','шт'], ['buyoutRub','Выкупы, ₽','₽'], ['buyouts','Выкупы, шт','шт'],
  ['avgOrder','Ср. чек заказа, ₽','₽'], ['avgBuyout','Ср. чек выкупа, ₽','₽'], ['payForecast','Ср. поступление с выкупа (прогноз), ₽','₽'], ['payActual','Ср. поступление с выкупа (факт), ₽','₽'],
  ['spend','Расход на рекламу, ₽','₽','down'], ['drr','ДРР','%','down'], ['orderMix'], ['coInvest'],
  ['profitForecast','Прогнозируемая прибыль (с заказов), ₽','₽'], ['profitActual','Фактическая прибыль (с выкупов), ₽','₽'],
  [['marginForecast','Маржа прогноз','%'], ['marginActual','Маржа факт','%']], [['roiForecast','ROI прогноз','%'], ['roiActual','ROI факт','%']],
];
const SEP = ' / ';
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const pct = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const fmt = value => Number.isFinite(value) ? number.format(value) : '—';
const percent = value => Number.isFinite(value) ? pct.format(value) + '%' : '—';
const sum = values => values.some(Number.isFinite) ? values.reduce((n, v) => n + (Number.isFinite(v) ? v : 0), 0) : null;
const ratio = (value, base, scale = 1) => Number.isFinite(value) && base > 0 ? value / base * scale : null;
const delta = (value, prior, points) => !Number.isFinite(value) || !Number.isFinite(prior) ? null
  : points ? value - prior : prior !== 0 ? (value - prior) / Math.abs(prior) * 100 : value === 0 ? 0 : null;
const childOf = (path, parent) => (parent ? path.startsWith(parent + SEP) && !path.slice(parent.length + SEP.length).includes(SEP) : !path.includes(SEP));
const labelOf = path => path.split(SEP).at(-1);
const marketName = id => MARKETS.find(m => m.id === id)?.name;

const segment = (scope, setScope, label, choices, extraClass = '') => (
  <div className={`a-seg ${extraClass}`} role="group" aria-label={label}>
    {choices.map(([v,l]) => <button key={v} type="button" className={v===scope?'on':''} aria-pressed={v===scope} onClick={()=>setScope(v)}>{l}</button>)}
  </div>
);

export function SalesScope({ scope, setScope, cabinetLabel }) {
  return segment(scope,setScope,'Кабинеты аналитики', [['cabinet',cabinetLabel],['all','Все кабинеты'],['ozon','Ozon'],['wb','WB']], 'sales-market-scopes');
}

function seriesFor(rows, length, field = 'daily') {
  return Array.from({ length }, (_, day) => KEYS.map((_, i) => sum(rows.map(row => row[field]?.[day]?.[i]))));
}

function metrics(rows, length, previous = false) {
  const field = previous ? 'previous' : 'daily';
  const values = seriesFor(rows, length, field);
  const out = Object.fromEntries(KEYS.map((k, i) => [k, sum(values.map(row => row[i]))]));
  const coverage = Object.fromEntries(KEYS.map((k, i) => [k, rows.map(row => (row[field] || []).filter(day => Number.isFinite(day?.[i])).length)]));
  const finance = (mode, key) => sum(rows.map(row => row[previous ? 'priorFin' : 'fin']?.[mode]?.[key]));
  for (const [key,[num,den,scale]] of Object.entries(RATIOS)) {
    const ni = KEYS.indexOf(num), di = KEYS.indexOf(den);
    const pairs = rows.flatMap(row => (row[field] || []).filter(day => Number.isFinite(day?.[ni]) && Number.isFinite(day?.[di])));
    out[key] = ratio(sum(pairs.map(day => day[ni])), sum(pairs.map(day => day[di])), scale);
  }
  for (const [mode, title] of [['forecast','Forecast'], ['actual','Actual']]) {
    out['pay'+title] = ratio(finance(mode,'payout'), finance(mode,'qty'));
    out['profit'+title] = finance(mode,'profit');
    out['margin'+title] = ratio(out['profit'+title], finance(mode,'revenue'), 100);
    out['roi'+title] = ratio(finance(mode,'roiProfit'), finance(mode,'roiCost'), 100);
    for (const k of ['pay','profit','margin','roi']) coverage[k+title] = rows.flatMap(row => {
      const current = row[previous ? 'priorFin' : 'fin']?.[mode];
      return [Number.isFinite(current?.profit) ? current.days ?? 1 : 0];
    });
  }
  return { values, out, coverage };
}

function comparison(rows, length) {
  const now = metrics(rows, length);
  const before = metrics(rows, length, true);
  return { ...now, change: (key, points) => {
    if (key === 'avgBuyout' && (now.out[key] == null || before.out[key] == null || now.out.missingBuyoutPrices > 0 || before.out.missingBuyoutPrices > 0)) return null;
    const [num,den,scale] = RATIOS[key] || [key];
    const ni = KEYS.indexOf(num), di = KEYS.indexOf(den);
    if (ni < 0) return now.coverage[key].every((days,i) => days === before.coverage[key][i])
      ? delta(now.out[key],before.out[key],points) : null;
    const pairs = rows.flatMap(row => (row.daily || []).flatMap((day,i) => {
      const prev = row.previous?.[i];
      const known = di < 0 ? [day?.[ni],prev?.[ni]] : [day?.[ni],prev?.[ni],day?.[di],prev?.[di]];
      return known.every(Number.isFinite) ? [[day,prev]] : [];
    }));
    const comparable = i => {
      const numerator = sum(pairs.map(pair => pair[i][ni]));
      return di < 0 ? numerator : ratio(numerator,sum(pairs.map(pair => pair[i][di])),scale);
    };
    return delta(comparable(0),comparable(1),points);
  } };
}

function MetricCard({ item, overall, markets, split }) {
  const [key, name, unit, direction] = item;
  const spark = ['orders','revenue','buyouts','buyoutRub'].includes(key) ? overall.values.map(row => row[KEYS.indexOf(key)]) : [];
  const value = v => unit === '%' ? percent(v) : fmt(v) + (split && Number.isFinite(v) ? ' ' + unit : '');
  const badge = stats => <Delta value={stats.change(key,unit === '%')} unit={unit === '%' ? 'pp' : '%'} goodWhen={direction} title="К предыдущему периоду такой же длины с сопоставимым покрытием" />;
  return <div className="sales-market-kpi-content">
    <span className="lbl">{name}</span>
    <div className="sales-market-kpi-number"><span className="val n">{value(overall.out[key])}</span>{badge(overall)}</div>
    {key === 'avgBuyout' && overall.out.missingBuyoutPrices > 0 && <span className="a-hint">{overall.out[key] == null ? 'Ожидаем предельные цены Ozon' : 'По доступным ценам'} · без цены {fmt(overall.out.missingBuyoutPrices)} шт.</span>}
    {spark.some(Number.isFinite) && <AreaSpark values={spark} color="var(--a-accent)" />}
    <div className="sales-market-kpi-breakdown">
      {markets.map(m => <div key={m.id} className="sales-market-kpi-row">
        <span><i style={{ background:m.color }} />{m.name}</span><b className="n">{value(m.stats.out[key])}</b>{badge(m.stats)}
      </div>)}
    </div>
  </div>;
}

function graphGroup(group, buckets) {
  return {
    ...group,
    model: { byDate: Object.fromEntries(buckets.map(b => [b.key, Object.fromEntries(KEYS.map((k, i) => [k, sum(b.idx.map(d => group.daily[d]?.[i]))]))])) },
  };
}

function SharePanel({ markets, shops, scope, category, dates, buckets, gran, StackChart }) {
  const [level, setLevel] = useState(() => scope === 'all' ? {} : { platform:scope });
  const [metric, setMetric] = useState('revenue');
  const tip = useTip();
  const platform = markets.find(m => m.id === level.platform);
  const shop = shops.find(s => s.id === level.shop && s.platform === platform?.id);
  const path = shop ? level.path || '' : '';
  const base = path || category;
  const idx = KEYS.indexOf(metric);
  const jump = value => { tip.hide(); setLevel(value); };
  const make = (key, name, color, rows, next = null) => ({
    key, name, color, daily:seriesFor(rows,dates.length), previous:seriesFor(rows,dates.length,'previous'), next,
  });
  const groups = shop ? (shop.categories || []).filter(g => childOf(g.path,base))
    .sort((a,b) => categoryCompare(labelOf(a.path),labelOf(b.path)))
    .map((g,i) => make(g.path,labelOf(g.path),COLORS[i % COLORS.length],
      [{ ...g, previous:shop.previousCategories.find(p => p.path === g.path)?.daily }],
      shop.categories.some(c => childOf(c.path,g.path)) ? { ...level, path:g.path } : null))
    : platform ? shops.filter(s => s.platform === platform.id).map((s,i) =>
      make(s.id,s.label,COLORS[i % COLORS.length],[s],s.daily ? { platform:platform.id, shop:s.id } : null))
    : markets.map(m => make(m.id,m.name,m.color,shops.filter(s => s.platform === m.id),{ platform:m.id }));
  const shown = groups.length || !shop ? groups : shop.categories.filter(g => g.path === base)
    .map(g => make(g.path,labelOf(g.path),platform.color,[{ ...g, previous:shop.previousCategories.find(p => p.path === g.path)?.daily }]));
  const lines = shown.map(g => ({ ...g, value:sum(g.daily.map(row => row[idx])), prev:sum(g.previous.map(row => row[idx])),
    comparable:g.daily.filter(row => Number.isFinite(row[idx])).length === g.previous.filter(row => Number.isFinite(row[idx])).length }));
  const total = sum(lines.map(g => g.value));
  const prior = sum(lines.map(g => g.prev));
  return <section className="a-card s-card" aria-label="Доли заказов">
    <div className="a-bar">
      <b>Доли{category ? ' · ' + labelOf(category) : ''}</b>
      <nav className="sales-market-breadcrumb" aria-label="Уровень долей">
        <button type="button" className="a-btn ghost" onClick={() => jump(scope === 'all' ? {} : { platform:scope })}>
          {scope === 'all' ? 'Площадки' : 'Кабинеты ' + marketName(scope)}
        </button>
        {platform && scope === 'all' && <><span>›</span><button type="button" className="a-btn ghost" onClick={() => jump({ platform:platform.id })}>{platform.name}</button></>}
        {shop && <><span>›</span><button type="button" className="a-btn ghost" onClick={() => jump({ platform:platform.id,shop:shop.id })}>{shop.label}</button></>}
        {path && <><span>›</span><span>{labelOf(path)}</span></>}
      </nav>
      {segment(metric,setMetric,'Расчёт доли',[['revenue','По сумме заказов'],['orders','По штукам']])}
    </div>
    {total > 0 && <div className="sales-market-share-strip">
      {lines.filter(g => g.value > 0).map(g => <button key={g.key} type="button" style={{ flex:g.value, background:g.color }}
        title={g.name + ' · ' + percent(ratio(g.value,total,100))} aria-label={g.name + ' · ' + percent(ratio(g.value,total,100))}
        disabled={!g.next} onClick={() => jump(g.next)}>{g.value / total >= .09 ? percent(ratio(g.value,total,100)) : ''}</button>)}
    </div>}
    <div className="sales-market-share-grid">
      <div className="a-scroll"><table className="a-t sales-market-share-table">
        <thead><tr><th>{shop ? 'Категория' : platform ? 'Кабинет' : 'Площадка'}</th><th>{metric === 'orders' ? 'Заказы, шт' : 'Заказано, ₽'}</th><th>Доля</th><th>Была</th><th>Изменение</th></tr></thead>
        <tbody>{lines.map(g => {
          const value = ratio(g.value,total,100), before = ratio(g.prev,prior,100);
          return <tr key={g.key}><td>
            {g.next ? <button type="button" className="a-btn ghost sales-market-toggle" onClick={() => jump(g.next)}><i style={{ background:g.color }} />{g.name}<span aria-hidden="true">›</span></button>
              : <span className="sales-market-label"><i style={{ background:g.color }} />{g.name}</span>}
          </td><td className="n">{fmt(g.value)}</td><td className="n">{percent(value)}</td><td className="n">{percent(before)}</td>
            <td><Delta value={lines.every(line => line.comparable) ? delta(value,before,true) : null} unit="pp" goodWhen="neutral" /></td></tr>;
        })}</tbody>
      </table></div>
      {!!lines.length && <div className="sales-market-chart">
        <div className="a-hint">Доля по периодам (каждый столбец — 100%)</div>
        <StackChart buckets={buckets} groups={shown.map(g => graphGroup(g,buckets))} metric={metric} gran={gran} tip={tip} normalize showOrderBreakdown />
      </div>}
    </div>
    {tip.node}
  </section>;
}

const MARKET_DEFAULT_COLUMNS = [
  ['chart','Заказы по дням, ₽'], ['revenue','Заказано, ₽'], ['change','Δ'], ['share','Доля'],
  ['orders','Заказы, шт'], ['avgOrder','Ср. чек заказа'], ['views','Показы'], ['ctr','CTR'],
  ['crCart','CR корз.'], ['crOrder','CR заказ'], ['stock','Остаток'], ['spend','Расход, ₽'], ['drr','ДРР'],
];
const MARKET_COLUMNS = [...MARKET_DEFAULT_COLUMNS, ['pdpViews','Переходы в карточку'], ['cart','Корзины'],
  ['buyouts','Выкупы, шт'], ['buyoutRub','Выкупы, ₽'],
  ['adOrders','Заказы с рекламы, шт'], ['spendCpc','Расход за клики, ₽'], ['spendCpo','Расход за заказы, ₽']];
const MARKET_DEFAULTS = MARKET_DEFAULT_COLUMNS.map(([id]) => id);

function Assortment({ shops, dates, category }) {
  const [open, setOpen] = useState({});
  const [sort, setSort] = useState({ key:'revenue', desc:true });
  const [selected, setSelected] = useState([]);
  const [flat, setFlat] = useState(false);
  const [limit, setLimit] = useState(50);
  const [columns, setColumns] = useSalesColumns('markets', MARKET_DEFAULTS, MARKET_COLUMNS);
  const { groups, inventory, total, branches } = useMemo(() => {
    const groups = new Map(), inventory = new Map(), paths = new Set();
    const included = path => !selected.length || selected.some(branch => inSalesBranch(path, branch));
    for (const shop of shops) {
      const prior = new Map((shop.previousCategories || []).map(g => [g.path,g.daily]));
      for (const g of shop.categories || []) {
        if (g.path && g.path !== category && inSalesBranch(g.path, category)) paths.add(g.path);
        if (!included(g.path)) continue;
        if (!groups.has(g.path)) groups.set(g.path,[]);
        groups.get(g.path).push({ ...g, previous:prior.get(g.path) });
      }
      const previous = new Map((shop.previousArticles || []).map(a => [a.o,a.totals]));
      for (const a of shop.articles || []) {
        if (!included(a.category)) continue;
        if (!inventory.has(a.category)) inventory.set(a.category,[]);
        inventory.get(a.category).push({ ...a, previous:[previous.get(a.o)], daily:[a.totals], shop });
      }
    }
    const model = rows => {
      const current = comparison(rows,rows[0]?.o ? 1 : dates.length);
      const { out } = current;
      return { ...out, chart:rows[0]?.o ? [] : current.values.map(day => day[1]), stock:sum(rows.map(r => r.stock)), change:current.change('revenue'),
        ctr:ratio(out.pdpViews,out.views,100), crCart:ratio(out.cart,out.pdpViews,100), crOrder:ratio(out.orders,out.pdpViews,100) };
    };
    const totalRows = selected.length ? selected.flatMap(path => groups.get(path) || []) : shops;
    const baseDepth = category ? category.split(SEP).length : 0;
    const branches = [...paths].sort((a,b) => a.localeCompare(b,'ru')).map(path => ({
      path, label:labelOf(path), depth:path.split(SEP).length - baseDepth - 1,
    }));
    return { groups:new Map([...groups].map(([path, rows]) => [path,model(rows)])),
      inventory:new Map([...inventory].map(([path, rows]) => [path,rows.map(a => ({ ...a, values:model([a]) }))])),
      total:model(totalRows), branches };
  },[shops,dates,category,selected]);
  const toggle = path => setOpen(o => ({ ...o,[path]:!o[path] }));
  const sortKey = columns.includes(sort.key) ? sort.key : 'revenue';
  const desc = sortKey === sort.key ? sort.desc : true;
  const labels = new Map(MARKET_COLUMNS);
  const sorted = items => {
    const key = sortKey === 'share' ? 'revenue' : sortKey;
    return [...items].sort((a,b) => {
      const x = a.values[key], y = b.values[key];
      if (!Number.isFinite(x)) return Number.isFinite(y) ? 1 : 0;
      if (!Number.isFinite(y)) return -1;
      return (x-y) * (desc ? -1 : 1);
    });
  };
  function line(label, values, depth, key, kind) {
    return <tr key={key} className={kind === 'total' ? 'a-total sales-market-total' : kind === 'category' ? 's-cat d'+depth : ''}>
      <td><div className="sales-market-assortment-name" style={{ paddingInlineStart:depth*14 }}>{label}</div></td>
      {columns.map(k => <td key={k} className={k === 'chart' ? '' : 'n'}>
        {k === 'chart' ? (values.chart.some(Number.isFinite) && <AreaSpark values={values.chart} color="var(--a-accent)" />)
          : k === 'change' ? (values.change == null ? '—' : <Delta value={values.change} />)
          : k === 'share' ? percent(ratio(values.revenue,total.revenue,100))
          : ['ctr','crCart','crOrder','drr'].includes(k) ? percent(values[k]) : fmt(values[k])}</td>)}
    </tr>;
  }
  function article(a, depth) {
    const href = /^\d+$/.test(a.sku) ? (a.shop.platform === 'wb' ? 'https://www.wildberries.ru/catalog/'+a.sku+'/detail.aspx' : 'https://www.ozon.ru/product/'+a.sku+'/') : null;
    return line(<>{href ? <a href={href} target="_blank" rel="noreferrer" data-no-art>{a.o}</a> : <span data-no-art>{a.o}</span>}
      <small title={a.n}>{a.shop.label}{flat ? ' · ' + a.category : ''}</small></>,a.values,depth,a.shop.id+'|'+a.o);
  }
  function branch(paths, depth) {
    return sorted(paths.filter(path => groups.has(path)).map(path => ({ path, values:groups.get(path) }))).map(({path,values}) => {
      const expanded = !!open[path];
      return <React.Fragment key={path}>
        {line(<button type="button" className="a-btn ghost sales-market-toggle" title={path} aria-expanded={expanded} onClick={() => toggle(path)}><span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{labelOf(path)}</button>,values,depth,path,'category')}
        {expanded && branch([...groups.keys()].filter(child => childOf(child,path)),depth+1)}
        {expanded && sorted(inventory.get(path) || []).map(a => article(a, depth+1))}
      </React.Fragment>;
    });
  }
  const roots = selected.length ? selected : category ? [category] : [...groups.keys()].filter(path => childOf(path,''));
  const allArticles = flat ? sorted([...inventory.values()].flat()) : [];
  return <section className="a-card s-card sales-assortment">
    <div className="a-bar"><b>Категории и артикулы</b>{!flat && Object.values(open).some(Boolean) && <button className="a-btn ghost" onClick={() => setOpen({})}>Свернуть всё</button>}</div>
    <div className="a-bar sales-table-tools">
      <SalesBranchFilter branches={branches} selected={selected} onChange={paths => {
        setSelected(paths);
        setOpen(Object.fromEntries(paths.map(path => [path,true])));
        setLimit(50);
      }} />
      {segment(flat, setFlat, 'Строки таблицы', [[false,'Дерево категорий'],[true,'Список артикулов']])}
      <SalesColumnPicker options={MARKET_COLUMNS} columns={columns} onChange={setColumns} defaults={MARKET_DEFAULTS} />
    </div>
    <div className="a-scroll"><table className="a-t s-tree sales-market-table">
      <thead><tr><th>Категория / артикул</th>{columns.map(key =>
        <th key={key} aria-sort={sortKey === key ? desc ? 'descending' : 'ascending' : undefined}>
          {key === 'chart' ? labels.get(key) : <button type="button" className="a-btn ghost"
            onClick={() => setSort({ key,desc:sortKey === key ? !desc : true })}>{labels.get(key)}{sortKey === key ? desc ? ' ↓' : ' ↑' : ''}</button>}
        </th>)}</tr></thead>
      <tbody>
        {flat ? allArticles.slice(0,limit).map(a => article(a,0)) : branch(roots,0)}
        {flat && allArticles.length > limit && <tr><td colSpan={columns.length + 1}>
          <button type="button" className="a-btn ghost" onClick={() => setLimit(n => n+50)}>Показать ещё артикулы</button>
        </td></tr>}
        {line('Итого',total,0,'total','total')}
      </tbody>
    </table></div>
  </section>;
}

function CategoriesByPeriod({ shops, dates, buckets, gran, category, onCategory }) {
  const [metric,setMetric] = useState('revenue');
  const idx = KEYS.indexOf(metric);
  const lines = useMemo(() => {
    const groups = new Map();
    for (const shop of shops) for (const item of shop.categories || []) {
      if (!childOf(item.path,category) && item.path !== category) continue;
      if (!groups.has(item.path)) groups.set(item.path,[]);
      groups.get(item.path).push(item);
    }
    const paths = [...groups.keys()].filter(path => path !== category);
    return (paths.length ? paths : [...groups.keys()]).sort((a,b) => categoryCompare(labelOf(a),labelOf(b))).map(path => {
      const series = seriesFor(groups.get(path),dates.length);
      const values = buckets.map(b => sum(b.idx.map(i => series[i][idx])));
      const observed = values.filter(Number.isFinite);
      return { path, values, min:Math.min(...observed), max:Math.max(...observed), total:sum(values) };
    });
  },[shops,dates,buckets,category,idx]);
  return <section className="a-card s-card">
    <div className="a-bar">
      <b>Категории по {gran === 'day' ? 'дням' : gran === 'week' ? 'неделям' : 'месяцам'}</b>
      <select className="a-sel" aria-label="Показатель таблицы по периодам" value={metric} onChange={e => setMetric(e.target.value)}>
        {CHART.map(([key,label]) => <option value={key} key={key}>{label}</option>)}
      </select>
    </div>
    <div className="a-days"><table className="a-dt a-matrix">
      <thead><tr><th className="lbl">Категория</th><th className="tot">Итого</th>{buckets.map(b =>
        <th key={b.key}>{gran === 'month' ? b.key.slice(5,7)+'.'+b.key.slice(2,4) : b.key.slice(8)+'.'+b.key.slice(5,7)}</th>)}</tr></thead>
      <tbody>{lines.map(line => <tr key={line.path}>
        <td className="lbl"><button type="button" className="a-btn ghost" title={line.path} onClick={() => onCategory(line.path)}>{labelOf(line.path)}</button></td>
        <td className="tot">{fmt(line.total)}</td>
        {line.values.map((value,i) => <td key={buckets[i].key} style={{ background:heatColor(value,line.min,line.max,metric === 'spend' ? 'down' : 'up') }}>{fmt(value)}</td>)}
      </tr>)}</tbody>
    </table></div>
  </section>;
}

export default function SalesMarkets({ scope, category, setCategory, search, setSearch, dateFrom, dateTo, setDateRange, gran, setGran, control, active, StackChart, bucketsOf }) {
  const [report,setReport] = useState({ key:null,data:null,error:null });
  const [metric,setMetric] = useState('revenue');
  const [grouping,setGrouping] = useState('platform');
  const [retry,setRetry] = useState(0);
  const tip = useTip();
  const hideTip = tip.hide;
  const requestKey = JSON.stringify([scope,dateFrom,dateTo,search,category,retry]);
  const loading = report.key !== requestKey;
  const data = loading || report.error ? null : report.data;
  const error = loading ? null : report.error;
  useEffect(() => {
    if (!active) return undefined;
    hideTip();
    let controller;
    async function refresh(background) {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await getSalesMarkets({ dateFrom,dateTo,search,category,market:scope,layout:'full' },request.signal);
        if (!request.signal.aborted) setReport({ key:requestKey,data:response.data.data,error:null });
      } catch (err) {
        if (!background && !request.signal.aborted) {
          setReport(previous => ({ ...previous,key:requestKey,error:err.response?.data?.error || err.message }));
        }
      }
    }
    const timer = setTimeout(() => refresh(false),search ? 240 : 0);
    const update = setInterval(() => {
      const today = new Date().toLocaleDateString('en-CA',{ timeZone:'Europe/Moscow' });
      if (!document.hidden && dateFrom <= today && dateTo >= today) refresh(true);
    },15*60*1000);
    return () => { clearTimeout(timer); clearInterval(update); controller?.abort(); };
  },[scope,search,dateFrom,dateTo,category,requestKey,active,hideTip]);
  const { markets, shops, overall, buckets, graphs } = useMemo(() => {
    if (!data) return {};
    const { dates } = data;
    const shops = data.shops.filter(s => scope === 'all' || s.platform === scope);
    const markets = MARKETS.filter(m => shops.some(s => s.platform === m.id)).map(m => ({
      ...m, stats:comparison(shops.filter(s => s.platform === m.id),dates.length),
    }));
    const overall = comparison(shops,dates.length);
    const buckets = bucketsOf(dates,gran);
    const groups = scope === 'all' && grouping === 'platform' ? markets : [{ id:'total',name:'Итого',color:'var(--a-accent)',stats:overall }];
    return { markets,shops,overall,buckets,graphs:groups.map(g => graphGroup({ key:g.id,name:g.name,color:g.color,daily:g.stats.values },buckets)) };
  },[data,scope,gran,grouping,bucketsOf]);
  const { mixArticles, coInvestSelection } = useMemo(() => {
    const coInvestSelection = new Map(), mixArticles = [];
    for (const shop of shops || []) {
      if (!shop.articles?.length) continue;
      coInvestSelection.set(shop.id, new Set(shop.articles.map(a => a.o)));
      const previous = new Map((shop.previousArticles || []).map(a => [a.o, a.totals]));
      for (const article of shop.articles) {
        const [orders, revenue] = article.totals;
        const [prevOrders, prevRevenue] = previous.get(article.o) || [];
        mixArticles.push({ offer: article.o, path: article.category, orders, revenue, prevOrders, prevRevenue });
      }
    }
    return { mixArticles, coInvestSelection };
  }, [shops]);
  const categories = report.data?.categories || [];
  const childrenOf = parent => categories.filter(path => childOf(path,parent)).map(labelOf);
  const ready = shops?.some(s => s.daily);
  const partial = shops?.some(s => !s.daily || s.daily.some(d => d.slice(0,4).some(v => !Number.isFinite(v))));
  return <div className="mpui sa-page sales-markets">
    <div className="page-sticky">
      <div className="a-top">
        <h1>Аналитика продаж</h1>
        <ArtSearch value={search} onChange={setSearch} options={data?.options} style={{ minWidth:200 }} />
        <QuickPeriods from={dateFrom} to={dateTo} onChange={setDateRange} periods={[7,14,30,90]} yearToDate />
        <DateRangePicker from={dateFrom} to={dateTo} onChange={setDateRange} />
        {control}
      </div>
      {(category || categories.length > 0) && <CategoryNav tops={childrenOf('')} value={category} onChange={setCategory} childrenOf={childrenOf} />}
    </div>
    {error && <div className="a-empty" role="alert">{error} <button className="a-btn" onClick={() => setRetry(v => v+1)}>Повторить</button></div>}
    {loading && <div className="a-hint" role="status">Загружаем данные кабинетов…</div>}
    {data && !ready && <div className="a-empty">Данные выбранных кабинетов недоступны. <button className="a-btn" onClick={() => setRetry(v => v+1)}>Повторить</button></div>}
    {ready && (shops.some(s => s.matched) ? <>
      {partial && <div className="a-hint sales-market-coverage">Часть данных за выбранный период ещё недоступна. Итоги включают загруженные дни и кабинеты.</div>}
      <div className="a-kpis s-kpis sales-market-kpis">
        {KPI.map(item => item[0] === 'orderMix'
          ? <OrderMixKpi key="orderMix" articles={mixArticles} category={category} onPick={setCategory} />
          : item[0] === 'coInvest'
          ? <CoInvestKpi key="coInvest" selection={coInvestSelection} dateFrom={dateFrom} dateTo={dateTo} active={active} />
          : Array.isArray(item[0]) ? <div className="a-kpi s-roi-kpi" key={item[0][0]}>
          {item.map(metric => <div className="s-roi-half" key={metric[0]}><MetricCard item={metric} overall={overall} markets={scope === 'all' ? markets : []} split /></div>)}
        </div> : <div className="a-kpi" key={item[0]}><MetricCard item={item} overall={overall} markets={scope === 'all' ? markets : []} /></div>)}
      </div>
      <section className="a-card s-card">
        <div className="a-bar">
          <b>Динамика</b>
          {scope === 'all' && segment(grouping,setGrouping,'Разбивка динамики',[['total','Итого'],['platform','По площадкам']])}
          <select className="a-sel" aria-label="Показатель динамики" value={metric} onChange={e => setMetric(e.target.value)}>
            {CHART.map(([key,label]) => <option value={key} key={key}>{label}</option>)}
          </select>
          <div className="sales-market-gran">{segment(gran,setGran,'Период столбцов',PERIODS)}</div>
        </div>
        <div className="sales-market-chart"><StackChart buckets={buckets} groups={graphs} metric={metric} gran={gran} tip={tip} labels /></div>
        {graphs.length > 1 && <div className="sales-market-legend">{graphs.map(g => <span className="sales-market-label" key={g.key}><i style={{ background:g.color }} />{g.name}</span>)}</div>}
        {tip.node}
      </section>
      <SharePanel key={'shares|'+scope+'|'+category} {...{ markets,shops,scope,category,dates:data.dates,buckets,gran,StackChart }} />
      <Assortment key={'assortment|' + scope + '|' + category} shops={shops} dates={data.dates} category={category} />
      <CategoriesByPeriod {...{ shops,dates:data.dates,buckets,gran,category,onCategory:setCategory }} />
    </> : <div className="a-empty">По этим фильтрам товары не найдены.</div>)}
  </div>;
}
