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
