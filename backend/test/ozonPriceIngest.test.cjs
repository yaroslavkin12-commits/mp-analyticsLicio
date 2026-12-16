const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

test('Повтор артикула из Ozon даёт одну текущую цену и один дневной замер', async () => {
  let ingest;
  const writes = [];
  const snapshots = [];
  const mocks = {
    express: { Router: () => ({ get() {}, post(path, handler) { if (path === '/ingest') ingest = handler; } }) },
    '../config/cabinets': { CABINETS: {} },
    '../db': {
      async query(sql, params) {
        if (sql.includes('FROM ad_product_stocks')) {
          return [{ offer_id: 'V015-5-2KR', product_id: 100 }, { offer_id: 'B', product_id: 200 }];
        }
        if (sql.startsWith('INSERT INTO')) writes.push(Array.from(params));
        return [];
      },
    },
    '../lib/priceEvents': {
      async recordPrices(cabinet, rows) {
        assert.equal(cabinet, 'defly');
        snapshots.push(...Array.from(rows, row => ({ ...row })));
      },
    },
  };
  runInNewContext(readFileSync(require.resolve('../src/routes/discounts'), 'utf8'), {
    require: name => mocks[name] || {},
    module: { exports: {} },
    process: { env: {} },
    console: { log() {}, error() {} },
  });
  let status = 200, result;
  await ingest({ body: { cabinet: 'defly', items: [
    { item_id: 100, marketing_seller_price: 13000, marketing_oa_price: 6800 },
    { item_id: 200, marketing_seller_price: 2000, marketing_oa_price: 1500 },
    { item_id: 100, marketing_seller_price: 14000, marketing_oa_price: 7000 },
    { item_id: 999, marketing_seller_price: 9000 },
  ] } }, {
    status(code) { status = code; return this; },
    json(value) { result = value; },
  });
  assert.equal(status, 200);
  assert.equal(result.success, true);
  assert.deepEqual({ ...result.data }, { received: 4, matched: 2, historyRows: 2, alerts: 0 });
  assert.deepEqual(writes.map(params => params.length), [24, 24]);
  assert.deepEqual([writes[0][1], writes[0][13]], ['V015-5-2KR', 'B']);
  assert.deepEqual([writes[1][2], writes[1][14]], ['V015-5-2KR', 'B']);
  assert.deepEqual(snapshots, [
    { offer: 'V015-5-2KR', seller: 14000, card: 7000 },
    { offer: 'B', seller: 2000, card: 1500 },
  ]);
});
