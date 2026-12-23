import { FINANCE_COST_KEYS } from '../lib/pnlCalc';
import { useReadOnly } from '../lib/AccessContext';
import { accessStorage } from '../lib/accessClient';
import { sumAvailable } from '../lib/availableSum';
import { resultTint } from '../lib/resultTint';
import { inSalesBranch, SalesBranchFilter, SalesColumnPicker, useSalesColumns } from '../components/SalesTableControls';
import CategoryNav from '../components/CategoryNav';
import QuickPeriods from '../components/QuickPeriods';
import { barSignals, isRateMetric } from '../lib/chartSignals';
import { buyoutPnlTotals } from '../lib/pnlCalc';
import { BUYOUT_CHECK_HINT, buyoutCheckDays, buyoutCheckOf } from '../lib/buyoutCheck';
import { enrichSalesChart, FIN_CHART_METRICS } from '../lib/salesChartModel';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { isWbCabinet, isDeflyLike, shopOf } from '../lib/cabinets';
import SalesMarkets, { SalesScope } from './SalesMarkets';
import { CoInvestKpi, OrderMixKpi } from './SalesKpiCards';
import ArtSearch, { artMatch, isExactArt } from '../components/ArtSearch';
import dayjs from 'dayjs';
import { getSalesData, getSalesCardRatings, setSalesCategory, getFinancePnl, getFinanceCoefs, latestOnly } from '../api';
import { unitCoefs, unitProfit, returnOnCost } from './unitModel';
import { useTableCtl, ThCtl, ResetCtl } from '../components/TableTools';
import { useTax, useBuyerShare, useGroups } from './finShared';
import TableBuilder from './TableBuilder';
import Rnp from './Rnp';
import RnpMarkets from './RnpMarkets';
import DateRangePicker from '../components/DateRangePicker';
import {
  fmtInt, fmtPct, fmtBy, heatColor, naturalCompare, shortModel, derive, changePct, Delta,
  AreaSpark, SparkBars, useTip, DualChart, Funnel, DaysTable, drrClass, CHART_METRICS,
} from './AdsStats2';
import './ads2.css';
import './sales.css';

// ─────────────────────────────────────────────────────────────────────────
// «Аналитика продаж» — весь кабинет и категории товаров.
// Данные: GET /api/sales/data (все артикулы по дням, компактно). Всё
// суммирование — здесь, поэтому фильтры (категория, марка авто, поиск)
// и срезы считаются мгновенно.
// ─────────────────────────────────────────────────────────────────────────

const K = ['spendOther', 'views', 'pdpViews', 'cart', 'orders', 'revenue', 'spendCpc', 'spendCpo', 'clicks', 'adOrders', 'adRevenue', 'adViews'];
const SEP = ' / ';
// Цвета категорий (проверены на различимость, в т.ч. при дальтонизме).
// Цвет закреплён за категорией по её месту в справочнике, а не по рангу.
const CAT_COLORS = ['var(--s-c1)', 'var(--s-c2)', 'var(--s-c3)', 'var(--s-c4)', 'var(--s-c5)', 'var(--s-c6)'];
const OTHER_COLOR = 'var(--a-ink3)';
const HIDE_DAY_ROWS = ['avgCpcSearch', 'avgCpcRec', 'payoutPerBuyoutF', 'marginF', 'roiF'];
const SALES_CHART_METRICS = [...CHART_METRICS.filter(m => !/^avgCpc(Search|Rec|Cir|Auto|Top)$/.test(m.key)), ...FIN_CHART_METRICS];

const DEFAULT_TREE_COLUMNS = [
  ['rating', 'Рейтинг / отзывы'], ['spark', 'Заказы по дням'], ['revenue', 'Заказано, ₽'],
  ['delta', 'Динамика заказов в ₽'], ['share', 'Доля'], ['orders', 'Заказы, шт'],
  ['check', 'Ср. чек заказа'], ['views', 'Показы'], ['ctr', 'CTR'], ['crc', 'CR корз.'], ['cro', 'CR заказ'],
  ['stock', 'Остаток'], ['days', 'Запас'], ['spend', 'Расход'], ['drr', 'ДРР'],
];
const EXTRA_TREE_COLUMNS = [
  ['pdpViews', 'Переходы в карточку'], ['cart', 'Корзины'], ['clicks', 'Клики по рекламе'],
  ['avgCpc', 'Ср. цена клика, ₽'], ['adViews', 'Показы рекламы'], ['adOrders', 'Заказы с рекламы, шт'],
  ['adRevenue', 'Заказы с рекламы, ₽'], ['spendCpc', 'Расход за клики, ₽'], ['spendCpo', 'Расход за заказы, ₽'],
];
const TREE_COLUMNS = [...DEFAULT_TREE_COLUMNS, ...EXTRA_TREE_COLUMNS];
const TREE_DEFAULTS = DEFAULT_TREE_COLUMNS.map(([id]) => id);
const EMPTY_BRANCHES = [];

const fmtShort = v => {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace('.', ',')} млн`;
  if (a >= 1e3) return `${Math.round(v / 1e3)} тыс`;
  return String(Math.round(v));
};
const perDayTxt = v => !Number.isFinite(v) ? '—' : v.toFixed(v < 10 ? 1 : 0).replace('.', ',');

// ── Подготовка данных ────────────────────────────────────────────────────
function prepare(data) {
  const n = data.dates.length;
  const arts = data.articles.map((a, i) => {
    const o = { ...a, i, parts: a.cat.split(SEP), stockArr: new Array(n).fill(null), pos: new Array(n).fill(null), prev: null };
    for (const k of K) o[k] = new Float64Array(n);
    return o;
  });
  for (const r of data.rows) {
    const a = arts[r[0]], d = r[1]; a._wb = !!data._wb;
    a.views[d] = r[2]; a.pdpViews[d] = r[3]; a.cart[d] = r[4]; a.orders[d] = r[5]; a.revenue[d] = r[6];
    a.spendCpc[d] = r[7]; a.spendCpo[d] = r[8]; a.clicks[d] = r[9]; a.adOrders[d] = r[10]; a.adRevenue[d] = r[11];
    if (r[12] !== null) a.pos[d] = r[12];
    a.adViews[d] = data._wb ? r[13] : r[13] || 0; a.spendOther[d] = data._wb ? r[14] : 0;
  }
  // Остаток: в данных только дни, когда он менялся — переносим вперёд.
  const byArt = new Map();
  for (const [ai, d, v] of data.stock) { if (!byArt.has(ai)) byArt.set(ai, []); byArt.get(ai).push([d, v]); }
  for (const [ai, pts] of byArt) {
    const arr = arts[ai].stockArr;
    for (let p = 0; p < pts.length; p++) {
      const end = p + 1 < pts.length ? pts[p + 1][0] : n;
      for (let d = pts[p][0]; d < end; d++) arr[d] = pts[p][1];
    }
  }
  for (const p of data.prev || []) {
    arts[p[0]].prev = { views: p[1], pdpViews: p[2], cart: p[3], orders: p[4], revenue: p[5], spend: p[6], adOrders: p[7] };
  }
  for (const a of arts) {
    let rev = 0, ord = 0, sp = 0;
    for (let d = 0; d < n; d++) { rev += a.revenue[d]; ord += a.orders[d]; sp += a.spendCpc[d] + a.spendCpo[d] + a.spendOther[d]; }
    a.tRevenue = data._wb?sumAvailable(a.revenue):rev; a.tOrders = data._wb?sumAvailable(a.orders):ord; a.tSpend = data._wb?sumAvailable(Array.from({length:n},(_,d)=>a.spendCpc[d]+a.spendCpo[d]+a.spendOther[d])):sp;
    a.short = shortModel(a.n) || a.n;
  }
  return arts;
}

// Сумма по набору артикулов: массивы по дням + итоги + прошлый период.
function aggregate(list, n) {
  const s = {};
  for (const k of K) s[k] = new Float64Array(n);
  const stock = new Array(n).fill(null);
  let stockNow = null, prev = null, active = 0, pActive = 0;
  for (const a of list) {
    for (const k of K) { const src = a[k], dst = s[k]; for (let d = 0; d < n; d++) dst[d] += src[d]; }
    for (let d = 0; d < n; d++) if (a.stockArr[d] !== null) stock[d] = (stock[d] || 0) + a.stockArr[d];
    if (a.st !== null && a.st !== undefined) stockNow = (stockNow || 0) + a.st;
    if (a.prev) {
      prev = prev || { views: 0, pdpViews: 0, cart: 0, orders: 0, revenue: 0, spend: 0, adOrders: 0 };
      for (const k of Object.keys(prev)) prev[k] += a._wb && !Number.isFinite(a.prev[k]) ? NaN : a.prev[k] || 0;
    }
    if (a.tOrders > 0) active++;
    if (a.prev && a.prev.orders > 0) pActive++;
  }
  return { partial: list.some(a=>a._wb), s, stock, stockNow, prev, count: list.length, active, pActive, single: list.length === 1 ? list[0] : null };
}

// Модель в формате компонентов «Рекламы» (byDate, totals, prev), с
// разбивкой по дням, неделям или месяцам.
export function bucketsOf(dates, gran) {
  if (gran === 'day') return dates.map((d, i) => ({ key: d, idx: [i], last: d }));
  const map = new Map();
  dates.forEach((d, i) => {
    const key = gran === 'week' ? dayjs(d).subtract((dayjs(d).day() + 6) % 7, 'day').format('YYYY-MM-DD') : d.slice(0, 8) + '01';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(i);
  });
  return [...map.entries()].map(([key, idx]) => ({ key, idx, last: dates[idx[idx.length-1]] }));
}
function toModel(ag, buckets) {
  const byDate = {};
  const tot = {};
  for (const k of K) tot[k] = 0;
  for (const b of buckets) {
    const raw = {};
    for (const k of K) { let v = 0; for (const i of b.idx) v += ag.s[k][i]; raw[k] = ag.partial?sumAvailable(b.idx.map(i=>ag.s[k][i])):v; if(!ag.partial)tot[k] += v; }
    raw.spend = raw.spendCpc + raw.spendCpo + raw.spendOther;
    let st = null;
    for (const i of b.idx) if (ag.stock[i] !== null) st = ag.stock[i];
    let pos = null;
    if (ag.single) { const ps = b.idx.map(i => ag.single.pos[i]).filter(v => v !== null); pos = ps.length ? ps.reduce((x, y) => x + y, 0) / ps.length : null; }
    byDate[b.key] = { ...derive(raw, 'all'), stock: st, position: pos, avgCpc: raw.clicks > 0 ? raw.spendCpc / raw.clicks : null };
  }
  if(ag.partial)for(const k of K)tot[k]=sumAvailable(ag.s[k]);
  tot.spend = tot.spendCpc + tot.spendCpo + tot.spendOther;
  const totals = derive(tot, 'all');
  if(ag.partial){
    const spend=[],revenue=[],orders=[],adOrders=[];
    for(let i=0;i<ag.s.orders.length;i++){
      const cost=ag.s.spendCpc[i]+ag.s.spendCpo[i]+ag.s.spendOther[i];
      if(Number.isFinite(cost)&&Number.isFinite(ag.s.revenue[i])){spend.push(cost);revenue.push(ag.s.revenue[i]);}
      if(Number.isFinite(ag.s.orders[i])&&Number.isFinite(ag.s.adOrders[i])){orders.push(ag.s.orders[i]);adOrders.push(ag.s.adOrders[i]);}
    }
    const base=sumAvailable(revenue);totals.drr=base>0?sumAvailable(spend)/base*100:null;
    totals.adOrderBase=sumAvailable(orders);totals.adOrdersMatched=sumAvailable(adOrders);
  }
  totals.avgCpc = tot.clicks > 0 ? tot.spendCpc / tot.clicks : null;
  const prev = ag.prev ? derive({ ...ag.prev, spendCpc: 0, spendCpo: 0, clicks: 0 }, 'all') : null;
  if (prev) { prev.spend = ag.prev.spend; prev.drr = ag.prev.revenue > 0 ? ag.prev.spend / ag.prev.revenue * 100 : null; prev.adOrders = ag.prev.adOrders; }
  return { byDate, totals, prev, stockNow: ag.stockNow };
}

// Дерево категорий из путей артикулов.
function buildTree(arts, order) {
  const rank = new Map(order.map((x, i) => [x, i]));
  const root = { path: '', name: 'Все', depth: 0, children: new Map(), arts: [] };
  for (const a of arts) {
    let node = root;
    node.arts.push(a);
    a.parts.forEach((name, i) => {
      const path = a.parts.slice(0, i + 1).join(SEP);
      if (!node.children.has(name)) node.children.set(name, { path, name, depth: i + 1, children: new Map(), arts: [], parent: node });
      node = node.children.get(name);
      node.arts.push(a);
    });
  }
  const finish = node => {
    node.kids = [...node.children.values()].sort((x, y) => {
      const rx = rank.has(x.name) ? rank.get(x.name) : 1e6, ry = rank.has(y.name) ? rank.get(y.name) : 1e6;
      return rx !== ry ? rx - ry : naturalCompare(x.name, y.name);
    });
    node.kids.forEach((k, i) => { k.slot = i; finish(k); });
  };
  finish(root);
  const byPath = new Map();
  const walk = nd => { byPath.set(nd.path, nd); nd.kids.forEach(walk); };
  walk(root);
  return { root, byPath };
}

// Сколько дней хватит остатка при темпе последних 7 полных дней.
function stockDaysOf(ag, dates) {
  if (ag.stockNow === null) return null;
  const today = dayjs().format('YYYY-MM-DD');
  const idx = dates.map((d, i) => [d, i]).filter(([d]) => d < today).slice(-7).map(([, i]) => i);
  if (!idx.length) return null;
  const perDay = idx.reduce((s, i) => s + ag.s.orders[i], 0) / idx.length;
  return perDay > 0 ? ag.stockNow / perDay : null;
}

// ── График «по категориям»: столбцы с разбивкой по подкатегориям ─────────
const STACK_METRICS = SALES_CHART_METRICS;
export function StackChart({ buckets, groups, metric, tip, gran, normalize, labels, showOrderBreakdown = false }) {
  const boxRef = useRef(null);
  const [w, setW] = useState(680);
  useEffect(() => {
    if (!boxRef.current) return undefined;
    const ro = new ResizeObserver(e => { const cw = e[0]?.contentRect?.width; if (cw) setW(Math.round(cw)); });
    ro.observe(boxRef.current);
    return () => ro.disconnect();
  }, []);
  const [hover, setHover] = useState(null);
  const h = 250, pl = 52, pr = 12, pt = labels ? 22 : 14, pb = 22;
  const iw = w - pl - pr, ih = h - pt - pb, n = buckets.length || 1, bw = iw / n;
  const val = (g, b, key = metric) => {
    if (g.model) return g.model.byDate[b.key]?.[key] ?? null;
    let v = 0;
    for (const i of b.idx) v += key === 'spend' ? g.ag.s.spendCpc[i] + g.ag.s.spendCpo[i] + (g.ag.s.spendOther?.[i] ?? 0) : g.ag.s[key][i];
    return v;
  };
  const raw = buckets.map(b => groups.map(g => val(g, b)));
  const signals = barSignals(raw.map(c => c.every(v => v === null) ? null : c.reduce((a,b)=>a+(b||0),0)), {baseline:'period',dates:buckets.map(b=>b.key),gran,metric,durations:buckets.map(b=>b.idx.length),pending:buckets.map(b=>groups.some(g=>g.model?.byDate[b.key]?._provisional) || ((b.last || b.key) >= new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'})))});
  // normalize — каждый столбец 100%: видно, как менялась доля, а не объём.
  const cols = normalize ? raw.map(c => { const t = c.reduce((s, v) => s + v, 0); return c.map(v => t ? v / t * 100 : 0); }) : raw;
  const max = normalize ? 100 : Math.max(1, ...cols.map(c => c.reduce((s, v) => s + v, 0)));
  const step = normalize ? 25 : (() => { const r = max / 4, p = Math.pow(10, Math.floor(Math.log10(r))); return [1, 2, 2.5, 5, 10].map(m => m * p).find(x => x >= r); })();
  const ticks = []; for (let v = 0; ; v += step) { ticks.push(v); if (v >= max - step * 0.001 || ticks.length > 12) break; }
  const top = ticks[ticks.length - 1] || 1;
  const y = v => pt + ih - v / top * ih;
  // Подписи над столбцами: все, если хватает места; иначе через один-два
  // плюс максимум и последний.
  const totals = cols.map(c => c.reduce((s, v) => s + v, 0));
  const labelSet = (() => {
    if (!labels) return new Set();
    const every = Math.max(1, Math.ceil(34 / bw));
    const set = new Set();
    totals.forEach((v, i) => { if (v && (n - 1 - i) % every === 0) set.add(i); });
    let mx = 0; totals.forEach((v, i) => { if (v > totals[mx]) mx = i; });
    if (totals[mx]) set.add(mx);
    return set;
  })();
  const short = v => { const a = Math.abs(v); if (normalize) return `${Math.round(v)}%`; if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace('.', ',')}м`; if (a >= 1e4) return `${Math.round(v / 1e3)}к`; if (a >= 1e3) return `${(v / 1e3).toFixed(1).replace('.', ',')}к`; return String(Math.round(v)); };
  const xStep = Math.ceil(n / Math.max(2, Math.floor(iw / 64)));
  const label = k => gran === 'month' ? dayjs(k).format('MM.YYYY') : `${k.slice(8)}.${k.slice(5, 7)}`;
  return (
    <div ref={boxRef} style={{ width: '100%' }}>
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" style={{ display: 'block' }} onMouseLeave={() => { tip.hide(); setHover(null); }}>
        {ticks.map(v => (
          <g key={v}>
            <line x1={pl} x2={w - pr} y1={y(v)} y2={y(v)} stroke="var(--a-grid)" />
            <text x={pl - 6} y={y(v) + 3.5} textAnchor="end" fontSize="10" fill="var(--a-ink3)" fontFamily="JetBrains Mono, monospace">{normalize ? `${v}%` : fmtShort(v)}</text>
          </g>
        ))}
        {buckets.map((b, i) => {
          let acc = 0;
          const x0 = pl + i * bw + Math.min(3, bw * 0.12), width = Math.max(1, bw - Math.min(6, bw * 0.24));
          return (
            <g key={b.key} opacity={hover === null || hover === i ? 1 : 0.55}>
              {groups.length > 1 && <rect x={x0} y={y(totals[i])-4} width={width} height={3} fill={signals[i].color} />}
              {groups.map((g, gi) => {
                const v = cols[i][gi];
                if (!v) return null;
                const y1 = y(acc + v), y0 = y(acc);
                acc += v;
                // 2px зазор между сегментами — цветом фона.
                return <rect key={g.key} x={x0} y={y1} width={width} height={Math.max(0.5, y0 - y1 - 1)} fill={groups.length === 1 ? signals[i].color : g.color} rx={gi === groups.length - 1 ? 2 : 0} />;
              })}
            </g>
          );
        })}
        {labels && buckets.map((b, i) => labelSet.has(i) ? (
          <text key={'v' + b.key} x={pl + i * bw + bw / 2} y={y(totals[i]) - 5} textAnchor="middle" fontSize="10" fontWeight="600" fill="var(--a-ink2)"
            fontFamily="JetBrains Mono, monospace" paintOrder="stroke" stroke="var(--a-panel)" strokeWidth="3">{short(totals[i])}</text>
        ) : null)}
        {buckets.map((b, i) => ((i % xStep === 0 && n - 1 - i >= xStep / 2) || i === n - 1) ? (
          <text key={'x' + b.key} x={pl + i * bw + bw / 2} y={h - 6} textAnchor="middle" fontSize="10" fill="var(--a-ink3)" fontFamily="JetBrains Mono, monospace">{label(b.key)}</text>
        ) : null)}
        {buckets.map((b, i) => (
          <rect key={'h' + b.key} x={pl + i * bw} y={0} width={bw} height={h} fill="transparent"
            onMouseMove={e => {
              setHover(i);
              const breakdown = (key = metric, title, unit = '') => {
                const values = key === metric ? raw[i] : groups.map(g => val(g, b, key));
                const total = values.reduce((sum, value) => sum + (value || 0), 0);
                return (
                  <div key={key} style={key === 'orders' && title ? { marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--a-line)' } : undefined}>
                    {title && <div style={{ color: 'var(--a-ink3)', marginBottom: 2 }}>{title}</div>}
                    {groups.map((g, gi) => values[gi] ? (
                      <div key={g.key}><span style={{ color: g.color }}>■</span> {g.name}: <b>{fmtInt(values[gi])}{unit}</b> <span style={{ color: 'var(--a-ink3)' }}>{fmtPct(total ? values[gi] / total * 100 : 0)}</span></div>
                    ) : null)}
                    <div style={{ marginTop: 3 }}>Всего: <b>{fmtInt(total)}{unit}</b></div>
                    {key === metric && <div style={{ fontSize: 11, maxWidth: 260 }}>{signals[i].text}</div>}
                  </div>
                );
              };
              tip.show(e, (
                <div>
                  <div style={{ color: 'var(--a-ink3)', marginBottom: 3 }}>{gran === 'day' ? dayjs(b.key).format('DD.MM.YYYY') : gran === 'week' ? `неделя с ${dayjs(b.key).format('DD.MM')}` : dayjs(b.key).format('MM.YYYY')}</div>
                  {showOrderBreakdown ? <>
                    {breakdown('revenue', 'Сумма заказов', ' ₽')}
                    {breakdown('orders', 'Количество заказов', ' шт.')}
                  </> : breakdown()}
                </div>
              ));
            }} />
        ))}
      </svg>
      <div className="s-legend">
        {groups.map(g => <span key={g.key}><i style={{ background: g.color }} />{g.name}</span>)}
      </div>
    </div>
  );
}

// ── Доли: из чего складываются продажи выбранной категории ───────────────
export const ORIGINS = [
  ['Японские', ['Toyota', 'Lexus', 'Honda', 'Nissan', 'Mitsubishi', 'Mazda', 'Subaru', 'Suzuki', 'Daihatsu', 'Infiniti', 'Isuzu']],
  ['Китайские', ['Haval', 'Chery', 'Geely', 'Changan', 'Jetour', 'Exeed', 'Omoda', 'Tank', 'JAC', 'FAW', 'Great Wall', 'Lifan', 'Jaecoo', 'Livan', 'Belgee', 'Kaiyi', 'Dongfeng', 'GAC', 'BYD', 'Hongqi', 'Zeekr', 'Li Auto', 'Voyah']],
  ['Корейские', ['Hyundai', 'Kia', 'SsangYong', 'Daewoo', 'Genesis']],
  ['Европейские', ['Volkswagen', 'Skoda', 'Renault', 'BMW', 'Audi', 'Mercedes', 'Opel', 'Peugeot', 'Citroen', 'Volvo', 'Land Rover', 'Porsche']],
  ['Американские', ['Ford', 'Chevrolet', 'Jeep', 'Cadillac']],
  ['Отечественные', ['Лада', 'УАЗ', 'ГАЗ', 'Нива', 'Москвич']],
];
export const ORIGIN_OF = new Map(ORIGINS.flatMap(([o, bs]) => bs.map(b => [b, o])));
const NO_BRAND = 'Без марки';
const SHARE_DIMS = [['cat', 'Подкатегории'], ['origin', 'Страна марки'], ['brand', 'Марки авто'], ['top', 'Артикулы']];

function SharesCard({ node, kids, colorNode, brandRank, dates, buckets, gran, tip, agOf, onPickCat, onPickBrand, cabinet }) {
  const [dim, setDim] = useState('cat');
  const [metric, setMetric] = useState('revenue');
  const [showTrend, setShowTrend] = useState(true);
  const dims = SHARE_DIMS.filter(([k]) => isDeflyLike(cabinet) || (k !== 'origin' && k !== 'brand'));
  const d = dim === 'cat' && !kids.length ? 'top' : dim;
  const val = a => metric === 'revenue' ? a.tRevenue : a.tOrders;
  const pval = a => a.prev ? (metric === 'revenue' ? a.prev.revenue : a.prev.orders) : 0;

  const groups = useMemo(() => {
    let list;
    if (d === 'cat') {
      list = kids.map(k => ({ key: k.path, name: k.name, arts: k.arts, color: CAT_COLORS[colorNode?.children?.get(k.name)?.slot] || OTHER_COLOR, pick: () => onPickCat(k.path) }));
    } else if (d === 'origin') {
      const m = new Map();
      for (const a of node.arts) { const o = a.brand ? (ORIGIN_OF.get(a.brand) || 'Другие') : NO_BRAND; if (!m.has(o)) m.set(o, []); m.get(o).push(a); }
      const order = [...ORIGINS.map(x => x[0]), 'Другие', NO_BRAND];
      list = order.filter(o => m.has(o)).map(o => ({ key: o, name: o, arts: m.get(o), color: CAT_COLORS[ORIGINS.findIndex(x => x[0] === o)] || OTHER_COLOR }));
    } else {
      const m = new Map();
      for (const a of node.arts) {
        const k = d === 'brand' ? (a.brand || NO_BRAND) : a.o;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(a);
      }
      const all = [...m.entries()].map(([k, arts]) => ({ k, arts, v: arts.reduce((s, a) => s + val(a), 0) })).sort((x, y) => y.v - x.v);
      const top = all.filter(x => x.k !== NO_BRAND).slice(0, 8);
      const rest = all.filter(x => !top.includes(x));
      // Цвет марки — по её месту в общем рейтинге кабинета, а не в текущем фильтре.
      list = top.map((x, i) => ({
        key: x.k, name: d === 'brand' ? x.k : `${x.k} · ${x.arts[0].short}`, arts: x.arts,
        color: d === 'brand' ? (CAT_COLORS[brandRank.get(x.k)] || OTHER_COLOR) : (CAT_COLORS[i] || OTHER_COLOR),
        pick: d === 'brand' ? () => onPickBrand(x.k) : null,
      }));
      if (rest.length) list.push({ key: '__rest', name: `Остальные (${rest.length})`, arts: rest.flatMap(x => x.arts), color: OTHER_COLOR });
    }
    const tot = list.reduce((s, g) => s + g.arts.reduce((x, a) => x + val(a), 0), 0);
    const ptot = list.reduce((s, g) => s + g.arts.reduce((x, a) => x + pval(a), 0), 0);
    return list.map(g => {
      const v = g.arts.reduce((x, a) => x + val(a), 0), pv = g.arts.reduce((x, a) => x + pval(a), 0);
      const share = tot ? v / tot * 100 : null, pshare = ptot ? pv / ptot * 100 : null;
      return { ...g, v, pv, share, pshare, delta: share !== null && pshare !== null ? share - pshare : null, ag: agOf(g.arts) };
    });
  }, [d, metric, node, kids, colorNode, brandRank, agOf]); // eslint-disable-line react-hooks/exhaustive-deps

  const fmtV = v => metric === 'revenue' ? `${fmtInt(v)} ₽` : `${fmtInt(v)} шт`;
  return (
    <div className="a-card" style={{ padding: 14 }}>
      <div className="a-bar" style={{ marginBottom: 12 }}>
        <b style={{ fontSize: 14 }}>Доли{node.path ? ` · ${node.name}` : ''}</b>
        <span className="a-seg">{dims.map(([k, l]) => <button key={k} type="button" className={d === k ? 'on' : ''} onClick={() => setDim(k)} disabled={k === 'cat' && !kids.length}>{l}</button>)}</span>
        <span className="a-seg">{[['revenue', 'по сумме заказов'], ['orders', 'по штукам']].map(([k, l]) => <button key={k} type="button" className={metric === k ? 'on' : ''} onClick={() => setMetric(k)}>{l}</button>)}</span>
        <button type="button" className="a-toggle" style={{ marginLeft: 'auto' }} onClick={() => setShowTrend(v => !v)}><span className={`a-sw ${showTrend ? 'on' : ''}`} />Как менялась доля</button>
      </div>
      <div className="s-strip">
        {groups.filter(g => g.share > 0).map(g => (
          <div key={g.key} style={{ flexGrow: g.share, background: g.color }} title={`${g.name}: ${fmtPct(g.share)}`}
            onMouseMove={e => tip.show(e, <div><b>{g.name}</b><div>{fmtPct(g.share)} · {fmtV(g.v)}</div></div>)} onMouseLeave={tip.hide}>
            {g.share >= 6 && <span>{g.share.toFixed(g.share < 10 ? 1 : 0).replace('.', ',')}%</span>}
          </div>
        ))}
      </div>
      <div className={showTrend ? 's-two' : ''} style={{ marginTop: 12 }}>
        <div className="a-scroll">
          <table className="a-t s-slice">
            <thead><tr><th>{SHARE_DIMS.find(x => x[0] === d)[1]}</th><th className="r">{metric === 'revenue' ? 'Заказано, ₽' : 'Заказы, шт'}</th><th className="r">Доля</th><th className="r">Была</th><th className="r">Изменение</th></tr></thead>
            <tbody>
              {groups.map(g => (
                <tr key={g.key} className={g.pick ? 'row' : ''} onClick={g.pick || undefined} title={g.pick ? 'Показать только это' : ''}>
                  <td><span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}><i className="s-dot" style={{ background: g.color }} />{g.name}</span></td>
                  <td className="n r">{fmtInt(g.v)}</td>
                  <td className="r"><span className="s-part"><i style={{ width: `${Math.min(100, g.share || 0)}%`, background: g.color }} /><b className="n">{fmtPct(g.share)}</b></span></td>
                  <td className="n r muted">{fmtPct(g.pshare)}</td>
                  <td className="r"><Delta value={g.delta} unit="pp" goodWhen="neutral" title="Изменение доли к прошлому периоду той же длины, в процентных пунктах" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {showTrend && (
          <div>
            <div className="a-hint" style={{ marginBottom: 4 }}>Доля по {gran === 'day' ? 'дням' : gran === 'week' ? 'неделям' : 'месяцам'} (каждый столбец — 100%)</div>
            <StackChart buckets={buckets} groups={groups} metric={metric} tip={tip} gran={gran} normalize showOrderBreakdown />
          </div>
        )}
      </div>
    </div>
  );
}

// ── Карточка артикула ────────────────────────────────────────────────────
function ArticleDetail({ a, dates, buckets, gran, tip, leafPaths, onMoveCategory, pnl, forecast, shareAt, tax }) {
  const readOnly = useReadOnly();
  const model = useMemo(() => enrichSalesChart([a],dates,buckets,toModel(aggregate([a], dates.length), buckets),{pnl,forecast,shareAt,tax}), [a, dates, buckets,pnl,forecast,shareAt,tax]);
  const [custom, setCustom] = useState('');
  const sd = stockDaysOf(aggregate([a], dates.length), dates);
  return (
    <div className="a-dwrap">
      <div className="a-box wide">
        <h4>Динамика {gran !== 'day' && <span className="a-hint">по {gran === 'week' ? 'неделям' : 'месяцам'}</span>}</h4>
        <DualChart signalBaseline="period" dates={buckets.map(b => b.key)} byDate={model.byDate} events={[]} tip={tip} mode="all"
          metricsList={SALES_CHART_METRICS} storeKey="mp-sales-art-chart" defaults={{ left: 'revenue', right: null }} remember={false} gran={gran} />
      </div>
      <div className="a-box">
        <h4>Воронка за период</h4>
        <Funnel totals={model.totals} prev={model.prev} mode="all" />
      </div>
      <div className="a-box">
        <h4>О товаре</h4>
        <div className="a-kv">
          <span>Название</span><span style={{ textAlign: 'right' }}>{a.n || '—'}</span>
          <span>Марка авто</span><b>{a.brand || '—'}</b>
          <span>Остаток сейчас</span><b className="n">{fmtInt(a.st)} шт{sd !== null ? ` · ≈ ${Math.round(sd)} дн` : ''}</b>
          <span>Средний чек</span><b className="n">{model.totals.orders ? fmtInt(model.totals.revenue / model.totals.orders) : '—'} ₽</b>
          <span>Расход: клик / заказ</span><b className="n">{fmtInt(model.totals.spendCpc)} / {fmtInt(model.totals.spendCpo)} ₽</b>
          <span>Категория</span>
          <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap', alignItems: 'center' }}>
            <select disabled={readOnly} className="a-sel" value={a.cat} onChange={e => { if (e.target.value === '__custom') return; onMoveCategory(a, e.target.value); }} style={{ padding: '3px 6px', fontSize: 12, maxWidth: 300 }}>
              {!leafPaths.includes(a.cat) && <option value={a.cat}>{a.cat}</option>}
              {leafPaths.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
            {!readOnly && a.manual && <button type="button" className="a-btn" style={{ padding: '3px 9px', fontSize: 12 }} title={`Автоматически: ${a.auto}`} onClick={() => onMoveCategory(a, null)}>↺ авто</button>}
          </span>
          {!readOnly && <><span>Новая категория</span>
          <form style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }} onSubmit={e => { e.preventDefault(); if (custom.trim()) { onMoveCategory(a, custom.trim()); setCustom(''); } }}>
            <input className="a-input" value={custom} onChange={e => setCustom(e.target.value)} placeholder="Аксессуары / Органайзеры" style={{ padding: '3px 8px', fontSize: 12, width: 190 }} />
            <button type="submit" className="a-btn" style={{ padding: '3px 9px', fontSize: 12 }} disabled={!custom.trim()}>Перенести</button>
          </form></>}
        </div>
      </div>
      <div className="a-box wide">
        <h4>По {gran === 'day' ? 'дням' : gran === 'week' ? 'неделям' : 'месяцам'} <span className="a-hint">свежие справа</span></h4>
        <DaysTable dates={buckets.map(b => b.key)} model={model} mode="all" hideKeys={HIDE_DAY_ROWS} />
      </div>
    </div>
  );
}

// ── Срезы ────────────────────────────────────────────────────────────────
// Значение колонки для сортировки и фильтра: c.s(r), иначе — из текста ячейки
// ("1 234" → 1234, "12,5%" → 12.5), иначе сам текст.
const sliceVal = (c, r) => {
  if (c.s) return c.s(r);
  const v = c.v(r);
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\s\u00a0₽%]/g, '').replace(',', '.').replace('−', '-');
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : v;
};
// У артикульных срезов после «Артикул» — колонка категории (сортируется по клику).
const CAT_COL = { t: 'Категория', v: r => { const p = r.a.parts || String(r.a.cat || '').split(SEP); return <span className="s-catcell" title={p.join(SEP)}>{p.slice(1).join(SEP) || p[0]}</span>; }, s: r => r.a.cat };
const ROWS_FOLDED = 10;
export function FoldBtn({ total, full, setFull, limit = ROWS_FOLDED }) {
  if (total <= limit) return null;
  return (
    <button type="button" className="s-fold" onClick={() => setFull(f => !f)}>
      {full ? 'Свернуть ▲' : `Показать все ${total} ▼`}
    </button>
  );
}
function SliceTable({ rows, cols: cols0, onOpen, empty, id }) {
  const cols = cols0[0]?.t === 'Артикул' && rows[0]?.a ? [cols0[0], CAT_COL, ...cols0.slice(1)] : cols0;
  // Сортировка (клик по названию колонки) и фильтр «от … до» (воронка) — как в других таблицах.
  const ctl = useTableCtl(id ? `slice-${id}` : null);
  // Свёрнуто — первые 10 строк; «Показать все» разворачивает таблицу целиком.
  const [full, setFull] = useState(false);
  if (!rows.length) return <div className="a-empty" style={{ padding: 18 }}>{empty}</div>;
  const shown = ctl.apply(rows, (r, k) => { const c = cols.find(x => x.t === k); return c ? sliceVal(c, r) : null; });
  const vis = full ? shown : shown.slice(0, ROWS_FOLDED);
  return (
    <div className="a-scroll">
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}><ResetCtl ctl={ctl} /></div>
      <table className="a-t s-slice">
        <thead><tr>{cols.map(c => <ThCtl key={c.t} ctl={ctl} k={c.t} className={c.num ? 'r' : ''} filter={!!c.num}>{c.t}</ThCtl>)}</tr></thead>
        <tbody>
          {!shown.length && <tr><td colSpan={cols.length} className="muted" style={{ padding: 12 }}>Ничего не подходит под фильтр</td></tr>}
          {vis.map(r => (
            <tr key={r.key} className="row" onClick={onOpen ? () => onOpen(r) : undefined}>
              {cols.map(c => <td key={c.t} className={c.num ? 'n r' : ''}>{c.v(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <FoldBtn total={shown.length} full={full} setFull={setFull} />
    </div>
  );
}
const artCell = a => (
  <div className="a-art"><div style={{ minWidth: 0 }}><div className="id">{a.o}</div><div className="model" title={a.n}>{a.short}</div></div></div>
);

const FINDER_HINT = {
  loss: 'По прогнозу юнит-экономики (заказы периода × % выкупа минус комиссия, логистика, реклама, себестоимость, налог) — товары, которые сейчас продаются в минус. Только с заполненной себестоимостью.',
  adwaste: 'Расход на рекламу от 300 ₽, а заказов с рекламы нет, или ДРР выше 25%. Кандидаты снизить ставки или выключить РК.',
  crdrop: 'Переходов в карточку достаточно (от 30), но конверсия в заказ упала больше чем на 30% к прошлому периоду: цена, отзывы, фото, наличие размеров/конкуренты.',
  viewsdrop: 'Показы упали больше чем на 40% к прошлому периоду (было от 300): позиции в поиске, выключенная реклама, наличие на складах.',
  lowbuy: 'Выкуп ниже 65% (по фактическим доставкам и отменам за 30–45 дней): описание, размеры/совместимость, качество — каждый невыкуп стоит двух логистик.',
  check: 'Средний чек заказа изменился больше чем на 10% к прошлому периоду — изменилась цена, СПП или скидка.',
  scale: 'Маржа по прогнозу от 25% и запаса хватит минимум на 3 недели — сюда выгодно добавить рекламу/трафик.',
  superprofit: 'Маржа по прогнозу юнит-экономики не ниже порога (с учётом рекламы, комиссии, логистики, себестоимости и налога). Порог можно поменять справа.',
  stars: 'Звёзды: в верхних 20% по сумме заказов и при этом маржа от 15%. Главные кормильцы — следить за остатками и позициями в первую очередь.',
  lowmargin: 'Продаются, но маржа по прогнозу от 0 до 10%: любое удорожание логистики или рекламы уведёт в минус. Кандидаты поднять цену или снизить ДРР.',
  adeats: 'Реклама съедает больше половины прибыли: ДРР больше, чем маржа после рекламы. Выручку даёт, но деньги уходят Ozon.',
  growth: 'Заказы выросли в 1,5 раза и больше к прошлому периоду (было от 3). Проверьте остатки — рост легко упрётся в дефицит.',
  fall: 'Заказы упали на 40% и больше к прошлому периоду (было от 5): позиции, цена, остатки на складах, конкуренты.',
  noads: 'От 3 заказов за период без рекламы — органика работает, стоит протестировать рекламу.',
  highcr: 'Конверсия в заказ в 1,5 раза выше средней, а показов меньше средних — карточка продаёт, ей не хватает трафика.',
};

// ═════════════════════════════════════════════════════════════════════════
export default function SalesAnalytics({ cabinet, view, active = true }) {
  const [scope, setScope] = useState('cabinet');
  const [category, setCategory] = useState('');
  const [dateFrom, setDateFrom] = useState(() => dayjs().subtract(29, 'day').format('YYYY-MM-DD'));
  const [dateTo, setDateTo] = useState(() => dayjs().format('YYYY-MM-DD'));
  const [search, setSearch] = useState('');
  const [gran, setGran] = useState('day');
  const setDateRange = (from,to) => {setDateFrom(from);setDateTo(to);};
  const control = isDeflyLike(cabinet)
    ? <SalesScope scope={scope} setScope={setScope} cabinetLabel={shopOf(cabinet)?.label || cabinet} />
    : null;
  if (control && scope !== 'cabinet' && view === 'rnp') return <RnpMarkets
    {...{scope,search,setSearch,dateFrom,dateTo,setDateRange,gran,setGran,control,active,bucketsOf}} />;
  if (control && scope !== 'cabinet') return <SalesMarkets
    {...{scope,category,setCategory,search,setSearch,dateFrom,dateTo,setDateRange,gran,setGran,control,active,StackChart,bucketsOf}} />;
  return <CabinetSales {...{cabinet,view,active,control,dateFrom,dateTo,setDateFrom,setDateTo,search,setSearch,gran,setGran,sel:category,setSel:setCategory}} />;
}

function CabinetSales({ cabinet, view, active, control, dateFrom, dateTo, setDateFrom, setDateTo, search, setSearch, gran, setGran, sel, setSel }) {
  const today = dayjs().format('YYYY-MM-DD');
  const grp=useGroups(cabinet);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [brand, setBrand] = useState('');
  const [chartMode, setChartMode] = useState('cats');
  // Тумблер: столбцы целиком (итог) или с разбивкой по категориям.
  const [split, setSplit] = useState(false);
  const [stackMetric, setStackMetric] = useState('revenue');
  useEffect(() => { if (active) { setChartMode('cats'); setStackMetric('revenue'); setSplit(false); } }, [active,cabinet]);
  const [columns, setColumns] = useSalesColumns('cabinet', TREE_DEFAULTS, TREE_COLUMNS);
  const [branchChoice, setBranchChoice] = useState({ scope: null, paths: [] });
  const [flatTree, setFlatTree] = useState(false);
  const [flatLimit, setFlatLimit] = useState(50);
  const [sort, setSort] = useState({ key: 'revenue', dir: -1 });
  const [open, setOpen] = useState(() => new Set());
  const [openArt, setOpenArt] = useState(null);
  const [showAll, setShowAll] = useState(() => new Set());
  const [slice, setSlice] = useState('loss');
  // Порог «сверхприбыльных» (маржа от N%), помнится в браузере.
  const [superPct, setSuperPctRaw] = useState(() => { try { return Number(accessStorage.getItem('mp-superpct')) || 20; } catch (e) { return 20; } });
  const setSuperPct = v => { setSuperPctRaw(v); try { accessStorage.setItem('mp-superpct', String(v)); } catch (e) { /* ignore */ } };
  const [matrixMetric, setMatrixMetric] = useState('revenue');
  const tip = useTip();
  // Ширина видимой части таблицы: карточка артикула внутри широкой таблицы
  // прилипает к левому краю и не уезжает вправо при прокрутке.
  const treeRef = useRef(null);
  const [treeW, setTreeW] = useState(1100);
  useEffect(() => {
    if (!treeRef.current) return undefined;
    const ro = new ResizeObserver(e => { const cw = e[0]?.contentRect?.width; if (cw) setTreeW(Math.round(cw)); });
    ro.observe(treeRef.current);
    return () => ro.disconnect();
  }, [data]);

  const requestScope = useRef(Symbol('sales'));
  const load = useCallback(() => {
    setLoading(true); setError(null);
    const ok = latestOnly(requestScope.current);
    getSalesData(cabinet, { dateFrom, dateTo, compare: 1 })
      .then(ok(r => setData(r.data.data)))
      .catch(ok(e => setError(e.response?.data?.error || e.message)))
      .finally(ok(() => setLoading(false)));
  }, [cabinet, dateFrom, dateTo]);
  useEffect(() => { load(); }, [load]);
  const [cardRatings, setCardRatings] = useState(null);
  useEffect(() => {
    if (!active || isWbCabinet(cabinet)) return;
    let current = true;
    const refresh = () => getSalesCardRatings(cabinet).then(({ data }) => {
      if (current) setCardRatings({ cabinet, entries: data.data });
    }).catch(() => {});
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5 * 60 * 1000);
    return () => { current = false; clearInterval(timer); };
  }, [cabinet, active]);
  const ratings = cardRatings?.cabinet === cabinet ? cardRatings.entries : null;
  useEffect(() => { setBrand(''); setOpenArt(null); }, [cabinet]);

  // Выкупы, поступления на счёт и прибыль — из финансовых данных Ozon (как во
  // вкладках «Средний чек» и «P&L») и коэффициентов «Юнит-экономики».
  const [fin, setFin] = useState(null);
  const financeActive = useRef(active);
  financeActive.current = active;
  const [tax] = useTax(cabinet);
  useEffect(() => {
    let off = false; setFin(null);
    // Прошлый период той же длины — для сравнения выкупов, поступлений и прибыли.
    const len = dayjs(dateTo).diff(dayjs(dateFrom), 'day') + 1;
    const pTo = dayjs(dateFrom).subtract(1, 'day').format('YYYY-MM-DD'), pFrom = dayjs(dateFrom).subtract(len, 'day').format('YYYY-MM-DD');
    const adsBasis = isWbCabinet(cabinet) ? 'activity' : undefined;
    Promise.all([getFinancePnl(cabinet, { dateFrom, dateTo, adsBasis }).catch(() => null), getFinanceCoefs(cabinet).catch(() => null)])
      .then(([p, c]) => { if (!off) setFin(f => ({ ...(f || {}), pnl: p?.data?.data || null, pnlLoaded: true, coefs: c?.data?.data || null })); });
    getFinancePnl(cabinet, { dateFrom: pFrom, dateTo: pTo, adsBasis }).then(p => {
      // Финансы за прошлый период есть не целиком (история короче) — не сравниваем,
      // иначе получаются «+354%».
      const d = p?.data?.data || null;
      const full = d && d.available?.mn && d.available.mn <= pFrom;
      if (!off) setFin(f => ({ ...(f || {}), pnlPrev: full ? d : null }));
    }).catch(() => {});
    const timer = !isWbCabinet(cabinet) && setInterval(async () => {
      const moscowDay = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
      if (!financeActive.current || document.hidden || dateFrom > moscowDay || dateTo < moscowDay) return;
      try {
        const response = await getFinancePnl(cabinet, { dateFrom, dateTo });
        const pnl = response.data?.data;
        if (!off && pnl) setFin(previous => ({ ...previous, pnl, pnlLoaded: true }));
      } catch { /* При временной ошибке остаётся последний полученный отчёт. */ }
    }, 15 * 60 * 1000);
    return () => { off = true; if (timer) clearInterval(timer); };
  }, [cabinet, dateFrom, dateTo]);
  const finPerOf = pnl => {
    if (!pnl) return null;
    const OZ = [...FINANCE_COST_KEYS, 'ads'];
    // Удержания без артикула (хранение, подписки, реклама без SKU) делим по
    // дням пропорционально выручке дня — так же, как в «P&L» и «Среднем чеке».
    const nd = pnl.dates.length;
    const m = new Map(); let saleAll = 0, noSkuOz = 0, noSkuAds = 0, adsAll = 0;
    const noSkuDay = new Float64Array(nd), saleDay = new Float64Array(nd);
    for (const [pai, d, b, a, q] of pnl.rows) {
      const o = pnl.articles[pai]?.o; if (!o) continue;
      const k = pnl.buckets[b];
      let x = m.get(o); if (!x) { x = { sRub: 0, sQty: 0, oz: 0, ad: 0, sDay: new Float64Array(nd), taxDay: new Float64Array(nd) }; m.set(o, x); }
      if (k === 'sale' || k === 'return') { x.sRub += a; x.sDay[d] += a; saleDay[d] += a; x.sQty += k === 'sale' ? Math.abs(q) : -Math.abs(q); } else if (OZ.includes(k)) x.oz += a;
    }
    // Реклама без артикула — отдельно: делится по расходу рекламного кабинета.
    // Продажи/возвраты без артикула (корректировки отчёта о реализации и т. п.) — в выручку, как в «P&L».
    const noSkuSaleDay = new Float64Array(nd);
    for (const [d, b, a] of pnl.noSku || []) if (pnl.buckets[b] === 'ads') noSkuAds += a; else if (OZ.includes(pnl.buckets[b])) { noSkuOz += a; noSkuDay[d] += a; } else if (pnl.buckets[b] === 'sale' || pnl.buckets[b] === 'return') noSkuSaleDay[d] += a;
    // Последний день, когда Ozon уже провёл рекламу в начислениях; за более
    // свежие дни реклама в начислениях ещё не появилась — вычитаем расход кабинета.
    const ai = pnl.buckets.indexOf('ads');
    let lastFin = -1;
    for (const r of pnl.rows) if (r[2] === ai && r[3]) lastFin = Math.max(lastFin, r[1]);
    for (const [d, b, a] of pnl.noSku || []) if (b === ai && a) lastFin = Math.max(lastFin, d);
    for (const [pai, d, v] of pnl.ads || []) {
      const o = pnl.articles[pai]?.o; if (!o) continue;
      let x = m.get(o); if (!x) { x = { sRub: 0, sQty: 0, oz: 0, ad: 0, sDay: new Float64Array(nd), taxDay: new Float64Array(nd) }; m.set(o, x); }
      x.ad += v; adsAll += v;
      if (d > lastFin) x.oz -= v;
    }
    // Реклама кабинета без артикула за дни, которых ещё нет в начислениях, — как в «P&L».
    (pnl.adNoSku || []).forEach((v, d) => { if (d > lastFin && v) noSkuDay[d] -= v; });
    for (const x of m.values()) saleAll += x.sRub;
    // Самовыкупы — себестоимость за эти штуки не вычитается.
    for (const [pai, , q] of pnl.self || []) { const o = pnl.articles[pai]?.o; const x = o && m.get(o); if (x) x.selfQ = (x.selfQ || 0) + q; }
    for(const [ai,di,value] of pnl.taxBase||[]){const x=m.get(pnl.articles[ai]?.o);if(x)x.taxDay[di]+=value;}
    return { pnl, exactTax:!!pnl.taxBase, complete:!pnl._operational || !!pnl.available?.mn && pnl.dates.every(d=>d>=pnl.available.mn&&d<=pnl.available.mx), m, noSkuOz, noSkuAds, adsAll, saleAll, noSkuDay, noSkuSaleDay, saleDay, nd, dates: pnl.dates };
  };
  const finPer = useMemo(() => finPerOf(fin?.pnl), [fin?.pnl]); // eslint-disable-line react-hooks/exhaustive-deps
  const finPerPrev = useMemo(() => finPerOf(fin?.pnlPrev), [fin?.pnlPrev]); // eslint-disable-line react-hooks/exhaustive-deps
  // Доля FBS по дням (как в «Юнит-экономике»): артикул|дата → доля.
  const fbsDay = useMemo(() => {
    const m = new Map(), c = fin?.coefs;
    if (!c?.fbsDays) return m;
    for (const [cai, d, o, f] of c.fbsDays) if (o > 0) m.set(c.articles[cai].o + '|' + d, f / o);
    return m;
  }, [fin?.coefs]);
  const coefArts = useMemo(() => (fin?.coefs ? fin.coefs.articles.map(a => ({ o: a.o, parts: String(a.cat || '').split(SEP) })) : []), [fin]);
  const bs = useBuyerShare(cabinet, coefArts);
  const unitK = useMemo(() => {
    const c = fin?.coefs; if (!c || c._metadataOnly) return null;
    const ks = unitCoefs(c, coefArts, bs.shareOf);
    return new Map(coefArts.map((a, i) => [a.o, ks[i]]));
  }, [fin, coefArts, bs.shareOf]);
  // Для факта — те же артикулы и категории, что в «P&L» (из начислений периода): от них
  // зависят средние доли по категориям для артикулов с малым числом продаж.
  const finArts = useMemo(() => (fin?.pnl ? fin.pnl.articles.map(a => ({ o: a.o, parts: String(a.cat || 'Без категории').split(SEP) })) : []), [fin?.pnl]);
  const bsF = useBuyerShare(cabinet, finArts);
  const partsOf = useMemo(() => new Map(finArts.map(a => [a.o, a.parts])), [finArts]);
  // Для конструктора таблицы: доля цены, с которой платится налог.
  const builderShare = useCallback(o => unitK?.get(o)?.share ?? 1, [unitK]);
  // Конструктор: налог факта — по отчётам «Начисления» дня (как P&L), прогноз — как на странице.
  const builderCoef = useCallback(o => unitK?.get(o) || null, [unitK]);
  const builderShareAt = useCallback((o, date) => (bsF.shareAt ? bsF.shareAt(o, partsOf.get(o), date) : null), [bsF.shareAt, partsOf]);
  const builderForecast = useCallback((o, date, ordRub, ordQty, ads) => {
    const k = unitK?.get(o); if (!k) return null;
    return unitProfit(k, { ordRub, ordQty, ads, fbs: fbsDay.get(o + '|' + date) }, tax);
  }, [unitK, fbsDay, tax]);

  const dates = data?.dates || [];
  const N = dates.length;
  const orderDays=data?._wb&&data.coverage?.orders?dates.filter(d=>(data.coverage.orders.ranges||[[data.coverage.orders.from,data.coverage.orders.to]]).some(([f,t])=>d>=f&&d<=t)).length:N;
  const financeDays=fin?.pnl?.financeSource==='wb'?dates.filter(d=>d>=fin.pnl.available.mn&&d<=fin.pnl.available.mx).length:N;
  const all = useMemo(() => (data ? prepare(data) : []), [data]);
  const brands = useMemo(() => {
    const m = new Map();
    for (const a of all) if (a.brand) m.set(a.brand, (m.get(a.brand) || 0) + a.tRevenue);
    return [...m.entries()].sort((x, y) => y[1] - x[1]).map(([b]) => b);
  }, [all]);
  const brandRank = useMemo(() => new Map(brands.slice(0, 6).map((b, i) => [b, i])), [brands]);

  // Фильтры (марка, поиск) действуют на всё — дерево строится уже по ним.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter(a => (!brand || a.brand === brand) && artMatch(a.o, a.n, q) && grp.test(a));
  }, [all, brand, search, grp.test]);
  const tree = useMemo(() => buildTree(filtered, data?.order || []), [filtered, data]);
  // Цвета — по полному дереву (без фильтров), чтобы не перекрашивались.
  const fullTree = useMemo(() => buildTree(all, data?.order || []), [all, data]);
  const leafPaths = useMemo(() => {
    const out = [];
    const walk = nd => { if (!nd.kids.length && nd.path) out.push(nd.path); nd.kids.forEach(walk); };
    walk(fullTree.root);
    return out;
  }, [fullTree]);

  // Если выбранной категории нет в кабинете или после поиска, её итоги пусты.
  const node = useMemo(() => tree.byPath.get(sel) || { ...tree.root, path: sel, name: sel.split(SEP).at(-1), arts: [], kids: [], children: new Map() }, [tree, sel]);
  const mixArticles = useMemo(() => {
    const hasPrevious = node.arts.some(a => a.prev);
    return node.arts.map(a => ({
      offer: a.o, path: a.cat, revenue: a.tRevenue, orders: a.tOrders,
      prevRevenue: a.prev?.revenue ?? (hasPrevious && !a._wb ? 0 : null),
      prevOrders: a.prev?.orders ?? (hasPrevious && !a._wb ? 0 : null),
    }));
  }, [node]);
  const coInvestSelection = useMemo(() => new Map(node.arts.length ? [[cabinet, new Set(node.arts.map(a => a.o))]] : []), [cabinet, node]);
  const branchScope = cabinet + '|' + sel;
  const branchPaths = branchChoice.scope === branchScope ? branchChoice.paths : EMPTY_BRANCHES;
  const branchOptions = useMemo(() => [...fullTree.byPath.values()]
    .filter(option => option.path && option.path !== sel && inSalesBranch(option.path, sel))
    .map(option => ({ path: option.path, label: option.name, depth: option.depth - (fullTree.byPath.get(sel)?.depth ?? 0) - 1 })),
    [fullTree, sel]);
  const tableArts = useMemo(() => {
    const source = tree.byPath.get(sel)?.arts ?? (sel ? [] : tree.root.arts);
    return branchPaths.length ? source.filter(a => branchPaths.some(path => inSalesBranch(a.cat, path))) : source;
  }, [tree, sel, branchPaths]);
  const tableNode = useMemo(() => {
    const scoped = buildTree(tableArts, data?.order || []);
    return scoped.byPath.get(sel) || scoped.root;
  }, [tableArts, data?.order, sel]);

  const buckets = useMemo(() => bucketsOf(dates, gran), [dates, gran]);
  const agOf = useCallback(list => { const a = aggregate(list, N); if (data?._wb && !list.length) for (const k of K) { const source = ['orders','revenue'].includes(k) ? 'orders' : ['views','pdpViews','cart'].includes(k) ? null : 'ads'; if (!source || !data.availability?.[source]) a.s[k].fill(NaN); } return a; }, [N,data]);
  const ag = useMemo(() => agOf(node.arts), [node, agOf]);
  const model = useMemo(() => toModel(ag, buckets), [ag, buckets]);
  const chartModel = useMemo(() => enrichSalesChart(node.arts,dates,buckets,model,{pnl:fin?.pnl,forecast:builderForecast,shareAt:builderShareAt,tax,dailyAds:cabinet !== 'licio'}), [node,dates,buckets,model,fin?.pnl,builderForecast,builderShareAt,tax,cabinet]);
  const dayModel = useMemo(() => (gran === 'day' ? model : toModel(ag, bucketsOf(dates, 'day'))), [ag, model, gran, dates]);
  // Кэш тяжёлых сумм: всплывашки на графиках перерисовывают страницу на
  // каждое движение мыши — пересчитывать 1800 артикулов каждый раз нельзя.
  const cache = useMemo(() => new Map(), [filtered, buckets, fin?.pnl, builderForecast, builderShareAt, tax]); // eslint-disable-line react-hooks/exhaustive-deps
  const cached = (k, fn) => { if (!cache.has(k)) cache.set(k, fn()); return cache.get(k); };

  // prevMode — прошлый период: финансы прошлого периода и заказы артикула за него (a.prev).
  const finCalc = (finPer, prevMode, arts = node.arts) => {
    if (!finPer && !unitK) return null;
    let selAd = 0, sRub = 0, sQty = 0, oz = 0, cost = 0, noCost = 0, fp = 0, fPay = 0, fQty = 0, fRev = 0, fCost = 0, fAny = false, taxBase = 0;
    const selDay = finPer ? new Float64Array(finPer.nd) : null;
    const taxDay = finPer ? new Float64Array(finPer.nd) : null; // налог — по дням, как в «P&L» (день с отрицательной базой — 0)
    for (const a of arts) {
      const x = finPer?.m.get(a.o), k = unitK?.get(a.o);
      if (x) { for (let d = 0; d < finPer.nd; d++) selDay[d] += x.sDay[d]; selAd += x.ad; }
      if (x) {
        sRub += x.sRub; sQty += x.sQty; oz += x.oz;
        // Налоговая база — как в «P&L»: по дням, доля оплаты покупателем из отчёта «Начисления» того периода.
        { const parts = partsOf.get(a.o); for (let d = 0; d < finPer.nd; d++) if (x.sDay[d]) taxDay[d] += finPer.exactTax ? x.taxDay[d] : x.sDay[d] * (bsF.shareAt ? (bsF.shareAt(a.o, parts, finPer.dates[d]) ?? 1) : 1); }
        if (k?.cost) cost += k.cost * (x.sQty - (x.selfQ || 0)); else if (x.sQty > 0) noCost++;
      }
      // Прогноз — по дням, как в «Юнит-экономике»: комиссия по доле FBS
      // именно этого дня, реклама — и в дни без заказов.
      if (k && prevMode) {
        if ((a.prev?.orders || 0) > 0 || (a.prev?.spend || 0) > 0) {
          const r = unitProfit(k, { ordRub: a.prev.revenue, ordQty: a.prev.orders, ads: a.prev.spend }, tax);
          fp += r.profit; fPay += r.payout; fQty += r.expQty; fRev += r.expRev; fCost += r.cost; fAny = true;
        }
      } else if (k && (a.tOrders > 0 || a.tSpend > 0)) {
        for (let d = 0; d < N; d++) {
          const ordRub = a.revenue[d], ordQty = a.orders[d], ads = a.spendCpc[d] + a.spendCpo[d] + a.spendOther[d];
          if (data?._wb && ![ordRub,ordQty,ads].every(Number.isFinite)) continue;
          if (!ordRub && !ordQty && !ads) continue;
          const fs = fbsDay.get(a.o + '|' + dates[d]);
          const r = unitProfit(k, { ordRub, ordQty, ads, fbs: fs }, tax);
          fp += r.profit; fPay += r.payout; fQty += r.expQty; fRev += r.expRev; fCost += r.cost; fAny = true;
        }
      }
    }
    if (finPer) {
      // Без артикула — по дням, пропорционально выручке дня выбранного.
      const shareAll = finPer.saleAll > 0 ? sRub / finPer.saleAll : 0;
      for (let d = 0; d < finPer.nd; d++) {
        const sh = finPer.saleDay[d] > 0 ? selDay[d] / finPer.saleDay[d] : shareAll;
        oz += finPer.noSkuDay[d] * sh;
        sRub += finPer.noSkuSaleDay[d] * sh;
      }
      oz += finPer.noSkuAds * (finPer.adsAll > 0 ? selAd / finPer.adsAll : shareAll);
    }
    if (taxDay) for (let d = 0; d < taxDay.length; d++) if (taxDay[d] > 0) taxBase += taxDay[d];
    if(fin?.pnl?._operational && finPer && !finPer.complete){sRub=NaN;sQty=NaN;}
    const useBuyoutPayout = cabinet !== 'licio';
    const selected = useBuyoutPayout && finPer && !finPer.pnl._operational ? new Set(arts.map(a => a.o)) : null;
    const buyoutFact = selected ? buyoutPnlTotals(finPer.pnl, {
      groupOf: a => selected.has(a.o) ? 'selected' : 'other',
    }).byGroup.selected : null;
    const pay = finPer?.pnl._operational ? null : useBuyoutPayout ? buyoutFact?.payout ?? null : sRub + oz;
    const payQty = useBuyoutPayout ? buyoutFact?.qty : sQty;
    const prices = buyoutCheckDays(finPer?.pnl, new Set(arts.map(a => a.o)));
    const check = prices ? buyoutCheckOf(prices, { allowPartial: true }) : { check:sQty > 0 ? sRub / sQty : null, missing:0 };
    const profit = finPer && pay != null ? pay - cost - taxBase * tax / 100 : null;
    return {
      marginForecast: fAny && fRev > 0 ? fp / fRev * 100 : null,
      marginActual: profit != null && sRub > 0 ? profit / sRub * 100 : null,
      roiForecast: returnOnCost(fAny ? fp : null, fCost),
      roiActual: returnOnCost(profit, cost, noCost > 0),
      has: !!finPer, sRub, sQty, pay, checkSale: check.check, checkMissing:check.missing, paySale: pay != null && payQty > 0 ? pay / payQty : null,
      payOrder: !fin?.pnl?._operational && fQty > 0 ? fPay / fQty : null, fProfit: fAny ? fp : null, profit, noCost,
    };
  };
  const finK = useMemo(() => {
    const full = finCalc(finPer, false);
    if (!full || !unitK) return full;
    const withCost = [], withoutCost = [];
    for (const a of node.arts) (unitK.get(a.o)?.cost > 0 ? withCost : withoutCost).push(a);
    const forecastExcluded = withoutCost.filter(a => {
      if (!(a.tOrders > 0 || a.tSpend > 0)) return false;
      if (!data?._wb) return true;
      return a.revenue.some((rub, d) => {
        const orders = a.orders[d], ads = a.spendCpc[d] + a.spendCpo[d] + a.spendOther[d];
        return [rub, orders, ads].every(Number.isFinite) && Boolean(rub || orders || ads);
      });
    }).length;
    const actualExcluded = withoutCost.filter(a => {
      const x = finPer?.m.get(a.o);
      return x && (x.sQty || x.sRub || x.oz || x.ad);
    }).length;
    if (!forecastExcluded && !actualExcluded) return full;
    // Для частичного ROI прибыль и себестоимость должны относиться к одним артикулам.
    const covered = finCalc(finPer, false, withCost);
    return {
      ...full, forecastExcluded, actualExcluded,
      roiForecast: covered.roiForecast, roiActual: covered.roiActual,
    };
  }, [node, finPer, unitK, tax, fbsDay, bsF.shareAt, data?._wb]); // eslint-disable-line react-hooks/exhaustive-deps
  const finKP = useMemo(() => (finPerPrev ? finCalc(finPerPrev, true) : null), [node, finPerPrev, unitK, tax, bsF.shareAt]); // eslint-disable-line react-hooks/exhaustive-deps
  // Δ к прошлому периоду (в %), только когда есть обе величины.
  const dP = (a, b) => (a !== null && a !== undefined && b !== null && b !== undefined && b !== 0 ? (a - b) / Math.abs(b) * 100 : null);

  async function moveCategory(a, path) {
    try {
      const r = await setSalesCategory(cabinet, [a.o], path);
      const newPath = r.data.path || a.auto;
      setData(prev => prev && ({ ...prev, articles: prev.articles.map(x => x.o === a.o ? { ...x, cat: newPath, manual: !!r.data.path } : x) }));
    } catch (e) { window.alert('Не удалось сохранить категорию.'); }
  }

  if (loading && !data) return <div className="mpui sa-page">{control}<div className="a-empty" style={{ textAlign: 'center', padding: 60 }}>Загрузка…</div></div>;
  if (error && !data) return <div className="mpui sa-page">{control}<div className="a-empty" style={{ textAlign: 'center', padding: 60 }}>Не удалось загрузить данные: {error} <button className="a-btn" onClick={load}>Повторить</button></div></div>;

  if (!all.length && !isWbCabinet(cabinet)) {
    return (
      <div className="mpui sa-page">
        <div className="a-top"><h1>Аналитика продаж</h1>{control}</div>
        <div className="a-card" style={{ padding: 24, lineHeight: 1.6 }}>
          <b>По этому кабинету в базе пока нет данных о товарах.</b><br />
          Каталог, заказы по товарам и остатки собирает Google-скрипт в таблицу. Чтобы он начал собирать их и по этому кабинету,
          в «Свойствах скрипта» нужны ключи Seller API Ozon этого кабинета (<code>{String(cabinet).toUpperCase()}_SELLER_CLIENT_ID</code> и <code>{String(cabinet).toUpperCase()}_SELLER_API_KEY</code>).
          После следующего запуска <code>syncDaily</code> вкладка заполнится сама.
        </div>
      </div>
    );
  }

  // ── KPI ──
  const T = model.totals, P = model.prev;
  const dayT = dayModel.totals;
  const avgCheck = T.orders > 0 ? T.revenue / T.orders : null;
  const pAvgCheck = P && P.orders > 0 ? P.revenue / P.orders : null;
  const adShare = data?._wb ? T.adOrderBase>0?T.adOrdersMatched/T.adOrderBase*100:null : T.orders > 0 ? T.adOrders / T.orders * 100 : null;
  const pAdShare = P && P.orders > 0 ? P.adOrders / P.orders * 100 : null;
  const series = key => dates.map(d => dayModel.byDate[d]?.[key] || 0);
  const unalloc = !sel && !brand && !search.trim() ? (data.unallocated?.cur || 0) : 0;

  // Путь выбранной категории (хлебные крошки) и её подкатегории.
  const crumbs = [];
  for (let x = node; x; x = x.parent) crumbs.unshift(x);
  const kids = node.kids;

  // Группы для графика «по категориям» (не больше 6 цветов, остальное — «Прочее»).
  const colorNode = tree.byPath.get(sel) ? fullTree.byPath.get(sel) : fullTree.root;
  const slotOf = name => colorNode?.children?.get(name)?.slot ?? 99;
  const stackGroups = cached(`stack|${sel}`, () => {
    const list = kids.length
      ? kids.map(k => ({ key: k.path, name: k.name, arts: k.arts, slot: slotOf(k.name) }))
      : [{ key: node.path || 'all', name: node.name, arts: node.arts, slot: 0 }];
    const main = list.filter(g => g.slot < CAT_COLORS.length).map(g => ({ ...g, ag: agOf(g.arts), color: CAT_COLORS[g.slot] }));
    const rest = list.filter(g => g.slot >= CAT_COLORS.length);
    if (rest.length) main.push({ key: '__other', name: `Прочее (${rest.length})`, arts: rest.flatMap(g => g.arts), ag: agOf(rest.flatMap(g => g.arts)), color: OTHER_COLOR });
    return main;
  });

  // ── Таблица категорий (дерево) ──
  const statsOf = (arts, key) => cached(`st|${key}`, () => {
    const g = agOf(arts);
    const m = toModel(g, [{ key: 'all', idx: dates.map((_, i) => i) }]);
    return { g, t: m.totals, p: m.prev, sd: stockDaysOf(g, dates), spark: dates.map((_, i) => g.s.orders[i]) };
  });
  const branchKey = JSON.stringify(branchPaths);
  const categoryStats = nd => statsOf(nd.arts, `table-category|${branchKey}|${nd.path}`);
  const tableTotal = statsOf(tableArts, `table-total|${branchKey}|${sel}`);
  const totalRev = tableTotal.t.revenue;
  const sortKey = columns.includes(sort.key) ? sort.key : 'revenue';
  const sortVal = (st) => {
    const t = st.t;
    switch (sortKey) {
      case 'revenue': return t.revenue; case 'orders': return t.orders; case 'delta': return changePct(t.revenue, st.p?.revenue) ?? -1e9;
      case 'check': return t.orders ? t.revenue / t.orders : 0; case 'views': return t.views; case 'ctr': return t.ctr ?? -1;
      case 'crc': return t.crToCart ?? -1; case 'cro': return t.crToOrder ?? -1; case 'stock': return st.g.stockNow ?? -1;
      case 'days': return st.sd ?? 1e9; case 'spend': return t.spend; case 'drr': return t.drr ?? -1;
      case 'share': return t.revenue;
      default: return t[sortKey];
    }
  };
  const sortable = id => id !== 'rating' && id !== 'spark';
  const compareStats = (x, y) => {
    const a = sortVal(x), b = sortVal(y);
    if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
    if (!Number.isFinite(b)) return -1;
    return (a - b) * (sortKey === sort.key ? sort.dir : -1);
  };
  const labels = new Map(TREE_COLUMNS);
  const clickSort = k => k && setSort(p => p.key === k ? { key: k, dir: -p.dir } : { key: k, dir: k === 'days' ? 1 : -1 });
  const toggle = path => setOpen(prev => { const n = new Set(prev); n.has(path) ? n.delete(path) : n.add(path); return n; });
  // Доля — от родителя: подкатегория от категории, артикул от своей
  // подкатегории (в подсказке — доля от всего выбранного).
  const metricCells = (st, base, isTotal=false, article) => {
    const tint=(key,good='up')=>isTotal?{background:resultTint(st.t[key],st.p?.[key],good)}:undefined;
    const t = st.t;
    const b = base === undefined ? totalRev : base;
    const share = b > 0 ? t.revenue / b * 100 : null;
    const shareAll = totalRev > 0 ? t.revenue / totalRev * 100 : null;
    const daysCls = st.g.stockNow === null ? '' : st.sd !== null && st.sd < 7 ? 'b' : st.sd !== null && st.sd < 14 ? 'w' : '';
    const card = article && ratings && Object.hasOwn(ratings, article.o) ? ratings[article.o] : null;
    const cells = {
      rating: <td key="rating" className="n s-card-rating" title={card?.date ? `${card.source === 'search' ? 'Выдача Ozon' : 'Витрина Ozon'} · ${dayjs(card.date).format('DD.MM.YYYY')}` : undefined}>
          {card ? <><b>{card.rating == null ? '—' : card.rating.toLocaleString('ru-RU', { maximumFractionDigits: 2 })}</b>
            {card.reviews != null && <small className="muted">{fmtInt(card.reviews)} отз.</small>}</> : '—'}
        </td>,
      spark: <td key="spark"><SparkBars values={st.spark} dates={dates} /></td>,
      revenue: <td key="revenue" className="n r" style={tint('revenue')} >{fmtInt(t.revenue)}</td>,
      delta: <td key="delta" className="r"><Delta value={st.p ? changePct(t.revenue, st.p.revenue) : null} /></td>,
      share: <td key="share" className="r" title={base !== undefined && shareAll !== null ? `${fmtPct(shareAll)} от всего выбранного` : ''}><span className="s-part"><i style={{ width: `${Math.min(100, share || 0)}%` }} /><b className="n">{share === null ? '—' : fmtPct(share)}</b></span></td>,
      orders: <td key="orders" className="n r" style={tint('orders')} >{fmtInt(t.orders)}</td>,
      check: <td key="check" className="n r">{t.orders ? fmtInt(t.revenue / t.orders) : '—'}</td>,
      views: <td key="views" className="n r" style={tint('views')} >{fmtInt(t.views)}</td>,
      ctr: <td key="ctr" className="n r" style={tint('ctr')} >{fmtPct(t.ctr)}</td>,
      crc: <td key="crc" className="n r" style={tint('crToCart')} >{fmtPct(t.crToCart)}</td>,
      cro: <td key="cro" className="n r" style={tint('crToOrder')} >{fmtPct(t.crToOrder)}</td>,
      stock: <td key="stock" className="n r">{fmtInt(st.g.stockNow)}</td>,
      days: <td key="days" className="r"><span className={`s-days ${daysCls}`}>{st.g.stockNow === null ? '—' : st.g.stockNow === 0 ? 'нет' : st.sd === null ? '∞' : `${Math.round(st.sd)} дн`}</span></td>,
      spend: <td key="spend" className="n r" style={tint('spend','down')}>{t.spend ? fmtInt(t.spend) : '—'}</td>,
      drr: <td key="drr" className="r" style={tint('drr','down')}>{t.spend ? <span className={`pill ${drrClass(t.drr)}`}>{t.drr === null ? '×' : fmtPct(t.drr)}</span> : <span className="muted">—</span>}</td>,
      avgCpc: <td key="avgCpc" className="n r">{fmtBy(t.avgCpc, 'money2')}</td>,
    };
    return columns.map(id => cells[id] || <td key={id} className="n r">{fmtInt(t[id])}</td>);
  };
  const treeRows = [];
  const sortedArticles = arts => arts.map(a => ({ a, st: statsOf([a], 'a' + a.o) }))
    .sort((x, y) => compareStats(x.st, y.st));
  const pushArticle = (a, st, depth, parentRev) => {
    const isArt = openArt === a.o;
    treeRows.push(
      <tr key={'a' + a.o} className={`row s-art ${isArt ? 'open' : ''}`} onClick={() => setOpenArt(isArt ? null : a.o)}>
        <td>
          <div className="a-art" style={{ paddingLeft: depth * 16 }}>
            <span className="a-chev">▶</span>
            <div style={{ minWidth: 0 }}>
              <div className="id">{a.o}{a.manual && <span className="tag off" style={{ marginLeft: 6 }} title={`Перенесён вручную; автоматически: ${a.auto}`}>вручную</span>}</div>
              <div className="model" title={a.n}>{a.short}</div>
              {flatTree && <div className="a-hint">{a.cat}</div>}
            </div>
          </div>
        </td>
        {metricCells(st, parentRev, false, a)}
      </tr>
    );
    if (isArt) treeRows.push(
      <tr key={'d' + a.o} className="a-detail"><td colSpan={columns.length + 1}>
        <div style={{ position: 'sticky', left: 0, width: treeW }}>
          <ArticleDetail a={a} dates={dates} buckets={buckets} gran={gran} tip={tip} leafPaths={leafPaths} onMoveCategory={moveCategory} pnl={fin?.pnl} forecast={builderForecast} shareAt={builderShareAt} tax={tax} />
        </div>
      </td></tr>
    );
  };
  const pushNode = (nd, depth, forceOpen, parentRev) => {
    const st = categoryStats(nd);
    const isOpen = open.has(nd.path) || forceOpen;
    treeRows.push(
      <tr key={'c' + nd.path} className={`row s-cat d${depth} ${isOpen ? 'open' : ''}`} onClick={() => toggle(nd.path)}>
        <td>
          <div className="a-art" style={{ paddingLeft: depth * 16 }}>
            <span className="a-chev">▶</span>
            {depth === 0 && <i className="s-dot" style={{ background: CAT_COLORS[(kids.length ? colorNode : fullTree.byPath.get(nd.parent?.path ?? ''))?.children?.get(nd.name)?.slot] || OTHER_COLOR }} />}
            <span className="s-cname">{nd.name}</span>
            <span className="a-hint">{nd.arts.length}</span>
            <button type="button" className="s-focus" title="Показать только эту категорию" onClick={e => { e.stopPropagation(); setSel(nd.path); }}>⌕</button>
          </div>
        </td>
        {metricCells(st, parentRev)}
      </tr>
    );
    if (!isOpen) return;
    const children = nd.kids.map(k => ({ k, st: categoryStats(k) }));
    children.sort((x, y) => compareStats(x.st, y.st)).forEach(({ k }) => pushNode(k, depth + 1, false, st.t.revenue));
    const direct = nd.arts.filter(a => a.cat === nd.path);
    const limit = showAll.has(nd.path) ? direct.length : 30;
    sortedArticles(direct).slice(0, limit).forEach(({ a, st: articleStats }) =>
      pushArticle(a, articleStats, depth + 1, st.t.revenue));
    if (direct.length > limit) treeRows.push(
      <tr key={'m' + nd.path}><td colSpan={columns.length + 1} style={{ paddingLeft: (depth + 1) * 16 + 14 }}>
        <button type="button" className="a-btn ghost" onClick={() => setShowAll(p => new Set(p).add(nd.path))}>Показать все {direct.length} артикулов</button>
      </td></tr>
    );
  };
  if (flatTree) {
    sortedArticles(tableArts).slice(0, flatLimit).forEach(({ a, st }) => pushArticle(a, st, 0));
    if (tableArts.length > flatLimit) treeRows.push(
      <tr key="more-articles"><td colSpan={columns.length + 1}>
        <button type="button" className="a-btn ghost" onClick={() => setFlatLimit(limit => limit + 50)}>Показать ещё артикулы</button>
      </td></tr>
    );
  } else if (tableNode.kids.length && !tableArts.some(a => a.cat === tableNode.path)) {
    tableNode.kids.map(k => ({ k, st: categoryStats(k) }))
      .sort((x, y) => compareStats(x.st, y.st)).forEach(({ k }) => pushNode(k, 0));
  } else if (tableArts.length) {
    pushNode(tableNode, 0, true);
  }

  // ── Матрица: подкатегории (или артикулы) × дни ──
  const MM = [['revenue', 'Заказано, ₽', 'int'], ['orders', 'Заказы, шт', 'int'], ['views', 'Показы', 'int'], ['crToOrder', 'CR в заказ', 'pct'], ['spend', 'Расход', 'int'], ['drr', 'ДРР', 'pct'], ['stock', 'Остаток', 'int']];
  const mCfg = MM.find(m => m[0] === matrixMetric);
  const matrixRows = cached(`mx|${sel}`, () => (kids.length
    ? kids.map(k => ({ key: k.path, label: k.name, sub: `${k.arts.length} арт.`, arts: k.arts }))
    : [...node.arts].sort((x, y) => y.tRevenue - x.tRevenue).slice(0, 40).map(a => ({ key: a.o, label: a.o, sub: a.short, title: a.n, arts: [a] })))
    .map(r => ({ ...r, m: toModel(agOf(r.arts), buckets) })));
  const mGood = matrixMetric === 'drr' ? 'down' : 'up';
  const mTotal = r => matrixMetric === 'stock' ? r.m.stockNow : r.m.totals[matrixMetric];

  // ── Срезы ──
  const artStats = node.arts.map(a => {
    const prevRev = a.prev ? a.prev.revenue : 0;
    const g = { s: { orders: a.orders }, stockNow: a.st };
    return { key: a.o, a, rev: a.tRevenue, prevRev, diff: a.tRevenue - prevRev, orders: a.tOrders, sd: stockDaysOf(g, dates) };
  });
  const movers = {
    up: artStats.filter(x => x.diff > 0).sort((x, y) => y.diff - x.diff).slice(0, 15),
    down: artStats.filter(x => x.diff < 0).sort((x, y) => x.diff - y.diff).slice(0, 15),
  };
  const sleeping = artStats.filter(x => (x.a.st || 0) > 0 && x.orders === 0).sort((x, y) => (y.a.st || 0) - (x.a.st || 0));
  const deficit = artStats.filter(x => x.orders > 0 && (x.a.st === 0 || (x.sd !== null && x.sd < 7))).sort((x, y) => (x.sd ?? 0) - (y.sd ?? 0));
  const abc = (() => {
    const list = artStats.filter(x => x.rev > 0).sort((x, y) => y.rev - x.rev);
    const tot = list.reduce((s, x) => s + x.rev, 0);
    let acc = 0;
    const out = list.map(x => { acc += x.rev; const cls = acc / tot <= 0.8 || acc === x.rev ? 'A' : acc / tot <= 0.95 ? 'B' : 'C'; return { ...x, cls, cum: acc / tot * 100 }; });
    const sum = cls => { const l = out.filter(x => x.cls === cls); return { n: l.length, rev: l.reduce((s, x) => s + x.rev, 0) }; };
    return { list: out, A: sum('A'), B: sum('B'), C: sum('C'), zero: artStats.length - list.length, tot };
  })();
  const brandTable = (() => {
    if (!isDeflyLike(cabinet)) return null;
    const tops = fullTree.root.kids.map(k => k.name);
    const m = new Map();
    for (const a of node.arts) {
      const b = a.brand || 'Не определена';
      if (!m.has(b)) m.set(b, { key: b, total: 0, orders: 0, by: {} });
      const x = m.get(b);
      x.total += a.tRevenue; x.orders += a.tOrders;
      x.by[a.parts[0]] = (x.by[a.parts[0]] || 0) + a.tRevenue;
    }
    return { tops, rows: [...m.values()].filter(x => x.total > 0).sort((x, y) => y.total - x.total) };
  })();
  const openArticle = a => {
    // Раскрыть категорию артикула в таблице и сам артикул.
    const p = a.parts;
    setOpen(prev => { const n = new Set(prev); for (let i = 1; i <= p.length; i++) n.add(p.slice(0, i).join(SEP)); return n; });
    if (!tableArts.includes(a)) setBranchChoice({ scope: branchScope, paths: [] });
    setFlatTree(false);
    setOpenArt(a.o);
    setTimeout(() => document.getElementById('s-tree')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  // ── Поиск проблем и точек роста: метрики артикула за период и прошлый период ──
  const sumA = arr => { if(data?._wb)return sumAvailable(arr);let x = 0; for (let d = 0; d < N; d++) x += arr[d]; return x; };
  const ext = cached(`ext|${sel}|${tax}|${unitK ? 1 : 0}`, () => node.arts.map(a => {
    const views = sumA(a.views), pdp = sumA(a.pdpViews), orders = a.tOrders, rev = a.tRevenue, spend = a.tSpend, adOrders = sumA(a.adOrders);
    const p = a.prev || {};
    const k = unitK?.get(a.o);
    let fc = null;
    if (k && (orders > 0 || spend > 0)) {
      const r = unitProfit(k, { ordRub: rev, ordQty: orders, ads: spend }, tax);
      fc = { profit: r.profit, margin: r.margin, buyout: k.buyout * 100, noCost: !k.cost, ownBuyout: !!k.ownLevel };
    }
    return {
      key: a.o, a, views, pdp, orders, rev, spend, adOrders, drr: rev > 0 ? spend / rev * 100 : null,
      ctr: views > 0 ? pdp / views * 100 : null, cr: pdp > 0 ? orders / pdp * 100 : null, pcr: p.pdpViews > 0 ? p.orders / p.pdpViews * 100 : null,
      check: orders > 0 ? rev / orders : null, pcheck: p.orders > 0 ? p.revenue / p.orders : null,
      pviews: p.views || 0, porders: p.orders || 0, sd: stockDaysOf({ s: { orders: a.orders }, stockNow: a.st }, dates), fc,
    };
  }));
  const med = arr => { const v = arr.filter(x => x !== null && Number.isFinite(x)).sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : null; };
  const medCr = med(ext.filter(x => x.pdp >= 10).map(x => x.cr)), medViews = med(ext.filter(x => x.views > 0).map(x => x.views));
  const finder = {
    loss: ext.filter(x => x.fc && !x.fc.noCost && x.fc.profit < 0).sort((x, y) => x.fc.profit - y.fc.profit),
    adwaste: ext.filter(x => x.spend >= 300 && (x.adOrders === 0 || (x.drr !== null && x.drr > 25) || x.orders === 0)).sort((x, y) => y.spend - x.spend),
    crdrop: ext.filter(x => x.pdp >= 30 && x.pcr && x.cr !== null && x.cr < x.pcr * 0.7).map(x => ({ ...x, lost: (x.pcr - x.cr) / 100 * x.pdp })).sort((x, y) => y.lost - x.lost),
    viewsdrop: ext.filter(x => x.pviews >= 300 && x.views < x.pviews * 0.6).sort((x, y) => (y.pviews - y.views) - (x.pviews - x.views)),
    lowbuy: ext.filter(x => x.fc && x.fc.ownBuyout && x.fc.buyout < 65 && x.orders >= 3).sort((x, y) => y.rev - x.rev),
    check: ext.filter(x => x.pcheck && x.check && x.orders >= 3 && Math.abs(x.check / x.pcheck - 1) > 0.1).sort((x, y) => Math.abs(y.check / y.pcheck - 1) - Math.abs(x.check / x.pcheck - 1)),
    scale: ext.filter(x => x.fc && !x.fc.noCost && x.fc.margin >= 25 && x.orders > 0 && (x.sd === null || x.sd >= 21)).sort((x, y) => y.fc.profit - x.fc.profit),
    noads: ext.filter(x => x.spend === 0 && x.orders >= 3).sort((x, y) => y.rev - x.rev),
    superprofit: ext.filter(x => x.fc && !x.fc.noCost && x.orders > 0 && x.fc.margin >= superPct).sort((x, y) => y.fc.profit - x.fc.profit),
    stars: (() => {
      const withRev = ext.filter(x => x.rev > 0).sort((x, y) => y.rev - x.rev);
      const cut = withRev.length ? withRev[Math.max(0, Math.ceil(withRev.length * 0.2) - 1)].rev : Infinity;
      return withRev.filter(x => x.rev >= cut && x.fc && !x.fc.noCost && x.fc.margin >= 15);
    })(),
    lowmargin: ext.filter(x => x.fc && !x.fc.noCost && x.orders >= 2 && x.fc.margin >= 0 && x.fc.margin < 10).sort((x, y) => y.rev - x.rev),
    adeats: ext.filter(x => x.fc && !x.fc.noCost && x.orders >= 2 && x.drr !== null && x.drr > 0 && x.fc.margin >= 0 && x.drr > x.fc.margin).sort((x, y) => y.spend - x.spend),
    growth: ext.filter(x => x.porders >= 3 && x.orders >= x.porders * 1.5).sort((x, y) => (y.orders - y.porders) - (x.orders - x.porders)),
    fall: ext.filter(x => x.porders >= 5 && x.orders <= x.porders * 0.6).sort((x, y) => (y.porders - y.orders) - (x.porders - x.orders)),
    highcr: medCr === null ? [] : ext.filter(x => x.pdp >= 10 && x.cr !== null && x.cr >= medCr * 1.5 && medViews !== null && x.views <= medViews).sort((x, y) => y.cr - x.cr),
  };
  const SLICE_GROUPS = [
    ['Проблемы', [['loss', 'Убыточные'], ['adwaste', 'Реклама без отдачи'], ['crdrop', 'Упала конверсия'], ['viewsdrop', 'Упали показы'], ['lowbuy', 'Низкий выкуп'], ['check', 'Сменился чек'], ['deficit', 'Дефицит'], ['sleep', 'Спящие']]],
    ['Прибыль', [['superprofit', 'Сверхприбыльные'], ['stars', 'Звёзды'], ['lowmargin', 'На грани (маржа < 10%)'], ['adeats', 'Реклама съедает прибыль']]],
    ['Динамика', [['growth', 'Резкий рост'], ['fall', 'Резкое падение']]],
    ['Точки роста', [['scale', 'Масштабировать'], ['noads', 'Продаются без рекламы'], ['highcr', 'Сильная карточка, мало показов']]],
    ['Обзор', [['movers', 'Растут / падают'], ['abc', 'ABC'], ...(brandTable ? [['brands', 'Марки авто']] : []), ['funnel', 'Воронка']]],
  ];
  const sliceCount = k => (k === 'deficit' ? deficit.length : k === 'sleep' ? sleeping.length : finder[k] ? finder[k].length : null);
  const periodBtn = n => {
    const f = dayjs().subtract(n - 1, 'day').format('YYYY-MM-DD');
    return <button key={n} type="button" className={dateFrom === f && dateTo === today ? 'on' : ''} onClick={() => { setDateFrom(f); setDateTo(today); }}>{n} дн</button>;
  };

  if (view === 'rnp') {
    const len = dayjs(dateTo).diff(dayjs(dateFrom), 'day') + 1;
    const prevDates = Array.from({ length: len }, (_, i) => dayjs(dateFrom).subtract(len - i, 'day').format('YYYY-MM-DD'));
    return (
      <div className="mpui sa-page">
        <div className="page-sticky">
          <div className="a-top">
            <h1>РНП</h1>
            <ArtSearch value={search} onChange={setSearch} options={all} style={{ minWidth: 200 }} />
            <QuickPeriods from={dateFrom} to={dateTo} onChange={(f,t)=>{setDateFrom(f);setDateTo(t);}} periods={[7, 14, 30, 90]} yearToDate={cabinet !== 'licio'} />
            <DateRangePicker from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} />
            {brands.length > 0 && (
              <select className="a-sel" value={brand} onChange={e => setBrand(e.target.value)} title="Марка автомобиля">
                <option value="">Все марки авто</option>
                {brands.map(b => <option key={b} value={b}>{b}</option>)}
              </select>
            )}
            {control}
            {loading && <span className="a-hint">обновляем…</span>}
          </div>
        </div>
        <Rnp cabinet={cabinet} data={data} arts={filtered} fin={fin?.pnl || null} finPrev={fin?.pnlPrev || null} prevDates={prevDates}
          forecast={builderForecast} shareAt={builderShareAt} coefOf={builderCoef} tax={tax} />
      </div>
    );
  }

  return (
    <div className="mpui sa-page">
      <div className="page-sticky">
      <div className="a-top">
        <h1>Аналитика продаж</h1>
        <ArtSearch value={search} onChange={setSearch} options={all} style={{ minWidth: 200 }} />
        <QuickPeriods from={dateFrom} to={dateTo} onChange={(f,t)=>{setDateFrom(f);setDateTo(t);}} periods={[7, 14, 30, 90]} yearToDate={cabinet !== 'licio'} />
        <DateRangePicker from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t); }} />
        {control}
        {brands.length > 0 && (
          <select className="a-sel" value={brand} onChange={e => setBrand(e.target.value)} title="Марка автомобиля">
            <option value="">Все марки авто</option>
            {brands.map(b => <option key={b} value={b}>{b}</option>)}
          </select>
        )}
        {loading && <span className="a-hint">обновляем…</span>}
      </div>

      <CategoryNav groups={<>{grp.list.map(g=><button key={g.id} type="button" className={grp.sel===g.id?'on':''} onClick={()=>grp.setSel(grp.sel===g.id?'':g.id)}>{g.name}</button>)}</>} tops={fullTree.root.kids.map(k=>k.name)} value={sel} onChange={setSel} childrenOf={path=>(tree.byPath.get(path)?.kids||[]).map(k=>k.name)} />

      </div>

      {data?._wb&&data.coverage&&<div className="a-hint" role="status">{[['orders','Заказы'],['ads','Реклама']].map(([key,label])=>{const c=data.coverage[key];return <span key={key} style={{marginRight:16}}>{label}: {c&&c.from<=dateTo&&c.to>=dateFrom?`${dayjs(c.from>dateFrom?c.from:dateFrom).format('DD.MM.YYYY')} — ${dayjs(c.to<dateTo?c.to:dateTo).format('DD.MM.YYYY')}${c.from>dateFrom||c.to<dateTo?' · итог по загруженным дням':''}`:'нет загруженных дней в периоде'}</span>;})}Незагруженные дни показаны «—». ДРР, доля рекламных заказов и прогноз — за дни, для которых есть и заказы, и реклама.</div>}
      {fin?.pnl?.financeSource === 'wb' && <div className="a-hint" style={{margin:'8px 0'}}>Финансы WB по {dayjs(fin.pnl.available.mx).format('DD.MM.YYYY')} · прибыль и поступления — по отчёту реализации.</div>}
      <div className={`a-kpis s-kpis ${loading ? 'a-loading' : ''}`}>
        {/* 1. Заказы и выкупы */}
        <div className="a-kpi">
          <span className="lbl">Заказы, ₽</span>
          <span className="val n">{fmtInt(T.revenue)}</span>
          <span className="sub"><Delta value={P && changePct(T.revenue, P.revenue)} /> к прошлому периоду</span>
          <AreaSpark values={series('revenue')} color="var(--a-rev)" />
        </div>
        <div className="a-kpi">
          <span className="lbl">Заказы, шт</span>
          <span className="val n">{fmtInt(T.orders)}</span>
          <span className="sub"><Delta value={P && changePct(T.orders, P.orders)} /> · ≈ {orderDays ? perDayTxt(dayT.orders / orderDays) : '—'} в день</span>
          <AreaSpark values={series('orders')} color="var(--a-good)" />
        </div>
        <div className="a-kpi" title="Сумма выкупленных товаров за вычетом возвратов — по дню выкупа (из отчёта продаж)">
          <span className="lbl">Выкупы, ₽</span>
          <span className="val n">{finK?.has ? fmtInt(finK.sRub) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP?.has && finK?.has ? dP(finK.sRub, finKP.sRub) : null} /> {finK?.has && T.revenue ? `${fmtPct(finK.sRub / T.revenue * 100)} от суммы заказов` : 'по дню выкупа'}</span>
        </div>
        <div className="a-kpi" title="Выкуплено штук за вычетом возвратов — по дню выкупа">
          <span className="lbl">Выкупы, шт</span>
          <span className="val n">{finK?.has ? fmtInt(finK.sQty) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP?.has && finK?.has ? dP(finK.sQty, finKP.sQty) : null} /> {finK?.has && financeDays ? `≈ ${perDayTxt(finK.sQty / financeDays)} в день` : ''}</span>
        </div>

        {/* 2. Средние чеки и поступления */}
        <div className="a-kpi">
          <span className="lbl">Ср. чек заказа, ₽</span>
          <span className="val n">{fmtInt(avgCheck)}</span>
          <span className="sub"><Delta value={avgCheck !== null && pAvgCheck !== null ? changePct(avgCheck, pAvgCheck) : null} /> к прошлому периоду</span>
        </div>
        <div className="a-kpi" title={fin?.pnl?.buyoutPrices ? BUYOUT_CHECK_HINT : "Выкупы, ₽ / выкупы, шт"}>
          <span className="lbl">Ср. чек выкупа, ₽</span>
          <span className="val n">{finK?.has ? fmtInt(finK.checkSale) : (fin?.pnlLoaded ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP?.has && finK?.has && !finK.checkMissing && !finKP.checkMissing ? dP(finK.checkSale, finKP.checkSale) : null} /> {finK?.checkMissing ? <>{finK.checkSale == null ? 'Ожидаем предельные цены Ozon' : 'По доступным предельным ценам'} · без цены {fmtInt(finK.checkMissing)} шт.</>
            : fin?.pnlLoaded && !finK?.has ? 'Не удалось загрузить начисления'
            : finK?.has && finK.sQty <= 0 ? 'Нет выкупов за вычетом возвратов'
            : fin?.pnl?.buyoutPrices ? 'По предельной цене' : 'По выкупленным товарам'}</span>
        </div>
        <div className="a-kpi" title="Прогноз по заказам периода: ожидаемая выручка (заказы × % выкупа) минус комиссия, логистика, эквайринг, хранение и реклама, делённая на ожидаемое число выкупов. Сравнима с фактическим поступлением с выкупа справа.">
          <span className="lbl">Ср. поступление с выкупа (прогноз), ₽</span>
          <span className="val n">{finK ? fmtInt(finK.payOrder) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP ? dP(finK?.payOrder, finKP.payOrder) : null} /> на 1 ожидаемый выкуп</span>
        </div>
        <div className="a-kpi" title="Фактически к перечислению по выкупам периода после комиссии, логистики, эквайринга, прочих удержаний и дневной рекламы, на одну штуку за вычетом возвратов">
          <span className="lbl">Ср. поступление с выкупа (факт), ₽</span>
          <span className="val n">{finK?.has ? fmtInt(finK.paySale) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP?.has && finK?.has ? dP(finK.paySale, finKP.paySale) : null} /> {finK?.pay != null && finK.sRub > 0 ? `${fmtPct(finK.pay / finK.sRub * 100)} от выручки` : 'факт'}</span>
        </div>

        {/* 3. Реклама */}
        <div className="a-kpi">
          <span className="lbl">Расход на рекламу, ₽</span>
          <span className="val n">{fmtInt(T.spend)} <small className="s-of"><Delta value={P ? dP(T.spend, P.spend) : null} goodWhen="down" /></small></span>
          <div className="split">
            <span>За клик <b className="n">{fmtInt(T.spendCpc)}</b></span>
            <span>За заказ <b className="n">{T.spendCpo ? fmtInt(T.spendCpo) : '—'}</b></span>
          </div>
          {unalloc > 0 && <span className="sub" title="Расход кампаний, которые не удалось привязать ни к одному артикулу. В сумме выше не учтён.">+{fmtInt(unalloc)} ₽ без привязки к артикулам</span>}
        </div>
        <div className="a-kpi" title="Доля рекламных расходов: расход на рекламу / сумма заказов">
          <span className="lbl">ДРР</span>
          <span className="val n">{fmtPct(T.drr)}</span>
          <span className="sub"><Delta value={P && T.drr !== null && P.drr !== null ? T.drr - P.drr : null} unit="pp" goodWhen="down" /> к прошлому периоду</span>
        </div>
        {cabinet !== 'licio' ? <OrderMixKpi articles={mixArticles} category={node.path} onPick={setSel} /> : <div className="a-kpi" title="Заказы, которые Ozon отнёс к рекламе, — доля от всех заказов">
          <span className="lbl">Заказы с рекламы</span>
          <span className="val n">{fmtPct(adShare)}</span>
          <span className="sub"><Delta value={adShare !== null && pAdShare !== null ? adShare - pAdShare : null} unit="pp" goodWhen="neutral" /> · {fmtInt(T.adOrders)} шт</span>
        </div>}
        {cabinet !== 'licio' ? <CoInvestKpi selection={coInvestSelection} dateFrom={dateFrom} dateTo={dateTo} active={active} /> : <div className="a-kpi" title="Расход на рекламу / число заказов с рекламы — сколько стоит привести один заказ">
          <span className="lbl">Цена заказа с рекламы, ₽</span>
          <span className="val n">{T.adOrders > 0 ? fmtInt(T.spend / T.adOrders) : '—'}</span>
          <span className="sub"><Delta value={P && P.adOrders > 0 && T.adOrders > 0 ? dP(T.spend / T.adOrders, P.spend / P.adOrders) : null} goodWhen="down" /> {T.adOrders > 0 && avgCheck ? `${fmtPct(T.spend / T.adOrders / avgCheck * 100)} от ср. чека` : ''}</span>
        </div>}

        {/* 4. Прибыль и ассортимент */}
        <div className="a-kpi" title="С заказов периода: ожидаемая выручка с учётом % выкупа минус комиссия, логистика, эквайринг, хранение, реклама, себестоимость и налог (как в «Юнит-экономике»)">
          <span className="lbl">Прогнозируемая прибыль (с заказов), ₽</span>
          <span className="val n" style={{ color: finK?.fProfit < 0 ? 'var(--a-bad)' : undefined }}>{finK ? fmtInt(finK.fProfit) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP ? dP(finK?.fProfit, finKP.fProfit) : null} /> налог {tax}%</span>
        </div>
        <div className="a-kpi" title="По выкупам периода, как в «P&L»: поступления на счёт минус себестоимость выкупленных товаров и налог (налог — от суммы, оплаченной покупателем, по отчётам «Начисления»)">
          <span className="lbl">Фактическая прибыль (с выкупов), ₽</span>
          <span className="val n" style={{ color: finK?.profit < 0 ? 'var(--a-bad)' : undefined }}>{finK?.has ? fmtInt(finK.profit) : (isWbCabinet(cabinet) ? '—' : '…')}</span>
          <span className="sub"><Delta value={finKP?.has && finK?.has ? dP(finK.profit, finKP.profit) : null} /> {fin?.pnl?._operational ? 'финансы пока не подключены' : finK?.noCost ? `без себестоимости: ${finK.noCost} арт.` : `налог ${tax}%`}</span>
        </div>
        <div className="a-kpi s-roi-kpi">
          {[
            ['Маржа прогноз', 'marginForecast', 'Прогноз чистой прибыли / ожидаемая выручка с учётом процента выкупа × 100%.'],
            ['Маржа факт', 'marginActual', 'Фактическая чистая прибыль / выручка с выкупов × 100%.'],
          ].map(([label, key, hint]) => {
            const value = finK?.[key], prev = finKP?.[key];
            return (
              <div className="s-roi-half" key={key} title={hint}>
                <span className="lbl">{label}</span>
                <span className="val n" style={{ color: value < 0 ? 'var(--a-bad)' : undefined }}>{fmtPct(value)}</span>
                {Number.isFinite(value) && Number.isFinite(prev) && <span className="sub"><Delta value={value - prev} unit="pp" title="К прошлому периоду" /></span>}
              </div>
            );
          })}
        </div>
        <div className="a-kpi s-roi-kpi" title="Чистая прибыль / себестоимость × 100%. Учитываются артикулы с заполненной себестоимостью.">
          {[
            ['ROI прогноз', finK?.roiForecast, finK?.forecastExcluded],
            ['ROI факт', finK?.roiActual, finK?.actualExcluded],
          ].map(([label, value, excluded]) => (
            <div className="s-roi-half" key={label}>
              <span className="lbl">{label}</span>
              <span className="val n" style={{ color: value < 0 ? 'var(--a-bad)' : undefined }}>{fmtPct(value)}</span>
              {excluded > 0 && <span className="sub">Без {excluded} арт.</span>}
            </div>
          ))}
        </div>
      </div>

      <div className={`a-card s-card ${loading ? 'a-loading' : ''}`}>
        <div className="a-bar" style={{ marginBottom: 10 }}>
          <b style={{ fontSize: 14 }}>Динамика{sel ? ` · ${node.name}` : ''}</b>
          <span className="a-seg">
            {[['cats', 'Столбцы'], ['dual', 'Две метрики']].map(([v, l]) => (
              <button key={v} type="button" className={chartMode === v ? 'on' : ''} onClick={() => setChartMode(v)}>{l}</button>
            ))}
          </span>
          {chartMode === 'cats' && kids.length > 0 && !isRateMetric(stackMetric) && !FIN_CHART_METRICS.some(m => m.key === stackMetric) && (
            <label className="sw" title="Показать, из каких категорий складывается каждый столбец">
              <input type="checkbox" checked={split} onChange={e => setSplit(e.target.checked)} /><i />разбивка по категориям
            </label>
          )}
          {chartMode === 'cats' && (
            <select aria-label="Показатель столбчатого графика" className="a-sel" value={stackMetric} onChange={e => setStackMetric(e.target.value)} style={{ padding: '4px 8px', fontSize: 12.5 }}>
              {STACK_METRICS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
          )}
          <span className="a-seg" style={{ marginLeft: 'auto' }}>
            {[['day', 'Дни'], ['week', 'Недели'], ['month', 'Месяцы']].map(([v, l]) => (
              <button key={v} type="button" className={gran === v ? 'on' : ''} onClick={() => setGran(v)}>{l}</button>
            ))}
          </span>
        </div>
        {chartMode === 'cats' && split && kids.length && !isRateMetric(stackMetric) && !FIN_CHART_METRICS.some(m => m.key === stackMetric)
          ? <StackChart buckets={buckets} groups={cached(`chartgroups|${sel}`, () => stackGroups.map(g => ({...g, model: enrichSalesChart(g.arts || node.arts,dates,buckets,toModel(g.ag,buckets),{pnl:fin?.pnl,forecast:builderForecast,shareAt:builderShareAt,tax})})))} metric={stackMetric} tip={tip} gran={gran} labels />
          : <DualChart signalBaseline="period" dates={buckets.map(b => b.key)} byDate={chartModel.byDate} events={[]} tip={tip} mode="all" gran={gran}
              metricsList={SALES_CHART_METRICS} storeKey="mp-sales-chart" remember={false} defaults={{ left: 'revenue', right: null }} singleMetric={chartMode === 'cats' ? stackMetric : undefined} hideControls={chartMode === 'cats'} />}
        <div className="a-hint" style={{marginTop:8}}>Цвет динамики: зелёный — улучшение более 5%, жёлтый — в пределах ±5%, красный — ухудшение. Каждый завершённый день сравнивается со средним за выбранный период; недели и месяцы — в среднем за день. Для расходов и ДРР снижение относительно среднего отмечается зелёным. Незавершённые периоды — серые. При разбивке по категориям оценка показана полоской над столбцом.</div>
      </div>

      <SharesCard node={node} kids={kids} colorNode={colorNode} brandRank={brandRank} dates={dates} buckets={buckets} gran={gran} tip={tip}
        agOf={agOf} cabinet={cabinet} onPickCat={setSel} onPickBrand={setBrand} />

      <div className={`a-card sales-assortment ${loading ? 'a-loading' : ''}`} id="s-tree">
        <div className="a-bar" style={{ padding: '12px 14px 0' }}>
          <b style={{ fontSize: 14 }}>Категории и артикулы</b>
          <span className="a-hint">▶ — раскрыть · ⌕ — показать только категорию · клик по артикулу — подробно</span>
          {!flatTree && <button type="button" className="a-btn ghost" style={{ marginLeft: 'auto' }} onClick={() => setOpen(new Set())}>Свернуть всё</button>}
        </div>
        <div className="a-bar sales-table-tools">
          <SalesBranchFilter branches={branchOptions} selected={branchPaths} onChange={paths => {
            setBranchChoice({ scope: branchScope, paths });
            setFlatLimit(50);
            setOpen(new Set(paths.flatMap(path => {
              const parts = path.split(SEP);
              return parts.map((_, i) => parts.slice(0, i + 1).join(SEP));
            })));
          }} />
          <div className="a-seg" role="group" aria-label="Строки таблицы">
            <button type="button" className={flatTree ? '' : 'on'} aria-pressed={!flatTree} onClick={() => setFlatTree(false)}>Дерево категорий</button>
            <button type="button" className={flatTree ? 'on' : ''} aria-pressed={flatTree} onClick={() => setFlatTree(true)}>Список артикулов</button>
          </div>
          <SalesColumnPicker options={TREE_COLUMNS} columns={columns} onChange={setColumns} defaults={TREE_DEFAULTS} />
        </div>
        <div className="a-scroll" ref={treeRef}>
          <table className="a-t s-tree">
            <thead>
              <tr><th>Категория / артикул</th>{columns.map(id => (
                <th key={id} className={`${sortable(id) ? 'sortable' : ''} ${sortKey === id ? 'sorted' : ''} ${id === 'rating' || id === 'spark' ? '' : 'r'}`}
                  aria-sort={sortKey === id ? (sortKey === sort.key && sort.dir > 0 ? 'ascending' : 'descending') : undefined}
                  onClick={() => sortable(id) && clickSort(id)}>
                  {id === 'delta' ? 'Δ' : labels.get(id)}{sortKey === id ? (sortKey === sort.key && sort.dir > 0 ? ' ↑' : ' ↓') : ''}
                </th>
              ))}</tr>
            </thead>
            <tbody>
              {treeRows}
              {!tableArts.length && <tr><td colSpan={columns.length + 1} className="a-empty">Под фильтры ничего не подошло.</td></tr>}
            </tbody>
            {tableArts.length > 0 && (
              <tfoot>
                <tr className="row s-total">
                  <td><div className="a-art"><b>Итого · {tableArts.length} арт.</b></div></td>
                  {metricCells(tableTotal, undefined, true)}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <div className="a-card" style={{ padding: 14 }}>
        <div className="a-bar" style={{ marginBottom: 10 }}>
          <b style={{ fontSize: 14 }}>{kids.length ? 'Подкатегории' : 'Артикулы'} по {gran === 'day' ? 'дням' : gran === 'week' ? 'неделям' : 'месяцам'}</b>
          <span className="a-seg">{MM.map(m => <button key={m[0]} type="button" className={matrixMetric === m[0] ? 'on' : ''} onClick={() => setMatrixMetric(m[0])}>{m[1]}</button>)}</span>
          {!kids.length && node.arts.length > 40 && <span className="a-hint">топ-40 по выручке</span>}
        </div>
        <div className="a-days">
          <table className="a-dt a-matrix">
            <thead><tr><th className="lbl">{kids.length ? 'Категория' : 'Артикул'}</th><th className="tot">Итого</th>{buckets.map(b => <th key={b.key}>{gran === 'month' ? dayjs(b.key).format('MM.YY') : `${b.key.slice(8)}.${b.key.slice(5, 7)}`}</th>)}</tr></thead>
            <tbody>
              {matrixRows.map(r => (
                <tr key={r.key}>
                  <td className="lbl" title={r.title || ''} style={{ cursor: kids.length ? 'pointer' : 'default' }} onClick={() => kids.length && setSel(r.key)}>
                    {kids.length > 0 && <i className="s-dot" style={{ background: CAT_COLORS[colorNode?.children?.get(r.label)?.slot] || OTHER_COLOR, marginRight: 6 }} />}
                    {r.label} <span style={{ color: 'var(--a-ink3)', fontSize: 11 }}>{r.sub}</span>
                  </td>
                  <td className="tot">{fmtBy(mTotal(r), mCfg[2])}</td>
                  {(() => {
                    // Цвет — относительно своей строки: категории разного размера иначе не сравнить.
                    const vs = buckets.map(b => r.m.byDate[b.key]?.[matrixMetric]).filter(v => v !== null && v !== undefined && Number.isFinite(v));
                    const lo = vs.length ? Math.min(...vs) : 0, hi = vs.length ? Math.max(...vs) : 0;
                    return buckets.map(b => { const v = r.m.byDate[b.key]?.[matrixMetric]; return <td key={b.key} style={{ background: heatColor(v, lo, hi, mGood) }}>{fmtBy(v, mCfg[2])}</td>; });
                  })()}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="a-card" style={{ padding: 14 }}>
        <div className="a-bar" style={{ marginBottom: 10 }}>
          <b style={{ fontSize: 14 }}>Срезы{sel ? ` · ${node.name}` : ''}</b>
        </div>
        <div className="s-finder">
          {SLICE_GROUPS.map(([g, items]) => (
            <div key={g} className="s-fg"><span className="a-hint">{g}:</span>
              {items.map(([k, l]) => { const c = sliceCount(k); return (
                <button key={k} type="button" className={`s-chip ${slice === k ? 'on' : ''} ${c === 0 ? 'zero' : ''}`} onClick={() => setSlice(k)}>{l}{c !== null && <b className="n"> {c}</b>}</button>
              ); })}
            </div>
          ))}
        </div>
        {FINDER_HINT[slice] && <div className="a-hint" style={{ margin: '4px 0 8px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ flex: 1 }}>{FINDER_HINT[slice]}</span>
          {slice === 'superprofit' && <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', color: 'var(--a-ink2)' }}>маржа от
            <input className="a-input" type="number" value={superPct} onChange={e => setSuperPct(Number(e.target.value) || 0)} style={{ width: 64, padding: '3px 6px' }} />%</label>}
        </div>}
        {['superprofit', 'stars', 'lowmargin', 'adeats'].includes(slice) && <SliceTable key={slice} id={`f-${slice}`} rows={finder[slice].slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет таких артикулов"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev },
            { t: 'Прибыль (прогноз), ₽', num: 1, v: r => <span className={r.fc.profit < 0 ? 's-down' : 's-up'}>{fmtInt(r.fc.profit)}</span>, s: r => r.fc.profit },
            { t: 'Маржа', num: 1, v: r => fmtPct(r.fc.margin), s: r => r.fc.margin }, { t: 'ДРР', num: 1, v: r => fmtPct(r.drr), s: r => r.drr },
            { t: 'Выкуп', num: 1, v: r => fmtPct(r.fc.buyout), s: r => r.fc.buyout }, { t: 'Запас, дн', num: 1, v: r => (r.sd === null ? '∞' : fmtInt(r.sd)), s: r => (r.sd === null ? 1e9 : r.sd) }]} />}
        {['growth', 'fall'].includes(slice) && <SliceTable key={slice} id={`f-${slice}`} rows={finder[slice].slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет таких артикулов"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Заказы было', num: 1, v: r => fmtInt(r.porders), s: r => r.porders }, { t: 'Заказы стало', num: 1, v: r => fmtInt(r.orders), s: r => r.orders },
            { t: 'Изменение', num: 1, s: r => (r.orders / r.porders - 1) * 100, v: r => <Delta value={(r.orders / r.porders - 1) * 100} /> },
            { t: 'Показы было', num: 1, v: r => fmtInt(r.pviews), s: r => r.pviews }, { t: 'Показы стало', num: 1, v: r => fmtInt(r.views), s: r => r.views },
            { t: 'Маржа (прогноз)', num: 1, v: r => (r.fc && !r.fc.noCost ? fmtPct(r.fc.margin) : '—'), s: r => (r.fc && !r.fc.noCost ? r.fc.margin : null) }, { t: 'Запас, дн', num: 1, v: r => (r.sd === null ? '∞' : fmtInt(r.sd)), s: r => (r.sd === null ? 1e9 : r.sd) }]} />}
        {slice === 'loss' && <SliceTable id="f-loss" rows={finder.loss.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Убыточных по прогнозу нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders },
            { t: 'ДРР', num: 1, v: r => fmtPct(r.drr), s: r => r.drr }, { t: 'Выкуп', num: 1, v: r => fmtPct(r.fc.buyout), s: r => r.fc.buyout },
            { t: 'Прибыль (прогноз), ₽', num: 1, s: r => r.fc.profit, v: r => <span className="s-down">{fmtInt(r.fc.profit)}</span> }, { t: 'Маржа', num: 1, v: r => fmtPct(r.fc.margin), s: r => r.fc.margin }]} />}
        {slice === 'adwaste' && <SliceTable id="f-adwaste" rows={finder.adwaste.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Расход, ₽', num: 1, v: r => fmtInt(r.spend), s: r => r.spend }, { t: 'Заказы с рекламы', num: 1, v: r => fmtInt(r.adOrders), s: r => r.adOrders },
            { t: 'Заказы всего', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev },
            { t: 'ДРР', num: 1, s: r => r.drr, v: r => <span className={`pill ${drrClass(r.drr)}`}>{r.drr === null ? '×' : fmtPct(r.drr)}</span> }]} />}
        {slice === 'crdrop' && <SliceTable id="f-crdrop" rows={finder.crdrop.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Конверсия нигде заметно не упала"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Переходы', num: 1, v: r => fmtInt(r.pdp), s: r => r.pdp }, { t: 'CR было', num: 1, v: r => fmtPct(r.pcr), s: r => r.pcr },
            { t: 'CR стало', num: 1, v: r => fmtPct(r.cr), s: r => r.cr }, { t: 'Недобрали заказов ≈', num: 1, v: r => fmtInt(r.lost), s: r => r.lost }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }]} />}
        {slice === 'viewsdrop' && <SliceTable id="f-views" rows={finder.viewsdrop.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Показы нигде заметно не упали"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Показы было', num: 1, v: r => fmtInt(r.pviews), s: r => r.pviews }, { t: 'Показы стало', num: 1, v: r => fmtInt(r.views), s: r => r.views },
            { t: 'Изменение', num: 1, s: r => (r.views / r.pviews - 1) * 100, v: r => <span className="s-down">{fmtPct((r.views / r.pviews - 1) * 100)}</span> }, { t: 'Заказы было', num: 1, v: r => fmtInt(r.porders), s: r => r.porders }, { t: 'Заказы стало', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }]} />}
        {slice === 'lowbuy' && <SliceTable id="f-lowbuy" rows={finder.lowbuy.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Выкуп', num: 1, v: r => fmtPct(r.fc.buyout), s: r => r.fc.buyout }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders },
            { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev }, { t: 'Прибыль (прогноз), ₽', num: 1, v: r => fmtInt(r.fc.profit), s: r => r.fc.profit }]} />}
        {slice === 'check' && <SliceTable id="f-check" rows={finder.check.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Чек было, ₽', num: 1, v: r => fmtInt(r.pcheck), s: r => r.pcheck }, { t: 'Чек стало, ₽', num: 1, v: r => fmtInt(r.check), s: r => r.check },
            { t: 'Изменение', num: 1, s: r => (r.check / r.pcheck - 1) * 100, v: r => <Delta value={(r.check / r.pcheck - 1) * 100} goodWhen="neutral" /> }, { t: 'Заказы было', num: 1, v: r => fmtInt(r.porders), s: r => r.porders }, { t: 'Заказы стало', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }]} />}
        {slice === 'scale' && <SliceTable id="f-scale" rows={finder.scale.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Прибыль (прогноз), ₽', num: 1, v: r => <span className="s-up">{fmtInt(r.fc.profit)}</span>, s: r => r.fc.profit }, { t: 'Маржа', num: 1, v: r => fmtPct(r.fc.margin), s: r => r.fc.margin },
            { t: 'ДРР', num: 1, v: r => fmtPct(r.drr), s: r => r.drr }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Запас, дн', num: 1, v: r => (r.sd === null ? '∞' : fmtInt(r.sd)), s: r => (r.sd === null ? 1e9 : r.sd) }]} />}
        {slice === 'noads' && <SliceTable id="f-noads" rows={finder.noads.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev },
            { t: 'CR в заказ', num: 1, v: r => fmtPct(r.cr), s: r => r.cr }, { t: 'Маржа (прогноз)', num: 1, v: r => (r.fc && !r.fc.noCost ? fmtPct(r.fc.margin) : '—'), s: r => (r.fc && !r.fc.noCost ? r.fc.margin : null) }, { t: 'Запас, дн', num: 1, v: r => (r.sd === null ? '∞' : fmtInt(r.sd)), s: r => (r.sd === null ? 1e9 : r.sd) }]} />}
        {slice === 'highcr' && <SliceTable id="f-highcr" rows={finder.highcr.slice(0, 200)} onOpen={r => openArticle(r.a)} empty="Нет"
          cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'CR в заказ', num: 1, v: r => fmtPct(r.cr), s: r => r.cr }, { t: 'Показы', num: 1, v: r => fmtInt(r.views), s: r => r.views },
            { t: 'CTR', num: 1, v: r => fmtPct(r.ctr), s: r => r.ctr }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Расход, ₽', num: 1, v: r => fmtInt(r.spend), s: r => r.spend }]} />}
        {slice === 'movers' && (
          <div className="s-two">
            {[['up', 'Растут сильнее всего', 'good'], ['down', 'Падают сильнее всего', 'bad']].map(([k, title]) => (
              <div key={k}>
                <div className="a-hint" style={{ marginBottom: 6 }}>{title} — изменение выручки к прошлому периоду той же длины</div>
                <SliceTable rows={movers[k]} onOpen={r => openArticle(r.a)} empty="Нет таких артикулов"
                  id={'movers-' + k} cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Было, ₽', num: 1, v: r => fmtInt(r.prevRev), s: r => r.prevRev }, { t: 'Стало, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev },
                    { t: 'Разница', num: 1, s: r => r.diff, v: r => <span className={r.diff > 0 ? 's-up' : 's-down'}>{r.diff > 0 ? '+' : ''}{fmtInt(r.diff)}</span> }]} />
              </div>
            ))}
          </div>
        )}
        {slice === 'sleep' && (
          <>
            <div className="a-hint" style={{ marginBottom: 6 }}>Есть остаток, но за весь период ни одного заказа — деньги лежат на складе. Сначала самые большие остатки.</div>
            <SliceTable id="sleep" rows={sleeping.slice(0, 100)} onOpen={r => openArticle(r.a)} empty="Спящих артикулов нет"
              cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Категория', v: r => r.a.cat }, { t: 'Остаток', num: 1, v: r => fmtInt(r.a.st), s: r => r.a.st },
                { t: 'Показы', num: 1, v: r => fmtInt(r.a.views.reduce((s, v) => s + v, 0)), s: r => r.a.views.reduce((s, v) => s + v, 0) }, { t: 'Заказы в прошлом периоде', num: 1, v: r => fmtInt(r.a.prev?.orders || 0), s: r => r.a.prev?.orders || 0 }]} />
            {sleeping.length > 100 && <div className="a-hint" style={{ marginTop: 6 }}>Показаны первые 100 из {sleeping.length}.</div>}
          </>
        )}
        {slice === 'deficit' && (
          <>
            <div className="a-hint" style={{ marginBottom: 6 }}>Продаются, но остатка меньше чем на 7 дней при темпе последней недели (или уже нет в наличии).</div>
            <SliceTable id="deficit" rows={deficit} onOpen={r => openArticle(r.a)} empty="Дефицита нет"
              cols={[{ t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Категория', v: r => r.a.cat }, { t: 'Остаток', num: 1, v: r => fmtInt(r.a.st), s: r => r.a.st },
                { t: 'Хватит на', num: 1, s: r => (r.a.st === 0 ? 0 : r.sd), v: r => <span className="s-days b">{r.a.st === 0 ? 'нет в наличии' : r.sd === null ? '—' : `${Math.round(r.sd)} дн`}</span> },
                { t: 'Заказы за период', num: 1, v: r => fmtInt(r.orders), s: r => r.orders }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev }]} />
          </>
        )}
        {slice === 'abc' && (
          <>
            <div className="s-abc">
              {[['A', 'дают 80% выручки'], ['B', 'следующие 15%'], ['C', 'последние 5%']].map(([c, t]) => (
                <div key={c} className="s-abc-i"><b className={`s-cls ${c}`}>{c}</b><span><b className="n">{abc[c].n}</b> арт. · {t}</span><span className="a-hint n">{fmtInt(abc[c].rev)} ₽</span></div>
              ))}
              <div className="s-abc-i"><b className="s-cls Z">—</b><span><b className="n">{abc.zero}</b> арт. без заказов</span></div>
            </div>
            <SliceTable id="abc" rows={abc.list.slice(0, 150)} onOpen={r => openArticle(r.a)} empty="Нет заказов за период"
              cols={[{ t: 'Класс', v: r => <b className={`s-cls ${r.cls}`}>{r.cls}</b>, s: r => r.cls }, { t: 'Артикул', v: r => artCell(r.a), s: r => r.a.o }, { t: 'Категория', v: r => r.a.cat },
                { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.rev), s: r => r.rev }, { t: 'Доля', num: 1, v: r => fmtPct(r.rev / abc.tot * 100), s: r => r.rev / abc.tot * 100 }, { t: 'Накопленно', num: 1, v: r => fmtPct(r.cum), s: r => r.cum }]} />
          </>
        )}
        {slice === 'brands' && brandTable && (
          <>
            <div className="a-hint" style={{ marginBottom: 6 }}>Выручка по маркам авто в каждой категории. Пустые клетки — по марке продаётся одно, а другого нет. Клик по строке — фильтр по марке.</div>
            <SliceTable id="brands" rows={brandTable.rows.slice(0, 60)} onOpen={r => setBrand(r.key === 'Не определена' ? '' : r.key)} empty="Нет продаж"
              cols={[{ t: 'Марка', v: r => <b>{r.key}</b>, s: r => r.key }, { t: 'Заказано, ₽', num: 1, v: r => fmtInt(r.total), s: r => r.total }, { t: 'Заказы', num: 1, v: r => fmtInt(r.orders), s: r => r.orders },
                ...brandTable.tops.map(tp => ({ t: tp, num: 1, s: r => r.by[tp] || 0, v: r => r.by[tp] ? fmtInt(r.by[tp]) : <span className="muted">—</span> }))]} />
          </>
        )}
        {slice === 'funnel' && (
          <div className="s-two">
            <div><Funnel totals={dayT} prev={dayModel.prev} mode="all" /></div>
            <div>
              <div className="a-hint" style={{ marginBottom: 6 }}>Конверсии по {kids.length ? 'подкатегориям' : 'артикулам (топ-20)'}</div>
              <SliceTable
                rows={(kids.length ? kids.map(k => ({ key: k.path, name: k.name, t: toModel(agOf(k.arts), [{ key: 'a', idx: dates.map((_, i) => i) }]).totals }))
                  : [...node.arts].sort((x, y) => y.tRevenue - x.tRevenue).slice(0, 20).map(a => ({ key: a.o, name: a.o, t: toModel(agOf([a]), [{ key: 'a', idx: dates.map((_, i) => i) }]).totals })))}
                onOpen={kids.length ? r => setSel(r.key) : null} empty="Нет данных" id="funnel"
                cols={[{ t: kids.length ? 'Категория' : 'Артикул', v: r => r.name }, { t: 'Показы', num: 1, v: r => fmtInt(r.t.views), s: r => r.t.views }, { t: 'CTR', num: 1, v: r => fmtPct(r.t.ctr), s: r => r.t.ctr },
                  { t: 'CR в корзину', num: 1, v: r => fmtPct(r.t.crToCart), s: r => r.t.crToCart }, { t: 'CR в заказ', num: 1, v: r => fmtPct(r.t.crToOrder), s: r => r.t.crToOrder }, { t: 'Заказы', num: 1, v: r => fmtInt(r.t.orders), s: r => r.t.orders }]} />
            </div>
          </div>
        )}
      </div>

      <TableBuilder cabinet={cabinet} anchor={dateTo} prepare={prepare} tax={tax} shareOf={builderShare} shareAt={builderShareAt} forecast={builderForecast} coefOf={builderCoef}
        page={{ dateFrom, dateTo, today, sel, brand, search }}
        setPage={p => { setDateFrom(p.dateFrom); setDateTo(p.dateTo); setSel(p.sel); setBrand(p.brand); setSearch(p.search); }}
        scope={sel || brand || search.trim() ? cached(`bscope|${sel}`, () => new Set(node.arts.map(a => a.o))) : null}
        onOpenArticle={o => { const a = all.find(x => x.o === o); if (a) openArticle(a); }} />

      {tip.node}
    </div>
  );
}
