const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const { buyoutPriceRows } = require('../src/lib/ozonBuyoutPrices');

const dates = ['2026-11-30','2026-12-01'];
const catalog = { offerBySku:new Map([['10','A'],['11','B']]), art:offer => ['A','B'].indexOf(offer) };
const kinds = ['sale','return','commission'];
const fin = [
  { d:dates[0], sku:'10',name:'sale',a:'1600',q:'1' },
  { d:dates[1], sku:'10',name:'sale',a:'1400',q:'2' },
  { d:dates[1], sku:'10',name:'return',a:'-300',q:'-1' },
  { d:dates[1], sku:'11',name:'sale',a:'300',q:'1' },
  { d:dates[1], sku:'10',name:'commission',a:'-50',q:'2' },
];
const prices = [
  { d:dates[1],sku:'10',kind:'sale',amount:'3000',qty:'2' },
  { d:dates[1],sku:'10',kind:'sale',amount:'3200',qty:'2' },
  { d:dates[1],sku:'10',kind:'return',amount:'800',qty:'1' },
  { d:dates[1],sku:'11',kind:'sale',amount:'1000',qty:'2' },
];

test('Сверяет предельную цену с количеством и не смешивает её с финансовыми суммами', async () => {
  const buyoutPrices = buyoutPriceRows(fin,prices,dates,catalog,name=>name);
  assert.deepEqual(buyoutPrices,[[0,0,1600,1],[0,1,3200,2],[0,1,-800,-1],[1,1,null,1]]);
  const { buyoutCheckDays,buyoutCheckOf } = await import('../../dashboard/src/lib/buyoutCheck.js');
  const { pnlTotals } = await import('../../dashboard/src/lib/pnlCalc.js');
  const pnl = {dates, articles:[{o:'A'},{o:'B'}], buckets:kinds, buyoutPrices, noSku:[], ads:[], cost:[0,0],
    rows:fin.map(r=>[catalog.art(catalog.offerBySku.get(r.sku)),dates.indexOf(r.d),kinds.indexOf(r.name),Number(r.a),Number(r.q)])};
  assert.deepEqual(buyoutCheckOf(buyoutCheckDays(pnl,new Set(['A']))),{check:2000,missing:0});
  assert.deepEqual(buyoutCheckOf(buyoutCheckDays(pnl,new Set(['A','B']))),{check:null,missing:1});
  const withPrices = pnlTotals(pnl,{tax:0}).total;
  assert.equal(withPrices.buyoutPriceRub,null);
  assert.equal(withPrices.payout,pnlTotals({...pnl,buyoutPrices:undefined},{tax:0}).total.payout);
});

test('Отчёт берёт предельную цену за штуку только для выкупа и возврата', async () => {
  const { reportBuyoutPrices } = await import('../../dashboard/src/lib/ozonAccrualReport.js');
  const base = {d:dates[1],sku:'10',limitPrice:1599.5,qty:2};
  const rows = [
    {...base,group:'Продажи',type:'Сумма реализации'},
    {...base,group:'Продажи',type:'Программы партнёров'},
    {...base,group:'Услуги маркетплейса и штрафы',type:'Пересчёт стоимости услуг'},
    {...base,group:'Возвраты',type:'Возврат суммы реализации',qty:-1},
    {...base,group:'Продажи',type:'Сумма реализации',sku:'11',limitPrice:0},
  ];
  assert.deepEqual(reportBuyoutPrices(rows,dates[0],dates[1]),
    [[dates[1],'10','sale',3199,2],[dates[1],'10','return',1599.5,1]]);
});

test('Сборщик хранит предельную сумму отдельно и не придумывает недостающие цены', () => {
  const src = fs.readFileSync(require.resolve('../../google-apps-script/ozon-sheet-sync.gs'),'utf8');
  const parse = vm.runInNewContext(src.slice(src.indexOf('function finAmount_'),src.indexOf('function collectFinance_'))+'\nbuyoutLimitPrices_');
  assert.equal(JSON.stringify(parse({products:[{sku:10,quantity:2,commission:{seller_price:{amount:'3199.00'}}}]})),JSON.stringify([['10',3199,2]]));
  assert.equal(parse({products:[{sku:10,quantity:2,commission:{sale_amount:{amount:'800'}}}]}).length,0);
});
