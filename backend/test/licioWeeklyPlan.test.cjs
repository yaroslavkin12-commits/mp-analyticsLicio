const assert = require('node:assert/strict');
const test = require('node:test');
const model = import('../../dashboard/src/lib/licioWeeklyModel.js');

const name = 'Футболки';
function source(date, count, buyouts, payout) {
  return {
    orderDays: [date], finance: { mn: date, mx: date }, financialPayout: true,
    rows: { [name]: { [date]: { orders: count, buyouts, payout } } },
  };
}

test('Суммарное поступление за выкуп взвешивается по выкупам и не включает неизвестные финансы как ноль', async () => {
  const { buildLicioWeekly } = await model;
  const to = '2027-02-01';
  const data = { to, markets: { ozon: source(to, 5, 1, 200), wb: source(to, 7, 3, 300) } };
  const make = market => buildLicioWeekly('2027-02', [name], {}, data, market).total.weeks[0];
  assert.equal(make('all').fact.orders, 12);
  assert.equal(make('all').fact.average, 125);
  assert.equal(make('ozon').fact.average, 200);
  assert.equal(make('wb').fact.average, 100);
  data.markets.wb.financialPayout = false;
  assert.equal(make('all').fact.buyouts, 4);
  assert.equal(make('all').fact.payout, null);
  assert.equal(make('all').fact.average, null);
  assert.equal(make('ozon').fact.payout, 200);
});

test('Планы недель складываются в месячный, темп использует только прошедшие дни, цех учитывается один раз', async () => {
  const { buildLicioWeekly } = await model;
  const plan = {
    ozon: { [name]: { orders: 11, buyouts: 7, average: 100 } },
    wb: { [name]: { orders: 19, buyouts: 13, average: 200 } },
    workshop: { [name]: { plan: 31, fact: 29 } },
  };
  const coverage = { orderDays: ['2027-01-01', '2027-01-02', '2027-01-03'] };
  const actual = { to: '2027-01-03', markets: { ozon: coverage, wb: coverage } };
  const { weeks, total } = buildLicioWeekly('2027-01', [name], plan, actual, 'all');
  assert.equal(weeks.length, 5);
  assert.equal(weeks[4].label, '29–31');
  assert.equal(total.weeks.reduce((sum, week) => sum + week.plan.orders, 0), 30);
  assert.equal(total.weeks.reduce((sum, week) => sum + week.plan.payout, 0), 3300);
  assert.equal(total.weeks[0].expected.orders, 3);
  assert.equal(total.weeks[1].expected.orders, undefined);
  assert.equal(total.month.plan.workshop, 31);
  assert.equal(total.month.fact.workshop, 29);
});
