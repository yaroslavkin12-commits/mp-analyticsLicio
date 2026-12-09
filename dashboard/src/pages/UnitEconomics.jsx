import { isWbCabinet } from '../lib/cabinets';
import { accessStorage } from '../lib/accessClient';
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import dayjs from 'dayjs';
import { getSalesData, getFinanceCoefs } from '../api';
import { fmtInt, fmtMoney2, useTip, DualChart, Delta } from './AdsStats2';
import { useCats, useGroups, FinHeader, RowsTable, CatTable, Kpi, Empty, inPath, matchQ, pct1, money, useTax, TaxInput, useBuyerShare, SEP } from './finShared';
import { unitCoefs, unitProfit, returnOnCost, ROI_HINT } from './unitModel';
import './ads2.css';
import './sales.css';

// ─────────────────────────────────────────────────────────────────────────
// «Юнит-экономика» — прогноз прибыли от заказов каждого дня по средним за
// последние 30 дней:
//   ожидаемая выручка = заказы ₽ × средний % выкупа артикула;
//   комиссия — FBO из карточки товара, FBS — фактическая средняя (у FBS она
//   зависит от скорости отгрузки: 44 / 45 / 47%); доля FBS — по заказам дня; эквайринг — фактическая доля от выкупов (из финансов
//   Ozon; если продаж мало — среднее категории);
//   логистика — фактическая логистика на 1 заказанную штуку;
//   хранение и прочие услуги — доля от выкупов (+ общие начисления без
//   артикула пропорционально);
//   реклама — фактический расход этого дня;
//   себестоимость — × ожидаемые выкупленные штуки; налог — % от выручки.
// Если по артикулу мало данных, коэффициент берётся по его категории,
// затем по родительской, затем по всему кабинету.
// ─────────────────────────────────────────────────────────────────────────

// Индексы в строке coefs (после ai).
const C = { sale: 1, saleQty: 2, comm: 3, logi: 4, acq: 5, storage: 6, promo: 7, other: 8, ord: 9, del: 10, canc: 11, pctFbo: 12, acqItem: 13, price: 14, cost: 15, pctFbs: 16, ordFbs: 17, ads: 18, commFbs: 19, saleFbs: 20, commFbo: 21, saleFbo: 22 };
const ROWS = [
  { block: 'Заказы', tone: 'rev' },
  { key: 'ordRub', label: 'Заказано, ₽', fmt: 'int', good: 'up' },
  { key: 'ordQty', label: 'Заказано, шт', fmt: 'int', good: 'up', sub: true },
  { key: 'buyout', label: 'Ожидаемый выкуп, %', fmt: 'pct', good: 'up' },
  { key: 'expRev', label: 'Ожидаемая выручка, ₽', fmt: 'int', good: 'up', strong: true },
  { block: 'Прогноз расходов', tone: 'spend' },
  { key: 'comm', label: 'Комиссия Ozon', fmt: 'money0', good: 'neutral', sub: true, signed: true, hint: 'Прогноз от предельной цены заказа с учётом схемы отгрузки. Фактическое вознаграждение видно в P&L.' },
  { key: 'logi', label: 'Логистика', fmt: 'money0', good: 'neutral', sub: true, signed: true },
  { key: 'acq', label: 'Эквайринг', fmt: 'money0', good: 'neutral', sub: true, signed: true },
  { key: 'other', label: 'Хранение и прочие услуги', fmt: 'money0', good: 'neutral', sub: true, signed: true },
  { key: 'ads', label: 'Реклама (факт за день)', fmt: 'money0', good: 'neutral', sub: true, signed: true },
  { key: 'cost', label: 'Себестоимость', fmt: 'money0', good: 'neutral', sub: true, signed: true },
  { key: 'taxBase', label: 'Оплачено покупателями (налоговая база), ₽', fmt: 'int', good: 'neutral', sub: true, hint: 'Сколько из ожидаемой выручки заплатят сами покупатели — цена после скидки Ozon (баллов за скидки). От этой суммы считается налог (письмо ФНС от 02.09.2026 № СД-35-3/11693@). Доля — по отчёту «Начисления», загруженному в «Сверку»' },
  { key: 'tax', label: 'Налог', fmt: 'money0', good: 'neutral', sub: true, signed: true, hint: 'Ставка × налоговая база' },
  { key: 'exp', label: 'Итого расходы', fmt: 'money0', good: 'neutral', signed: true, strong: true },
  { block: 'Прогноз результата', tone: 'conv' },
  { key: 'pay', label: 'Поступление на счёт (прогноз), ₽', fmt: 'int', good: 'up', strong: true, hint: 'Ожидаемая выручка минус комиссия, логистика, эквайринг, хранение и реклама — столько придёт на счёт от Ozon (до себестоимости и налога)' },
  { key: 'payUnit', label: 'Поступление на счёт с 1 выкупа, ₽', fmt: 'int', good: 'up', sub: true, hint: 'Поступление на счёт / ожидаемое число выкупов' },
  { key: 'drr', label: 'ДРР от заказов, %', fmt: 'pct', good: 'down', hint: 'Расход на рекламу / сумма заказов' },
  { key: 'perUnit', label: 'Прибыль на 1 выкуп, ₽', fmt: 'int', good: 'up', hint: 'Прогнозируемая прибыль / ожидаемое число выкупов' },
  { key: 'roi', label: 'ROI, %', fmt: 'pct', good: 'up', hint: ROI_HINT },
  { key: 'margin', label: 'Маржа, %', fmt: 'pct', good: 'up', hint: 'Прибыль / ожидаемая выручка' },
  { key: 'profit', label: 'Прогнозируемая прибыль, ₽', fmt: 'int', good: 'up', strong: true, signed: true, hint: 'С заказов дня: ожидаемая выручка с учётом % выкупа минус комиссия, логистика, эквайринг, хранение, реклама, себестоимость и налог' },
];
const METRICS = [
  { key: 'profit', label: 'Прогнозируемая прибыль, ₽', fmt: 'int', free: true },
  { key: 'margin', label: 'Маржа, %', fmt: 'pct', free: true },
  { key: 'ordRub', label: 'Заказано, ₽', fmt: 'int' },
  { key: 'expRev', label: 'Ожидаемая выручка, ₽', fmt: 'int' },
  { key: 'pay', label: 'Поступление на счёт, ₽', fmt: 'int' },
  { key: 'adsAbs', label: 'Реклама, ₽', fmt: 'int' },
  { key: 'drr', label: 'ДРР, %', fmt: 'pct', free: true },
];
const SUM_KEYS = ['ordRub', 'ordQty', 'expRev', 'expQty', 'taxBase', 'comm', 'logi', 'acq', 'other', 'ads', 'cost', 'tax'];

export default function UnitEconomics({ cabinet }) {
  const today = dayjs().format('YYYY-MM-DD');
  const [dateFrom, setDateFrom] = useState(dayjs().subtract(29, 'day').format('YYYY-MM-DD'));
  const [dateTo, setDateTo] = useState(today);
  const [sales, setSales] = useState(null);
  const [coefs, setCoefs] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState('');
  const [search, setSearch] = useState('');
  const [tax] = useTax(cabinet);
  const [showNames, setShowNames] = useState(false);
  const tip = useTip();
  // «На 1 выкуп»: суммы таблицы делятся на ожидаемое число выкупов (за день / за период).
  const [perUnit, setPerUnitRaw] = useState(() => { try { return accessStorage.getItem('mp-unit-perunit') === '1'; } catch (e) { return false; } });
  const setPerUnit = v => { setPerUnitRaw(v); try { accessStorage.setItem('mp-unit-perunit', v ? '1' : '0'); } catch (e) { /* ignore */ } };
  const grp = useGroups(cabinet);

  const load = useCallback(() => {
    setLoading(true); setError(null);
    Promise.all([getSalesData(cabinet, { dateFrom, dateTo, compare: 1 }), getFinanceCoefs(cabinet)])
      .then(([s, c]) => { setSales(s.data.data); setCoefs(c.data.data); })
      .catch(e => setError(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, [cabinet, dateFrom, dateTo]);
  useEffect(() => { load(); }, [load]);

  const cats = useCats(sales?.articles, sales?.order);
  const n = sales?.dates.length || 0;

  // Коэффициенты по артикулу с подстраховкой «категория → родитель → кабинет».
  const bs = useBuyerShare(cabinet, cats.arts);
  const K = useMemo(() => (sales && coefs ? unitCoefs(coefs, cats.arts, bs.shareOf) : null), [sales, coefs, cats.arts, bs.shareOf]);

  // Доля FBS в заказах артикула по дням (из статусов заказов).
  const fbsDay = useMemo(() => {
    const m = new Map();
    if (!sales || !coefs?.fbsDays) return m;
    const di = new Map(sales.dates.map((d, i) => [d, i]));
    for (const [cai, d, o, f] of coefs.fbsDays) { const i = di.get(d); if (i !== undefined && o > 0) m.set(coefs.articles[cai].o + '|' + i, f / o); }
    return m;
  }, [sales, coefs]);

  // По артикулу: прогноз по дням.
  const per = useMemo(() => {
    if (!sales || !K) return [];
    const P = cats.arts.map(() => null);
    for (const r of sales.rows) {
      const ai = r[0], d = r[1];
      const ordRub = r[6] || 0, ordQty = r[5] || 0, ads = (r[7] || 0) + (r[8] || 0);
      if (!ordRub && !ordQty && !ads) continue;
      let x = P[ai];
      if (!x) { x = P[ai] = {}; for (const k of SUM_KEYS) x[k] = new Float64Array(n); }
      const k = K[ai];
      const expRev = ordRub * k.buyout, expQty = ordQty * k.buyout;
      x.ordRub[d] += ordRub; x.ordQty[d] += ordQty; x.expRev[d] += expRev; x.expQty[d] += expQty; x.taxBase[d] += expRev * (k.share ?? 1);
      const fs = fbsDay.get(cats.arts[ai].o + '|' + d);
      const sh = fs === undefined ? k.fbs30 : fs;
      x.comm[d] -= expRev * (k.commFbo * (1 - sh) + k.commFbs * sh); x.logi[d] -= ordQty * k.logi; x.acq[d] -= expRev * k.acq; x.other[d] -= expRev * k.other;
      x.ads[d] -= ads; x.cost[d] -= k.cost ? expQty * k.cost : 0;
    }
    return P;
  }, [sales, K, cats.arts, n, fbsDay]);

  const q = search.trim().toLowerCase();
  const list = useMemo(() => ({ q, arts: cats.arts.filter(a => per[a.i] && inPath(a, sel) && matchQ(a, q) && grp.test(a)) }), [cats.arts, per, sel, q, grp.test]);

  const calc = useCallback(items => {
    const v = {};
    for (const k of SUM_KEYS) v[k] = new Float64Array(n);
    let noCost = 0, noCostRub = 0;
    const missingCost = new Uint8Array(n);
    for (const a of items) {
      const x = per[a.i]; if (!x) continue;
      for (const k of SUM_KEYS) { const s = x[k], t = v[k]; for (let i = 0; i < n; i++) t[i] += s[i]; }
      if (!K[a.i].cost) { let s = 0; for (let i = 0; i < n; i++) { s += x.ordRub[i]; if (x.expQty[i] > 0) missingCost[i] = 1; } if (s > 0) { noCost++; noCostRub += s; } }
    }
    const out = { ...v, buyout: [], exp: [], profit: [], margin: [], perUnit: [], roi: [], drr: [], adsAbs: [], pay: [], payUnit: [] };
    const tx = tax / 100;
    for (let i = 0; i < n; i++) {
      v.tax[i] = -v.taxBase[i] * tx;
      const e = v.comm[i] + v.logi[i] + v.acq[i] + v.other[i] + v.ads[i] + v.cost[i] + v.tax[i];
      const p = v.expRev[i] + e;
      out.buyout.push(v.ordRub[i] > 0 ? v.expRev[i] / v.ordRub[i] * 100 : null);
      const py = v.expRev[i] + v.comm[i] + v.logi[i] + v.acq[i] + v.other[i] + v.ads[i];
      out.pay.push(py); out.payUnit.push(v.expQty[i] > 0 ? py / v.expQty[i] : null);
      out.exp.push(e); out.profit.push(p); out.margin.push(v.expRev[i] > 0 ? p / v.expRev[i] * 100 : null);
      out.perUnit.push(v.expQty[i] > 0 ? p / v.expQty[i] : null); out.roi.push(returnOnCost(p, -v.cost[i], missingCost[i]));
      out.drr.push(v.ordRub[i] > 0 ? -v.ads[i] / v.ordRub[i] * 100 : null); out.adsAbs.push(-v.ads[i]);
    }
    const sum = arr => { let s = 0; for (let i = 0; i < n; i++) s += arr[i] || 0; return s; };
    const T = {};
    for (const k of [...SUM_KEYS, 'exp', 'profit', 'adsAbs', 'pay']) T[k] = sum(out[k]);
    T.payUnit = T.expQty > 0 ? T.pay / T.expQty : null;
    T.buyout = T.ordRub > 0 ? T.expRev / T.ordRub * 100 : null;
    T.margin = T.expRev > 0 ? T.profit / T.expRev * 100 : null;
    T.perUnit = T.expQty > 0 ? T.profit / T.expQty : null;
    T.roi = returnOnCost(T.profit, -T.cost, missingCost.some(Boolean));
    T.drr = T.ordRub > 0 ? -T.ads / T.ordRub * 100 : null;
    return { vals: out, totals: T, noCost, noCostRub };
  }, [per, n, K, tax]);

  const main = useMemo(() => (K ? calc(list.arts) : null), [K, calc, list]);
  // Прошлый период той же длины: те же коэффициенты, заказы и реклама за прошлый период.
  const prevByAi = useMemo(() => new Map((sales?.prev || []).map(p => [p[0], p])), [sales]);
  const prevT = useMemo(() => {
    if (!K || !prevByAi.size) return null;
    let profit = 0, pay = 0, expQty = 0, any = false;
    for (const a of list.arts) {
      const p = prevByAi.get(a.i), k = K[a.i]; if (!p || !k || !(p[4] > 0)) continue;
      const r = unitProfit(k, { ordRub: p[5] || 0, ordQty: p[4] || 0, ads: p[6] || 0 }, tax);
      profit += r.profit; pay += r.expRev - r.comm - r.logi - r.acq - r.other - r.ads; expQty += r.expQty; any = true;
    }
    return any ? { profit, pay, perUnit: expQty > 0 ? profit / expQty : null, payUnit: expQty > 0 ? pay / expQty : null } : null;
  }, [K, prevByAi, list, tax]);
  const aggOf = useCallback(items => {
    const { totals: t } = calc(items);
    return {
      ordRub: t.ordRub, buyout: t.buyout, expRev: t.expRev,
      commPct: t.expRev > 0 ? -t.comm / t.expRev * 100 : null, logiUnit: t.ordQty > 0 ? -t.logi / t.ordQty : null,
      ads: 0 - t.ads, cost: 0 - t.cost, pay: t.pay, payUnit: t.payUnit, profit: t.profit, margin: t.margin, perUnit: t.perUnit,
    };
  }, [calc]);

  if (loading && !sales) return <div className="mpui"><div className="a-empty" style={{ textAlign: 'center', padding: 60 }}>Загрузка…</div></div>;
  if (error && !sales) return <div className="mpui"><div className="a-empty" style={{ textAlign: 'center', padding: 60 }}>Не удалось загрузить: {error} <button className="a-btn" onClick={load}>Повторить</button></div></div>;

  const dates = sales.dates;
  const { vals, totals: T, noCost, noCostRub } = main;
  const byDate = {};
  dates.forEach((d, i) => { byDate[d] = {}; for (const m of METRICS) byDate[d][m.key] = vals[m.key][i]; });
  const finMissing = !coefs.coefs.some(c => c[C.sale] !== 0 || c[C.comm] !== 0);
  const buyMissing = !coefs.coefs.some(c => c[C.del] + c[C.canc] > 0);

  // Средние коэффициенты выбранного (взвешенные по заказам).
  const w = (() => {
    let ord = 0, q2 = 0, b = 0, cm = 0, lg = 0, ac = 0, ot = 0, cs = 0, csq = 0, own = 0, fb = 0, card = 0;
    for (const a of list.arts) {
      const x = per[a.i], k = K[a.i];
      let r = 0, qq = 0; for (let i = 0; i < n; i++) { r += x.ordRub[i]; qq += x.ordQty[i]; }
      ord += r; q2 += qq; b += r * k.buyout; cm += r * k.comm; fb += r * k.fbs30; if (k.commCard) card += r; ac += r * k.acq; ot += r * k.other; lg += qq * k.logi;
      if (k.cost) { cs += qq * k.cost; csq += qq; }
      if (k.ownLevel) own += r;
    }
    return ord > 0 ? { buyout: b / ord * 100, comm: T.expRev > 0 ? -T.comm / T.expRev * 100 : cm / ord * 100, fbs: fb / ord * 100, card: card / ord * 100, acq: ac / ord * 100, other: ot / ord * 100, logi: q2 ? lg / q2 : null, cost: csq ? cs / csq : null, check: q2 ? ord / q2 : null, own: own / ord * 100 } : null;
  })();

  const cols = [
    { key: 'ordRub', label: 'Заказано', fmt: 'int' },
    { key: 'buyout', label: 'Выкуп', fmt: 'pct' },
    { key: 'expRev', label: 'Ожид. выручка', fmt: 'int' },
    { key: 'commPct', label: 'Комиссия', fmt: 'pct' },
    { key: 'logiUnit', label: 'Логистика / шт', fmt: 'int' },
    { key: 'ads', label: 'Реклама', fmt: 'int' },
    { key: 'cost', label: 'Себестоимость', fmt: 'int' },
    { key: 'pay', label: 'На счёт', fmt: 'int' },
    { key: 'payUnit', label: 'На счёт / выкуп', fmt: 'int' },
    { key: 'profit', label: 'Прибыль', fmt: 'int' },
    { key: 'margin', label: 'Маржа', fmt: 'pct' },
    { key: 'perUnit', label: 'На 1 выкуп', fmt: 'int' },
  ];
  const todayIdx = dates.indexOf(today);
  // На 1 выкуп: проценты, штуки и уже «на выкуп» строки — как есть.
  const KEEP = new Set(['ordQty', 'buyout', 'drr', 'perUnit', 'roi', 'margin', 'payUnit']);
  const perQ = (v, q) => (v === null || v === undefined || !(q > 0) ? null : v / q);
  const shownVals = perUnit ? Object.fromEntries(ROWS.filter(r => r.key).map(r => [r.key, KEEP.has(r.key) ? vals[r.key] : Array.from(vals[r.key] || [], (x, i) => perQ(x, vals.expQty[i]))])) : vals;
  const shownT = perUnit ? Object.fromEntries(ROWS.filter(r => r.key).map(r => [r.key, KEEP.has(r.key) ? T[r.key] : perQ(T[r.key], T.expQty)])) : T;
  const payT = T.pay;
  const payUnit = T.payUnit;
  const dP = (a, b) => (a !== null && a !== undefined && b !== null && b !== undefined && b !== 0 ? (a - b) / Math.abs(b) * 100 : null);

  return (
    <div className="mpui sa-page">
      <FinHeader grp={grp} title="Юнит-экономика" cats={cats} sel={sel} setSel={setSel} search={search} setSearch={setSearch}
        dateFrom={dateFrom} dateTo={dateTo} setRange={(f, t) => { setDateFrom(f); setDateTo(t); }} loading={loading}>
        <TaxInput tax={tax} cabinet={cabinet} />
      </FinHeader>

      {(finMissing || buyMissing) && (
        <Empty>
          <b>Для точного прогноза не хватает данных{finMissing && buyMissing ? ' о финансах и выкупе' : finMissing ? ' о финансах' : ' о выкупе'}.</b><br />
          Пока считаем по запасным значениям (выкуп 80%, комиссия из карточки или 20%, эквайринг 1,5%, логистика 0).
          Запустите в Google-скрипте {finMissing && <><code>syncFinanceFull</code> </>}{buyMissing && <><code>syncGeoFull</code> </>}— через час коэффициенты станут фактическими.
        </Empty>
      )}

      <div className={`a-kpis s-kpis ${loading ? 'a-loading' : ''}`}>
        <Kpi label="Прогнозируемая прибыль за период" value={<span className={T.profit < 0 ? 's-down' : ''}>{money(T.profit)}</span>}
          sub={<><Delta value={dP(T.profit, prevT?.profit)} /> маржа {pct1(T.margin)} · ROI {pct1(T.roi)}</>} />
        <Kpi label="Прогнозируемая прибыль на 1 выкуп" value={<span className={T.perUnit < 0 ? 's-down' : ''}>{money(T.perUnit)}</span>}
          sub={<><Delta value={dP(T.perUnit, prevT?.perUnit)} /> {w?.check ? `средний чек ${fmtInt(w.check)} ₽` : ''}</>} />
        <Kpi label="Прогнозируемое поступление на счёт" value={money(payT)}
          sub={<><Delta value={dP(payT, prevT?.pay)} /> {T.expRev > 0 ? `${pct1(payT / T.expRev * 100)} от ожидаемой выручки` : ''}</>} hint="Ожидаемая выручка (заказы × % выкупа) минус комиссия, логистика, эквайринг, хранение и реклама — до себестоимости и налога" />
        <Kpi label="Поступление на счёт с 1 выкупа" value={money(payUnit)}
          sub={<><Delta value={dP(payUnit, prevT?.payUnit)} /> к прошлому периоду</>} />
      </div>
      {noCost > 0 && <div className="c-msg bad">У {noCost} арт. ({pct1(T.ordRub ? noCostRub / T.ordRub * 100 : null)} заказов) нет себестоимости — прибыль по ним завышена. {cabinet === 'licio' ? 'Заполните в «Настройки → Себестоимость».' : 'Заполните во вкладке «Себестоимость».'}</div>}

      <div className={`a-card s-card ${loading ? 'a-loading' : ''}`}>
        <DualChart dates={dates} byDate={byDate} tip={tip} events={[]} metricsList={METRICS} storeKey="mp-unit-chart" defaults={{ left: 'ordRub', right: 'profit', type: 'combo' }} />
      </div>

      <div className="a-card">
        <div className="a-bar" style={{ padding: '12px 14px 8px' }}>
          <b style={{ fontSize: 14 }}>Прогноз по дням заказа{perUnit ? ' · на 1 выкуп, ₽' : ''}</b>
          <label className="sw" title="Каждая статья в среднем на один ожидаемый выкуп: сумма за день (период) / ожидаемые выкупы за день (период)">
            <input type="checkbox" checked={perUnit} onChange={e => setPerUnit(e.target.checked)} /><i />на 1 выкуп
          </label>
          <span className="a-hint">средние коэффициенты за 30 дней{coefs.since ? ` (с ${dayjs(coefs.since).format('DD.MM')})` : ''}, реклама — факт дня</span>
        </div>
        <RowsTable dates={dates} rows={isWbCabinet(cabinet)?ROWS.map(r=>({...r,label:r.label?.replaceAll('Ozon','WB'),hint:r.hint?.replaceAll('Ozon','WB')})):ROWS} vals={shownVals} totals={shownT} />
      </div>

      {w && (
        <div className="a-card s-card">
          <div className="a-bar" style={{ marginBottom: 8 }}>
            <b style={{ fontSize: 14 }}>Средние коэффициенты выбранного</b>
            <span className="a-hint">взвешены по заказам; комиссия — {isWbCabinet(cabinet)?'по фактическому отчёту WB':'из карточки каждого товара по схеме FBO/FBS'} ({pct1(w.card)} заказов с известной комиссией); выкуп по истории самого артикула — {pct1(w.own)} заказов, остальное — по категории</span>
          </div>
          <div className="s-abc">
            {[['Выкуп', pct1(w.buyout)], ['Комиссия в прогнозе', pct1(w.comm)], ['Доля FBS', pct1(w.fbs)], ['Логистика на 1 заказ', w.logi !== null ? `${fmtMoney2(w.logi)} ₽` : '—'],
              ['Эквайринг', pct1(w.acq)], ['Хранение и прочее', pct1(w.other)], ['Себестоимость 1 шт', w.cost ? `${fmtInt(w.cost)} ₽` : '—'], ['Налог', pct1(tax)]].map(([l, v]) => (
              <div key={l} className="s-abc-i"><span className="muted">{l}</span><b className="n">{v}</b></div>
            ))}
          </div>
          <button type="button" className="a-btn" onClick={() => setShowNames(s => !s)}>{showNames ? 'Скрыть' : 'Показать'} статьи {isWbCabinet(cabinet)?'WB':'Ozon'} за 30 дней ({coefs.names.length})</button>
          {showNames && (
            <table className="a-t s-slice" style={{ marginTop: 10 }}>
              <thead><tr><th>Статья в отчёте {isWbCabinet(cabinet)?'WB':'Ozon'}</th><th>Куда относим</th><th className="r">Сумма за 30 дней</th></tr></thead>
              <tbody>{coefs.names.map(([nm, b, a]) => <tr key={nm}><td>{nm}</td><td className="muted">{({ sale: 'Выкупы', return: 'Возвраты', commission: 'Комиссия', acquiring: 'Эквайринг', logistics: 'Логистика', storage: 'Хранение', promo: 'Баллы/продвижение', other: 'Прочее', adjustment: 'Пересчёт стоимости услуг' })[b] || b}</td><td className="n r">{fmtInt(a)}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      )}

      <CatTable cats={cats} sel={sel} setSel={setSel} list={list} cols={cols} aggOf={aggOf} sortKey="ordRub" />
      {tip.node}
    </div>
  );
}
