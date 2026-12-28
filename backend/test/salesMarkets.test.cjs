const assert = require('node:assert/strict');
const test = require('node:test');

const dates = ['2026-11-24','2026-11-25'];
const article = (o,n) => ({o,n,cat:'Дефлекторы / Окна',sku:'1012',st:5});
const allowed = new Map([['A-1',{path:'Дефлекторы / Окна'}],['AA-1',{path:'Дефлекторы / Окна'}]]);
const articles = [article('A-1','Дефлектор'),article('AA-1','Другой'),article('hidden','Закрытый')];
const sales = {dates,articles,rows:[[0,0,100,10,3,3,300,30,3,4,1],[1,0,200,20,6,9,900,60,6,8,2],[2,0,300,30,9,12,1200,12,2,2,1]]};
const pnl = {dates,articles,ads:[],noSku:[],cost:[],available:{mn:dates[0],mx:dates[0]},buckets:['sale','return','commission'],
  rows:[[0,0,0,280,3],[0,0,1,-90,-1],[0,0,2,-60,3],[1,0,0,200,2],[2,0,0,100,1]]};
const mock = (name,exports) => { require.cache[require.resolve(name)] = {exports}; };
mock('../src/db', {query:async(sql, [,from,to] = []) => sql.includes('SELECT DISTINCT date::text AS day')
  ? dates.filter(day => day === dates[0] && day >= from && day <= to).map(day => ({day}))
  : [{from:dates[0],to:dates[1]}]});
mock('../src/config/cabinets', {listCabinets:()=>[
  {id:'defly',label:'Defly',platform:'ozon',family:'defly',connected:true},
  {id:'nabauto_wb',label:'NABauto WB',platform:'wb',family:'defly',connected:true},
  {id:'alex',label:'Alex',platform:'ozon',family:'defly',connected:true},
]});
mock('../src/routes/sales', {loadSales:async()=>sales});
mock('../src/routes/finance', {loadPnl:async({cabinet,dateFrom})=>cabinet==='alex' && dateFrom===dates[0]
  ? {...pnl,buyoutPrices:[[0,0,280,3],[0,0,null,-1],[1,0,200,2]]}
  : pnl});
mock('../src/lib/taxSettings', {getTaxSettings:async()=>({effectiveRate:0})});
mock('../src/lib/wbBridge', {forCabinet:()=>({read:async()=>[],readFinance:async()=>({})})});
mock('../src/lib/wbViews', {
  preferences:async()=>({}),
  build:()=>({sales:()=>({...sales,rows:[[0,0,0,0,0,2,250]],coverage:{orders:{from:dates[0],to:dates[0]},sales:{from:dates[0],to:dates[1]}}}),pnl:()=>pnl,
    operationalPnl:()=>({...pnl,rows:[[0,0,0,700,7],[0,1,0,180,2],[0,1,1,-80,-1]]})}),
});
const {load,planFacts} = require('../src/lib/salesMarkets');

test('Сравнение суммирует точный артикул отдельно по кабинетам и сохраняет пробелы в истории', async () => {
  const data = await load({dateFrom:dates[0],dateTo:dates[1],search:'a-1'}, {defly:{allowed},nabauto_wb:{allowed}});
  assert.deepEqual(data.shops.map(s=>s.id),['defly','nabauto_wb']);
  assert.deepEqual(data.shops[0].daily,[[3,300,2,190],[0,0,null,null]]);
  assert.deepEqual(data.shops[1].daily,[[2,250,2,190],[null,null,null,null]]);
  assert.equal(data.matched,true);
  assert.equal(data._categoryFiltered,true);
});

test('Артикулы вне разрешённых категорий не попадают в сравнение и подсказки', async () => {
  const data = await load({dateFrom:dates[0],dateTo:dates[1],search:'hidden'}, {defly:{allowed}});
  assert.equal(data.matched,false);
  assert.deepEqual(data.options,[]);
  assert.deepEqual(data.shops[0].daily[0],[0,0,0,0]);
  await assert.rejects(load({dateFrom:'2026-02-31',dateTo:dates[1]}), {status:400});
});

test('Расширенная аналитика ограничивает кабинеты, категории и рекламные метрики разрешённым ассортиментом', async () => {
  const seat = new Map([['A-1', {path:'Чехлы / Чехлы на сиденья'}]]);
  const data = await load({dateFrom:dates[0],dateTo:dates[1],layout:'full',market:'ozon'}, {
    defly:{allowed:seat},nabauto_wb:{allowed},
  });
  assert.equal(data._categoryFiltered,true);
  assert.deepEqual(data.shops.map(s=>s.id),['defly']);
  const [shop] = data.shops;
  assert.deepEqual(shop.daily[0],[3,300,2,190,33,1,30,3,100,10,3,190,2,0]);
  assert.deepEqual(shop.daily[1].slice(0,4),[0,0,null,null]);
  assert.deepEqual(shop.categories.map(g=>g.path),['Чехлы','Чехлы / Чехлы на сиденья']);
  assert.deepEqual(shop.categories[1].daily,shop.daily);
  assert.deepEqual(shop.articles.map(a=>[a.o,a.sku,a.stock]),[['A-1','1012',5]]);
  assert.ok(shop.previous.every(row=>row.every(v=>v === null)));
});


test('Общая РНП складывает заказы Ozon и WB по точному артикулу даже без воронки WB', async () => {
  const params = {dateFrom:dates[0],dateTo:dates[1],layout:'rnp',search:'a-1'};
  const scope = {defly:{allowed},nabauto_wb:{allowed}};
  const data = await load(params, scope);
  assert.deepEqual(data.shops.map(shop => shop.daily.map(day => day[0])), [[3,null],[2,null]]);
  assert.equal(data.shops.reduce((total, shop) => total + shop.daily[0][0], 0),5);
  assert.equal(data.shops[0].daily[0][8],100);
  assert.equal(data.shops[1].daily[0][8],null);
  const wb = await load({...params,market:'wb'}, scope);
  assert.deepEqual(wb.shops.map(shop => shop.daily),[data.shops[1].daily]);
  const hidden = await load({...params,search:'hidden'},scope);
  assert.equal(hidden.matched,false);
  assert.deepEqual(hidden.options,[]);
});


test('Средний чек учитывает сумму и количество только выкупов с известной ценой', async () => {
  const data = await load({dateFrom:dates[0],dateTo:dates[1],layout:'full',market:'ozon'}, {alex:{allowed}});
  const [shop] = data.shops;
  assert.deepEqual(shop.daily[0].slice(11),[480,5,1]);
  assert.deepEqual(shop.categories[1].daily[0].slice(11),[480,5,1]);
  assert.deepEqual(shop.articles[0].totals.slice(11),[280,3,1]);
  assert.deepEqual(shop.daily[1].slice(11),[null,null,null]);
});


test('План берёт выкупы и сумму продаж WB из дневной ленты только за даты без финансового отчёта', async () => {
  const shop = {id:'nabauto_wb',label:'NABauto WB',platform:'wb'};
  const data = await planFacts([shop], dates, 'Дефлекторы / Окна', null, {detailed:true});
  const [booked, recent] = data.shops[0].daily;
  assert.equal(booked.buyouts, 5);
  assert.ok(Number.isFinite(booked.payout));
  assert.equal(recent.buyouts, 1);
  assert.equal(recent.buyoutRub, 100);
  assert.equal(recent.payout, null);
});
