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

test('Количество WB фиксируется отдельно для заказов и выкупов и оставляет Ozon остаток', async () => {
  const {allocatePlan,preparePlanComparison,PLAN_METRICS} = await model;
  const data = report({ all:{[category]:{all:{orders:101,buyouts:80,allocation:{
    months:1,weights:{wb:40},quantities:{orders:{wb:32,defly:60},buyouts:{defly_wb:25}},
  }}}} });
  const result = allocatePlan(data,category).result;
  assert.deepEqual(result.orders,{all:101,ozon:69,wb:32,defly:60,alex:9,defly_wb:32});
  assert.equal(result.buyouts.wb,25);
  assert.equal(result.buyouts.ozon,55);
  const wb = preparePlanComparison([data],category,'wb');
  assert.equal(wb(PLAN_METRICS[0],data.dates).plan,32);
});

test('Отдельное количество кабинета видно в итогах WB без общей цели', async () => {
  const {allocatePlan,preparePlanComparison,PLAN_METRICS} = await model;
  const data = report({ all:{[category]:{wb:{allocation:{
    months:1,weights:{},quantities:{orders:{defly_wb:31}},
  }}}} });
  data.shops.push({id:'alex_wb',platform:'wb',daily:[]});
  const result = allocatePlan(data,category).result.orders;
  assert.equal(result.wb,31);
  assert.equal(result.all,31);
  assert.equal(result.alex_wb,null);
  assert.equal(result.ozon,null);
  const wb = preparePlanComparison([data],category,'wb');
  assert.equal(wb(PLAN_METRICS[0],data.dates).plan,31);
  assert.equal(wb(PLAN_METRICS[0],data.dates.slice(0,7)).plan,7);
});

test('Направление складывает выкупы и учитывает поступления категории без выкупов', async () => {
  const {combinePlanComparisons,preparePlanComparison,PLAN_METRICS} = await model;
  const date = '2026-12-01';
  const make = (path, count, target, qty, payout) => {
    const data = report({all:{[path]:{all:{buyouts:count,payout:target}}}});
    data.shops = [{id:'defly',platform:'ozon',daily:[{date,buyouts:qty,payout}]}];
    return preparePlanComparison([data],path,'all');
  };
  const group = combinePlanComparisons([
    make('Дефлекторы / 2D',310,1000,10,12000),
    make('Дефлекторы / 3D',620,1600,0,-2000),
  ]);
  const buyouts = group(PLAN_METRICS.find(metric=>metric.id==='buyouts'),[date]);
  const payout = group(PLAN_METRICS.find(metric=>metric.id==='payout'),[date]);
  assert.equal(buyouts.plan,30);
  assert.equal(buyouts.fact,10);
  assert.equal(payout.plan,1400);
  assert.equal(payout.fact,1000);
  assert.equal(payout.difference,-400);
});
