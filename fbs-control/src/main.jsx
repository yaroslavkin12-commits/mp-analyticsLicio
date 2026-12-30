import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowDownToLine, ArrowLeft, ArrowRight, CalendarDays, Check, ChevronRight,
  CircleAlert, ClipboardList, Clock3, DatabaseBackup, FlaskConical, History, ListChecks, LogOut, Maximize, Minimize, Package, RefreshCw,
  Search, Settings, SlidersHorizontal, ShieldAlert, Truck, Warehouse, X } from 'lucide-react'
import './style.css'

const tabs = [
  ['postings', 'Отправления', Package], ['finance', 'Штрафы', ShieldAlert],
  ['history', 'История 1С', History], ['settings', 'Настройки', Settings],
]
const filters = [['all', 'Все'], ['problem', 'Проблемные'], ['accounting', 'Для 1С'],
  ['tracked', 'Учтённые'], ['next', 'Следующая смена'], ['cancel', 'Отменённые']]
const statusLabels = {
  awaiting_packaging: 'Ожидает сборки', awaiting_deliver: 'Ожидает отгрузки',
  delivering: 'Доставляется', delivered: 'Доставлено', cancelled: 'Отменено',
  driver_pickup: 'У водителя', acceptance_in_progress: 'Идёт приёмка',
  awaiting_approve: 'Ожидает подтверждения', awaiting_registration: 'Ожидает регистрации',
  not_accepted: 'Не принято', arbitration: 'Арбитраж', client_arbitration: 'Арбитраж доставки',
  sent_by_seller: 'Отправлено продавцом', cancelled_from_split_pending: 'Разделено', last_mile: 'Последняя миля', return: 'Возврат',
}
const batchLabels = { pending: 'Ожидает подтверждения', confirmed: 'Внесена в 1С', legacy: 'Учтено ранее',
  reversed: 'Подтверждение отменено', void: 'Выгрузка отменена', created: 'Создана', reconciled_export: 'Создана после начальной сверки' }
const accountingLabels = { pending: 'Выгружено', confirmed: 'Внесено в 1С', legacy: 'Учтено ранее' }
const NOVOSIBIRSK = 'Asia/Novosibirsk'
const number = value => new Intl.NumberFormat('ru-RU').format(value)
const rub = cents => cents == null ? '—' : new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 2, minimumFractionDigits: 0,
}).format(cents / 100)
const dateText = value => value ? value.split('-').reverse().join('.') : '—'
const offsetDay = (day, offset) => new Date(Date.parse(day) + offset * 864e5).toISOString().slice(0, 10)
const timeText = (value, zone = NOVOSIBIRSK, date = true) => value ? new Intl.DateTimeFormat('ru-RU', {
  timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  ...(date ? { day: '2-digit', month: '2-digit', year: 'numeric' } : {}),
}).format(new Date(value)).replace(',', '') : '—'

const columnDays = new Map()
function warehouseDay(value, zone) {
  if (!value) return ''
  if (!columnDays.has(zone)) columnDays.set(zone, new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }))
  return columnDays.get(zone).format(new Date(value))
}

function timeOffset(value, zone) {
  if (!value) return ''
  const parts = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(new Date(value))
  return parts.find(part => part.type === 'timeZoneName').value.replace('GMT', 'UTC')
}

const returnOutcomes = {
  retained: 'Товар остался у фулфилмента',
  received: 'Товар вернули фулфилменту',
  fbo: 'Товар принят на склад Ozon для FBO',
}
const accountStatus = row => accountingLabels[row.accounting] ?? (row.forAccounting
  ? row.legacyCandidate ? 'На сверке' : row.actualDay ? 'Не внесено' : 'Дата неизвестна' : '—')
const visibleAction = row => row.forAccounting && row.legacyCandidate && !row.accounting ? 'Сверить с 1С' : row.action
const postingColumns = [
  { label: 'Номер отправления', type: 'text', value: row => row.number },
  { label: 'Артикул', type: 'text', value: row => row.offer },
  { label: 'Наименование товара', type: 'text', value: row => row.name },
  { label: 'Кол-во', type: 'number', value: row => row.qty },
  { label: 'Цена за ед.', type: 'number', value: row => row.price == null ? null : row.price / 100 },
  { label: 'Заказ поступил', type: 'date', value: (row, zone) => warehouseDay(row.received, row.shift_zone ?? zone), sortValue: row => row.received },
  { label: 'План отгрузки', type: 'date', value: (row, zone) => warehouseDay(row.deadline, row.shift_zone ?? zone), sortValue: row => row.deadline },
  { label: 'Факт отгрузки', type: 'date', value: (row, zone) => warehouseDay(row.handed_at, row.shift_zone ?? zone), sortValue: row => row.handed_at },
  { label: 'Статус Ozon', type: 'select', value: row => statusLabels[row.status] ?? row.status },
  { label: 'Статус контроля', type: 'select', value: row => row.statusLabel },
  { label: 'Учёт в 1С', type: 'select', value: accountStatus },
  { label: 'Действие', type: 'select', value: visibleAction },
  { label: 'Комментарий', type: 'text', value: row => row.comment },
]

function matchesColumns(row, fields, zone, columns) {
  return Object.entries(fields).every(([i, setting]) => {
    const term = setting.trim()
    if (!term) return true
    const column = columns[i]
    const value = column.value(row, zone)
    if (column.type === 'number') return value === Number(term.replace(',', '.'))
    if (column.type === 'text') return String(value ?? '').toLocaleLowerCase('ru').includes(term.toLocaleLowerCase('ru'))
    return value === term
  })
}

const issueStatusLabels = {
  carry: 'Просрочен с предыдущих дней',
  unpacked: 'Не собран',
  unshipped: 'Не отгружен',
  late: 'Отгружен с опозданием',
}
const defaultFulfillmentStatuses = ['carry', 'unpacked', 'unshipped']

function sortTable(rows, columns, sort, zone) {
  if (!sort) return rows
  const column = columns[sort.index]
  if (!column?.value) return rows
  const value = column.sortValue ?? column.value
  return [...rows].sort((a,b) => {
    const left = value(a,zone)
    const right = value(b,zone)
    if (left == null || left === '') return right == null || right === '' ? 0 : 1
    if (right == null || right === '') return -1
    const order = typeof left === 'number' && typeof right === 'number' ? left - right
      : String(left).localeCompare(String(right),'ru',{ numeric:true })
    return sort.descending ? -order : order
  })
}

function nextSort(sort, index) {
  if (sort?.index !== index) return { index, descending:false }
  return sort.descending ? null : { index, descending:true }
}

function TableHeading({ column, index, sort, onSort }) {
  const active = sort?.index === index
  return <th className={column.type === 'number' ? 'numeric' : ''}
    aria-sort={active ? sort.descending ? 'descending' : 'ascending' : undefined}>
    {column.value ? <button className="column-sort" onClick={() => onSort(index)}
      aria-label={'Сортировать: ' + column.label}>{column.label}<span aria-hidden="true">{active ? sort.descending ? '↓' : '↑' : '↕'}</span></button>
      : column.label}
  </th>
}

function ColumnFilter({ column, rows, value = '', onChange }) {
  const name = 'Фильтр: ' + column.label
  return <th>{column.type === 'select'
    ? <select aria-label={name} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">Все</option>
      {[...new Set([...rows.map(row => column.value(row)),value].filter(Boolean))].sort((a,b) => a.localeCompare(b,'ru'))
        .map(choice => <option key={choice} title={choice}>{choice}</option>)}
    </select>
    : column.type && <input aria-label={name} type={column.type === 'date' ? 'date' : 'text'}
      inputMode={column.type === 'number' ? 'decimal' : undefined} placeholder={column.type === 'number' ? 'Равно' : 'Поиск'}
      value={value} onChange={event => onChange(event.target.value)}/>}
  </th>
}

function DownloadTable({ rows, columns, filename, zone }) {
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState('')
  async function download() {
    setDownloading(true)
    setError('')
    try {
      const { utils, writeFile } = await import('xlsx')
      const dataColumns = columns.filter(column => column.value)
      const headers = dataColumns.map(column => column.label)
      const values = rows.map(row => dataColumns.map(column => column.type === 'date' && column.sortValue
        ? timeText(column.sortValue(row), row.shift_zone ?? zone)
        : column.value(row, zone)))
      const sheet = utils.aoa_to_sheet([headers, ...values])
      sheet['!autofilter'] = { ref: sheet['!ref'] }
      sheet['!cols'] = headers.map(label => ({ wch: Math.max(label.length + 2, 17) }))
      const book = utils.book_new()
      utils.book_append_sheet(book, sheet, 'Таблица')
      writeFile(book, filename.replace(/[\\/:*?"<>|]/g, ' ') + '.xlsx', { compression: true })
    } catch {
      setError('Не удалось скачать таблицу. Попробуйте ещё раз.')
    } finally {
      setDownloading(false)
    }
  }
  return <>
    <IconButton icon={ArrowDownToLine} disabled={!rows.length || downloading} onClick={download}>
      {downloading ? 'Подготовка файла…' : 'Скачать'}
    </IconButton>
    {error && <span role="alert">{error}</span>}
  </>
}

function ReportTable({ rows, columns, renderRow, searchLabel, empty, searchText, filename, zone }) {
  const [query, setQuery] = useState('')
  const [fields, setFields] = useState({})
  const [showFilters, setShowFilters] = useState(false)
  const [sort, setSort] = useState(null)
  const [page, setPage] = useState(1)
  const search = query.trim().toLocaleLowerCase('ru')
  const visible = sortTable(rows.filter(row => (!search || [
    ...columns.filter(column => column.value).map(column => column.value(row)), searchText?.(row),
  ].some(value => String(value ?? '').toLocaleLowerCase('ru').includes(search)))
    && matchesColumns(row, fields, undefined, columns)), columns, sort)
  const size = 40
  const pages = Math.max(1, Math.ceil(visible.length / size))
  const currentPage = Math.min(page,pages)
  const start = (currentPage - 1) * size
  return <>
    <div className="report-tools">
      <DownloadTable rows={visible} columns={columns} filename={filename} zone={zone}/>
      <label className="search"><Search size={16}/><input aria-label={searchLabel} placeholder={searchLabel}
        value={query} onChange={event => { setQuery(event.target.value); setPage(1) }}/></label>
      <IconButton icon={SlidersHorizontal} aria-pressed={showFilters} onClick={() => setShowFilters(value => !value)}>Фильтры по колонкам</IconButton>
      {(search || sort || Object.values(fields).some(Boolean)) && <button className="text-button"
        onClick={() => { setFields({}); setQuery(''); setSort(null); setPage(1) }}>Сбросить</button>}
    </div>
    <div className="table-scroll"><table aria-label={searchLabel}>
      <thead><tr>{columns.map((column,i) => <TableHeading key={column.label} column={column} index={i}
        sort={sort} onSort={index => { setSort(nextSort(sort,index)); setPage(1) }}/>)}</tr>
        {showFilters && <tr className="column-filters">{columns.map((column,i) => <ColumnFilter key={column.label}
          column={column} rows={rows} value={fields[i]} onChange={value => { setFields({ ...fields,[i]:value }); setPage(1) }}/>)}</tr>}
      </thead>
      <tbody>{visible.slice(start,start + size).map(renderRow)}</tbody>
    </table></div>
    {visible.length > size && <div className="pagination">
      <span>{start + 1}–{Math.min(start + size,visible.length)} из {number(visible.length)}</span>
      <div><button className="icon-only" aria-label="Предыдущая страница" disabled={currentPage === 1}
        onClick={() => setPage(currentPage - 1)}><ArrowLeft size={16}/></button><span>{currentPage} / {pages}</span>
        <button className="icon-only" aria-label="Следующая страница" disabled={currentPage === pages}
          onClick={() => setPage(currentPage + 1)}><ArrowRight size={16}/></button></div>
    </div>}
    {!visible.length && <Empty>{rows.length ? 'По фильтрам ничего не найдено.' : empty}</Empty>}
  </>
}

function PenaltyAmount({ item, posting }) {
  if (item == null && posting == null) return <span title="Нет подтверждённого начисления с привязкой">—</span>
  return <div className="penalty-amount">
    {item != null && <span>{rub(item)} <small>за позицию</small></span>}
    {posting != null && <span>{rub(posting)} <small>за отправление</small></span>}
  </div>
}

async function request(path, data, signal) {
  const res = await fetch(path, data === undefined ? { signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })
  const value = await res.json()
  if (!res.ok) throw new Error(value.error || 'Запрос не выполнен.')
  return value
}

function useData(path, revision, interval = 0) {
  const [result, setResult] = useState({ path: '', data: null, error: '' })
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    let timer
    async function load() {
      try {
        const data = await request(path, undefined, controller.signal)
        if (!controller.signal.aborted) setResult({ path, data, error: '' })
      } catch (error) {
        if (!controller.signal.aborted) setResult({ path, data: null, error: error.message })
      } finally {
        if (interval && !controller.signal.aborted) timer = setTimeout(poll, interval)
      }
    }
    function poll() {
      if (document.hidden) timer = setTimeout(poll, interval)
      else void load()
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, revision, interval])
  return path && result.path === path ? result : { data: null, error: '' }
}

const Banner = ({ children, tone = 'warn' }) => <div className={'banner ' + tone}><CircleAlert size={16}/><div>{children}</div></div>
const Empty = ({ children }) => <div className="empty"><Package size={23}/><p>{children}</p></div>
function IconButton({ icon: Icon, children, className = '', ...props }) {
  return <button className={'button ' + className} {...props}><Icon size={16}/>{children}</button>
}
function WarehouseSelect({ warehouses, value, onChange, includeAll = false }) {
  return <select aria-label="Склад" value={value ?? ''} onChange={e => onChange(e.target.value)}>
    {includeAll && <option value="">Все склады кабинета</option>}
    {!includeAll && !warehouses.length && <option value="">Нет складов</option>}
    {warehouses.map(w => <option key={w.id} value={w.id}>{w.label}{w.enabled ? '' : ' · вне мониторинга'}</option>)}
  </select>
}
function Modal({ title, children, close }) {
  useEffect(() => {
    const key = e => { if (e.key === 'Escape') close() }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [close])
  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget) close() }}>
    <section className="modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal-head"><h2>{title}</h2><button className="icon-only" aria-label="Закрыть" onClick={close}><X size={20}/></button></div>
      {children}
    </section>
  </div>
}

const embedded = window.location.pathname.startsWith('/api/fbs-operations/')
const api = embedded ? '/api/fbs-operations/api/' : '/api/'
const modeStorage = 'fbs-mode'

function App() {
  const [mode, setMode] = useState(() => embedded || localStorage.getItem(modeStorage) === 'real' ? 'real' : 'demo')
  const [hostLayout, setHostLayout] = useState(null)
  const [accountId, setAccount] = useState('defly')
  const [tab, setTab] = useState('postings')
  const [revision, setRevision] = useState(0)
  const [message, setMessage] = useState(null)
  const [working, setWorking] = useState(false)
  const [warehouseId, setWarehouse] = useState('')
  const [confirmation, setConfirmation] = useState(null)
  const [confirmationReason, setConfirmationReason] = useState('')
  const base = api + mode + '/' + accountId
  const rootData = useData(api + mode, revision)
  const meta = useData(base, revision, 2000)
  const refresh = () => setRevision(x => x + 1)
  useEffect(() => {
    if (!embedded || window.parent === window) return
    const receive = event => {
      if (event.origin !== window.location.origin || event.source !== window.parent) return
      if (event.data?.type === 'fbs:layout') {
        setHostLayout({ fullWidth: event.data.fullWidth === true, onlyFbs: event.data.onlyFbs === true })
      }
      if (event.data?.type === 'fbs:logout-error') {
        setMessage({ text: event.data.error, tone: 'danger' })
      }
    }
    window.addEventListener('message', receive)
    window.parent.postMessage({ type: 'fbs:ready' }, window.location.origin)
    return () => window.removeEventListener('message', receive)
  }, [])
  useEffect(() => {
    const refreshVisible = () => {
      if (!document.hidden) setRevision(x => x + 1)
    }
    document.addEventListener('visibilitychange', refreshVisible)
    return () => document.removeEventListener('visibilitychange', refreshVisible)
  }, [])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(null), 6500)
    return () => clearTimeout(timer)
  }, [message])
  const account = meta.data?.account
  const warehouses = meta.data?.warehouses ?? []
  const enabled = warehouses.filter(w => w.enabled)
  const warehouse = enabled.find(w => String(w.id) === warehouseId) ?? enabled[0]
  function switchMode(value) {
    localStorage.setItem(modeStorage, value)
    setMode(value)
    setWarehouse('')
    setMessage(null)
    if (value === 'real') setTab('settings')
  }
  async function mutate(path, body, notice, onSuccess) {
    setWorking(true)
    try {
      const result = await request(path, body)
      onSuccess?.(result)
      if (notice) setMessage({ text: typeof notice === 'function' ? notice(result) : notice, tone: 'success' })
      refresh()
      return true
    } catch (error) {
      setMessage({ text: error.message, tone: 'danger' })
      return false
    } finally {
      setWorking(false)
    }
  }
  function ask(options) {
    setConfirmationReason('')
    setConfirmation(options)
  }
  async function confirmAction() {
    const result = await confirmation.run(confirmationReason.trim())
    if (result) setConfirmation(null)
  }
  const scope = { account, warehouse, warehouses, enabled, base, mode, revision, working, mutate, ask,
    openHistory: () => setTab('history'), openFinance: () => setTab('finance'), openSettings: () => setTab('settings'), now: meta.data?.now,
    reasons: meta.data?.reasons ?? [], moscowDay: meta.data?.moscowDay }
  const last = account?.last_sync
  const stale = last && Date.now() - new Date(last).valueOf() > 3 * 60_000
  return <>
    <header className="top">
      <div className="brand"><div className="brand-icon"><Package size={22} strokeWidth={2}/></div><b>FBS Control</b><span className="ozon">Ozon</span></div>
      <div className="cabinet-group" aria-label="Кабинет">
        {(rootData.data?.accounts ?? [{ id: 'defly', label: 'DeFly' }, { id: 'lisivo', label: 'Lisivo' }]).map(a =>
          <button key={a.id} className={a.id === accountId ? 'active' : ''} aria-pressed={a.id === accountId} onClick={() => {
            setAccount(a.id)
            setWarehouse('')
            setMessage(null)
          }}>{a.label}</button>)}
      </div>
      <div className="sync"><span className={'dot ' + (last && !stale && !account?.error ? 'green' : '')}/>
        <span aria-live="polite">{account?.busy
          ? (account.progress?.label ?? 'Обновление') + (account.progress?.done == null ? '…' : ' · ' + number(account.progress.done))
          : last ? 'Обновлено в ' + timeText(last, NOVOSIBIRSK, false) : 'Ожидает обновления'}</span>
        <IconButton icon={RefreshCw} disabled={working || Boolean(account?.busy) || (!account?.hasKey && mode === 'real')}
          onClick={() => mutate(base + '/sync', {}, mode === 'demo' ? 'Демонстрационные данные обновлены' : 'Запущено обновление')}>Обновить</IconButton>
      </div>
    </header>
    <div className={hostLayout ? "nav-row nav-row-hosted" : "nav-row"}>
      <nav aria-label="Разделы">{tabs.map(([id, title, Icon]) => <button key={id} onClick={() => setTab(id)}
        className={tab === id ? 'selected' : ''} aria-current={tab === id ? 'page' : undefined}><Icon size={17}/>{title}</button>)}</nav>
      {!embedded && <div className="mode"><FlaskConical size={16}/><select aria-label="Режим данных" value={mode} onChange={e => switchMode(e.target.value)}>
        <option value="demo">Демонстрационный режим</option><option value="real">Рабочие данные</option>
      </select></div>}
      {hostLayout && <IconButton
        icon={hostLayout.onlyFbs ? LogOut : hostLayout.fullWidth ? Minimize : Maximize}
        onClick={() => window.parent.postMessage({ type: hostLayout.onlyFbs ? 'fbs:logout' : 'fbs:toggle-layout' }, window.location.origin)}>
        {hostLayout.onlyFbs ? 'Выйти' : hostLayout.fullWidth ? 'Показать меню' : 'На весь экран'}
      </IconButton>}
    </div>
    <main>
      {meta.error && <Banner tone="danger">{meta.error}</Banner>}
      {account?.error && <Banner tone="danger">{account.error} Локальные данные сохранены.</Banner>}
      {stale && mode === 'real' && <Banner>Последняя успешная синхронизация {timeText(last)}. Данные могут быть устаревшими.</Banner>}
      {mode === 'real' && account?.returns_error && tab === 'postings' && <Banner>Возвраты: {account.returns_error}</Banner>}
      {!account && !meta.error && <Empty>Загрузка кабинета…</Empty>}
      {account && <React.Fragment key={mode + ':' + accountId}>
        {tab === 'settings' && <SettingsPage {...scope}/>}
        {tab === 'postings' && (warehouse ? <Postings key={warehouse.id} {...scope} chooseWarehouse={setWarehouse}/>
          : <NoWarehouse openSettings={scope.openSettings}/>)}
        {tab === 'history' && (warehouse ? <HistoryPage key={warehouse.id} {...scope} chooseWarehouse={setWarehouse}/>
          : <NoWarehouse openSettings={scope.openSettings}/>)}
        {tab === 'finance' && <FinancePage {...scope}/>}
      </React.Fragment>}
    </main>
    {message && <div role="status" className={'toast ' + message.tone}>{message.tone === 'success' ? <Check size={18}/> : <CircleAlert size={18}/>}
      {message.text}<button className="icon-only" aria-label="Закрыть уведомление" onClick={() => setMessage(null)}><X size={16}/></button></div>}
    {confirmation && <Modal title={confirmation.title} close={() => !working && setConfirmation(null)}>
      <p>{confirmation.text}</p>
      {confirmation.reason && <label>Причина<textarea autoFocus value={confirmationReason} maxLength={500}
        onChange={e => setConfirmationReason(e.target.value)}/></label>}
      <div className="modal-actions"><button className="button" onClick={() => setConfirmation(null)} disabled={working}>Назад</button>
        <button className="button primary" onClick={confirmAction}
          disabled={working || (confirmation.reason && !confirmationReason.trim())}>{confirmation.button}</button></div>
    </Modal>}
  </>
}
function NoWarehouse({ openSettings }) {
  return <div className="panel blank"><Warehouse size={28}/><h1>Подключите склад</h1>
    <p>Проверьте подключение к Ozon и включите склад в настройках мониторинга.</p>
    <button className="button primary" onClick={openSettings}>Открыть настройки</button></div>
}

function Stats({ stats, active, onClick }) {
  return <div className="stats">{stats.map(({ id, label, value, description, tone, icon: Icon }) => {
    const content = <><span className={'stat-icon ' + (tone ?? '')}><Icon size={18}/></span>
      <div className="stat-label">{label}</div><div className="stat-number">{value}</div><div className="stat-desc">{description}</div></>
    return onClick ? <button className={'stat ' + (active === id ? 'stat-active' : '')} key={id}
      aria-pressed={active === id} onClick={() => onClick(id)}>{content}</button>
      : <section className="stat" key={id}>{content}</section>
  })}</div>
}

function Postings({ base, warehouse, enabled, account, mode, revision, working, mutate, ask, openHistory, openFinance, chooseWarehouse, reasons, now }) {
  const [day, setDay] = useState(warehouse.today)
  const [filter, setFilter] = useState('all')
  const [find, setFind] = useState('')
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [columnFilters, setColumnFilters] = useState({})
  const [sort, setSort] = useState(null)
  const [fulfillmentStatuses, setFulfillmentStatuses] = useState(defaultFulfillmentStatuses)
  const [selection, setSelection] = useState(new Set())
  const [open, setOpen] = useState(null)
  const [page, setPage] = useState(1)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const scope = '?warehouse=' + warehouse.id
  const state = useData(base + '/postings' + scope + '&day=' + day + '&compact=1', revision, 10000)
  const data = state.data
  const rows = data?.rows ?? []
  const q = find.trim().toLocaleLowerCase('ru')
  const zone = data?.shift?.zone ?? warehouse.zone
  const columns = [...postingColumns]
  if (filter === 'cancel') columns.push(
    { label:'Дата отмены', type:'date', value: row => warehouseDay(row.cancel_at,row.shift_zone ?? zone), sortValue: row => row.cancel_at },
    { label:'Причина отмены', type:'text', value: row => row.cancel_reason },
  )
  if (filter === 'problem') columns.push({ label:'Штраф Ozon, ₽', type:'number', value: row =>
    row.itemPenalty == null && row.postingPenalty == null ? null : ((row.itemPenalty ?? 0) + (row.postingPenalty ?? 0)) / 100 })
  const slice = rows.filter(r => filter === 'reconcile' ? r.legacyCandidate && !r.accounting : r.tags.includes(filter))
  const shown = sortTable(slice.filter(r => (!q || [r.offer, r.name, r.number,
    filter === 'cancel' ? r.cancel_reason : null].some(s => s?.toLocaleLowerCase('ru').includes(q)))
    && matchesColumns(r, columnFilters, zone, columns)),columns,sort,zone)
  const exportIssues = filter === 'problem' ? slice.filter(row => fulfillmentStatuses.includes(row.controlId)) : []
  const activeColumns = Object.values(columnFilters).filter(value => value.trim()).length
  const selectable = row => filter === 'reconcile' ? row.legacyCandidate && !row.accounting : row.eligible
  const eligible = shown.filter(selectable)
  const selected = eligible.filter(row => selection.has(row.item))
  const ids = selected.map(row => row.item)
  const reconcileDate = selected[0]?.actualDay
  const canExportReconciled = Boolean(reconcileDate && selected.every(row => row.reconcileEligible && row.actualDay === reconcileDate))
  const groups = new Map()
  for (const row of eligible) {
    if (!groups.has(row.id)) groups.set(row.id, [])
    groups.get(row.id).push(row.item)
  }
  const selectableView = ['accounting','reconcile'].includes(filter)
  const pageSize = 35
  const maxPage = Math.max(1, Math.ceil(shown.length / pageSize))
  const currentPage = Math.min(page, maxPage)
  const from = (currentPage - 1) * pageSize
  const rowsPage = shown.slice(from, from + pageSize)
  const firstOnPage = new Map()
  for (const row of rowsPage) if (!firstOnPage.has(row.number)) firstOnPage.set(row.number,row.item)
  const statKey = [['plan', 'План отгрузки', 'По назначенной смене', ClipboardList],
    ['actual', 'Фактически отгружено', 'Все передачи за выбранную дату', Truck, 'success'],
    ['problem', 'Проблемные товары', 'Открытые и отгруженные с опозданием', CircleAlert, 'danger'],
    ['accounting', 'Осталось внести в 1С', 'Отгружено за выбранную дату', DatabaseBackup, 'blue']]
  function setView(value) {
    setPage(1)
    setSelection(new Set())
    setDownloadError('')
    setFilter(value)
    setColumnFilters({})
    setSort(null)
    setFind('')
  }
  function setDate(value) {
    if (!value) return
    setDay(value)
    setPage(1)
    setSelection(new Set())
  }
  function setColumn(index, value) {
    setColumnFilters(previous => ({ ...previous, [index]: value }))
    setSelection(new Set())
    setPage(1)
  }
  function clearColumns() {
    setColumnFilters({})
    setSort(null)
    setSelection(new Set())
    setPage(1)
  }
  function toggleRow(id) {
    setSelection(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function togglePosting(items) {
    setSelection(previous => {
      const next = new Set(previous)
      const alreadySelected = items.every(item => next.has(item))
      for (const item of items) {
        if (alreadySelected) next.delete(item)
        else next.add(item)
      }
      return next
    })
  }
  async function downloadForAccounting(exportDay, items) {
    setDownloading(true)
    setDownloadError('')
    try {
      const response = await fetch(base + '/accounting-export' + scope + '&day=' + exportDay, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      })
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({}))
        setDownloadError(error || 'Не удалось скачать файл для 1С.')
        return
      }
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      link.download = `Для 1С — ${warehouse.label} — ${exportDay}.xlsx`.replace(/[\\/:*?"<>|]/g, ' ')
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      setDownloadError('Не удалось скачать файл для 1С. Попробуйте ещё раз.')
    } finally {
      setDownloading(false)
    }
  }
  function create({ legacy = false, reconciled = false, reason, exportDay = day, items = ids } = {}) {
    return mutate(base + '/batch' + scope + '&day=' + exportDay, { items, legacy, reconciled, reason }, result => 'Запись ' + result.number + ' сохранена', result => {
      setSelection(new Set())
      if (result.filename) {
        const a = document.createElement('a')
        a.href = base + '/batch/' + result.id + '/file' + scope
        a.download = result.filename
        a.click()
      }
    })
  }
  return <>
    <div className="page-title"><div><h1>Отправления</h1><p>Контроль отгрузок и учёт товаров в 1С</p></div>
      <div className="title-meta"><Warehouse size={17}/>{account.label} <span>·</span> {warehouse.label}</div></div>
    <div className="panel shift">
      <label className="field warehouse-field">Склад <WarehouseSelect warehouses={enabled} value={warehouse.id} onChange={chooseWarehouse}/></label>
      <label className="field">Операционная смена <div className="date-control"><CalendarDays size={16}/>
        <input aria-label="Дата смены" type="date" value={day} onChange={e => setDate(e.target.value)}/></div></label>
      <button className="button today" onClick={() => setDate(warehouse.today)}>Сегодня</button>
      <div className="shift-schedule"><Clock3 size={18}/><div><b>{data?.shift ? 'График смены' : 'График склада'}</b>
        {data?.shift ? <>
          {data.shift.cutoff && <span>Приём до {data.shift.intakeDay !== day && dateText(data.shift.intakeDay) + ' '}
            {timeText(data.shift.cutoff,data.shift.intakeZone,false)} · отгрузка до {timeText(data.shift.deadline,zone,false)}</span>}
          {!data.shift.cutoff && <span>Отгрузка до {timeText(data.shift.deadline,zone,false)}</span>}
          {zone !== NOVOSIBIRSK && <span>В Новосибирске · {data.shift.cutoff &&
            'приём до ' + (data.shift.intakeDay !== day ? dateText(warehouseDay(data.shift.cutoff,NOVOSIBIRSK)) + ' ' : '') +
            timeText(data.shift.cutoff,NOVOSIBIRSK,false) + ' · '}отгрузка до {timeText(data.shift.deadline,NOVOSIBIRSK,false)}</span>}
        </> : <span>Смена по графику не открыта</span>}</div></div>
      <div className="shift-time"><div><b>{timeText(now, warehouse.zone, false)}</b><span>Склад · {timeOffset(now, warehouse.zone)}</span></div>
        <div><b>{timeText(now, NOVOSIBIRSK, false)}</b><span>Новосибирск · {timeOffset(now, NOVOSIBIRSK)}</span></div></div>
    </div>
    <Stats active={filter} onClick={value => setView(filter === value ? 'all' : value)} stats={statKey.map(([id,label,description,icon,tone]) => ({
      id,label,description,icon,tone,value: data ? number(data.counts[id]) + ' шт.' : '—',
    }))}/>
    {state.error && <Banner tone="danger">{state.error}</Banner>}
    {filter === 'accounting' && downloadError && <Banner tone="danger">{downloadError}</Banner>}
    <section className="panel worklist">
      <div className="list-title"><div><h2>Список отправлений</h2><p>{data ? number(shown.length) + ' позиций' : 'Загрузка…'}</p></div>
        <div className="list-tools"><label className="search"><Search size={17}/><input aria-label="Поиск отправлений" placeholder="Поиск по номеру, артикулу или товару"
          value={find} onChange={e => { setFind(e.target.value); setPage(1); setSelection(new Set()) }}/>{find && <button className="icon-only" onClick={() => { setFind(''); setSelection(new Set()) }}
            aria-label="Очистить поиск"><X size={15}/></button>}</label>
          <IconButton icon={SlidersHorizontal} aria-pressed={columnsOpen} onClick={() => setColumnsOpen(value => !value)}>
            Фильтры по колонкам{activeColumns ? ' · ' + activeColumns : ''}</IconButton>
          <DownloadTable rows={shown} columns={columns} zone={zone}
            filename={`${statKey.find(([id]) => id === filter)?.[1] ?? filters.find(([id]) => id === filter)?.[1] ?? 'Начальная сверка'} — ${warehouse.label} — ${day}`}/>
          {activeColumns > 0 && <button className="text-button" onClick={clearColumns}>Сбросить</button>}</div></div>
      <div className="list-filters"><div className="pills">{filters.map(([id, label]) => <button
        key={id} aria-pressed={filter === id} className={filter === id ? 'active' : ''} onClick={() => setView(id)}>{label}
        {id === 'problem' && data?.counts.problem > 0 && <span className="pill-count">{data.counts.problem}</span>}</button>)}
        {!filters.some(([id]) => id === filter) && <button className="active" aria-pressed="true" onClick={() => setView('all')}>{
          ({ plan: 'План смены', actual: 'Отгружено', reconcile: 'Начальная сверка' })[filter]}</button>}</div>
        {filter === 'problem' && <div className="row-actions">
          <button className="button" onClick={openFinance}>Начисления Ozon</button>
          {exportIssues.length > 0
            ? <a className="button" href={base + '/fulfillment' + scope + '&day=' + day
              + fulfillmentStatuses.map(status => '&status=' + status).join('')}>
              <ArrowDownToLine size={16}/> Выгрузить для фулфилмента</a>
            : <IconButton icon={ArrowDownToLine} disabled>Выгрузить для фулфилмента</IconButton>}
        </div>}
        {filter === 'accounting' && <div className="row-actions">
          <IconButton icon={ArrowDownToLine} className="primary" disabled={!eligible.length || downloading}
            onClick={() => downloadForAccounting(day, ids.length ? ids : eligible.map(row => row.item))}>Скачать для 1С{ids.length ? ' · ' + ids.length : ''}</IconButton>
          <IconButton icon={ArrowDownToLine} disabled={!ids.length || working} onClick={() => create()}>
            Создать выгрузку с учётом{ids.length ? ' · ' + ids.length : ''}</IconButton></div>}
        {filter === 'reconcile' && <div className="row-actions">
          <button className="button" disabled={!ids.length || working} onClick={() => ask({
            title: 'Отметить ранее внесённые позиции', text: 'Продолжайте после сверки выбранных позиций с 1С.',
            button: 'Подтвердить сверку', reason: true, run: reason => create({ legacy: true, reason }),
          })}>Уже внесено в 1С{ids.length ? ' · ' + ids.length : ''}</button>
          <IconButton icon={ArrowDownToLine} className="primary" disabled={!canExportReconciled || working} onClick={() => ask({
            title: 'Выгрузка после сверки · ' + dateText(reconcileDate),
            text: 'Подтвердите, что выбранные товары ещё не внесены в 1С.',
            button: 'Выгрузить Excel', run: () => create({ reconciled: true, exportDay: reconcileDate }),
          })}>Выгрузить невнесённые{ids.length ? ' · ' + ids.length : ''}</IconButton>
        </div>}
      </div>
      {filter === 'problem' && <div className="accounting-help issue-tools">
        <b>Статусы для выгрузки</b>
        {Object.entries(issueStatusLabels).map(([id,label]) => <label key={id} className="check-label">
          <input type="checkbox" checked={fulfillmentStatuses.includes(id)} onChange={() =>
            setFulfillmentStatuses(previous => previous.includes(id) ? previous.filter(value => value !== id) : [...previous,id])}/>
          {label}
        </label>)}
        <span>{exportIssues.length} позиций в файле</span>
      </div>}
      {filter === 'next' && data?.nextShiftDay && <div className="accounting-help">
        Следующая рабочая смена склада · {dateText(data.nextShiftDay)}
      </div>}
      {data && ['plan','actual'].includes(filter) && <ShipmentBreakdown filter={filter} breakdown={data.breakdown} cutoff={timeText(data.shift?.deadline, zone, false)}/>}
      {filter === 'accounting' && <div className="accounting-help"><span>
        <b>Дата передачи {dateText(day)} по времени склада.</b>{' '}
        {!account.price_verified && mode === 'real' ? 'Подтвердите сверку цены в настройках.' :
          'При простом скачивании позиции остаются в списке к внесению. Для отметок учёта используйте выгрузку с учётом.'}</span>
        <button className="text-button" onClick={() => setView('reconcile')}>Начальная сверка <ArrowRight size={14}/></button></div>}
      {filter === 'accounting' && data && <PastAccounting
        filename={`Не внесено за прошлые дни — ${warehouse.label}`}
        days={(data.accountingDays ?? []).filter(entry => entry.day < warehouse.today)} day={day} working={downloading}
        openHistory={openHistory}
        openDay={date => { setDate(date); setFind(''); setColumnFilters({}) }}
        exportDay={date => downloadForAccounting(date, data.exportItemsByDay?.[date] ?? rows.filter(row => row.eligible && row.actualDay === date).map(row => row.item))}/>}
      {filter === 'reconcile' && <div className="accounting-help"><span>
        Для выгрузки выберите невнесённые позиции с одной датой фактической передачи.
        {' '}{!account.price_verified ? 'Сначала подтвердите сверку цены в настройках.' :
          ids.length > 0 && !canExportReconciled ? 'Проверьте даты передачи и цены выбранных позиций.' : ''}
      </span></div>}
      <div className="table-scroll">
        <table className="post-table">
          <thead><tr>{selectableView && <th><input type="checkbox" aria-label="Выбрать все товары"
            disabled={!eligible.length} checked={eligible.length > 0 && ids.length === eligible.length}
            onChange={() => setSelection(ids.length === eligible.length ? new Set() : new Set(eligible.map(row => row.item)))}/></th>}
            {columns.map((column,i) => <TableHeading key={column.label} column={column} index={i}
              sort={sort} onSort={index => { setSort(nextSort(sort,index)); setPage(1) }}/>)}</tr>
            {columnsOpen && <tr className="column-filters">{selectableView && <th/>}
              {columns.map((column,i) => <ColumnFilter key={column.label} column={column} rows={slice}
                value={columnFilters[i]} onChange={value => setColumn(i,value)}/>)}</tr>}
          </thead>
          <tbody>{rowsPage.map(r => <tr key={r.item} className={r.tags.includes('problem') ? 'problem-row' : ''}>
            {selectableView && <td><input type="checkbox" aria-label={'Выбрать ' + r.number + ' ' + r.offer}
              disabled={!selectable(r)} checked={selection.has(r.item) && selectable(r)} onChange={() => toggleRow(r.item)}/></td>}
            <td><button className="posting-link" onClick={() => setOpen(r.id)}>{r.number}<ChevronRight size={13}/></button>
              {groups.get(r.id)?.length > 1 && groups.get(r.id)[0] === r.item && selectableView
                && <button className="icon-only" aria-label={'Выбрать отправление ' + r.number}
                  aria-pressed={groups.get(r.id).every(item => selection.has(item))}
                  onClick={() => togglePosting(groups.get(r.id))}><ListChecks size={14}/></button>}
              {r.controlId === 'carry' && <small className="carry">С {dateText(r.shift_day)}</small>}</td>
            <td className="article">{r.offer || '—'}</td><td className="product">{r.name}</td>
            <td className="numeric">{number(r.qty)}</td><td className="numeric fixed">{rub(r.price)}</td>
            {[r.received, r.deadline, r.handed_at].map((x,i) => <td key={i} className="date-cell">
              {x ? <><span>{timeText(x, r.shift_zone ?? zone).split(' ')[0]}</span><b>{timeText(x, r.shift_zone ?? zone, false)}</b></> : '—'}</td>)}
            <td>{statusLabels[r.status] ?? r.status}</td><td><ControlBadge row={r}/></td>
            <td><span className={'account-state ' + (r.accounting === 'confirmed' || r.accounting === 'legacy' ? 'good' : '')}>{
              accountStatus(r)}</span></td>
            <td>{visibleAction(r)}</td>
            <td><button className="note-link" onClick={() => setOpen(r.id)}>{r.comment || '—'}</button></td>
            {filter === 'cancel' && <><td>{timeText(r.cancel_at,r.shift_zone ?? zone)}</td><td>{r.cancel_reason || '—'}</td></>}
            {filter === 'problem' && <td><PenaltyAmount item={r.itemPenalty}
              posting={firstOnPage.get(r.number) === r.item ? r.postingPenalty : null}/></td>}
          </tr>)}</tbody>
        </table>
      </div>
      {data && !shown.length && <Empty>{(find || activeColumns) ? 'По фильтрам ничего не найдено.' : 'В этой выборке нет отправлений.'}</Empty>}
      <div className="pagination"><span>{shown.length ? (from + 1) + '–' + Math.min(from + pageSize, shown.length) + ' из ' + number(shown.length) : '0 позиций'}</span>
        <div><button className="icon-only" disabled={currentPage === 1} aria-label="Предыдущая страница" onClick={() => setPage(currentPage - 1)}><ArrowLeft size={16}/></button>
          <span>{currentPage} / {maxPage}</span><button className="icon-only" disabled={currentPage >= maxPage} aria-label="Следующая страница"
            onClick={() => setPage(currentPage + 1)}><ArrowRight size={16}/></button></div></div>
    </section>
    {open && <PostingDetail key={open} path={base + '/posting/' + open + scope} revision={revision}
      close={() => setOpen(null)} reasons={reasons} mutate={mutate} working={working} zone={zone}/>}
  </>
}

function PastAccounting({ days, day, working, openHistory, openDay, exportDay, filename }) {
  const columns = [
    { label:'Дата передачи', value:entry => dateText(entry.day) },
    { label:'Осталось', value:entry => entry.qty },
    { label:'К выгрузке', value:entry => entry.readyQty },
    { label:'Выгружено, ждёт подтверждения', value:entry => entry.pendingQty },
    { label:'Требует сверки', value:entry => entry.qty - entry.readyQty - entry.pendingQty },
  ]
  const total = days.reduce((sum, entry) => sum + entry.qty, 0)
  return <details className="past-accounting" open>
    <summary>Не внесено за прошлые дни <span>{number(total)} шт.</span></summary>
    {days.length > 0 && <div className="report-tools"><DownloadTable rows={days} columns={columns} filename={filename}/></div>}
    {days.length ? <div className="past-accounting-table">
      <table aria-label="Не внесено за прошлые дни"><thead><tr>
        <th>Дата передачи</th><th className="numeric">Осталось</th><th className="numeric">К выгрузке</th>
        <th className="numeric">Выгружено, ждёт подтверждения</th><th className="numeric">Требует сверки</th><th>Выгрузка</th>
      </tr></thead><tbody>
        {days.map(entry => <tr key={entry.day}>
          <td><button className="text-button" aria-current={day === entry.day ? 'date' : undefined}
            aria-label={'Открыть ' + dateText(entry.day)} onClick={() => openDay(entry.day)}>{dateText(entry.day)} <ChevronRight size={14}/></button></td>
          <td className="numeric"><b>{number(entry.qty)} шт.</b></td>
          <td className="numeric">{number(entry.readyQty)}</td>
          <td className="numeric">{entry.pendingQty
            ? <button className="text-button" onClick={openHistory} aria-label={'История 1С, ' + dateText(entry.day)}>{number(entry.pendingQty)}</button>
            : '—'}</td>
          <td className="numeric">{number(entry.qty - entry.readyQty - entry.pendingQty)}</td>
          <td><IconButton icon={ArrowDownToLine} className="small" disabled={!entry.readyQty || working}
            aria-label={'Выгрузить за ' + dateText(entry.day)} onClick={() => exportDay(entry.day)}>Выгрузить за день</IconButton></td>
        </tr>)}
      </tbody></table>
    </div> : <p>За прошлые дни нет позиций к учёту.</p>}
  </details>
}

function ShipmentBreakdown({ filter, breakdown, cutoff }) {
  const values = filter === 'plan' ? [
    ['Из плана отгружено за эту дату', breakdown.inPlan], ['Ещё не передано', breakdown.planPending],
    ['Передано без точной даты', breakdown.planUnknown], ['Передано в другую дату', breakdown.planOtherDay],
  ] : [
    ['Из плана этой смены', breakdown.inPlan], ['Из предыдущих смен', breakdown.earlier],
    ['Досрочно из следующих смен', breakdown.later], ['Отменено после передачи', breakdown.cancelled],
    ['Без назначенной смены', breakdown.unplanned],
  ]
  return <div className="shipment-breakdown">
    {values.filter(([, count], i) => count || i === 0)
      .map(([text, count]) => <span key={text}>{text} <b>{number(count)} шт.</b></span>)}
    {filter === 'actual' && cutoff !== '—' && <span className="deadline-breakdown">
      К {cutoff} <b>{number(breakdown.byDeadline ?? 0)} шт.</b>
      {' · '}позже <b>{number(breakdown.afterDeadline ?? 0)} шт.</b>
    </span>}
  </div>
}

function ControlBadge({ row }) {
  const tone = ['carry','unshipped','unpacked','late'].includes(row.controlId) ? 'danger'
    : ['cancelAfter','returned','unplanned','check'].includes(row.controlId) ? 'warn'
      : ['early','onTime','shipped'].includes(row.controlId) ? 'success' : row.controlId === 'next' ? 'blue' : 'neutral'
  return <span className={'badge ' + tone}>{row.statusLabel}</span>
}

function PostingDetail({ path, revision, close, reasons, mutate, working, zone }) {
  const { data, error } = useData(path, revision, 10000)
  const [draft, setDraft] = useState(null)
  const latest = data?.notes[0]
  const note = draft ?? { reason: latest?.reason ?? reasons[0], comment: latest?.comment ?? '', reply: latest?.reply ?? '' }
  const row = data?.row
  return <Modal title={row ? 'Отправление ' + row.number : 'Отправление'} close={close}>
    {error && <Banner tone="danger">{error}</Banner>}
    {!row && !error && <Empty>Загрузка…</Empty>}
    {row && <>
      <dl className="details">
        <div><dt>Статус Ozon</dt><dd>{statusLabels[row.status] ?? row.status} <small>{row.status}</small></dd></div>
        <div><dt>Первоначальный срок склада</dt><dd>{timeText(row.deadline, row.shift_zone ?? zone)}</dd></div>
        <div><dt>Рекомендованное время Ozon</dt><dd>{timeText(row.ozon_due, row.shift_zone ?? zone)}</dd></div>
        <div><dt>Срок Ozon без просрочки</dt><dd>{timeText(row.ozon_no_delay, row.shift_zone ?? zone)}</dd></div>
        <div><dt>Фактическая передача</dt><dd>{row.handed_at ? timeText(row.handed_at, row.shift_zone ?? zone) : 'Время неизвестно'}</dd></div>
        <div><dt>Передача обнаружена</dt><dd>{timeText(row.detected_at, row.shift_zone ?? zone)}</dd></div>
        {row.cancel_reason && <div><dt>Отмена Ozon</dt><dd>{row.cancel_reason}</dd></div>}
        {data.returns.length > 0 && <div><dt>Возвраты Ozon</dt><dd>{data.returns.map(r =>
          r.status + (r.destination ? ' · ' + r.destination : '')).join(', ')}</dd></div>}
      </dl>
      <form className="note-form" onSubmit={e => { e.preventDefault(); mutate(path, note, 'Комментарий сохранён', () => setDraft(null)) }}>
        <label>Причина<select value={note.reason} onChange={e => setDraft({ ...note, reason:e.target.value })}>
          {reasons.map(reason => <option key={reason}>{reason}</option>)}</select></label>
        <label>Комментарий сотрудника<textarea maxLength={2000} value={note.comment} onChange={e => setDraft({ ...note, comment:e.target.value })}/></label>
        <label>Ответ фулфилмента<textarea maxLength={2000} value={note.reply} onChange={e => setDraft({ ...note, reply:e.target.value })}/></label>
        <button className="button primary" disabled={working || !draft}>Сохранить комментарий</button>
      </form>
      {data.returnResolutions?.length > 0 && <details className="audit" open><summary>Подтверждённые возвраты</summary>
        {data.returnResolutions.map(r => <p key={r.item}><b>{r.offer} · {returnOutcomes[r.outcome]}</b>
          <br/>{timeText(r.created,zone)}{r.note && ' · ' + r.note}</p>)}</details>}
      <details className="audit"><summary>История комментариев · {data.notes.length}</summary>{data.notes.map(n => <p key={n.id}>
        <b>{timeText(n.created, zone)} · {n.reason}</b><br/>{n.comment || '—'}{n.reply && <><br/>Ответ: {n.reply}</>}</p>)}</details>
      <details className="audit"><summary>История статусов · {data.events.length}</summary>{data.events.map(ev => <p key={ev.id}>
        <b>{statusLabels[ev.status] ?? ev.status}</b>{ev.substatus && ' · ' + ev.substatus}<br/>
        {ev.event_at && 'Событие ' + timeText(ev.event_at, zone) + ' · '}Обнаружено {timeText(ev.detected_at, zone)}</p>)}</details>
    </>}
  </Modal>
}

function HistoryPage({ base, warehouse, enabled, chooseWarehouse, account, revision, working, mutate, ask }) {
  const scope = '?warehouse=' + warehouse.id
  const { data, error } = useData(base + '/history' + scope, revision, 10000)
  const [detail, setDetail] = useState(null)
  const current = data?.batches.find(b => b.id === detail)
  const columns = [
    { label:'Номер выгрузки', type:'text', value:b => b.number },
    { label:'Кабинет', type:'text', value:() => account.label },
    { label:'Склад', type:'text', value:() => warehouse.label },
    { label:'Сформирована', type:'date', value:b => warehouseDay(b.created,warehouse.zone), sortValue:b => b.created },
    { label:'Подтверждена', type:'date', value:b => warehouseDay(b.confirmed,warehouse.zone), sortValue:b => b.confirmed },
    { label:'Количество', type:'number', value:b => b.qty },
    { label:'Стоимость, ₽', type:'number', value:b => b.total == null ? null : b.total / 100 },
    { label:'Статус', type:'select', value:b => batchLabels[b.status] },
    { label:'Действия' },
  ]
  function change(batch, action) {
    const confirm = action === 'confirm'
    ask({
      title: (confirm ? 'Подтверждение учёта' : 'Отмена операции') + ' · ' + batch.number,
      text: confirm ? 'Подтвердите, что все позиции из этого файла внесены в 1С.'
        : 'Продолжайте после сверки с 1С. Позиции снова станут доступны для сверки или выгрузки.',
      button: confirm ? 'Подтвердить внесение в 1С' : 'Подтвердить отмену', reason: !confirm,
      run: reason => mutate(base + '/batch/' + batch.id + '/' + action + scope, { reason },
        confirm ? 'Внесение в 1С подтверждено' : 'Отмена сохранена в истории'),
    })
  }
  return <>
    <div className="page-title"><div><h1>История 1С</h1><p>Файлы, подтверждения и сверка учёта товаров</p></div>
      <WarehouseSelect warehouses={enabled} value={warehouse.id} onChange={chooseWarehouse}/></div>
    {error && <Banner tone="danger">{error}</Banner>}
    <section className="panel">
      <ReportTable rows={data?.batches ?? []} columns={columns} searchLabel="Поиск по выгрузкам 1С" filename={`История 1С — ${warehouse.label}`} zone={warehouse.zone}
        searchText={batch => batch.items.map(item => [item.posting_number,item.offer,item.name].join(' ')).join(' ')}
        empty={data ? 'Для этого склада ещё нет выгрузок и сверок.' : 'Загрузка выгрузок…'}
        renderRow={b => <tr key={b.id}>
          <td><button className="posting-link" onClick={() => setDetail(b.id)}>{b.number}<ChevronRight size={14}/></button></td>
          <td>{account.label}</td><td>{warehouse.label}</td><td>{timeText(b.created, warehouse.zone)}</td>
          <td>{timeText(b.confirmed, warehouse.zone)}</td><td>{number(b.qty)} шт.</td><td>{rub(b.total)}</td>
          <td><span className={'badge ' + (b.status === 'pending' ? 'warn' : ['confirmed','legacy'].includes(b.status) ? 'success' : 'neutral')}>{batchLabels[b.status]}</span></td>
          <td><div className="row-actions">
            {b.filename && <a className="button small" aria-label={'Скачать файл ' + b.number}
              href={base + '/batch/' + b.id + '/file' + scope}><ArrowDownToLine size={15}/> Excel</a>}
            {b.status === 'pending' && <><button className="button small primary" disabled={working} onClick={() => change(b,'confirm')}>Подтвердить внесение в 1С</button>
              <button className="button small" onClick={() => change(b,'void')}>Отменить выгрузку</button></>}
            {['confirmed','legacy'].includes(b.status) && <button className="button small" onClick={() => change(b,'reverse')}>Отменить подтверждение</button>}
          </div></td>
        </tr>}/>
    </section>
    {current && <Modal title={'Выгрузка ' + current.number} close={() => setDetail(null)}>
      <p>{account.label} · {warehouse.label} · {batchLabels[current.status]}
        {current.reconciled_day && ' · Начальная сверка за ' + dateText(current.reconciled_day)}</p>
      <DownloadTable rows={current.items} filename={'Позиции выгрузки ' + current.number} columns={[
        { label:'Отправление', value:item => item.posting_number },
        { label:'Артикул', value:item => item.offer },
        { label:'Наименование', value:item => item.name },
        { label:'Кол-во', value:item => item.qty },
        { label:'Цена', value:item => item.price == null ? null : item.price / 100 },
      ]}/>
      <div className="table-scroll"><table><thead><tr>{['Отправление','Артикул','Наименование','Кол-во','Цена'].map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{current.items.map(item => <tr key={item.item}><td>{item.posting_number}</td><td>{item.offer}</td>
          <td>{item.name}</td><td>{item.qty}</td><td>{rub(item.price)}</td></tr>)}</tbody></table></div>
      <details className="audit" open><summary>История операций</summary>{current.events.map(e => <p key={e.id}>
        <b>{timeText(e.created, warehouse.zone)} · {batchLabels[e.action] ?? e.action}</b>{e.reason && <><br/>{e.reason}</>}</p>)}</details>
    </Modal>}
  </>
}

function FinancePage({ base, revision, mode, enabled, working, mutate, moscowDay }) {
  const [warehouse, setWarehouse] = useState('')
  const [period, setPeriod] = useState({ from: offsetDay(moscowDay, -6), to: moscowDay })
  const valid = period.from && period.to && period.from <= period.to && offsetDay(period.from, 30) >= period.to && period.to <= moscowDay
  const path = base + '/finance' + (warehouse ? '/' + warehouse : '') + '?from=' + period.from + '&to=' + period.to
  const { data, error } = useData(valid ? path : null, revision, 10000)
  const stats = [
    { id: 'rating', label: 'Индекс ошибок Ozon', value: data?.rating == null ? '—' : number(data.rating) + '%', description: 'По кабинету, за последние 14 дней', icon: ShieldAlert },
    { id: 'late', label: 'Нарушения графика', value: data ? number(data.late) : '—', description: 'По внутренним срокам склада', icon: ClipboardList, tone: 'danger' },
    { id: 'overdue', label: 'Просрочено сейчас', value: data ? number(data.overdue) : '—', description: 'Открытые отправления периода', icon: Clock3, tone: 'warn' },
    { id: 'seller', label: 'Отмены по вине продавца', value: data?.seller == null ? '—' : number(data.seller), description: 'По данным Ozon с датой', icon: CircleAlert },
    { id: 'penalty', label: 'Начисленные штрафы', value: rub(data?.penalty), description: 'По операциям Ozon', icon: ShieldAlert, tone: 'danger' },
    { id: 'time', label: 'Сборы за время отгрузки', value: rub(data?.time), description: 'По операциям Ozon', icon: Truck, tone: 'warn' },
  ]
  const rowMatches = new Map()
  for (const row of data?.rows ?? []) {
    const key = row.number + '|' + row.sku
    rowMatches.set(key, (rowMatches.get(key) ?? 0) + 1)
  }
  const exact = data?.charges.reduce((map, charge) => {
    if (charge.kind !== 'penalty' || !charge.posting_number || !charge.sku) return map
    const key = charge.posting_number + '|' + charge.sku
    if (rowMatches.get(key) === 1) map.set(key, (map.get(key) ?? 0) - charge.amount)
    return map
  }, new Map())
  const postingMatches = new Map()
  for (const row of data?.rows ?? []) postingMatches.set(row.number,(postingMatches.get(row.number) ?? 0) + 1)
  const wholePosting = new Map()
  for (const charge of data?.charges ?? []) {
    if (charge.kind === 'penalty' && charge.posting_number && !charge.sku && postingMatches.get(charge.posting_number) === 1) {
      wholePosting.set(charge.posting_number,(wholePosting.get(charge.posting_number) ?? 0) - charge.amount)
    }
  }
  const penaltyFor = row => {
    const item = exact?.get(row.number + '|' + row.sku)
    const posting = wholePosting.get(row.number)
    return item == null && posting == null ? null : ((item ?? 0) + (posting ?? 0)) / 100
  }
  const violationColumns = [
    { label:'Дата нарушения', type:'date', value:r => r.violationDay },
    { label:'Склад', type:'select', value:r => r.warehouse_label },
    { label:'Номер отправления', type:'text', value:r => r.number },
    { label:'Артикул', type:'text', value:r => r.offer },
    { label:'Наименование', type:'text', value:r => r.name },
    { label:'Кол-во', type:'number', value:r => r.qty },
    { label:'Тип нарушения', type:'select', value:r => r.violation },
    { label:'Плановая отгрузка', type:'date', value:r => warehouseDay(r.deadline,r.shift_zone ?? NOVOSIBIRSK), sortValue:r => r.deadline },
    { label:'Фактическая отгрузка', type:'date', value:r => warehouseDay(r.handed_at,r.shift_zone ?? NOVOSIBIRSK), sortValue:r => r.handed_at },
    { label:'Фактический штраф, ₽', type:'number', value:penaltyFor },
    { label:'Причина', type:'text', value:r => r.reason || r.cancel_reason },
    { label:'Комментарий', type:'text', value:r => r.comment },
  ]
  const chargeLabels = { time:'Сбор за время отгрузки', penalty:'Штраф' }
  const chargeColumns = [
    { label:'Дата', type:'date', value:c => c.day },
    { label:'Склад', type:'select', value:c => c.warehouse_label ?? 'По кабинету' },
    { label:'Отправление', type:'text', value:c => c.posting_number },
    { label:'Тип', type:'select', value:c => chargeLabels[c.kind] },
    { label:'Начисление', type:'text', value:c => c.label },
    { label:'Расход, ₽', type:'number', value:c => -c.amount / 100 },
  ]
  return <>
    <div className="page-title"><div><h1>Штрафы</h1><p>График склада, индекс ошибок и начисления Ozon</p></div></div>
    <div className="panel filters-bar">
      <label className="field">Склад<WarehouseSelect warehouses={enabled} value={warehouse} onChange={setWarehouse} includeAll/></label>
      <label className="field">Начало периода<input type="date" value={period.from} onChange={e => setPeriod({ ...period, from:e.target.value })}/></label>
      <label className="field">Конец периода<input type="date" value={period.to} onChange={e => setPeriod({ ...period, to:e.target.value })}/></label>
      {mode === 'real' && <IconButton icon={RefreshCw} disabled={!valid || working} onClick={() => mutate(path, {}, 'Финансовые данные обновлены')}>Загрузить начисления</IconButton>}
    </div>
    {!valid && <Banner>Выберите период до 31 дня включительно. Начисления датированы по московскому времени.</Banner>}
    {error && <Banner tone="danger">{error}</Banner>}
    <Stats stats={stats}/>
    {data?.ratingError && <Banner>{data.ratingError} {data.ratingAt && 'Последнее полученное значение: ' + timeText(data.ratingAt) + '.'}</Banner>}
    {mode === 'real' && data && data.known < data.days && <Banner>Начисления загружены за {data.known} из {data.days} дней периода. Суммы могут измениться после загрузки.</Banner>}
    {data?.undated > 0 && <Banner>У {data.undated} отмен по вине продавца Ozon не передал точную дату. Они показаны отдельно от итогов периода.</Banner>}
    <section className="panel"><div className="section-title"><h2>Нарушения</h2><p>Штраф отображается по позиции или отправлению, если Ozon передал привязку.</p></div>
      <ReportTable rows={data?.rows ?? []} columns={violationColumns} searchLabel="Поиск по нарушениям" filename={`Нарушения — ${period.from} — ${period.to}`}
        empty="Для выбранного периода нет подтверждённых нарушений."
        renderRow={r => <tr key={r.item + ':' + r.violation}>
          <td>{dateText(r.violationDay)}</td><td>{r.warehouse_label}</td><td>{r.number}</td><td>{r.offer}</td>
          <td>{r.name}</td><td>{r.qty}</td><td><span className="badge danger">{r.violation}</span></td>
          <td>{timeText(r.deadline, r.shift_zone ?? NOVOSIBIRSK)}</td><td>{timeText(r.handed_at, r.shift_zone ?? NOVOSIBIRSK)}</td>
          <td><PenaltyAmount item={exact?.get(r.number + '|' + r.sku)} posting={wholePosting.get(r.number)}/></td><td>{r.reason || r.cancel_reason || '—'}</td><td>{r.comment || '—'}</td>
        </tr>}/>
    </section>
    <section className="panel below"><div className="section-title"><h2>Финансовые операции Ozon</h2>
      <p>{warehouse ? 'Начисления без привязки доступны в выборке по всем складам кабинета.' : 'Суммы без привязки остаются на уровне кабинета.'}</p></div>
      <ReportTable rows={data?.charges ?? []} columns={chargeColumns} searchLabel="Поиск по начислениям" filename={`Начисления Ozon — ${period.from} — ${period.to}`}
        empty={data?.known ? 'В загруженных данных нет начислений этих типов.' : 'Начисления за выбранный период ещё не загружены.'}
        renderRow={c => <tr key={c.day + ':' + c.source}><td>{dateText(c.day)}</td><td>{c.warehouse_label ?? 'По кабинету'}</td>
          <td>{c.posting_number ?? '—'}</td><td>{chargeLabels[c.kind]}</td><td>{c.label}</td><td>{rub(-c.amount)}</td></tr>}/>
    </section>
  </>
}

function SettingsPage({ account, warehouses, base, mode, working, mutate }) {
  const demo = mode === 'demo'
  const [form, setForm] = useState({ label:account.label, client:'', key:'', start_day:account.start_day ?? '',
    price_verified:Boolean(account.price_verified) })
  const [chosen, choose] = useState(null)
  const warehouse = warehouses.find(w => w.id === Number(chosen)) ?? warehouses[0]
  const update = (key, value) => setForm(prev => ({ ...prev, [key]:value }))
  return <>
    <div className="page-title"><div><h1>Настройки</h1><p>Кабинеты Ozon, склады и начало учёта</p></div>
      <IconButton icon={DatabaseBackup} disabled={working} onClick={() => mutate(base + '/backup', {}, res => 'Резервная копия: ' + res.file)}>
        Резервная копия SQLite</IconButton></div>
    {demo && <Banner tone="blue">Учебные данные хранятся отдельно. Для подключения кабинета выберите «Рабочие данные» в верхней панели.</Banner>}
    <div className="settings-layout">
      <section className="panel settings"><h2>Кабинет {account.label}</h2>
        <p>Подключение Seller API</p>
        <div className="connection"><span className={'dot ' + (account.connected ? 'green' : '')}/>
          <b>{account.connected ? 'Подключение проверено' : account.hasKey ? 'Ожидает проверки' : 'Ключ не сохранён'}</b>
          {account.checked_at && <span>{timeText(account.checked_at)}</span>}</div>
        <form className="settings-form" onSubmit={e => { e.preventDefault(); mutate(base + '/settings', form, 'Настройки кабинета сохранены', () => update('key','')) }}>
          <label>Название кабинета<input value={form.label} disabled={demo} required onChange={e => update('label',e.target.value)}/></label>
          <label>Client ID<input value={form.client} disabled={demo || account.hasKey} inputMode="numeric"
            autoComplete="off" placeholder={account.hasKey ? 'Закреплён за кабинетом' : 'Идентификатор из Ozon'} onChange={e => update('client',e.target.value)}/></label>
          <label>API Key<input type="password" value={form.key} disabled={demo} autoComplete="new-password"
            placeholder={account.hasKey ? 'Ключ сохранён · введите новый для замены' : 'Ключ Seller API'} onChange={e => update('key',e.target.value)}/></label>
          <label>Дата начала учёта<input type="date" value={form.start_day} disabled={demo} required onChange={e => update('start_day',e.target.value)}/></label>
          <p>Отгрузки до этой даты останутся доступны для начальной сверки.</p>
          <label className="check-label"><input type="checkbox" checked={form.price_verified} disabled={demo || !account.last_sync}
            onChange={e => update('price_verified',e.target.checked)}/> Сверил цену покупателя с карточками отправлений Ozon</label>
          <div className="row-actions"><button className="button primary" disabled={demo || working || Boolean(account.busy)}>Сохранить</button>
            <button type="button" className="button" disabled={demo || !account.hasKey || working || Boolean(account.busy)}
              onClick={() => mutate(base + '/check', {}, 'Подключение проверено, склады загружены')}>Проверить подключение</button></div>
        </form></section>
      <section className="panel settings"><h2>Склады и график</h2>
        <p>Правила действуют с выбранной даты. Завершённые смены сохраняют первоначальный срок.</p>
        {warehouse ? <><WarehouseSelect warehouses={warehouses} value={warehouse.id} onChange={choose}/>
          <WarehouseForm key={warehouse.id} warehouse={warehouse} account={account} base={base} working={working} mutate={mutate}/></>
          : <Empty>Склады появятся после проверки подключения.</Empty>}
      </section>
    </div>
  </>
}

const weekdayNames = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс']
const zoneChoices = [
  ['Europe/Kaliningrad','Калининград'], ['Europe/Moscow','Москва'],
  ['Europe/Samara','Самара'], ['Asia/Yekaterinburg','Екатеринбург'], ['Asia/Omsk','Омск'],
  ['Asia/Novosibirsk','Новосибирск'], ['Asia/Irkutsk','Иркутск'], ['Asia/Yakutsk','Якутск'],
  ['Asia/Vladivostok','Хабаровск / Владивосток'], ['Asia/Magadan','Магадан'], ['Asia/Kamchatka','Камчатка'],
]
function warehouseZoneDefault(label) {
  if (/хабаров|владивосток/i.test(label)) return 'Asia/Vladivostok'
  if (/видное|москв|казан/i.test(label)) return 'Europe/Moscow'
  if (/новосибир/i.test(label)) return 'Asia/Novosibirsk'
  return ''
}

function WarehouseForm({ warehouse, account, base, working, mutate }) {
  const latest = warehouse.schedules.at(-1)
  const khabarovsk = account.id === 'defly' && /хабаров/i.test(warehouse.label)
  const initialZone = latest?.zone ?? warehouseZoneDefault(warehouse.label)
  const [customZone, setCustomZone] = useState(Boolean(initialZone && !zoneChoices.some(([id]) => id === initialZone)))
  const [enabled, setEnabled] = useState(Boolean(warehouse.enabled))
  const [rule, setRule] = useState({
    effective: latest ? offsetDay(warehouse.today, 1) : offsetDay(warehouse.today, -30),
    zone: initialZone,
    dispatchDelay: latest?.dispatchDelay ?? 0,
    cutoff: latest?.cutoff ?? (khabarovsk ? '08:00' : ''),
    deadline: latest?.deadline ?? (khabarovsk ? '12:00' : ''),
    weekdays: latest?.weekdays ?? [], exceptions: latest?.exceptions ?? {},
  })
  const [exceptionDay, setExceptionDay] = useState('')
  const [exceptionClosed, setExceptionClosed] = useState(true)
  const [exceptionCutoff, setExceptionCutoff] = useState('')
  const [exceptionDeadline, setExceptionDeadline] = useState('')
  const set = (key,value) => setRule(prev => ({ ...prev, [key]:value }))
  const path = base + '/warehouse?warehouse=' + warehouse.id
  function addException() {
    if (!exceptionDay || (!exceptionClosed && (!exceptionCutoff || !exceptionDeadline))) return
    set('exceptions', { ...rule.exceptions, [exceptionDay]:exceptionClosed ? false : {
      cutoff:exceptionCutoff, deadline:exceptionDeadline,
    } })
    setExceptionDay('')
  }
  return <div className="warehouse-settings">
    <div className="monitor"><label className="check-label"><input type="checkbox" checked={enabled}
      onChange={e => setEnabled(e.target.checked)}/> Включить в мониторинг</label>
      <button className="button small" disabled={working || Boolean(warehouse.enabled) === enabled} onClick={() =>
        mutate(path, { enabled }, 'Мониторинг обновлён')}>Сохранить мониторинг</button></div>
    {warehouse.schedules.length > 0 && <details className="audit"><summary>Версии графика · {warehouse.schedules.length}</summary>
      {warehouse.schedules.map(v => <p key={v.effective}>{dateText(v.effective)} · {v.zone} · {v.cutoff}–{v.deadline}<br/>
        {v.weekdays.map(d => weekdayNames[d-1]).join(', ')} · {v.dispatchDelay ? 'Отгрузка на следующий рабочий день' : 'Отгрузка в день приёма'}</p>)}</details>}
    <form className="settings-form" onSubmit={e => { e.preventDefault(); mutate(path, { enabled, rule }, 'График сохранён') }}>
      <div className="form-grid">
        <label>Часовой пояс<select required value={customZone ? 'custom' : rule.zone} onChange={event => {
          const value = event.target.value
          setCustomZone(value === 'custom')
          set('zone',value === 'custom' ? '' : value)
        }}>
          <option value="">Выберите часовой пояс</option>
          {zoneChoices.map(([id,label]) => <option key={id} value={id}>{label} ({timeOffset(Date.now(),id)})</option>)}
          <option value="custom">Другой часовой пояс</option>
        </select></label>
        <label>Дата начала действия<input required type="date" value={rule.effective} onChange={e => set('effective',e.target.value)}/></label>
        {customZone && <label>Часовой пояс IANA<input required value={rule.zone} placeholder="Europe/Moscow" onChange={e => set('zone',e.target.value)}/></label>}
        <label>День отгрузки<select value={rule.dispatchDelay} onChange={event => set('dispatchDelay',Number(event.target.value))}>
          <option value={0}>В день приёма</option>
          <option value={1}>На следующий рабочий день</option>
        </select></label>
        <label>Окончание приёма<input required type="time" value={rule.cutoff} onChange={e => set('cutoff',e.target.value)}/></label>
        <label>Крайнее время отгрузки<input required type="time" value={rule.deadline} onChange={e => set('deadline',e.target.value)}/></label>
      </div>
      {rule.dispatchDelay === 1 && <p>Заказы, принятые до окончания приёма, планируются на следующий рабочий день. Выходные и праздники пропускаются.</p>}
      <label id="warehouse-weekdays-label">Рабочие дни</label>
      <div className="weekdays" role="group" aria-labelledby="warehouse-weekdays-label"
        aria-describedby={!rule.weekdays.length ? 'warehouse-weekdays-hint' : undefined}>{weekdayNames.map((day,i) => <button key={day} type="button"
        aria-pressed={rule.weekdays.includes(i+1)} className={rule.weekdays.includes(i+1) ? 'active' : ''} onClick={() => set('weekdays',
          rule.weekdays.includes(i+1) ? rule.weekdays.filter(x => x !== i+1) : [...rule.weekdays,i+1].sort())}>{day}</button>)}</div>
      {!rule.weekdays.length && <p id="warehouse-weekdays-hint" role="status">
        Выберите хотя бы один рабочий день, чтобы сохранить график.
      </p>}
      <div className="exceptions"><b>Праздники и исключения</b>
        {Object.entries(rule.exceptions).sort().map(([day, value]) => <div className="exception" key={day}><span>{dateText(day)} · {value ? value.cutoff + '–' + value.deadline : 'Выходной'}</span>
          <button type="button" className="icon-only" aria-label={'Удалить исключение ' + day} onClick={() =>
            set('exceptions', Object.fromEntries(Object.entries(rule.exceptions).filter(([x]) => x !== day)))}><X size={15}/></button></div>)}
        <div className="exception-add"><input type="date" aria-label="Дата исключения" value={exceptionDay} onChange={e => setExceptionDay(e.target.value)}/>
          <select aria-label="Тип исключения" value={exceptionClosed ? 'closed' : 'work'} onChange={e => setExceptionClosed(e.target.value === 'closed')}>
            <option value="closed">Выходной</option><option value="work">Особые часы</option></select>
          {!exceptionClosed && <><input type="time" aria-label="Приём в особый день" value={exceptionCutoff} onChange={e => setExceptionCutoff(e.target.value)}/>
            <input type="time" aria-label="Отгрузка в особый день" value={exceptionDeadline} onChange={e => setExceptionDeadline(e.target.value)}/></>}
          <button type="button" className="button small" disabled={!exceptionDay} onClick={addException}>Добавить</button></div>
      </div>
      <button className="button primary" disabled={working || !rule.weekdays.length}>Сохранить график</button>
    </form>
  </div>
}

createRoot(document.getElementById('root')).render(<App/>)
