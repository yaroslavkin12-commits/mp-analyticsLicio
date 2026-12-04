const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { allocate, classify, splitCents } = require('../src/lib/licioFbs');

test('начисление и сторно распределяются по стоимости точно до копейки', () => {
  const products = [{sku:'1',valueCents:20000},{sku:'2',valueCents:10000}];
  const op = {cents:-1001};
  assert.deepEqual(allocate(op,products),[
    {index:0,share:-667,estimated:true},{index:1,share:-334,estimated:true},
  ]);
  assert.equal(allocate({cents:1001},products).reduce((s,a)=>s+a.share,0),1001);
  assert.deepEqual(allocate({...op,sku:'2'},products),[{index:1,share:-1001,estimated:false}]);
  assert.deepEqual(allocate(op,[products[0],{sku:'3',valueCents:null}]),[{index:null,share:-1001,estimated:false}]);
  assert.deepEqual(splitCents(-1,[1,1]),[-1,-0]);
});

test('правила не смешивают штраф, сбор и скидку в русских названиях', () => {
  assert.equal(classify('Сбор за увеличенное время отгрузки'),'extended');
  assert.equal(classify('Штраф за просроченную отгрузку'),'lateFee');
  assert.equal(classify('Плата за отмену по вине продавца'),'cancelFee');
  assert.equal(classify('Скидка за своевременную отгрузку'),'discount');
  assert.equal(classify('Пересчёт стоимости услуг'),'unclassified');
  assert.equal(classify('Эквайринг'),null);
  assert.equal(classify('DefectFineShipmentDelayRate'),'unclassified');
  assert.equal(classify('PenaltyFeeShipmentTimeExceeded'),'extended');
  assert.equal(classify('DefectFineErrors'),'other');
});

test('сборщик оставляет только подтверждённый дедлайн и факт и не выгружает данные покупателя', () => {
  const code = fs.readFileSync(path.resolve(__dirname,'../../google-apps-script/licio-fbs-control.gs'),'utf8');
  const context = vm.createContext({postingPrice_:(_,p)=>p.price});
  vm.runInContext(code,context);
  const object = context.licioFbsNormalizePosting_({
    posting_number:'10-1', shipment_date:'2026-11-30T12:00:00Z', fact_delivery_date:'2026-11-30T13:00:00Z',
    status:'cancelled', cancellation:{cancellation_initiator:'Клиент'}, customer:{name:'Покупатель'},
    products:[{sku:22,quantity:3,price:200}],
  });
  assert.equal(object.deadline,null);
  assert.equal(object.onTimeTariffRate,null);
  assert.equal(object.handedAt,'2026-11-30T13:00:00Z');
  assert.equal(object.cancelParty,'buyer');
  assert.equal(object.products[0].valueCents,60000);
  assert.ok(!JSON.stringify(object).includes('Покупатель'));
  const deadline = '2026-11-30T12:00:00Z';
  const steps = [
    {tariff_deadline_at:deadline, tariff_rate:0.75, tariff_type:'extra_charge'},
    {tariff_deadline_at:'2026-11-30T15:00:00Z', tariff_rate:2, tariff_type:'extra_charge'},
  ];
  assert.equal(context.licioFbsNormalizePosting_({
    posting_number:'10-2', shipment_date_without_delay:deadline, tariffication_steps:steps,
  }).onTimeTariffRate,0.75);
  assert.equal(context.licioFbsNormalizePosting_({
    posting_number:'10-3',status:'cancelled',cancellation:{cancellation_type:'seller'},
  }).cancelParty,'seller');
});

test('сборщик привязывает операцию к unit_number и передаёт исходный код и сумму', () => {
  const code = fs.readFileSync(path.resolve(__dirname,'../../google-apps-script/licio-fbs-control.gs'),'utf8');
  const context = vm.createContext({
    licioFbsApi_:()=>null,
    finAmount_:o=>typeof o.amount?.amount==='number'?o.amount.amount:null,
  });
  vm.runInContext(code,context);
  context.licioFbsApi_=()=>({accruals:[{
    accrual_id:3001,unit_number:'133000-0001-1',accrued_category:'POSTING',
    posting:{delivery_schema:'Fbs',products:[{sku:22}]},
    non_item_fee:{type_id:88,amount:{amount:-148.12,currency:'RUB'}},
  }],last_id:''});
  const rows=context.licioFbsAccruals_({},'2026-12-03',{88:'PenaltyFeeShipmentTimeExceeded'});
  assert.equal(rows.length,1);
  assert.equal(rows[0].postingId,'133000-0001-1');
  assert.equal(rows[0].originalId,'3001');
  assert.equal(rows[0].typeId,'88');
  assert.equal(rows[0].cents,-14812);
});

test('выборка по смене статуса оставляет только отменённые отправления', () => {
  const code = fs.readFileSync(path.resolve(__dirname,'../../google-apps-script/licio-fbs-control.gs'),'utf8');
  const context = vm.createContext({});
  vm.runInContext(code,context);
  context.licioFbsPostings_ = (cab, since, to, filter) => {
    assert.equal(filter.last_changed_status_date.from,'2026-12-03T21:00:00.000Z');
    return [
      {posting_number:'01',status:'awaiting_packaging'},
      {posting_number:'02',status:'cancelled',cancellation:{cancellation_type:'seller'}},
    ];
  };
  const rows = context.licioFbsCancelledDay_({},'2026-12-04');
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,'02');
  assert.equal(rows[0].party,'seller');
  assert.equal(rows[0].at,'2026-12-03T21:00:00.000Z');
});

test('один реестр считает отправление с двумя SKU один раз, срез сохраняет свою долю расходов', async () => {
  const { report, grouped } = await import('../../dashboard/src/lib/licioFbsReport.js');
  const p = {
    id:'10-1',order:'10',createdAt:'2026-12-01T10:00:00Z',status:'cancelled',warehouse:'Москва',
    deadline:'2026-12-01T13:00:00Z',handedAt:'2026-12-01T14:00:00Z',cancelObservedAt:'2026-12-02T15:00:00Z',cancelParty:'unknown',
    products:[{offer:'AA',sku:'1',category:'Худи',valueCents:20000},{offer:'BB',sku:'2',category:'Лонгсливы',valueCents:10000}],
  };
  const op = {id:'1',postingId:p.id,kind:'lateFee',cents:-1001,date:'2026-12-02'};
  const credit = {id:'2',postingId:p.id,kind:'lateFee',cents:100,date:'2026-12-03'};
  const data = {postings:[p],today:'2026-12-03',charges:[op,credit].map(o=>({...o,allocations:allocate(o,p.products)}))};
  const filters = {from:'2026-12-01', to:'2026-12-03', warehouses:[],cats:[],offers:[],measure:'charge'};
  const state = report(data,filters,Date.parse('2026-12-03T11:00:00Z'));
  assert.equal(state.summary.count,1);
  assert.equal(state.summary.problems,1);
  assert.equal(state.summary.overdue,1);
  assert.equal(state.summary.cancelled,1);
  assert.equal(state.summary.shippedLate,1);
  assert.equal(state.summary.ontime,0);
  assert.equal(state.events.get('2026-12-02')?.cancelled,undefined);
  const dated = report({...data,postings:[{...p,cancelAt:'2026-12-02T14:50:00Z'}]},filters,Date.parse('2026-12-03T11:00:00Z'));
  assert.equal(dated.events.get('2026-12-02').cancelled,1);
  assert.equal(state.summary.total,901);
  assert.equal(state.daily[0].total,0);
  assert.equal(state.daily[1].total,1001);
  assert.equal(state.daily[2].total,-100);
  const byCategory = grouped(state.cohort,state.ops,['category']);
  assert.equal(byCategory.reduce((s,n)=>s+n.total,0),901);
  const one = report(data,{...filters,offers:['AA'],measure:'event'},Date.parse('2026-12-03T11:00:00Z'));
  assert.equal(one.summary.total,600);
  assert.equal(one.daily[0].total,600);
  assert.equal(one.registry[0].products.length,1);
});
