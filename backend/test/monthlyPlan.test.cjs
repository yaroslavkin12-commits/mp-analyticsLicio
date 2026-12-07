const assert = require('node:assert/strict');
const test = require('node:test');
const shops = [
  { id:'defly', label:'Defly', platform:'ozon', family:'defly', connected:true },
  { id:'defly_wb', label:'Defly WB', platform:'wb', family:'defly', connected:true },
];
const mock = (path, exports) => { require.cache[require.resolve(path)] = {exports}; };
const values = new Map();
mock('../src/config/cabinets',{listCabinets:() => shops});
mock('../src/lib/ozonPlanData',{validMonth:() => true,cutoff:() => '2026-12-07'});
mock('../src/lib/salesMarkets',{planHistory:async () => ({defly:{'2026-11':{orders:7}}}),planFacts:async shops => ({shops:shops.map(shop => ({...shop,daily:[],byPath:{}})),categories:[]})});
mock('../src/db',{query:async (sql,args) => {
  if (sql.includes('unnest')) return [...values].filter(([key]) => args[0].some(p => key.startsWith(p))).map(([key,value]) => ({key,value:JSON.stringify(value)}));
  const [key,payload,expected = 0] = args;
  assert.ok([...key].length <= 128);
  const old = values.get(key);
  if ((old?.revision ?? 0) !== expected || (expected && !old)) return [];
  const value = {...old,...JSON.parse(payload)};
  values.set(key,value);
  return [{value:JSON.stringify(value)}];
}});
const router = require('../src/routes/monthlyPlan');
async function request(method, input, categoryContexts) {
  const handler = router.stack.find(l => l.route.methods[method]).route.stack[0].handle;
  let code = 200, response;
  await handler({body:input,query:input,categoryContexts},{set(){},status(value){code=value;return this;},json(out){response=out;}});
  return {code,...response};
}

test('Сохраняет отдельные цели платформы по длинной категории и отклоняет устаревшую версию', async () => {
  const category = 'Чехлы / Чехлы на сиденья / Экокожа / ' + 'Модельные автомобильные чехлы '.repeat(5);
  const scope = {bundle:'defly',month:'2026-12',market:'wb',category};
  const first = await request('post',{...scope,targets:{orders:224,orderRub:1100000,buyouts:180,spp:20,payout:7500},revision:0});
  assert.equal(first.code,200);
  assert.equal(first.data.revision,1);
  const oldForm = await request('post',{...scope,orders:232,payout:7555,revision:1});
  assert.equal(oldForm.data.orderRub,1100000);
  assert.equal(oldForm.data.revision,2);
  assert.equal((await request('post',{...scope,targets:{orders:25},revision:1})).code,409);
  const {data} = await request('get',{...scope,bundle:'all',layout:'table'});
  assert.equal(data.targets.defly[category].wb.orders,232);
  assert.equal(data.targets.defly[category].wb.buyouts,180);
  assert.equal(data.targets.defly[category].ozon,undefined);
  const restricted = await request('get',{...scope,bundle:'all',layout:'table'},{
    defly:{scope:{allCategories:true}},
  });
  assert.equal(restricted.data.targets.defly,undefined);
});

test('Читает старый план и подставляет ранее сохранённую цель по выкупам', async () => {
  const base = {bundle:'defly',month:'2026-11',category:'Чехлы',market:'ozon'};
  values.set('plan:monthly:v1:'+JSON.stringify(['defly','2026-11','Чехлы','ozon']),{orders:96,payout:7500});
  values.set('plan:monthly:v1:'+JSON.stringify(['defly','2026-11','Чехлы','ozon','buyouts']),{orders:75,payout:7310,revision:1});
  const old = await request('get',base);
  assert.equal(old.data.goals.ozon.revision,0);
  const trial = await request('get',{...base,layout:'table',view:'rnp'});
  assert.deepEqual(trial.data.targets.defly['Чехлы'].ozon,{orders:96,buyouts:75,payout:7500,revision:0});
  assert.equal((await request('post',{...base,targets:{buyouts:77},revision:0})).data.buyouts,77);
  assert.equal((await request('get',{...base,volume:'buyouts'})).data.goals.ozon.orders,75);
});


test('Сохраняет доли отдельно от целей и возвращает общие настройки в карточке магазина', async () => {
  const scope = {bundle:'all',month:'2026-10',market:'all',category:'Чехлы'};
  const saved = await request('post',{...scope,targets:{orders:90},allocation:{months:1,weights:{ozon:65,wb:35}},revision:0});
  assert.equal(saved.code,200);
  assert.equal(saved.data.allocation.weights.ozon,65);
  const shop = await request('get',{...scope,bundle:'defly',layout:'table'});
  assert.equal(shop.data.targets.all['Чехлы'].all.orders,90);
  assert.equal(shop.data.history.defly['2026-11'].orders,7);
  const invalid = await request('post',{...scope,targets:{orders:100},allocation:{months:1,weights:{ozon:65,wb:60}},revision:1});
  assert.equal(invalid.code,400);
});

test('Сохраняет количество WB по метрике и отклоняет дроби и чужие кабинеты', async () => {
  const scope = {bundle:'all',month:'2026-12',market:'wb',category:'Аксессуары'};
  const allocation = {months:2,weights:{defly_wb:50},quantities:{orders:{defly_wb:42},buyouts:{defly_wb:0}}};
  assert.equal((await request('post',{...scope,targets:{orders:null},allocation,revision:0})).code,200);
  const {data} = await request('get',{...scope,layout:'table'});
  assert.deepEqual(data.targets.all['Аксессуары'].wb.allocation,allocation);
  for (const orders of [{defly_wb:1.5},{defly:12}]) {
    const invalid = {...allocation,quantities:{orders}};
    assert.equal((await request('post',{...scope,targets:{orders:null},allocation:invalid,revision:1})).code,400);
  }
  assert.equal((await request('post',{...scope,targets:{orders:null},allocation:{...allocation,quantities:{}},revision:1})).code,200);
  assert.equal((await request('get',{...scope,layout:'table'})).data.targets.all['Аксессуары'].wb.allocation.quantities,undefined);
});
