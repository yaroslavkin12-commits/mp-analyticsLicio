import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import XLSX from 'xlsx'
import { createBatch, downloadAccounting, fulfillment, getBatch, history, updateBatch } from '../server/accounting.js'
import { seedDemo } from '../server/demo.js'
import { financeView, syncFinance } from '../server/finance.js'
import { connect, endpoints, makeVault, normalizePosting, OzonError } from '../server/ozon.js'
import { addNote, postingDetails, resolveReturnReview, savePosting, viewRows, warehouseFor } from '../server/postings.js'
import { control, dispatchShiftOn, scheduleError, shiftFor, toUtc } from '../server/shifts.js'
import { openStore } from '../server/store.js'
import { syncService } from '../server/sync.js'

const rule = { effective: '2026-12-01', zone: 'Asia/Vladivostok', cutoff: '08:00', deadline: '12:00',
  weekdays: [1,2,3,4,5,6,7], exceptions: {} }
const cutoffDay = '2026-12-11'
const now = '2026-12-11T04:30:00.000Z'

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-tests-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function open(t) {
  const dir = directory(t)
  const store = openStore(dir)
  t.after(() => store.close())
  return { store, dir }
}

function cabinet(store, id = 'defly') {
  return store.get('SELECT * FROM accounts WHERE id=?', id)
}

function fixtures(store) {
  store.run("UPDATE accounts SET start_day='2026-12-01',price_verified=1 WHERE id='defly'")
  const warehouse = warehouseFor(store, 'defly', '1', 'Хабаровск')
  store.run('INSERT INTO schedules VALUES (?,?,?)', warehouse.id, rule.effective, JSON.stringify(rule))
  return { warehouse, account: cabinet(store) }
}

function shipment(overrides = {}) {
  return { number: 'FO-1', warehouse: '1', warehouseLabel: 'Хабаровск', status: 'awaiting_packaging',
    received: '2026-12-09T20:15:00.000Z', items: [{ sku: '90001', offer: '001', name: 'Чехол', qty: 2, price: 25005 }],
    ...overrides }
}

function cells(file) {
  const book = XLSX.read(Buffer.from(file), { type: 'buffer' })
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, defval: '' })
}

test('Границы смены и время разных складов', () => {
  assert.equal(shiftFor('2026-12-10T21:59:59.999Z', [rule]).day, cutoffDay)
  assert.equal(shiftFor('2026-12-10T22:00:00.000Z', [rule]).day, '2026-12-12')
  assert.equal(shiftFor('2026-12-09T22:00:00.000Z', [rule]).day, cutoffDay)
  assert.equal(shiftFor('2026-12-10T21:59:59.999Z', [rule]).deadline, '2026-12-11T02:00:00.000Z')
  assert.equal(toUtc(cutoffDay, '05:00', 'Asia/Novosibirsk'), toUtc(cutoffDay, '08:00', rule.zone))
  assert.equal(toUtc('2026-03-08', '02:30', 'America/New_York'), '2026-03-08T07:30:00.000Z')
  assert.equal(toUtc('2026-11-01', '01:30', 'America/New_York'), '2026-11-01T05:30:00.000Z')
})

test('Рабочие дни, праздники, особые часы и новая версия графика', () => {
  const workdays = { ...rule, weekdays: [1,2,3,4,5], exceptions: { '2026-12-14': false,
    '2026-12-13': { cutoff: '10:00', deadline: '14:00' } } }
  assert.equal(shiftFor('2026-12-11T01:00:00.000Z', [workdays]).day, '2026-12-13')
  assert.equal(shiftFor('2026-12-13T00:00:00.000Z', [workdays]).day, '2026-12-15')
  const newRule = { ...rule, effective: '2026-12-12', cutoff: '10:00', deadline: '15:00' }
  assert.equal(shiftFor('2026-12-10T20:00:00.000Z', [rule,newRule]).deadline, '2026-12-11T02:00:00.000Z')
  assert.equal(shiftFor('2026-12-11T21:00:00.000Z', [rule,newRule]).deadline, '2026-12-12T05:00:00.000Z')
})

test('Отгрузка на следующий рабочий день в московском поясе', () => {
  const moscow = { ...rule, zone:'Europe/Moscow', dispatchDelay:1,
    cutoff:'18:00', deadline:'12:00', weekdays:[1,2,3,4,5], exceptions:{'2026-12-14':false} }
  assert.equal(scheduleError(moscow),null)
  assert.match(scheduleError({ ...moscow,dispatchDelay:0 }),/в тот же день/)
  const before = shiftFor('2026-12-11T14:59:59.999Z',[moscow])
  assert.equal(before.cutoff,'2026-12-11T15:00:00.000Z')
  assert.equal(before.day,'2026-12-15')
  assert.equal(before.deadline,'2026-12-15T09:00:00.000Z')
  assert.equal(shiftFor('2026-12-11T15:00:00.000Z',[moscow]).day,'2026-12-16')
  assert.equal(shiftFor('2026-12-12T08:00:00.000Z',[moscow]).day,'2026-12-16')
  const view = dispatchShiftOn('2026-12-15',[moscow])
  assert.equal(view.intakeDay,'2026-12-11')
  assert.equal(view.cutoff,before.cutoff)
  assert.equal(dispatchShiftOn('2026-12-14',[moscow]),null)
})

test('Перенос, исходный срок, поздняя и досрочная передача', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  savePosting(store, 'defly', shipment(), now)
  savePosting(store, 'defly', shipment({ number:'FO-2', received:'2026-12-10T21:15:00.000Z',
    status:'awaiting_deliver' }), now)
  let result = viewRows(store, warehouse.id, account, cutoffDay, now)
  assert.equal(result.rows[0].number, 'FO-1')
  assert.equal(result.rows[0].controlId, 'carry')
  assert.equal(result.counts.problem, 4)
  assert.equal(result.rows[0].shift_day, '2026-12-10')
  const changed = { ...rule, deadline:'16:00' }
  store.run('UPDATE schedules SET rule=?', JSON.stringify(changed))
  savePosting(store, 'defly', shipment({ status:'delivering', handed:true, handedAt:'2026-12-11T01:03:00.000Z' }), now)
  savePosting(store, 'defly', shipment({ number:'FO-3', received:'2026-12-11T00:35:00.000Z', status:'delivered',
    handed:true, handedAt:'2026-12-11T01:35:00.000Z' }), now)
  result = viewRows(store, warehouse.id, account, cutoffDay, now)
  const late = result.rows.find(r => r.number === 'FO-1')
  assert.equal(late.controlId, 'late')
  assert.equal(late.deadline, '2026-12-10T02:00:00.000Z')
  assert.equal(late.handed_at, '2026-12-11T01:03:00.000Z')
  assert.equal(late.problem, false)
  assert.equal(late.eligible, true)
  assert.equal(result.rows.find(r => r.number === 'FO-3').controlId, 'early')
  assert.equal(control({ ...late, shift_day:'2026-12-12', deadline:'2026-12-12T02:00:00.000Z' }, cutoffDay, now)[0], 'early')
  assert.equal(result.counts.actual, 4)
})

test('Поздние отгрузки за день, выбранные статусы Excel и подтверждённые штрафы', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  savePosting(store, 'defly', shipment({ number:'OPEN' }), now)
  savePosting(store, 'defly', shipment({ number:'LATE',status:'delivering',handed:true,
    handedAt:'2026-12-11T03:00:00.000Z' }), now)
  savePosting(store, 'defly', shipment({ number:'YESTERDAY',status:'delivering',handed:true,
    handedAt:'2026-12-10T03:00:00.000Z' }), now)
  store.run('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)','defly','2026-12-14','p-1','LATE',null,'penalty','Индекс ошибок',-15999)
  store.run('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)','defly','2026-12-14','p-2','LATE','90001','time','Сбор за время',-10000)
  const { rows, counts } = viewRows(store,warehouse.id,account,cutoffDay,now)
  assert.equal(counts.problem,4)
  assert.equal(rows.find(row => row.number === 'LATE').postingPenalty,15999)
  assert.equal(rows.find(row => row.number === 'LATE').itemPenalty,null)
  assert.ok(!rows.find(row => row.number === 'YESTERDAY').tags.includes('problem'))
  const file = cells(fulfillment(store,warehouse,account,cutoffDay,now,['late']).file)
  assert.equal(file.length,2)
  assert.equal(file[1][0],'LATE')
  assert.equal(file[1][6],'Отгружен с опозданием')
  assert.ok(!file[0].some(label => /штраф|стоимость/i.test(label)))
  assert.equal(cells(fulfillment(store,warehouse,account,cutoffDay,now,['carry']).file)[1][0],'OPEN')
  assert.throws(() => fulfillment(store,warehouse,account,cutoffDay,now,['onTime']),{status:400})
})

test('Следующая рабочая смена после пятницы пропускает выходные', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const weekdays = { ...rule,effective:'2026-12-12',weekdays:[1,2,3,4,5] }
  store.run('INSERT INTO schedules VALUES (?,?,?)',warehouse.id,weekdays.effective,JSON.stringify(weekdays))
  savePosting(store,'defly',shipment({number:'SATURDAY',received:'2026-12-11T00:00:00.000Z'}),now)
  const result = viewRows(store,warehouse.id,account,cutoffDay,now)
  assert.equal(result.nextShiftDay,'2026-12-14')
  assert.equal(result.rows[0].shift_day,'2026-12-14')
  assert.ok(result.rows[0].tags.includes('next'))
})

test('В 1С попадает только фактическая местная дата передачи', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const tomorrow = '2026-12-12'
  const passedMidnight = '2026-12-11T14:30:00.000Z'
  const originallyLate = shipment({ number:'LATE' })
  const before = savePosting(store, 'defly', originallyLate, now)
  savePosting(store, 'defly', shipment({ number:'TODAY', status:'delivered', handed:true,
    handedAt:'2026-12-11T02:05:00.000Z' }), now)
  savePosting(store, 'defly', shipment({ number:'UNKNOWN', status:'delivered', handed:true }), now)
  savePosting(store, 'defly', shipment({ number:'CANCELLED', status:'cancelled', cancelAfter:true, handed:true,
    handedAt:'2026-12-11T02:05:00.000Z' }), now)
  const todayRows = viewRows(store, warehouse.id, account, cutoffDay, now)
  assert.equal(todayRows.counts.actual,4)
  assert.equal(todayRows.counts.accounting,2)
  assert.equal(todayRows.breakdown.cancelled,2)
  assert.equal(todayRows.rows.find(row => row.number === 'LATE').problem,true)
  const nowLater = '2026-12-12T02:00:00.000Z'
  savePosting(store, 'defly', { ...originallyLate,status:'delivering',handed:true,handedAt:passedMidnight }, nowLater)
  const laterRows = viewRows(store, warehouse.id, account, tomorrow, nowLater)
  const late = laterRows.rows.find(row => row.id===before)
  assert.equal(late.controlId,'late')
  assert.equal(late.actualDay,tomorrow)
  assert.equal(late.problem,false)
  assert.equal(laterRows.counts.accounting,2)
  assert.equal(laterRows.breakdown.earlier,2)
  assert.throws(() => createBatch(store, warehouse, account, [late.item], { day: cutoffDay }), { status:409 })
  const undated = laterRows.rows.find(row => row.number === 'UNKNOWN')
  assert.throws(() => createBatch(store, warehouse, account, [late.item,undated.item], { day: tomorrow }), { status:409 })
  assert.throws(() => downloadAccounting(store, warehouse, account, [late.item], cutoffDay), { status:409 })
  assert.throws(() => downloadAccounting(store, warehouse, account, [late.item, undated.item], tomorrow), { status:409 })
  const file = downloadAccounting(store, warehouse, account, [late.item, late.item], tomorrow)
  assert.equal(cells(file.file)[1][2], 2)
  assert.equal(history(store, warehouse.id).length, 0)
  assert.equal(createBatch(store, warehouse, account, [late.item], { day: tomorrow }).qty,2)
  assert.throws(() => downloadAccounting(store, warehouse, account, [late.item], tomorrow), { status:409 })
})

test('Отмена после передачи ждёт ручной проверки, а подтверждённая 1С сохраняется', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const sent = shipment({ status:'delivering',handed:true,handedAt:'2026-12-11T03:00:00.000Z' })
  const posting = savePosting(store,'defly',sent,now)
  const item = store.get('SELECT id FROM items WHERE posting=?',posting).id
  const batch = createBatch(store,warehouse,account,[item],{day:cutoffDay})
  updateBatch(store,warehouse.id,account,batch.id,'confirm')
  savePosting(store,'defly',{ ...sent,status:'cancelled',cancelAfter:true },now)
  store.run('INSERT INTO returns(posting,return_id,sku,status,event_at,detected_at,destination) VALUES (?,?,?,?,?,?,?)',
    posting,'test-return','90001','Ожидает отправки',now,now,'ХАБАРОВСК_335')
  const before = savePosting(store,'defly',shipment({number:'BEFORE',status:'cancelled'}),now)
  const list = day => viewRows(store,warehouse.id,account,day,now)
  const review = list('2026-12-12').rows.find(row=>row.item===item)
  assert.equal(review.returnReview,true)
  assert.equal(review.accounting,'confirmed')
  assert.equal(review.return_status,'Ожидает отправки')
  assert.equal(review.return_destination,'ХАБАРОВСК_335')
  assert.equal(review.eligible,false)
  assert.equal(list(cutoffDay).counts.accounting,0)
  assert.equal(list(cutoffDay).rows.find(row=>row.id===before).returnReview,false)
  assert.throws(() => resolveReturnReview(store,{ id:warehouse.id + 1 },account,item,{ outcome:'fbo' }),{status:404})
  assert.throws(() => resolveReturnReview(store,warehouse,account,item,{ outcome:'unknown' }),{status:400})
  resolveReturnReview(store,warehouse,account,item,{ outcome:'fbo',note:'Принято, сверено с Ozon' })
  assert.equal(list('2026-12-13').rows.find(row=>row.item===item).returnReview,false)
  assert.equal(list(cutoffDay).counts.accounting,0)
  assert.equal(postingDetails(store,warehouse.id,posting).returnResolutions[0].outcome,'fbo')
  assert.equal(getBatch(store,warehouse.id,batch.id).status,'confirmed')
})

test('Остатки за прошлые дни обновляются после выгрузки и подтверждения', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const previous = '2026-12-10'
  const earlier = '2026-12-09'
  const add = (number, handedAt, overrides = {}) => savePosting(store, 'defly', shipment({
    number, status: 'delivered', handed: true, handedAt,
    received: '2026-12-08T00:00:00.000Z', ...overrides,
  }), now)
  const previousPosting = add('PREVIOUS', previous + 'T02:00:00.000Z')
  add('EARLIER', earlier + 'T02:00:00.000Z')
  add('TODAY', cutoffDay + 'T02:00:00.000Z')
  add('UNKNOWN', null)
  add('CANCELLED', previous + 'T02:00:00.000Z', { status: 'cancelled', cancelAfter: true })
  const balance = () => viewRows(store, warehouse.id, account, cutoffDay, now).accountingDays
  assert.deepEqual(balance(), [cutoffDay, previous, earlier].map(day => ({ day, qty: 2, readyQty: 2, pendingQty: 0 })))
  const item = store.get('SELECT id FROM items WHERE posting=?', previousPosting).id
  const batch = createBatch(store, warehouse, account, [item], { day: previous })
  assert.match(batch.filename, /10\.12\.2026/)
  assert.deepEqual(balance()[1], { day: previous, qty: 2, readyQty: 0, pendingQty: 2 })
  updateBatch(store, warehouse.id, account, batch.id, 'confirm')
  assert.deepEqual(balance().map(entry => entry.day), [cutoffDay, earlier])
})

test('Сверенные позиции до начала учёта выгружаются отдельно без смены даты', t => {
  const { store } = open(t)
  const { warehouse } = fixtures(store)
  store.run('UPDATE accounts SET start_day=? WHERE id=?', cutoffDay, 'defly')
  const account = cabinet(store)
  const previous = '2026-12-10'
  const first = savePosting(store, 'defly', shipment({
    status:'delivered', handed:true, handedAt:previous+'T02:05:00.000Z',
  }), now)
  const already = savePosting(store, 'defly', shipment({
    number:'ALREADY', status:'delivered', handed:true, handedAt:previous+'T02:15:00.000Z',
  }), now)
  const otherDay = savePosting(store, 'defly', shipment({
    number:'OTHER', status:'delivered', handed:true, handedAt:'2026-12-12T02:00:00.000Z',
  }), now)
  const itemFor = id => store.get('SELECT id FROM items WHERE posting=?', id).id
  const toExport = itemFor(first)
  const marked = itemFor(already)
  const normal = itemFor(otherDay)
  assert.equal(viewRows(store, warehouse.id, account, previous, now).counts.accounting,0)
  assert.throws(() => createBatch(store, warehouse, account, [toExport], { day:previous }), { status:409 })
  assert.throws(() => createBatch(store, warehouse, account, [toExport,normal], { day:previous,reconciled:true }), { status:409 })
  assert.throws(() => createBatch(store, warehouse, { ...account,price_verified:0 }, [toExport], { day:previous,reconciled:true }), { status:409 })
  createBatch(store, warehouse, account, [marked], { legacy:true,reason:'Сверено с 1С' })
  assert.throws(() => createBatch(store, warehouse, account, [marked], { day:previous,reconciled:true }), { status:409 })
  const batch = createBatch(store, warehouse, account, [toExport], { day:previous,reconciled:true })
  assert.equal(batch.reconciled_day,previous)
  assert.equal(batch.qty,2)
  assert.deepEqual(cells(batch.file)[1],['001','Чехол',2,250.05])
  assert.equal(createBatch(store, warehouse, account, [toExport], { day:previous,reconciled:true }).id,batch.id)
  updateBatch(store, warehouse.id, account, batch.id, 'confirm')
  assert.throws(() => createBatch(store, warehouse, account, [toExport], { day:previous,reconciled:true }), { status:409 })
  assert.equal(cabinet(store).start_day,cutoffDay)
  assert.deepEqual(history(store, warehouse.id)[0].events.map(e => e.action),['reconciled_export','confirmed'])
})

test('Два кабинета, одинаковые номера и разделение учебной базы', t => {
  const dir = directory(t)
  const real = openStore(dir)
  const demo = openStore(dir, true)
  try {
    seedDemo(demo)
    savePosting(real, 'defly', shipment(), now)
    savePosting(real, 'lisivo', shipment({ warehouseLabel:'Новосибирск' }), now)
    assert.equal(real.all("SELECT id FROM postings WHERE number='FO-1'").length, 2)
    assert.equal(real.all("SELECT id FROM postings WHERE number LIKE 'DEMO-%'").length, 0)
    assert.equal(demo.all("SELECT id FROM postings WHERE number='FO-1'").length, 0)
    assert.ok(demo.all("SELECT id FROM postings WHERE account='lisivo'").length > 5)
    assert.equal(demo.get("SELECT count(*) AS n FROM batches WHERE status='confirmed'").n, 2)
  } finally { real.close(); demo.close() }
})

test('Файл 1С, совпадение цены и названия, резервирование, отмена и повторная загрузка', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const handed = { status:'delivered', handed:true, handedAt:'2026-12-10T01:05:00.000Z' }
  savePosting(store, 'defly', shipment(handed), now)
  savePosting(store, 'defly', shipment({ ...handed, number:'FO-2' }), now)
  savePosting(store, 'defly', shipment({ ...handed, number:'FO-3',
    items: [{ sku:'90001', offer:'001', name:'Чехол', qty:1, price:30000 },
      { sku:'90002', offer:'001', name:'Другой чехол', qty:1, price:25005 }] }), now)
  const ids = store.all('SELECT id FROM items').map(x => x.id)
  const batch = createBatch(store, warehouse, account, ids, { day: '2026-12-10' })
  assert.deepEqual(cells(batch.file), [
    ['Артикул','Наименование','Количество','Цена'], ['001','Чехол',4,250.05],
    ['001','Чехол',1,300], ['001','Другой чехол',1,250.05],
  ])
  assert.equal(createBatch(store, warehouse, account, [...ids].reverse(), { day: '2026-12-10' }).id, batch.id)
  assert.deepEqual(getBatch(store, warehouse.id, batch.id).file, batch.file)
  assert.throws(() => createBatch(store, warehouse, account, [ids[0]], { day: '2026-12-10' }), { status:409 })
  updateBatch(store, warehouse.id, account, batch.id, 'confirm')
  assert.throws(() => updateBatch(store, warehouse.id, account, batch.id, 'confirm'), { status:409 })
  assert.throws(() => createBatch(store, warehouse, account, ids, { day: '2026-12-10' }), { status:409 })
  assert.throws(() => updateBatch(store, warehouse.id, account, batch.id, 'reverse', ''), { status:400 })
  updateBatch(store, warehouse.id, account, batch.id, 'reverse', 'Исправлено в 1С')
  const replacement = createBatch(store, warehouse, account, ids, { day: '2026-12-10' })
  assert.notEqual(replacement.id, batch.id)
  assert.equal(history(store, warehouse.id)[1].events.at(-1).reason, 'Исправлено в 1С')
})

test('Изменение артикула, возврат или состав позиции не приводят к повторному учёту', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const handed = { status:'delivered', handed:true, handedAt:'2026-12-10T01:00:00.000Z' }
  const posting = savePosting(store, 'defly', shipment(handed), now)
  const original = store.get('SELECT * FROM items WHERE posting=?', posting)
  const batch = createBatch(store, warehouse, account, [original.id], { day: '2026-12-10' })
  savePosting(store, 'defly', shipment({ ...handed, items:[{ ...original, offer:'001-new' }] }), now)
  assert.deepEqual(store.all('SELECT id FROM items WHERE posting=?',posting).map(r => r.id),[original.id])
  assert.throws(() => updateBatch(store, warehouse.id, account, batch.id, 'confirm'),{ status:409 })
  updateBatch(store, warehouse.id, account, batch.id, 'void', 'Обновился артикул')
  const replaced = createBatch(store, warehouse, account, [original.id], { day: '2026-12-10' })
  store.run('INSERT INTO returns(posting,return_id,sku,status,event_at,detected_at) VALUES (?,?,?,?,?,?)',posting,'11',original.sku,'В пункте выдачи',now,now)
  assert.throws(() => updateBatch(store, warehouse.id, account, replaced.id, 'confirm'),{ status:409 })
})

test('Выгрузка фулфилмента, перезапуск, комментарии и резервная копия', async t => {
  const dir = directory(t)
  let store = openStore(dir)
  const { warehouse, account } = fixtures(store)
  const id = savePosting(store, 'defly', shipment(), now)
  addNote(store, warehouse.id, id, { reason:'Ошибка остатков', comment:'Сверить позицию', reply:'Считаем' })
  store.close()
  store = openStore(dir)
  try {
    assert.equal(postingDetails(store, warehouse.id, id).notes[0].reply, 'Считаем')
    const result = fulfillment(store, warehouse, account, cutoffDay, now)
    assert.match(result.filename,/Хабаровск.+11\.12\.2026\.xlsx$/)
    assert.deepEqual(cells(result.file), [
      ['Номер отправления','Артикул','Наименование товара','Количество','Плановая дата отгрузки',
        'Плановое время отгрузки','Текущий статус','Комментарий сотрудника','Ответ фулфилмента'],
      ['FO-1','001','Чехол',2,'10.12.2026','12:00','Просрочен с предыдущих дней','Сверить позицию',''],
    ])
    const file = await store.snapshot()
    assert.equal(statSync(join(dir,file)).mode & 0o777, 0o600)
  } finally { store.close() }
})

function ozonSample(number, extras = {}) {
  return { posting_number:number, delivery_schema:'FBS', status:'awaiting_deliver',
    in_process_at:'2026-12-10T00:00:00Z', shipment_date:'2026-12-12T00:00:00Z',
    delivery_method:{ warehouse_id:'1',warehouse:'Хабаровск' },
    products:[{ sku:90001,offer_id:'001',name:'Чехол',quantity:1,price:{ amount:'700.00',currency:'RUB' } }],
    financial_data:{ products:[{ product_id:90001,customer_price:{ amount:'250.05',currency:'RUB' } }] },
    ...extras }
}

test('Фактическая цена, время передачи и статус после сборки', () => {
  const source = ozonSample('FO-1', { delivering_date:'2026-12-11T01:00:00Z' })
  const assembled = normalizePosting(source, now)
  assert.equal(assembled.handed,false)
  assert.equal(assembled.items[0].price,25005)
  const inMotion = normalizePosting({ ...source, status:'delivering' }, now)
  assert.equal(inMotion.handed,true)
  assert.equal(inMotion.handedAt,null)
  const detailed = normalizePosting({ ...source, status:'delivering', fact_delivery_date:source.delivering_date }, now)
  assert.equal(detailed.handedAt,'2026-12-11T01:00:00.000Z')
  assert.equal(normalizePosting({ ...source, financial_data:null }, now).items[0].price,null)
  assert.equal(normalizePosting({ ...source, delivery_schema:'rFBS' }, now),null)
})

test('Время из списка применяется к подтверждённой отгрузке и не заменяет точное время', t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  const listed = ozonSample('BULK', { status:'delivering', delivering_date:'2026-12-11T01:15:00Z' })
  const bulk = normalizePosting(listed, now, { useListHandoff:true })
  assert.equal(bulk.handedAt,'2026-12-11T01:15:00.000Z')
  assert.equal(bulk.handedSource,'list')
  assert.equal(normalizePosting({ ...listed,status:'awaiting_deliver' },now,{ useListHandoff:true }).handedAt,null)
  assert.equal(normalizePosting({ ...listed,status:'cancelled' },now,{ useListHandoff:true }).handedAt,null)
  savePosting(store,'defly',bulk,now)
  const exact = normalizePosting({ ...listed,fact_delivery_date:'2026-12-11T01:15:00.235Z' }, now)
  savePosting(store,'defly',exact,now)
  savePosting(store,'defly',bulk,now)
  const { counts,breakdown,rows } = viewRows(store,warehouse.id,account,cutoffDay,now)
  assert.equal(rows[0].handed_at,'2026-12-11T01:15:00.235Z')
  assert.equal(rows[0].handed_source,'detail')
  assert.equal(counts.actual,1)
  assert.equal(breakdown.byDeadline,1)
  assert.equal(breakdown.afterDeadline,0)
})

test('Около полуночи и конца смены требуется точное время', t => {
  const { store } = open(t)
  fixtures(store)
  const cases = [
    { status:'delivering',posting_number:'CUTOFF',delivering_date:'2026-12-11T02:00:00Z' },
    { status:'delivering',posting_number:'MIDNIGHT',delivering_date:'2026-12-10T14:00:00Z' },
  ]
  for (const sample of cases) {
    const posting = normalizePosting(ozonSample(sample.posting_number,sample), now,{ useListHandoff:true })
    const id = savePosting(store,'defly',posting,now)
    const row = store.get('SELECT handed,handed_at FROM postings WHERE id=?',id)
    assert.equal(row.handed,1)
    assert.equal(row.handed_at,null)
  }
})

test('Временные ошибки Ozon, Retry-After, ограничения и безопасная обработка ответа', async () => {
  let tries = 0
  const pauses = []
  const post = connect('123','secret-for-test',async () => {
    tries++
    if (tries === 1) return new Response('private response', { status:429, headers:{ 'Retry-After':'2' } })
    if (tries === 2) throw new Error('network')
    return new Response('{"id":12345678901234567}')
  }, async ms => { pauses.push(ms) })
  assert.equal((await post(endpoints.warehouses,{})).id,'12345678901234567')
  assert.ok(pauses.includes(2000))
  assert.equal(tries,3)
  await assert.rejects(post('/v4/posting/fbs/ship',{}),/метод чтения/)
  const invalid = connect('123','secret-for-test',async () => new Response('secret-for-test',{ status:403 }))
  await assert.rejects(invalid(endpoints.warehouses,{}), error => error.message.includes('403') && !error.message.includes('secret-for-test'))
})

test('Повторная синхронизация, пагинация и старое открытое отправление при сбое', async t => {
  const { store, dir } = open(t)
  fixtures(store)
  savePosting(store,'defly',shipment({number:'OLD'}),now)
  const vault = makeVault(dir)
  const encrypted = vault.seal('defly','local-test-key')
  assert.ok(!encrypted.includes('local-test-key'))
  assert.throws(() => vault.unseal('lisivo',encrypted))
  store.run("UPDATE accounts SET client='123',secret=? WHERE id='defly'",encrypted)
  let fail = false
  let detailCalls = 0
  let openCalls = 0
  const transport = async (path, body) => {
    if (path === endpoints.warehouses) return { warehouses:[{warehouse_id:'1',name:'Хабаровск'}],has_next:false }
    if (path === endpoints.list) {
      if (fail) throw new OzonError('Сбой Ozon',500)
      return body.cursor ? { postings:[ozonSample('NEW-2')],has_next:false }
        : { postings:[ozonSample('NEW-1')],has_next:true,cursor:'page2' }
    }
    if (path === endpoints.open) {
      openCalls++
      return { postings:[],has_next:false }
    }
    if (path === endpoints.detail) {
      detailCalls++
      return { result:ozonSample(body.posting_number) }
    }
    if (path === endpoints.rating) return { index:2.4,period_from:'2026-11-27',period_to:'2026-12-10' }
    if (path === endpoints.ratingPostings) {
      assert.equal(body.filter.date_from,'2026-11-26T21:00:00.000Z')
      assert.equal(body.filter.date_to,'2026-12-10T20:59:59.999Z')
      return { errors:[],has_next:false }
    }
    if (path === endpoints.returns) return { returns:[],has_next:false }
    if (path === endpoints.accrualTypes) return { accrual_types:[{ id:1,name:'Sale' }] }
    if (path === endpoints.accruals) return { accruals:[],last_id:'' }
    throw new Error(path)
  }
  const service = syncService(store,vault, () => transport)
  assert.equal(await service.refresh('defly').promise,true)
  assert.equal(await service.refresh('defly').promise,true)
  assert.equal(store.get('SELECT count(*) AS n FROM postings').n,3)
  assert.equal(cabinet(store).rating,2.4)
  assert.equal(cabinet(store).rating_error,null)
  assert.equal(detailCalls,1)
  assert.equal(openCalls,1)
  assert.equal(cabinet(store).bulk_handoff_ready,1)
  const before = cabinet(store).last_sync
  fail = true
  assert.equal(await service.refresh('defly').promise,false)
  assert.equal(cabinet(store).last_sync,before)
  assert.equal(store.get('SELECT count(*) AS n FROM postings').n,3)
})

test('Список появляется до ответа от точечного запроса Ozon', async t => {
  const { store, dir } = open(t)
  const { warehouse } = fixtures(store)
  const vault = makeVault(dir)
  store.run("UPDATE accounts SET client='123',secret=? WHERE id='defly'", vault.seal('defly','test-key'))
  let started
  const awaitingDetail = new Promise(resolve => { started = resolve })
  let finish
  const detail = new Promise(resolve => { finish = resolve })
  const handed = ozonSample('FO-SLOW', { status:'delivering' })
  const transport = async path => {
    if (path === endpoints.warehouses) return { warehouses:[{warehouse_id:'1',name:'Хабаровск'}],has_next:false }
    if (path === endpoints.list) return { postings:[handed],has_next:false }
    if (path === endpoints.open) return { postings:[],has_next:false }
    if (path === endpoints.detail) {
      started()
      return detail
    }
    if (path === endpoints.rating) return { index:2 }
    if (path === endpoints.ratingPostings) return { errors:[],has_next:false }
    if (path === endpoints.returns) return { returns:[],has_next:false }
    if (path === endpoints.accrualTypes) return { accrual_types:[{ id:1,name:'Sale' }] }
    if (path === endpoints.accruals) return { accruals:[],last_id:'' }
    throw new Error(path)
  }
  const service = syncService(store,vault, () => transport)
  const job = service.refresh('defly')
  let before
  try {
    await awaitingDetail
    before = viewRows(store,warehouse.id,cabinet(store),cutoffDay,now).rows[0]
    assert.equal(before.number,'FO-SLOW')
    assert.equal(before.handed,1)
    assert.equal(before.handed_at,null)
    assert.ok(cabinet(store).last_sync)
    assert.equal(service.progress('defly').label,'Уточняем время передачи')
  } finally {
    finish({ result:{ ...handed, fact_delivery_date:'2026-12-10T02:00:00Z' } })
    await job.promise
  }
  assert.equal(store.get('SELECT handed_at FROM postings WHERE id=?',before.id).handed_at,'2026-12-10T02:00:00.000Z')
})

test('Обновление Ozon дописывает назначение к уже известному статусу возврата', async t => {
  const { store, dir } = open(t)
  fixtures(store)
  const vault = makeVault(dir)
  store.run("UPDATE accounts SET client='123',secret=? WHERE id='defly'",vault.seal('defly','test-key'))
  const sample = ozonSample('RETURN', { status:'cancelled', cancellation:{cancelled_after_ship:true},
    delivering_date:'2026-12-11T01:10:00Z' })
  let destination
  const transport = async path => {
    if (path === endpoints.warehouses) return { warehouses:[{warehouse_id:'1',name:'Хабаровск'}],has_next:false }
    if (path === endpoints.list) return { postings:[sample],has_next:false }
    if (path === endpoints.open) return { postings:[],has_next:false }
    if (path === endpoints.returns) return { returns:[{ id:42,posting_number:'RETURN',schema:'FBS',product:{sku:90001},
      visual:{status:{display_name:'Ожидает отправки'},change_moment:'2026-12-11T03:00:00Z'},
      target_place:destination ? { name:destination } : undefined }],has_next:false }
    if (path === endpoints.rating) return { index:2 }
    if (path === endpoints.ratingPostings) return { errors:[],has_next:false }
    if (path === endpoints.accrualTypes) return { accrual_types:[{ id:1,name:'Sale' }] }
    if (path === endpoints.accruals) return { accruals:[],last_id:'' }
    throw new Error(path)
  }
  assert.equal(await syncService(store,vault,()=>transport).refresh('defly').promise,true)
  assert.equal(store.get('SELECT destination FROM returns').destination,null)
  destination = 'ХАБАРОВСК_335'
  assert.equal(await syncService(store,vault,()=>transport).refresh('defly').promise,true)
  assert.equal(store.get('SELECT destination FROM returns').destination,destination)
  assert.equal(store.get("SELECT count(*) AS n FROM events WHERE status='return'").n,1)
})

test('Штрафы берутся из операций, сборы суммируются отдельно и остаются на уровне кабинета', async t => {
  const { store } = open(t)
  const { warehouse, account } = fixtures(store)
  savePosting(store,'defly',shipment(),now)
  const post = async path => path === endpoints.accrualTypes ? { accrual_types:[
    { id:201,description:'Штраф за превышение индекса ошибок' },
    { id:203,description:'Сбор за увеличенное время отгрузки' },
  ] } : { accruals:[
    { accrual_id:'123',unit_number:'FO-1',posting:{ products:[{ sku:90001,
      delivery:{ services:[{type_id:201,accrued:{amount:'-250',currency:'RUB'}}] } }] } },
    { accrual_id:'124',unit_number:'',non_item_fee:{ type_id:203,accrued:{amount:'-70',currency:'RUB'} } },
  ],last_id:'' }
  await syncFinance(store,'defly',post,cutoffDay,cutoffDay)
  await syncFinance(store,'defly',post,cutoffDay,cutoffDay)
  const all = financeView(store,account,[warehouse],cutoffDay,cutoffDay,true)
  const byWarehouse = financeView(store,account,[warehouse],cutoffDay,cutoffDay,false)
  assert.equal(all.penalty,25000)
  assert.equal(all.time,7000)
  assert.equal(byWarehouse.time,0)
  assert.equal(byWarehouse.charges[0].sku,'90001')
  assert.equal(all.charges.length,2)
})
