import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBatch, downloadAccounting, fulfillment, getBatch, history, updateBatch } from './accounting.js'
import { seedDemo } from './demo.js'
import { financeView } from './finance.js'
import { makeVault } from './ozon.js'
import { addNote, getWarehouse, postingDetails, reasons, resolveReturnReview, schedulesFor, viewRows } from './postings.js'
import { addDays, asDay, dispatchShiftOn, local, scheduleError, shiftFor } from './shifts.js'
import { InputError, nowUtc, openStore } from './store.js'
import { postingSyncInterval, syncService } from './sync.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' }
const dayRangeError = 'Выберите корректный период до 31 дня включительно (по дате начисления Ozon).'

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function excel(res, data) {
  if (!data.file) throw new InputError('Для записи нет Excel-файла.', 404)
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="FBS-Control.xlsx"; filename*=UTF-8\'\'' + encodeURIComponent(data.filename).replace(/'/g, '%27'),
  })
  res.end(Buffer.from(data.file))
}

async function bodyOf(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new InputError('Требуется JSON.', 415)
  }
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 512_000) throw new InputError('Слишком много данных для одного запроса.', 413)
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {
    // Invalid request body.
  }
  throw new InputError('Проверьте параметры запроса.')
}

function publicAccount(account, sync, demo) {
  const { id, label, start_day, last_sync, checked_at, error, price_verified, returns_error } = account
  return { id, label, start_day, last_sync, checked_at, error, price_verified, returns_error,
    hasKey: Boolean(account.secret), connected: demo || Boolean(checked_at && !error),
    busy: demo ? null : sync.busy(id), progress: demo ? null : sync.progress(id) }
}

function updateAccount(store, account, body, vault, sync) {
  if (sync.busy(account.id)) throw new InputError('Дождитесь окончания обновления.', 409)
  const label = typeof body.label === 'string' ? body.label.trim() : ''
  const client = typeof body.client === 'string' ? body.client.trim() : ''
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  if (!label || label.length > 80 || !asDay(body.start_day)) throw new InputError('Укажите название и дату начала учёта.')
  if ((client && !/^\d{1,20}$/.test(client)) || (key && (!/^[\x21-\x7e]{8,512}$/.test(key)))) {
    throw new InputError('Проверьте Client ID и формат ключа Ozon.')
  }
  if (account.client && client && client !== account.client) throw new InputError('Для кабинета уже закреплён другой Client ID.')
  const actualClient = account.client ?? client
  if (key && !actualClient) throw new InputError('Укажите Client ID.')
  if (actualClient && store.get('SELECT id FROM accounts WHERE client=? AND id<>?', actualClient, account.id)) {
    throw new InputError('Этот Client ID уже подключён к другому кабинету.')
  }
  if (account.start_day && account.start_day !== body.start_day && store.get(`SELECT batches.id FROM batches
    JOIN warehouses ON warehouses.id=batches.warehouse WHERE warehouses.account=? LIMIT 1`, account.id)) {
    throw new InputError('Дата начала закреплена после первой операции учёта.')
  }
  if (body.price_verified && !account.last_sync) throw new InputError('Сначала загрузите отправления и сверьте цены.')
  const sealed = key ? vault.seal(account.id, key) : account.secret
  store.run(`UPDATE accounts SET label=?,client=?,secret=?,start_day=?,price_verified=?,
    checked_at=?,error=? WHERE id=?`, label, actualClient || null, sealed, body.start_day, Number(Boolean(body.price_verified)),
  key ? null : account.checked_at, key ? null : account.error, account.id)
}

function saveSchedule(store, warehouse, body) {
  const current = schedulesFor(store, warehouse.id)
  if (body.rule) {
    const { effective, zone, cutoff, deadline, weekdays, exceptions, dispatchDelay = 0 } = body.rule
    const rule = { effective, zone, cutoff, deadline, weekdays, exceptions, dispatchDelay }
    const error = scheduleError(rule)
    if (error) throw new InputError(error)
    const old = current.find(x => x.effective === effective)
    const previous = current.findLast(x => x.effective < effective)
    const today = local(Date.now(), (previous ?? old ?? rule).zone).slice(0, 10)
    if (current.length && effective <= today) {
      throw new InputError('Для новой версии выберите будущую дату действия.')
    }
    const now = nowUtc()
    store.transaction(() => {
      store.run(`INSERT INTO schedules VALUES (?,?,?) ON CONFLICT(warehouse,effective) DO UPDATE SET rule=excluded.rule`,
        warehouse.id, effective, JSON.stringify(rule))
      const rules = schedulesFor(store, warehouse.id)
      for (const p of store.all(`SELECT id,received FROM postings WHERE warehouse=? AND
        (deadline IS NULL OR (deadline>? AND handed=0 AND status NOT IN ('cancelled','cancelled_from_split_pending')))`, warehouse.id, now)) {
        const shift = shiftFor(p.received, rules)
        store.run('UPDATE postings SET shift_day=?,shift_zone=?,cutoff=?,deadline=?,revision=? WHERE id=?',
          shift?.day ?? null, shift?.zone ?? null, shift?.cutoff ?? null, shift?.deadline ?? null, shift?.revision ?? null, p.id)
      }
    })
  }
  if (typeof body.enabled === 'boolean') store.run('UPDATE warehouses SET enabled=? WHERE id=?', Number(body.enabled), warehouse.id)
}

export function startServer({ directory = process.env.FBS_CONTROL_DATA || join(root, 'data'),
  port = Number(process.env.FBS_CONTROL_PORT ?? 4174), auto = true } = {}) {
  const real = openStore(directory)
  const demo = openStore(directory, true)
  seedDemo(demo)
  const vault = makeVault(directory)
  const sync = syncService(real, vault)
  const interval = auto ? setInterval(sync.refreshDue, postingSyncInterval) : null
  const postingsCache = new Map()

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    const host = req.headers.host
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host ?? '')) throw new InputError('Приложение доступно на локальном адресе.', 403)
    const origin = req.headers.origin
    if (origin && origin !== 'http://' + host) throw new InputError('Запрос с другого сайта отклонён.', 403)
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new InputError('Запрос с другого сайта отклонён.', 403)
    const url = new URL(req.url, 'http://' + host)
    const [, api, mode, id, action, arg, operation] = url.pathname.split('/')
    const method = req.method
    if (api !== 'api') {
      if (method !== 'GET' && method !== 'HEAD') throw new InputError('Страница не найдена.', 404)
      const dist = join(root, 'dist')
      const file = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)))
      if (relative(dist, file).startsWith('..')) throw new InputError('Файл не найден.', 404)
      try {
        const content = await readFile(file)
        res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' })
        return res.end(method === 'HEAD' ? undefined : content)
      } catch {
        throw new InputError('Файл не найден. Соберите интерфейс командой npm run build.', 404)
      }
    }
    if (!['demo', 'real'].includes(mode)) throw new InputError('Режим не найден.', 404)
    const isDemo = mode === 'demo'
    const store = isDemo ? demo : real
    const expose = row => publicAccount(row, sync, isDemo)
    if (!id && method === 'GET') return json(res, { accounts: store.all('SELECT * FROM accounts').map(expose), reasons })
    const account = store.get('SELECT * FROM accounts WHERE id=?', id)
    if (!account) throw new InputError('Кабинет не найден.', 404)
    const listing = () => store.all('SELECT * FROM warehouses WHERE account=? ORDER BY label', id)
    if (!action && method === 'GET') {
      const now = nowUtc()
      const warehouses = listing().map(w => {
        const schedules = schedulesFor(store, w.id)
        const zone = schedules.findLast(rule => rule.effective <= local(now, rule.zone).slice(0, 10))?.zone ?? 'Asia/Novosibirsk'
        const today = local(now, zone).slice(0, 10)
        const demoDay = isDemo ? store.get('SELECT day FROM finance_days WHERE account=? ORDER BY day LIMIT 1', id)?.day : null
        return { ...w, schedules, today: demoDay ?? today, zone, localTime: local(now, zone) }
      })
      return json(res, { account: expose(account), warehouses, now, moscowDay: sync.todayMoscow(), reasons })
    }
    if (action === 'settings' && method === 'POST' && !isDemo) {
      updateAccount(store, account, await bodyOf(req), vault, sync)
      return json(res, { ok: true })
    }
    if (['sync', 'check'].includes(action) && method === 'POST') {
      if (isDemo) {
        store.run('UPDATE accounts SET last_sync=? WHERE id=?', nowUtc(), id)
        return json(res, { ok: true })
      }
      const job = sync[action === 'sync' ? 'refresh' : 'check'](id)
      if (action === 'sync') return json(res, { ok: true }, 202)
      if (!await job.promise) throw new InputError(job.error, 502)
      return json(res, { ok: true })
    }
    if (action === 'backup' && method === 'POST') return json(res, { file: await store.snapshot() })
    if (action === 'finance') {
      const from = asDay(url.searchParams.get('from'))
      const to = asDay(url.searchParams.get('to'))
      if (!from || !to || from > to || addDays(from, 30) < to || to > sync.todayMoscow()) {
        throw new InputError(dayRangeError)
      }
      if (method === 'POST' && !isDemo) {
        const job = sync.finance(id, from, to)
        if (!await job.promise) throw new InputError(job.error, 502)
        return json(res, { ok: true })
      }
      if (method === 'GET') return json(res, financeView(store, account,
        arg ? [getWarehouse(store, id, arg)] : listing().filter(w => w.enabled), from, to, !arg))
    }
    const warehouse = getWarehouse(store, id, url.searchParams.get('warehouse'))
    const day = asDay(url.searchParams.get('day'))
    if (action === 'warehouse' && method === 'POST') {
      saveSchedule(store, warehouse, await bodyOf(req))
      return json(res, { ok: true })
    }
    if (action === 'postings' && method === 'GET' && day) {
      const compact = url.searchParams.get('compact') === '1'
      const key = JSON.stringify([mode, warehouse.id, day, compact])
      let cached = postingsCache.get(key)
      if (!cached || cached.lastSync !== account.last_sync || cached.expires <= Date.now()) {
        const view = viewRows(store, warehouse.id, account, day, nowUtc())
        if (compact) {
          const exportItemsByDay = {}
          for (const row of view.rows) {
            if (row.eligible) (exportItemsByDay[row.actualDay] ??= []).push(row.item)
          }
          view.exportItemsByDay = exportItemsByDay
          view.rows = view.rows.filter(row => row.tags.length || (row.legacyCandidate && !row.accounting))
        }
        const body = Buffer.from(JSON.stringify({ ...view,
          shift: dispatchShiftOn(day, schedulesFor(store, warehouse.id)) }))
        postingsCache.delete(key)
        // Keep only a few recent responses and bound their total memory use.
        if (body.length <= 16 * 1024 * 1024) {
          if (postingsCache.size === 4) postingsCache.delete(postingsCache.keys().next().value)
          postingsCache.set(key, { body, lastSync: account.last_sync, expires: Date.now() + 15_000 })
        }
        cached = { body }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      return res.end(cached.body)
    }
    if (action === 'posting' && method === 'GET') return json(res, postingDetails(store, warehouse.id, arg))
    if (action === 'posting' && method === 'POST') {
      addNote(store, warehouse.id, arg, await bodyOf(req))
      return json(res, { ok: true })
    }
    if (action === 'return-review' && method === 'POST') {
      return json(res, resolveReturnReview(store, warehouse, account, arg, await bodyOf(req)))
    }
    if (action === 'fulfillment' && method === 'GET' && day) {
      const statuses = url.searchParams.has('status') ? url.searchParams.getAll('status') : undefined
      return excel(res, fulfillment(store, warehouse, account, day, nowUtc(), statuses))
    }
    if (action === 'accounting-export' && method === 'POST') {
      return excel(res, downloadAccounting(store, warehouse, account, (await bodyOf(req)).items, day))
    }
    if (action === 'history' && method === 'GET') return json(res, { batches: history(store, warehouse.id) })
    if (action === 'batch' && operation === 'file' && method === 'GET') return excel(res, getBatch(store, warehouse.id, arg))
    if (action === 'batch' && method === 'POST') {
      const body = await bodyOf(req)
      if (arg) return json(res, updateBatch(store, warehouse.id, account, arg, operation, body.reason))
      const batch = createBatch(store, warehouse, account, body.items, { day, legacy: body.legacy === true, reconciled: body.reconciled === true, reason: body.reason })
      return json(res, { id: batch.id, number: batch.number, filename: batch.filename })
    }
    throw new InputError('Действие не найдено.', 404)
  }
  const server = createServer((req, res) => {
    handle(req, res).finally(() => {
      if (req.method === 'POST') postingsCache.clear()
    }).catch(error => {
      if (res.headersSent) return res.destroy()
      if (error instanceof InputError) json(res, { error: error.message }, error.status)
      else {
        console.error('Ошибка локального приложения:', error.code ?? error.name)
        json(res, { error: 'Ошибка локального приложения.' }, 500)
      }
    })
  })
  server.once('close', () => {
    clearInterval(interval)
    real.close()
    demo.close()
  })
  if (auto) server.once('listening', sync.refreshDue)
  server.listen(port, '127.0.0.1')
  return server
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = startServer()
  server.once('listening', () => console.log('FBS Control — http://127.0.0.1:' + server.address().port))
}
