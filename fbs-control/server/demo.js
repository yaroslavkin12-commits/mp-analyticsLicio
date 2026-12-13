import { addDays, local, toUtc } from './shifts.js'
import { addNote, savePosting } from './postings.js'
import { createBatch, updateBatch } from './accounting.js'
import { nowUtc } from './store.js'

const demoStart = 'DEMO-'
const products = [
  ['V017-2K', 'Дефлекторы окон Lada Vesta', 219000],
  ['UT-042', 'Утеплитель капота № 42', 149000],
  ['CH-221', 'Чехол на сиденье универсальный', 285000],
  ['DF-309', 'Дефлектор капота Kia Rio', 195000],
  ['KM-109', 'Коврик в багажник Hyundai Solaris', 179000],
  ['DF-524', 'Дефлекторы окон Haval Jolion', 247000],
]

export function seedDemo(store) {
  if (store.get('SELECT id FROM warehouses LIMIT 1')) return
  store.transaction(() => {
    const now = nowUtc()
    for (const [account, label, zone, offset] of [
      ['defly', 'Хабаровск', 'Asia/Vladivostok', 0],
      ['lisivo', 'Новосибирск', 'Asia/Novosibirsk', 100],
    ]) {
      const day = local(now, zone).slice(0, 10)
      const todayDeadline = toUtc(day, '12:00', zone)
      const base = now >= todayDeadline ? day : addDays(day, -1)
      const yesterday = addDays(base, -1)
      const tomorrow = addDays(base, 1)
      const start = addDays(base, -14)
      const at = (date, time) => toUtc(date, time, zone)
      const cfg = { effective: start, cutoff: '08:00', deadline: '12:00', zone, weekdays: [1,2,3,4,5,6,7], exceptions: {} }
      const { lastInsertRowid: warehouse } = store.run(
        'INSERT INTO warehouses(account,ozon_id,label,enabled) VALUES (?,?,?,1)', account, 'demo', label)
      store.run('INSERT INTO schedules VALUES (?,?,?)', warehouse, start, JSON.stringify(cfg))
      store.run('UPDATE accounts SET start_day=?, price_verified=1,last_sync=?,rating=?,rating_at=? WHERE id=?',
        start, now, offset ? 1.2 : 2.8, now, account)
      const make = (index, date, time, status, product, qty, overrides = {}) => {
        const [offer, name, price] = offset ? ['LS-' + (100 + product), ['Толстовка базовая', 'Футболка хлопковая',
          'Брюки прямого кроя', 'Свитшот унисекс', 'Лонгслив', 'Рубашка хлопковая'][product], products[product][2]] : products[product]
        return savePosting(store, account, {
          warehouse: 'demo', warehouseLabel: label, number: demoStart + (46801 + index + offset) + '-01',
          received: at(date, time), ozonDue: at(addDays(date, 1), '13:00'), status,
          handed: Boolean(overrides.handedAt), items: [{ sku: 'demo' + product, offer, name, qty, price }],
          ...overrides,
        }, now)
      }
      make(0, yesterday, '15:42', 'delivering', 0, 2, { handedAt: at(base, '10:14') })
      const carry = make(1, yesterday, '06:24', 'awaiting_packaging', 1, 1)
      make(2, base, '06:39', 'awaiting_deliver', 2, 1)
      const unpacked = make(3, base, '07:25', 'awaiting_packaging', 3, 3)
      const late = make(4, yesterday, '07:08', 'delivering', 4, 2, { handedAt: at(base, '09:42') })
      make(5, yesterday, '10:55', 'delivered', 5, 1, { handedAt: at(yesterday, '17:02') })
      make(6, base, '08:03', 'awaiting_packaging', 1, 2)
      make(7, yesterday, '19:50', 'cancelled', 3, 1, { cancelSeller: true, cancelAt: at(base, '07:30'), cancelReason: 'Нет товара' })
      const returned = make(8, base, '05:40', 'cancelled', 2, 1, { handedAt: at(base, '08:58'), cancelAfter: true })
      store.run('INSERT INTO returns(posting,return_id,sku,status,event_at,detected_at,destination) VALUES (?,?,?,?,?,?,?)',
        returned, 'demo-8', 'demo2', 'Ожидает отправки', at(base, '10:00'), now, label + ' · учебный ПВЗ')
      const multi = make(9, yesterday, '16:07', 'delivered', 0, 1, { handedAt: at(base, '11:21') })
      const row = store.get('SELECT * FROM items WHERE posting=?', multi)
      store.run('UPDATE items SET price=? WHERE id=?', row.price - 22000, row.id)
      store.run('INSERT INTO items(posting,sku,offer,name,qty,price) VALUES (?,?,?,?,?,?)',
        multi, 'demo-accessory', offset ? 'LS-222' : 'KM-010', offset ? 'Ремень текстильный' : 'Комплект креплений', 2, 49000)
      const tracked = make(10, yesterday, '14:07', 'delivered', 3, 4, { handedAt: at(base, '09:05') })
      make(11, tomorrow, '06:32', 'awaiting_packaging', 5, 1, { received: at(base, '09:32') })
      addNote(store, warehouse, carry, { reason: 'Ошибка остатков',
        comment: 'Сверить остаток на складе', reply: 'Проверяем место хранения' })
      addNote(store, warehouse, unpacked, { reason: 'Не успели собрать', comment: 'Уточнить время сборки', reply: '' })
      const trackedItem = store.get('SELECT id FROM items WHERE posting=?', tracked)
      const cabinet = store.get('SELECT * FROM accounts WHERE id=?', account)
      // The seed runs in a transaction, and stores the same workbook and audit data as a real export.
      const views = { ...store, transaction: fn => fn() }
      const entry = createBatch(views, { id: warehouse, label }, cabinet, [trackedItem.id], { day: base })
      updateBatch(views, warehouse, cabinet, entry.id, 'confirm')
      store.run('INSERT INTO finance_days VALUES (?,?,?)', account, base, now)
      const posting = store.get('SELECT number FROM postings WHERE id=?', late)
      store.run('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)', account, base, 'demo-1',
        posting.number, null, 'penalty', 'Штраф за превышение индекса ошибок', -12000)
      store.run('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)', account, base, 'demo-2',
        null, null, 'time', 'Сбор за увеличенное время отгрузки · пример', -3500)
    }
  })
}
