const dayjs = require('dayjs');
const { query } = require('../db');
const { listCabinets } = require('../config/cabinets');
const version = require('./dataVersion');

const SEP = ' / ';
const normalize = value => String(value ?? '').trim().toLowerCase();
const cache = new Map();
const known = (ranges, date) => ranges.some(([from,to]) => date >= from && date <= to);
const rangesOf = range => range?.from && range?.to ? (range.ranges || [[range.from, range.to]]) : [];
const financeRanges = pnl => pnl && !pnl._operational ? rangesOf({from:pnl.available?.mn,to:pnl.available?.mx,ranges:pnl.available?.ranges}) : [];
const roll = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? a + b : null;

function compactOrders(sales, ranges) {
  const {dates,articles} = sales;
  const observed = dates.map(d => known(ranges,d));
  const rows = sales.rows.filter(r => observed[r[1]] && (r[5] !== 0 || r[6] !== 0))
    .map(r => [r[0],r[1],r[5],r[6]]);
  return {dates,articles,rows};
}

const financeModels = Promise.all([
  import('../../../dashboard/src/lib/pnlCalc.js'),
  import('../../../dashboard/src/lib/buyerShareModel.js'),
  import('../../../dashboard/src/lib/shopsWeekly.js'),
  import('../../../dashboard/src/pages/unitModel.js'),
]);
const ignoreUnavailable = promise => promise.catch(() => null);
const bounds = row => rangesOf(row);
const expense = (row, wb) => [row[7], row[8], wb ? row[14] : 0].every(Number.isFinite)
  ? row[7] + row[8] + (wb ? row[14] : 0) : null;

async function readCabinet(shop, dateFrom, dateTo, mode) {
  if(shop.platform==='ozon'){await require('../collectors/ads/sheetSync').ensureFinTables();await require('./orderArchive').ensureOrderArchive();}
  const full = mode === true;
  const rnp = mode === 'rnp';
  const plan = mode === 'plan' || mode === 'plan-table';
  const discreteOrders = rnp || mode === 'plan-table';
  const withMetrics = full || rnp;
  const withExpenses = withMetrics || plan;
  const params = { cabinet: shop.id, dateFrom, dateTo };
  const costsRead = () => query("SELECT article,cost_price FROM product_costs WHERE cabinet='defly' OR cabinet IS NULL ORDER BY updated_at DESC");
  if (shop.platform === 'wb') {
    const bridge = require('./wbBridge').forCabinet(shop.id);
    const V = require('./wbViews');
    const [base, prefs, finance, ads, costs, latest, stocks] = await Promise.all([
      bridge.read({kinds:withMetrics ? ['catalog','orders','sales','funnel', ...(full ? ['prices'] : [])] : ['catalog','orders','sales'],projection:'metrics'}),
      V.preferences(shop.id),
      ignoreUnavailable(bridge.readFinance({dateFrom,dateTo})),
      withExpenses ? bridge.read({kinds:['ads','campaigns'],from:dateFrom,to:dateTo}) : [],
      full ? costsRead() : [],
      full ? ignoreUnavailable(bridge.readFinance({latest:true})) : null,
      full ? bridge.read({kinds:['stocks']}) : [],
    ]);
    const ds = [...base, ...ads, ...stocks];
    const model = V.build(finance ? [...ds, finance] : ds, prefs, params);
    const sales = model.sales();
    const orderRanges = rangesOf(sales.coverage.orders);
    let pnl = null;
    if (finance || full) {
      try {
        pnl = model.pnl(costs);
        if (plan) pnl = require('./wbActivityPnl').activityPnl(pnl, { keepFinancialCoverage:mode === 'plan-table' });
      } catch (error) { console.warn('[Аналитика площадок] Финансы', shop.id, error.message); }
    }
    const salesRanges = rangesOf(sales.coverage.sales);
    // В ежедневной ленте есть выкупы WB за даты, которых ещё нет в отчёте начислений.
    const operational = mode === 'plan-table' &&
      sales.dates.some(date => known(salesRanges, date) && !known(financeRanges(pnl), date))
      ? model.operationalPnl() : null;
    const coefs = latest ? V.build([...ds, latest], prefs, params).coefs(costs) : null;
    return {sales:compactOrders(sales,orderRanges),rawSales:withMetrics ? sales : null,pnl,orderRanges,coefs,
      adsRanges:rangesOf(sales.coverage.ads),salesRanges,operational,buyerShare:null};
  }
  const finance = require('../routes/finance');
  const [sales,pnl,coverage,adsCoverage,coefs,buyerShare] = await Promise.all([
    require('../routes/sales').loadSales(params, undefined, {ordersOnly:!withMetrics,skipAdvertising:!withMetrics}),
    ignoreUnavailable(finance.loadPnl(params,{buyoutsOnly:!withExpenses || rnp})),
    discreteOrders ? query(`SELECT DISTINCT date::text AS day
      FROM product_analytics_effective_daily WHERE cabinet=$1 AND platform='ozon' AND date BETWEEN $2 AND $3`, [shop.id,dateFrom,dateTo])
      : query(`SELECT MIN(date)::text AS "from", MAX(date)::text AS "to"
      FROM product_analytics_effective_daily WHERE cabinet=$1 AND platform='ozon'`, [shop.id]),
    withMetrics ? query(`SELECT MIN(date)::text AS "from", MAX(date)::text AS "to"
      FROM ad_stats_daily WHERE cabinet=$1 AND platform='ozon'`, [shop.id]) : [],
    full ? ignoreUnavailable(Promise.resolve().then(()=>finance.loadCoefs({cabinet:shop.id}))) : null,
    full ? ignoreUnavailable(Promise.resolve().then(()=>finance.loadBuyerShare(shop.id))) : null,
  ]);
  const orderRanges = discreteOrders ? coverage.map(({day}) => [day,day]) : bounds(coverage[0]);
  return {sales:compactOrders(sales,orderRanges),rawSales:withMetrics ? sales : null,pnl,orderRanges,coefs,
    adsRanges:bounds(adsCoverage[0]),buyerShare};
}

function cachedCabinet(shop, from, to, full) {
  const key = JSON.stringify([shop.id, from, to, full]), now = Date.now(), ver = version.get();
  const hit = cache.get(key);
  if (hit && (!hit.done || (hit.ver === ver && now - hit.at < hit.ttl))) return hit.promise;
  const entry = {at:now,ver,done:false};
  entry.promise = readCabinet(shop, from, to, full).then(source => {
    // Ошибку чтения финансов можно повторить при следующем запросе.
    entry.done = true;
    entry.ttl = source.pnl ? 120000 : 15000;
    return source;
  }).catch(error => {
    if (cache.get(key) === entry) cache.delete(key);
    if (full) console.warn('[Аналитика площадок]', shop.id, error.message);
    throw error;
  });
  cache.delete(key);
  cache.set(key,entry);
  while (cache.size > 48) cache.delete(cache.keys().next().value);
  return entry.promise;
}

function visibleArticles(source, context) {
  const byOffer = new Map();
  for (const art of [...(source.pnl?.articles || []), ...source.sales.articles]) {
    const old = byOffer.get(art.o);
    byOffer.set(art.o, { ...art, n:art.n || old?.n, sku:art.sku || old?.sku, cat:art.cat || old?.cat });
  }
  return [...byOffer.values()].flatMap(art => {
    const rule = context?.allowed.get(String(art.o));
    return context && !rule ? [] : [{o:String(art.o),n:art.n,category:rule?.path || art.cat || '',sku:art.sku || null}];
  });
}

function summarize(source, dates, matches, finRanges = financeRanges(source.pnl)) {
  const {sales,pnl,orderRanges} = source;
  const buckets = dates.map(d => [...Array(2).fill(known(orderRanges,d) ? 0 : null), ...Array(2).fill(known(finRanges,d) ? 0 : null)]);
  const plan = new Map(dates.map((d,i) => [d,i]));
  for (const [ai,di,qty,rub] of sales.rows) {
    if (!matches.has(String(sales.articles[ai]?.o))) continue;
    const v = buckets[plan.get(sales.dates[di])];
    if (v) { v[0] = roll(v[0],qty); v[1] = roll(v[1],rub); }
  }
  for (const [ai,di,bi,rub,qty] of pnl?.rows || []) {
    const type = pnl.buckets[bi];
    if (!['sale','return'].includes(type) || !matches.has(String(pnl.articles[ai]?.o))) continue;
    const v = buckets[plan.get(pnl.dates[di])];
    if (v) {
      v[2] = roll(v[2], Number.isFinite(qty) ? Math.abs(qty) * (type === 'return' ? -1 : 1) : null);
      v[3] = roll(v[3],rub);
    }
  }
  return buckets;
}

const groupNames = path => path.split(SEP).map((_,i,parts) => parts.slice(0,i+1).join(SEP));
const finiteSum = values => values.some(Number.isFinite) ? values.reduce((n,v) => n + (Number.isFinite(v) ? v : 0), 0) : null;

function rich(source, dates, matched, whole, dailyOnly = false) {
  const {rawSales:sales, orderRanges, adsRanges, pnl} = source;
  const paths = new Map(matched.map(a => [a.o,a.category || 'Без категории']));
  const finRanges = pnl?._operational ? rangesOf(sales.coverage?.sales) : financeRanges(pnl);
  const series = () => dates.map(d => [
    ...Array(2).fill(known(orderRanges,d) ? 0 : null),
    ...Array(2).fill(known(finRanges,d) ? 0 : null),
    ...Array(4).fill(known(adsRanges,d) ? 0 : null),
    ...Array(3).fill(funnelByDay.has(d) ? 0 : null),
    ...Array(3).fill(known(finRanges,d) ? 0 : null),
  ]);
  const funnelByDay = new Set(sales.rows.filter(r=>sales._wb ? Number.isFinite(r[2]) : r[2] > 0).map(r=>sales.dates[r[1]]));
  const daily = series(), category = new Map(), articles = new Map();
  const dayIndex = new Map(dates.map((date,i)=>[date,i]));
  for (const art of matched) {
    if (articles.has(art.o)) continue;
    const a = {o:art.o,n:art.n,sku:art.sku,category:paths.get(art.o),stock:null,
      totals: Array(14).fill(null), buckets:dailyOnly ? [] : groupNames(paths.get(art.o)).map(path => {
        if (!category.has(path)) category.set(path, {path,daily:series(),stock:null});
        return category.get(path);
      })};
    articles.set(art.o,a);
  }
  const add = (a,i,d,value) => {
    if (!Number.isFinite(value)) return;
    if (daily[d][i] !== null) daily[d][i] += value;
    for (const g of a.buckets) if (g.daily[d][i] !== null) g.daily[d][i] += value;
    a.totals[i] = (a.totals[i] ?? 0) + value;
  };
  for (const row of sales.rows) {
    const [ai,di] = row, info = sales.articles[ai], a = articles.get(String(info?.o)), d = dayIndex.get(sales.dates[di]);
    if (!a || d === undefined) continue;
    for (const [i,v] of [[0,row[5]],[1,row[6]],[4,expense(row,sales._wb)],[5,row[10]],[6,row[7]],[7,row[8]],[8,row[2]],[9,row[3]],[10,row[4]]]) {
      if (dailyOnly && i === 1 && row[5] > 0 && !Number.isFinite(v)) { daily[d][1] = null; continue; }
      if (daily[d][i] !== null) add(a,i,d,v);
    }
  }
  for (const [ai,di,bi,rub,qty] of pnl?.rows || []) {
    const t = pnl.buckets[bi], a = articles.get(String(pnl.articles[ai]?.o)), d = dayIndex.get(pnl.dates[di]);
    if (!a || d === undefined || !['sale','return'].includes(t) || daily[d][2] === null) continue;
    const netQty = qty == null ? null : Math.abs(qty) * (t === 'return' ? -1 : 1);
    add(a,2,d,netQty); add(a,3,d,rub);
    if (!pnl.buyoutPrices && Number.isFinite(rub) && Number.isFinite(netQty)) {
      add(a,11,d,rub); add(a,12,d,netQty);
    }
  }
  for (const [ai,di,amount,qty] of pnl?.buyoutPrices || []) {
    const a = articles.get(String(pnl.articles[ai]?.o)), d = dayIndex.get(pnl.dates[di]);
    if (!a || d === undefined) continue;
    if (Number.isFinite(amount)) { add(a,11,d,amount); add(a,12,d,qty); }
    else add(a,13,d,Math.abs(qty));
  }
  if (whole) for (const [d,date] of dates.entries()) {
    const extra = sales.unallocated?.byDate?.[date];
    if (Number.isFinite(extra) && daily[d][4] !== null) daily[d][4] += extra;
  }
  if (dailyOnly) return daily;
  for (const art of sales.articles) {
    const a = articles.get(String(art.o));
    if (a && Number.isFinite(art.st)) a.stock = art.st;
  }
  for (const a of articles.values()) if (a.stock !== null) for (const g of a.buckets) g.stock = (g.stock ?? 0) + a.stock;
  return {daily,categories:[...category.values()],articles:[...articles.values()].map(({buckets,...a})=>a),
    stock:finiteSum([...articles.values()].map(a=>a.stock))};
}

async function financial(source, matched, context, cabinet) {
  if (!matched.length) return {actual:null,forecast:null};
  const [{buyoutPnlTotals},{makeShareAt},{prepareShopModel},{unitProfit}] = await financeModels;
  const {pnl,coefs,buyerShare,rawSales:sales,adsRanges,orderRanges} = source;
  const matches = new Set(matched.map(a=>a.o));
  const projection = (path,value) => context && value ? require('./categoryAccess').projection(path,value,context) : value;
  const report = projection('/finance/pnl',pnl);
  const tax = (await require('./taxSettings').getTaxSettings(cabinet)).effectiveRate;
  const share = projection('/finance/buyer-share',buyerShare);
  const shareAt = makeShareAt(share, (report?.articles || []).map(a=>({...a,parts:String(a.cat || 'Без категории').split(SEP)})));
  let actual = null, forecast = null;
  if (report && !report._operational && financeRanges(report).length) {
    const opts = {tax, shareAt};
    const whole = report.articles.every(a => matches.has(String(a.o)));
    const calc = buyoutPnlTotals(report,whole ? opts : {...opts,groupOf:a=>matches.has(String(a.o))?'selected':'other'});
    const selected = whole ? calc.total : calc.byGroup.selected;
    if (selected) {
      const covered = new Set(report.articles.filter((a,i)=>report.cost[i]>0 && matches.has(String(a.o))).map(a=>a.o));
      const roi = covered.size ? buyoutPnlTotals(report,{...opts,groupOf:a=>covered.has(a.o)?'selected':'other'}).byGroup.selected : null;
      actual = { payout:selected.payout,profit:selected.profit,qty:selected.qty,revenue:selected.revenue,
        roiProfit:roi?.profit ?? null,roiCost:roi ? -roi.cost : null,
        days:report.dates.filter(d=>known(financeRanges(report),d)).length };
    }
  }
  const model = prepareShopModel(projection('/finance/coefs',coefs),shareAt);
  if (model.ks && !report?._operational) {
    const out = { payout:0,profit:0,qty:0,revenue:0,roiProfit:0,roiCost:0 };
    const observed = new Set();
    for (const row of sales.rows) {
      const [ai,di] = row, a = sales.articles[ai], d = sales.dates[di], [qty,rub,ads] = [row[5],row[6],expense(row,sales._wb)];
      if (!a || !matches.has(String(a.o)) || !known(orderRanges,d) || !known(adsRanges,d) || ![qty,rub,ads].every(Number.isFinite) || (!qty && !rub && !ads)) continue;
      const k = model.kByOffer.get(a.o);
      if (!k) continue;
      const v = unitProfit(k,{ordQty:qty,ordRub:rub,ads,fbs:model.fbs.get(a.o+'|'+d)},tax);
      observed.add(d);
      out.payout += v.payout;out.profit += v.profit;out.qty += v.expQty;out.revenue += v.expRev;
      if (k.cost > 0) {out.roiProfit += v.profit;out.roiCost += v.cost;}
    }
    if (observed.size) forecast = {...out,days:sales.dates.filter(d=>known(orderRanges,d)&&known(adsRanges,d)).length};
  }
  return {actual,forecast};
}

async function load(params, contexts) {
  const {dateFrom:from,dateTo:to} = params;
  const valid = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && dayjs(d).format('YYYY-MM-DD') === d;
  if (!valid(from) || !valid(to) || from > to || dayjs(to).diff(from,'day') > 365) {
    throw Object.assign(new Error('Выберите период не более 366 дней'), {status:400});
  }
  const text = typeof params.search === 'string' ? normalize(params.search.slice(0,200)) : '';
  const category = typeof params.category === 'string' ? params.category.slice(0,256) : '';
  const dates = Array.from({length:dayjs(to).diff(from,'day')+1}, (_,i) => dayjs(from).add(i,'day').format('YYYY-MM-DD'));
  const full = params.layout === 'full';
  const rnp = params.layout === 'rnp';
  const mode = rnp ? 'rnp' : full;
  const prevFrom = dayjs(from).subtract(dates.length,'day').format('YYYY-MM-DD');
  const prevTo = dayjs(from).subtract(1,'day').format('YYYY-MM-DD');
  const prevDates = dates.map((_,i)=>dayjs(prevFrom).add(i,'day').format('YYYY-MM-DD'));
  const platform = ['ozon','wb'].includes(params.market) ? params.market : null;
  const shops = listCabinets().filter(s => s.family === 'defly' && s.connected && (!platform || s.platform === platform) && (!contexts || contexts[s.id]));
  const sources = [], previous = [];
  for (let i = 0; i < shops.length; i += 3) {
    const batch = shops.slice(i,i+3);
    const current = await Promise.all(batch.map(s => ignoreUnavailable(cachedCabinet(s,from,to,mode))));
    sources.push(...current);
    if (full || rnp) previous.push(...await Promise.all(batch.map(s => ignoreUnavailable(cachedCabinet(s,prevFrom,prevTo,mode)))));
  }
  const articles = sources.map((s,i) => s ? visibleArticles(s,contexts?.[shops[i].id]) : []);
  const oldArticles = rnp ? previous.map((source, i) => source ? visibleArticles(source, contexts?.[shops[i].id]) : []) : [];
  const all = [...articles.flat(), ...oldArticles.flat()];
  const exact = text && all.some(a => normalize(a.o) === text);
  const textMatch = a => !text || (exact ? normalize(a.o) === text : normalize(a.o).includes(text) || normalize(a.n).includes(text));
  const categoryMatch = a => !category || a.category === category || a.category.startsWith(category + SEP);
  const selected = articles.map(list => new Set(list.filter(a => textMatch(a) && categoryMatch(a)).map(a => a.o)));
  const options = [...new Map(all.filter(a => text && (normalize(a.o).includes(text) || normalize(a.n).includes(text)))
    .map(a => [normalize(a.o), {o:a.o,n:a.n}])).values()].slice(0,40);
  const categories = [...new Set(all.flatMap(a => {
    const parts = a.category.split(SEP).filter(Boolean);
    return parts.map((_,i) => parts.slice(0,i+1).join(SEP));
  }))];
  const views = await Promise.all(shops.map(async ({id,label,platform},i) => {
    const source = sources[i], past = previous[i], base = {id,label,platform,matched:selected[i].size > 0};
    if (rnp) {
      const shown = articles[i].filter(a => selected[i].has(a.o));
      const old = oldArticles[i].filter(a => textMatch(a) && categoryMatch(a));
      const whole = !contexts && !text && !category;
      return { ...base, matched: !!(shown.length || old.length),
        daily: source ? rich(source, dates, shown, whole, true) : null,
        previous: past ? rich(past, prevDates, old, whole, true) : null,
      };
    }
    if (!source || !full) return {...base,daily:source ? summarize(source,dates,selected[i]) : null};
    const shown = articles[i].filter(a=>selected[i].has(a.o));
    const whole = !contexts && !text && !category;
    const current = rich(source,dates,shown,whole), before = past ? rich(past,prevDates,shown,whole) : null;
    const [fin, priorFin] = await Promise.all([
      ignoreUnavailable(financial(source,shown,contexts?.[id],id)),
      past ? ignoreUnavailable(financial(past,shown,contexts?.[id],id)) : null,
    ]);
    return {...base,...current,previous:before?.daily || null, previousCategories:before?.categories.map(({path,daily})=>({path,daily})) || [],previousArticles:before?.articles.map(({o,totals})=>({o,totals})) || [],fin,priorFin};
  }));
  return {dates,options,categories,matched:views.some(shop => shop.matched),_categoryFiltered:!!contexts,shops:views};
}
// Поступление на счёт рассчитывается так же, как в аналитике продаж.
async function planFacts(shops, dates, path, contexts, { detailed = false } = {}) {
  if (!dates.length) return { shops: [], categories: [] };
  const [from, to] = [dates[0], dates.at(-1)];
  const [{ buyoutPnlTotals }] = await financeModels;
  const categories = new Set();
  const read = async shop => {
    const [source, snapshots] = await Promise.all([
      ignoreUnavailable(cachedCabinet(shop, from, to, detailed ? 'plan-table' : 'plan')),
      detailed ? query(`SELECT offer_id, date::text AS day, seller, card FROM price_daily
        WHERE cabinet = $1 AND date BETWEEN $2 AND $3 AND seller > 0 AND card > 0`, [shop.id, from, to]).catch(() => []) : [],
    ]);
    const base = { id: shop.id, label: shop.label, platform: shop.platform };
    if (!source) return { ...base, daily: dates.map(date => ({ date, orders: null, buyouts: null, payout: null })), byPath: {} };
    const ctx = contexts?.[shop.id];
    const visible = visibleArticles(source, ctx);
    for (const a of visible) for (const p of groupNames(a.category).filter(Boolean)) categories.add(p);
    const matches = new Map(visible.filter(a => !path || a.category === path || a.category.startsWith(path + SEP)).map(a => [a.o, a.category]));
    const pnl = ctx && source.pnl ? require('./categoryAccess').projection('/finance/pnl', source.pnl, ctx) : source.pnl;
    const ranges = financeRanges(pnl);
    const opts = { tax: 0, withDays: true };
    const prices = new Map(snapshots.map(p => [JSON.stringify([p.offer_id,p.day]), p]));
    const build = (offers, finance) => {
      const pairs = new Map();
      if (prices.size) for (const [ai,di,qty] of source.sales.rows) {
        const offer = source.sales.articles[ai]?.o, date = source.sales.dates[di];
        if (!offers.has(String(offer)) || !(qty > 0)) continue;
        const snapshot = prices.get(JSON.stringify([offer,date]));
        if (!snapshot) continue;
        const day = pairs.get(date) || { seller:0, card:0, pricedOrders:0 };
        day.seller += Number(snapshot.seller) * qty;
        day.card += Number(snapshot.card) * qty;
        day.pricedOrders += qty;
        pairs.set(date, day);
      }
      const operational = source.operational;
      const stats = summarize({ ...source, pnl:operational }, dates, offers, operational ? source.salesRanges : []);
      const financeDays = new Map((finance?.days || []).map(d => [d.date, d]));
      return dates.map((date, i) => {
        const f = financeDays.get(date), covered = known(ranges, date);
        const [orders, orderRub, dailyBuyouts, dailyBuyoutRub] = stats[i];
        return { date, orders, buyouts: covered ? (f ? f.qty : 0) : dailyBuyouts, payout: covered ? (f ? f.payout : 0) : null,
          ...(detailed ? { orderRub, buyoutRub:covered ? (f ? f.revenue : 0) : dailyBuyoutRub, ...pairs.get(date) } : {}),
        };
      });
    };
    const whole = pnl?.articles.every(a => matches.has(a.o));
    const report = ranges.length && matches.size ? buyoutPnlTotals(pnl,
      whole ? opts : { ...opts, groupOf: a => matches.has(a.o) ? 'selected' : 'other' }) : null;
    const daily = build(new Set(matches.keys()), whole ? report?.total : report?.byGroup.selected);
    const byPath = Object.create(null);
    const depth = path ? path.split(SEP).length : 0;
    for (const level of detailed ? [] : [depth + 1, depth + 2]) {
      const branch = o => {
        const parts = matches.get(o)?.split(SEP);
        return parts?.length >= level ? parts.slice(0,level).join(SEP) : '';
      };
      const groups = new Map();
      for (const offer of matches.keys()) {
        const name = branch(offer);
        if (!name) continue;
        if (!groups.has(name)) groups.set(name, new Set());
        groups.get(name).add(offer);
      }
      const totals = ranges.length && groups.size ? buyoutPnlTotals(pnl, { ...opts, groupOf: a => branch(a.o) }) : null;
      for (const [name, offers] of groups) byPath[name] = build(offers, totals?.byGroup[name]);
    }
    return { ...base, daily, byPath };
  };
  const views = [];
  for (let i = 0; i < shops.length; i += 2) views.push(...await Promise.all(shops.slice(i,i+2).map(read)));
  return { shops: views, categories: [...categories].sort((a,b) => a.localeCompare(b,'ru')) };
}
// Три завершённых месяца перед месяцем плана. Веса считаются по тому же ассортименту и заказам.
async function planHistory(shops, month, category, contexts) {
  const currentMonth = new Date().toLocaleDateString('sv-SE', { timeZone:'Europe/Moscow' }).slice(0,7);
  const start = dayjs((month < currentMonth ? month : currentMonth) + '-01');
  const from = start.subtract(3, 'month').format('YYYY-MM-DD');
  const to = start.subtract(1, 'day').format('YYYY-MM-DD');
  const result = {};
  async function read(shop) {
    const source = await ignoreUnavailable(cachedCabinet(shop,from,to,'weights'));
    if (!source) return;
    const matches = new Set(visibleArticles(source,contexts?.[shop.id]).filter(a =>
      !category || a.category === category || a.category.startsWith(category + SEP)).map(a => a.o));
    const buckets = Object.fromEntries([1,2,3].map(offset => [
      start.subtract(offset,'month').format('YYYY-MM'), {orders:0,orderRub:0,buyouts:0,buyoutRub:0},
    ]));
    for (const [ai,di,qty,rub] of source.sales.rows) {
      if (!matches.has(String(source.sales.articles[ai]?.o))) continue;
      const bucket = buckets[source.sales.dates[di]?.slice(0,7)];
      if (!bucket) continue;
      if (Number.isFinite(qty)) bucket.orders += qty;
      if (Number.isFinite(rub)) bucket.orderRub += rub;
    }
    const pnl = source.pnl;
    for (const [ai,di,bi,rub,qty] of pnl?.rows || []) {
      if (!matches.has(String(pnl.articles[ai]?.o))) continue;
      const bucket = buckets[pnl.dates[di]?.slice(0,7)], type = pnl.buckets[bi];
      if (!bucket || !['sale','return'].includes(type)) continue;
      if (Number.isFinite(qty)) bucket.buyouts += Math.abs(qty) * (type === 'return' ? -1 : 1);
      if (Number.isFinite(rub)) bucket.buyoutRub += rub;
    }
    result[shop.id] = buckets;
  }
  for (let i=0;i<shops.length;i+=3) await Promise.all(shops.slice(i,i+3).map(read));
  return result;
}

module.exports = { load, planFacts, planHistory };
