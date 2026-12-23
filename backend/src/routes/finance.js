const { OV_SQL, overrideArgs } = require('../lib/categories');
const { familyOf } = require('../config/cabinets');
const express = require('express');
const router = express.Router();
const dayjs = require('dayjs');
const { query } = require('../db');
const { autoPath, carBrand, ORDER } = require('../lib/categories');
const { FIRST_DATE, buyoutPriceRows } = require('../lib/ozonBuyoutPrices');
const { ensureFinTables } = require('../collectors/ads/sheetSync');

// ─────────────────────────────────────────────────────────────────────────
// Юнит-экономика, P&L и % выкупа.
//
// Источники (собирает Google-скрипт → таблица → база):
//   finance_daily  — фактические начисления/списания Ozon по дням и SKU
//                    (продажа, комиссия, каждая услуга отдельной строкой);
//   buyout_daily   — заказы по дню заказа: заказано/доставлено/отменено/в пути;
//   product_prices — комиссии и тарифы из карточки товара;
//   product_costs  — себестоимость (вкладка «Себестоимость»).
// Статьи Ozon раскладываются по группам расходов по названию (BUCKETS).
// ─────────────────────────────────────────────────────────────────────────

const BUCKETS = [
  ['sale', /^Продажа( \w+)?$/],
  ['return', /^Возврат выручки( \w+)?$/],
  ['commission', /комисси/i],
  ['acquiring', /acquiring|эквайр/i],
  // Реклама Ozon (оплата за клик / за заказ) — списывается из начислений.
  ['ads', /payperclick|costperorder|^promotion$|оплата за клик|оплата за заказ|трафарет|продвижение в поиске/i],
  ['logistics', /logistic|deliv|directflowtrans|drop-?off|pick-?up|fulfillment|returnflow|returnnotdeliv|returnafterdeliv|returnpartgoods|redistribution|cross-?dock|lastmile|last ?mile|packing|package|handover|supplyinbound|rfbs|логистик|доставк|обратн|магистрал|кросс-?док|сборк|обработк|упаков/i],
  ['storage', /storage|placement|хранени|размещени/i],
  ['promo', /marketing|продвиж|cashback|кешбэк|баллы|брендир|отзыв|review|label|star|bonus|premium|analytics/i],
  ['other', /.*/],
];
const bucketOf = (name, cabinet) => {
  if (cabinet !== 'licio' && /^пересч[её]т стоимости услуг(?:$|[ (])/i.test(String(name || '').trim())) return 'adjustment';
  return (BUCKETS.find(([, re]) => re.test(String(name || ''))) || ['other'])[0];
};
const BUCKET_KEYS = [...BUCKETS.map(b => b[0]), 'adjustment'];

// Комиссия после перехода Ozon уже включает скидку покупателя, поэтому
// для ставки от предельной цены используем только сопоставимые начисления.
const FINANCE_RATE_COLUMNS = `SUM(amount) FILTER (WHERE $3 OR date < DATE '${FIRST_DATE}') AS rate_amount,
  SUM(qty) FILTER (WHERE $3 OR date < DATE '${FIRST_DATE}') AS rate_qty`;

function period(q, defDays = 30) {
  let from, to;
  if (q.dateFrom && q.dateTo) {
    from = dayjs(q.dateFrom).format('YYYY-MM-DD'); to = dayjs(q.dateTo).format('YYYY-MM-DD');
    if (dayjs(to).isBefore(from)) [from, to] = [to, from];
    const maxDays = q.cabinet === 'licio' ? 92 : 365;
    if (dayjs(to).diff(from, 'day') > maxDays) from = dayjs(to).subtract(maxDays, 'day').format('YYYY-MM-DD');
  } else { to = dayjs().format('YYYY-MM-DD'); from = dayjs().subtract(defDays - 1, 'day').format('YYYY-MM-DD'); }
  const dates = [];
  for (let d = dayjs(from); !d.isAfter(to, 'day'); d = d.add(1, 'day')) dates.push(d.format('YYYY-MM-DD'));
  return { from, to, dates };
}
const num = v => Number(v) || 0;
const r2 = v => Math.round(v * 100) / 100;

async function meta(cabinet) {
  const snapshot=await require('../lib/catalogSnapshot').read(cabinet);
  const {catalog,overrides}=snapshot;
  const ov = new Map(overrides.map(r => [r.offer_id, r.path]));
  const articles = [], idx = new Map();
  const art = (o, name) => {
    if (idx.has(o)) return idx.get(o);
    const n = name || '';
    idx.set(o, articles.length);
    articles.push({ o, n, cat: ov.get(o) || autoPath(cabinet, n, o).join(' / '), brand: familyOf(cabinet) === 'defly' ? carBrand(n) : null });
    return articles.length - 1;
  };
  for (const r of catalog) art(r.offer_id, r.product_name);
  const offerBySku = new Map(snapshot.offerBySku);
  return { articles, art, offerBySku };
}

// GET /api/finance/coefs?cabinet= — средние за последние 30 дней по каждому
// артикулу: суммы из финансов, выкуп, комиссия/эквайринг из карточки,
// себестоимость. Коэффициенты (с подстраховкой по категории) считает страница.
async function loadCoefsUncached(params = {}) {
    await ensureFinTables();
    const cabinet = params.cabinet || 'defly';
    const since = dayjs().subtract(30, 'day').format('YYYY-MM-DD');
    // Выкуп — за 90 дней, кончая 7 днями назад (как в калькуляторе): по свежим заказам он ещё не известен.
    const bFrom = dayjs().subtract(90, 'day').format('YYYY-MM-DD'), bTo = dayjs().subtract(7, 'day').format('YYYY-MM-DD');
    const m = await meta(cabinet);
    const [fin, buy, ord, prices, costs, names, disc] = await Promise.all([
      query(`SELECT sku, name, SUM(amount) a, SUM(qty) q, ${FINANCE_RATE_COLUMNS} FROM finance_effective_daily WHERE cabinet = $1 AND date >= $2 GROUP BY sku, name`, [cabinet, since, cabinet === 'licio']),
      query(`SELECT offer_id, SUM(delivered)::int d, SUM(cancelled)::int c, SUM(in_progress)::int p FROM buyout_daily
              WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY offer_id`, [cabinet, bFrom, bTo]),
      query(`SELECT offer_id, SUM(ordered)::int o, SUM(COALESCE(ordered_fbs, 0))::int f FROM buyout_daily WHERE cabinet = $1 AND date >= $2 GROUP BY offer_id`, [cabinet, since]),
      query(`SELECT offer_id, price, seller_price, acquiring, pct_fbo, pct_fbs FROM product_prices WHERE cabinet = $1`, [cabinet]),
      query(`SELECT article, cost_price, cabinet FROM product_costs`),
      query(`SELECT name, SUM(amount) a FROM finance_effective_daily WHERE cabinet = $1 AND date >= $2 GROUP BY name ORDER BY SUM(amount)`, [cabinet, since]),
      query(`SELECT offer_id, pct, pct_card, seller_price, card_price, checked_at FROM product_discount_latest WHERE cabinet = $1`, [cabinet]).catch(() => []),
    ]);
    // [saleAmt, saleQty, commission, logistics, acquiring, storage, promo, other, ordered30, delivered, cancelled, pctFbo, acqPerItem, price, cost, pctFbs, ordered30Fbs, ads, commFbs, saleFbs, commFbo, saleFbo,
    //  directSum, directTrips, returnSum, returnTrips, sppSite, referenceSale, referenceSaleQty, referenceCommission] — логистика: прямая на отправку и обратная на возврат (как в калькуляторе), СПП — с сайта
    const C = new Map();
    const get = ai => { if (!C.has(ai)) C.set(ai, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, null, null, null, null, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, 0, 0, 0]); return C.get(ai); };
    const noSku = {};
    for (const r of fin) {
      const b = bucketOf(r.name, cabinet), a = num(r.a), q = num(r.q);
      if (b === 'adjustment') continue;
      const o = r.sku ? m.offerBySku.get(String(r.sku)) : null;
      if (!o) { noSku[b] = (noSku[b] || 0) + a; continue; }
      const x = get(m.art(o));
      const fbs = / FBS$/.test(r.name) ? 1 : / FBO$/.test(r.name) ? 0 : -1;
      const referenceAmount = num(r.rate_amount);
      if (b === 'sale' || b === 'return') {
        if (fbs === 1) x[19] += referenceAmount;
        else if (fbs === 0) x[21] += referenceAmount;
        x[27] += referenceAmount;
        x[28] += (b === 'sale' ? 1 : -1) * Math.abs(num(r.rate_qty));
      } else if (b === 'commission') {
        if (fbs === 1) x[18] += referenceAmount;
        else if (fbs === 0) x[20] += referenceAmount;
        x[29] += referenceAmount;
      }
      if (b === 'sale') { x[0] += a; x[1] += q; }
      else if (b === 'return') { x[0] += a; x[1] -= Math.abs(q); }
      else if (b === 'commission') x[2] += a;
      else if (b === 'logistics') {
        x[3] += a;
        if (/return/i.test(r.name)) { x[24] += a; x[25] += /^ReturnFlowLogistic$/i.test(r.name) ? q : 0; }
        else { x[22] += a; x[23] += /^Logistic$/i.test(r.name) ? q : 0; }
      }
      else if (b === 'acquiring') x[4] += a;
      else if (b === 'storage') x[5] += a;
      else if (b === 'promo') x[6] += a;
      else if (b === 'ads') x[17] += a;
      else x[7] += a;
    }
    for (const r of ord) { const x = get(m.art(r.offer_id)); x[8] = num(r.o); x[16] = num(r.f); }
    for (const r of buy) { const x = get(m.art(r.offer_id)); x[9] = num(r.d); x[10] = num(r.c); }
    for (const r of prices) { const x = get(m.art(r.offer_id)); x[11] = num(r.pct_fbo); x[12] = num(r.acquiring); x[13] = num(r.seller_price) || num(r.price); x[15] = num(r.pct_fbs) || null; }
    // СПП с сайта (Ozon-карта) и свежая цена — как в калькуляторе («Соинвест»).
    const fresh = Date.now() - 3 * 86400000;
    for (const r of disc) {
      if (!m.articles.length) break;
      const x = get(m.art(r.offer_id));
      const byCard = num(r.card_price) > 0 && num(r.seller_price) > 0 ? Math.round((1 - num(r.card_price) / num(r.seller_price)) * 1000) / 10 : null;
      const pc = r.pct_card != null && num(r.pct_card) > 0 ? num(r.pct_card) : byCard !== null && byCard > 0 ? byCard : r.pct != null ? num(r.pct) : null;
      if (pc !== null) x[26] = pc;
      if (r.checked_at && new Date(r.checked_at).getTime() > fresh && num(r.seller_price) > 0) x[13] = num(r.seller_price);
    }
    const fbsRows = await query(`SELECT date::text d, offer_id, ordered, COALESCE(ordered_fbs, 0) f FROM buyout_daily WHERE cabinet = $1 AND date >= $2 AND ordered > 0`,
      [cabinet, dayjs().subtract(92, 'day').format('YYYY-MM-DD')]);
    const fbsDays = fbsRows.map(r => [m.art(r.offer_id), r.d, num(r.ordered), num(r.f)]);
    const known = new Set(m.articles.map(a => a.o));
    for (const r of costs) if ((!r.cabinet || familyOf(r.cabinet) === familyOf(cabinet)) && known.has(r.article)) get(m.art(r.article))[14] = num(r.cost_price);
    const coefs = [...C.entries()].map(([ai, v]) => [ai, ...v.map(x => (x === null ? null : r2(x)))]);
    const totalSale = coefs.reduce((s, c) => s + (c[1] > 0 ? c[1] : 0), 0);
    return {
      articles: m.articles, coefs, noSku: Object.fromEntries(Object.entries(noSku).map(([k, v]) => [k, r2(v)])), totalSale: r2(totalSale),
      names: names.map(r => [r.name, bucketOf(r.name, cabinet), r2(num(r.a))]), since, preferCardCommission: cabinet !== 'licio', order: ORDER[cabinet] || [], fbsDays,
    };
}
// Вкладки и независимая история используют одни текущие коэффициенты.
// В кэше исходные данные; ограничения категорий применяются после чтения.
const coefficientCache=new Map();
function loadCoefs(params={}){
 const cabinet=params.cabinet||'defly',version=require('../lib/dataVersion').get(),hit=coefficientCache.get(cabinet);
 if(hit&&hit.version===version&&Date.now()-hit.at<300000)return hit.promise;
 const entry={version,at:Date.now(),promise:loadCoefsUncached(params)};
 coefficientCache.set(cabinet,entry);while(coefficientCache.size>8)coefficientCache.delete(coefficientCache.keys().next().value);
 entry.promise.catch(()=>{if(coefficientCache.get(cabinet)===entry)coefficientCache.delete(cabinet);});
 return entry.promise;
}
router.get('/coefs', async (req, res) => {
  try { res.json({ success: true, data: await loadCoefs(req.query) }); }
  catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

// GET /api/finance/pnl?cabinet=&dateFrom=&dateTo= — фактические начисления по
// дням: [ai, di, bucketIdx, amount, qty]; без SKU — отдельно по дням; реклама
// — по дню списания (оплата за клик — день расхода, за заказ — день выкупа).
async function loadPnl(params = {}, { buyoutsOnly = false } = {}) {
    await ensureFinTables();
    const cabinet = params.cabinet || 'defly';
    const { from, to, dates } = period(params);
    const m = await meta(cabinet);
    const [fin, adRows, skuRows, cpoRows, campaigns, campSkus, costs, range, prices] = await Promise.all([
      query(`SELECT date::text d, sku, name, SUM(amount) a, SUM(qty) q FROM finance_effective_daily WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY date, sku, name`, [cabinet, from, to]),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT date::text AS date, campaign_id, spend FROM ad_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, from, to]),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT date::text AS date, campaign_id, sku, expense FROM ad_sku_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, from, to]).catch(() => []),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT date::text AS date, sku, promoted_sku, expense FROM ad_cpo_orders WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, from, to]).catch(() => []),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT campaign_id, matched_offer_id, payment_type FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT campaign_id, sku FROM ad_campaign_skus WHERE cabinet = $1 AND platform = 'ozon' AND sku != 0`, [cabinet]).catch(() => []),
      buyoutsOnly ? Promise.resolve([]) : query(`SELECT article, cost_price, cabinet FROM product_costs`),
      query(`SELECT MIN(date)::text mn, MAX(date)::text mx FROM finance_effective_daily WHERE cabinet = $1`, [cabinet]),
      cabinet === 'licio' || to < FIRST_DATE ? [] : query(`SELECT date::text d,sku,kind,amount,qty ,0 AS priority FROM ozon_buyout_price_daily WHERE cabinet=$1 AND date BETWEEN $2 AND $3
        UNION ALL SELECT date::text d,sku,kind,amount,qty ,1 AS priority FROM ozon_buyout_price_report_daily WHERE cabinet=$1 AND date BETWEEN $2 AND $3 ORDER BY priority`, [cabinet,from,to]),
    ]);
    const di = new Map(dates.map((d, i) => [d, i]));
    const rows = [], noSku = [];
    for (const r of fin) {
      const d = di.get(r.d); if (d === undefined) continue;
      const b = BUCKET_KEYS.indexOf(bucketOf(r.name, cabinet));
      const o = r.sku ? m.offerBySku.get(String(r.sku)) : null;
      if (o) rows.push([m.art(o), d, b, r2(num(r.a)), num(r.q)]);
      else noSku.push([d, b, r2(num(r.a))]);
    }
    const orderPrices = cabinet === 'licio' ? {} : { buyoutPrices:buyoutPriceRows(fin,prices,dates,m,name => bucketOf(name, cabinet)) };
    if (buyoutsOnly) return { ...orderPrices, dates, articles: m.articles, buckets: BUCKET_KEYS, rows: rows.filter(r => ['sale','return'].includes(BUCKET_KEYS[r[2]])), available: range[0] || null };
    // Реклама по дню списания.
    const ads = new Map(); // ai|d -> spend
    const addAd = (o, d, v) => { if (!o || !v) return false; const k = m.art(o) + '|' + d; ads.set(k, (ads.get(k) || 0) + v); return true; };
    let adNoSku = new Array(dates.length).fill(0);
    const covered = new Set();
    for (const r of skuRows) { const d = di.get(r.date); if (d === undefined) continue; covered.add(r.campaign_id + '|' + r.date); if (!addAd(m.offerBySku.get(String(r.sku)), d, num(r.expense))) adNoSku[d] += num(r.expense); }
    const campById = new Map(campaigns.map(c => [String(c.campaign_id), c]));
    const campOffers = new Map();
    for (const r of campSkus) { const o = m.offerBySku.get(String(r.sku)); if (!o) continue; const id = String(r.campaign_id); if (!campOffers.has(id)) campOffers.set(id, new Set()); campOffers.get(id).add(o); }
    const cpoDates = new Set(cpoRows.map(r => r.date));
    for (const r of cpoRows) { const d = di.get(r.date); if (d === undefined) continue; const o = m.offerBySku.get(String(r.promoted_sku || r.sku)) || m.offerBySku.get(String(r.sku)); if (!addAd(o, d, num(r.expense))) adNoSku[d] += num(r.expense); }
    for (const r of adRows) {
      const d = di.get(r.date); if (d === undefined) continue;
      const id = String(r.campaign_id), c = campById.get(id), v = num(r.spend);
      if (!v || covered.has(id + '|' + r.date)) continue;
      if (String(c?.payment_type || '').toUpperCase() === 'CPO' && cpoDates.has(r.date)) continue;
      const t = campOffers.has(id) ? [...campOffers.get(id)] : (c?.matched_offer_id ? [c.matched_offer_id] : []);
      if (!t.length) { adNoSku[d] += v; continue; }
      for (const o of t) addAd(o, d, v / t.length);
    }
    const adRowsOut = [...ads.entries()].map(([k, v]) => { const [ai, d] = k.split('|').map(Number); return [ai, d, r2(v)]; });
    const cost = new Map();
    for (const r of costs) if (!r.cabinet || familyOf(r.cabinet) === familyOf(cabinet)) cost.set(r.article, num(r.cost_price));
    // Самовыкупы: штуки, за которые себестоимость не вычитается — сопоставлены с продажами
    // SKU в начислениях начиная с дня заказа: [ai, di, шт].
    const self = [];
    {
      const OF = require('../lib/orderFeed');
      const ext = dayjs(from).subtract(45, 'day').format('YYYY-MM-DD');
      // Сопоставление использует только продажи. Не передаём по медленному
      // соединению все комиссии и услуги за дополнительные 45 дней.
      const names=await query('SELECT DISTINCT name FROM finance_effective_daily WHERE cabinet=$1 AND date BETWEEN $2 AND $3',[cabinet,ext,to]).catch(()=>null);
      const saleNames=names?.filter(r=>bucketOf(r.name, cabinet)==='sale').map(r=>r.name);
      const saleRows = saleNames?.length===0?[]:await query(`SELECT date::text d, sku, name, SUM(qty) q FROM finance_effective_daily WHERE cabinet = $1 AND date BETWEEN $2 AND $3 AND sku IS NOT NULL ${saleNames?'AND name=ANY($4::text[])':''} GROUP BY date, sku, name`,saleNames?[cabinet,ext,to,saleNames]:[cabinet,ext,to]).catch(() => []);
      const sales = [];
      for (const r of saleRows) { const b = bucketOf(r.name, cabinet); if (b === 'sale') sales.push({ sku: r.sku, d: r.d, q: Math.abs(num(r.q)) }); }
      const matched = await OF.matchToSales(cabinet, sales, ext, to).catch(() => new Map());
      for (const [k, q] of matched) {
        const [sku, d0] = k.split('|'); const d = di.get(d0); const o = m.offerBySku.get(String(sku));
        if (d !== undefined && o && q) self.push([m.art(o), d, q]);
      }
    }
    return {
      ...orderPrices, dates, articles: m.articles, buckets: BUCKET_KEYS, rows, noSku, ads: adRowsOut, adNoSku: adNoSku.map(r2), self,
      cost: m.articles.map(a => (cost.has(a.o) ? cost.get(a.o) : null)), available: range[0] || null, order: ORDER[cabinet] || [],
    };
}
router.get('/pnl', async (req, res) => {
  try { res.json({ success: true, data: await loadPnl(req.query) }); }
  catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

const canImportBuyoutPrices = cabinet => typeof cabinet === 'string' && require('../config/cabinets').listCabinets()
  .some(s => s.id === cabinet && s.family === 'defly' && s.platform === 'ozon');

router.get('/archive-coverage', async (req,res) => {
  if (!require('../lib/accessPolicy').isOwner(req)) return res.status(403).json({success:false,error:'Доступно только главному администратору'});
  try { res.json({success:true,data:await require('../lib/yearCoverage').read(req.query.cabinet,String(req.query.year||2026))}); }
  catch(e) { res.status(400).json({success:false,error:e.message}); }
});
router.post('/archive-orders', async (req,res) => {
  if (!require('../lib/accessPolicy').isOwner(req)) return res.status(403).json({success:false,error:'Доступно только главному администратору'});
  try {const {cabinet,rows,kind,from,to,file,preview}=req.body||{},archive=require('../lib/orderArchive');
    const data=kind==='wb'?await archive.saveWb(cabinet,rows,from,to,file,preview):await archive.save(cabinet,rows,kind,file,preview);res.json({success:true,data});}
  catch(e){res.status(400).json({success:false,error:e.message});}
});
router.post('/archive-report', async (req,res) => {
  if (!require('../lib/accessPolicy').isOwner(req)) return res.status(403).json({success:false,error:'Доступно только главному администратору'});
  try {
    const manual=require('../lib/manualFinance');
    const data=await (req.body?.preview ? manual.preview(req.body) : manual.save(req.body));
    res.json({success:true,data});
  } catch(e) { console.error('[Архив отчётов]',e.message); res.status(400).json({success:false,error:e.message}); }
});

router.get('/buyout-prices', async (req, res) => {
  if (!require('../lib/accessPolicy').isOwner(req)) return res.status(403).json({success:false,error:'Доступно только главному администратору'});
  const cabinet = req.query.cabinet;
  if (!canImportBuyoutPrices(cabinet)) return res.status(400).json({success:false,error:'Выберите кабинет Ozon'});
  try {
    res.set('Cache-Control','no-store').json({success:true,data:await require('../lib/historyImport').buyoutPriceImports(cabinet)});
  } catch (e) {
    console.error('[История предельных цен Ozon]',e.message);
    res.status(500).json({success:false,error:'Не удалось загрузить историю отчётов'});
  }
});

// Только агрегаты отчёта, отдельно от начислений. Пропущенные строки прошлой
// загрузки сохраняются, а для расчёта нужна сверка количества с финансами.
router.post('/buyout-prices', async (req,res) => {
  if (!require('../lib/accessPolicy').isOwner(req)) return res.status(403).json({success:false,error:'Доступно только главному администратору'});
  const { cabinet, rows, file } = req.body || {};
  if (!canImportBuyoutPrices(cabinet) || !Array.isArray(rows) || !rows.length || rows.length > 100000) {
    return res.status(400).json({success:false,error:'Нужен отчёт «Начисления» кабинета Ozon с предельными ценами'});
  }
  const valid = rows.every(r => Array.isArray(r) && r.length === 5 && typeof r[0] === 'string' && r[0] >= FIRST_DATE
    && /^\d{4}-\d{2}-\d{2}$/.test(r[0]) && dayjs(r[0]).format('YYYY-MM-DD') === r[0]
    && typeof r[1] === 'string' && /^[1-9]\d{0,14}$/.test(r[1]) && ['sale','return'].includes(r[2])
    && Number.isFinite(r[3]) && r[3] > 0 && r[3] < 1e12 && Number.isInteger(r[4]) && r[4] > 0 && r[4] < 1e8);
  if (!valid) return res.status(400).json({success:false,error:'Проверьте даты, SKU, цены и количество в отчёте'});
  try {
    await ensureFinTables();
    let incomplete = false;
    const sourceFile = typeof file === 'string' ? file.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,255) || null : null;
    const history = require('../lib/historyImport');
    const saved = await history.importHistory('ozon_buyout_price_report_daily',cabinet,rows.map(r => [cabinet,...r]),
      ['cabinet','date','sku','kind','amount','qty'],['cabinet','date','sku','kind'],[],
      {preserveIncompleteDays:true,sourceFile,onIncomplete:()=>{incomplete=true;}});
    res.json({success:true,data:{saved,incomplete}});
  } catch (e) { console.error('[Предельные цены Ozon]',e.message); res.status(500).json({success:false,error:'Не удалось сохранить предельные цены'}); }
});

// GET /api/finance/ops?cabinet=&dateFrom=&dateTo=&bucket=storage — из чего состоит статья
// P&L: исходные операции Ozon (название начисления) по дням и артикулам.
// rows: [d, название операции, offer_id | null (без артикула), сумма, кол-во].
router.get('/ops', async (req, res) => {
  try {
    await ensureFinTables();
    const cabinet = req.query.cabinet || 'defly';
    const bucket = String(req.query.bucket || '');
    if (!BUCKET_KEYS.includes(bucket)) return res.status(400).json({ success: false, error: 'Неизвестная статья' });
    const { from, to, dates } = period(req.query);
    const m = await meta(cabinet);
    const fin = await query(`SELECT date::text d, sku, name, SUM(amount) a, SUM(qty) q FROM finance_effective_daily
      WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY date, sku, name`, [cabinet, from, to]);
    const di = new Map(dates.map((d, i) => [d, i]));
    const rows = [];
    for (const r of fin) {
      if (bucketOf(r.name, cabinet) !== bucket) continue;
      const d = di.get(r.d); if (d === undefined) continue;
      const o = r.sku ? (m.offerBySku.get(String(r.sku)) || `sku:${r.sku}`) : null;
      rows.push([d, r.name, o, r2(num(r.a)), num(r.q)]);
    }
    res.json({ success: true, data: { dates, rows } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

// GET /api/finance/buyout?cabinet=&dateFrom=&dateTo= — заказы по дню заказа:
// [ai, di, ordered, delivered, cancelled, in_progress] + прошлый период.
router.get('/buyout', async (req, res) => {
  try {
    await ensureFinTables();
    const cabinet = req.query.cabinet || 'defly';
    const { from, to, dates } = period(req.query, 45);
    const pFrom = dayjs(from).subtract(dates.length, 'day').format('YYYY-MM-DD'), pTo = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD');
    const m = await meta(cabinet);
    const [cur, prev, range] = await Promise.all([
      query(`SELECT date::text d, offer_id, ordered, delivered, cancelled, in_progress FROM buyout_daily WHERE cabinet = $1 AND date BETWEEN $2 AND $3`, [cabinet, from, to]),
      query(`SELECT offer_id, SUM(ordered)::int o, SUM(delivered)::int d, SUM(cancelled)::int c, SUM(in_progress)::int p FROM buyout_daily
              WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY offer_id`, [cabinet, pFrom, pTo]),
      query(`SELECT MIN(date)::text mn, MAX(date)::text mx FROM buyout_daily WHERE cabinet = $1`, [cabinet]),
    ]);
    const di = new Map(dates.map((d, i) => [d, i]));
    res.json({ success: true, data: {
      dates, articles: m.articles,
      rows: cur.filter(r => di.has(r.d)).map(r => [m.art(r.offer_id), di.get(r.d), num(r.ordered), num(r.delivered), num(r.cancelled), num(r.in_progress)]),
      prev: prev.map(r => [m.art(r.offer_id), num(r.o), num(r.d), num(r.c), num(r.p)]), available: range[0] || null, order: ORDER[cabinet] || [],
    } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

// GET /api/finance/calc-base?cabinet= — база для калькулятора: по каждому
// артикулу всё, что знаем сами (за 30 дней): цена и комиссии из карточки,
// тарифы логистики Ozon, объём, СПП, себестоимость, выкуп, фактические
// начисления, реклама и заказы. Средние по категориям считает страница.
// a: [ai, price, pctFbo, pctFbs, volL, fboDirect, fboDeliv, fboReturn, fbsDirect, fbsDeliv, fbsReturn,
//     spp, cost, ordered30, ordFbs30, delivered, cancelled, saleAmt, saleQty, comm, logi, acq, storOther, ads30, rev30, qty30,
//     commFbo, saleFbo, commFbs, saleFbs, directSum, directTrips, returnSum, returnTrips, cardPrice, sitePrice, sppCheckedAt,
//     adCab30, adCab7, rev7, qty7]
// Выкуп (delivered/cancelled) — за 90 дней, кончая 7 днями назад: по свежим заказам он ещё не известен.
// ДРР прогнозный (считает страница) = расход из рекламного кабинета (оплата за заказ — на дату заказа) /
// (сумма заказов × % выкупа). adCab7/rev7 — то же за 7 дней, для подсказки.
router.get('/calc-base', async (req, res) => {
  try {
    await ensureFinTables();
    const cabinet = req.query.cabinet || 'defly';
    const since = dayjs().subtract(30, 'day').format('YYYY-MM-DD');
    const bFrom = dayjs().subtract(90, 'day').format('YYYY-MM-DD'), bTo = dayjs().subtract(7, 'day').format('YYYY-MM-DD');
    const since7 = dayjs().subtract(7, 'day').format('YYYY-MM-DD');
    const m = await meta(cabinet);
    const today = dayjs().format('YYYY-MM-DD');
    const [prices, disc, costs, ord, buy, fin, adSku, adCpo, an, campaigns, campaignSkuRows, adRows, skuStatRows, cpoRows] = await Promise.all([
      query(`SELECT * FROM product_prices WHERE cabinet = $1`, [cabinet]),
      query(`SELECT offer_id, pct, pct_card, seller_price, card_price, site_price, checked_at FROM product_discount_latest WHERE cabinet = $1`, [cabinet]).catch(() => []),
      query(`SELECT article, cost_price, cabinet FROM product_costs`),
      query(`SELECT offer_id, SUM(ordered)::int o, SUM(COALESCE(ordered_fbs, 0))::int f FROM buyout_daily WHERE cabinet = $1 AND date >= $2 GROUP BY offer_id`, [cabinet, since]),
      query(`SELECT offer_id, SUM(delivered)::int d, SUM(cancelled)::int c FROM buyout_daily WHERE cabinet = $1 AND date BETWEEN $2 AND $3 GROUP BY offer_id`, [cabinet, bFrom, bTo]),
      query(`SELECT sku, name, SUM(amount) a, SUM(qty) q, ${FINANCE_RATE_COLUMNS} FROM finance_effective_daily WHERE cabinet = $1 AND date >= $2 AND sku <> '' GROUP BY sku, name`, [cabinet, since, cabinet === 'licio']),
      query(`SELECT sku, SUM(expense) e, SUM(CASE WHEN date >= $3 THEN expense ELSE 0 END) e7 FROM ad_sku_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date >= $2 GROUP BY sku`, [cabinet, since, since7]).catch(() => []),
      query(`SELECT COALESCE(NULLIF(promoted_sku, 0), sku) sku, SUM(expense) e, SUM(CASE WHEN date >= $3 THEN expense ELSE 0 END) e7 FROM ad_cpo_orders WHERE cabinet = $1 AND platform = 'ozon' AND date >= $2 GROUP BY 1`, [cabinet, since, since7]).catch(() => []),
      query(`SELECT offer_id, SUM(revenue) r, SUM(orders_item) q, SUM(CASE WHEN date >= $3 THEN revenue ELSE 0 END) r7, SUM(CASE WHEN date >= $3 THEN orders_item ELSE 0 END) q7 FROM product_analytics_daily WHERE cabinet = $1 AND platform = 'ozon' AND date >= $2 GROUP BY offer_id`, [cabinet, since, since7]),
      // Расход по артикулу — как на вкладке «Реклама» (allocateAds): оплата за заказ — на дату заказа.
      query(`SELECT campaign_id, matched_offer_id, payment_type, adv_object_type FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]).catch(() => []),
      query(`SELECT campaign_id, sku FROM ad_campaign_skus WHERE cabinet = $1 AND platform = 'ozon' AND sku != 0`, [cabinet]).catch(() => []),
      query(`SELECT date::text AS date, campaign_id, spend, clicks, orders, orders_money FROM ad_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, since, today]).catch(() => []),
      query(`SELECT date::text AS date, campaign_id, sku, clicks, orders, sales, expense FROM ad_sku_stats_daily WHERE cabinet = $1 AND platform = 'ozon' AND date BETWEEN $2 AND $3`, [cabinet, since, today]).catch(() => []),
      query(`SELECT date::text AS date, order_date::text AS order_date, sku, promoted_sku, quantity, cost, expense, COALESCE(to_jsonb(t)->>'kind', '') AS kind
               FROM ad_cpo_orders t WHERE cabinet = $1 AND platform = 'ozon' AND (date BETWEEN $2 AND $3 OR order_date BETWEEN $2 AND $3)`, [cabinet, since, today]).catch(() => []),
    ]);
    const A = new Map();
    const get = o => { const ai = m.art(o); if (!A.has(ai)) A.set(ai, [ai, null, null, null, null, null, null, null, null, null, null, null, null, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, null, null, 0, 0, 0, 0]); return A.get(ai); };
    const known = new Set(m.articles.map(a => a.o));
    const priceAt = new Map();
    for (const r of prices) {
      if (!known.has(r.offer_id)) continue;
      const x = get(r.offer_id);
      x[1] = num(r.seller_price) || num(r.price) || null; priceAt.set(r.offer_id, r.checked_at ? new Date(r.checked_at).getTime() : 0); x[2] = num(r.pct_fbo) || null; x[3] = num(r.pct_fbs) || null;
      x[4] = r.volume_weight != null && num(r.volume_weight) > 0 ? r2(num(r.volume_weight) * 5) : null;
      x[5] = num(r.fbo_direct_max) || null; x[6] = num(r.fbo_deliv) || null; x[7] = num(r.fbo_return) || null;
      x[8] = num(r.fbs_direct_max) || null; x[9] = num(r.fbs_deliv) || null; x[10] = num(r.fbs_return) || null;
    }
    // СПП — с сайта (расширение «Соинвест»): цена с Ozon-картой к цене в кабинете;
    // без карты — если карточной цены нет. Цену в кабинете берём оттуда же, если
    // проверка свежая (цены из таблицы обновляются раз в сутки).
    const fresh = Date.now() - 3 * 86400000;
    for (const r of disc) {
      if (!known.has(r.offer_id)) continue;
      const x = get(r.offer_id);
      const byCard = num(r.card_price) > 0 && num(r.seller_price) > 0 ? Math.round((1 - num(r.card_price) / num(r.seller_price)) * 1000) / 10 : null;
      const pc = r.pct_card != null && num(r.pct_card) > 0 ? num(r.pct_card) : byCard !== null && byCard > 0 ? byCard : r.pct != null ? num(r.pct) : null;
      if (pc !== null) x[11] = pc;
      x[34] = num(r.card_price) || null; x[35] = num(r.site_price) || null; x[36] = r.checked_at ? dayjs(r.checked_at).format('YYYY-MM-DD') : null;
      const at = r.checked_at ? new Date(r.checked_at).getTime() : 0;
      if (at > fresh && at > (priceAt.get(r.offer_id) || 0) && num(r.seller_price) > 0) x[1] = num(r.seller_price);
    }
    for (const r of costs) if ((!r.cabinet || familyOf(r.cabinet) === familyOf(cabinet)) && known.has(r.article) && num(r.cost_price) > 0) get(r.article)[12] = num(r.cost_price);
    for (const r of ord) if (known.has(r.offer_id)) { const x = get(r.offer_id); x[13] = num(r.o); x[14] = num(r.f); }
    for (const r of buy) if (known.has(r.offer_id)) { const x = get(r.offer_id); x[15] = num(r.d); x[16] = num(r.c); }
    for (const r of fin) {
      const o = m.offerBySku.get(String(r.sku)); if (!o) continue;
      const x = get(o), b = bucketOf(r.name, cabinet), a = num(r.a), q = num(r.q);
      const fbs = / FBS$/.test(r.name) ? 1 : / FBO$/.test(r.name) ? 0 : -1;
      if (b === 'commission' && fbs >= 0) x[fbs ? 28 : 26] += num(r.rate_amount);
      if ((b === 'sale' || b === 'return') && fbs >= 0) x[fbs ? 29 : 27] += num(r.rate_amount);
      if (b === 'logistics') {
        // Поездки: прямая логистика (Logistic) — её количество = число отправок.
        if (/return/i.test(r.name)) { x[32] += a; x[33] += /^ReturnFlowLogistic$/i.test(r.name) ? q : 0; }
        else { x[30] += a; x[31] += /^Logistic$/i.test(r.name) ? q : 0; }
      }
      if (b === 'sale') { x[17] += a; x[18] += q; } else if (b === 'return') { x[17] += a; x[18] -= Math.abs(q); }
      else if (b === 'commission') x[19] += a; else if (b === 'logistics') x[20] += a; else if (b === 'acquiring') x[21] += a;
      else if (b === 'ads') x[23] -= a; else if (b !== 'adjustment') x[22] += a;
    }
    const adBy = new Map();
    for (const r of [...adSku, ...adCpo]) {
      const o = m.offerBySku.get(String(r.sku)); if (!o) continue;
      adBy.set(o, (adBy.get(o) || 0) + num(r.e));
    }
    {
      const { allocateAds } = require('./sales');
      const al = allocateAds({ from: since, to: today, campaigns, campaignSkuRows, offerBySku: m.offerBySku, adRows, skuStatRows, cpoRows });
      for (const [key, v] of al.byOfferDate) {
        const i = key.lastIndexOf('|'), o = key.slice(0, i), d = key.slice(i + 1);
        if (!known.has(o) || d < since) continue;
        const x = get(o), e = (v.cpc || 0) + (v.cpo || 0);
        x[37] += e; if (d >= since7) x[38] += e;
      }
    }
    // Реклама: из кабинета (если в начислениях её нет).
    for (const [o, v] of adBy) { const x = get(o); if (!x[23]) x[23] = v; }
    for (const r of an) if (known.has(r.offer_id)) { const x = get(r.offer_id); x[24] = num(r.r); x[25] = num(r.q); x[39] = num(r.r7); x[40] = num(r.q7); }
    res.json({ success: true, data: {
      articles: m.articles, order: ORDER[cabinet] || [], since, preferCardCommission: cabinet !== 'licio',
      a: [...A.values()].map(x => x.map((v, i) => (i && typeof v === 'number' ? r2(v) : v))),
    } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, error: e.message }); }
});

// Доля цены, которую реально платит покупатель (база налогов — письмо ФНС
// от 02.09.2026 № СД-35-3/11693@: доход и НДС — со стоимости после скидки,
// «Баллы за скидки» Ozon доходом не являются). Считается по загруженному
// в «Сверку» отчёту «Начисления»: (Выручка + Программы партнёров) /
// (Выручка + Баллы за скидки + Программы партнёров). Хранится в app_settings.
// POST /api/finance/refresh-prices?cabinet= — кнопка «Обновить цены»: забрать
// свежую вкладку Prices из Google-таблицы (скрипт обновляет её каждые 30 минут),
// так же как кнопка «Обновить» в рекламе.
router.post('/refresh-prices', async (req, res) => {
  const cabinet = req.query.cabinet || req.body?.cabinet || 'defly';
  try {
    const { importPrices, dropSheetCache } = require('../collectors/ads/sheetSync');
    dropSheetCache('Prices');
    const rows = await importPrices(cabinet);
    const at = await query(`SELECT MAX(checked_at) t FROM product_prices WHERE cabinet = $1`, [cabinet]).catch(() => []);
    res.json({ success: true, data: { rows, checkedAt: at[0]?.t || null } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Хранится по периодам: { periods: [{ from, to, total, byOffer, at }] }. Новый
// отчёт заменяет только периоды, которые он целиком покрывает (например,
// октябрь до 26-го заменяет октябрь до 19-го), остальные не трогаются.
// Старый формат (один период без списка) читается как список из одного.
const bsKey = c => `buyer_share:${c}`;
async function bsLoad(cabinet) {
  const r = await query(`SELECT value FROM app_settings WHERE key = $1`, [bsKey(cabinet)]);
  if (!r[0]) return { periods: [] };
  let v; try { v = JSON.parse(r[0].value); } catch (e) { return { periods: [] }; }
  if (Array.isArray(v?.periods)) return v;
  return { periods: v && v.total ? [{ from: v.from, to: v.to, total: v.total, byOffer: v.byOffer || {}, at: v.at }] : [] };
}
async function bsSave(cabinet, v) {
  v.periods.sort((a, b) => (a.from < b.from ? -1 : 1));
  await query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [bsKey(cabinet), JSON.stringify(v)]);
}
router.get('/buyer-share', async (req, res) => {
  try { res.json({ success: true, data: await bsLoad(req.query.cabinet || 'defly') }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
router.post('/buyer-share', async (req, res) => {
  try {
    const { cabinet = 'defly', from, to, total, byOffer, file } = req.body || {};
    if (!(total > 0 && total <= 1)) return res.status(400).json({ success: false, error: 'bad total' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to)) || from > to) return res.status(400).json({ success: false, error: 'Нужен период from..to' });
    const clean = {};
    for (const [o, v] of Object.entries(byOffer || {})) {
      const sh = Number(v?.[0]), w = Number(v?.[1]);
      if (sh > 0 && sh <= 1 && w > 0) clean[String(o).slice(0, 128)] = [Math.round(sh * 1e4) / 1e4, Math.round(w)];
    }
    const cur = await bsLoad(cabinet);
    const replaced = cur.periods.filter(p => p.from >= from && p.to <= to);
    cur.periods = cur.periods.filter(p => !(p.from >= from && p.to <= to));
    cur.periods.push({ from, to, total: Math.round(total * 1e4) / 1e4, byOffer: clean, at: new Date().toISOString(), file: file ? String(file).slice(0, 200) : undefined });
    await bsSave(cabinet, cur);
    res.json({ success: true, data: { ...cur, replaced: replaced.map(p => [p.from, p.to]) } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// POST /buyer-share/delete { cabinet, from, to } — убрать загруженный период.
router.post('/buyer-share/delete', async (req, res) => {
  try {
    const { cabinet = 'defly', from, to } = req.body || {};
    const cur = await bsLoad(cabinet);
    cur.periods = cur.periods.filter(p => !(p.from === from && p.to === to));
    await bsSave(cabinet, cur);
    res.json({ success: true, data: cur });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

module.exports = router;
module.exports.bucketOf = bucketOf;
module.exports.meta = meta;

module.exports.loadPnl = loadPnl;
module.exports.loadCoefs = loadCoefs;

module.exports.loadBuyerShare = bsLoad;
