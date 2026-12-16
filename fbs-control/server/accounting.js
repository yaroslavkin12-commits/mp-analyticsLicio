import { randomUUID } from 'node:crypto'
import XLSX from 'xlsx'
import { problemForDay, rowsFor, schedulesFor } from './postings.js'
import { asDay, local } from './shifts.js'
import { InputError, nowUtc } from './store.js'

function workbook(rows, widths, name) {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet(rows)
  sheet['!cols'] = widths.map(wch => ({ wch }))
  sheet['!autofilter'] = { ref: sheet['!ref'] }
  XLSX.utils.book_append_sheet(book, sheet, name)
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true })
}

function accountWithZone(store, account, warehouse, now) {
  const utcDay = now.slice(0, 10)
  const rule = schedulesFor(store, warehouse).findLast(s => s.effective <= utcDay)
  return { ...account, warehouseZone: rule?.zone }
}

const displayDay = day => day.split('-').reverse().join('.')
const safeName = name => name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ').trim()

const issueStatuses = ['carry', 'unpacked', 'unshipped', 'late']

export function fulfillment(store, warehouse, account, day, now = nowUtc(), statuses = issueStatuses.slice(0, -1)) {
  if (!statuses.length || statuses.some(status => !issueStatuses.includes(status))) {
    throw new InputError('Выберите статусы проблемных отправлений.')
  }
  const cabinet = accountWithZone(store, account, warehouse.id, now)
  const items = rowsFor(store, warehouse.id, day, now, cabinet)
    .filter(row => problemForDay(row, day) && statuses.includes(row.controlId))
  const rows = [['Номер отправления', 'Артикул', 'Наименование товара', 'Количество',
    'Плановая дата отгрузки', 'Плановое время отгрузки', 'Текущий статус', 'Комментарий сотрудника', 'Ответ фулфилмента']]
  for (const row of items) rows.push([row.number, row.offer, row.name, row.qty, displayDay(row.shift_day),
    local(row.deadline, row.shift_zone).slice(11, 16), row.statusLabel, row.comment || '', ''])
  return { file: workbook(rows, [23, 18, 38, 13, 23, 23, 34, 30, 30], 'Отправления'),
    filename: safeName(account.label + ' — ' + warehouse.label + ' — Проблемные отправления — ' + displayDay(day)) + '.xlsx' }
}

function makeFile(items) {
  const grouped = new Map()
  for (const item of items) {
    const key = JSON.stringify([item.offer, item.name, item.price])
    const row = grouped.get(key) ?? [item.offer, item.name, 0, item.price / 100]
    row[2] += item.qty
    grouped.set(key, row)
  }
  return workbook([['Артикул', 'Наименование', 'Количество', 'Цена'], ...grouped.values()], [22, 52, 16, 16], 'Товары')
}

export function downloadAccounting(store, warehouse, account, ids, day) {
  if (!asDay(day) || !Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new InputError('Выберите дату отгрузки и товарные позиции.')
  }
  const now = nowUtc()
  const cabinet = accountWithZone(store, account, warehouse.id, now)
  const eligible = new Map(rowsFor(store, warehouse.id, day, now, cabinet)
    .filter(row => row.eligible && row.actualDay === day).map(row => [row.item, row]))
  const items = [...new Set(ids)].map(id => eligible.get(id))
  if (items.some(row => !row)) throw new InputError('Часть позиций уже в учёте или требует сверки. Обновите список.', 409)
  return { file: makeFile(items),
    filename: safeName(account.label + ' — ' + warehouse.label + ' — Для 1С — ' + displayDay(day)) + '.xlsx' }
}

export function getBatch(store, warehouse, id) {
  const batch = store.get('SELECT * FROM batches WHERE warehouse=? AND id=?', warehouse, Number(id))
  if (!batch) throw new InputError('Выгрузка не найдена.', 404)
  return batch
}

function saveEvent(store, batch, action, reason = null) {
  store.run('INSERT INTO batch_events(batch,action,reason,created) VALUES (?,?,?,?)', batch, action, reason, nowUtc())
}

export function history(store, warehouse) {
  return store.all(`SELECT id,number,created,confirmed,status,qty,total,filename,reconciled_day FROM batches
    WHERE warehouse=? ORDER BY id DESC`, warehouse).map(batch => ({
    ...batch, items: store.all('SELECT * FROM batch_items WHERE batch=? ORDER BY posting_number,item', batch.id),
    events: store.all('SELECT * FROM batch_events WHERE batch=? ORDER BY id', batch.id),
  }))
}

export function createBatch(store, warehouse, account, ids, { day, legacy = false, reconciled = false, reason = '' } = {}) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new InputError('Выберите товарные позиции.')
  }
  if (legacy && reconciled) throw new InputError('Выберите одно действие для начальной сверки.')
  if (!legacy && !asDay(day)) throw new InputError('Выберите дату фактической отгрузки для выгрузки 1С.')
  if (legacy && !String(reason).trim()) throw new InputError('Укажите основание предыдущего учёта.')
  return store.transaction(() => {
    const now = nowUtc()
    const rows = rowsFor(store, warehouse.id, now.slice(0, 10), now, accountWithZone(store, account, warehouse.id, now))
    const selected = new Set(ids)
    const items = rows.filter(row => selected.has(row.item))
    if (items.length !== selected.size) throw new InputError('Некоторые позиции больше недоступны.', 409)
    if (!legacy && items.some(row => row.actualDay !== day)) {
      throw new InputError('В одну выгрузку входят только позиции, отгруженные в выбранную дату.', 409)
    }
    if (!legacy && items.every(row => row.accounting === 'pending' && row.batch === items[0].batch)) {
      const current = getBatch(store, warehouse.id, items[0].batch)
      const size = store.get('SELECT count(*) AS n FROM batch_items WHERE batch=?', current.id).n
      if (items.length === size && current.reconciled_day === (reconciled ? day : null)) return current
    }
    const allowed = legacy ? row => !row.accounting && row.handed && row.legacyCandidate
      : reconciled ? row => row.reconcileEligible : row => row.eligible
    if (!items.every(allowed)) throw new InputError('Часть позиций уже в учёте или требует сверки. Обновите список.', 409)
    const number = (legacy ? 'СВ-' : '1С-') + randomUUID().slice(0, 8).toUpperCase()
    const filename = legacy ? null : safeName(account.label + ' — ' + warehouse.label + ' — ' + displayDay(day) + ' — ' + number) + '.xlsx'
    const qty = items.reduce((sum, row) => sum + row.qty, 0)
    const total = items.some(row => row.price == null) ? null : items.reduce((sum, row) => sum + row.qty * row.price, 0)
    const file = legacy ? null : makeFile(items)
    const { lastInsertRowid: id } = store.run(`INSERT INTO batches
      (warehouse,number,created,confirmed,status,qty,total,filename,file,reconciled_day) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    warehouse.id, number, now, legacy ? now : null, legacy ? 'legacy' : 'pending', qty, total, filename, file, reconciled ? day : null)
    for (const row of items) {
      store.run('INSERT INTO batch_items VALUES (?,?,?,?,?,?,?)', id, row.item, row.number, row.offer, row.name, row.qty, row.price)
      store.run('INSERT INTO item_locks VALUES (?,?)', row.item, id)
    }
    saveEvent(store, id, legacy ? 'legacy' : reconciled ? 'reconciled_export' : 'created', legacy ? String(reason).trim().slice(0, 500) : null)
    return getBatch(store, warehouse.id, id)
  })
}

export function updateBatch(store, warehouse, account, id, operation, reason) {
  return store.transaction(() => {
    const batch = getBatch(store, warehouse, id)
    if (operation === 'confirm') {
      if (batch.status !== 'pending') throw new InputError('Эту выгрузку уже обработали.', 409)
      const now = nowUtc()
      const current = new Map(rowsFor(store, warehouse, now.slice(0, 10), now, accountWithZone(store, account, warehouse, now)).map(row => [row.item, row]))
      const snapshot = store.all('SELECT * FROM batch_items WHERE batch=?', batch.id)
      if (!account.price_verified || snapshot.some(item => {
        const row = current.get(item.item)
        if (!row || row.batch !== batch.id || !row.forAccounting) return true
        const dateChanged = batch.reconciled_day
          ? row.actualDay !== batch.reconciled_day || !row.legacyCandidate : row.legacyCandidate
        return dateChanged
          || row.qty !== item.qty || row.price !== item.price || row.name !== item.name || row.offer !== item.offer
      })) throw new InputError('Данные выгрузки изменились. Сверьте файл с 1С и отмените выгрузку перед заменой.', 409)
      store.run("UPDATE batches SET status='confirmed',confirmed=? WHERE id=?", now, batch.id)
      saveEvent(store, batch.id, 'confirmed')
    } else {
      const status = operation === 'void' && batch.status === 'pending' ? 'void'
        : operation === 'reverse' && ['confirmed', 'legacy'].includes(batch.status) ? 'reversed' : null
      if (!status || typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
        throw new InputError('Операция недоступна или не указана причина.')
      }
      store.run('UPDATE batches SET status=? WHERE id=?', status, batch.id)
      store.run('DELETE FROM item_locks WHERE batch=?', batch.id)
      saveEvent(store, batch.id, status, reason.trim())
    }
    return { id: batch.id }
  })
}
