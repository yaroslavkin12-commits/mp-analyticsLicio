import { addDays, asDay, cancelledStatuses, local, toUtc } from './shifts.js'
import { collectCursor, connect, endpoints, iso, normalizePosting, OzonError, records } from './ozon.js'
import { savePosting, warehouseFor } from './postings.js'
import { syncFinance } from './finance.js'
import { InputError, nowUtc } from './store.js'

export const postingSyncInterval = 60_000
const supportingSyncInterval = 5 * postingSyncInterval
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

const warehousePending = ['awaiting_registration', 'acceptance_in_progress', 'awaiting_approve',
  'awaiting_packaging', 'awaiting_deliver', 'arbitration', 'client_arbitration', 'not_accepted']

async function downloadPostings(store, account, post, now, progress, checkOpen) {
  const minimum = dateBefore(now, 364)
  const sinceLastSync = account.last_sync
    ? new Date(Date.parse(account.last_sync) - 15 * postingSyncInterval).toISOString()
    : null
  const historyStart = account.start_day && account.start_day < dateBefore(now, 30).slice(0, 10)
    ? account.start_day + 'T00:00:00.000Z' : dateBefore(now, 30)
  const requested = account.bulk_handoff_ready && sinceLastSync ? sinceLastSync : historyStart
  const start = requested < minimum ? minimum : requested < now ? requested : dateBefore(now, 1)
  const seen = new Set()
  let loaded = 0

  function savePage(rows) {
    const observed = nowUtc()
    const postings = rows.map(row => normalizePosting(row, observed, { useListHandoff: true })).filter(Boolean)
    store.transaction(() => {
      for (const posting of postings) {
        savePosting(store, account.id, posting, observed)
        if (!seen.has(posting.number)) loaded++
        seen.add(posting.number)
      }
    })
  }
  async function load(path, filter, label) {
    progress({ label, done: loaded })
    await collectCursor(post, path, { filter, limit: 100, sort_dir: 'DESC', with: withFinancial }, 'postings', rows => {
      savePage(rows)
      progress({ label, done: loaded })
    })
  }
  for (let since = start; since < now;) {
    const to = new Date(Math.min(Date.parse(since) + 30 * msDay, Date.parse(now))).toISOString()
    await load(endpoints.list, { since, to }, 'Загружаем отправления')
    since = to
  }
  if (sinceLastSync && start > minimum) {
    await load(endpoints.list, { since: minimum, to: start, last_changed_status_date: { from: sinceLastSync < minimum ? minimum : sinceLastSync, to: now } },
      'Проверяем изменившиеся статусы')
  }
  if (checkOpen) await load(endpoints.open, {
    cutoff_from: minimum, cutoff_to: new Date(Date.parse(now) + 2 * msDay).toISOString(),
    statuses: warehousePending,
  }, 'Проверяем открытые отправления')
  return loaded
}

async function refreshDetails(store, account, post, now, progress) {
  const retryOpenBefore = new Date(Date.parse(now) - 15 * 60_000).toISOString()
  const details = store.all(`SELECT postings.id,number FROM postings LEFT JOIN posting_detail_checks
    ON posting_detail_checks.posting=postings.id
    WHERE account=? AND (
      (handed=1 AND handed_at IS NULL AND (checked_at IS NULL OR checked_at<?))
      OR (status NOT IN ('delivered','cancelled','cancelled_from_split_pending')
        AND updated_at<? AND (checked_at IS NULL OR checked_at<?))
    )
    ORDER BY COALESCE(checked_at,''), received DESC, postings.id
    LIMIT 60`, account.id, dateBefore(now, 1), retryOpenBefore, retryOpenBefore)
  const until = Date.now() + 22_000
  let done = 0
  for (const row of details) {
    if (Date.now() >= until) break
    progress({ label: 'Уточняем время передачи', done })
    try {
      const response = await post(endpoints.detail, {
        posting_number: row.number, with: withFinancial,
      }, { attempts: 1, timeout: 8000 })
      if (response.result?.posting_number !== row.number) break
      const posting = normalizePosting(response.result, nowUtc())
      if (!posting) continue
      store.transaction(() => {
        savePosting(store, account.id, posting, nowUtc())
        store.run(`INSERT INTO posting_detail_checks VALUES (?,?) ON CONFLICT(posting)
          DO UPDATE SET checked_at=excluded.checked_at`, row.id, nowUtc())
      })
      done++
    } catch (error) {
      // A separate detail can disappear after a split; the rest of the list stays usable.
      if (!(error instanceof OzonError) || ![400,404].includes(error.statusCode)) break
      store.run(`INSERT INTO posting_detail_checks VALUES (?,?) ON CONFLICT(posting)
        DO UPDATE SET checked_at=excluded.checked_at`, row.id, nowUtc())
    }
  }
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
        destination: typeof row.target_place?.name === 'string' ? row.target_place.name.trim() || null : null,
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
      const destination = update.destination ?? previous?.destination ?? null
      const statusChanged = previous?.status !== update.status || previous.event_at !== update.time
      if (!statusChanged && previous.destination === destination) continue
      store.run(`INSERT INTO returns(posting,return_id,sku,status,event_at,detected_at,destination)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(posting,return_id) DO UPDATE SET
        sku=excluded.sku,status=excluded.status,event_at=excluded.event_at,detected_at=excluded.detected_at,
        destination=excluded.destination`, row.id, id, update.sku, update.status, update.time, now, destination)
      if (statusChanged) store.run('INSERT INTO events(posting,status,substatus,event_at,detected_at) VALUES (?,?,?,?,?)',
        row.id, 'return', update.status, update.time, now)
    }
  })
}

async function syncQualityPostings(store, account, post, from, to) {
  const dateFrom = toUtc(from, '00:00', 'Europe/Moscow')
  const after = toUtc(addDays(to, 1), '00:00', 'Europe/Moscow')
  const dateTo = new Date(Date.parse(after) - 1).toISOString()
  const rows = await collectCursor(post, endpoints.ratingPostings,
    { filter: { date_from: dateFrom, date_to: dateTo }, limit: 100 }, 'errors')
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
  const supportingAt = new Map()
  const financeAttempt = new Map()
  const accountFor = id => store.get('SELECT * FROM accounts WHERE id=?', id)
  function postFor(account) {
    if (!account?.secret) throw new InputError('Сначала сохраните данные подключения.')
    return makePost(account.client, vault.unseal(account.id, account.secret))
  }

  function run(id, kind, work) {
    if (jobs.has(id)) throw new InputError('Кабинет уже обновляется.', 409)
    const account = accountFor(id)
    const post = postFor(account)
    const job = { kind, error: null, progress: { label: 'Проверяем подключение' } }
    jobs.set(id, job)
    job.promise = Promise.resolve().then(() => work(account, post, value => { job.progress = value })).catch(error => {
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

  async function refreshRecentCharges(id, post, now, progress) {
    const hourAgo = new Date(Date.parse(now) - 60 * postingSyncInterval).toISOString()
    if (financeAttempt.get(id) >= hourAgo) return
    const to = local(now, 'Europe/Moscow').slice(0, 10)
    const from = addDays(to, -2)
    const recent = store.get(`SELECT count(*) AS days FROM finance_days
      WHERE account=? AND day BETWEEN ? AND ? AND loaded>=?`, id, from, to, hourAgo)
    if (recent.days === 3) return
    financeAttempt.set(id, now)
    progress({ label: 'Обновляем начисления Ozon' })
    try {
      await syncFinance(store, id, post, from, to)
    } catch (error) {
      // The manual finance refresh reports errors, and a failed optional refresh preserves saved days.
      if (!(error instanceof OzonError)) throw error
    }
  }

  function refresh(id) {
    return run(id, 'sync', async (account, post, progress) => {
      const now = nowUtc()
      const supportingDue = !supportingAt.has(id) || Date.parse(now) - supportingAt.get(id) >= supportingSyncInterval
      if (supportingDue) {
        const warehouses = await collectWarehouses(post)
        store.transaction(() => saveWarehouses(store, id, warehouses))
      }
      await downloadPostings(store, account, post, now, progress, supportingDue)
      const completed = nowUtc()
      store.run('UPDATE accounts SET last_sync=?,checked_at=?,error=NULL,bulk_handoff_ready=1 WHERE id=?', completed, completed, id)
      await refreshDetails(store, account, post, now, progress)
      if (supportingDue) {
        supportingAt.set(id, Date.parse(now))
        progress({ label: 'Проверяем возвраты' })
        try {
          await syncReturns(store, id, post, now, dateBefore(now, 30))
          store.run('UPDATE accounts SET returns_error=NULL WHERE id=?', id)
        } catch (error) {
          store.run('UPDATE accounts SET returns_error=? WHERE id=?', userError(error), id)
        }
      }
      if (supportingDue && (account.rating_error || !account.rating_at || Date.parse(now) - Date.parse(account.rating_at) > 30 * postingSyncInterval)) {
        progress({ label: 'Обновляем индекс ошибок' })
        await syncRating(store, id, post, now)
      }
      if (supportingDue) await refreshRecentCharges(id, post, now, progress)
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

  return { check, refresh, finance, refreshDue, busy: id => jobs.get(id)?.kind ?? null, progress: id => jobs.get(id)?.progress ?? null,
    todayMoscow: () => local(Date.now(), 'Europe/Moscow').slice(0, 10) }
}
