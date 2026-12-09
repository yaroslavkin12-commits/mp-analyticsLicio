// Итоги P&L по данным /api/finance/pnl — тем же способом, что страница «P&L»
// (pages/PnL.jsx, calc): удержания без артикула — по доле выручки дня, реклама
// без артикула — по доле расхода кабинета, реклама за дни, которые Ozon ещё не
// провёл, — из рекламного кабинета; налог — по дням от оплаты покупателя;
// себестоимость — без самовыкупов.
export const FINANCE_COST_KEYS = ['commission', 'logistics', 'acquiring', 'storage', 'promo', 'other', 'adjustment'];
const B = ['sale', 'return', ...FINANCE_COST_KEYS, 'ads'];
const SEP = ' / ';

export function pnlTotals(data, { tax = 6, shareAt = null, groupOf = null, withDays = false, dailyAds = false } = {}) {
  if (data._operational) {
    const blank=()=>({revenue:0,qty:0,payout:null,profit:null,ozonX:null,ads:null,cost:null,tax:null,...(withDays?{days:data.dates.map(date=>({date,revenue:0,qty:0,payout:null,profit:null,ozonX:null,ads:null,cost:null,tax:null}))}:{})});
    const total=blank(),byGroup={};
    for(const a of data.articles) if(groupOf) byGroup[groupOf(a)] ||= blank();
    for(const [ai,di,bi,rub,qty] of data.rows){
      if(!['sale','return'].includes(data.buckets[bi]))continue;
      const targets=[total];if(groupOf)targets.push(byGroup[groupOf(data.articles[ai])]);
      for(const t of targets){t.revenue+=rub??NaN;t.qty+=qty??NaN;if(withDays){t.days[di].revenue+=rub??NaN;t.days[di].qty+=qty??NaN;}}
    }
    return {total,byGroup};
  }
  const n = data.dates.length;
  const per = data.articles.map(() => null);
  const get = ai => per[ai] || (per[ai] = { b: B.map(() => new Float64Array(n)), qty: new Float64Array(n), ads: new Float64Array(n), self: new Float64Array(n), taxBase: new Float64Array(n) });
  for (const [ai, d, bi, a, q] of data.rows) {
    const x = get(ai), k = data.buckets[bi], j = B.indexOf(k);
    x.b[j < 0 ? B.indexOf('other') : j][d] += a;
    if (k === 'sale') x.qty[d] += Math.abs(q); else if (k === 'return') x.qty[d] -= Math.abs(q);
  }
  for (const [ai, d, v] of data.ads) get(ai).ads[d] += v;
  for (const [ai, d, q] of data.self || []) get(ai).self[d] += q;
  for (const [ai,d,v] of data.taxBase || []) get(ai).taxBase[d] += v;
  for (const [ai,d,value] of data.buyoutPrices || []) {
    const x = get(ai);
    x.buyoutPrice ||= new Float64Array(n);
    x.buyoutPrice[d] += value ?? NaN;
  }
  const iAds = data.buckets.indexOf('ads');
  let lastFin = -1;
  for (const r of data.rows) if (r[2] === iAds && r[3]) lastFin = Math.max(lastFin, r[1]);
  for (const [d, b, a] of data.noSku) if (b === iAds && a) lastFin = Math.max(lastFin, d);
  const netDayAll = new Float64Array(n);
  let adsAll = 0;
  const adDay = Float64Array.from(data.adNoSku || new Array(n).fill(0), Math.abs);
  for (const x of per) if (x) for (let i = 0; i < n; i++) {
    netDayAll[i] += x.b[0][i] + x.b[1][i];
    adsAll += x.ads[i];
    adDay[i] += Math.abs(x.ads[i]);
  }
  // Для поступления за выкуп используем расход дня, когда есть рекламная статистика.
  // Финансовое списание остаётся запасным источником за дни без статистики.
  const useAdStats = i => data.financeSource !== 'wb' && (i > lastFin || (dailyAds && adDay[i] > 0));
  const totalSale = netDayAll.reduce((s, v) => s + v, 0);

  const calc = (items, share, wholeCabinet = false) => {
    const v = {};
    for (const k of B) v[k] = new Float64Array(n);
    const buyoutPrice = data.buyoutPrices ? new Float64Array(n) : null;
    v.qty = new Float64Array(n); v.adsRaw = new Float64Array(n); v.costRaw = new Float64Array(n); v.taxBase = new Float64Array(n);
    for (const ai of items) {
      const x = per[ai]; if (!x) continue;
      const a = data.articles[ai], cp = data.cost[ai];
      const parts = String(a.cat || 'Без категории').split(SEP);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < B.length; j++) v[B[j]][i] += x.b[j][i];
        v.qty[i] += x.qty[i]; v.adsRaw[i] += x.ads[i];
        if (buyoutPrice && x.buyoutPrice) buyoutPrice[i] += x.buyoutPrice[i];
        const sh = shareAt ? (shareAt(a.o, parts, data.dates[i]) ?? 1) : 1;
        v.taxBase[i] += data.taxBase ? x.taxBase[i] : (x.b[0][i] + x.b[1][i]) * sh;
        if (cp) v.costRaw[i] += cp * (x.qty[i] - x.self[i]);
      }
    }
    if (dailyAds || share > 0) {
      const allShares = wholeCabinet || (!dailyAds && share === 1);
      const shD = Array.from({ length: n }, (_, d) => (allShares ? 1 : netDayAll[d] > 0 ? (v.sale[d] + v.return[d]) / netDayAll[d] : share));
      let selAds = 0; for (let i = 0; i < n; i++) selAds += v.adsRaw[i];
      const adSh = allShares ? 1 : adsAll > 0 ? selAds / adsAll : null;
      for (const [d, bi, a] of data.noSku) { const k = data.buckets[bi]; v[B.includes(k) ? k : 'other'][d] += a * (k === 'ads' && adSh !== null ? adSh : shD[d]); }
      (data.adNoSku || []).forEach((a, d) => { v.adsRaw[d] += a * shD[d]; });
    }
    const T = { revenue: 0, ozonX: 0, ads: 0, cost: 0, tax: 0, profit: 0, qty: 0, payout: 0 };
    if (buyoutPrice) T.buyoutPriceRub = 0;
    if (withDays) T.days = [];
    for (let i = 0; i < n; i++) {
      if (data.financeSource === 'wb' && ((dailyAds && (!data.available?.mn || !data.available?.mx)) || data.dates[i] < data.available.mn || data.dates[i] > data.available.mx)) { if(withDays) T.days.push({date:data.dates[i],qty:null,payout:null,revenue:null,profit:null,ozonX:null,ads:null,cost:null,tax:null}); continue; }
      const rev = v.sale[i] + v.return[i];
      const ozX = FINANCE_COST_KEYS.reduce((s, k) => s + v[k][i], 0);
      const ad = useAdStats(i) ? -v.adsRaw[i] : v.ads[i];
      const t = v.taxBase[i] > 0 ? -v.taxBase[i] * tax / 100 : 0;
      T.revenue += rev; T.ozonX += ozX; T.ads += ad; T.cost -= v.costRaw[i]; T.tax += t; T.qty += v.qty[i];
      if (buyoutPrice) T.buyoutPriceRub += buyoutPrice[i];
      T.payout += rev + ozX + ad; T.profit += rev + ozX + ad - v.costRaw[i] + t;
      if (withDays) T.days.push({ date: data.dates[i], ...(buyoutPrice ? {buyoutPriceRub:Number.isFinite(buyoutPrice[i]) ? buyoutPrice[i] : null} : {}), qty: v.qty[i],ozonX:ozX,ads:ad,cost:-v.costRaw[i],tax:t, payout: rev + ozX + ad, revenue: rev, profit: rev + ozX + ad - v.costRaw[i] + t });
    }
    if (buyoutPrice && !Number.isFinite(T.buyoutPriceRub)) T.buyoutPriceRub = null;
    return T;
  };
  const all = per.map((x, i) => (x ? i : -1)).filter(i => i >= 0);
  const out = { total: calc(all, 1, true), byGroup: {} };
  if (groupOf) {
    const g = new Map();
    for (const ai of all) { const k = groupOf(data.articles[ai]); if (!g.has(k)) g.set(k, []); g.get(k).push(ai); }
    for (const [k, items] of g) {
      let s = 0; for (const ai of items) { const x = per[ai]; for (let i = 0; i < n; i++) s += x.b[0][i] + x.b[1][i]; }
      out.byGroup[k] = calc(items, totalSale > 0 ? s / totalSale : 0);
    }
  }
  return out;
}

// Одинаковая база для аналитики продаж и ленты выкупов.
export function buyoutPnlTotals(data, options) {
  return pnlTotals(data, { ...options, dailyAds: true });
}
