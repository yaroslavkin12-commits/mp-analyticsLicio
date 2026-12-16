const { query } = require('../db');
const PRICE_GAP_FROM = '2026-12-13';
const PRICE_GAP_TO = '2026-12-15';
let ready;
function ensureDailyAdPrices() {
  if (!ready) ready = query(`CREATE TABLE IF NOT EXISTS ad_price_samples_daily (
    cabinet TEXT NOT NULL, offer_id TEXT NOT NULL, date DATE NOT NULL,
    seller_sum NUMERIC NOT NULL DEFAULT 0, seller_count INTEGER NOT NULL DEFAULT 0,
    client_sum NUMERIC NOT NULL DEFAULT 0, client_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cabinet, offer_id, date))`).catch(e => { ready = null; throw e; });
  return ready;
}
const positive = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
async function recordDailyAdPrices(cabinet, rows) {
  if (cabinet === 'licio') return;
  await ensureDailyAdPrices();
  // Каждый полученный замер имеет одинаковый вес, включая неизменившуюся цену.
  // Один артикул в ответе источника учитываем один раз.
  const unique = [...new Map(rows.filter(r => r.offer).map(r => [r.offer, r])).values()];
  for (let i = 0; i < unique.length; i += 500) {
    const params = [cabinet], tuples = unique.slice(i, i + 500).map(r => {
      const s = positive(r.seller), c = positive(r.card);
      const values = [r.offer, s || 0, s ? 1 : 0, c || 0, c ? 1 : 0].map(v => { params.push(v); return '$' + params.length; });
      return `($1,${values[0]},(NOW() AT TIME ZONE 'Europe/Moscow')::date,${values.slice(1).join(',')})`;
    });
    await query(`INSERT INTO ad_price_samples_daily (cabinet, offer_id, date, seller_sum, seller_count, client_sum, client_count)
      VALUES ${tuples.join(',')} ON CONFLICT (cabinet, offer_id, date) DO UPDATE SET
      seller_sum = ad_price_samples_daily.seller_sum + EXCLUDED.seller_sum,
      seller_count = ad_price_samples_daily.seller_count + EXCLUDED.seller_count,
      client_sum = ad_price_samples_daily.client_sum + EXCLUDED.client_sum,
      client_count = ad_price_samples_daily.client_count + EXCLUDED.client_count`, params);
  }
}
function mergeDailyPrices(samples, history, daily) {
  const result = new Map();
  // Приоритет: все новые замеры → сохранённая история изменений → единственный дневной снимок.
  for (const rows of [daily, history, samples]) for (const r of rows) {
    const key = `${r.offer_id}|${r.d}`, prev = result.get(key) || {};
    result.set(key, { sellerPrice: positive(r.seller) ?? prev.sellerPrice ?? null,
      clientPrice: positive(r.client) ?? prev.clientPrice ?? null });
  }
  return result;
}
function priceGapDays(cabinet, from, to) {
  if (cabinet !== 'defly') return [];
  return [PRICE_GAP_FROM, '2026-12-14', PRICE_GAP_TO].filter(date => date >= from && date <= to);
}

// Цены из отправлений за время сбоя сбора витрины. Источник не хранит
// цену с Ozon Картой, поэтому для витрины и СПП эти значения не используются.
async function orderPricesForPriceGap(cabinet, from, to, offers = null) {
  const days = priceGapDays(cabinet, from, to);
  if (!days.length || offers?.length === 0) return [];
  await require('./orderFeed').ensure();
  return query(`SELECT f.offer_id, (f.created_at AT TIME ZONE 'Europe/Moscow')::date::text AS d,
    SUM(f.price * f.qty) / SUM(f.qty) AS price, SUM(f.qty) AS qty
    FROM order_feed f
    WHERE f.cabinet=$1 AND f.created_at >= ($2::date::timestamp AT TIME ZONE 'Europe/Moscow')
      AND f.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow')
      AND f.price > 0 AND f.qty > 0 AND NULLIF(f.offer_id, '') IS NOT NULL
      AND f.status IS DISTINCT FROM 'cancelled'
      AND ($4::text[] IS NULL OR f.offer_id=ANY($4::text[]))
      AND NOT EXISTS (
        SELECT 1 FROM self_buyouts s
        WHERE s.cabinet=f.cabinet AND s.posting_number=f.posting_number AND s.sku=f.sku
      )
    GROUP BY f.offer_id, (f.created_at AT TIME ZONE 'Europe/Moscow')::date
    ORDER BY f.offer_id, d`, [cabinet, days[0], days.at(-1), offers]);
}

async function dailyAdPrices(cabinet, from, to, offers) {
  if (!offers.length || cabinet === 'licio') return new Map();
  await ensureDailyAdPrices();
  const args = [cabinet, from, to, offers];
  const [samples, history, daily, orderPrices] = await Promise.all([
    query(`SELECT offer_id, date::text d, seller_sum / NULLIF(seller_count,0) seller,
      client_sum / NULLIF(client_count,0) client FROM ad_price_samples_daily
      WHERE cabinet=$1 AND date BETWEEN $2::date AND $3::date AND offer_id=ANY($4::text[])`, args),
    query(`SELECT offer_id, (collected_at + INTERVAL '3 hours')::date::text d,
      AVG(NULLIF(marketing_seller_price,0)) seller, AVG(NULLIF(marketing_oa_price,0)) client
      FROM product_discount_history WHERE cabinet=$1 AND platform='ozon'
      AND collected_at >= $2::date - INTERVAL '3 hours' AND collected_at < $3::date + INTERVAL '21 hours'
      AND offer_id=ANY($4::text[]) GROUP BY offer_id, (collected_at + INTERVAL '3 hours')::date`, args),
    query(`SELECT offer_id, date::text d, seller, card client FROM price_daily
      WHERE cabinet=$1 AND date BETWEEN $2::date AND $3::date AND offer_id=ANY($4::text[])`, args),
    orderPricesForPriceGap(cabinet, from, to, offers),
  ]);
  const result = mergeDailyPrices(samples, history, daily);
  for (const row of orderPrices) {
    const key = `${row.offer_id}|${row.d}`;
    const prices = result.get(key) || { sellerPrice: null, clientPrice: null };
    result.set(key, { ...prices, orderPrice: Number(row.price), orderPriceQty: Number(row.qty) });
  }
  return result;
}
module.exports = { recordDailyAdPrices, dailyAdPrices, mergeDailyPrices, priceGapDays, orderPricesForPriceGap };
