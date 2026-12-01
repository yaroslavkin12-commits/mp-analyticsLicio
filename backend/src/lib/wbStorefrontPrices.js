const { query } = require('../db');
const { listCabinets } = require('../config/cabinets');
const bridge = require('./wbBridge');

let ready;
function ensure() {
  ready ||= query(`CREATE TABLE IF NOT EXISTS wb_storefront_prices (
    cabinet text NOT NULL, nm_id bigint NOT NULL, hour timestamptz NOT NULL,
    captured_at timestamptz NOT NULL, seller_price numeric(12,2) NOT NULL,
    wallet_price numeric(12,2) NOT NULL, PRIMARY KEY (cabinet, hour, nm_id)
  )`).then(() => query(`CREATE INDEX IF NOT EXISTS wb_storefront_latest
    ON wb_storefront_prices (cabinet, nm_id, hour DESC)`))
    .catch(error => { ready = null; throw error; });
  return ready;
}

const validId = id => /^[1-9]\d{0,14}$/.test(String(id));
const validPrice = n => Number.isFinite(n) && n > 0 && n < 1e9;

async function sellers() {
  const cabinets = listCabinets().filter(c => c.platform === 'wb' && (c.connected || c.id === bridge.CABINET));
  return Promise.all(cabinets.map(async ({ id }) => {
    const data = (await bridge.forCabinet(id).read({ kinds: ['catalog', 'prices'] }));
    const listed = new Set((data.find(s => s.kind === 'catalog')?.rows || [])
      .filter(row => !row.archived && validId(row.nmId)).map(row => String(row.nmId)));
    const prices = new Map((data.find(s => s.kind === 'prices')?.rows || [])
      .filter(row => validPrice(Number(row.price)) && listed.has(String(row.nmId)))
      .map(row => [String(row.nmId), Number(row.price)]));
    return { cabinet: id, prices };
  }));
}

async function targets() {
  return [...new Set((await sellers()).flatMap(({ prices }) => [...prices.keys()]))].sort();
}

async function save(items) {
  const actual = new Map(items.filter(row => row && validId(row.nmId) && validPrice(row.walletPrice))
    .map(row => [String(row.nmId), row.walletPrice]));
  if (!actual.size) return 0;
  const rows = [];
  for (const { cabinet, prices } of await sellers()) {
    for (const [nmId, walletPrice] of actual) {
      const sellerPrice = prices.get(nmId);
      if (sellerPrice != null) rows.push([cabinet, nmId, sellerPrice, walletPrice]);
    }
  }
  if (!rows.length) return 0;
  await ensure();
  await query(`INSERT INTO wb_storefront_prices (cabinet, nm_id, hour, captured_at, seller_price, wallet_price)
    SELECT cabinet, nm_id, date_trunc('hour', statement_timestamp()), statement_timestamp(), seller_price, wallet_price
    FROM unnest($1::text[], $2::bigint[], $3::numeric[], $4::numeric[]) AS x(cabinet, nm_id, seller_price, wallet_price)
    ON CONFLICT (cabinet, hour, nm_id) DO UPDATE SET captured_at = EXCLUDED.captured_at,
    seller_price = EXCLUDED.seller_price, wallet_price = EXCLUDED.wallet_price
    WHERE wb_storefront_prices.captured_at <= EXCLUDED.captured_at`,
    [0, 1, 2, 3].map(i => rows.map(row => row[i])));
  return new Set(rows.map(row => row[1])).size;
}

async function history(cabinet, dates) {
  if (!dates.length) return [];
  await ensure();
  return query(`SELECT nm_id, to_char(day, 'YYYY-MM-DD') AS day,
      SUM(seller_price) AS seller, SUM(wallet_price) AS buyer, COUNT(*) AS count
    FROM (
      SELECT nm_id, (captured_at AT TIME ZONE 'Europe/Moscow')::date AS day, seller_price, wallet_price
      FROM wb_storefront_prices
      WHERE cabinet = $1 AND hour >= ($2::date::timestamp AT TIME ZONE 'Europe/Moscow')
        AND hour < (($3::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow')
    ) AS prices GROUP BY nm_id, day`, [cabinet, dates[0], dates.at(-1)]);
}

async function latest(cabinet) {
  await ensure();
  return query(`SELECT DISTINCT ON (nm_id) nm_id, wallet_price, seller_price, captured_at
    FROM wb_storefront_prices WHERE cabinet = $1 ORDER BY nm_id, hour DESC`, [cabinet]);
}

module.exports = { targets, save, history, latest };
