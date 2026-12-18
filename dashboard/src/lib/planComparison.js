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
const sumConfigured = values => sum(values.filter(Number.isFinite));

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

function historicalWeight(report, shops, metric, months) {
  return shops.reduce((total, shop) => {
    const rows = Object.entries(report.history?.[shop.id] || {}).sort(([a],[b]) => b.localeCompare(a)).slice(0,months);
    const weighted = field => rows.reduce((n,[,row],i) => n + Math.max(0,row[field] || 0)*(months-i),0);
    return total + (weighted(metric) || (metric.startsWith('buyout') ? weighted('orders') : 0));
  },0);
}

function shares(weights, ids) {
  const values = ids.map(id => Math.max(0,weights[id] || 0));
  const sumWeights = values.reduce((n,v) => n+v,0);
  return Object.fromEntries(ids.map((id,i) => [id,sumWeights ? values[i]/sumWeights : 1/ids.length]));
}

function withOverrides(ids, manual, history) {
  const fixed = ids.filter(id => Number.isFinite(manual[id]));
  const open = ids.filter(id => !fixed.includes(id));
  const total = fixed.reduce((n,id) => n + manual[id],0);
  if (!open.length || total >= 100) return shares(manual,ids);
  const automatic = shares(history,open);
  return Object.fromEntries(ids.map(id => [id,manual[id] != null ? manual[id]/100 : automatic[id]*(100-total)/100]));
}

function splitTarget(total, rows, precision) {
  const out = Object.fromEntries(rows.map(row => [row.id, Number.isFinite(row.value) ? row.value : null]));
  if (!Number.isFinite(total)) return {out, conflict:false};
  const fixed = rows.reduce((n,row) => n + Math.round((row.value ?? row.minimum ?? 0)*precision),0);
  const remaining = Math.round(total*precision) - fixed;
  const open = rows.filter(row => row.value == null);
  const fractions = shares(Object.fromEntries(open.map(row => [row.id,row.weight])),open.map(row => row.id));
  const pieces = open.map(row => {
    const ideal = Math.max(0,remaining)*fractions[row.id];
    return {row,integer:Math.floor(ideal),rest:ideal-Math.floor(ideal)};
  }).sort((a,b) => b.rest-a.rest);
  const leftover = Math.max(0,remaining) - pieces.reduce((n,p) => n+p.integer,0);
  pieces.forEach(({row,integer},i) => {out[row.id] = (Math.round((row.minimum || 0)*precision) + integer + Number(i < leftover))/precision;});
  return {out, conflict:remaining < 0 || (!open.length && remaining !== 0)};
}

export function allocatePlan(report, category) {
  const shops = report.cabinetOptions || report.shops;
  const marketIds = ['ozon','wb'].filter(market => shops.some(shop => shop.platform === market));
  const direct = (id, metric) => goalNumber(savedGoal(report,category,planIdentity(id,shops)),metric);
  const root = savedGoal(report,category,{bundle:'all',market:'all'})?.allocation;
  const result = {}, allocationShares = {};
  let conflicts = 0;
  for (const metric of PLAN_METRICS) {
    const id = metric.id;
    const checkOf = scope => id === 'check' && result.orders?.[scope] > 0 && Number.isFinite(result.orderRub?.[scope])
      ? result.orderRub[scope] / result.orders[scope] : null;
    const options = market => savedGoal(report,category,{bundle:'all',market})?.allocation;
    const marketShares = withOverrides(marketIds,root?.weights || {},
      Object.fromEntries(marketIds.map(m => [m,historicalWeight(report,planShops(m,shops),id,root?.months || 3)])));
    const storeShares = Object.assign({},...marketIds.map(m => {
      const members = planShops(m,shops);
      return withOverrides(members.map(s => s.id),{...root?.weights,...options(m)?.weights},
        Object.fromEntries(members.map(s => [s.id,historicalWeight(report,[s],id,options(m)?.months || root?.months || 3)])));
    }));
    allocationShares[id] = {...marketShares,...storeShares};
    const marketTarget = m => root?.quantities?.[id]?.[m] ?? direct(m,id);
    const storeTarget = shop => options(shop.platform)?.quantities?.[id]?.[shop.id]
      ?? root?.quantities?.[id]?.[shop.id] ?? direct(shop.id,id);
    const fixedShops = m => planShops(m,shops).map(storeTarget);
    if (metric.spread) {
      const explicitAll = direct('all',id);
      const {out:markets,conflict} = splitTarget(explicitAll,marketIds.map(m => ({
        id:m,value:marketTarget(m) ?? (fixedShops(m).every(Number.isFinite) ? sum(fixedShops(m)) : null),
        minimum:fixedShops(m).reduce((n,v) => n+(v ?? 0),0),weight:marketShares[m],
      })),metric.spread);
      conflicts += Number(conflict);
      const values = {};
      for (const m of marketIds) {
        const rows = planShops(m,shops).map(s => ({id:s.id,value:storeTarget(s),weight:storeShares[s.id]}));
        const part = splitTarget(markets[m],rows,metric.spread);
        conflicts += Number(part.conflict);
        Object.assign(values,part.out);
        values[m] = markets[m] ?? sumConfigured(Object.values(part.out));
      }
      values.all = explicitAll ?? sumConfigured(marketIds.map(m => values[m]));
      result[id] = values;
    } else {
      const all = direct('all',id) ?? checkOf('all');
      const leaves = Object.fromEntries(shops.map(s => [s.id,direct(s.id,id) ?? direct(s.platform,id) ?? all ?? checkOf(s.id)]));
      const weighted = members => {
        if (members.length === 1) return leaves[members[0].id];
        const values = members.map(s => leaves[s.id]);
        if (values.every(v => Number.isFinite(v) && v === values[0])) return values[0];
        const weights = members.map(s => result[metric.weight]?.[s.id]);
        const total = sum(weights);
        return total > 0 && values.every(Number.isFinite) ? sum(values.map((v,i) => v*weights[i]))/total : null;
      };
      result[id] = {...leaves,...Object.fromEntries(marketIds.map(m => [m,direct(m,id) ?? all ?? checkOf(m) ?? weighted(planShops(m,shops))])),
        all:all ?? weighted(shops)};
    }
  }
  return { result, shares:allocationShares, conflicts };
}

function monthlyTarget(report, metric, scope, day, allocation) {
  const value = allocation.result[metric.id][scope];
  const weight = allocation.result[metric.weight]?.[scope];
  const shops = planShops(scope, report.cabinetOptions || report.shops);
  if (metric.spread && ['all','ozon','wb'].includes(scope)) {
    const children = shops.map(shop => allocation.result[metric.id][shop.id]);
    // Сумма дневных целей совпадает с магазинами, если месячная цель полностью распределена.
    if (Number.isFinite(value) && Math.abs((sumConfigured(children) ?? -1)-value)<0.001) {
      return {value:sumConfigured(children.map(target => apportioned({[metric.id]:target},metric,day))),weight:null};
    }
  }
  return {value:apportioned({[metric.id]:value},metric,day),weight};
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
  const allocations = new Map(reports.map(report => [report,allocatePlan(report,category)]));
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
    const targetEntries = days => days.map(day => {
      const report = byMonth.get(day.slice(0,7));
      return report ? monthlyTarget(report,metric,scope,day,allocations.get(report)) : { value:null };
    });
    const targets = days => targetValue(targetEntries(days), metric);
    const targetWeight = days => sum(targetEntries(days).map(entry => entry.weight));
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
      return { fact, partial, weight: divisor, numerator };
    };
    const past = dates.filter(day => day <= today);
    const closed = past.filter(day => day < today);
    const { fact, partial, weight: factWeight, numerator: factNumerator } = actual(past);
    const finished = closed.length === past.length ? {fact,partial,weight:factWeight,numerator:factNumerator} : actual(closed);
    const elapsedPlan = targets(closed);
    const difference = !finished.partial && Number.isFinite(finished.fact) && Number.isFinite(elapsedPlan) ? finished.fact-elapsedPlan : null;
    return { plan, fact, difference, partial, elapsedPlan, planWeight:targetWeight(dates), elapsedWeight:targetWeight(closed),
      factWeight, factNumerator, closedFact:finished.fact, closedWeight:finished.weight, closedNumerator:finished.numerator, closedPartial:finished.partial };

  };
}

// Направление состоит из непересекающихся категорий. Суммы складываются,
// средние взвешиваются по тем же основаниям, что и отдельные категории.
export function combinePlanComparisons(comparisons) {
  return (metric, dates) => {
    const rows = comparisons.map(compare => compare(metric, dates));
    const combine = (value, weight) => {
      if (metric.spread) return sum(rows.map(row => row[value]));
      if (!rows.length) return null;
      if (rows.every(row => Number.isFinite(row[value]) && row[value] === rows[0][value])) return rows[0][value];
      const active = rows.filter(row => row[weight] !== 0);
      if (active.some(row => !Number.isFinite(row[value]) || !Number.isFinite(row[weight]))) return null;
      const total = sum(active.map(row => row[weight]));
      return total > 0 ? sum(active.map(row => row[value] * row[weight])) / total : null;
    };
    const actual = (value, numerator, denominator) => {
      if (metric.spread) return sumConfigured(rows.map(row => row[value]));
      const total = sumConfigured(rows.map(row => row[numerator]));
      const divisor = sumConfigured(rows.map(row => row[denominator]));
      return Number.isFinite(total) && divisor > 0 ? metric.id === 'spp' ? (1-total/divisor)*100 : total/divisor : null;
    };
    const plan = combine('plan','planWeight'), fact = actual('fact','factNumerator','factWeight');
    const elapsedPlan = combine('elapsedPlan','elapsedWeight'), closedFact = actual('closedFact','closedNumerator','closedWeight');
    const partial = rows.some(row => row.partial), closedPartial = rows.some(row => row.closedPartial);
    const difference = !closedPartial && Number.isFinite(closedFact) && Number.isFinite(elapsedPlan) ? closedFact - elapsedPlan : null;
    return { plan, fact, elapsedPlan, difference, partial, closedFact, closedPartial };
  };
}
