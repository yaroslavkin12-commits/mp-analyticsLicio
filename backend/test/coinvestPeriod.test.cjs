const assert = require('node:assert/strict');
const test = require('node:test');
const model = import('../../dashboard/src/lib/ozonCoinvest.js');

test('Выбранный период использует последний замер до начала и последний замер в периоде', async () => {
  const { coinvestPeriodChanges, summarizeCoinvestChanges } = await model;
  const changes = coinvestPeriodChanges({
    dates: ['2026-12-01', '2026-12-02', '2026-12-03'],
    base: [['A', 25, 30], ['B', 35, 40]],
    rows: [['A', 0, 27, 32], ['A', 2, 29, 34], ['C', 0, 45, 50], ['C', 2, 43, 48], ['D', 1, 25, 30]],
  });
  assert.deepEqual(changes.get('A'), { bank: 4, card: 4 });
  assert.deepEqual(changes.get('B'), { bank: 0, card: 0 });
  assert.deepEqual(changes.get('C'), { bank: -2, card: -2 });
  assert.equal(changes.has('D'), false);
  assert.deepEqual(summarizeCoinvestChanges(['A','B','C','D'].map(o => ({o})),changes), {bank: 2/3, card: 2/3, cards: 3, up: 1, down: 1});
});

test('Нет начального замера за один день или цены с Ozon Картой — нет сравнения', async () => {
  const { coinvestPeriodChanges } = await model;
  const changes = coinvestPeriodChanges({ dates:['2026-12-01'], base:[['A',30,null]], rows:[['A',0,35,40], ['B',0,30,40]] });
  assert.deepEqual(changes.get('A'), {bank:5,card:null});
  assert.equal(changes.has('B'),false);
});
