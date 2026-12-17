import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { getDailySalesPrices, getWbDiscounts } from '../api';
import { isWbCabinet } from '../lib/cabinets';
import { Delta, fmtInt, fmtPct } from './AdsStats2';

const SEP = ' / ';
const COVERS = 'Чехлы';
const SEAT_COVERS = COVERS + SEP + 'Чехлы на сиденья';
const ORDER_KEYS = ['revenue', 'orders', 'prevRevenue', 'prevOrders'];
const valid = Number.isFinite;
const ratio = (value, base, scale = 1) => valid(value) && base > 0 ? value / base * scale : null;
const total = (list, key) => {
  const values = list.map(item => item[key]).filter(valid);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
};
const groupTotals = list => Object.fromEntries(ORDER_KEYS.map(key => [key, total(list, key)]));

function orderMix(articles, category, basis) {
  const depth = category ? category.split(SEP).length : 0;
  const hasChildren = articles.some(article => article.path?.split(SEP).length > depth);
  const groups = new Map();
  for (const article of articles) {
    const parts = (article.path || 'Без категории').split(SEP);
    // В «Чехлах» раскрываем материал сидений, сохраняя остальные ветки.
    const groupDepth = category === COVERS && article.path?.startsWith(SEAT_COVERS + SEP) ? depth + 2 : depth + 1;
    const path = hasChildren ? parts.slice(0, groupDepth).join(SEP) : '';
    const key = path || article.offer;
    if (!groups.has(key)) groups.set(key, { key, path, label: path ? parts[groupDepth - 1] || parts.at(-1) : article.offer, articles: [] });
    groups.get(key).articles.push(article);
  }
  const totals = groupTotals(articles);
  const prevBasis = basis === 'orders' ? 'prevOrders' : 'prevRevenue';
  const ranked = [...groups.values()].map(group => ({ ...group, values: groupTotals(group.articles) }))
    .filter(group => ORDER_KEYS.some(key => group.values[key] > 0))
    .sort((a, b) => (b.values[basis] || 0) - (a.values[basis] || 0) || (b.values[prevBasis] || 0) - (a.values[prevBasis] || 0));
  return ranked.map(({ key, path, label, values }) => {
    const share = ratio(values[basis], totals[basis], 100);
    const prevShare = ratio(values[prevBasis], totals[prevBasis], 100);
    const check = ratio(values.revenue, values.orders);
    const prevCheck = ratio(values.prevRevenue, values.prevOrders);
    return { key, path, label, share, prevShare, check, prevCheck,
      shareChange: share != null && prevShare != null ? share - prevShare : null,
      checkChange: prevCheck > 0 && check != null ? (check / prevCheck - 1) * 100 : null };
  });
}

function OrderMixTable({ rows, category, onPick, compact = false }) {
  return <table className={compact ? 's-mix-table s-mix-preview' : 's-mix-table'}
    aria-label={compact ? 'Две основные группы по заказам' : 'Доли и средний чек по группам'}>
      <thead><tr><th scope="col">Группа</th><th scope="col">Доля</th><th scope="col">Ср. чек, ₽</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.key}>
        <th scope="row" title={row.path || row.label}>{row.path && row.path !== category && onPick
          ? <button type="button" className="s-mix-group" onClick={() => onPick(row.path)}>{row.label}</button> : row.label}</th>
        <td title={row.prevShare == null ? undefined : 'Доля в прошлом периоде ' + fmtPct(row.prevShare)}>
          <b className="n">{fmtPct(row.share)}</b><Delta value={row.shareChange} unit="pp" goodWhen="neutral" title="Изменение доли к прошлому периоду" />
        </td>
        <td title={row.prevCheck == null ? undefined : 'Средний чек в прошлом периоде ' + fmtInt(row.prevCheck) + ' ₽'}>
          <b className="n">{fmtInt(row.check)}{compact && row.check != null && ' ₽'}</b><Delta value={row.checkChange} title="Изменение среднего чека к прошлому периоду" />
        </td>
      </tr>)}</tbody>
    </table>;
}

export function OrderMixKpi({ articles, category, onPick }) {
  const [basis, setBasis] = useState('revenue');
  const [showDetails, setShowDetails] = useState(false);
  const dialog = useRef(null);
  const heading = useId();
  const rows = useMemo(() => orderMix(articles, category, basis), [articles, category, basis]);
  return <div className="a-kpi s-order-mix">
    <div className="s-mix-head">
      <span className="lbl" title="Структура заказов">Структура заказов</span>
      <span className="a-seg" role="group" aria-label="Как считать долю заказов">
        {[['revenue', '₽', 'По сумме заказов'], ['orders', 'шт', 'По количеству заказанных товаров']].map(([key, label, title]) =>
          <button type="button" key={key} className={basis === key ? 'on' : ''} title={title} aria-pressed={basis === key}
            onClick={() => setBasis(key)}>{label}</button>)}
      </span>
      {rows.length > 0 && <button type="button" className="s-mix-more" aria-haspopup="dialog" aria-label="Все группы"
        onClick={() => { setShowDetails(true); dialog.current.showModal(); }}>
        <span>Все</span><span className="s-mix-more-suffix"> группы</span>
      </button>}
    </div>
    {rows.length ? <OrderMixTable rows={rows.slice(0, 2)} category={category} onPick={onPick} compact />
      : <span className="sub">Нет заказов по выбранным фильтрам</span>}
    <dialog ref={dialog} className="s-mix-dialog" aria-labelledby={heading} onClose={() => setShowDetails(false)}
      onClick={event => { if (event.target === event.currentTarget) dialog.current.close(); }}>
      <div className="s-mix-dialog-body">
        <div className="s-mix-head">
          <div>
            <h2 id={heading}>Структура заказов</h2>
            <span className="sub">{basis === 'revenue' ? 'Доли по сумме заказов' : 'Доли по штукам'}</span>
          </div>
          <button type="button" className="a-btn" onClick={() => dialog.current.close()}>Закрыть</button>
        </div>
        {showDetails && <OrderMixTable rows={rows} category={category} onPick={onPick && (path => {
          dialog.current.close();
          onPick(path);
        })} />}
      </div>
    </dialog>
  </div>;
}

async function loadSpp(cabinet, dateFrom, dateTo, signal) {
  if (!isWbCabinet(cabinet)) {
    const response = await getDailySalesPrices(cabinet, { dateFrom, dateTo, summary: 'spp' }, signal);
    return new Map(response.data.data.rows.map(([offer, sum, count, previous, previousCount]) =>
      [offer, [ratio(sum, count), ratio(previous, previousCount)]]));
  }
  const days = dayjs(dateTo).diff(dayjs(dateFrom), 'day') + 1;
  const previousFrom = dayjs(dateFrom).subtract(days, 'day').format('YYYY-MM-DD');
  const response = await getWbDiscounts(cabinet, previousFrom, dateTo, signal);
  const out = new Map();
  for (const item of response.data.data.items) {
    const sums = [0, 0], counts = [0, 0];
    for (const [day, [seller, buyer, count]] of Object.entries(item.storefront || {})) {
      if (!(seller > 0 && buyer > 0 && count > 0)) continue;
      const period = day >= dateFrom ? 0 : 1;
      sums[period] += (1 - buyer / seller) * 100;
      counts[period]++;
    }
    if (counts[0]) out.set(item.o, sums.map((sum, i) => ratio(sum, counts[i])));
  }
  return out;
}

function coInvestStats(pairs) {
  const current = pairs.filter(([value]) => valid(value));
  const comparable = current.filter(([, previous]) => valid(previous));
  const avg = current.length ? current.reduce((sum, [value]) => sum + value, 0) / current.length : null;
  const change = comparable.length ? comparable.reduce((sum, [now, previous]) => sum + now - previous, 0) / comparable.length : null;
  return { avg, change, count: current.length };
}

export function CoInvestKpi({ selection, dateFrom, dateTo, active }) {
  const ids = [...selection.keys()].sort().join('|');
  const key = [ids, dateFrom, dateTo].join('/');
  const [report, setReport] = useState(null);
  useEffect(() => {
    if (!active || !ids) return undefined;
    const controller = new AbortController();
    const cabinets = ids.split('|');
    Promise.allSettled(cabinets.map(id => loadSpp(id, dateFrom, dateTo, controller.signal))).then(results => {
      if (!controller.signal.aborted) setReport({ key, results, cabinets });
    });
    return () => controller.abort();
  }, [key, active, ids, dateFrom, dateTo]);
  const ready = ids && report?.key === key;
  const { overall, platforms, incomplete } = useMemo(() => {
    const rows = { Ozon: [], WB: [] };
    let incomplete = false;
    if (ready) report.results.forEach((result, i) => {
      const cabinet = report.cabinets[i];
      if (result.status !== 'fulfilled') { incomplete = true; return; }
      for (const offer of selection.get(cabinet) || []) {
        const pair = result.value.get(offer);
        if (pair) rows[isWbCabinet(cabinet) ? 'WB' : 'Ozon'].push(pair);
      }
    });
    return { overall: coInvestStats([...rows.Ozon, ...rows.WB]), incomplete,
      platforms: Object.entries(rows).map(([name, pairs]) => ({ name, ...coInvestStats(pairs) })).filter(row => row.count > 0) };
  }, [ready, report, selection]);
  const mixed = [...selection.keys()].some(isWbCabinet) && [...selection.keys()].some(id => !isWbCabinet(id));
  const coverage = [...selection.values()].reduce((sum, offers) => sum + offers.size, 0);
  return <div className="a-kpi" title="Скидка по цене с Ozon Картой или WB Кошельком относительно цены продавца. Среднее по замерам каждого артикула, затем по артикулам. Изменение по артикулам с замерами в обоих периодах.">
    <span className="lbl">Средний Соинвест</span>
    <div className="s-coinvest-value">
      <span className="val n">{ids && !ready ? '…' : fmtPct(overall.avg)}</span>
      <Delta value={overall.change} unit="pp" goodWhen="neutral" title="К прошлому периоду по тем же артикулам" />
    </div>
    <span className="sub">{overall.count > 0 ? `Замеры по ${fmtInt(overall.count)} из ${fmtInt(coverage)} арт.`
      : incomplete ? 'Не удалось загрузить замеры' : ready || !ids ? 'Нет замеров за период' : 'Загружаем замеры…'}</span>
    {incomplete && overall.count > 0 && <span className="sub">Показаны данные доступных кабинетов</span>}
    {mixed && platforms.map(row => <div key={row.name} className="s-coinvest-platform"><span>{row.name}</span>
      <b className="n">{fmtPct(row.avg)}</b><Delta value={row.change} unit="pp" goodWhen="neutral" /></div>)}
  </div>;
}
