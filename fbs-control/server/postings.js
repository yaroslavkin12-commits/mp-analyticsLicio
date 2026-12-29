import { cancelledStatuses, control, local, nextWorkingShift, shiftFor, shiftOn, unresolved } from './shifts.js'
import { InputError, nowUtc } from './store.js'

export const reasons = ['Причина неизвестна', 'Нет товара в наличии', 'Ошибка остатков',
  'Не успели собрать', 'Не успели отгрузить', 'Ошибка маркировки', 'Другая причина']

export const schedulesFor = (store, warehouse) =>
  store.all('SELECT rule FROM schedules WHERE warehouse=? ORDER BY effective', warehouse)
    .map(row => JSON.parse(row.rule))

export function getWarehouse(store, account, id) {
  const warehouse = store.get('SELECT * FROM warehouses WHERE id=? AND account=?', Number(id), account)
  if (!warehouse) throw new InputError('Склад не найден.', 404)
  return warehouse
}

export function warehouseFor(store, account, id, label) {
  store.run(`INSERT INTO warehouses(account,ozon_id,label) VALUES (?,?,?)
    ON CONFLICT(account,ozon_id) DO UPDATE SET label=excluded.label`, account, id, label)
  return store.get('SELECT * FROM warehouses WHERE account=? AND ozon_id=?', account, id)
}

export function savePosting(store, account, data, now = nowUtc()) {
  const warehouse = warehouseFor(store, account, data.warehouse, data.warehouseLabel)
  const prev = store.get('SELECT * FROM postings WHERE account=? AND number=?', account, data.number)
  // Preserve the original plan for completed/overdue shifts, including orders carried forward.
  const frozen = prev?.deadline && (prev.deadline <= now || prev.handed || cancelledStatuses.has(prev.status))
  const shift = frozen ? {
    day: prev.shift_day, zone: prev.shift_zone, cutoff: prev.cutoff, deadline: prev.deadline, revision: prev.revision,
  } : shiftFor(data.received ?? prev?.received, schedulesFor(store, warehouse.id))
  const handed = Number(Boolean(data.handed || prev?.handed))
  let handedAt = data.handedAt ?? prev?.handed_at ?? null
  let handedSource = data.handedAt ? data.handedSource ?? 'detail' : prev?.handed_source ?? null
  if (data.handedSource === 'list') {
    // The list is rounded to seconds. Get exact details near local midnight or the warehouse deadline.
    const ms = Date.parse(data.handedAt)
    const previousExact = prev?.handed_at && prev.handed_source !== 'list'
    const zone = shift?.zone ?? 'Asia/Novosibirsk'
    const localDelivery = local(ms, zone)
    const closeToMidnight = /T(00:00:00|23:59:59)$/.test(localDelivery)
    const actualCutoff = ms % 60_000 < 1000 && !previousExact
      ? shiftOn(localDelivery.slice(0, 10), schedulesFor(store, warehouse.id))?.deadline : null
    const closeToDeadline = [shift?.deadline, actualCutoff].some(time => time && Math.abs(ms - Date.parse(time)) < 1000)
    if (previousExact || closeToMidnight || closeToDeadline) {
      handedAt = prev?.handed_at ?? null
      handedSource = prev?.handed_source ?? null
    }
  }
  const detectedAt = prev?.detected_at ?? (handed ? now : null)
  const quality = cancelledStatuses.has(data.status) ? store.get(`SELECT occurred FROM quality_errors
    WHERE account=? AND number=? AND kind='SELLER_CANCELLATION' ORDER BY occurred DESC LIMIT 1`, account, data.number) : null
  const cancelAt = data.cancelAt ?? quality?.occurred ?? prev?.cancel_at ?? null
  const saved = store.get(`INSERT INTO postings
    (warehouse,account,number,received,ozon_due,ozon_no_delay,status,substatus,cancel_after,cancel_seller,
    cancel_reason,cancel_at,handed,handed_at,handed_source,detected_at,updated_at,shift_day,shift_zone,cutoff,deadline,revision)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(account,number) DO UPDATE SET warehouse=excluded.warehouse, received=excluded.received,
    ozon_due=excluded.ozon_due, ozon_no_delay=excluded.ozon_no_delay, status=excluded.status,
    substatus=excluded.substatus,cancel_after=excluded.cancel_after,cancel_seller=excluded.cancel_seller,
    cancel_reason=excluded.cancel_reason,cancel_at=excluded.cancel_at,handed=excluded.handed,
    handed_at=excluded.handed_at,handed_source=excluded.handed_source,detected_at=excluded.detected_at,updated_at=excluded.updated_at,
    shift_day=excluded.shift_day,shift_zone=excluded.shift_zone,cutoff=excluded.cutoff,
    deadline=excluded.deadline,revision=excluded.revision RETURNING id`,
    warehouse.id, account, data.number, data.received ?? prev?.received ?? null, data.ozonDue ?? prev?.ozon_due ?? null,
    data.ozonNoDelay ?? prev?.ozon_no_delay ?? null, data.status, data.substatus ?? null,
    Number(Boolean(data.cancelAfter)), quality ? 1 : data.cancelSeller == null ? prev?.cancel_seller ?? null : Number(data.cancelSeller),
    data.cancelReason ?? null, cancelAt, handed, handedAt, handedSource, detectedAt, now,
    shift?.day ?? null, shift?.zone ?? null, shift?.cutoff ?? null, shift?.deadline ?? null, shift?.revision ?? null)
  if (!prev || prev.status !== data.status || prev.substatus !== (data.substatus ?? null)
      || prev.handed_at !== handedAt || prev.handed !== handed) {
    const eventAt = handedAt && prev?.handed_at !== handedAt ? handedAt : cancelledStatuses.has(data.status) ? cancelAt : null
    store.run('INSERT INTO events(posting,status,substatus,event_at,detected_at) VALUES (?,?,?,?,?)',
      saved.id, data.status, data.substatus ?? null, eventAt, now)
  }
  if (data.items.length) {
    store.run('UPDATE items SET active=0 WHERE posting=?', saved.id)
    for (const item of data.items) {
      const current = item.sku
        ? store.get("SELECT id,price FROM items WHERE posting=? AND (sku=? OR (sku='' AND offer=?)) ORDER BY sku<>'' DESC LIMIT 1",
          saved.id, item.sku, item.offer)
        : store.get('SELECT id,price FROM items WHERE posting=? AND offer=? LIMIT 1', saved.id, item.offer)
      const price = item.price ?? (item.priceObserved ? null : current?.price ?? null)
      if (current) store.run('UPDATE items SET sku=?,offer=?,name=?,qty=?,price=?,active=1 WHERE id=?',
        item.sku, item.offer, item.name, item.qty, price, current.id)
      else store.run('INSERT INTO items(posting,sku,offer,name,qty,price) VALUES (?,?,?,?,?,?)',
        saved.id, item.sku, item.offer, item.name, item.qty, price)
    }
  }
  return saved.id
}

export function rowsFor(store, warehouse, day, now = nowUtc(), account = null) {
  const rows = store.all(`SELECT postings.*,items.id AS item,items.sku,items.offer,items.name,items.qty,items.price,items.active,
    returns.status AS return_status,returns.destination AS return_destination,
    resolution.outcome AS return_review_outcome,
    EXISTS(SELECT 1 FROM events WHERE posting=postings.id
      AND status IN ('cancelled','cancelled_from_split_pending')) AS had_cancellation,
    batches.status AS accounting,batches.id AS batch,notes.comment,notes.reason,notes.reply,notes.created AS note_at
    FROM postings JOIN items ON items.posting=postings.id
    LEFT JOIN returns ON returns.rowid=(SELECT rowid FROM returns WHERE posting=postings.id
      AND (sku IS NULL OR sku=items.sku) ORDER BY event_at DESC,detected_at DESC LIMIT 1)
    LEFT JOIN return_review_resolutions resolution ON resolution.item=items.id
    LEFT JOIN item_locks ON item_locks.item=items.id LEFT JOIN batches ON batches.id=item_locks.batch
    LEFT JOIN notes ON notes.id=(SELECT id FROM notes WHERE posting=postings.id ORDER BY id DESC LIMIT 1)
    WHERE postings.warehouse=? AND (items.active=1 OR batches.id IS NOT NULL)`, warehouse)
  return rows.map(row => {
    const [controlId, statusLabel, action] = control(row, day, now)
    const zone = row.shift_zone ?? account?.warehouseZone ?? 'Asia/Novosibirsk'
    const actualDay = row.handed_at ? local(row.handed_at, zone).slice(0, 10) : null
    const earliestDay = actualDay ?? (row.handed && row.received ? local(row.received, zone).slice(0, 10) : null)
    const legacyCandidate = Boolean(row.handed && (!account?.start_day || !earliestDay || earliestDay < account.start_day))
    const cancellationAfterHandoff = (row.had_cancellation || cancelledStatuses.has(row.status)) && (row.handed || row.cancel_after)
    const returnReview = Boolean(cancellationAfterHandoff && !row.return_review_outcome && (!legacyCandidate || row.accounting))
    const couldShip = row.active && row.handed && !row.return_status && !cancelledStatuses.has(row.status) && !cancellationAfterHandoff
    const accountingAction = couldShip && !row.accounting && !actualDay ? 'Уточнить время передачи' : action
    const exportable = Boolean(couldShip && actualDay && row.price != null && row.offer && account?.price_verified && !row.accounting)
    return Object.assign(row, { controlId, statusLabel, action: accountingAction, actualDay, legacyCandidate, returnReview,
      eligible: exportable && !legacyCandidate,
      reconcileEligible: exportable && Boolean(account?.start_day) && actualDay < account.start_day,
      forAccounting: Boolean(couldShip && !['confirmed', 'legacy'].includes(row.accounting)),
      problem: unresolved.has(controlId) && row.shift_day <= day,
    })
  }).sort((a, b) => Number(b.controlId === 'carry') - Number(a.controlId === 'carry')
    || (a.deadline ?? 'z').localeCompare(b.deadline ?? 'z') || a.number.localeCompare(b.number) || a.item - b.item)
}

export const problemForDay = (row, day) => row.active &&
  (row.problem || (row.controlId === 'late' && row.actualDay === day))

function confirmedPenalties(store, warehouse) {
  const charges = store.all(`SELECT charges.posting_number,charges.sku,-sum(charges.amount) AS penalty
    FROM charges JOIN postings ON postings.account=charges.account AND postings.number=charges.posting_number
    WHERE postings.warehouse=? AND charges.kind='penalty'
    GROUP BY charges.posting_number,charges.sku`, warehouse)
  return new Map(charges.map(row => [JSON.stringify([row.posting_number,row.sku]), row.penalty]))
}

export function viewRows(store, warehouse, account, day, now = nowUtc()) {
  const schedules = schedulesFor(store, warehouse)
  const currentZone = schedules.findLast(rule => rule.effective <= day)?.zone
  const rows = rowsFor(store, warehouse, day, now, { ...account, warehouseZone: currentZone })
  const following = nextWorkingShift(day,schedules)?.day ?? null
  const plan = row => row.shift_day === day && row.controlId !== 'early'
    && !['cancel', 'cancelAfter'].includes(row.controlId)
  const actual = row => row.actualDay === day
  const shiftDeadline = shiftOn(day, schedules)?.deadline
  const accountingDays = new Map()
  let penalties
  const breakdown = { inPlan: 0, earlier: 0, later: 0, cancelled: 0, unplanned: 0,
    planPending: 0, planUnknown: 0, planOtherDay: 0, byDeadline: 0, afterDeadline: 0 }
  for (const row of rows) {
    row.tags = []
    if (row.active && plan(row)) {
      row.tags.push('plan')
      if (!row.handed) breakdown.planPending += row.qty
      else if (!row.actualDay) breakdown.planUnknown += row.qty
      else if (!actual(row)) breakdown.planOtherDay += row.qty
    }
    if (row.active && actual(row)) {
      row.tags.push('actual')
      const bucket = row.tags.includes('plan') ? 'inPlan' : cancelledStatuses.has(row.status) ? 'cancelled'
        : !row.shift_day ? 'unplanned' : row.shift_day < day ? 'earlier' : 'later'
      breakdown[bucket] += row.qty
      if (shiftDeadline) breakdown[row.handed_at <= shiftDeadline ? 'byDeadline' : 'afterDeadline'] += row.qty
    }
    if (problemForDay(row, day)) {
      row.tags.push('problem')
      penalties ??= confirmedPenalties(store, warehouse)
      row.postingPenalty = penalties.get(JSON.stringify([row.number,null])) ?? null
      row.itemPenalty = penalties.get(JSON.stringify([row.number,row.sku])) ?? null
    }
    if (row.forAccounting && row.actualDay && !row.legacyCandidate) {
      if (actual(row)) row.tags.push('accounting')
      if (!accountingDays.has(row.actualDay)) {
        accountingDays.set(row.actualDay, { day: row.actualDay, qty: 0, readyQty: 0, pendingQty: 0 })
      }
      const balance = accountingDays.get(row.actualDay)
      balance.qty += row.qty
      if (row.eligible) balance.readyQty += row.qty
      if (row.accounting === 'pending') balance.pendingQty += row.qty
    }
    if (['confirmed', 'legacy'].includes(row.accounting)) row.tags.push('tracked')
    if (following && !row.handed && row.shift_day === following && row.controlId === 'next') row.tags.push('next')
    if (cancelledStatuses.has(row.status)) row.tags.push('cancel')
    const unscheduled = !row.shift_day && (
      (!row.handed && !cancelledStatuses.has(row.status)) ||
      (row.received && local(row.received, row.shift_zone ?? schedules.at(-1)?.zone ?? 'Asia/Novosibirsk').slice(0, 10) === day)
    )
    if (row.shift_day === day || actual(row) || row.problem || row.tags.includes('next') || unscheduled) row.tags.push('all')
  }
  return { rows, breakdown, nextShiftDay: following, accountingDays: [...accountingDays.values()].sort((a, b) => b.day.localeCompare(a.day)),
    counts: Object.fromEntries(['plan', 'actual', 'problem', 'accounting'].map(tag => [
    tag, rows.filter(row => row.tags.includes(tag)).reduce((sum, row) => sum + row.qty, 0),
  ])) }
}


const returnOutcomes = new Set(['retained','received','fbo'])

export function resolveReturnReview(store, warehouse, account, item, body) {
  const itemId = Number(item)
  const note = typeof body.note === 'string' ? body.note.trim() : ''
  if (!Number.isSafeInteger(itemId) || itemId < 1 || !returnOutcomes.has(body.outcome) || note.length > 500) {
    throw new InputError('Укажите результат проверки и комментарий до 500 символов.')
  }
  return store.transaction(() => {
    const now = nowUtc()
    const schedule = schedulesFor(store, warehouse.id).findLast(rule => rule.effective <= local(now, rule.zone).slice(0, 10))
    const zone = schedule?.zone ?? 'Asia/Novosibirsk'
    const row = rowsFor(store, warehouse.id, local(now,zone).slice(0, 10), now, { ...account, warehouseZone:zone })
      .find(row => row.item === itemId)
    if (!row) throw new InputError('Позиция не найдена на этом складе.', 404)
    if (row.return_review_outcome) return { ok: true }
    if (!row.returnReview) throw new InputError('По этой позиции нет открытой проверки возврата.', 409)
    store.run('INSERT INTO return_review_resolutions VALUES (?,?,?,?)', itemId, body.outcome, note, now)
    return { ok: true }
  })
}

export function postingDetails(store, warehouse, id) {
  const row = store.get('SELECT * FROM postings WHERE warehouse=? AND id=?', warehouse, Number(id))
  if (!row) throw new InputError('Отправление не найдено.', 404)
  return { row, notes: store.all('SELECT * FROM notes WHERE posting=? ORDER BY id DESC', row.id),
    returnResolutions: store.all(`SELECT items.offer,items.name,return_review_resolutions.*
      FROM return_review_resolutions JOIN items ON items.id=return_review_resolutions.item
      WHERE items.posting=? ORDER BY return_review_resolutions.created DESC`, row.id),
    returns: store.all('SELECT * FROM returns WHERE posting=? ORDER BY event_at DESC', row.id),
    events: store.all('SELECT * FROM events WHERE posting=? ORDER BY id DESC', row.id) }
}

export function addNote(store, warehouse, id, body) {
  const { row } = postingDetails(store, warehouse, id)
  const comment = typeof body.comment === 'string' ? body.comment.trim() : ''
  const reply = typeof body.reply === 'string' ? body.reply.trim() : ''
  if (!reasons.includes(body.reason) || comment.length > 2000 || reply.length > 2000) {
    throw new InputError('Проверьте причину и длину комментария (до 2000 символов).')
  }
  store.run('INSERT INTO notes(posting,reason,comment,reply,created) VALUES (?,?,?,?,?)',
    row.id, body.reason, comment, reply, nowUtc())
}
