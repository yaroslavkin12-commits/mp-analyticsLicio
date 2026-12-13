import { endpoints, money, OzonError, records } from './ozon.js'
import { rowsFor } from './postings.js'
import { addDays, cancelledStatuses, local } from './shifts.js'
import { nowUtc } from './store.js'

function feeKind(name, description) {
  const title = String(description ?? '').toLowerCase().replaceAll('ё', 'е')
  if (/увеличенн[а-я]* время (?:на |для )?отгрузк|сбор за (?:установленное |увеличенное )?время (?:на |для )?отгрузк/.test(title)
    || /(?:increased|extended).*ship(?:ping|ment)|time(?:for)?shipmentfee/i.test(name)) return 'time'
  if (/индекс[а-я]* ошибок|обработк[ауи] (?:операционных )?ошибок|штраф.*(?:просроч|отмен|за нарушение сроков отгрузки)/.test(title)
    || /errorindex|operationerror|late(?:ship|deliver).*penalty|seller.*cancel.*penalty/i.test(name)) return 'penalty'
  return null
}

function feeLines(rec) {
  const lines = []
  for (const product of rec.posting?.products ?? []) {
    for (const fee of product.delivery?.services ?? []) lines.push([fee, product.sku])
  }
  for (const group of rec.item_fees?.fees ?? []) {
    for (const fee of group.fees ?? []) lines.push([fee, group.sku])
  }
  if (rec.non_item_fee) lines.push([rec.non_item_fee, null])
  for (const fee of rec.container_fees?.fees ?? []) lines.push([fee, null])
  return lines
}

export async function syncFinance(store, account, post, from, to) {
  const dictionary = records(await post(endpoints.accrualTypes, {}), 'accrual_types')
  const types = new Map(dictionary.map(type => [String(type.id), type]))
  if (!types.size) throw new OzonError('Ozon вернул пустой справочник начислений.')
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const rows = new Map()
    const seen = new Set()
    let lastId = ''
    while (true) {
      const raw = await post(endpoints.accruals, { date: day, last_id: lastId })
      const data = raw.result ?? raw
      for (const rec of records(raw, 'accruals')) {
        feeLines(rec).forEach(([fee, sku], index) => {
          const type = types.get(String(fee.type_id))
          if (!type) return
          const kind = feeKind(type.name, type.description)
          if (!kind) return
          if (!rec.accrual_id) throw new OzonError('У начисления Ozon отсутствует идентификатор.')
          // Leave shop-level charges at account level, even when Ozon provided a unit number.
          const posting = rec.unit_number
          const trustedPosting = posting && store.get('SELECT id FROM postings WHERE account=? AND number=?', account, String(posting))
          const amount = money(fee.accrued)
          if (amount === null) throw new OzonError('Ozon вернул неподдерживаемую сумму начисления.')
          rows.set(String(rec.accrual_id) + ':' + index, [trustedPosting ? String(posting) : null,
            sku == null ? null : String(sku), kind, type.description || type.name, amount])
        })
      }
      lastId = data.last_id
      if (!lastId) break
      if (seen.has(lastId)) throw new OzonError('Ozon повторил курсор начислений.')
      seen.add(lastId)
    }
    store.transaction(() => {
      store.run('DELETE FROM charges WHERE account=? AND day=?', account, day)
      for (const [source, row] of rows) store.run('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?)', account, day, source, ...row)
      store.run(`INSERT INTO finance_days VALUES (?,?,?) ON CONFLICT(account,day)
        DO UPDATE SET loaded=excluded.loaded`, account, day, nowUtc())
    })
  }
}

export function financeView(store, account, warehouses, from, to, accountWide) {
  const now = nowUtc()
  const charges = store.all(`SELECT charges.*,postings.warehouse,warehouses.label AS warehouse_label
    FROM charges LEFT JOIN postings ON postings.number=charges.posting_number AND postings.account=charges.account
    LEFT JOIN warehouses ON warehouses.id=postings.warehouse
    WHERE charges.account=? AND charges.day BETWEEN ? AND ? ORDER BY charges.day DESC,charges.source`, account.id, from, to)
    .filter(row => accountWide || warehouses.some(w => w.id === row.warehouse))
  const rows = []
  const late = new Set()
  const overdue = new Set()
  const seller = new Set()
  const undated = new Set()
  for (const warehouse of warehouses) {
    const day = local(now, 'Asia/Novosibirsk').slice(0, 10)
    for (const row of rowsFor(store, warehouse.id, day, now, account)) {
      const pastDue = Boolean(row.deadline && row.deadline < now)
      const breach = pastDue && (row.handed_at ? row.handed_at > row.deadline
        : !row.handed && !cancelledStatuses.has(row.status) && !row.return_status)
      const cancelled = cancelledStatuses.has(row.status) && row.cancel_seller === 1
      const cancellationDay = cancelled && row.cancel_at
        ? local(row.cancel_at, row.shift_zone ?? 'Asia/Novosibirsk').slice(0, 10) : null
      const duties = row.shift_day >= from && row.shift_day <= to
      if (breach && duties) {
        late.add(row.id)
        if (!row.handed) overdue.add(row.id)
        rows.push({ ...row, warehouse_label: warehouse.label, violationDay: row.shift_day,
          violation: row.handed ? 'Поздняя отгрузка' : 'График склада нарушен' })
      }
      if (cancelled && cancellationDay >= from && cancellationDay <= to) {
        seller.add(row.number)
        rows.push({ ...row, warehouse_label: warehouse.label, violationDay: cancellationDay, violation: 'Отмена по вине продавца' })
      }
      if (cancelled && !cancellationDay && row.active) {
        undated.add(row.number)
        rows.push({ ...row, warehouse_label: warehouse.label, violationDay: null, violation: 'Отмена · дата неизвестна' })
      }
    }
  }
  if (accountWide) {
    for (const row of store.all(`SELECT number,occurred FROM quality_errors
      WHERE account=? AND kind='SELLER_CANCELLATION'`, account.id)) {
      const day = local(row.occurred, 'Europe/Moscow').slice(0, 10)
      if (day >= from && day <= to && !store.get('SELECT id FROM postings WHERE account=? AND number=?', account.id, row.number)) {
        seller.add(row.number)
      }
    }
  }
  const knownDays = store.all('SELECT day FROM finance_days WHERE account=? AND day BETWEEN ? AND ?', account.id, from, to)
  let days = 0
  for (let day = from; day <= to; day = addDays(day, 1)) days++
  const sum = kind => charges.filter(row => row.kind === kind).reduce((total, row) => total - row.amount, 0)
  return { rows, charges, known: knownDays.length, days, late: late.size, overdue: overdue.size, seller: seller.size, undated: undated.size,
    penalty: knownDays.length ? sum('penalty') : null, time: knownDays.length ? sum('time') : null,
    rating: account.rating, ratingAt: account.rating_at, ratingError: account.rating_error }
}
