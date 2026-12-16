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

test('Отложенный замер сохраняет исходное время и подтверждается один раз после записи', async () => {
  let ingest, receipt, pendingReceipt, failSnapshot = true;
  const statements = [], samples = [];
  const client = {
    async query(sql, params) {
      statements.push(sql);
      if (sql === 'COMMIT') { receipt = pendingReceipt || receipt; pendingReceipt = null; }
      if (sql === 'ROLLBACK') pendingReceipt = null;
      if (sql.startsWith('SELECT matched')) return { rows: receipt ? [receipt] : [] };
      if (sql.includes('FROM ad_product_stocks')) return { rows: [{ offer_id: 'A', product_id: 100 }] };
      if (sql.startsWith('INSERT INTO ozon_price_receipts')) pendingReceipt = { matched: params[2] };
      // Текущая цена была собрана позже, поэтому возврата из UPDATE нет.
      return { rows: [] };
    },
    release() {},
  };
  const mocks = {
    express: { Router: () => ({ get() {}, post(path, handler) { if (path === '/ingest') ingest = handler; } }) },
    '../config/cabinets': { CABINETS: {} },
    '../db': { query: async () => [], getPool: () => ({ connect: async () => client }) },
    '../lib/dailyAdPrices': { ensureDailyAdPrices: async () => {} },
    '../lib/priceEvents': {
      ensurePriceDaily: async () => {},
      async recordPrices(cabinet, rows, { collectedAt, strict }) {
        assert.equal(strict, true);
        assert.equal(cabinet, 'defly');
        if (failSnapshot) throw Error('Таблица замеров недоступна');
        samples.push([rows[0].seller, collectedAt.toISOString()]);
      },
    },
  };
  runInNewContext(readFileSync(require.resolve('../src/routes/discounts'), 'utf8'), {
    require: name => mocks[name] || {},
    module: { exports: {} },
    process: { env: {} },
    console: { log() {}, error() {} },
  });
  const snapshotId = 'c025a429-e5b3-4f20-a7c8-0301bc282e40', collectedAt = '2026-12-15T20:45:00.000Z';
  const body = { cabinet: 'defly', snapshotId, collectedAt, items: [{ item_id: 100, marketing_seller_price: 13000 }] };
  const send = async () => {
    let status = 200, result;
    await ingest({ body }, { status(code) { status = code; return this; }, json(value) { result = value; } });
    return { status, result };
  };
  assert.equal((await send()).status, 500);
  assert.equal(receipt, undefined);
  assert.equal(statements.at(-1), 'ROLLBACK');
  failSnapshot = false;
  assert.equal((await send()).result.snapshotId, snapshotId);
  assert.equal((await send()).result.snapshotId, snapshotId);
  assert.deepEqual(samples, [[13000, collectedAt]]);
  assert.equal(statements.filter(s => s.startsWith('INSERT INTO ozon_price_receipts')).length, 1);
  assert.equal(statements.filter(s => s.startsWith('INSERT INTO product_discount_history')).length, 0);
});
