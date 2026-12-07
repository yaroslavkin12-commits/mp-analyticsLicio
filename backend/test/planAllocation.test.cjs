const assert = require('node:assert/strict');
const test = require('node:test');
const model = import('../../dashboard/src/lib/planComparison.js');
const shops = [
  {id:'defly',platform:'ozon'}, {id:'alex',platform:'ozon'}, {id:'defly_wb',platform:'wb'},
];
const category = 'Чехлы';
const report = target => ({
  dates:Array.from({length:31},(_,i) => '2026-12-' + String(i+1).padStart(2,'0')),
  shops:shops.map(shop => ({...shop,daily:[]})),
  targets:target,
  history:{
    defly:{'2026-11':{orders:60},'2026-10':{orders:5}},
    alex:{'2026-11':{orders:10},'2026-10':{orders:25}},
    defly_wb:{'2026-11':{orders:30},'2026-10':{orders:70}},
  },
});

test('Общая цель распределяется по свежей истории, день и месяц сходятся до магазина', async () => {
  const {allocatePlan,preparePlanComparison,PLAN_METRICS} = await model;
  const data = report({ all:{[category]:{all:{orders:101,payout:7500,allocation:{months:1,weights:{}}}}} });
  const result = allocatePlan(data,category).result;
  assert.deepEqual(result.orders,{all:101,ozon:71,wb:30,defly:61,alex:10,defly_wb:30});
  assert.equal(result.payout.defly_wb,7500);
  const all = preparePlanComparison([data],category,'all');
  const ozon = preparePlanComparison([data],category,'ozon');
  const wb = preparePlanComparison([data],category,'defly_wb');
  assert.equal(all(PLAN_METRICS[0],data.dates).plan,101);
  for (const date of data.dates) {
    assert.equal(all(PLAN_METRICS[0],[date]).plan,ozon(PLAN_METRICS[0],[date]).plan+wb(PLAN_METRICS[0],[date]).plan);
  }
});

test('Ручные доли и цель магазина распределяют остаток без пересчёта его плана', async () => {
  const {allocatePlan} = await model;
  const data = report({ all:{[category]:{
    all:{orders:100,allocation:{months:3,weights:{wb:40}}},
    ozon:{orders:60,allocation:{months:1,weights:{alex:75}}},
  }}, defly:{[category]:{ozon:{orders:20}}} });
  const {result,conflicts} = allocatePlan(data,category);
  assert.deepEqual(result.orders,{all:100,ozon:60,wb:40,defly:20,alex:40,defly_wb:40});
  assert.equal(conflicts,0);
  data.targets.all[category].ozon.orders = 10;
  assert.ok(allocatePlan(data,category).conflicts);
});

test('Фиксированная ручная доля применяется среди автоматических кабинетов в процентах', async () => {
  const {allocatePlan} = await model;
  const data = report({ all:{[category]:{all:{orders:100,allocation:{months:1,weights:{wb:40,alex:60}}}}} });
  const {result} = allocatePlan(data,category);
  assert.deepEqual(result.orders,{all:100,ozon:60,wb:40,defly:24,alex:36,defly_wb:40});
});
