import dayjs from 'dayjs';

export const mainMetrics = [
  ['orders', 'Заказы', 'шт.'],
  ['buyouts', 'Выкупы', 'шт.'],
  ['average', 'Среднее поступление', '₽'],
  ['payout', 'Начисления', '₽'],
];
export const secondaryMetrics = [
  ['buyoutRate', 'Процент выкупа', '%'],
  ['margin', 'Маржинальность', '%'],
  ['roi', 'ROI', '%'],
  ['stock', 'В наличии', 'шт.'],
  ['workshop', 'Поступление от цеха', 'шт.'],
];
export const platforms = { all: 'Все кабинеты', ozon: 'Ozon', wb: 'WB' };
const sum = values => values.length && values.every(Number.isFinite) ? values.reduce((total, value) => total + value, 0) : null;
const divide = (value, units) => Number.isFinite(value) && units > 0 ? value / units : null;
const days = (from, to) => Array.from({ length: Math.max(0, dayjs(to).diff(from, 'day') + 1) }, (_, i) => dayjs(from).add(i, 'day').format('YYYY-MM-DD'));
const inRange = (date, range) => Array.isArray(range?.ranges)
  ? range.ranges.some(([from, to]) => from <= date && date <= to)
  : range?.mn && range?.mx && range.mn <= date && date <= range.mx;

export function makeWeeks(month) {
  const first = dayjs(month + '-01');
  const end = first.endOf('month').date();
  return Array.from({ length: Math.ceil(end / 7) }, (_, index) => {
    const start = index * 7 + 1, last = Math.min(end, start + 6);
    return { from: first.date(start).format('YYYY-MM-DD'), to: first.date(last).format('YYYY-MM-DD'), label: start + '–' + last };
  });
}

// Округление накопленного плана сохраняет целое число штук и месячный итог.
function unitsForPeriod(value, dates, monthDays) {
  if (!Number.isFinite(value)) return null;
  const start = dayjs(dates[0]).date() - 1, end = dayjs(dates.at(-1)).date();
  return Math.round(value * end / monthDays) - Math.round(value * start / monthDays);
}

function planned(plan, selection, names, period, monthDays, fullMonth) {
  const known = names.flatMap(name => selection.map(id => plan?.[id]?.[name] || {}));
  const targets = known.filter(row => Object.values(row).some(Number.isFinite));
  const orders = sum(targets.map(row => unitsForPeriod(row.orders, period, monthDays)));
  const buyouts = sum(targets.map(row => unitsForPeriod(row.buyouts, period, monthDays)));
  const payout = sum(targets.map(row => {
    const n = unitsForPeriod(row.buyouts, period, monthDays);
    return n !== null && Number.isFinite(row.average) ? n * row.average : null;
  }));
  const single = names.length === 1 && selection.length === 1 ? known[0] : null;
  return { orders, buyouts, payout, average: single?.average ?? divide(payout, buyouts),
    buyoutRate: single?.buyoutRate ?? (orders > 0 && buyouts !== null ? 100 * buyouts / orders : null),
    margin: single?.margin ?? null, roi: single?.roi ?? null,
    stock: fullMonth ? sum(targets.map(row => row.stock)) : null,
    workshop: fullMonth ? sum(names.filter(name => Number.isFinite(plan?.workshop?.[name]?.plan)).map(name => plan.workshop[name].plan)) : null };
}

function actual(markets, names, orderPeriod, financePeriod, fullMonth, workshop) {
  const ordersReady = orderPeriod.length > 0;
  const financeReady = financePeriod.length > 0;
  const orderRows = markets.flatMap(m => names.flatMap(name => orderPeriod.map(date => m?.rows?.[name]?.[date] || {})));
  const financeRows = markets.flatMap(m => names.flatMap(name => financePeriod.map(date => m?.rows?.[name]?.[date] || {})));
  const financeSum = key => financeReady ? sum(financeRows.map(row => Object.hasOwn(row, key) ? row[key] : 0)) : null;
  const orders = ordersReady ? sum(orderRows.map(row => row.orders ?? 0)) : null;
  const buyouts = financeSum('buyouts');
  const monetary = financeReady && markets.every(m => m.financialPayout);
  const payout = monetary ? financeSum('payout') : null;
  const profit = monetary ? financeSum('profit') : null;
  const costs = monetary ? financeSum('cost') : null;
  const revenue = monetary ? financeSum('revenue') : null;
  const cohorts = fullMonth ? markets.map(m => {
    const found = names.map(name => m?.cohort?.[name]).filter(Boolean);
    return found.length ? found.reduce((out, row) => ({ delivered: out.delivered + row.delivered, cancelled: out.cancelled + row.cancelled }), { delivered: 0, cancelled: 0 }) : null;
  }) : [];
  const delivered = sum(cohorts.map(row => row?.delivered));
  const completed = sum(cohorts.map(row => row ? row.delivered + row.cancelled : null));
  return { orders, buyouts, payout, average: divide(payout, buyouts),
    buyoutRate: divide(delivered === null ? null : 100 * delivered, completed),
    margin: divide(profit === null ? null : 100 * profit, revenue),
    roi: divide(profit === null ? null : 100 * profit, costs),
    stock: fullMonth ? sum(markets.flatMap(m => names.map(name => m?.stock?.[name]))) : null,
    workshop: fullMonth ? sum(names.filter(name => Number.isFinite(workshop?.[name]?.fact)).map(name => workshop[name].fact)) : null };
}

export function buildLicioWeekly(month, categories, plan, data, market) {
  const weeks = makeWeeks(month);
  const selection = market === 'all' ? ['ozon','wb'] : [market];
  const monthDays = dayjs(month + '-01').daysInMonth();
  const markets = selection.map(id => data?.markets?.[id]);
  const orderCoverage = markets.map(m => new Set(m?.orderDays));
  const orderEnd = markets.map(m => m?.orderDays?.reduce((latest, date) => date > latest ? date : latest, '') || '').sort()[0];
  const financeEnd = markets.map(m => m?.finance?.mx || '').sort()[0];
  function makePeriod(names, period, fullMonth = false) {
    const allDays = days(period.from, period.to);
    const complete = allDays.filter(date => data?.to && date <= data.to);
    const orders = complete.filter(date => date <= orderEnd);
    const finance = complete.filter(date => date <= financeEnd);
    const orderPeriod = orders.every(date => orderCoverage.every(set => set.has(date))) ? orders : [];
    const financePeriod = finance.every(date => markets.every(m => inRange(date, m?.finance))) ? finance : [];
    const orderPlan = orderPeriod.length ? planned(plan, selection, names, orderPeriod, monthDays, fullMonth) : {};
    const financePlan = financePeriod.length ? planned(plan, selection, names, financePeriod, monthDays, fullMonth) : {};
    return {
      fact: actual(markets, names, orderPeriod, financePeriod, fullMonth, plan?.workshop),
      plan: planned(plan, selection, names, allDays, monthDays, fullMonth),
      expected: { ...financePlan, orders: orderPlan.orders },
      through: { orders: orderPeriod.at(-1), finance: financePeriod.at(-1) },
    };
  }
  function row(id, name, names) {
    return { id, name, month: makePeriod(names, { from: weeks[0].from, to: weeks.at(-1).to }, true), weeks: weeks.map(w => makePeriod(names, w)) };
  }
  return { weeks, rows: categories.map(name => row(name, name, [name])), total: row('', 'Итого Licio', categories) };
}
