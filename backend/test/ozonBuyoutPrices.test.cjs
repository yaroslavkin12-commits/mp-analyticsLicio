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

test('Декабрьский пересчёт услуг входит в фактическое поступление ровно один раз', async () => {
  const { pnlTotals } = await import('../../dashboard/src/lib/pnlCalc.js');
  const { bucketOfReport } = await import('../../dashboard/src/lib/ozonAccrualReport.js');
  assert.equal(bucketOfReport('Услуги маркетплейса и штрафы', 'Пересчёт стоимости услуг'), 'adjustment');
  const pnl = {
    dates: ['2026-12-01'], articles: [{ o: 'Ty70-2K' }], buckets: ['sale', 'commission', 'adjustment', 'ads'],
    rows: [[0, 0, 0, 9328.36, 1], [0, 0, 1, -103.13, 1], [0, 0, 2, 2404.56, 0]],
    noSku: [], ads: [], cost: [0], buyoutPrices: [[0, 0, 21943, 1]],
  };
  const total = pnlTotals(pnl, { tax: 0 }).total;
  assert.equal(total.qty, 1);
  assert.equal(total.buyoutPriceRub, 21943);
  assert.equal(total.payout.toFixed(2), '11629.79');
  // В старой загрузке пересчёт мог остаться в остатке операции «Продажа».
  assert.equal(pnlTotals({ ...pnl, rows: [[0, 0, 0, 11732.92, 1], pnl.rows[1]] }, { tax: 0 }).total.payout.toFixed(2), '11629.79');
});

test('Прогноз Ozon подставляет предельный тариф SKU или его категории вместо эффективной комиссии', async () => {
  const { C, unitCoefs, unitProfit } = await import('../../dashboard/src/pages/unitModel.js');
  const articles = [{ o: 'Ty70-2K' }, { o: 'Без тарифа' }, { o: 'Другая категория' }];
  const arts = articles.map((a, i) => ({ ...a, parts: [i === 2 ? 'Аксессуары' : 'Чехлы'] }));
  const coefficients = articles.map((_, i) => {
    const row = Array(31).fill(0);
    row[0] = i;
    row[C.sale] = 10000;
    row[C.saleQty] = 5;
    row[C.comm] = -100;
    row[C.del] = 10;
    return row;
  });
  coefficients[0][C.pctFbo] = 45;
  coefficients[0][C.pctFbs] = 47;
  coefficients[2][C.pctFbo] = 35;
  coefficients[2][C.pctFbs] = 36;
  const [own, category] = unitCoefs({ articles, coefs: coefficients, preferCardCommission: true }, arts);
  assert.equal(own.commFbo, 0.45);
  assert.equal(own.commFbs, 0.47);
  assert.equal(category.commFbs, 0.47);
  assert.equal(unitProfit(category, { ordRub: 20000, ordQty: 1, fbs: 1 }, 0).comm, 9400);
});

test('Комиссия Licio сохраняет прежний приоритет факта FBS', async () => {
  const { C, unitCoefs } = await import('../../dashboard/src/pages/unitModel.js');
  const articles = [{ o: 'L1' }];
  const row = Array(31).fill(0);
  row[C.pctFbs] = 47;
  row[C.saleFbs] = 10000;
  row[C.commFbs] = -4400;
  const [coef] = unitCoefs({ articles, coefs: [row], preferCardCommission: false }, [{ o: 'L1', parts: ['Одежда'] }]);
  assert.equal(coef.commFbs, 0.44);
});
