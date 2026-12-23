const { OV_SQL, overrideArgs } = require('../lib/categories');
const { familyOf } = require('../config/cabinets');
const express = require('express');
const router = express.Router();
const dayjs = require('dayjs');
const { query } = require('../db');
const { autoPath, carBrand, ORDER } = require('../lib/categories');
const { districtOf, districtOfCity, DISTRICT_ORDER } = require('../lib/regions');

// ─────────────────────────────────────────────────────────────────────────
// «Аналитика продаж» — все артикулы кабинета по дням, с категориями.
// Данные те же, что у вкладки «Реклама» (собираются Google-скриптом в
// таблицу, оттуда в базу): воронка и заказы по товару, остатки, расход на
// рекламу. Отдаём компактно (массивы вместо объектов, только непустые дни),
// а суммирование по категориям, маркам и фильтрам делает страница — так
// любые срезы считаются мгновенно, без новых запросов.
//
// «Себестоимость» — единая себестоимость по нашему артикулу (одна на WB и
// Ozon), таблица product_costs.
// ─────────────────────────────────────────────────────────────────────────

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS product_category_override (
        cabinet VARCHAR(32) NOT NULL, offer_id VARCHAR(128) NOT NULL, path VARCHAR(256) NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (cabinet, offer_id))`);
      await query(`ALTER TABLE product_costs ADD COLUMN IF NOT EXISTS cabinet VARCHAR(32)`);
      await require('../collectors/ads/sheetSync').ensureFinTables();
      await require('../lib/orderArchive').ensureOrderArchive();
    })().catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function period(q) {
  let from, to;
  if (q.dateFrom && q.dateTo) {
    from = dayjs(q.dateFrom).format('YYYY-MM-DD');
    to = dayjs(q.dateTo).format('YYYY-MM-DD');
    if (dayjs(to).isBefore(from)) [from, to] = [to, from];
    const maxDays = q.cabinet === 'licio' ? 92 : 365;
    if (dayjs(to).diff(from, 'day') > maxDays) from = dayjs(to).subtract(maxDays, 'day').format('YYYY-MM-DD');
  } else {
    to = dayjs().format('YYYY-MM-DD');
    from = dayjs().subtract(29, 'day').format('YYYY-MM-DD');
  }
  return { from, to };
}

const num = v => Number(v) || 0;
const r2 = v => Math.round(v * 100) / 100;

// Расход на рекламу по артикулу и дню — та же логика, что на вкладке
// «Реклама»: точный расход по товарам (отчёт по кампаниям), «оплата за
// заказ» — по дню заказа, остальное — по привязке кампании к артикулу
// (мультитоварная РК делится поровну). Что не привязалось ни к одному
// артикулу — отдельной суммой «не распределено».
function allocateAds({ from, to, campaigns, campaignSkuRows, offerBySku, adRows, skuStatRows, cpoRows }) {
  const out = new Map(); // offer|date -> {cpc, cpo, clicks, adOrders, adRevenue}
  const unallocated = new Map(); // date -> spend
  const add = (offer, date, k, v) => {
    if (!v) return;
    const key = `${offer}|${date}`;
    const cur = out.get(key) || { cpc: 0, cpo: 0, clicks: 0, adOrders: 0, adRevenue: 0, adViews: 0 };
    cur[k] += v;
    out.set(key, cur);
  };
  const lost = (date, v) => { if (v) unallocated.set(date, (unallocated.get(date) || 0) + v); };

  const campById = new Map(campaigns.map(c => [String(c.campaign_id), c]));
  const campOffers = new Map();
  for (const r of campaignSkuRows) {
    const o = offerBySku.get(String(r.sku));
    if (!o) continue;
    const id = String(r.campaign_id);
    if (!campOffers.has(id)) campOffers.set(id, new Set());
    campOffers.get(id).add(o);
  }

  // Точные данные по товарам за (кампания, день).
  const covered = new Set();
  for (const r of skuStatRows) {
    const ck = `${r.campaign_id}|${r.date}`;
    covered.add(ck);
    const o = offerBySku.get(String(r.sku));
    if (!o) { lost(r.date, num(r.expense)); continue; }
    add(o, r.date, 'cpc', num(r.expense));
    add(o, r.date, 'clicks', num(r.clicks));
    add(o, r.date, 'adViews', num(r.views));
    add(o, r.date, 'adOrders', num(r.orders));
    add(o, r.date, 'adRevenue', num(r.sales));
  }

  // «Оплата за заказ» — по дню заказа; дни списания, покрытые отчётом.
  // Покрытие отчётом — отдельно для «выбранных товаров» ('') и «всех товаров» ('all').
  const cpoSpan = {};
  for (const r of cpoRows) {
    const sp = cpoSpan[r.kind || ''] || (cpoSpan[r.kind || ''] = [r.date, r.date]);
    if (r.date < sp[0]) sp[0] = r.date;
    if (r.date > sp[1]) sp[1] = r.date;
    const day = r.order_date || r.date;
    if (day < from || day > to) continue;
    const o = offerBySku.get(String(r.promoted_sku || r.sku)) || offerBySku.get(String(r.sku));
    if (!o) { lost(day, num(r.expense)); continue; }
    add(o, day, 'cpo', num(r.expense));
    add(o, day, 'adOrders', num(r.quantity) || 1);
    add(o, day, 'adRevenue', num(r.cost));
  }
  const cpoCovers = (d, kind) => { const sp = cpoSpan[kind || '']; return !!sp && d >= sp[0] && d <= sp[1]; };

  for (const r of adRows) {
    const spend = num(r.spend);
    if (!spend && !num(r.clicks)) continue;
    const id = String(r.campaign_id);
    const c = campById.get(id);
    const isCpo = String(c?.payment_type || '').toUpperCase() === 'CPO';
    if (isCpo && cpoCovers(r.date, String(c?.adv_object_type || '').toUpperCase() === 'ALL_SKU_PROMO' ? 'all' : '')) continue;
    if (covered.has(`${id}|${r.date}`)) continue;
    const targets = campOffers.has(id) ? [...campOffers.get(id)] : (c?.matched_offer_id ? [c.matched_offer_id] : []);
    if (!targets.length) { lost(r.date, spend); continue; }
    const k = targets.length;
    for (const o of targets) {
      add(o, r.date, isCpo ? 'cpo' : 'cpc', spend / k);
      add(o, r.date, 'clicks', num(r.clicks) / k);
      add(o, r.date, 'adViews', num(r.views) / k);
      add(o, r.date, 'adOrders', num(r.orders) / k);
      add(o, r.date, 'adRevenue', num(r.orders_money) / k);
    }
  }
  return { byOfferDate: out, unallocated };
}

// GET /api/sales/data?cabinet=defly&dateFrom=&dateTo=&compare=1
async function loadSales(params = {}, onTiming, options = {}) {
    const ordersOnly=options.ordersOnly===true;
    const skipAdvertising = options.skipAdvertising === true;
    await ensureSchema();
    const cabinet = params.cabinet || 'defly';
    const { from, to } = period(params);
    const dates = [];
    for (let d = dayjs(from); !d.isAfter(to, 'day'); d = d.add(1, 'day')) dates.push(d.format('YYYY-MM-DD'));
    const compare = params.compare === '1';
    const pFrom = dayjs(from).subtract(dates.length, 'day').format('YYYY-MM-DD');
    const pTo = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD');
    const adFrom = compare ? pFrom : from;
    const P = [cabinet];
    const t0 = Date.now();

    const snapshot=await require('../lib/catalogSnapshot').read(cabinet);
    const {catalog:catalogRows,overrides:overrideRows}=snapshot;
    const [anRows, stockRows, stockBaseRows, stockNowRows, campaigns, campaignSkuRows, adRows, skuStatRows, cpoRows, prevAnRows] = await Promise.all([
      query(`SELECT date::text AS date, sku, offer_id, orders_item, revenue ${ordersOnly?'':', hits_view, hits_view_pdp, hits_tocart, position_category'}
               FROM product_analytics_effective_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3 ${ordersOnly?'AND (orders_item <> 0 OR revenue <> 0)':''}`, [cabinet, from, to]),
      ordersOnly ? Promise.resolve([]) : query(`SELECT snapshot_date::text AS date, offer_id, SUM(fbo_present + fbs_present) AS v
               FROM ad_product_stocks WHERE cabinet = $1 AND platform = 'ozon' AND snapshot_date BETWEEN $2 AND $3
              GROUP BY snapshot_date, offer_id`, [cabinet, from, to]),
      // Остаток на начало периода — последний снимок до него.
      ordersOnly ? Promise.resolve([]) : query(`SELECT DISTINCT ON (offer_id) offer_id, (fbo_present + fbs_present) AS v
               FROM ad_product_stocks WHERE cabinet = $1 AND platform = 'ozon' AND snapshot_date < $2 AND snapshot_date >= $3
              ORDER BY offer_id, snapshot_date DESC`, [cabinet, from, dayjs(from).subtract(30, 'day').format('YYYY-MM-DD')]),
      ordersOnly ? Promise.resolve([]) : query(`SELECT offer_id, SUM(fbo_present + fbs_present) AS v FROM ad_product_stocks
              WHERE cabinet = $1 AND platform = 'ozon'
                AND snapshot_date = (SELECT MAX(snapshot_date) FROM ad_product_stocks WHERE cabinet = $1 AND platform = 'ozon')
              GROUP BY offer_id`, P),
      skipAdvertising ? Promise.resolve([]) : query(`SELECT campaign_id, matched_offer_id, payment_type, adv_object_type FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon'`, P),
      skipAdvertising ? Promise.resolve([]) : query(`SELECT campaign_id, sku FROM ad_campaign_skus WHERE cabinet = $1 AND platform = 'ozon' AND sku != 0`, P).catch(() => []),
      skipAdvertising ? Promise.resolve([]) : query(`SELECT date::text AS date, campaign_id, spend, clicks, views, orders, orders_money
               FROM ad_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, adFrom, to]),
      skipAdvertising ? Promise.resolve([]) : query(`SELECT date::text AS date, campaign_id, sku, clicks, views, orders, sales, expense
               FROM ad_sku_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, adFrom, to]).catch(() => []),
      skipAdvertising ? Promise.resolve([]) : query(`SELECT date::text AS date, order_date::text AS order_date, sku, promoted_sku, quantity, cost, expense, COALESCE(to_jsonb(t)->>'kind', '') AS kind
               FROM ad_cpo_orders t WHERE cabinet = $1 AND platform = 'ozon'
                AND (date BETWEEN $2 AND $3 OR order_date BETWEEN $2 AND $3)`, [cabinet, adFrom, to]).catch(() => []),
      compare
        ? query(`SELECT sku, offer_id, SUM(hits_view) v, SUM(hits_view_pdp) pv, SUM(hits_tocart) c, SUM(orders_item) o, SUM(revenue) r
                   FROM product_analytics_effective_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3
                  GROUP BY sku, offer_id`, [cabinet, pFrom, pTo])
        : Promise.resolve([]),
    ]);
    const tQ = Date.now();
    // Самовыкупы (лента заказов) — не заказы: убираем по дню заказа.
    const OF = require('../lib/orderFeed');
    const selfDay = await OF.selfByDay(cabinet, from, to);
    const selfRows = [];
    if (selfDay.size) {
      const cp = anRows.map(r => ({ ...r }));
      OF.applyToAnalytics(anRows, selfDay);
      anRows.forEach((r, i) => { const dq = Number(cp[i].orders_item) - r.orders_item, dr = Number(cp[i].revenue) - r.revenue; if (dq > 0 || dr > 0) selfRows.push({ sku: r.sku, offer_id: r.offer_id, date: r.date, q: dq, r: dr }); });
    }
    if (compare && prevAnRows.length) {
      const sp = await OF.selfBySku(cabinet, pFrom, pTo);
      for (const r of prevAnRows) { const s = sp.get(String(r.sku)); if (!s) continue; const dq = Math.min(Number(r.o) || 0, s.q), dr = Math.min(Number(r.r) || 0, s.r); r.o = (Number(r.o) || 0) - dq; r.r = (Number(r.r) || 0) - dr; s.q -= dq; s.r -= dr; }
    }

    const offerBySku = new Map(snapshot.offerBySku);
    const override = new Map(overrideRows.map(r => [r.offer_id, r.path]));

    // Артикулы: весь каталог + то, что встретилось в аналитике/остатках без каталога.
    const articles = [];
    const idx = new Map();
    function art(offerId, name, sku) {
      if (idx.has(offerId)) return idx.get(offerId);
      const i = articles.length;
      const auto = autoPath(cabinet, name, offerId).join(' / ');
      articles.push({ o: offerId, n: name || '', sku: sku != null ? String(sku) : null, cat: override.get(offerId) || auto, auto, manual: override.has(offerId), brand: familyOf(cabinet) === 'defly' ? carBrand(name) : null, st: null });
      idx.set(offerId, i);
      return i;
    }
    for (const r of catalogRows) art(r.offer_id, r.product_name, r.sku);
    const offerOf = r => r.offer_id || offerBySku.get(String(r.sku)) || (r.sku ? `sku:${r.sku}` : null);

    const di = new Map(dates.map((d, i) => [d, i]));
    // Строка дня: [ai, di, views, pdp, cart, orders, revenue, spendCpc, spendCpo, clicks, adOrders, adRevenue, position, adViews]
    const rows = new Map();
    const row = (ai, d) => {
      const k = ai * 1000 + d;
      let r = rows.get(k);
      if (!r) { r = [ai, d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, 0]; rows.set(k, r); }
      return r;
    };
    for (const r of anRows) {
      const o = offerOf(r); const d = di.get(r.date);
      if (!o || d === undefined) continue;
      // Пустые строки (товар без показов и заказов) не передаём — иначе
      // всплывают сотни архивных SKU, которых уже нет в каталоге.
      if (!num(r.hits_view) && !num(r.hits_view_pdp) && !num(r.hits_tocart) && !num(r.orders_item) && !num(r.revenue)) continue;
      // Товар не из каталога (архивный SKU) — только если по нему были заказы.
      if (!idx.has(o) && !num(r.orders_item) && !num(r.revenue)) continue;
      const x = row(art(o, '', r.sku), d);
      x[2] += num(r.hits_view); x[3] += num(r.hits_view_pdp); x[4] += num(r.hits_tocart);
      x[5] += num(r.orders_item); x[6] += num(r.revenue);
      if (r.position_category != null) x[12] = num(r.position_category);
    }

    const ads = allocateAds({ from: adFrom, to, campaigns, campaignSkuRows, offerBySku, adRows, skuStatRows, cpoRows });
    const prevSpend = new Map(); // offer -> spend за прошлый период
    let unallocatedCur = 0, unallocatedPrev = 0;
    const unallocatedByDate = {};
    for (const [d, v] of ads.unallocated) {
      if (d >= from) { unallocatedCur += v; unallocatedByDate[d] = r2(v); } else unallocatedPrev += v;
    }
    for (const [k, v] of ads.byOfferDate) {
      const [o, d] = [k.slice(0, k.lastIndexOf('|')), k.slice(k.lastIndexOf('|') + 1)];
      if (d < from) {
        const p = prevSpend.get(o) || { s: 0, ao: 0 };
        p.s += v.cpc + v.cpo; p.ao += v.adOrders;
        prevSpend.set(o, p);
        continue;
      }
      const dIdx = di.get(d);
      if (dIdx === undefined) continue;
      const x = row(art(o, '', null), dIdx);
      x[7] += v.cpc; x[8] += v.cpo; x[9] += v.clicks; x[10] += v.adOrders; x[11] += v.adRevenue; x[13] += v.adViews || 0;
    }
    const outRows = [];
    for (const r of rows.values()) {
      for (const k of [6, 7, 8, 11]) r[k] = r2(r[k]);
      for (const k of [9, 10, 13]) r[k] = Math.round(r[k] * 10) / 10;
      outRows.push(r);
    }

    // Остатки: только дни, когда значение изменилось (страница переносит
    // последнее известное вперёд).
    const stockBy = new Map(); // ai -> Map(date -> v)
    for (const r of stockRows) {
      if (!idx.has(r.offer_id) && !num(r.v)) continue;
      const ai = art(r.offer_id, '', null);
      if (!stockBy.has(ai)) stockBy.set(ai, new Map());
      stockBy.get(ai).set(r.date, num(r.v));
    }
    const base = new Map(stockBaseRows.map(r => [r.offer_id, num(r.v)]));
    const stock = [];
    for (let ai = 0; ai < articles.length; ai++) {
      const m = stockBy.get(ai) || new Map();
      let last = base.has(articles[ai].o) ? base.get(articles[ai].o) : null;
      if (m.has(dates[0])) last = m.get(dates[0]);
      if (last !== null) stock.push([ai, 0, last]);
      for (let i = 1; i < dates.length; i++) {
        if (!m.has(dates[i])) continue;
        const v = m.get(dates[i]);
        if (v !== last) { stock.push([ai, i, v]); last = v; }
      }
    }
    for (const r of stockNowRows) { if (idx.has(r.offer_id) || num(r.v)) articles[art(r.offer_id, '', null)].st = num(r.v); }

    // Прошлый период — итоги по артикулу: [ai, views, pdp, cart, orders, revenue, spend, adOrders]
    let prev = null;
    if (compare) {
      const acc = new Map();
      for (const r of prevAnRows) {
        const o = offerOf(r); if (!o || !idx.has(o)) continue;
        const ai = idx.get(o);
        const p = acc.get(ai) || [ai, 0, 0, 0, 0, 0, 0, 0];
        p[1] += num(r.v); p[2] += num(r.pv); p[3] += num(r.c); p[4] += num(r.o); p[5] += num(r.r);
        acc.set(ai, p);
      }
      for (const [o, v] of prevSpend) {
        if (!idx.has(o)) continue;
        const ai = idx.get(o);
        const p = acc.get(ai) || [ai, 0, 0, 0, 0, 0, 0, 0];
        p[6] += v.s; p[7] += v.ao;
        acc.set(ai, p);
      }
      prev = [...acc.values()].map(p => p.map((v, i) => (i === 5 || i === 6) ? r2(v) : v));
    }

    onTiming?.(`queries;dur=${tQ - t0}, compute;dur=${Date.now() - tQ}`);
    return {
        dates, articles, rows: outRows, stock, prev, ...(ordersOnly?{_ordersOnly:true}:{}),
        // Самовыкупы по дню заказа: [ai, di, шт, ₽] (уже вычтены из заказов).
        self: selfRows.map(x => { const o = offerOf(x); const d = di.get(x.date); return o && idx.has(o) && d !== undefined ? [idx.get(o), d, x.q, r2(x.r)] : null; }).filter(Boolean),
        unallocated: { cur: r2(unallocatedCur), prev: r2(unallocatedPrev), byDate: unallocatedByDate },
        order: ORDER[cabinet] || [],
    };
}
// Тот же источник дневных замеров, что в таблице «Реклама → По дням».
router.get('/daily-prices', async (req, res) => {
  try {
    const cabinet = req.query.cabinet || 'defly';
    if (['licio', 'defly_wb'].includes(cabinet)) return res.json({ success: true, data: { rows: [] } });
    const { from, to } = period(req.query);
    if (![from, to].every(date => /^\d{4}-\d{2}-\d{2}$/.test(date))) {
      return res.status(400).json({ success: false, error: 'Укажите корректный период' });
    }
    const offers = req.categoryContext
      ? [...req.categoryContext.allowed.keys()]
      : (await query(`SELECT DISTINCT offer_id FROM ad_product_catalog
          WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet])).map(r => r.offer_id).filter(Boolean);
    await require('../lib/priceEvents').ensurePriceDaily();
    const { dailyAdPrices } = require('../lib/dailyAdPrices');
    if (req.query.summary === 'spp') {
      const length = dayjs(to).diff(dayjs(from), 'day') + 1;
      const previousFrom = dayjs(from).subtract(length, 'day').format('YYYY-MM-DD');
      const prices = await dailyAdPrices(cabinet, previousFrom, to, offers, { withOrderFallback: false });
      const stats = new Map();
      for (const [key, { sellerPrice, clientPrice }] of prices) {
        if (!(sellerPrice > 0 && clientPrice > 0)) continue;
        const offer = key.slice(0, -11);
        if (!stats.has(offer)) stats.set(offer, [offer, 0, 0, 0, 0]);
        const row = stats.get(offer);
        const ix = key.slice(-10) >= from ? 1 : 3;
        row[ix] += (1 - clientPrice / sellerPrice) * 100;
        row[ix + 1]++;
      }
      return res.json({ success: true, data: { rows: [...stats.values()] } });
    }
    const prices = await dailyAdPrices(cabinet, from, to, offers);
    const rows = [...prices].map(([key, price]) => [
      key.slice(0, -11), key.slice(-10), price.sellerPrice, price.clientPrice,
      ...(price.sellerFromOrders ? [true] : []),
    ]);
    res.json({ success: true, data: { rows } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/history', async (req,res)=>{try{res.set('Cache-Control','no-store');res.json({success:true,data:await require('../lib/shopsHistory').load(req.query,req.categoryContext)});}catch(e){res.status(400).json({success:false,error:e.message});}});

router.get('/data', async (req, res) => {
  try { res.json({ success: true, data: await loadSales(req.query, timing => res.set('Server-Timing', timing),{ordersOnly:req.query.projection==='summary'}) }); }
  catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

router.get('/markets', async (req, res) => {
  try {
    const data = await require('../lib/salesMarkets').load(req.query, req.categoryContexts);
    res.json({ success: true, data });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, error: error.status ? error.message : 'Не удалось загрузить сравнение площадок' });
  }
});

// GET /api/sales/summary?dateFrom=&dateTo= — заказы по магазинам Ozon (без самовыкупов):
// { shops: [{ id, cur: { q, r, byCat: { кат: [q, r] } }, prev: { q, r, byCat } }] } — для «Сводки по магазинам».
router.get('/summary', async (req, res) => {
  try {
    await ensureSchema();
    const { listCabinets } = require('../config/cabinets');
    const OF = require('../lib/orderFeed');
    const { from, to } = period(req.query);
    const len = dayjs(to).diff(from, 'day') + 1;
    const pFrom = dayjs(from).subtract(len, 'day').format('YYYY-MM-DD'), pTo = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD');
    const shops = listCabinets().filter(c=>!req.categoryContexts||req.categoryContexts[c.id]).filter(c => req.query.cabinet === 'licio' ? c.id === 'licio' : c.platform === 'ozon' && c.connected);
    const out = [];
    for (const c of shops) {
      const cab = c.id;
      const [cat, ov, rows] = await Promise.all([
        query(`SELECT offer_id, sku, product_name FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon'`, [cab]),
        query(OV_SQL, overrideArgs(cab)).catch(() => []),
        query(`SELECT date::text AS date, sku, offer_id, orders_item, revenue FROM product_analytics_effective_daily
                WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3 AND (orders_item > 0 OR revenue > 0)`, [cab, pFrom, to]),
      ]);
      const ovm = new Map(ov.map(r => [r.offer_id, r.path]));
      const bySku = new Map(cat.filter(r => r.sku != null).map(r => [String(r.sku), r]));
      const byOffer = new Map(cat.map(r => [r.offer_id, r]));
      OF.applyToAnalytics(rows, await OF.selfByDay(cab, pFrom, to));
      const topOf = r => {
        const o = r.offer_id || bySku.get(String(r.sku))?.offer_id;
        const n = (o && byOffer.get(o)?.product_name) || '';
        const path = req.categoryContexts?.[cab]?.allowed.get(o)?.path || (o && ovm.get(o)) || autoPath(cab, n, o || '').join(' / ') || 'Без категории';
        return path.split(' / ');
      };
      const agg = () => ({ q: 0, r: 0, byCat: {}, byPath: {} });
      const cur = agg(), prev = agg();
      for (const r of rows) {
        if(req.categoryContexts&&!req.categoryContexts[cab].allowed.has(r.offer_id||bySku.get(String(r.sku))?.offer_id))continue;
        const t = r.date >= from ? cur : prev, parts = topOf(r), k = parts[0], q = num(r.orders_item), v = num(r.revenue);
        t.q += q; t.r += v; const b = t.byCat[k] || (t.byCat[k] = [0, 0]); b[0] += q; b[1] += v;
        for (let d = 1; d <= Math.min(3, parts.length); d++) { const kk = parts.slice(0, d).join(' / '); const b2 = t.byPath[kk] || (t.byPath[kk] = [0, 0]); b2[0] += q; b2[1] += v; }
      }
      out.push({ id: cab, label: c.label, platform: 'ozon', cur, prev });
    }
    const wbShops = req.query.includeWb === '1' && req.query.cabinet !== 'licio'
      ? listCabinets().filter(c => c.platform === 'wb' && c.connected && (!req.categoryContexts || req.categoryContexts[c.id]))
      : [];
    for (const { id, label } of wbShops) {
      try {
        const datasets = await require('../lib/wbBridge').forCabinet(id).read({kinds:['catalog','orders']});
        const prefs = await require('../lib/wbViews').preferences(id);
        out.push(require('../lib/shopsSummary').wbShopSummary(datasets, prefs, {from,to,id,label,allowed:req.categoryContexts?.[id]?.allowed}));
      } catch (e) {
        out.push({id,label,platform:'wb',error:'Не удалось получить заказы WB',cur:{q:null,r:null,byCat:{},byPath:{}},prev:{q:null,r:null,byCat:{},byPath:{}}});
      }
    }
    res.json({ success: true, data: { from, to, pFrom, pTo, shops: out, _categoryFiltered:!!req.categoryContexts } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

// GET /api/sales/geo?cabinet=defly&dateFrom=&dateTo=&compare=1 — география
// заказов: суммы за период по артикулу × региону × городу, по дням по
// регионам и прошлый период для сравнения долей.
router.get('/geo', async (req, res) => {
  try {
    await ensureSchema();
    await query(`CREATE TABLE IF NOT EXISTS sales_geo_daily (
      cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, offer_id VARCHAR(128) NOT NULL, sku BIGINT,
      region VARCHAR(128) NOT NULL, city VARCHAR(128) NOT NULL DEFAULT '', qty INT DEFAULT 0, revenue DECIMAL(14,2) DEFAULT 0,
      cancelled INT DEFAULT 0, updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (cabinet, date, offer_id, region, city))`);
    const cabinet = req.query.cabinet || 'defly';
    const { from, to } = period(req.query);
    const dates = [];
    for (let d = dayjs(from); !d.isAfter(to, 'day'); d = d.add(1, 'day')) dates.push(d.format('YYYY-MM-DD'));
    const pFrom = dayjs(from).subtract(dates.length, 'day').format('YYYY-MM-DD');
    const pTo = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD');
    const geoOffers=req.categoryContext?[...req.categoryContext.allowed.keys()]:null;
    const [catalogRows, overrideRows, curRows, dayRows, prevRows, range] = await Promise.all([
      query(`SELECT offer_id, product_name FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]),
      query(OV_SQL, overrideArgs(cabinet)),
      query(`SELECT offer_id, region, city, SUM(qty)::int q, SUM(revenue) r, SUM(cancelled)::int c FROM sales_geo_daily
              WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY offer_id, region, city`, [cabinet, from, to]),
      query(`SELECT date::text AS date, region, city, SUM(qty)::int q, SUM(revenue) r FROM sales_geo_daily
              WHERE cabinet = $1 AND date BETWEEN $2 AND $3 ${geoOffers?'AND offer_id = ANY($4::text[])':''} GROUP BY date, region, city`, geoOffers?[cabinet, from, to,geoOffers]:[cabinet,from,to]),
      req.query.compare === '1'
        ? query(`SELECT offer_id, region, city, SUM(qty)::int q, SUM(revenue) r FROM sales_geo_daily
                  WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY offer_id, region, city`, [cabinet, pFrom, pTo])
        : Promise.resolve([]),
      query(`SELECT MIN(date)::text AS min, MAX(date)::text AS max FROM sales_geo_daily WHERE cabinet = $1`, [cabinet]),
    ]);
    const override = new Map(overrideRows.map(r => [r.offer_id, r.path]));
    const names = new Map(catalogRows.map(r => [r.offer_id, r.product_name || '']));
    const articles = [], ai = new Map();
    const art = o => {
      if (ai.has(o)) return ai.get(o);
      const n = names.get(o) || '';
      ai.set(o, articles.length);
      articles.push({ o, n, cat: override.get(o) || autoPath(cabinet, n, o).join(' / '), brand: familyOf(cabinet) === 'defly' ? carBrand(n) : null });
      return articles.length - 1;
    };
    // «Место» — город покупателя, если Ozon его передал (FBO), иначе кластер
    // доставки. Округ — по городу, а если город неизвестен — по кластеру.
    // Только кластер доставки Ozon — он есть у всех заказов.
    const placeOf = (cluster) => {
      const c = String(cluster || '').trim() || 'Кластер не указан';
      return { key: c, name: c, district: districtOf(c), cluster: c };
    };
    const regions = [], ri = new Map();
    const reg = (cluster) => {
      const p = placeOf(cluster);
      if (ri.has(p.key)) return ri.get(p.key);
      ri.set(p.key, regions.length);
      regions.push({ name: p.name, district: p.district });
      return regions.length - 1;
    };
    const cities = [], ci = new Map();
    const city = c => { const k = c || ''; if (!ci.has(k)) { ci.set(k, cities.length); cities.push(k); } return ci.get(k); };
    const r2x = v => Math.round(Number(v) * 100) / 100;
    // В третьей колонке строки — кластер доставки (для карточки места).
    const rows = curRows.map(r => [art(r.offer_id), reg(r.region, r.city), city(r.region), num(r.q), r2x(r.r), num(r.c)]);
    const di = new Map(dates.map((d, i) => [d, i]));
    const days = dayRows.filter(r => di.has(r.date)).map(r => [reg(r.region, r.city), di.get(r.date), num(r.q), r2x(r.r)]);
    const prev = prevRows.map(r => [art(r.offer_id), reg(r.region, r.city), num(r.q), r2x(r.r)]);
    res.json({ success: true, data: {
      dates, articles, regions, cities, rows, days, _categoryFiltered:!!req.categoryContext, prev: req.query.compare === '1' ? prev : null,
      districts: DISTRICT_ORDER, order: ORDER[cabinet] || [], available: range[0] || null,
    } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /api/sales/category { cabinet, offerIds: [...], path: 'Чехлы / Чехлы на сиденья' | null }
// path = null — вернуть автоматическую категорию.
router.post('/category', async (req, res) => {
  try {
    await ensureSchema();
    const { cabinet, offerIds, path } = req.body || {};
    if (!cabinet || !Array.isArray(offerIds) || !offerIds.length) return res.status(400).json({ success: false, error: 'Нужны cabinet и offerIds' });
    const clean = path ? String(path).split('/').map(s => s.trim()).filter(Boolean).join(' / ').slice(0, 250) : null;
    if (!clean) {
      await query(`DELETE FROM product_category_override WHERE cabinet = $1 AND offer_id = ANY($2::text[])`, [cabinet, offerIds]);
    } else {
      await query(`INSERT INTO product_category_override (cabinet, offer_id, path, updated_at)
                   SELECT $1, x, $3, NOW() FROM unnest($2::text[]) AS x
                   ON CONFLICT (cabinet, offer_id) DO UPDATE SET path = EXCLUDED.path, updated_at = NOW()`, [cabinet, offerIds, clean]);
    }
    res.json({ success: true, path: clean });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Шаблоны конструктора таблицы (общие для всех устройств) ──
// GET  /api/sales/builder-templates?cabinet= → { templates: { name: {...} } }
// POST /api/sales/builder-templates { cabinet, templates } — список целиком.
const tplKey = (c, ctx) => {
  if (!ctx) return `builder-tpl:${c}`;
  const hash = require('crypto').createHash('sha256').update(JSON.stringify([...ctx.scope.paths].sort())).digest('hex');
  return `builder-tpl:user:${ctx.userId}:${c}:${hash}`;
};
// GET /skus?cabinet= — артикул → SKU Ozon (для ссылки на карточку товара).
router.get('/skus', async (req, res) => {
  try {
    const rows = await query(`SELECT offer_id, sku FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon' AND sku IS NOT NULL AND sku != 0`, [req.query.cabinet || 'defly']);
    const map = {};
    for (const r of rows) if (r.offer_id && !map[r.offer_id]) map[r.offer_id] = String(r.sku);
    // Коротко: SKU у артикула может смениться (Ozon пересоздал карточку) — ссылки должны вести на новый.
    res.set('Cache-Control', 'private, max-age=300');
    res.json({ success: true, data: map });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/builder-templates', async (req, res) => {
  try {
    const cabinet = req.query.cabinet || 'defly';
    const rows = await query(`SELECT value FROM app_settings WHERE key = $1`, [tplKey(cabinet, req.categoryContext)]);
    res.json({ success: true, data: { templates: rows[0] ? JSON.parse(rows[0].value) : null, ...(req.categoryContext && {_categoryFiltered:true}) } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
router.post('/builder-templates', async (req, res) => {
  try {
    const { cabinet, templates } = req.body || {};
    if (!cabinet || !templates || typeof templates !== 'object') return res.status(400).json({ success: false, error: 'Нужны cabinet и templates' });
    const str = JSON.stringify(templates);
    if (str.length > 500000) return res.status(400).json({ success: false, error: 'Слишком много шаблонов' });
    await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [tplKey(cabinet, req.categoryContext), str]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── «В пути (отшивается)» — сколько штук чехлов на сиденья сейчас шьётся ──
// Список целиком загружается из файла (артикул → количество) и заменяет прежний.
// GET  /api/sales/sewing?cabinet=defly → { items: { offer: qty }, updatedAt }
// POST /api/sales/sewing { cabinet, items: { offer: qty } }
const sewKey = c => `sewing:${c}`;
router.get('/sewing', async (req, res) => {
  try {
    const cabinet = req.query.cabinet || 'defly';
    const rows = await query(`SELECT value, updated_at FROM app_settings WHERE key = $1`, [sewKey(cabinet)]);
    const v = rows[0] ? JSON.parse(rows[0].value) : {};
    res.json({ success: true, data: { items: v.items || {}, updatedAt: v.updatedAt || rows[0]?.updated_at || null } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
router.post('/sewing', async (req, res) => {
  try {
    const { cabinet, items } = req.body || {};
    if (!cabinet || !items || typeof items !== 'object') return res.status(400).json({ success: false, error: 'Нужны cabinet и items' });
    const clean = {};
    for (const [o, q] of Object.entries(items)) {
      const k = String(o).trim().slice(0, 128), n = Math.round(Number(q));
      if (k && Number.isFinite(n) && n > 0) clean[k] = n;
    }
    const v = { items: clean, updatedAt: new Date().toISOString() };
    await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [sewKey(cabinet), JSON.stringify(v)]);
    res.json({ success: true, data: v });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Себестоимость ──────────────────────────────────────────────────────
// GET /api/sales/costs?cabinet=defly — все артикулы кабинета с себестоимостью
// и средней ценой продажи за 30 дней (для ориентира).
router.get('/costs', async (req, res) => {
  try {
    await ensureSchema();
    const cabinet = req.query.cabinet || 'defly';
    const since = dayjs().subtract(30, 'day').format('YYYY-MM-DD');
    const [catalogRows, overrideRows, costRows, salesRows, stockRows] = await Promise.all([
      query(`SELECT offer_id, sku, product_name FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]),
      query(OV_SQL, overrideArgs(cabinet)),
      query(`SELECT article, platform, product_name, cost_price, updated_at, cabinet FROM product_costs`),
      query(`SELECT offer_id, sku, SUM(orders_item) o, SUM(revenue) r FROM product_analytics_effective_daily
              WHERE cabinet = $1 AND platform = 'ozon' AND date >= $2 GROUP BY offer_id, sku`, [cabinet, since]),
      query(`SELECT DISTINCT ON (offer_id) offer_id, fbo_present, fbo_reserved, fbs_present, fbs_reserved FROM ad_product_stocks
        WHERE cabinet=$1 AND platform='ozon' AND snapshot_date >= $2 ORDER BY offer_id,snapshot_date DESC,collected_at DESC`,[cabinet,dayjs().subtract(5,'day').format('YYYY-MM-DD')]),
    ]);
    const override = new Map(overrideRows.map(r => [r.offer_id, r.path]));
    // Каталога кабинета в базе ещё нет (Licio: товары пока не собираются
    // через таблицу) — берём старый каталог Ozon и уже введённые артикулы.
    if (!catalogRows.length) {
      const seen = new Set();
      const legacy = await query(`SELECT offer_id, product_name FROM ozon_catalog`).catch(() => []);
      for (const r of legacy) { if (!seen.has(r.offer_id)) { seen.add(r.offer_id); catalogRows.push({ offer_id: r.offer_id, sku: null, product_name: r.product_name }); } }
      for (const r of costRows) { if ((!r.cabinet || familyOf(r.cabinet) === familyOf(cabinet)) && !seen.has(r.article)) { seen.add(r.article); catalogRows.push({ offer_id: r.article, sku: null, product_name: r.product_name || '' }); } }
    }
    // Одна себестоимость на артикул: берём самую свежую из записей WB/Ozon.
    const cost = new Map();
    for (const r of costRows) {
      if (r.cabinet && familyOf(r.cabinet) !== familyOf(cabinet)) continue;
      const cur = cost.get(r.article);
      if (!cur || new Date(r.updated_at) > new Date(cur.updated_at)) cost.set(r.article, r);
    }
    const offerBySku = await require('../lib/skuAlias').extend(new Map(catalogRows.filter(r => r.sku != null).map(r => [String(r.sku), r.offer_id])), cabinet);
    const sales = new Map();
    for (const r of salesRows) {
      const o = r.offer_id || offerBySku.get(String(r.sku));
      if (!o) continue;
      const s = sales.get(o) || { o: 0, r: 0 };
      s.o += num(r.o); s.r += num(r.r);
      sales.set(o, s);
    }
    const stocks=new Map(stockRows.map(r=>[r.offer_id,Math.max(0,num(r.fbo_present)-num(r.fbo_reserved))+Math.max(0,num(r.fbs_present)-num(r.fbs_reserved))]));
    const items = catalogRows.map(r => {
      const c = cost.get(r.offer_id);
      const s = sales.get(r.offer_id);
      return {
        offerId: r.offer_id, name: r.product_name || '',
        category: override.get(r.offer_id) || autoPath(cabinet, r.product_name, r.offer_id).join(' / '),
        cost: c ? num(c.cost_price) : null, updatedAt: c ? c.updated_at : null,
        stock: stocks.has(r.offer_id)?stocks.get(r.offer_id):null, orders30: s ? s.o : 0, avgPrice30: s && s.o > 0 ? r2(s.r / s.o) : null,
      };
    });
    res.json({ success: true, data: { items, order: ORDER[cabinet] || [] } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// POST /api/sales/costs { cabinet, items: [{ offerId, cost, name? }] } — cost пусто/null удаляет.
// Сохраняем одну и ту же себестоимость для WB и Ozon (артикул у нас общий).
router.post('/costs', async (req, res) => {
  try {
    await ensureSchema();
    const { cabinet: cab0, items } = req.body || {};
    const cabinet = cab0 ? familyOf(cab0) : cab0; // себестоимость общая для магазинов семейства (хранится под Defly)
    if (!cabinet || !Array.isArray(items) || !items.length) return res.status(400).json({ success: false, error: 'Нужны cabinet и items' });
    const set = [], del = [];
    for (const it of items) {
      const id = String(it.offerId || '').trim();
      if (!id) continue;
      const v = it.cost === null || it.cost === undefined || String(it.cost).trim() === '' ? null : Number(String(it.cost).replace(/\s/g, '').replace(',', '.'));
      if (v === null) del.push(id);
      else if (Number.isFinite(v) && v >= 0) set.push({ id, v, name: it.name ? String(it.name).slice(0, 500) : null });
    }
    if (del.length) await query(`DELETE FROM product_costs WHERE article = ANY($1::text[]) AND (cabinet = $2 OR cabinet IS NULL)`, [del, cabinet]);
    for (let i = 0; i < set.length; i += 500) {
      const chunk = set.slice(i, i + 500);
      for (const platform of ['ozon', 'wb']) {
        await query(`INSERT INTO product_costs (platform, article, product_name, cost_price, cabinet, updated_at)
                     SELECT $1, a, n, c, $5, NOW() FROM unnest($2::text[], $3::text[], $4::numeric[]) AS t(a, n, c)
                     ON CONFLICT (platform, article) DO UPDATE SET cost_price = EXCLUDED.cost_price, cabinet = EXCLUDED.cabinet,
                       product_name = COALESCE(EXCLUDED.product_name, product_costs.product_name), updated_at = NOW()`,
          [platform, chunk.map(x => x.id), chunk.map(x => x.name), chunk.map(x => x.v), cabinet]);
      }
    }
    res.json({ success: true, saved: set.length, removed: del.length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

module.exports = router;
module.exports.allocateAds = allocateAds;

module.exports.loadSales = loadSales;
