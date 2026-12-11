import { addDays, asDay, cancelledStatuses, local } from './shifts.js'
import { collectCursor, connect, endpoints, iso, normalizePosting, OzonError, records } from './ozon.js'
import { savePosting, warehouseFor } from './postings.js'
import { syncFinance } from './finance.js'
import { InputError, nowUtc } from './store.js'

const msDay = 86_400_000
const withFinancial = { financial_data: true }
const dateBefore = (now, days) => new Date(Date.parse(now) - msDay * days).toISOString()
const userError = error => error instanceof OzonError ? error.message : 'Локальная ошибка синхронизации.'

export async function collectWarehouses(post) {
  return collectCursor(post, endpoints.warehouses, { limit: 100 }, 'warehouses')
}

function saveWarehouses(store, account, warehouses) {
  for (const w of warehouses) {
    if (!w.warehouse_id || !w.name) throw new OzonError('Ozon вернул склад без идентификатора или названия.')
    if (w.is_rfbs === true) continue
    warehouseFor(store, account, String(w.warehouse_id), w.name)
  }
}

async function downloadPostings(store, account, post, now) {
  const minimum = dateBefore(now, 364)
  const requested = account.last_sync ? dateBefore(account.last_sync, 1)
    : account.start_day && account.start_day < dateBefore(now, 30).slice(0, 10)
      ? account.start_day + 'T00:00:00.000Z' : dateBefore(now, 30)
  const start = requested < minimum ? minimum : requested < now ? requested : dateBefore(now, 1)
  const byNumber = new Map()
  const append = list => {
    for (const p of list) {
      if (!p.posting_number) throw new OzonError('Ozon вернул отправление без номера.')
      const previous = byNumber.get(p.posting_number)
      byNumber.set(p.posting_number, { ...previous, ...p,
        financial_data: p.financial_data ?? previous?.financial_data })
    }
  }
  for (let since = start; since < now;) {
    const to = new Date(Math.min(Date.parse(since) + 30 * msDay, Date.parse(now))).toISOString()
    append(await collectCursor(post, endpoints.list, {
      filter: { since, to }, limit: 100, sort_dir: 'ASC', with: withFinancial,
    }, 'postings'))
    since = to
  }
  if (account.last_sync && start > minimum) {
    append(await collectCursor(post, endpoints.list, {
      filter: { since: minimum, to: start, last_changed_status_date: { from: start, to: now } },
      limit: 100, sort_dir: 'ASC', with: withFinancial,
    }, 'postings'))
  }
  append(await collectCursor(post, endpoints.open, {
    filter: { cutoff_from: minimum, cutoff_to: new Date(Date.parse(now) + 2 * msDay).toISOString() },
    limit: 100, sort_dir: 'ASC', with: withFinancial,
  }, 'postings'))
  const details = new Set()
  const known = store.all('SELECT number,status,handed,handed_at FROM postings WHERE account=?', account.id)
  for (const row of known) {
    if (!byNumber.has(row.number) && row.status !== 'delivered' && !cancelledStatuses.has(row.status)) details.add(row.number)
  }
  const old = new Map(known.map(row => [row.number, row]))
  for (const [number, raw] of byNumber) {
    const item = normalizePosting(raw, now)
    if (!item) continue
    if (item.handed && !item.handedAt && !old.get(number)?.handed_at) details.add(number)
    if (cancelledStatuses.has(item.status) && !cancelledStatuses.has(old.get(number)?.status)
        && item.cancelAfter && !item.handedAt) details.add(number)
  }
  for (const number of details) {
    const data = await post(endpoints.detail, { posting_number: number, with: withFinancial })
    if (data.result?.posting_number !== number) throw new OzonError('Ozon вернул другое отправление при точном запросе.')
    append([data.result])
  }
  return [...byNumber.values()].map(raw => normalizePosting(raw, now)).filter(Boolean)
}

async function syncReturns(store, account, post, now, since) {
  const last = new Set()
  const updates = new Map()
  let cursor = 0
  while (true) {
    const data = await post(endpoints.returns, {
      filter: { return_schema: 'FBS', visual_status_change_moment: { time_from: since, time_to: now } },
      limit: 500, last_id: cursor,
    })
    const rows = records(data, 'returns')
    for (const row of rows) {
      if (!row.posting_number || String(row.schema).toLowerCase() !== 'fbs') continue
      const time = iso(row.visual?.change_moment)
      if (!row.id) throw new OzonError('Ozon вернул возврат без идентификатора.')
      updates.set(String(row.id), { number: row.posting_number,
        sku: row.product?.sku ? String(row.product.sku) : null, time,
        status: row.visual?.status?.display_name || row.return_reason_name || 'Возврат' })
    }
    const result = data.result ?? data
    if (typeof result.has_next !== 'boolean') throw new OzonError('Ozon не указал наличие следующей страницы возвратов.')
    if (!result.has_next) break
    cursor = rows.at(-1)?.id
    if (!/^\d+$/.test(String(cursor)) || String(cursor) === '0' || last.has(String(cursor))) throw new OzonError('Ozon не вернул следующий возврат.')
    last.add(String(cursor))
  }
  store.transaction(() => {
    for (const [id, update] of updates) {
      const row = store.get('SELECT id FROM postings WHERE account=? AND number=?', account, update.number)
      if (!row) continue
      const previous = store.get('SELECT * FROM returns WHERE posting=? AND return_id=?', row.id, id)
      if (previous?.event_at && (!update.time || previous.event_at > update.time)) continue
      if (previous?.status === update.status && previous.event_at === update.time) continue
      store.run(`INSERT INTO returns VALUES (?,?,?,?,?,?) ON CONFLICT(posting,return_id) DO UPDATE SET
        sku=excluded.sku,status=excluded.status,event_at=excluded.event_at,detected_at=excluded.detected_at`,
      row.id, id, update.sku, update.status, update.time, now)
      store.run('INSERT INTO events(posting,status,substatus,event_at,detected_at) VALUES (?,?,?,?,?)',
        row.id, 'return', update.status, update.time, now)
    }
  })
}

async function syncQualityPostings(store, account, post, from, to) {
  const rows = await collectCursor(post, endpoints.ratingPostings,
    { filter: { date_from: from, date_to: to }, limit: 100 }, 'errors')
  store.transaction(() => {
    for (const row of rows) {
      const time = iso(row.error_at)
      if (!time || !row.posting_number || String(row.delivery_schema).toUpperCase() !== 'FBS'
        || !['SELLER_CANCELLATION', 'SELLER_DELAY'].includes(row.posting_error_type)) continue
      store.run('INSERT OR IGNORE INTO quality_errors VALUES (?,?,?,?)',
        account, row.posting_number, row.posting_error_type, time)
      if (row.posting_error_type !== 'SELLER_CANCELLATION') continue
      const item = store.get('SELECT id,cancel_at FROM postings WHERE account=? AND number=?', account, row.posting_number)
      if (!item) continue
      store.run('UPDATE postings SET cancel_seller=1,cancel_at=? WHERE id=?', time, item.id)
      if (item.cancel_at !== time) {
        store.run('INSERT INTO events(posting,status,substatus,event_at,detected_at) VALUES (?,?,?,?,?)',
          item.id, 'cancelled', 'SELLER_CANCELLATION', time, nowUtc())
      }
    }
  })
}

async function syncRating(store, account, post, now) {
  try {
    const raw = await post(endpoints.rating, {})
    const shape = raw.result ?? raw
    const value = shape.index
    if (!['number', 'string'].includes(typeof value) || value === '' || !Number.isFinite(Number(value))) {
      throw new OzonError('Ozon не вернул значение индекса ошибок.')
    }
    store.run('UPDATE accounts SET rating=?,rating_at=?,rating_error=NULL WHERE id=?', Number(value), now, account)
    const to = asDay(shape.period_to) ?? addDays(local(now, 'Europe/Moscow').slice(0, 10), -1)
    const from = asDay(shape.period_from) ?? addDays(to, -13)
    await syncQualityPostings(store, account, post, from, to)
  } catch (error) {
    store.run('UPDATE accounts SET rating_error=? WHERE id=?', userError(error), account)
  }
}

export function syncService(store, vault, makePost = connect) {
  const jobs = new Map()
  const accountFor = id => store.get('SELECT * FROM accounts WHERE id=?', id)
  function postFor(account) {
    if (!account?.secret) throw new InputError('Сначала сохраните данные подключения.')
    return makePost(account.client, vault.unseal(account.id, account.secret))
  }

  function run(id, kind, work) {
    if (jobs.has(id)) throw new InputError('Кабинет уже обновляется.', 409)
    const account = accountFor(id)
    const post = postFor(account)
    const job = { kind, error: null }
    jobs.set(id, job)
    job.promise = Promise.resolve().then(() => work(account, post)).catch(error => {
      job.error = userError(error)
      if (kind !== 'finance') store.run('UPDATE accounts SET error=? WHERE id=?', job.error, id)
      return false
    }).finally(() => jobs.delete(id))
    return job
  }

  function check(id) {
    return run(id, 'check', async (account, post) => {
      const warehouses = await collectWarehouses(post)
      store.transaction(() => {
        saveWarehouses(store, id, warehouses)
        store.run('UPDATE accounts SET error=NULL,checked_at=? WHERE id=?', nowUtc(), id)
      })
      return true
    })
  }

  function refresh(id) {
    return run(id, 'sync', async (account, post) => {
      const now = nowUtc()
      const warehouses = await collectWarehouses(post)
      const postings = await downloadPostings(store, account, post, now)
      store.transaction(() => {
        for (const posting of postings) savePosting(store, id, posting, now)
        saveWarehouses(store, id, warehouses)
        const completed = nowUtc()
        store.run('UPDATE accounts SET last_sync=?,checked_at=?,error=NULL WHERE id=?', completed, completed, id)
      })
      try {
        await syncReturns(store, id, post, now, dateBefore(now, 30))
        store.run('UPDATE accounts SET returns_error=NULL WHERE id=?', id)
      } catch (error) {
        store.run('UPDATE accounts SET returns_error=? WHERE id=?', userError(error), id)
      }
      if (!account.rating_at || Date.parse(now) - Date.parse(account.rating_at) > 30 * 60_000) {
        await syncRating(store, id, post, now)
      }
      return true
    })
  }

  function finance(id, from, to) {
    return run(id, 'finance', async (account, post) => {
      await syncRating(store, id, post, nowUtc())
      await syncFinance(store, id, post, from, to)
      return true
    })
  }

  function refreshDue() {
    for (const account of store.all('SELECT * FROM accounts WHERE secret IS NOT NULL')) {
      if (jobs.has(account.id)) continue
      try {
        refresh(account.id)
      } catch (error) {
        store.run('UPDATE accounts SET error=? WHERE id=?', userError(error), account.id)
      }
    }
  }

  return { check, refresh, finance, refreshDue, busy: id => jobs.get(id)?.kind ?? null,
    todayMoscow: () => local(Date.now(), 'Europe/Moscow').slice(0, 10) }
}
