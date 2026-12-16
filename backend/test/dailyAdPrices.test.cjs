const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeDailyPrices } = require('../src/lib/dailyAdPrices');
const vm = require('node:vm');
const fs = require('node:fs');
test('Средние замеров важнее истории и последнего снимка; пропуски не превращаются в нули', () => {
  const base = { offer_id: 'A', d: '2026-11-06' };
  const result = mergeDailyPrices([{ ...base, seller: '150', client: null }],
    [{ ...base, seller: '130', client: '90' }], [{ ...base, seller: '200', client: '100' }]);
  assert.deepEqual(result.get('A|2026-11-06'), { sellerPrice: 150, clientPrice: 90 });
  assert.equal(result.has('A|2026-11-05'), false);
});
test('Дни и артикулы независимы; недействительные цены исключаются', () => {
  const result = mergeDailyPrices([], [], [
    { offer_id: 'A', d: '2026-11-05', seller: 200, client: 100 },
    { offer_id: 'A', d: '2026-11-06', seller: -1, client: 0 },
    { offer_id: 'B', d: '2026-11-06', seller: 'NaN', client: 50 },
  ]);
  assert.deepEqual(result.get('A|2026-11-06'), { sellerPrice: null, clientPrice: null });
  assert.deepEqual(result.get('B|2026-11-06'), { sellerPrice: null, clientPrice: 50 });
});
test('Все замеры дня учитываются: 100, 100, 160 дают среднее 120; нулевая цена не участвует', async () => {
  let sellerSum = 0, sellerCount = 0, clientSum = 0, clientCount = 0;
  const context = { module: { exports: {} }, require: () => ({ query: async (sql, params) => {
    if (sql.startsWith('INSERT')) {
      sellerSum += params[2]; sellerCount += params[3];
      clientSum += params[4]; clientCount += params[5];
    }
    return [];
  } }) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/lib/dailyAdPrices'), 'utf8'), context);
  for (const seller of [100, 100, 160]) await context.module.exports.recordDailyAdPrices('defly', [{ offer: 'A', seller, card: seller === 160 ? 0 : 80 }]);
  assert.equal(sellerSum / sellerCount, 120);
  assert.equal(clientSum / clientCount, 80);
  assert.equal(clientCount, 2);
});
test('Цены из отправлений ограничены днями сбоя Defly и не заполняют цены витрины', async () => {
  const requested = [];
  const query = async (sql, args) => {
    if (sql.includes('FROM order_feed')) {
      requested.push(args);
      return [{ offer_id: 'A', d: '2026-12-15', price: '13080.75', qty: '4' }];
    }
    if (sql.includes('FROM price_daily')) return [{ offer_id: 'A', d: '2026-12-16', seller: '13479', client: '7087' }];
    return [];
  };
  const context = { module: { exports: {} }, require: id => id === './orderFeed' ? { ensure: async () => {} } : { query } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/lib/dailyAdPrices'), 'utf8'), context);
  const { dailyAdPrices, orderPricesForPriceGap } = context.module.exports;
  await orderPricesForPriceGap('nabauto', '2026-12-12', '2026-12-16');
  await orderPricesForPriceGap('defly', '2026-12-16', '2026-12-17');
  const offers = ['A'];
  const result = await dailyAdPrices('defly', '2026-12-14', '2026-12-16', offers);
  assert.deepEqual(JSON.parse(JSON.stringify(requested)), [['defly', '2026-12-14', '2026-12-15', offers]]);
  assert.deepEqual({ ...result.get('A|2026-12-15') }, { sellerPrice: null, clientPrice: null, orderPrice: 13080.75, orderPriceQty: 4 });
  assert.deepEqual({ ...result.get('A|2026-12-16') }, { sellerPrice: 13479, clientPrice: 7087 });
});
