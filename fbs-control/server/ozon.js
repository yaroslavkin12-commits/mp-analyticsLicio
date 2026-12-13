import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { cancelledStatuses, handOffStatuses } from './shifts.js'

export const endpoints = Object.freeze({
  warehouses: '/v2/warehouse/list',
  list: '/v4/posting/fbs/list',
  open: '/v4/posting/fbs/unfulfilled/list',
  detail: '/v3/posting/fbs/get',
  returns: '/v1/returns/list',
  rating: '/v1/rating/index/fbs/info',
  ratingPostings: '/v1/rating/index/fbs/posting/list',
  accrualTypes: '/v1/finance/accrual/types',
  accruals: '/v1/finance/accrual/by-day',
})

export class OzonError extends Error {
  constructor(message, status) {
    super(message)
    this.statusCode = status
  }
}

export function records(value, field) {
  const shape = value?.result ?? value
  const rows = shape?.[field]
  if (!Array.isArray(rows)) throw new OzonError('Ozon вернул неожиданный формат (' + field + ').')
  return rows
}

export function connect(client, key, fetcher = fetch, delay = wait) {
  let lastCall = 0
  return async function post(path, body, { attempts = 4, timeout = 25_000 } = {}) {
    if (!Object.values(endpoints).includes(path)) throw new OzonError('Неизвестный метод чтения Ozon.')
    for (let attempt = 0; attempt < attempts; attempt++) {
      const pause = lastCall + 180 - Date.now()
      if (pause > 0) await delay(pause)
      lastCall = Date.now()
      let response
      try {
        response = await fetcher('https://api-seller.ozon.ru' + path, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
          headers: { 'Client-Id': client, 'Api-Key': key, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      } catch {
        if (attempt === attempts - 1) throw new OzonError('Ozon недоступен. Проверьте подключение к интернету.')
      }
      if (response?.ok) {
        try {
          return JSON.parse(await response.text(), (_, value, context) =>
            typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
              && /^\d+$/.test(context?.source ?? '') ? context.source : value)
        } catch {
          throw new OzonError('Ozon вернул ответ без JSON.')
        }
      }
      if (response && (![429, 408].includes(response.status) && response.status < 500 || attempt === attempts - 1)) {
        const s = response.status
        throw new OzonError([401, 403].includes(s) ? 'Ozon отклонил ключ или его права (' + s + ').'
          : 'Ошибка Ozon ' + s + ' при чтении ' + path + '.', s)
      }
      const retryHeader = response?.headers?.get('Retry-After')
      const retry = retryHeader ? (Number.isFinite(Number(retryHeader)) ? Number(retryHeader) * 1000
        : Date.parse(retryHeader) - Date.now()) : 0
      if (retry > 60_000) throw new OzonError('Ozon ограничил запросы. Следующая попытка при обновлении.', 429)
      await delay(Math.max(retry || 0, 1000 * 2 ** attempt))
    }
  }
}

export function makeVault(directory) {
  const path = join(directory, 'credentials.key')
  function localKey(create) {
    try {
      return readFileSync(path)
    } catch (error) {
      if (!create || error.code !== 'ENOENT') throw new OzonError('Локальный ключ хранения недоступен.')
      try {
        writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
      } catch (writeError) {
        if (writeError.code !== 'EEXIST') throw writeError
      }
      return readFileSync(path)
    }
  }
  return {
    seal(account, secret) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', localKey(true), iv)
      cipher.setAAD(Buffer.from(account))
      const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
    },
    unseal(account, sealed) {
      try {
        const buf = Buffer.from(sealed, 'base64')
        const decipher = createDecipheriv('aes-256-gcm', localKey(false), buf.subarray(0, 12))
        decipher.setAAD(Buffer.from(account))
        decipher.setAuthTag(buf.subarray(12, 28))
        return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')
      } catch {
        throw new OzonError('Проверьте локальный ключ хранения или сохраните ключ Ozon заново.')
      }
    },
  }
}

export async function collectCursor(post, endpoint, body, field, onPage) {
  const out = []
  const seen = new Set()
  let cursor = ''
  while (true) {
    const response = await post(endpoint, { ...body, cursor })
    const shape = response.result ?? response
    const rows = records(response, field)
    if (onPage) await onPage(rows)
    else out.push(...rows)
    if (typeof shape.has_next !== 'boolean') throw new OzonError('Ozon не указал наличие следующей страницы.')
    if (!shape.has_next) return out
    cursor = shape.cursor
    if (!cursor || seen.has(cursor)) throw new OzonError('Ozon не вернул новый курсор.')
    seen.add(cursor)
  }
}

export function iso(value) {
  if (typeof value !== 'string' || value < '2000-' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

export function money(value, currency) {
  const amount = typeof value === 'object' && value !== null ? value.amount : value
  const code = typeof value === 'object' && value !== null ? value.currency ?? currency : currency
  if (code !== 'RUB' || !['string', 'number'].includes(typeof amount) || !/^-?\d+(?:\.\d+)?$/.test(String(amount))) return null
  const cents = Math.round(Number(amount) * 100)
  return Number.isSafeInteger(cents) ? cents : null
}

export function normalizePosting(p, observed, { useListHandoff = false } = {}) {
  const delivery = p.delivery_method
  if (p.delivery_schema && p.delivery_schema.toLowerCase() !== 'fbs') return null
  if (!delivery?.warehouse_id || !p.posting_number || !p.status || !Array.isArray(p.products)) {
    throw new OzonError('Ozon не вернул склад, номер, статус или состав отправления.')
  }
  const status = p.status
  const cancelled = cancelledStatuses.has(status)
  const received = iso(p.in_process_at)
  const fact = iso(p.fact_delivery_date)
  const cancellation = p.cancellation
  const cancelAfter = cancelled && cancellation?.cancelled_after_ship === true
  const handed = handOffStatuses.has(status) || cancelAfter || Boolean(fact &&
    ['arbitration', 'client_arbitration', 'sent_by_seller'].includes(status))
  const listed = useListHandoff && handed ? iso(p.delivering_date) : null
  const valid = value => Boolean(handed && value && value <= observed && (!received || value >= received))
  const handedAt = valid(fact) ? fact : valid(listed) ? listed : null
  const handedSource = handedAt ? (handedAt === fact ? 'detail' : 'list') : null
  const items = new Map()
  for (const product of p.products) {
    const sku = String(product.sku ?? '')
    const offer = String(product.offer_id ?? '')
    const qty = Number(product.quantity)
    if ((!sku && !offer) || typeof product.name !== 'string' || !Number.isSafeInteger(qty) || qty < 1) {
      throw new OzonError('Ozon вернул позицию без идентификатора, названия или количества.')
    }
    const financial = (p.financial_data?.products ?? []).filter(row => sku && String(row.product_id) === sku)
    const prices = new Set(financial.map(row => money(row.customer_price, row.customer_currency_code)))
    const candidate = prices.size === 1 ? [...prices][0] : null
    const price = candidate != null && candidate > 0 ? candidate : null
    const key = sku || offer
    const prev = items.get(key)
    items.set(key, { sku, offer, name: product.name, qty: qty + (prev?.qty ?? 0),
      price: prev && prev.price !== price ? null : price, priceObserved: Boolean(financial.length) })
  }
  const type = cancellation?.cancellation_type?.toLowerCase()
  return { number: p.posting_number, warehouse: String(delivery.warehouse_id),
    warehouseLabel: delivery.warehouse || 'Склад ' + delivery.warehouse_id, received, handed, handedAt, handedSource,
    ozonDue: iso(p.shipment_date), ozonNoDelay: iso(p.shipment_date_without_delay), cancelAfter,
    cancelSeller: cancelled && (type === 'seller' || Boolean(type && cancellation?.affect_cancellation_rating === false))
      ? type === 'seller' : null,
    cancelReason: cancellation?.cancel_reason || null, status, substatus: p.substatus || null, items: [...items.values()] }
}
