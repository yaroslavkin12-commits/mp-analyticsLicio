const formatters = new Map()
const dayMs = 86_400_000

export function local(instant, zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }))
  }
  return formatters.get(zone).format(new Date(instant)).replace(' ', 'T')
}

export function asDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const ms = Date.parse(day)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? day : null
}

export function addDays(day, offset) {
  return new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10)
}

function timeValue(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
}

export function toUtc(day, time, zone) {
  const civil = day + 'T' + time + ':00'
  const nominal = Date.parse(civil + 'Z')
  const candidates = [-1, 0, 1].map(offset => {
    const probe = nominal + offset * dayMs
    const difference = Date.parse(local(probe, zone) + 'Z') - probe
    return nominal - difference
  })
  // During a clock change, use the earlier repeated time or move a missing time forward.
  const sorted = [...new Set(candidates)].sort((a, b) => a - b)
  const instant = sorted.find(x => local(x, zone) === civil)
    ?? sorted.find(x => local(x, zone) > civil)
  return new Date(instant).toISOString()
}

export function scheduleError(s) {
  if (!asDay(s.effective) || !Array.isArray(s.weekdays) || !s.weekdays.length
    || s.weekdays.some(x => !Number.isInteger(x) || x < 1 || x > 7)) return 'Укажите дату начала и рабочие дни.'
  try {
    if (typeof s.zone !== 'string' || !/^[A-Za-z][A-Za-z_+\-/0-9]+$/.test(s.zone)) throw new Error()
    local(Date.now(), s.zone)
  } catch {
    return 'Укажите часовой пояс IANA, например Asia/Vladivostok.'
  }
  const delay = s.dispatchDelay ?? 0
  if (delay !== 0 && delay !== 1) return 'Выберите день отгрузки.'
  if (!timeValue(s.cutoff) || !timeValue(s.deadline)) return 'Укажите время приёма и отгрузки.'
  if (delay === 0 && s.cutoff >= s.deadline) return 'Срок отгрузки должен быть позже времени приёма в тот же день.'
  if (!s.exceptions || Array.isArray(s.exceptions) || typeof s.exceptions !== 'object') return 'Проверьте исключения графика.'
  for (const [day, rule] of Object.entries(s.exceptions)) {
    if (!asDay(day) || (rule !== false && (!rule || !timeValue(rule.cutoff)
      || !timeValue(rule.deadline) || (delay === 0 && rule.cutoff >= rule.deadline)))) return 'Проверьте дату и часы исключения.'
  }
  return null
}

export function shiftOn(day, schedules) {
  const s = schedules.findLast(rule => rule.effective <= day)
  if (!s) return null
  const rule = s.exceptions[day]
  const weekday = new Date(day).getUTCDay() || 7
  if (rule === false || (!rule && !s.weekdays.includes(weekday))) return null
  const cutoff = toUtc(day, rule?.cutoff ?? s.cutoff, s.zone)
  const deadline = toUtc(day, rule?.deadline ?? s.deadline, s.zone)
  return { day, zone: s.zone, cutoff, deadline, revision: s.effective, dispatchDelay: s.dispatchDelay ?? 0 }
}

function adjacentWorkingShift(day, schedules, direction) {
  for (let offset = 1; offset <= 370; offset++) {
    const shift = shiftOn(addDays(day,direction * offset),schedules)
    if (shift) return shift
    if (direction < 0 && addDays(day,-offset) < schedules[0]?.effective) break
  }
  return null
}

export function nextWorkingShift(day, schedules) {
  return schedules.length ? adjacentWorkingShift(day,schedules,1) : null
}

export function dispatchShiftOn(day, schedules) {
  const shift = shiftOn(day,schedules)
  if (!shift) return null
  if (!shift.dispatchDelay) return { ...shift, intakeDay:day, intakeZone:shift.zone }
  const intake = adjacentWorkingShift(day,schedules,-1)
  return intake?.dispatchDelay
    ? { ...shift, cutoff:intake.cutoff, intakeDay:intake.day, intakeZone:intake.zone }
    : { ...shift, cutoff:null, intakeDay:null, intakeZone:null }
}

export function shiftFor(received, schedules) {
  if (!received || !schedules.length) return null
  const days = schedules.map(s => local(received, s.zone).slice(0, 10))
  const earliest = days.reduce((a, b) => a < b ? a : b)
  const first = schedules[0]
  if (earliest < first.effective) {
    // At the first revision, use the preceding working cutoff as the lower boundary.
    const before = [{ ...first, effective: addDays(first.effective, -370) }]
    for (let i = 1; i <= 370; i++) {
      const prior = shiftOn(addDays(first.effective, -i), before)
      if (!prior) continue
      if (received < prior.cutoff) return null
      break
    }
  }
  const start = earliest < first.effective ? first.effective : addDays(earliest, -1)
  for (let day = start, i = 0; i < 740; day = addDays(day, 1), i++) {
    const shift = shiftOn(day, schedules)
    if (!shift || received >= shift.cutoff) continue
    if (!shift.dispatchDelay) return shift
    const shipping = nextWorkingShift(day,schedules)
    return shipping ? { ...shipping, cutoff:shift.cutoff } : null
  }
  return null
}

export const handOffStatuses = new Set(['delivering', 'driver_pickup', 'last_mile', 'delivered'])
export const cancelledStatuses = new Set(['cancelled', 'cancelled_from_split_pending'])
const assembling = new Set(['awaiting_packaging', 'awaiting_approve', 'awaiting_registration', 'awaiting_verification'])
const assembled = new Set(['awaiting_deliver', 'awaiting_pickup', 'acceptance_in_progress'])

export function control(row, day, now) {
  if (cancelledStatuses.has(row.status)) return row.handed || row.cancel_after
    ? ['cancelAfter', 'Отменён после отгрузки', 'Проверить возврат']
    : ['cancel', 'Отменён до отгрузки', 'Не списывать']
  if (row.return_status) return ['returned', 'Возврат Ozon', 'Проверить возврат']
  const action = row.accounting === 'confirmed' || row.accounting === 'legacy' ? 'Действий не требуется'
    : row.accounting === 'pending' ? 'Подтвердить выгрузку'
      : row.price == null || !row.offer ? 'Уточнить данные позиции' : 'Внести в 1С'
  if (row.handed) {
    if (row.handed_at && row.deadline) {
      if (row.handed_at > row.deadline) return ['late', 'Отгружен с опозданием',
        action === 'Внести в 1С' ? 'Внести в 1С, проверить нарушение' : 'Проверить нарушение']
      if (local(row.handed_at, row.shift_zone).slice(0, 10) < row.shift_day) {
        return ['early', 'Отгружен досрочно', action]
      }
    }
    return row.handed_at && row.deadline ? ['onTime', 'Отгружен вовремя', action]
      : ['shipped', row.handed_at ? 'Отгружен' : 'Отгружен · время неизвестно', action]
  }
  if (!row.deadline) return ['unplanned', 'График не задан', 'Проверить график склада']
  if (row.deadline < now && row.shift_day < day) return ['carry', 'Просрочен с предыдущих дней', 'Запросить решение проблемы']
  if (row.deadline < now) {
    if (assembled.has(row.status)) return ['unshipped', 'Не отгружен', 'Уточнить причину у склада']
    if (assembling.has(row.status)) return ['unpacked', 'Не собран', 'Уточнить причину у склада']
    return ['unshipped', 'Срок отгрузки истёк', 'Уточнить статус у склада']
  }
  if (row.shift_day > day) return ['next', 'Следующая смена', 'Действий не требуется']
  if (assembled.has(row.status)) return ['ready', 'Ожидает отгрузки', 'Дождаться отгрузки']
  if (assembling.has(row.status)) return ['packing', 'Ожидает сборки', 'Дождаться сборки']
  return ['check', 'Требует проверки', 'Уточнить статус Ozon']
}

export const unresolved = new Set(['carry', 'unshipped', 'unpacked'])
