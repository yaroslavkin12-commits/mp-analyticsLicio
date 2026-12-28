const dayjs = require('dayjs');
const { query } = require('../db');
const { ORDER, autoPath } = require('./categories');
const { loadSales } = require('../routes/sales');
const { loadPnl } = require('../routes/finance');
const { getTaxSettings } = require('./taxSettings');

const categories = [...ORDER.licio];
const category = article => {
  const name = article?.cat?.split(' / ')[0];
  return categories.includes(name) ? name : autoPath('licio', article?.n, article?.o)[0];
};
const covered = ({ mn, mx } = {}, date) => Boolean(mn && mx && mn <= date && date <= mx);
const entries = () => Object.fromEntries(categories.map(name => [name, {}]));
const day = (rows, name, date) => rows[name][date] ||= {};
const add = (row, key, value) => { if (Number.isFinite(value)) row[key] = (row[key] ?? 0) + value; };

function addOrders(rows, sales) {
  for (const [article, dateIndex, , , , quantity] of sales.rows) {
    if (Number.isFinite(quantity)) add(day(rows, category(sales.articles[article]), sales.dates[dateIndex]), 'orders', quantity);
  }
}

async function addFinance(rows, pnl, tax) {
  const { pnlTotals } = await import('../../../dashboard/src/lib/pnlCalc.js');
  const { byGroup } = pnlTotals(pnl, { tax, groupOf: category, withDays: true });
  const missingCost = new Set(pnl.rows
    .filter(([article, , bucket, , quantity]) => quantity && ['sale', 'return'].includes(pnl.buckets[bucket]) && !(Number(pnl.cost[article]) > 0))
    .map(([article, dateIndex]) => category(pnl.articles[article]) + '|' + pnl.dates[dateIndex]));
  for (const [name, group] of Object.entries(byGroup)) {
    for (const d of group.days) {
      if (!covered(pnl.available || {}, d.date)) continue;
      const row = day(rows, name, d.date);
      row.buyouts = d.qty;
      row.payout = d.payout;
      row.revenue = d.revenue;
      if (!missingCost.has(name + '|' + d.date)) {
        row.profit = d.profit;
        row.cost = Number.isFinite(d.cost) ? -d.cost : null;
      } else {
        row.profit = null;
        row.cost = null;
      }
    }
  }
}

async function ozon(from, to) {
  const rows = entries();
  const options = { cabinet: 'licio', dateFrom: from, dateTo: to };
  const [sales, pnl, tax, orderDays, outcomes, stocks] = await Promise.all([
    loadSales(options, null, { ordersOnly: true }),
    loadPnl(options),
    getTaxSettings('licio'),
    query("SELECT DISTINCT date::text AS date FROM product_analytics_daily WHERE cabinet='licio' AND platform='ozon' AND date BETWEEN $1 AND $2", [from, to]),
    query("SELECT offer_id, SUM(delivered) AS delivered, SUM(cancelled) AS cancelled FROM buyout_daily WHERE cabinet='licio' AND date BETWEEN $1 AND $2 GROUP BY offer_id", [from, to]).catch(() => []),
    query(`SELECT offer_id, SUM(GREATEST(0, fbo_present - COALESCE(fbo_reserved,0)) +
      GREATEST(0, fbs_present - COALESCE(fbs_reserved,0))) AS quantity, MAX(snapshot_date)::text AS date
      FROM ad_product_stocks WHERE cabinet='licio' AND platform='ozon' AND snapshot_date =
      (SELECT MAX(snapshot_date) FROM ad_product_stocks WHERE cabinet='licio' AND platform='ozon') GROUP BY offer_id`).catch(() => [])
  ]);
  addOrders(rows, sales);
  await addFinance(rows, pnl, tax.effectiveRate);
  const articles = new Map([...pnl.articles, ...sales.articles].map(a => [a.o, a]));
  const stock = sumCurrentStock(stocks, r => category(articles.get(r.offer_id)));
  const cohort = sumOutcomes(outcomes.map(r => [category(articles.get(r.offer_id)), Number(r.delivered), Number(r.cancelled)]));
  return { rows, stock, cohort, stockDate: stocks[0]?.date, orderDays: orderDays.map(r => r.date), finance: pnl.available || {}, financialPayout: true };
}

function sumOutcomes(outcomes) {
  const result = {};
  for (const [name, delivered, cancelled] of outcomes) {
    const row = result[name] ||= { delivered: 0, cancelled: 0 };
    row.delivered += delivered;
    row.cancelled += cancelled;
  }
  return result;
}

function sumCurrentStock(stocks, nameOf) {
  if (!stocks.length) return null;
  const stock = Object.fromEntries(categories.map(name => [name, 0]));
  for (const row of stocks) stock[nameOf(row)] += Number(row.quantity);
  return stock;
}

async function wb(from, to) {
  const source = require('./wbBridge').forCabinet('licio_wb');
  const views = require('./wbViews');
  const [datasets, finance, prefs, tax, costs] = await Promise.all([
    source.read({ kinds: ['catalog', 'orders', 'sales', 'stocks', 'ads'], from, to, projection: 'metrics' }),
    source.readFinance({ dateFrom: from, dateTo: to }),
    views.preferences('licio_wb'),
    getTaxSettings('licio_wb'),
    query("SELECT article, cost_price FROM product_costs WHERE cabinet='licio_wb'")
  ]);
  if (finance) datasets.push(finance);
  const model = views.build(datasets, prefs, { dateFrom: from, dateTo: to }, { categoryCabinet: 'licio' });
  const rows = entries();
  addOrders(rows, model.sales());
  const pnl = model.pnl(costs);
  await addFinance(rows, pnl, tax.effectiveRate);
  const stocks = model.stocks();
  const stock = sumCurrentStock(stocks.stock.map(([article, fbo, , fbs]) => ({ article, quantity: fbo + fbs })), r => category(stocks.articles[r.article]));
  const orderDays = new Set(model.dates.filter(date => model.covered('orders', date)));
  const liveSource = orderDays.size === model.dates.length ? false : await addRecentWbOrders(rows, orderDays, from, to);
  const outcomes = datasets.some(d => d.kind === 'sales') ? model.buyout() : null;
  const cohort = sumOutcomes((outcomes?.rows || []).map(([article, , , delivered, cancelled]) => [category(outcomes.articles[article]), delivered, cancelled]));
  return { rows, stock, cohort, stockDate: stocks.stockDate || null, orderDays: [...orderDays], finance: { ...pnl.available, ranges: finance?.meta?.ranges }, financialPayout: !pnl._operational, liveSource };
}

// Та же лента заказов, что используется в разделе складов Licio.
async function addRecentWbOrders(rows, orderDays, from, to) {
  const { memo, feed, stamp, cards } = require('../licioStock/source');
  const received = dayjs(stamp(new Date()).slice(0, 10));
  const first = received.subtract(29, 'day').format('YYYY-MM-DD');
  if (to < first) return false;
  try {
    const [snapshot, catalog] = await Promise.all([
      memo('feed', Math.max(65000, Number(process.env.LICIO_FEED_INTERVAL_MS) || 90000), feed),
      memo('bc', 900000, cards).catch(() => [])
    ]);
    if (!snapshot.at) return false;
    const known = new Map(catalog.map(card => [card.ch, card]));
    const begin = dayjs(snapshot.at.slice(0, 10)).subtract(29, 'day').format('YYYY-MM-DD');
    const end = dayjs(snapshot.at.slice(0, 10)).subtract(1, 'day').format('YYYY-MM-DD');
    const days = new Set();
    for (let d = dayjs(begin > from ? begin : from); d.format('YYYY-MM-DD') <= to && d.format('YYYY-MM-DD') <= end; d = d.add(1, 'day')) {
      const date = d.format('YYYY-MM-DD');
      if (!orderDays.has(date)) days.add(date);
    }
    const seen = new Set();
    for (const order of snapshot.items) {
      if (!order.srid || seen.has(order.srid) || !order.createdAt || ['Отменён','Отмена','cancel','cancelled'].includes(order.status)) continue;
      const date = stamp(order.createdAt).slice(0, 10);
      if (!days.has(date)) continue;
      seen.add(order.srid);
      const card = known.get(String(order.chrtId));
      add(day(rows, category({ n: card?.name, o: card?.wb }), date), 'orders', 1);
    }
    for (const date of days) orderDays.add(date);
    return days.size > 0;
  } catch {
    return false;
  }
}

module.exports = { categories, covered, ozon, wb };
