const { ORDER } = require('./categories');

const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;

module.exports = function wbDiscounts(datasets, articles, dates, prefs, daily = [], latest = []) {
  const sources = new Map(datasets.map(source => [source.kind, source]));
  const items = articles.map(({ o, n, cat, sku }) => ({ o, n, cat, sku, sellerNow: null, days: {}, storefront: {}, storefrontNow: null }));
  const byOffer = new Map(items.map(item => [item.o.toLowerCase(), item]));
  const bySku = new Map((sources.get('catalog')?.rows || []).map(row => [String(row.nmId), byOffer.get(String(row.offer || '').toLowerCase())]));
  for (const article of articles) if (article.sku && !bySku.has(article.sku)) bySku.set(article.sku, byOffer.get(article.o.toLowerCase()));
  const itemOf = row => bySku.get(String(row.nmId)) || byOffer.get(String(row.offer || '').toLowerCase());

  for (const row of sources.get('prices')?.rows || []) {
    const item = itemOf(row);
    const price = positive(row.price);
    if (item && price !== null) item.sellerNow = Math.min(item.sellerNow ?? price, price);
  }
  for (const row of sources.get('orders')?.rows || []) {
    if (row.date < dates[0] || row.date > dates.at(-1) || row.cancelled || prefs.self[`${row.srid || row.id}|${row.nmId}`]) continue;
    const item = itemOf(row);
    const seller = positive(row.price), buyer = positive(row.customerPrice);
    if (!item || seller === null || buyer === null) continue;
    const day = item.days[row.date] ||= [0, 0, 0];
    day[0] += seller;
    day[1] += buyer;
    day[2]++;
  }
  for (const row of daily) {
    const item = itemOf({ nmId: row.nm_id });
    if (!item) continue;
    const value = item.storefront[row.day] ||= [0, 0, 0];
    value[0] += Number(row.seller);
    value[1] += Number(row.buyer);
    value[2] += Number(row.count);
  }
  for (const row of latest) {
    const item = itemOf({ nmId: row.nm_id });
    if (item && (!item.storefrontNow || new Date(row.captured_at) > new Date(item.storefrontNow.at))) {
      item.storefrontNow = { seller: Number(row.seller_price), buyer: Number(row.wallet_price), at: row.captured_at };
    }
  }
  return { dates, items, order: ORDER.defly, pricesAt: sources.get('prices')?.meta.collectedAt || null };
};
