const {test}=require('node:test');
const assert=require('node:assert/strict');
test('Ozon: выручка и баллы относятся к одной продаже, количество учитывается один раз',async()=>{
 const {ozonFinanceArchive}=await import('../../dashboard/src/lib/financeArchive.js');
 const d='2026-01-02', base={d,sku:'123',art:'A',scheme:'FBO',qty:2};
 const rows=ozonFinanceArchive([{...base,b:'sale',type:'Выручка',amount:12000},{...base,b:'sale',type:'Баллы за скидки',amount:3000},{...base,b:'return',type:'Возврат выручки',qty:1,amount:-6000},{...base,b:'return',type:'Баллы за скидки',qty:1,amount:-1500}],d,d);
 assert.deepEqual(rows,[ [d,'123','A','Продажа FBO','sale',15000,2,0],[d,'123','A','Возврат выручки FBO','return',-7500,-1,0] ]);
});
test('WB: архивные строки расчёта не проходят повторно через формулу комиссий',()=>{
 const {entries}=require('../src/lib/wbFinance');
 const row={manualLedger:true,date:'2026-01-02',sku:'123',offer:'A',name:'Продажа',bucket:'sale',amount:15000,qty:2,taxBase:9000};
 const result=entries([row]);assert.equal(result.length,1);assert.equal(result[0].amount,15000);assert.equal(result[0].qty,2);assert.equal(result[0].taxBase,9000);
});
test('WB: архив заказов дополняет дни без API, повторные месяцы не задваиваются',()=>{
 const {build,initial}=require('../src/lib/wbViews');
 const d1='2026-01-02',d2='2026-01-03',d3='2026-01-04';
 const data=[{kind:'catalog',meta:{},rows:[{id:'a',nmId:'123',offer:'A',name:'Товар'}]},
 {kind:'orders',meta:{from:d3,to:d3},rows:[{id:'actual',date:d3,nmId:'123',offer:'A',price:1000}]},
 {kind:'orders_archive',meta:{from:d2,to:d3},rows:[{id:d2+'|123',date:d2,nmId:'123',quantity:2,revenue:2000},{id:d3+'|123',date:d3,nmId:'123',quantity:5,revenue:5000}]},
 {kind:'orders_report',meta:{from:d1,to:d2},rows:[{id:d1+'|123',date:d1,nmId:'123',quantity:4,revenue:4000},{id:d2+'|123',date:d2,nmId:'123',quantity:8,revenue:8000}]}];
 const model=build(data,initial(),{dateFrom:d1,dateTo:d3}),sales=model.sales();assert.deepEqual(sales.rows.map(r=>r.slice(5,7)),[[4,4000],[2,2000],[1,1000]]);assert.equal(sales.availability.orders,true);assert.equal(model.feed().available,false);
});
test('Ozon: отчёт по части ассортимента не считается полной историей',async()=>{
 const {parseOzonOrders}=await import('../../dashboard/src/lib/orderArchiveReport.js');
 const matrix=[['Период: 01.01.2026 – 31.01.2026'],['Категория: Чехлы'],['SKU','Артикул'],['','','Заказано товаров','Заказано на сумму (по предельной цене)'],['123','A',12,120000]];
 assert.throws(()=>parseOzonOrders(matrix),/без фильтров/);matrix[1]=['Категория: '];assert.deepEqual(parseOzonOrders(matrix).rows,[['2026-01','123','A',12,120000]]);
});
