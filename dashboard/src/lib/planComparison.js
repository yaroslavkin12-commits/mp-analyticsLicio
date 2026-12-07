import dayjs from 'dayjs';

export const PLAN_METRICS = [
  { id:'orders', label:'Заказы, шт', spread:1 },
  { id:'orderRub', label:'Заказы, ₽', spread:100 },
  { id:'buyouts', label:'Выкупы, шт', spread:1 },
  { id:'buyoutRub', label:'Выкупы, ₽', spread:100 },
  { id:'spp', label:'СПП, %', numerator:'card', denominator:'seller', weight:'orders' },
  { id:'check', label:'Средний чек заказа, ₽', numerator:'orderRub', denominator:'orders', weight:'orders' },
  { id:'payout', label:'Среднее поступление за выкуп, ₽', numerator:'payout', denominator:'buyouts', weight:'buyouts' },
];
const numbers = new Intl.NumberFormat('ru-RU', { maximumFractionDigits:2 });
export const formatPlanValue = (value, metric, signed = false) => Number.isFinite(value)
  ? (signed && value > 0 ? '+' : '') + numbers.format(value) + (metric.id === 'spp' ? (signed ? ' п.п.' : '%') : '') : '—';
const sum = values => values.length && values.every(Number.isFinite) ? values.reduce((n,v) => n+v,0) : null;

export const moscowDate = () => new Date().toLocaleDateString('sv-SE', { timeZone:'Europe/Moscow' });
export function monthsInRange(from,to) {
  const count = dayjs(to).startOf('month').diff(dayjs(from).startOf('month'),'month') + 1;
  return Array.from({length:Math.min(13,Math.max(0,count))}, (_,i) => dayjs(from).add(i,'month').format('YYYY-MM'));
}
export const cabinetPlanIdentity = shop => ({ bundle:shop.id.replace(/_wb$/,''), market:shop.platform });
export function planIdentity(scope, shops) {
  if (['all','ozon','wb'].includes(scope)) return { bundle:'all', market:scope };
  const shop = shops.find(s => s.id === scope);
  return shop ? cabinetPlanIdentity(shop) : null;
}
export function planShops(scope, shops) {
  return scope === 'all' ? shops : shops.filter(s => s.id === scope || s.platform === scope);
}
export const savedGoal = (report, category, identity) =>
  identity && report?.targets?.[identity.bundle]?.[category]?.[identity.market];

const goalNumber = (goal, field) => field === 'check'
  ? goal?.check ?? (goal?.orders > 0 && Number.isFinite(goal.orderRub) ? goal.orderRub / goal.orders : null)
  : goal?.[field] ?? null;

function apportioned(goal, metric, day) {
  const value = goalNumber(goal, metric.id);
  if (!Number.isFinite(value) || !metric.spread) return value;
  const total = Math.round(value * metric.spread);
  const numberOfDays = dayjs(day).daysInMonth(), d = Number(day.slice(-2));
  return (Math.round(total*d/numberOfDays) - Math.round(total*(d-1)/numberOfDays))/metric.spread;
}

function monthlyTarget(report, metric, category, scope, day) {
  const shops = planShops(scope, report.shops);
  const direct = savedGoal(report, category, planIdentity(scope, shops));
  const explicit = apportioned(direct, metric, day);
  if (Number.isFinite(explicit)) return {value:explicit, weight:goalNumber(direct, metric.weight)};
  const goals = shops.map(shop => savedGoal(report, category, cabinetPlanIdentity(shop)));
  const values = goals.map(goal => apportioned(goal,metric,day));
  if (sum(values) === null) return {value:null,weight:null};
  if (metric.spread) return {value:sum(values),weight:null};
  if (values.length === 1) return {value:values[0],weight:goalNumber(goals[0],metric.weight)};
  const weights = goals.map(goal => goalNumber(goal,metric.weight));
  const weight = sum(weights);
  return {value:weight > 0 ? sum(values.map((value,i) => value*weights[i]))/weight : null,weight};
}

function targetValue(entries, metric) {
  const values = entries.map(e => e.value);
  const total = sum(values);
  if (total === null || metric.spread) return total;
  if (values.every(v => v === values[0])) return values[0];
  const weights = entries.map(e => e.weight);
  const weight = sum(weights);
  return weight > 0 ? sum(entries.map(e => e.value*e.weight)) / weight : null;
}

export function preparePlanComparison(reports, category, scope) {
  const today = moscowDate();
  const byMonth = new Map(reports.map(report => [report.dates[0].slice(0,7), report]));
  const byDay = new Map();
  for (const report of reports) {
    for (const shop of planShops(scope,report.shops)) {
      for (const line of shop.daily) {
        const rows = byDay.get(line.date) || [];
        rows.push(line);
        byDay.set(line.date, rows);
      }
    }
  }
  return (metric, dates) => {
    const targets = days => targetValue(days.map(day => {
      const report = byMonth.get(day.slice(0,7));
      return report ? monthlyTarget(report,metric,category,scope,day) : { value:null };
    }), metric);
    const plan = targets(dates);
    const actual = days => {
      const rows = days.flatMap(day => byDay.get(day) || []);
      const dataField = metric.numerator || metric.id;
      const valid = rows.filter(row => Number.isFinite(row[dataField]) && (!metric.denominator || Number.isFinite(row[metric.denominator])));
      const numerator = sum(valid.map(row => row[dataField]));
      const divisor = metric.denominator ? sum(valid.map(row => row[metric.denominator])) : null;
      const fact = !metric.denominator ? numerator : divisor > 0
        ? metric.id === 'spp' ? (1 - numerator/divisor)*100 : numerator/divisor : null;
      const expected = days.reduce((n,day) => {
        const report = byMonth.get(day.slice(0,7));
        return n + (report ? planShops(scope,report.shops).length : 1);
      },0);
      const covered = metric.id === 'spp' ? rows.filter(row => row.orders === 0 || (
        row.orders > 0 && row.pricedOrders === row.orders && Number.isFinite(row.seller) && Number.isFinite(row.card)
      )).length : valid.length;
      const partial = covered < expected;
      return { fact, partial };
    };
    const past = dates.filter(day => day <= today);
    const closed = past.filter(day => day < today);
    const { fact, partial } = actual(past);
    const finished = closed.length === past.length ? {fact,partial} : actual(closed);
    const elapsedPlan = targets(closed);
    const difference = !finished.partial && Number.isFinite(finished.fact) && Number.isFinite(elapsedPlan) ? finished.fact-elapsedPlan : null;
    return { plan, fact, difference, partial, elapsedPlan };

  };
}
