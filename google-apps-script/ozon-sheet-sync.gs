/**
 * Сбор данных Ozon в Google Таблицу — обход блокировки сети на Render.
 *
 * Как устроено:
 *  - Этот скрипт живёт ВНУТРИ Google Таблицы (Расширения -> Apps Script)
 *    и ходит в Ozon с серверов Google, а не с Render. Ozon блокирует именно
 *    выход Render (см. /api/netcheck) — Google он не блокирует.
 *  - Скрипт кладёт результат во вкладки этой же таблицы (Catalog, Analytics,
 *    Stocks, Campaigns, Stats).
 *  - Backend на Render читает эти вкладки как обычный CSV по ссылке (см.
 *    backend/src/collectors/ads/sheetSync.js и jobs.js). Это ОСНОВНОЙ путь
 *    данных Ozon: сам Render в Ozon не ходит.
 *
 * Настройка (один раз):
 *  1. Создать новую Google Таблицу, Расширения -> Apps Script, вставить сюда
 *     весь этот файл (замените содержимое Code.gs).
 *  2. Настройки проекта (шестерёнка слева) -> Свойства скрипта -> добавить
 *     строки (для каждого кабинета, который нужно собирать):
 *       LICIO_SELLER_CLIENT_ID, LICIO_SELLER_API_KEY,
 *       LICIO_PERF_CLIENT_ID,   LICIO_PERF_SECRET,
 *       DEFLY_SELLER_CLIENT_ID, DEFLY_SELLER_API_KEY,
 *       DEFLY_PERF_CLIENT_ID,   DEFLY_PERF_SECRET,
 *       CABINETS = licio,defly   (список через запятую — какие кабинеты собирать)
 *     Значения — те же ключи Ozon, что уже используются на Render (Seller
 *     API Client-Id/Api-Key и Performance API Client-Id/Client-Secret).
 *     Ключи храните только здесь, в Свойствах скрипта — никогда не вставляйте
 *     их в чат.
 *  3. Выполнить функцию setupTriggers (из выпадающего списка функций вверху,
 *     кнопка "Выполнить") — она поставит расписание: заказы для уведомлений
 *     каждые 10 минут, свежие данные каждые 30 минут, отчёт «оплата за заказ»
 *     каждые 3 часа и раз в сутки докачку истории + каталог.
 *     После обновления этого файла setupTriggers нужно выполнить ещё раз.
 *     При первом запуске Google спросит разрешения — это нормально,
 *     разрешите (скрипт же ваш собственный).
 *  4. Таблицу -> кнопка "Настройки доступа" (Share) -> "Общий доступ" ->
 *     "Все, у кого есть ссылка" -> роль "Читатель". Это нужно, чтобы Render
 *     мог прочитать вкладки как CSV по прямой ссылке без пароля/OAuth.
 *     Ссылка не публикуется нигде и не ищется в Google — доступ только по
 *     ней, но учтите: любой, кто её получит, сможет посмотреть цифры.
 *  5. Скопировать ID таблицы из адресной строки браузера
 *     (https://docs.google.com/spreadsheets/d/ЭТОТ_ID/edit) и передать его
 *     в переменную окружения ADS_SHEET_ID на Render.
 *  6. Для проверки — выполнить функцию syncRecent вручную один раз, открыть
 *     "Журнал выполнения" и вкладки таблицы: там должны появиться строки.
 */

const SHEET_NAMES = {
  catalog: 'Catalog',
  analytics: 'Analytics',
  analyticsHist: 'AnalyticsHistory',
  stocks: 'Stocks',
  campaigns: 'Campaigns',
  stats: 'Stats',
  campaignSkus: 'CampaignSkus',
  orders: 'Orders',
  skuStats: 'SkuStats',
  cpoProducts: 'CpoProducts',
  cpcBids: 'CpcBids',
  cpoOrders: 'CpoOrders',
  geo: 'GeoOrders',
  stocksWh: 'StocksWh',
  queries: 'Queries',
  monthly: 'AnalyticsMonthly',
  buyout: 'Buyout',
  prices: 'Prices',
  finance: 'Finance',
};

// Заказы (FBO+FBS) за последние 2 дня — для Telegram-уведомлений о новых
// заказах по отслеживаемым артикулам (вкладка «Уведомления» в сервисе).
const ORDERS_HEADERS = ['cabinet', 'posting_number', 'sku', 'offer_id', 'name', 'price', 'quantity', 'status', 'warehouse', 'created_at', 'scheme'];
const ORDERS_KEEP_DAYS = 3;
// Статистика «оплаты за клик» по каждому товару и дню — точный расход по
// артикулу даже в кампаниях на несколько товаров, плюс рекламная воронка.
const SKU_STATS_HEADERS = ['cabinet', 'date', 'campaign_id', 'sku', 'views', 'clicks', 'to_cart', 'orders', 'sales', 'expense', 'avg_cpc'];
// «Оплата за заказ»: включена ли на товаре и какая ставка (снимок).
const CPO_PRODUCTS_HEADERS = ['cabinet', 'sku', 'offer_id', 'enabled', 'available', 'bid_pct', 'bid_rub', 'previous_bid', 'checked_at'];
// Ставки за клик по товарам кампаний (снимок) — по изменениям сервис сам
// пишет записи «ставка изменилась» в журнал.
const CPC_BIDS_HEADERS = ['cabinet', 'campaign_id', 'sku', 'bid', 'checked_at'];
// Отчёт по заказам «оплаты за заказ»: строка = заказ, с датой, SKU и списанной суммой.
// date — день СПИСАНИЯ (Ozon списывает «оплату за заказ» в момент выкупа),
// order_date — день самого ЗАКАЗА (по номеру отправления из списка заказов).
// kind: '' — «Оплата за заказ: выбранные товары» (продвижение в поиске), 'all' — «Оплата за заказ — все товары».
const CPO_ORDERS_HEADERS = ['cabinet', 'date', 'order_id', 'sku', 'promoted_sku', 'offer_id', 'quantity', 'cost', 'expense', 'order_date', 'order_number', 'kind'];

// model_id — объединённая карточка Ozon (склейка), model_count — сколько товаров в ней.
const CATALOG_HEADERS = ['cabinet', 'offer_id', 'sku', 'product_name', 'model_id', 'model_count', 'created_at', 'archived'];
const ANALYTICS_HEADERS = ['cabinet', 'date', 'sku', 'hits_view', 'hits_view_search', 'hits_view_pdp', 'hits_tocart', 'orders_item', 'revenue', 'position_category'];
const STOCKS_HEADERS = ['cabinet', 'product_id', 'offer_id', 'fbo_present', 'fbo_reserved', 'fbs_present', 'fbs_reserved'];
// Поисковые запросы по товарам (позиция, частота) — по дням.
const QUERIES_HEADERS = ['cabinet', 'date', 'sku', 'query', 'position', 'searches', 'views', 'clicks', 'orders', 'revenue', 'conversion'];
// Продажи по месяцам за 2 года — для сезонности.
const MONTHLY_HEADERS = ['cabinet', 'month', 'sku', 'revenue', 'orders'];
// Остатки FBO по складам и кластерам (для вкладки «Остатки» и поставок).
const STOCKS_WH_HEADERS = ['cabinet', 'sku', 'offer_id', 'cluster', 'warehouse', 'available', 'transit', 'reserved', 'ads', 'idc', 'checked_at'];
const CAMPAIGNS_HEADERS = ['cabinet', 'campaign_id', 'title', 'state', 'adv_object_type', 'payment_type', 'autopilot_strategy', 'placement', 'expense_strategy', 'daily_budget', 'weekly_budget', 'budget', 'extra'];
// Товары МУЛЬТИТОВАРНЫХ кампаний ("Оплата за заказ: выбранные товары" и
// подобные, где одна РК продвигает сразу пачку SKU, а не один артикул) —
// см. backend/postgres/init.sql (ad_campaign_skus) и sheetSync.js. checked_at
// нужен, чтобы не дёргать /v2/products по одной и той же кампании каждые
// 15 минут — список товаров кампании меняется редко. sku=0 — служебная
// отметка "проверили, но Ozon не отдал товары" (чтобы не ходить повторно
// слишком часто даже для пустого результата).
const CAMPAIGN_SKUS_HEADERS = ['cabinet', 'campaign_id', 'sku', 'checked_at'];
const CAMPAIGN_SKUS_RECHECK_HOURS = 20;
const STATS_HEADERS = ['cabinet', 'date', 'campaign_id', 'views', 'clicks', 'ctr', 'avg_bid', 'orders', 'orders_money', 'spend'];

// "Свежее" окно собираем часто (раз в 15 минут) — быстро, мало запросов.
const ANALYTICS_WINDOW_DAYS_RECENT = 4;
const STATS_WINDOW_DAYS_RECENT = 4;
// "Полное" окно — раз в сутки, подольше, чтобы Ozon успел задним числом
// доправить заказы/выручку. Не 60 дней, как на Render: Apps Script обрывает
// выполнение через 6 минут, а аналитика товаров пагинируется (~1000 строк
// за раз) — 14 дней безопасно укладываются по времени для 1-2 кабинетов.
const ANALYTICS_WINDOW_DAYS_FULL = 14;
const STATS_WINDOW_DAYS_FULL = 30;
// Сколько дней истории держим во вкладках Analytics/Stats, чтобы таблица не
// росла бесконечно (более старые данные на Render и так уже есть).
const RETENTION_DAYS = 45;
// География заказов: день × артикул × регион × город (по дню заказа, МСК).
// qty/revenue — без отменённых, cancelled — отменённые штуки.
// География: день заказа × артикул × кластер доставки Ozon (financial_data.cluster_to —
// он есть у всех заказов; регион и город Ozon отдаёт не всегда, поэтому их не берём).
// qty/revenue — без отменённых, cancelled — отменённые штуки.
const GEO_HEADERS = ['cabinet', 'date', 'offer_id', 'sku', 'cluster', 'qty', 'revenue', 'cancelled'];
// Выкуп: день заказа × артикул — заказано, доставлено (выкуплено), отменено, ещё в пути.
// Цены, комиссии и тарифы логистики по товару (для юнит-экономики).
const PRICES_HEADERS = ['cabinet', 'offer_id', 'product_id', 'price', 'seller_price', 'acquiring', 'pct_fbo', 'pct_fbs',
  'fbo_deliv', 'fbo_direct_max', 'fbo_return', 'fbs_deliv', 'fbs_direct_max', 'fbs_return', 'checked_at', 'volume_weight'];
// Финансы: день операции × SKU × статья (продажа, комиссия, каждая услуга
// Ozon отдельно), сумма и штуки. Операции без товара (хранение и т.п.) — sku пустой.
const FINANCE_HEADERS = ['cabinet', 'date', 'sku', 'name', 'amount', 'qty'];
const BUYOUT_HEADERS = ['cabinet', 'date', 'offer_id', 'sku', 'ordered', 'delivered', 'cancelled', 'in_progress', 'ordered_fbs'];

function getCabinets_() {
  const p = PropertiesService.getScriptProperties().getProperties();
  const ids = (p.CABINETS || 'licio,defly').split(',').map(s => s.trim()).filter(Boolean);
  return ids.map(id => {
    const up = id.toUpperCase();
    return {
      id: id,
      sellerClientId: p[up + '_SELLER_CLIENT_ID'] || '',
      sellerApiKey: p[up + '_SELLER_API_KEY'] || '',
      perfClientId: p[up + '_PERF_CLIENT_ID'] || '',
      perfSecret: p[up + '_PERF_SECRET'] || '',
    };
  }).filter(function (c) {
    return (c.sellerClientId && c.sellerApiKey) || (c.perfClientId && c.perfSecret);
  });
}

function mskDate_(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 86400000);
  return Utilities.formatDate(d, 'GMT+3', 'yyyy-MM-dd');
}

function sellerHeaders_(cab) {
  if (!cab.sellerClientId || !cab.sellerApiKey) return null;
  return { 'Client-Id': cab.sellerClientId, 'Api-Key': cab.sellerApiKey };
}

const perfTokenCache_ = {};
function perfHeaders_(cab) {
  if (!cab.perfClientId || !cab.perfSecret) return null;
  const cached = perfTokenCache_[cab.id];
  if (cached && cached.until > Date.now()) return { Authorization: 'Bearer ' + cached.token };
  const resp = UrlFetchApp.fetch('https://api-performance.ozon.ru/api/client/token', {
    method: 'post',
    muteHttpExceptions: true,
    contentType: 'application/json',
    payload: JSON.stringify({ client_id: cab.perfClientId, client_secret: cab.perfSecret, grant_type: 'client_credentials' }),
  });
  const data = JSON.parse(resp.getContentText() || '{}');
  if (!data.access_token) {
    throw new Error('Performance API: нет токена (код ' + resp.getResponseCode() + ') ' + resp.getContentText().slice(0, 200));
  }
  perfTokenCache_[cab.id] = { token: data.access_token, until: Date.now() + 25 * 60 * 1000 };
  return { Authorization: 'Bearer ' + data.access_token };
}

// Повтор при временных сбоях (429/5xx), как в ozonHttp.js на Render, но
// короче — Apps Script даёт всего 6 минут на весь прогон.
function fetchJson_(url, options, label) {
  const attempts = 5;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const resp = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, options));
      const code = resp.getResponseCode();
      if (code === 429 || (code >= 500 && code < 600)) throw new Error('HTTP ' + code);
      if (code >= 400) {
        const err = new Error(label + ': HTTP ' + code + ' ' + resp.getContentText().slice(0, 300));
        err.permanent = true;
        throw err;
      }
      return JSON.parse(resp.getContentText() || '{}');
    } catch (e) {
      lastErr = e;
      if (e.permanent || i === attempts - 1) break;
      // 429 (слишком часто) — ждём дольше: 3, 6, 12, 24 с.
      Utilities.sleep(/429/.test(String(e.message)) ? 5000 * Math.pow(2, i) : 1200 * (i + 1)); // 429: 5, 10, 20, 40 с
    }
  }
  throw new Error(label + ': ' + (lastErr && lastErr.message));
}

function parseRuNumber_(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return isNaN(n) ? 0 : n;
}

// ---------- Каталог ----------
function collectCatalog_(cab, out) {
  const headers = sellerHeaders_(cab);
  if (!headers) return;
  const offerIds = [];
  let lastId = '';
  for (let guard = 0; guard < 60; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v3/product/list', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ filter: { visibility: 'ALL' }, last_id: lastId, limit: 1000 }),
    }, 'Каталог: список');
    const items = (data.result && data.result.items) || [];
    items.forEach(function (it) { if (it.offer_id) offerIds.push(it.offer_id); });
    lastId = (data.result && data.result.last_id) || '';
    if (!lastId || !items.length) break;
    Utilities.sleep(250);
  }
  for (let i = 0; i < offerIds.length; i += 500) {
    const chunk = offerIds.slice(i, i + 500);
    const data = fetchJson_('https://api-seller.ozon.ru/v3/product/info/list', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ offer_id: chunk }),
    }, 'Каталог: инфо');
    (data.items || []).forEach(function (item) {
      const sku = item.sku || item.fbo_sku || item.fbs_sku || '';
      const mi = item.model_info || {};
      out.push([cab.id, item.offer_id, sku, String(item.name || '').slice(0, 500), mi.model_id ? String(mi.model_id) : '', mi.count || '',
        String(item.created_at || '').slice(0, 10), item.is_archived || item.is_autoarchived ? 'true' : '']);
    });
    Utilities.sleep(250);
  }
}

// ---------- Аналитика товаров ----------
const ANALYTICS_METRICS_ = ['hits_view', 'hits_view_search', 'hits_view_pdp', 'hits_tocart', 'ordered_units', 'revenue', 'position_category'];
// Без подписки Premium Ozon (с 23.07.2026) отдаёт по товарам и дням только
// заказанные штуки и выручку (ordered_units, revenue) — остальные метрики
// молча выкидывает из ответа, и числа «съезжают» по колонкам. Такой кабинет
// отмечаем (свойство NOPREM_<ID>) и дальше спрашиваем только эти две
// метрики; лимит без Premium — 1 запрос в минуту, поэтому между страницами ждём.
const ANALYTICS_FREE_METRICS_ = ['ordered_units', 'revenue'];
const ANALYTICS_PREMIUM_CABINETS_ = ['alex', 'fullgas'];
function noPremium_(cab, set) {
  const props = PropertiesService.getScriptProperties(), k = 'NOPREM_' + cab.id.toUpperCase();
  if (!ANALYTICS_PREMIUM_CABINETS_.includes(cab.id)) {
    if (set) props.setProperty(k, '1');
    return props.getProperty(k) === '1';
  }
  if (set) props.setProperty(k, String(Date.now()));
  // Старый постоянный флаг после установки новой версии проверяем сразу.
  return Date.now() - Number(props.getProperty(k) || 0) < 86400000;
}
function collectAnalyticsWindow_(cab, from, to, out, deadline, info) {
  const headers = sellerHeaders_(cab);
  if (!headers) return 0;
  let free = !info?.premiumOnly && noPremium_(cab);
  let offset = 0, n = 0, retried429 = false;
  if (info) info.complete = false;
  for (let guard = 0; guard < 60; guard++) {
    if (deadline && Date.now() > deadline) { Logger.log('Аналитика ' + cab.id + ': не успел все страницы — остальное в следующий раз'); return n; }
    const metrics = free ? ANALYTICS_FREE_METRICS_ : ANALYTICS_METRICS_;
    let data;
    try {
      data = fetchJson_('https://api-seller.ozon.ru/v1/analytics/data', {
        method: 'post', contentType: 'application/json', headers: headers,
        payload: JSON.stringify({ date_from: from, date_to: to, metrics: metrics, dimension: ['sku', 'day'], limit: 1000, offset: offset }),
      }, 'Аналитика ' + from + '..' + to);
    } catch (e) {
      // Лимит «раз в минуту» — подождём и повторим страницу один раз; если Ozon
      // снова отказал — значит, лимит на сегодня/час выбран: не крутимся вхолостую.
      if (free && /429/.test(e.message) && !retried429) { retried429 = true; Utilities.sleep(61000); continue; }
      if (/429/.test(e.message) && info) { info.rateLimited = true; Logger.log('Аналитика ' + cab.id + ': Ozon ограничил запросы (429) — попробую позже'); return n; }
      throw e;
    }
    const rows = (data.result && data.result.data) || [];
    // Ответ без премиум-метрик (их Ozon выкинул) — переключаемся на бесплатные.
    if (!free && rows.some(function (r) { return (r.metrics || []).length < metrics.length; })) {
      noPremium_(cab, true);
      if (info?.premiumOnly) throw new Error('Ozon вернул аналитику без воронки для ' + cab.id);
      free = true;
      Logger.log('Аналитика ' + cab.id + ': без Premium — беру только заказы и выручку');
      continue;
    }
    rows.forEach(function (r) {
      const dims = r.dimensions || [];
      const sku = dims[0] && dims[0].id, date = dims[1] && dims[1].id;
      if (!sku || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return;
      const m = (r.metrics || []).map(function (v) { return Number(v) || 0; });
      if (free) out.push([cab.id, date, sku, '', '', '', '', m[0], m[1], '']);
      else out.push([cab.id, date, sku, m[0], m[1], m[2], m[3], m[4], m[5], m[6] || '']);
      n++;
    });
    if (rows.length < 1000) { if (info) info.complete = true; break; }
    offset += 1000;
    if (free && deadline && Date.now() + 61000 > deadline) { Logger.log('Аналитика ' + cab.id + ': не успел все страницы — остальное в следующий раз'); return n; }
    Utilities.sleep(free ? 61000 : 350);
  }
  return n;
}

// История заказов по товарам и дням за 90 дней — для нового магазина (на
// сервере история копится сама, во вкладке её держим 45 дней). Запускать
// вручную; если не успеет за раз — продолжит сам через минуту.
function syncAnalyticsHistory() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (/^(T_)?syncAnalyticsHistory$/.test(t.getHandlerFunction())) ScriptApp.deleteTrigger(t); });
  const props = PropertiesService.getScriptProperties();
  const DAYS = Math.min(90, Math.max(8, Number(props.getProperty('HIST_DAYS')) || 60)); // свойство HIST_DAYS, по умолчанию 60 дней
  const prog = JSON.parse(props.getProperty('AN_HIST') || '{}'); // кабинет -> сколько дней назад уже собрано
  const started = Date.now(), deadline = started + 4 * 60000;
  const rows = [];
  let left = false, limited = false;
  getCabinets_().forEach(function (cab) {
    if (left || !sellerHeaders_(cab)) return;
    const free = noPremium_(cab), step = free ? 4 : 15; // без Premium: ~4 дня = одна страница (1 запрос в минуту)
    let done = prog[cab.id] || 0;
    while (done < DAYS) {
      if (Date.now() > deadline - (free ? 65000 : 20000)) { left = true; break; }
      const from = mskDate_(Math.min(DAYS, done + step) - 1), to = mskDate_(done);
      const info = {};
      try { Logger.log('История ' + cab.id + ' ' + from + '..' + to + ': строк ' + collectAnalyticsWindow_(cab, from, to, rows, deadline, info)); }
      catch (e) { Logger.log('История ' + cab.id + ': ' + e.message); left = true; break; }
      if (info.rateLimited) { left = true; limited = true; break; }
      if (!info.complete) { left = true; break; } // кусок не докачан — повторим его в следующий раз
      done = Math.min(DAYS, done + step);
      prog[cab.id] = done;
      if (free && done < DAYS && Date.now() + 61000 < deadline) Utilities.sleep(61000);
    }
  });
  // В отдельную вкладку: Analytics обрезается до 45 дней при каждом обновлении.
  if (rows.length) mergeIntoSheet_(SHEET_NAMES.analyticsHist, ANALYTICS_HEADERS, rows, [0, 1, 2]);
  if (left) {
    props.setProperty('AN_HIST', JSON.stringify(prog));
    // Ozon ограничил запросы — пауза 3 часа, а не перезапуск через минуту.
    ScriptApp.newTrigger('T_syncAnalyticsHistory').timeBased().after((limited ? 180 : 1) * 60 * 1000).create();
    Logger.log('syncAnalyticsHistory: записал ' + rows.length + ' строк, собрано дней: ' + JSON.stringify(prog) + ' из ' + DAYS + (limited ? ' — Ozon ограничил запросы, продолжу через 3 часа' : ' — продолжу через минуту'));
  } else {
    props.deleteProperty('AN_HIST');
    Logger.log('syncAnalyticsHistory: готово (' + DAYS + ' дн), строк ' + rows.length);
  }
}

// Разовый догон для Alex/Fullgas из настроенных кабинетов этого проекта.
// Сохраняет только полностью полученные окна и продолжает с той же даты.
function syncPremiumAnalyticsHistory90d() {
  const props = PropertiesService.getScriptProperties();
  const key = 'AN_PREMIUM_90D';
  const handler = 'T_syncPremiumAnalyticsHistory90d';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === handler) ScriptApp.deleteTrigger(t);
    });
    const cabinets = getCabinets_().filter(function (cab) {
      return ANALYTICS_PREMIUM_CABINETS_.includes(cab.id) && sellerHeaders_(cab);
    });
    if (!cabinets.length) throw new Error('В проекте нет настроенного Seller API кабинета Alex или Fullgas');
    const progress = JSON.parse(props.getProperty(key) || '{}');
    progress.anchor = progress.anchor || mskDate_(0);
    progress.days = progress.days || {};
    const dateAt = function (i) {
      return new Date(Date.parse(progress.anchor + 'T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
    };
    const deadline = Date.now() + 4 * 60000;
    const rows = [];
    let delay = 0, error;
    for (const cab of cabinets) {
      let done = progress.days[cab.id] || 0;
      while (done < 90) {
        if (Date.now() > deadline - 30000) { delay = 5; break; }
        const end = Math.min(90, done + 7);
        const batch = [], info = {premiumOnly: true};
        try { collectAnalyticsWindow_(cab, dateAt(end - 1), dateAt(done), batch, deadline, info); }
        catch (e) { error = e; break; }
        if (!info.complete) { delay = info.rateLimited ? 180 : 5; break; }
        for (const row of batch) rows.push(row);
        progress.days[cab.id] = done = end;
        if (batch.length) props.deleteProperty('NOPREM_' + cab.id.toUpperCase());
      }
      if (delay || error) break;
    }
    if (rows.length) mergeIntoSheet_(SHEET_NAMES.analyticsHist, ANALYTICS_HEADERS, rows, [0, 1, 2]);
    if (delay || error) props.setProperty(key, JSON.stringify(progress));
    else props.deleteProperty(key);
    if (delay) ScriptApp.newTrigger(handler).timeBased().after(delay * 60000).create();
    Logger.log('История Alex/Fullgas: ' + JSON.stringify(progress.days) + ' из 90 дней, записано строк: ' + rows.length);
    if (error) throw error;
  } finally { lock.releaseLock(); }
}
function T_syncPremiumAnalyticsHistory90d() { return timed_('syncPremiumAnalyticsHistory90d', syncPremiumAnalyticsHistory90d); }

// Список отправлений FBO. /v2/posting/fbo/list для новых ключей Ozon отключил
// («obsolete method») — тогда /v3/posting/fbo/list (листание по cursor).
// onPosting(p) вызывается для каждого отправления.
function eachFboPosting_(cab, since, to, withObj, onPosting) {
  const headers = sellerHeaders_(cab);
  if (!headers) return;
  const props = PropertiesService.getScriptProperties(), k = 'FBO_V3_' + cab.id.toUpperCase();
  if (props.getProperty(k) !== '1') {
    try {
      let offset = 0;
      for (let guard = 0; guard < 60; guard++) {
        const data = fetchJson_('https://api-seller.ozon.ru/v2/posting/fbo/list', {
          method: 'post', contentType: 'application/json', headers: headers,
          payload: JSON.stringify({ dir: 'ASC', filter: { since: since, to: to, status: '' }, limit: 1000, offset: offset, with: withObj }),
        }, 'Отправления FBO');
        let postings = data.result && data.result.postings;
        if (!Array.isArray(postings) && Array.isArray(data.result)) postings = data.result;
        postings = postings || [];
        postings.forEach(onPosting);
        if (postings.length < 1000) return;
        offset += 1000;
        Utilities.sleep(300);
      }
      return;
    } catch (e) {
      if (!/obsolete/i.test(e.message)) throw e;
      props.setProperty(k, '1');
      Logger.log('FBO ' + cab.id + ': старый метод отключён — перехожу на v3');
    }
  }
  eachPostingCursor_(headers, 'https://api-seller.ozon.ru/v3/posting/fbo/list', since, to, withObj, onPosting, 'Отправления FBO v3');
}

// Новые методы списка отправлений (FBO v3, FBS v4): листание по cursor, до 100 за раз.
// Ответ разбираем «по форме»: отправления — result.postings / postings / result[],
// курсор — result.cursor / cursor / last_id, признак продолжения — has_next.
function eachPostingCursor_(headers, url, since, to, withObj, onPosting, label) {
  let cursor = '', total = 0;
  for (let guard = 0; guard < 300; guard++) {
    const body = { filter: { since: since, to: to }, limit: 100, with: withObj || {} };
    if (cursor) body.cursor = cursor;
    const data = fetchJson_(url, { method: 'post', contentType: 'application/json', headers: headers, payload: JSON.stringify(body) }, label);
    const res = data.result && !Array.isArray(data.result) ? data.result : data;
    const postings = (Array.isArray(data.result) ? data.result : res.postings || data.postings) || [];
    postings.forEach(onPosting);
    total += postings.length;
    const next = res.cursor || data.cursor || res.last_id || data.last_id || '';
    const more = res.has_next !== undefined ? res.has_next : data.has_next !== undefined ? data.has_next : postings.length === 100;
    if (!more || !next || !postings.length || next === cursor) break;
    cursor = next;
    Utilities.sleep(250);
  }
  return total;
}

// Список отправлений FBS: /v3/posting/fbs/list Ozon отключил (31.08.2026) — тогда /v4 (cursor).
function eachFbsPosting_(cab, since, to, withObj, onPosting) {
  const headers = sellerHeaders_(cab);
  if (!headers) return;
  const props = PropertiesService.getScriptProperties(), k = 'FBS_V4_' + cab.id.toUpperCase();
  if (props.getProperty(k) !== '1') {
    try {
      let offset = 0;
      for (let guard = 0; guard < 60; guard++) {
        const data = fetchJson_('https://api-seller.ozon.ru/v3/posting/fbs/list', {
          method: 'post', contentType: 'application/json', headers: headers,
          payload: JSON.stringify({ dir: 'ASC', filter: { since: since, to: to, status: '' }, limit: 1000, offset: offset, with: withObj }),
        }, 'Отправления FBS');
        let postings = data.result && data.result.postings;
        if (!Array.isArray(postings) && Array.isArray(data.result)) postings = data.result;
        postings = postings || [];
        postings.forEach(onPosting);
        if (postings.length < 1000) return;
        offset += 1000;
        Utilities.sleep(300);
      }
      return;
    } catch (e) {
      if (!/obsolete/i.test(e.message)) throw e;
      props.setProperty(k, '1');
      Logger.log('FBS ' + cab.id + ': старый метод отключён — перехожу на v4');
    }
  }
  eachPostingCursor_(headers, 'https://api-seller.ozon.ru/v4/posting/fbs/list', since, to, withObj, onPosting, 'Отправления FBS v4');
}

// Проверка списков отправлений (запустить вручную, прислать журнал): что отдают FBO v3 и FBS v4.
function probeOrders() {
  getCabinets_().forEach(function (cab) {
    const h = sellerHeaders_(cab);
    if (!h) return;
    const since = new Date(Date.now() - 6 * 3600000).toISOString(), now = new Date().toISOString();
    [['FBO v2', 'https://api-seller.ozon.ru/v2/posting/fbo/list', { dir: 'ASC', filter: { since: since, to: now, status: '' }, limit: 5, offset: 0 }],
     ['FBO v3', 'https://api-seller.ozon.ru/v3/posting/fbo/list', { filter: { since: since, to: now }, limit: 5 }],
     ['FBS v3', 'https://api-seller.ozon.ru/v3/posting/fbs/list', { dir: 'ASC', filter: { since: since, to: now, status: '' }, limit: 5, offset: 0 }],
     ['FBS v4', 'https://api-seller.ozon.ru/v4/posting/fbs/list', { filter: { since: since, to: now }, limit: 5 }]].forEach(function (t) {
      try {
        const resp = UrlFetchApp.fetch(t[1], { method: 'post', contentType: 'application/json', headers: h, payload: JSON.stringify(t[2]), muteHttpExceptions: true });
        const txt = resp.getContentText();
        let shape = '';
        try {
          const d = JSON.parse(txt), r = d.result;
          const ps = (Array.isArray(r) ? r : (r && r.postings) || d.postings) || [];
          shape = ' | ключи: ' + Object.keys(d).join(',') + (r && !Array.isArray(r) ? ' / result: ' + Object.keys(r).join(',') : '') + ' | отправлений ' + ps.length
            + (ps[0] ? ' | пример: ' + JSON.stringify({ n: ps[0].posting_number, st: ps[0].status, in: ps[0].in_process_at, cr: ps[0].created_at })
              + ' | товар: ' + JSON.stringify((ps[0].products || [])[0] || null).slice(0, 400) : '');
        } catch (e) { /* не JSON */ }
        Logger.log(cab.id + ' · ' + t[0] + ': HTTP ' + resp.getResponseCode() + shape + ' | ' + txt.slice(0, 300));
      } catch (e) { Logger.log(cab.id + ' · ' + t[0] + ': ' + e.message); }
      Utilities.sleep(500);
    });
  });
}

// ---------- Остатки ----------
function collectStocks_(cab, out) {
  const headers = sellerHeaders_(cab);
  if (!headers) return;
  let cursor = '';
  for (let guard = 0; guard < 60; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v4/product/info/stocks', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ cursor: cursor, filter: { visibility: 'ALL' }, limit: 1000 }),
    }, 'Остатки');
    const items = data.items || [];
    items.forEach(function (item) {
      const stocks = item.stocks || [];
      const fbo = stocks.filter(function (s) { return s.type === 'fbo'; })[0] || {};
      const fbs = stocks.filter(function (s) { return s.type === 'fbs'; })[0] || {};
      out.push([cab.id, item.product_id || '', item.offer_id, fbo.present || 0, fbo.reserved || 0, fbs.present || 0, fbs.reserved || 0]);
    });
    cursor = data.cursor || '';
    if (!cursor || !items.length) break;
    Utilities.sleep(250);
  }
}

// Список SKU конкретной кампании (api-performance v2/products) — нужен для
// мультитоварных РК ("Оплата за заказ: выбранные товары"), где обычное
// "offer_id встречается в названии кампании" не работает в принципе: там
// несколько товаров сразу, и название кампании их не называет.
function getCampaignProducts_(campaignId, headers) {
  try {
    const data = fetchJson_('https://api-performance.ozon.ru/api/client/campaign/' + campaignId + '/v2/products',
      { method: 'get', headers: headers }, 'Товары РК ' + campaignId);
    return (data.products || []).map(function (p) { return String(p.sku || ''); }).filter(Boolean);
  } catch (e) {
    Logger.log('Товары РК ' + campaignId + ': ' + e.message);
    return null; // null = запрос не удался, не отмечаем как "проверено"
  }
}

const CAMPAIGN_KNOWN_ = { id: 1, title: 1, state: 1, advObjectType: 1, PaymentType: 1, paymentType: 1, productAutopilotStrategy: 1, placement: 1, expenseStrategy: 1, dailyBudget: 1, weeklyBudget: 1, budget: 1 };
function campaignExtra_(c) {
  const x = {};
  Object.keys(c || {}).forEach(function (k) { if (!CAMPAIGN_KNOWN_[k] && c[k] !== null && c[k] !== '') x[k] = c[k]; });
  const s = JSON.stringify(x);
  return s.length > 3500 ? s.slice(0, 3500) : s;
}

// Диагностика: все поля кампаний с автостратегией (запустить вручную, смотреть «Журнал выполнения»).
function probeCampaigns() {
  getCabinets_().forEach(function (cab) {
    const headers = perfHeaders_(cab);
    if (!headers) return;
    try {
      const list = (fetchJson_('https://api-performance.ozon.ru/api/client/campaign', { method: 'get', headers: headers }, 'Список кампаний').list || [])
        .filter(function (c) { return c.state === 'CAMPAIGN_STATE_RUNNING' && c.productAutopilotStrategy; });
      list.slice(0, 6).forEach(function (c) { Logger.log(cab.id + ' · ' + JSON.stringify(c).slice(0, 1500)); });
      if (!list.length) Logger.log(cab.id + ': нет запущенных РК со стратегией');
    } catch (e) { Logger.log(cab.id + ': ' + e.message); }
  });
}

// ---------- Кампании + расход/клики ----------
function collectCampaignsAndStats_(cab, from, to, campaignsOut, statsOut, campaignSkusOut) {
  const headers = perfHeaders_(cab);
  if (!headers) return null;
  const listData = fetchJson_('https://api-performance.ozon.ru/api/client/campaign', { method: 'get', headers: headers }, 'Список кампаний');
  const campaigns = listData.list || [];
  campaigns.forEach(function (c) {
    campaignsOut.push([cab.id, String(c.id), String(c.title || '').slice(0, 500), c.state || '', c.advObjectType || '',
      c.PaymentType || c.paymentType || '', c.productAutopilotStrategy || '',
      Array.isArray(c.placement) ? c.placement.join(',') : (c.placement || ''), c.expenseStrategy || '',
      // Бюджеты (в API — в миллионных долях рубля; сервис переводит в рубли) — для журнала изменений.
      c.dailyBudget || '', c.weeklyBudget || '', c.budget || '',
      // Остальные поля кампании как есть (JSON) — там дата создания и целевой ДРР «Целевого расхода».
      campaignExtra_(c)]);
  });

  const expData = fetchJson_('https://api-performance.ozon.ru/api/client/statistics/expense/json?dateFrom=' + from + '&dateTo=' + to,
    { method: 'get', headers: headers }, 'Расход');
  const expenseRows = expData.rows || expData.list || (Array.isArray(expData) ? expData : []);
  const spendByKey = {};
  const campaignHasSpend = {};
  expenseRows.forEach(function (r) {
    const campaignId = String(r.id || r.campaignId || r.campaign_id || '');
    if (!campaignId || !r.date) return;
    spendByKey[campaignId + '|' + r.date] = parseRuNumber_(r.moneySpent);
    campaignHasSpend[campaignId] = true;
  });

  const dailyData = fetchJson_('https://api-performance.ozon.ru/api/client/statistics/daily/json?dateFrom=' + from + '&dateTo=' + to,
    { method: 'get', headers: headers }, 'Дневная статистика');
  const dailyRows = dailyData.rows || dailyData.list || (Array.isArray(dailyData) ? dailyData : []);
  const seen = {};
  dailyRows.forEach(function (r) {
    const campaignId = String(r.id || r.campaignId || '');
    if (!campaignId || !r.date) return;
    const views = parseRuNumber_(r.views), clicks = parseRuNumber_(r.clicks);
    const spend = Math.max(spendByKey[campaignId + '|' + r.date] || 0, parseRuNumber_(r.moneySpent));
    seen[campaignId + '|' + r.date] = true;
    statsOut.push([cab.id, r.date, campaignId, views, clicks,
      views > 0 ? (clicks / views * 100) : 0,
      clicks > 0 ? (spend / clicks) : 0,
      parseRuNumber_(r.orders), parseRuNumber_(r.ordersMoney), spend]);
  });
  // Расход есть, но в дневную статистику кампания почему-то не попала —
  // добавляем отдельной строкой, чтобы расход не потерялся.
  Object.keys(spendByKey).forEach(function (key) {
    if (seen[key]) return;
    const parts = key.split('|');
    statsOut.push([cab.id, parts[1], parts[0], 0, 0, 0, 0, 0, 0, spendByKey[key]]);
  });

  // Товары только у кампаний, по которым реально был расход в этом окне —
  // активных РК обычно пара десятков, а не все 800+ за всю историю, так что
  // укладываемся в 6-минутный лимит Apps Script. Уже проверенные недавно
  // (CAMPAIGN_SKUS_RECHECK_HOURS) — пропускаем, список товаров кампании
  // меняется редко.
  if (campaignSkusOut) {
    const checkedMap = readSheetAsMap_(SHEET_NAMES.campaignSkus, [0, 1]); // cabinet|campaign_id -> последняя строка (с checked_at)
    const lastCheckedByCampaign = {};
    Object.keys(checkedMap).forEach(function (key) {
      const row = checkedMap[key];
      const campaignId = String(row[1]);
      const checkedAt = new Date(row[3]).getTime();
      if (!lastCheckedByCampaign[campaignId] || checkedAt > lastCheckedByCampaign[campaignId]) {
        lastCheckedByCampaign[campaignId] = checkedAt;
      }
    });
    const cutoff = Date.now() - CAMPAIGN_SKUS_RECHECK_HOURS * 3600 * 1000;
    const toCheck = Object.keys(campaignHasSpend).filter(function (id) {
      return !lastCheckedByCampaign[id] || lastCheckedByCampaign[id] < cutoff;
    });
    const nowIso = new Date().toISOString();
    toCheck.forEach(function (campaignId) {
      const skus = getCampaignProducts_(campaignId, headers);
      if (skus === null) return; // запрос не удался — попробуем в следующий раз
      if (skus.length) {
        skus.forEach(function (sku) { campaignSkusOut.push([cab.id, campaignId, sku, nowIso]); });
      } else {
        campaignSkusOut.push([cab.id, campaignId, '0', nowIso]); // отметка "проверили, товаров нет/не отдал"
      }
      Utilities.sleep(250);
    });
  }
  // Для детальной статистики по товарам и снимка ставок — только кампании,
  // по которым в окне был расход (их немного, укладываемся по времени).
  return campaigns.filter(function (c) { return campaignHasSpend[String(c.id)]; }).map(function (c) {
    return { id: String(c.id), paymentType: String(c.PaymentType || c.paymentType || ''), advObjectType: String(c.advObjectType || ''), state: c.state || '' };
  });
}

// ---------- Заказы для уведомлений ----------
// Цена товара в отправлении. В новых методах (FBO v3, FBS v4) поле price может прийти
// объектом ({ amount / value, currency_code }), а не строкой, — тогда в таблицу писался
// мусор и сумма заказа была 0. Запасной вариант — financial_data (цена клиента).
function postingPrice_(p, prod, i) {
  const pick = function (v) {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'object') return pick(v.amount !== undefined ? v.amount : v.value !== undefined ? v.value : v.price !== undefined ? v.price : v.units);
    const n = parseFloat(String(v).replace(',', '.'));
    return isFinite(n) && n > 0 ? n : '';
  };
  let v = pick(prod.price);
  if (v === '') v = pick(prod.client_price) || pick(prod.customer_price);
  if (v === '' && p.financial_data && p.financial_data.products) {
    const fp = p.financial_data.products.filter(function (x) { return String(x.product_id) === String(prod.sku); })[0] || p.financial_data.products[i];
    if (fp) v = pick(fp.client_price) || pick(fp.price) || pick(fp.old_price);
  }
  return v;
}

function collectPostings_(cab, url, scheme, since, out) {
  const push = function (p) {
    (p.products || []).forEach(function (prod, i) {
      out.push([cab.id, p.posting_number, prod.sku || '', prod.offer_id || '', String(prod.name || '').slice(0, 200),
        postingPrice_(p, prod, i), prod.quantity || 1, p.status || '', (p.analytics_data && p.analytics_data.warehouse_name) || '',
        p.in_process_at || p.created_at || '', scheme]);
    });
  };
  if (scheme === 'fbo') eachFboPosting_(cab, since, new Date().toISOString(), { analytics_data: true, financial_data: true }, push);
  else eachFbsPosting_(cab, since, new Date().toISOString(), { analytics_data: true, financial_data: true }, push);
}

// Каждые 5 минут (триггер) — заказы за 2 дня по всем кабинетам.
// Разово: перезабрать заказы за 14 дней (например, чтобы подтянулись цены после смены
// методов Ozon). Вкладка Orders 3 часа хранит 14 дней — сервис успевает их забрать.
function backfillOrders14d() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('ORDERS_KEEP_UNTIL', String(Date.now() + 3 * 3600000));
  syncOrders(14);
}

function syncOrders(days) {
  const cabinets = getCabinets_();
  const sinceDays = typeof days === 'number' && days > 0 ? days : 2;
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString();
  const rows = [];
  cabinets.forEach(function (cab) {
    try { collectPostings_(cab, 'https://api-seller.ozon.ru/v2/posting/fbo/list', 'fbo', since, rows); } catch (e) { Logger.log('Заказы FBO ' + cab.id + ': ' + e.message); }
    Utilities.sleep(1000); // лимит запросов в секунду
    try { collectPostings_(cab, 'https://api-seller.ozon.ru/v3/posting/fbs/list', 'fbs', since, rows); } catch (e) { Logger.log('Заказы FBS ' + cab.id + ': ' + e.message); }
  });
  const map = readSheetAsMap_(SHEET_NAMES.orders, [0, 1, 2]);
  rows.forEach(function (r) { map[[r[0], r[1], r[2]].join('|')] = r; });
  const keepLong = Number(PropertiesService.getScriptProperties().getProperty('ORDERS_KEEP_UNTIL') || 0) > Date.now();
  const cutoff = new Date(Date.now() - (keepLong ? 15 : ORDERS_KEEP_DAYS) * 86400000).toISOString();
  const all = Object.keys(map).map(function (k) { return map[k]; })
    .filter(function (r) { return !r[9] || String(r[9]) >= cutoff; });
  writeRows_(SHEET_NAMES.orders, ORDERS_HEADERS, all);
  Logger.log('syncOrders: новых/обновлённых строк ' + rows.length + ', всего ' + all.length);
}

// ---------- Реклама: точные данные по товарам ----------
// Статистика «оплаты за клик» по товарам и дням (не тратит лимиты API).
function collectSkuStats_(cab, campaigns, out, days) {
  const headers = perfHeaders_(cab);
  if (!headers || !campaigns || !campaigns.length) return;
  const cpc = campaigns.filter(function (c) { return c.paymentType.toUpperCase() !== 'CPO'; }).map(function (c) { return c.id; });
  // Метод отдаёт только вчера и сегодня; прошлые дни — syncSkuHistory.
  const from = mskDate_((days || 2) - 1), to = mskDate_(0);
  for (let i = 0; i < cpc.length; i += 10) {
    const chunk = cpc.slice(i, i + 10);
    try {
      const data = fetchJson_('https://api-performance.ozon.ru/api/client/statistics/products/sku', {
        method: 'post', contentType: 'application/json', headers: headers,
        payload: JSON.stringify({ campaignIds: chunk, dateFrom: from, dateTo: to }),
      }, 'Статистика по товарам');
      (data.rows || []).forEach(function (r) {
        if (!r.sku || !r.date) return;
        out.push([cab.id, String(r.date).slice(0, 10), String(r.campaignId || ''), String(r.sku), parseRuNumber_(r.views), parseRuNumber_(r.clicks),
          parseRuNumber_(r.toCart), parseRuNumber_(r.orders), parseRuNumber_(r.sales), parseRuNumber_(r.expense), parseRuNumber_(r.avgCpc)]);
      });
    } catch (e) { Logger.log('Статистика по товарам ' + cab.id + ': ' + e.message); }
    Utilities.sleep(300);
  }
}

// «Оплата за заказ»: на каких товарах включена и какая ставка.
function collectCpoProducts_(cab, out) {
  const headers = perfHeaders_(cab);
  if (!headers) return;
  const nowIso = new Date().toISOString();
  for (let page = 1; page <= 50; page++) {
    const data = fetchJson_('https://api-performance.ozon.ru/api/client/campaign/search_promo/v2/products', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ page: page, pageSize: 100 }),
    }, 'Товары оплаты за заказ');
    const products = data.products || [];
    products.forEach(function (p) {
      const prev = p.previousBid && typeof p.previousBid === 'object' ? (p.previousBid.bid || '') : (p.previousBid || '');
      out.push([cab.id, String(p.sku || ''), String(p.sourceSku || ''), p.searchPromoStatus ? 1 : 0, p.isSearchPromoAvailable === false ? 0 : 1,
        p.bid || '', p.bidPrice || '', prev, nowIso]);
    });
    if (products.length < 100) break;
    Utilities.sleep(300);
  }
}

// Ставки за клик по товарам кампаний с расходом (снимок).
function collectCpcBids_(cab, campaigns, out) {
  const headers = perfHeaders_(cab);
  if (!headers || !campaigns) return;
  const nowIso = new Date().toISOString();
  campaigns.filter(function (c) { return c.paymentType.toUpperCase() !== 'CPO' && c.state === 'CAMPAIGN_STATE_RUNNING'; }).forEach(function (c) {
    try {
      const data = fetchJson_('https://api-performance.ozon.ru/api/client/campaign/' + c.id + '/v2/products',
        { method: 'get', headers: headers }, 'Ставки РК ' + c.id);
      (data.products || []).forEach(function (p) {
        if (p.sku && p.bid !== undefined && p.bid !== null && p.bid !== '') out.push([cab.id, c.id, String(p.sku), p.bid, nowIso]);
      });
    } catch (e) { Logger.log('Ставки РК ' + c.id + ': ' + e.message); }
    Utilities.sleep(250);
  });
}

// ---------- Асинхронные отчёты Performance API ----------
function runPerfReport_(cab, url, payload, label) {
  const gen = fetchJson_(url, { method: 'post', contentType: 'application/json', headers: perfHeaders_(cab), payload: JSON.stringify(payload) }, label + ': заказ отчёта');
  const uuid = gen.UUID || gen.uuid;
  if (!uuid) throw new Error(label + ': нет UUID в ответе');
  for (let i = 0; i < 18; i++) { // до ~3 минут
    Utilities.sleep(10000);
    const st = fetchJson_('https://api-performance.ozon.ru/api/client/statistics/' + uuid, { method: 'get', headers: perfHeaders_(cab) }, label + ': статус');
    if (st.state === 'OK') {
      const resp = UrlFetchApp.fetch('https://api-performance.ozon.ru/api/client/statistics/report?UUID=' + uuid,
        { method: 'get', headers: perfHeaders_(cab), muteHttpExceptions: true });
      return resp.getContentText();
    }
    if (st.state === 'ERROR') throw new Error(label + ': Ozon вернул ошибку формирования отчёта');
  }
  throw new Error(label + ': отчёт не успел сформироваться');
}

// То же для отчётов, которые заказываются GET-запросом с параметрами в адресе
// (отчёты «Оплата за заказ — все товары»). Ответ — CSV или ZIP с CSV.
function runPerfReportGet_(cab, url, label) {
  const gen = fetchJson_(url, { method: 'get', headers: perfHeaders_(cab) }, label + ': заказ отчёта');
  const uuid = gen.UUID || gen.uuid;
  if (!uuid) throw new Error(label + ': нет UUID в ответе ' + JSON.stringify(gen).slice(0, 200));
  for (let i = 0; i < 18; i++) {
    Utilities.sleep(10000);
    const st = fetchJson_('https://api-performance.ozon.ru/api/client/statistics/' + uuid, { method: 'get', headers: perfHeaders_(cab) }, label + ': статус');
    if (st.state === 'OK') {
      const resp = UrlFetchApp.fetch('https://api-performance.ozon.ru/api/client/statistics/report?UUID=' + uuid,
        { method: 'get', headers: perfHeaders_(cab), muteHttpExceptions: true });
      const blob = resp.getBlob();
      const bytes = blob.getBytes();
      if (bytes.length > 1 && bytes[0] === 0x50 && bytes[1] === 0x4B) { // ZIP
        blob.setContentType('application/zip');
        return Utilities.unzip(blob).map(function (b) { return b.getDataAsString('UTF-8'); }).join('\n');
      }
      return blob.getDataAsString('UTF-8');
    }
    if (st.state === 'ERROR') throw new Error(label + ': Ozon вернул ошибку формирования отчёта');
  }
  throw new Error(label + ': отчёт не успел сформироваться');
}

// Ищет в разобранном JSON первый массив объектов-строк (структура ответа
// отчёта Ozon документирована не полностью).
function findRows_(obj, depth) {
  if (depth > 5 || obj === null || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj.length && typeof obj[0] === 'object' ? obj : null;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const r = findRows_(obj[keys[i]], depth + 1);
    if (r) return r;
  }
  return null;
}
function pickKey_(keys, patterns, exclude) {
  for (let p = 0; p < patterns.length; p++) {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i].toLowerCase();
      if (exclude && exclude.test(k)) continue;
      if (patterns[p].test(k)) return keys[i];
    }
  }
  return null;
}
function normDate_(v) {
  const s = String(v || '');
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return m[3] + '-' + m[2] + '-' + m[1];
  return '';
}
function parseCpoOrders_(cab, text, out, kind) {
  let rows = null;
  try { rows = findRows_(JSON.parse(text), 0); } catch (e) { rows = null; }
  if (!rows) {
    // CSV-вариант: разделитель «;», шапка — строка, где есть SKU.
    const lines = text.split(/\r?\n/).filter(function (l) { return l.trim(); });
    const hi = lines.findIndex(function (l) { return /sku/i.test(l); });
    if (hi === -1) { Logger.log('CPO-отчёт: не нашёл строк. Начало ответа: ' + text.slice(0, 500)); return 0; }
    const sep = (lines[hi].split(';').length >= lines[hi].split(',').length) ? ';' : ',';
    const head = lines[hi].split(sep).map(function (h) { return h.replace(/^"|"$/g, '').trim(); });
    rows = lines.slice(hi + 1).filter(function (l) { return !/^(итого|всего|total)/i.test(l.replace(/^"/, '')); }).map(function (l) {
      const cells = l.split(sep).map(function (c) { return c.replace(/^"|"$/g, '').trim(); });
      const o = {}; head.forEach(function (h, i) { o[h] = cells[i]; }); return o;
    });
  }
  if (!rows.length) return 0;
  const keys = Object.keys(rows[0]);
  Logger.log('CPO-отчёт: колонки ' + JSON.stringify(keys));
  const kDate = pickKey_(keys, [/^date$/, /дата/, /date/]);
  const kOrder = pickKey_(keys, [/orderid|order_id/, /id заказа/, /номер заказа|ordernumber/]);
  const kOrderNum = pickKey_(keys, [/ordernumber|номер заказа|номер отправления|posting/]);
  const kPromo = pickKey_(keys, [/promot|advsku|продвига/]);
  const kSku = pickKey_(keys, [/^sku$/, /^sku\b/, /sku/], /promot|advsku|продвига/);
  const kOffer = pickKey_(keys, [/offer|артикул/]);
  const kQty = pickKey_(keys, [/quantity|количество|qty/]);
  const kCost = pickKey_(keys, [/^cost$/, /стоимость, ₽|cost|стоимость/, /^price$/], /продаж|sale|bid|ставк/);
  const kExp = pickKey_(keys, [/expense|moneyspent|расход|spent/]);
  if (!kDate || !kExp || !(kSku || kPromo)) { Logger.log('CPO-отчёт: не распознал колонки (дата/SKU/расход) — пришлите журнал Claude'); return 0; }
  let n = 0;
  rows.forEach(function (r) {
    const date = normDate_(r[kDate]);
    if (!date) return;
    out.push([cab.id, date, kOrder ? String(r[kOrder]) : '', kSku ? String(r[kSku] || '') : '', kPromo ? String(r[kPromo] || '') : '',
      kOffer ? String(r[kOffer] || '') : '', kQty ? parseRuNumber_(r[kQty]) : 1, kCost ? parseRuNumber_(r[kCost]) : 0, parseRuNumber_(r[kExp]),
      '', kOrderNum ? String(r[kOrderNum] || '') : '', kind || '']);
    n++;
  });
  return n;
}

// Каждый час (триггер) — отчёт по заказам «оплаты за заказ» за 3 дня;
// syncDaily дополнительно перезабирает 30 дней.
// Дата заказа по номеру отправления/заказа — из списков FBO и FBS за 45
// дней (товар выкупают обычно в пределах пары недель после заказа).
function orderDatesMap_(cab) {
  const headers = sellerHeaders_(cab);
  const map = {};
  if (!headers) return map;
  const since = new Date(Date.now() - 45 * 86400000).toISOString();
  const to = new Date().toISOString();
  const put = function (p) {
    const iso = p.in_process_at || p.created_at;
    if (!iso) return;
    const d = Utilities.formatDate(new Date(iso), 'GMT+3', 'yyyy-MM-dd');
    if (p.posting_number) map[String(p.posting_number)] = d;
    if (p.order_number) map[String(p.order_number)] = d;
    if (p.order_id) map[String(p.order_id)] = d;
  };
  // FBO — через общий помощник (сам переходит на v3, если v2 отключён).
  try { eachFboPosting_(cab, since, to, {}, put); } catch (e) { Logger.log('Даты заказов FBO: ' + e.message); }
  // FBS — v3, а если отключён — v4.
  try { eachFbsPosting_(cab, since, to, {}, put); } catch (e) { Logger.log('Даты заказов FBS: ' + e.message); }
  return map;
}

function syncCpoOrders(days) {
  const window = typeof days === 'number' ? days : 3;
  const cabinets = getCabinets_();
  const rows = [];
  cabinets.forEach(function (cab) {
    if (!perfHeaders_(cab)) return;
    try {
      const text = runPerfReport_(cab, 'https://api-performance.ozon.ru/api/client/statistic/orders/generate/json',
        { from: mskDate_(window - 1) + 'T00:00:00Z', to: mskDate_(0) + 'T23:59:59Z' }, 'CPO-отчёт ' + cab.id);
      const start = rows.length;
      Logger.log('CPO-отчёт ' + cab.id + ': строк ' + parseCpoOrders_(cab, text, rows, ''));
      // «Оплата за заказ — все товары» — отдельный отчёт Ozon.
      try {
        const url = 'https://api-performance.ozon.ru/api/client/statistics/all_sku_promo/orders/generate?timeBounds.from=' +
          encodeURIComponent(mskDate_(window - 1) + 'T00:00:00Z') + '&timeBounds.to=' + encodeURIComponent(mskDate_(0) + 'T23:59:59Z');
        const t2 = runPerfReportGet_(cab, url, 'CPO все товары ' + cab.id);
        Logger.log('CPO все товары ' + cab.id + ': начало отчёта ' + t2.slice(0, 400));
        Logger.log('CPO все товары ' + cab.id + ': строк ' + parseCpoOrders_(cab, t2, rows, 'all'));
      } catch (e) { Logger.log('CPO все товары ' + cab.id + ': ' + e.message); }
      if (rows.length > start) {
        const dates = orderDatesMap_(cab);
        let found = 0;
        for (let i = start; i < rows.length; i++) {
          const num = String(rows[i][10] || ''), id = String(rows[i][2] || '');
          const d = dates[num] || dates[num.replace(/-\d+$/, '')] || dates[id] || '';
          rows[i][9] = d;
          if (d) found++;
        }
        Logger.log('CPO-отчёт ' + cab.id + ': дата заказа найдена для ' + found + ' из ' + (rows.length - start));
      }
    } catch (e) { Logger.log('CPO-отчёт ' + cab.id + ': ' + e.message); }
  });
  // Заказ может прийти с одинаковым id для разных SKU — ключ: кабинет+заказ+sku+продвигаемый sku.
  mergeIntoSheet_(SHEET_NAMES.cpoOrders, CPO_ORDERS_HEADERS, rows, [0, 2, 3, 4, 1, 11], 1);
}
function syncCpoOrdersFull() { syncCpoOrders(30); }

// ---------- География заказов и выкуп ----------
// Все отправления FBO и FBS за N дней: кластер доставки и статус, сложенные
// по дню заказа и артикулу.
function collectGeo_(cab, days, agg, buy) {
  const headers = sellerHeaders_(cab);
  if (!headers) return 0;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const to = new Date().toISOString();
  let n = 0;
  function add(p, scheme) {
    const iso = p.in_process_at || p.created_at;
    if (!iso) return;
    const d = Utilities.formatDate(new Date(iso), 'GMT+3', 'yyyy-MM-dd');
    const cluster = String((p.financial_data && p.financial_data.cluster_to) || '').trim() || 'Кластер не указан';
    const st = String(p.status || '');
    const cancelled = /cancel/i.test(st);
    const delivered = st === 'delivered';
    (p.products || []).forEach(function (prod, i) {
      const q = Number(prod.quantity) || 1;
      const key = [cab.id, d, prod.offer_id || '', cluster].join('|');
      const r = agg[key] || (agg[key] = [cab.id, d, prod.offer_id || '', String(prod.sku || ''), cluster, 0, 0, 0]);
      if (cancelled) r[7] += q;
      else { r[5] += q; r[6] += q * (postingPrice_(p, prod, i) || 0); }
      const bk = [cab.id, d, prod.offer_id || ''].join('|');
      const b = buy[bk] || (buy[bk] = [cab.id, d, prod.offer_id || '', String(prod.sku || ''), 0, 0, 0, 0, 0]);
      b[4] += q;
      if (scheme === 'FBS') b[8] += q;
      if (delivered) b[5] += q; else if (cancelled) b[6] += q; else b[7] += q;
      n++;
    });
  }
  eachFboPosting_(cab, since, to, { analytics_data: false, financial_data: true }, function (p) { add(p, 'FBO'); });
  Utilities.sleep(1000); // лимит запросов в секунду
  eachFbsPosting_(cab, since, to, { analytics_data: false, financial_data: true }, function (p) { add(p, 'FBS'); });
  return n;
}

// Даты окна заменяются целиком (а не дописываются) — без дублей.
function replaceWindow_(sheetName, headers, rows, window, dateCol, keepRow, keyCols) {
  const from = mskDate_(window - 1);
  // Полное окно (≥ срока хранения) — старое не нужно вовсе: не читаем
  // вкладку (большая вкладка читается дольше лимита Таблиц).
  if (window >= RETENTION_DAYS) { writeRows_(sheetName, headers, rows); return rows.length; }
  const sh = getSheet_(sheetName);
  const last = sh.getLastRow();
  const keep = last > 1 ? sh.getRange(2, 1, last - 1, Math.min(headers.length + 2, sh.getMaxColumns())).getValues() : [];
  const cutoff = mskDate_(RETENTION_DAYS);
  const dOf = function (r) { return r[dateCol] instanceof Date ? Utilities.formatDate(r[dateCol], 'GMT+3', 'yyyy-MM-dd') : String(r[dateCol]).slice(0, 10); };
  // Ключ строки — все колонки до первой числовой (кабинет, дата, артикул, …).
  // Повторы ключа в старой части — неполные копии дня с границы окна
  // (ошибка прежней версии): оставляем первую, полную строку.
  const seen = {};
  const old = keep.filter(function (r) {
    const d = dOf(r);
    if (!(d < from && d >= cutoff && (!keepRow || keepRow(r)))) return false;
    const k = keyCols ? r.slice(0, keyCols).map(function (v, i) { return i === dateCol ? d : String(v); }).join('|') : null;
    if (k !== null) { if (seen[k]) return false; seen[k] = true; }
    return true;
  });
  // Новые строки — только за окно: выгрузка «с now − N суток» захватывает
  // часть дня перед окном, а этот день уже лежит в старой части целиком.
  const fresh = rows.filter(function (r) { return dOf(r) >= from; });
  writeRows_(sheetName, headers, old.concat(fresh));
  return old.length + fresh.length;
}

// Каждые 3 часа — последние 10 дней (статусы и отмены успевают обновиться).
// Первый раз запустите syncGeoFull вручную — заполнит 45 дней.
function syncGeo(days) {
  const window = typeof days === 'number' ? days : 10;
  const agg = {}, buy = {};
  const cabinets = getCabinets_().filter(sellerHeaders_);
  if (!cabinets.length) throw new Error('География: нет ключей Seller API');
  // При сбое одной из схем не заменяем ранее собранное окно неполными данными.
  cabinets.forEach(function (cab) {
    Logger.log('География ' + cab.id + ': позиций ' + collectGeo_(cab, window, agg, buy));
  });
  const rows = Object.keys(agg).map(function (k) { const r = agg[k]; r[6] = Math.round(r[6] * 100) / 100; return r; });
  const brows = Object.keys(buy).map(function (k) { return buy[k]; });
  // Строки старого формата (10 колонок: регион, город, …, кластер) отбрасываем.
  const total = replaceWindow_(SHEET_NAMES.geo, GEO_HEADERS, rows, window, 1, function (r) { return r.length < 9 || r[8] === '' || r[8] === undefined; }, 5);
  const btotal = replaceWindow_(SHEET_NAMES.buyout, BUYOUT_HEADERS, brows, window, 1, null, 3);
  const clusters = {};
  rows.forEach(function (r) { clusters[r[4]] = true; });
  Logger.log('syncGeo: строк за окно ' + rows.length + ' (всего ' + total + '), кластеров ' + Object.keys(clusters).length + '; выкуп: строк ' + brows.length + ' (всего ' + btotal + ')');
}
function syncGeoFull() { syncGeo(45); }

// ---------- Цены, комиссии и тарифы ----------
function collectPrices_(cab, out) {
  const headers = sellerHeaders_(cab);
  if (!headers) return;
  let cursor = '';
  const now = new Date().toISOString();
  for (let guard = 0; guard < 40; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v5/product/info/prices', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ filter: { visibility: 'ALL' }, cursor: cursor, limit: 1000 }),
    }, 'Цены и комиссии');
    const items = data.items || [];
    items.forEach(function (it) {
      const c = it.commissions || {}, p = it.price || {};
      out.push([cab.id, it.offer_id || '', String(it.product_id || ''), parseRuNumber_(p.price), parseRuNumber_(p.marketing_seller_price || p.price),
        parseRuNumber_(it.acquiring), parseRuNumber_(c.sales_percent_fbo), parseRuNumber_(c.sales_percent_fbs),
        parseRuNumber_(c.fbo_deliv_to_customer_amount), parseRuNumber_(c.fbo_direct_flow_trans_max_amount), parseRuNumber_(c.fbo_return_flow_amount),
        parseRuNumber_(c.fbs_deliv_to_customer_amount), parseRuNumber_(c.fbs_direct_flow_trans_max_amount), parseRuNumber_(c.fbs_return_flow_amount), now,
        parseRuNumber_(it.volume_weight)]);
    });
    cursor = data.cursor || '';
    if (!cursor || items.length < 1000) break;
    Utilities.sleep(300);
  }
}
function syncPrices() {
  const rows = [];
  getCabinets_().forEach(function (cab) { try { collectPrices_(cab, rows); } catch (e) { Logger.log('Цены ' + cab.id + ': ' + e.message); } });
  if (rows.length) writeRows_(SHEET_NAMES.prices, PRICES_HEADERS, rows);
  Logger.log('syncPrices: товаров ' + rows.length);
}


// ---------- Остатки по складам и кластерам (FBO) ----------
// Основной способ — /v1/analytics/stocks (сразу с кластером, средними
// продажами и оборачиваемостью); если метод недоступен — старый
// /v2/analytics/stock_on_warehouses (по складам, кластер определит сервис).
function collectStocksWh_(cab, out) {
  const headers = sellerHeaders_(cab);
  if (!headers) return 0;
  const now = new Date().toISOString();
  // SKU товаров — из /v4/product/info/stocks.
  const skus = {}, offerBySku = {};
  let cursor = '';
  for (let guard = 0; guard < 40; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v4/product/info/stocks', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ cursor: cursor, filter: { visibility: 'ALL' }, limit: 1000 }),
    }, 'Остатки (SKU)');
    (data.items || []).forEach(function (it) { (it.stocks || []).forEach(function (s) { if (s.sku) { skus[s.sku] = true; offerBySku[s.sku] = it.offer_id; } }); });
    cursor = data.cursor || '';
    if (!cursor || !(data.items || []).length) break;
  }
  const list = Object.keys(skus);
  let n = 0, sampled = false;
  const start = out.length;
  try {
    for (let i = 0; i < list.length; i += 100) {
      // Метод с кластерами ограничен по частоте (HTTP 429) — ждём и повторяем.
      let data = null;
      for (let attempt = 0; attempt < 6 && !data; attempt++) {
        const resp = UrlFetchApp.fetch('https://api-seller.ozon.ru/v1/analytics/stocks', {
          method: 'post', contentType: 'application/json', headers: headers, muteHttpExceptions: true,
          payload: JSON.stringify({ skus: list.slice(i, i + 100) }),
        });
        const code = resp.getResponseCode();
        if (code === 429 || code >= 500) { Utilities.sleep(4000 * (attempt + 1)); continue; }
        if (code >= 400) throw new Error('Остатки по кластерам: HTTP ' + code + ' ' + resp.getContentText().slice(0, 200));
        data = JSON.parse(resp.getContentText() || '{}');
      }
      if (!data) throw new Error('Остатки по кластерам: HTTP 429 — Ozon просит реже, попробую в следующий запуск');
      const items = data.items || (data.result && data.result.items) || [];
      if (!sampled && items.length) { sampled = true; Logger.log('Остатки по кластерам ' + cab.id + ': пример ' + JSON.stringify(items[0]).slice(0, 400)); }
      items.forEach(function (it) {
        const sku = String(it.sku || '');
        out.push([cab.id, sku, it.offer_id || offerBySku[sku] || '', it.cluster_name || '', it.warehouse_name || '',
          Number(it.available_stock_count) || 0,
          (Number(it.transit_stock_count) || 0) + (Number(it.requested_stock_count) || 0) + (Number(it.waiting_docs_stock_count) || 0),
          Number(it.reserved_stock_count || it.reserved_amount) || 0, Number(it.ads_cluster != null ? it.ads_cluster : it.ads) || 0,
          Number(it.idc_cluster != null ? it.idc_cluster : it.idc) || 0, now]);
        n++;
      });
      Utilities.sleep(1200);
    }
    if (n) return n;
  } catch (e) { out.length = start; n = 0; Logger.log('Остатки по кластерам ' + cab.id + ' (v1): ' + e.message + ' — беру остатки по складам'); }
  for (let offset = 0, guard = 0; guard < 50; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v2/analytics/stock_on_warehouses', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ limit: 1000, offset: offset, warehouse_type: 'ALL' }),
    }, 'Остатки по складам');
    const rows = (data.result && data.result.rows) || [];
    rows.forEach(function (r) {
      out.push([cab.id, String(r.sku || ''), r.item_code || offerBySku[r.sku] || '', '', r.warehouse_name || '',
        Number(r.free_to_sell_amount) || 0, Number(r.promised_amount) || 0, Number(r.reserved_amount) || 0, '', '', now]);
      n++;
    });
    if (rows.length < 1000) break;
    offset += 1000;
    Utilities.sleep(250);
  }
  return n;
}
function syncStocksWh() {
  const rows = [];
  getCabinets_().forEach(function (cab) { try { Logger.log('Остатки ' + cab.id + ': строк ' + collectStocksWh_(cab, rows)); } catch (e) { Logger.log('Остатки по складам ' + cab.id + ': ' + e.message); } });
  if (rows.length) writeRows_(SHEET_NAMES.stocksWh, STOCKS_WH_HEADERS, rows);
  Logger.log('syncStocksWh: строк ' + rows.length);
}


// ---------- Поисковые запросы (позиции в поиске) ----------
// /v1/analytics/product-queries/details — топ запросов по каждому товару за
// день: средняя позиция, сколько людей искали, клики, заказы. Нужна подписка
// Premium. Собираем по дням (каждый день — отдельный запрос), чтобы видеть динамику.
function skusOf_(cab) {
  const headers = sellerHeaders_(cab);
  const skus = {};
  let cursor = '';
  for (let guard = 0; guard < 40; guard++) {
    const data = fetchJson_('https://api-seller.ozon.ru/v4/product/info/stocks', {
      method: 'post', contentType: 'application/json', headers: headers,
      payload: JSON.stringify({ cursor: cursor, filter: { visibility: 'ALL' }, limit: 1000 }),
    }, 'SKU');
    (data.items || []).forEach(function (it) { (it.stocks || []).forEach(function (s) { if (s.sku) skus[s.sku] = it.offer_id; }); });
    cursor = data.cursor || '';
    if (!cursor || !(data.items || []).length) break;
  }
  return skus;
}
function postRetry_(url, headers, body, label) {
  for (let attempt = 0; attempt < 6; attempt++) {
    let resp;
    // Сетевые сбои Google («Address unavailable» и т.п.) — тоже повторяем.
    try { resp = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: headers, muteHttpExceptions: true, payload: JSON.stringify(body) }); }
    catch (e) { if (attempt >= 3) throw e; Utilities.sleep(3000 * (attempt + 1)); continue; }
    const code = resp.getResponseCode();
    if (code === 429 || code >= 500) { Utilities.sleep(3000 * (attempt + 1)); continue; }
    if (code >= 400) throw new Error(label + ': HTTP ' + code + ' ' + resp.getContentText().slice(0, 300));
    return JSON.parse(resp.getContentText() || '{}');
  }
  throw new Error(label + ': Ozon просит реже (429)');
}
// Один день по одному кабинету. Возвращает строки или null, если не успели —
// тогда день не записываем (иначе он сохранится неполным).
function collectQueriesDay_(cab, ctx, d, deadline) {
  const out = [];
  // Две группы: рекламируемые товары — все запросы (полная картина для
  // ставок), остальные — 15 самых частотных.
  const groups = [[ctx.adSkus || [], ctx.adLimit || QUERIES_AD_LIMIT], [ctx.otherSkus || ctx.skus, 15]];
  for (let gi = 0; gi < groups.length; gi++) {
    const list = groups[gi][0];
    let limit = groups[gi][1];
    for (let i = 0; i < list.length; i += 100) {
      for (let page = 0; page < 200; page++) {
        if (Date.now() > deadline) return null;
        let data;
        try {
          data = postRetry_('https://api-seller.ozon.ru/v1/analytics/product-queries/details', ctx.headers,
            { date_from: d + 'T00:00:00Z', date_to: d + 'T23:59:59Z', skus: list.slice(i, i + 100), limit_by_sku: limit, page: page, page_size: 100 }, 'Запросы ' + d);
        } catch (e) {
          // Если Ozon не примет такой лимит — пробуем меньше: 500, 100, 50, 15.
          if (limit > 15 && /HTTP 400/.test(e.message)) {
            limit = QUERIES_LIMIT_STEPS.filter(function (x) { return x < limit; })[0] || 15; ctx.adLimit = limit;
            Logger.log('Запросы ' + cab.id + ': Ozon не принял, беру до ' + limit + ' запросов на товар — ' + e.message); page--; continue;
          }
          throw e;
        }
        const items = data.queries || data.items || (data.result && (data.result.queries || data.result.items)) || [];
        if (!ctx.sampled && items.length) { ctx.sampled = true; ctx.sample = JSON.stringify(items[0]).slice(0, 1500); Logger.log('Запросы ' + cab.id + ': пример ' + ctx.sample); }
        items.forEach(function (q) {
          // Без позиции (товар не показан по запросу) — для отчёта бесполезно, а места занимает много.
          if (!(Number(q.position) > 0) && !(Number(q.order_count) > 0)) return;
          // Названия полей у Ozon менялись — берём первое найденное.
          out.push([cab.id, d, String(q.sku || ''), String(q.query || q.search_query || q.text || '').slice(0, 200),
            pickNum_(q, ['position', 'avg_position']) || '', pickNum_(q, ['unique_search_users', 'searches', 'search_users']),
            pickNum_(q, ['unique_view_users', 'views', 'view_users']), pickNum_(q, ['clicks', 'to_pdp', 'unique_to_pdp_users', 'unique_pdp_users', 'pdp', 'session_view_pdp', 'card_views']),
            pickNum_(q, ['order_count', 'orders', 'ordered_units', 'orders_count', 'unique_order_users']), pickNum_(q, ['gmv', 'revenue', 'ordered_amount', 'order_sum', 'orders_sum']),
            pickNum_(q, ['view_conversion', 'conversion', 'to_pdp_conversion', 'search_to_pdp_conversion'])]);
        });
        const pages = data.page_count || (data.result && data.result.page_count) || 0;
        if (items.length < 100 || (pages && page + 1 >= pages)) break;
        Utilities.sleep(300);
      }
    }
  }
  return out;
}
// По рекламируемым товарам берём все запросы, какие отдаст Ozon (просим до
// 1000 на товар; если Ozon не примет — 500, 100, 50, 15). По остальным —
// 15 самых частотных, чтобы скрипт укладывался в суточный лимит Google.
function pickNum_(o, keys) {
  for (let i = 0; i < keys.length; i++) { const v = o[keys[i]]; if (v !== undefined && v !== null && v !== '') return Number(v) || 0; }
  return 0;
}
const QUERIES_AD_LIMIT = 1000;
const QUERIES_LIMIT_STEPS = [500, 100, 50, 15];
// Рекламируемые SKU магазина: товары запущенных кампаний (вкладки Campaigns
// и CampaignSkus) и товары с включённой оплатой за заказ (CpoProducts).
function adSkus_(cabId) {
  const out = {};
  try {
    const running = {};
    getSheet_(SHEET_NAMES.campaigns).getDataRange().getValues().forEach(function (r, i) {
      if (i && String(r[0]) === cabId && String(r[3]) === 'CAMPAIGN_STATE_RUNNING') running[String(r[1])] = true;
    });
    getSheet_(SHEET_NAMES.campaignSkus).getDataRange().getValues().forEach(function (r, i) {
      if (i && String(r[0]) === cabId && running[String(r[1])] && r[2]) out[String(r[2])] = true;
    });
    getSheet_(SHEET_NAMES.cpoProducts).getDataRange().getValues().forEach(function (r, i) {
      if (i && String(r[0]) === cabId && String(r[3]) === '1' && r[1]) out[String(r[1])] = true;
    });
  } catch (e) { Logger.log('Рекламируемые товары ' + cabId + ': ' + e.message); }
  return out;
}
// Дни идут от свежих к старым. Строки дописываются в конец вкладки (без
// чтения и перезаписи всей вкладки — так быстро даже при 150+ тыс. строк);
// повторы и старые дни раз в сутки убирает compactQueries (5:30), сервис
// при повторе берёт последнюю строку. День кабинета пишется только целиком.
// Уже загруженные дни кабинета пропускаются (кроме двух последних — их Ozon
// ещё досчитывает).
function syncQueries(days, skipLoaded) {
  const window = typeof days === 'number' ? days : 2;
  const started = Date.now();
  const deadline = started + 250000;
  // Прямая отправка в сервис (если задан QUERIES_SYNC_SECRET) — вкладка
  // Queries тогда не нужна; иначе, как раньше, — через вкладку.
  const push = queriesPush_();
  const have = push ? pushedDays_() : {};
  if (!push) {
    const sh = getSheet_(SHEET_NAMES.queries);
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) { have[r[0] + '|' + String(r[1]).slice(0, 10)] = true; });
  }
  const dates = [];
  for (let i = 1; i <= window; i++) dates.push(mskDate_(i));
  const ctx = {};
  getCabinets_().forEach(function (cab) {
    const headers = sellerHeaders_(cab);
    if (!headers) return;
    try {
      const skus = Object.keys(skusOf_(cab)), ad = adSkus_(cab.id);
      // Без прямой отправки строки идут во вкладку — там предел ячеек Google,
      // поэтому по рекламным товарам тогда берём до 100 запросов, а не все.
      ctx[cab.id] = { headers: headers, skus: skus, adSkus: skus.filter(function (s) { return ad[s]; }), otherSkus: skus.filter(function (s) { return !ad[s]; }), adLimit: push ? QUERIES_AD_LIMIT : 100, sampled: false };
      Logger.log('Запросы ' + cab.id + ': SKU ' + skus.length + ', из них в рекламе ' + ctx[cab.id].adSkus.length + (push ? ' (по ним — все запросы, прямо в сервис)' : ' (по ним — до 100 запросов, через вкладку Queries: QUERIES_SYNC_SECRET не задан)'));
    }
    catch (e) { Logger.log('Запросы ' + cab.id + ': ' + e.message); }
  });
  const rows = [];
  let left = 0, doneN = 0, timeUp = false, sent = 0;
  for (let di = 0; di < dates.length; di++) {
    const d = dates[di];
    Object.keys(ctx).forEach(function (id) {
      if ((di >= 2 || skipLoaded) && have[id + '|' + d]) return;
      if (timeUp) { left++; return; }
      const cab = getCabinets_().filter(function (c) { return c.id === id; })[0];
      try {
        const r = collectQueriesDay_(cab, ctx[id], d, deadline);
        if (r === null) { timeUp = true; left++; return; }
        if (push) { sent += pushQueries_(push, id, d, r, ctx[id].sample); ctx[id].sample = null; have[id + '|' + d] = true; savePushedDays_(have); }
        else Array.prototype.push.apply(rows, r);
        doneN++;
        Logger.log('Запросы ' + id + ' ' + d + ': строк ' + r.length + (push ? ' — отправлено в сервис' : ''));
      } catch (e) { left++; Logger.log('Запросы ' + id + ' ' + d + ': ' + e.message + ' — повторю в следующий запуск'); }
    });
  }
  if (push) { Logger.log('syncQueries: дней (кабинет×день) ' + doneN + ', отправлено в сервис строк ' + sent + ', осталось: ' + left); return left; }
  const total = appendQueries_(rows);
  Logger.log('syncQueries: загружено дней (кабинет×день) ' + doneN + ', строк ' + rows.length + ' (всего во вкладке ' + total + '), осталось: ' + left);
  return left;
}
// ---------- Прямая отправка запросов в сервис ----------
// Свойства скрипта: QUERIES_SYNC_SECRET — тот же секрет, что в
// настройках сервера (не короче 32 символов); QUERIES_PUSH_URL — адрес приёма
// (по умолчанию — рабочий сервис Defly).
function queriesPush_() {
  const p = PropertiesService.getScriptProperties();
  const secret = p.getProperty('QUERIES_SYNC_SECRET');
  if (!secret) return null;
  return { secret: secret, url: p.getProperty('QUERIES_PUSH_URL') || 'https://defly-analytics.ru/api/queries/ingest' };
}
function pushedDays_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('QUERIES_PUSHED') || '{}') || {}; } catch (e) { return {}; }
}
function savePushedDays_(have) {
  // Помним только последние 20 дней — этого хватает, чтобы не слать дни повторно.
  const cut = mskDate_(20), out = {};
  Object.keys(have).forEach(function (k) { if (k.split('|')[1] >= cut) out[k] = true; });
  PropertiesService.getScriptProperties().setProperty('QUERIES_PUSHED', JSON.stringify(out));
}
function hex_(bytes) { return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join(''); }
function pushQueries_(push, cabId, date, rows, sample) {
  let n = 0;
  for (let i = 0; i < rows.length || i === 0; i += 5000) {
    // sample — пример ответа Ozon как есть (для проверки названий полей в сервисе).
    const body = JSON.stringify({ cabinet: cabId, date: date, rows: rows.slice(i, i + 5000).map(function (r) { return r.slice(2); }), sample: i === 0 && sample ? sample : undefined });
    for (let attempt = 0; ; attempt++) {
      const ts = String(Date.now());
      const sig = hex_(Utilities.computeHmacSha256Signature(ts + '.' + body, push.secret, Utilities.Charset.UTF_8));
      let resp = null, err = '';
      try { resp = UrlFetchApp.fetch(push.url, { method: 'post', contentType: 'application/json; charset=utf-8', payload: body, muteHttpExceptions: true, headers: { 'X-Sync-Timestamp': ts, 'X-Sync-Signature': sig } }); }
      catch (e) { err = e.message; }
      const code = resp ? resp.getResponseCode() : 0;
      if (code === 200) { n += (JSON.parse(resp.getContentText()).data || {}).rows || 0; break; }
      // Сервис мог «просыпаться» или быть занят — повторяем; ошибки подписи — нет.
      if (attempt >= 4 || code === 401 || code === 400 || code === 503) throw new Error('сервис не принял запросы: ' + (code || err) + ' ' + (resp ? resp.getContentText().slice(0, 200) : ''));
      Utilities.sleep(5000 * (attempt + 1));
    }
  }
  return n;
}
// Первичная загрузка за 14 дней. За один запуск успевает 1–2 дня, поэтому
// сама ставит себе продолжение через минуту (не больше 25 раз подряд).
function syncQueriesFull() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncQueriesFull') ScriptApp.deleteTrigger(t); });
  const props = PropertiesService.getScriptProperties();
  const runs = Number(props.getProperty('QUERIES_FULL_RUNS') || 0) + 1;
  props.setProperty('QUERIES_FULL_RUNS', String(runs));
  const left = syncQueries(14);
  if (left > 0 && runs < 25) {
    ScriptApp.newTrigger('syncQueriesFull').timeBased().after(60 * 1000).create();
    Logger.log('syncQueriesFull: запуск ' + runs + ', продолжу автоматически через минуту');
  } else {
    props.deleteProperty('QUERIES_FULL_RUNS');
    Logger.log(left > 0 ? 'syncQueriesFull: остановился после 25 запусков, осталось ' + left : 'syncQueriesFull: всё загружено');
    ScriptApp.newTrigger('compactQueriesOnce').timeBased().after(60 * 1000).create();
  }
}
function compactQueriesOnce() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'compactQueriesOnce') ScriptApp.deleteTrigger(t); });
  compactQueries();
}
// Во вкладке храним 10 дней: история остаётся в базе сервиса, а таблица
// не упирается в предел ячеек Google.
const QUERIES_RETENTION_DAYS = 10;
function appendQueries_(rows) {
  const sh = getSheet_(SHEET_NAMES.queries);
  const W = QUERIES_HEADERS.length;
  if (sh.getLastRow() < 1) sh.getRange(1, 1, 1, W).setValues([QUERIES_HEADERS]);
  if (!rows.length) return sh.getLastRow() - 1;
  const fresh = rows.map(function (r) { return r.map(function (v) { return (v === null || v === undefined) ? '' : String(v); }); });
  const start = sh.getLastRow() + 1;
  const need = start + fresh.length - 1 - sh.getMaxRows();
  if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
  const rg = sh.getRange(start, 1, fresh.length, W);
  rg.setNumberFormat('@');
  rg.setValues(fresh);
  return sh.getLastRow() - 1;
}
// Раз в сутки: убрать повторы (оставить последнюю строку кабинет+день+SKU+запрос),
// дни старше 30 и строки без позиции и заказов; отсортировать по дате.
function compactQueries() {
  const sh = getSheet_(SHEET_NAMES.queries);
  const W = QUERIES_HEADERS.length;
  const last = sh.getLastRow();
  if (last <= 1) return;
  const cutoff = mskDate_(QUERIES_RETENTION_DAYS);
  const vals = sh.getRange(2, 1, last - 1, W).getValues();
  const map = {};
  vals.forEach(function (r) {
    const d = String(r[1]).slice(0, 10);
    if (!d || d < cutoff) return;
    if (!(Number(r[4]) > 0) && !(Number(r[8]) > 0)) return;
    map[r[0] + '|' + d + '|' + r[2] + '|' + r[3]] = r;
  });
  const out = Object.keys(map).map(function (k) { return map[k]; });
  out.sort(function (x, y) { return String(x[1]) < String(y[1]) ? -1 : String(x[1]) > String(y[1]) ? 1 : 0; });
  writeRows_(SHEET_NAMES.queries, QUERIES_HEADERS, out);
  const extra = sh.getMaxRows() - (out.length + 1);
  if (extra > 1000) sh.deleteRows(out.length + 2, extra - 500);
  Logger.log('compactQueries: было ' + vals.length + ', стало ' + out.length);
}

// ---------- Продажи по месяцам (сезонность) ----------
function collectMonthly_(cab, from, to, out) {
  const headers = sellerHeaders_(cab);
  if (!headers) return 0;
  let n = 0;
  for (let offset = 0, guard = 0; guard < 200; guard++) {
    const data = postRetry_('https://api-seller.ozon.ru/v1/analytics/data', headers,
      { date_from: from, date_to: to, metrics: ['revenue', 'ordered_units'], dimension: ['sku', 'month'], limit: 1000, offset: offset }, 'Месяцы ' + from);
    const rows = (data.result && data.result.data) || [];
    rows.forEach(function (r) {
      const dims = r.dimensions || [];
      const sku = dims[0] && dims[0].id, m = String(dims[1] && dims[1].id || '');
      if (!sku || !m) return;
      const month = /^\d{4}-\d{2}/.test(m) ? m.slice(0, 7) : m;
      out.push([cab.id, month, sku, Number(r.metrics[0]) || 0, Number(r.metrics[1]) || 0]);
      n++;
    });
    if (rows.length < 1000) break;
    offset += 1000;
    Utilities.sleep(400);
  }
  return n;
}
// Раз в сутки — текущий и прошлый месяц; первый раз syncMonthlyFull — 2 года.
// Периоды запросов выровнены по календарным месяцам (не больше 12 за раз),
// чтобы месяц не делился между двумя запросами.
function syncMonthly(months) {
  const back = typeof months === 'number' ? months : 2;
  const today = mskDate_(0);
  const cy = Number(today.slice(0, 4)), cm = Number(today.slice(5, 7)) - 1;
  const ym = function (k) { const y = Math.floor(k / 12), m = k % 12; return y + '-' + (m < 9 ? '0' : '') + (m + 1); };
  const lastDay = function (k) { const y = Math.floor(k / 12), m = k % 12; return new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); };
  const endK = cy * 12 + cm, startK = endK - back + 1;
  const agg = {};
  getCabinets_().forEach(function (cab) {
    for (let k = startK; k <= endK; k += 12) {
      const k2 = Math.min(k + 11, endK);
      const f = ym(k) + '-01', t = k2 === endK ? today : ym(k2) + '-' + lastDay(k2);
      try {
        const rows = [];
        Logger.log('Месяцы ' + cab.id + ' ' + f + '..' + t + ': ' + collectMonthly_(cab, f, t, rows));
        rows.forEach(function (r) {
          const key = [r[0], r[1], r[2]].join('|');
          const a = agg[key] || (agg[key] = [r[0], r[1], r[2], 0, 0]);
          a[3] += r[3]; a[4] += r[4];
        });
      } catch (e) { Logger.log('Месяцы ' + cab.id + ' ' + f + '..' + t + ': ' + e.message); }
    }
  });
  const keys = Object.keys(agg);
  if (!keys.length) return;
  // Полная загрузка пересобирает вкладку с нуля (убирает старые неполные месяцы).
  const map = back > 12 ? {} : readSheetAsMap_(SHEET_NAMES.monthly, [0, 1, 2]);
  keys.forEach(function (k) { const r = agg[k]; r[3] = Math.round(r[3] * 100) / 100; map[k] = r; });
  writeRows_(SHEET_NAMES.monthly, MONTHLY_HEADERS, Object.keys(map).map(function (k) { return map[k]; }));
  Logger.log('syncMonthly: строк ' + keys.length + ' (всего во вкладке ' + Object.keys(map).length + ')');
}
function syncMonthlyFull() { syncMonthly(25); }

// ---------- Финансы (начисления и списания Ozon) ----------
// Ozon отключил /v3/finance/transaction/list (сентябрь 2026). Теперь —
// /v1/finance/accrual/by-day: один день за запрос, листание по last_id;
// названия статей — из справочника /v1/finance/accrual/types.
// Разбор сделан «по форме»: в каждой записи ищем узлы со статьёй (type_id)
// и суммой, SKU берём из ближайшего товара. Остаток итоговой суммы записи
// после всех статей — выручка (продажа/возврат) или статья самой записи.
function accrualTypes_(cab) {
  const headers = sellerHeaders_(cab);
  const out = {};
  try {
    const data = fetchJson_('https://api-seller.ozon.ru/v1/finance/accrual/types', { method: 'post', contentType: 'application/json', headers: headers, payload: '{}' }, 'Типы начислений');
    const walk = function (o) {
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (!o || typeof o !== 'object') return;
      const id = o.type_id !== undefined ? o.type_id : o.id;
      const nm = o.name || o.title || o.type_name || o.description;
      if (id !== undefined && nm && typeof nm === 'string') out[String(id)] = nm;
      Object.keys(o).forEach(function (k) { if (typeof o[k] === 'object') walk(o[k]); });
    };
    walk(data);
  } catch (e) { Logger.log('Типы начислений ' + cab.id + ': ' + e.message); }
  return out;
}
function finAmount_(o) {
  if (!o || typeof o !== 'object') return null;
  const pick = function (v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && v !== '' && !isNaN(Number(v))) return Number(v);
    if (typeof v === 'object') { const x = v.amount !== undefined ? v.amount : (v.value !== undefined ? v.value : v.units); return pick(x); }
    return null;
  };
  const keys = ['accrued', 'amount', 'total_amount', 'value', 'price', 'sum'];
  for (let i = 0; i < keys.length; i++) { const v = pick(o[keys[i]]); if (v !== null) return v; }
  return null;
}
// seller_price в начислении товара — сумма по предельной цене заказа.
function buyoutLimitPrices_(posting) {
  const products = posting && posting.products;
  if (!Array.isArray(products) || !products.length) return [];
  const rows = products.map(function (p) {
    const qty = Math.abs(Number(p.quantity));
    const amount = finAmount_({ amount: p.commission && p.commission.seller_price });
    return p.sku && Number.isInteger(qty) && qty > 0 && amount !== null && amount !== 0
      ? [String(p.sku), Math.abs(amount), qty] : null;
  });
  return rows.every(Boolean) ? rows : [];
}
function collectFinance_(cab, dates, agg, started, done) {
  const headers = sellerHeaders_(cab);
  if (!headers) return 0;
  const types = accrualTypes_(cab);
  const add = function (d, sku, name, amount, qty) {
    if (!amount && !qty) return;
    const k = [cab.id, d, sku, name].join('|');
    const r = agg[k] || (agg[k] = [cab.id, d, sku, name, 0, 0]);
    r[4] += amount; r[5] += qty;
  };
  const nameOf = function (id, fallback) { return types[String(id)] || fallback || ('Статья ' + id); };
  const adjustment = /^пересч[её]т стоимости услуг(?:$|[ (])/i;
  let n = 0, sampled = false;
  const names = {};
  for (let di = 0; di < dates.length; di++) {
    const d = dates[di];
    if (Date.now() - started > 280000) { Logger.log('Финансы ' + cab.id + ': время вышло на ' + d + ', остальные дни — в следующий запуск'); break; }
    let lastId = '', ok = true;
    for (let page = 0; page < 100; page++) {
      let data;
      try {
        data = fetchJson_('https://api-seller.ozon.ru/v1/finance/accrual/by-day', {
          method: 'post', contentType: 'application/json', headers: headers,
          payload: JSON.stringify({ date: d, last_id: lastId, limit: 1000 }),
        }, 'Финансы');
      } catch (e) { Logger.log('Финансы ' + cab.id + ' ' + d + ': ' + e.message); ok = false; break; }
      const res = data.result || data;
      const list = res.accruals || res.items || res.operations;
      if (!Array.isArray(list)) {
        Logger.log('Финансы ' + cab.id + ' ' + d + ': нет списка начислений, прежние данные сохранены');
        ok = false;
        break;
      }
      if (!sampled && list.length) { sampled = true; Logger.log('Финансы ' + cab.id + ': пример записи ' + JSON.stringify(list[0]).slice(0, 2500)); }
      list.forEach(function (rec) {
        n++;
        const total = finAmount_({ amount: rec.total_amount }) || 0;
        let found = 0;
        // SKU записи (если товар один) — для статей вне блока товаров.
        const recSkus = [];
        const collectSkus = function (o) {
          if (Array.isArray(o)) { o.forEach(collectSkus); return; }
          if (!o || typeof o !== 'object') return;
          if (o.sku) recSkus.push(String(o.sku));
          Object.keys(o).forEach(function (k) { if (typeof o[k] === 'object') collectSkus(o[k]); });
        };
        collectSkus(rec);
        const uniq = recSkus.filter(function (v, i, a) { return a.indexOf(v) === i; });
        const recSku = uniq.length === 1 ? uniq[0] : '';
        let qty = 0;
        // Новый тип начисления может прийти с названием и суммой без type_id.
        // Остаток записи сам по себе не доказывает, что это пересчёт услуг.
        const adjustmentOf = function (o) {
          if (d < '2026-12-01') return false;
          const name = o.type_id !== undefined ? nameOf(o.type_id, o.name || o.type_name) : (o.name || o.type_name || o.title || '');
          return adjustment.test(String(name).trim());
        };
        const hasTyped = function (o) {
          if (!o || typeof o !== 'object') return false;
          if (Array.isArray(o)) return o.some(hasTyped);
          if ((o.type_id !== undefined || adjustmentOf(o)) && finAmount_(o) !== null) return true;
          return Object.keys(o).some(function (k) { return typeof o[k] === 'object' && hasTyped(o[k]); });
        };
        // Схема (FBO/FBS) — к названиям продажи и комиссии: комиссия у FBS
        // зависит от скорости отгрузки и отличается от FBO.
        const sch = rec.posting && rec.posting.delivery_schema ? ' ' + String(rec.posting.delivery_schema).toUpperCase() : '';
        const walk = function (o, sku, key, pq) {
          if (Array.isArray(o)) { o.forEach(function (x) { walk(x, sku, key, pq); }); return; }
          if (!o || typeof o !== 'object') return;
          if (o.sku) { sku = String(o.sku); pq = Number(o.quantity) || 1; if (key === 'products' || key === 'items') qty += pq; }
          const inner = Object.keys(o).some(function (k) { return typeof o[k] === 'object' && k !== 'total_amount' && hasTyped(o[k]); });
          const v = finAmount_(o);
          const isAdjustment = adjustmentOf(o);
          if (!inner && v !== null && (o.type_id !== undefined || key === 'commission' || isAdjustment)) {
            const nm = isAdjustment ? 'Пересчёт стоимости услуг' : o.type_id !== undefined ? nameOf(o.type_id, o.name) : 'Комиссия' + sch;
            // Количество у услуг по товару — чтобы считать стоимость одной поездки.
            names[nm] = true; found += v; add(d, sku || recSku, nm, v, isAdjustment ? 0 : pq || 0);
            return;
          }
          Object.keys(o).forEach(function (k) { if (k !== 'total_amount' && typeof o[k] === 'object') walk(o[k], sku, k, pq); });
        };
        walk(rec, '', '', 0);
        const rest = total - found;
        if (Math.abs(rest) > 0.01) {
          const cat = String(rec.accrued_category || '');
          let nm;
          if (cat === 'POSTING' || /posting/i.test(cat)) {
            nm = (rest > 0 ? 'Продажа' : 'Возврат выручки') + sch;
            if (cab.id !== 'licio' && d >= '2026-12-01') {
              buyoutLimitPrices_(rec.posting).forEach(function (r) {
                add(d, r[0], rest > 0 ? 'Предельная цена выкупа' : 'Предельная цена возврата', r[1], r[2]);
              });
            }
          } else nm = rec.type_id !== undefined ? nameOf(rec.type_id, rec.name) : (rec.name || cat || 'Прочее');
          names[nm] = true;
          const sk = uniq.length ? uniq : [''];
          sk.forEach(function (x) { add(d, x, nm, rest / sk.length, /^Продажа/.test(nm) ? (qty || 1) / sk.length : /^Возврат выручки/.test(nm) ? -(qty || 1) / sk.length : 0); });
        }
      });
      const nextId = res.last_id || '';
      if (!nextId || !list.length) break;
      if (nextId === lastId || page === 99 || Date.now() - started > 280000) {
        Logger.log('Финансы ' + cab.id + ' ' + d + ': получены не все страницы, прежние данные сохранены');
        ok = false;
        break;
      }
      lastId = nextId;
      Utilities.sleep(150);
    }
    if (ok) done[d] = true;
  }
  Logger.log('Финансы ' + cab.id + ': записей ' + n + ', типов в справочнике ' + Object.keys(types).length + '; статьи: ' + Object.keys(names).slice(0, 40).join(', '));
  return n;
}
// Даты, собранные полностью, заменяются целиком; остальные не трогаем.
function replaceDates_(sheetName, headers, rows, done, dateCol, cabinets) {
  const sh = getSheet_(sheetName);
  const last = sh.getLastRow();
  const cutoff = mskDate_(sheetName === SHEET_NAMES.finance ? 124 : RETENTION_DAYS);
  let old = [];
  if (last > 1) {
    old = sh.getRange(2, 1, last - 1, headers.length).getValues().filter(function (r) {
      const d = r[dateCol] instanceof Date ? Utilities.formatDate(r[dateCol], 'GMT+3', 'yyyy-MM-dd') : String(r[dateCol]).slice(0, 10);
      return d && d >= cutoff && (!done[d] || cabinets && !cabinets.has(String(r[0])));
    });
  }
  const fresh = rows.filter(function (r) { return done[r[dateCol]]; });
  writeRows_(sheetName, headers, old.concat(fresh));
  return old.length + fresh.length;
}
// Каждые 6 часов — последние 5 дней. Первый раз запустите syncFinanceFull —
// заполнит 30 дней (если не успеет за один прогон, сам продолжит через минуту).
function syncFinance(days) {
  const window = typeof days === 'number' ? days : 5;
  const dates = [];
  for (let i = window - 1; i >= 0; i--) dates.push(mskDate_(i));
  runFinance_(dates);
}
// Разные триггеры пишут в один лист Finance. Снимок за день не должен
// перезаписывать данные, пока параллельно собирается другой снимок.
function withFinanceLock_(fn) {
  const lock = LockService.getDocumentLock() || LockService.getScriptLock();
  if (!lock.tryLock(1500)) {
    Logger.log('Финансы уже собираются, повторю позже');
    return false;
  }
  try { fn(); } finally { lock.releaseLock(); }
  return true;
}
function runFinance_(dates, todayOnly) {
  return withFinanceLock_(function () { collectFinanceDates_(dates, todayOnly); });
}
function collectFinanceDates_(dates, todayOnly) {
  const started = Date.now();
  const agg = {};
  const doneBy = {};
  const cabinets = getCabinets_().filter(sellerHeaders_);
  if (!cabinets.length) return;
  cabinets.forEach(function (cab) {
    doneBy[cab.id] = {};
    try { collectFinance_(cab, dates, agg, started, doneBy[cab.id]); } catch (e) { Logger.log('Финансы ' + cab.id + ': ' + e.message); }
  });
  // День считается собранным, если собран во всех кабинетах.
  const cabs = Object.keys(doneBy);
  const done = {};
  dates.forEach(function (d) { if (cabs.every(function (c) { return doneBy[c][d]; })) done[d] = true; });
  const rows = Object.keys(agg).map(function (k) { const r = agg[k]; r[4] = Math.round(r[4] * 100) / 100; r[5] = Math.round(r[5] * 100) / 100; return r; });
  if (todayOnly) {
    const date = dates[0];
    const fresh = rows.filter(function (row) { return doneBy[row[0]][date]; });
    const updated = new Set(fresh.map(function (row) { return row[0]; }));
    if (updated.size) replaceDates_(SHEET_NAMES.finance, FINANCE_HEADERS, fresh, { [date]: true }, 1, updated);
    Logger.log('Сегодняшние начисления: обновлено кабинетов ' + updated.size + ' из ' + cabinets.length);
    return;
  }
  const total = replaceDates_(SHEET_NAMES.finance, FINANCE_HEADERS, rows, done, 1);
  const left = dates.filter(function (d) { return !done[d]; });
  Logger.log('syncFinance: дней собрано ' + Object.keys(done).length + ' из ' + dates.length + ', строк ' + rows.length + ' (всего во вкладке ' + total + ')');
  const props = PropertiesService.getScriptProperties();
  if (left.length && left.length < dates.length) {
    props.setProperty('FIN_PENDING', JSON.stringify(left));
    ScriptApp.newTrigger('syncFinanceContinue').timeBased().after(60 * 1000).create();
    Logger.log('Остальные ' + left.length + ' дн. — продолжу через минуту автоматически');
  } else props.deleteProperty('FIN_PENDING');
}
function syncFinanceContinue() {
  const locked = withFinanceLock_(function () {
    ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncFinanceContinue') ScriptApp.deleteTrigger(t); });
    const left = JSON.parse(PropertiesService.getScriptProperties().getProperty('FIN_PENDING') || '[]');
    if (left.length) collectFinanceDates_(left, false);
  });
  if (!locked) ScriptApp.newTrigger('syncFinanceContinue').timeBased().after(60 * 1000).create();
}
// Быстрая полная загрузка — 45 дней; расширенная история для плана загружается отдельно.
function syncFinanceFull() { syncFinance(45); }
// Разовая дозагрузка для общего плана: три прошлых календарных месяца
// и уже завершённые дни текущего. Продолжения использует runFinance_.
function syncFinancePlanHistory() {
  if (getCabinets_().some(function (c) { return c.id === 'licio'; })) throw new Error('Дозагрузка общего плана — только в проектах Defly, NABauto, Alex, Fullgas и Accent. Licio не включён.');
  const start = new Date(mskDate_(0).slice(0, 7) + '-01T00:00:00Z');
  start.setUTCMonth(start.getUTCMonth() - 3);
  const to = mskDate_(1), dates = [];
  for (let d = start; d.toISOString().slice(0, 10) <= to; d = new Date(d.getTime() + 86400000)) dates.push(d.toISOString().slice(0, 10));
  runFinance_(dates);
}

// ---------- Запись в таблицу ----------
function getSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}

function writeRows_(sheetName, headers, rows) {
  const sh = getSheet_(sheetName);
  sh.clearContents();
  const all = [headers].concat(rows.map(function (r) {
    // Строки старого формата (меньше колонок) дополняем пустыми — иначе
    // setValues падает при добавлении новой колонки в шапку.
    const row = r.slice(0, headers.length);
    while (row.length < headers.length) row.push('');
    return row.map(function (v) { return (v === null || v === undefined) ? '' : String(v); });
  }));
  const range = sh.getRange(1, 1, all.length, headers.length);
  // Текстовый формат ДО записи значений — иначе Таблицы превратят длинные
  // ID кампаний/SKU в "1.23E+12", а даты — в локальный формат дат.
  range.setNumberFormat('@');
  range.setValues(all);
}

function readSheetAsMap_(sheetName, keyCols) {
  const sh = getSheet_(sheetName);
  const values = sh.getDataRange().getValues();
  const map = {};
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row.length || row.every(function (v) { return v === ''; })) continue;
    const key = keyCols.map(function (c) { return String(row[c] === undefined ? '' : row[c]); }).join('|');
    map[key] = row;
  }
  return map;
}

// Сливает новые строки в уже существующие во вкладке (по ключевым колонкам),
// не трогая остальную историю, и подрезает слишком старые даты, чтобы
// вкладка не росла бесконечно.
function mergeIntoSheet_(sheetName, headers, newRows, keyCols, dateCol) {
  const map = readSheetAsMap_(sheetName, keyCols);
  newRows.forEach(function (row) {
    const key = keyCols.map(function (c) { return String(row[c]); }).join('|');
    map[key] = row;
  });
  let rows = Object.keys(map).map(function (k) { return map[k]; });
  if (dateCol !== undefined) {
    const cutoff = mskDate_(RETENTION_DAYS);
    rows = rows.filter(function (r) { return String(r[dateCol]) >= cutoff; });
  }
  writeRows_(sheetName, headers, rows);
}

// true, если с прошлого раза прошло не меньше hours часов (и отмечает запуск).
function dueEvery_(key, hours) {
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('last_' + key) || 0);
  if (Date.now() - last < hours * 3600 * 1000) return false;
  props.setProperty('last_' + key, String(Date.now()));
  return true;
}

// ---------- Точки входа ----------
function syncRecent() {
  const cabinets = getCabinets_();
  if (!cabinets.length) { Logger.log('Нет настроенных кабинетов — проверьте Свойства скрипта.'); return; }
  // ID компании Ozon (= Client-Id Seller API, не секрет) — сервису, чтобы плагин
  // «Соинвест» собирал цены на сайте и по этому магазину.
  try { writeRows_('Cabinets', ['cabinet', 'client_id'], cabinets.filter(function (c) { return c.sellerClientId; }).map(function (c) { return [c.id, c.sellerClientId]; })); } catch (e) { Logger.log('Cabinets: ' + e.message); }
  // Цены и комиссии — каждые 30 минут (несколько быстрых запросов): кнопка
  // «Обновить цены» в сервисе забирает их из таблицы, как «Обновить» в рекламе.
  try { syncPrices(); } catch (e) { Logger.log('Цены и комиссии: ' + e.message); }
  const analytics = [], stocks = [], campaigns = [], stats = [], campaignSkus = [];
  const skuStats = [], cpoProducts = [], cpcBids = [];
  const from = mskDate_(ANALYTICS_WINDOW_DAYS_RECENT - 1), to = mskDate_(0);
  cabinets.forEach(function (cab) {
    try { collectAnalyticsWindow_(cab, from, to, analytics, Date.now() + 90000); } catch (e) { Logger.log('Аналитика ' + cab.id + ': ' + e.message); }
    try { collectStocks_(cab, stocks); } catch (e) { Logger.log('Остатки ' + cab.id + ': ' + e.message); }
    let withSpend = null;
    try { withSpend = collectCampaignsAndStats_(cab, from, to, campaigns, stats, campaignSkus); } catch (e) { Logger.log('Кампании/расход ' + cab.id + ': ' + e.message); }
    try { collectSkuStats_(cab, withSpend, skuStats); } catch (e) { Logger.log('Статистика по товарам ' + cab.id + ': ' + e.message); }
    // Статус ОЗЗ и ставки меняются редко — проверяем раз в 2 часа (экономим
    // суточный лимит времени работы скрипта у Google).
    if (dueEvery_('slow_' + cab.id, 2)) {
      try { collectCpoProducts_(cab, cpoProducts); } catch (e) { Logger.log('Оплата за заказ (товары) ' + cab.id + ': ' + e.message); }
      try { collectCpcBids_(cab, withSpend, cpcBids); } catch (e) { Logger.log('Ставки ' + cab.id + ': ' + e.message); }
    }
  });
  mergeIntoSheet_(SHEET_NAMES.skuStats, SKU_STATS_HEADERS, skuStats, [0, 1, 2, 3], 1);
  if (cpoProducts.length) writeRows_(SHEET_NAMES.cpoProducts, CPO_PRODUCTS_HEADERS, cpoProducts);
  if (cpcBids.length) writeRows_(SHEET_NAMES.cpcBids, CPC_BIDS_HEADERS, cpcBids);
  mergeIntoSheet_(SHEET_NAMES.analytics, ANALYTICS_HEADERS, analytics, [0, 1, 2], 1);
  if (stocks.length) writeRows_(SHEET_NAMES.stocks, STOCKS_HEADERS, stocks); // текущий снэпшот — перезаписываем целиком
  mergeIntoSheet_(SHEET_NAMES.campaigns, CAMPAIGNS_HEADERS, campaigns, [0, 1]);
  mergeIntoSheet_(SHEET_NAMES.stats, STATS_HEADERS, stats, [0, 1, 2], 1);
  mergeIntoSheet_(SHEET_NAMES.campaignSkus, CAMPAIGN_SKUS_HEADERS, campaignSkus, [0, 1, 2]);
  Logger.log('syncRecent: аналитика ' + analytics.length + ', остатки ' + stocks.length + ', кампании ' + campaigns.length + ', статистика ' + stats.length + ', товары РК ' + campaignSkus.length
    + ', по товарам ' + skuStats.length + ', оплата за заказ ' + cpoProducts.length + ', ставки ' + cpcBids.length);
}

function syncDaily() {
  const cabinets = getCabinets_();
  if (!cabinets.length) { Logger.log('Нет настроенных кабинетов — проверьте Свойства скрипта.'); return; }

  const catalog = [];
  cabinets.forEach(function (cab) {
    try { collectCatalog_(cab, catalog); } catch (e) { Logger.log('Каталог ' + cab.id + ': ' + e.message); }
  });
  if (catalog.length) writeRows_(SHEET_NAMES.catalog, CATALOG_HEADERS, catalog);

  const analytics = [], stats = [], campaigns = [], skuStatsFull = [];
  const fromA = mskDate_(ANALYTICS_WINDOW_DAYS_FULL - 1), toA = mskDate_(0);
  const fromS = mskDate_(STATS_WINDOW_DAYS_FULL - 1), toS = mskDate_(0);
  cabinets.forEach(function (cab) {
    // Без Premium — 1 запрос в минуту: берём 8 дней (≈ 2 страницы), старше докачивает syncAnalyticsHistory.
    try { collectAnalyticsWindow_(cab, noPremium_(cab) ? mskDate_(7) : fromA, toA, analytics, Date.now() + 150000); } catch (e) { Logger.log('Аналитика(полная) ' + cab.id + ': ' + e.message); }
    let withSpend = null;
    try { withSpend = collectCampaignsAndStats_(cab, fromS, toS, campaigns, stats); } catch (e) { Logger.log('Кампании(полные) ' + cab.id + ': ' + e.message); }
  });
  mergeIntoSheet_(SHEET_NAMES.analytics, ANALYTICS_HEADERS, analytics, [0, 1, 2], 1);
  mergeIntoSheet_(SHEET_NAMES.stats, STATS_HEADERS, stats, [0, 1, 2], 1);
  mergeIntoSheet_(SHEET_NAMES.campaigns, CAMPAIGNS_HEADERS, campaigns, [0, 1]);
  Logger.log('syncDaily: каталог ' + catalog.length + ', аналитика ' + analytics.length + ', кампании ' + campaigns.length + ', статистика ' + stats.length);
  try { syncCpoOrders(30); } catch (e) { Logger.log('CPO-отчёт (30 дн): ' + e.message); }
  try { syncPrices(); } catch (e) { Logger.log('Цены и комиссии: ' + e.message); }
}

// Выполнить один раз вручную — поставит оба триггера по расписанию.

// ── Учёт времени работы скрипта ──────────────────────────────────────────
// Google ограничивает суммарное время работы триггеров за сутки (обычный
// аккаунт — 90 мин, рабочий Google Workspace — 6 ч, на пользователя, все его
// скрипты вместе). Триггеры вызывают обёртки T_*, которые засекают время и
// пишут итог по дням во вкладку «Runtime»: дата, всего минут, по функциям.
function timed_(name, fn) {
  const t0 = Date.now();
  try { return fn(); } finally {
    try {
      const sec = Math.round((Date.now() - t0) / 1000);
      const lock = LockService.getScriptLock(); lock.waitLock(20000);
      try {
        const props = PropertiesService.getScriptProperties();
        const all = JSON.parse(props.getProperty('RUNTIME') || '{}');
        const d = mskDate_(0);
        all[d] = all[d] || {}; all[d][name] = (all[d][name] || 0) + sec;
        const days = Object.keys(all).sort();
        while (days.length > 14) delete all[days.shift()];
        props.setProperty('RUNTIME', JSON.stringify(all));
        const ss = SpreadsheetApp.getActiveSpreadsheet();
        const sh = ss.getSheetByName('Runtime') || ss.insertSheet('Runtime');
        const rows = Object.keys(all).sort().reverse().map(function (k) {
          const m = all[k], tot = Object.keys(m).reduce(function (a, f) { return a + m[f]; }, 0);
          const det = Object.keys(m).sort(function (a, b) { return m[b] - m[a]; }).map(function (f) { return f + ' ' + Math.round(m[f] / 60) + ' мин'; }).join(', ');
          return [k, Math.round(tot / 60), det];
        });
        sh.clearContents();
        sh.getRange(1, 1, rows.length + 1, 3).setValues([['date', 'total_min', 'by_function']].concat(rows));
      } finally { lock.releaseLock(); }
    } catch (e) { Logger.log('Runtime: ' + e); }
  }
}
function T_syncOrders() { return timed_('syncOrders', syncOrders); }
function T_syncRecent() { return timed_('syncRecent', syncRecent); }
function T_syncCpoOrders() { return timed_('syncCpoOrders', syncCpoOrders); }
function T_syncDaily() { return timed_('syncDaily', syncDaily); }
function T_syncSkuHistory() { return timed_('syncSkuHistory', syncSkuHistory); }
function T_syncGeo() { return timed_('syncGeo', syncGeo); }
function T_syncFinance() { return timed_('syncFinance', syncFinance); }
function syncFinanceToday() { return runFinance_([mskDate_(0)], true); }
function T_syncFinanceToday() { return timed_('syncFinanceToday', syncFinanceToday); }

// Можно запустить отдельно после вставки новой версии скрипта.
function setupFinanceTodayTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'T_syncFinanceToday') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('T_syncFinanceToday').timeBased().everyHours(2).create();
}
function T_syncStocksWh() { return timed_('syncStocksWh', syncStocksWh); }
function T_compactQueries() { return timed_('compactQueries', compactQueries); }
function T_syncQueries() { return timed_('syncQueries', syncQueriesDaily); }
// Ежедневный сбор: вчера и позавчера (и пропущенные дни за 3 дня). Если не
// успел за один запуск — сам ставит продолжение через минуту (до 6 раз).
function syncQueriesDaily() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncQueriesDaily') ScriptApp.deleteTrigger(t); });
  const props = PropertiesService.getScriptProperties();
  const today = mskDate_(0);
  const runs = props.getProperty('QUERIES_DAY') === today ? Number(props.getProperty('QUERIES_DAY_RUNS') || 0) + 1 : 1;
  props.setProperty('QUERIES_DAY', today); props.setProperty('QUERIES_DAY_RUNS', String(runs));
  // Продолжение не перезагружает дни, уже записанные первым запуском.
  const left = syncQueries(runs === 1 ? 2 : 3, runs > 1);
  if (left > 0 && runs < 6) {
    ScriptApp.newTrigger('syncQueriesDaily').timeBased().after(60 * 1000).create();
    Logger.log('syncQueriesDaily: не успел (' + left + '), продолжу через минуту');
  }
  return left;
}
function T_syncAnalyticsHistory() { return timed_('syncAnalyticsHistory', syncAnalyticsHistory); }
function T_syncMonthly() { return timed_('syncMonthly', syncMonthly); }

// ── Проверка, какие методы Ozon доступны магазину (без Premium и т.п.) ──
// Запустите probeOzonApi вручную и пришлите «Журнал выполнения».
function probeOzonApi() {
  getCabinets_().forEach(function (cab) {
    const h = sellerHeaders_(cab);
    if (!h) { Logger.log(cab.id + ': нет ключей Seller API'); return; }
    const from = mskDate_(7), to = mskDate_(1);
    function tryCall(name, url, body) {
      try {
        const resp = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: h, payload: JSON.stringify(body), muteHttpExceptions: true });
        const txt = resp.getContentText();
        Logger.log(cab.id + ' · ' + name + ': HTTP ' + resp.getResponseCode() + ' · ' + txt.slice(0, 350));
        return resp.getResponseCode() === 200 ? JSON.parse(txt) : null;
      } catch (e) { Logger.log(cab.id + ' · ' + name + ': ' + e.message); return null; }
    }
    const sum = function (d) { const rows = (d && d.result && d.result.data) || []; let u = 0, r = 0; rows.forEach(function (x) { u += Number(x.metrics[0]) || 0; r += Number(x.metrics[1]) || 0; }); return 'строк ' + rows.length + ', шт ' + u + ', ₽ ' + Math.round(r); };
    let d = tryCall('analytics sku×day (units, revenue)', 'https://api-seller.ozon.ru/v1/analytics/data', { date_from: from, date_to: to, metrics: ['ordered_units', 'revenue'], dimension: ['sku', 'day'], limit: 1000, offset: 0 });
    Logger.log('   → ' + sum(d));
    Utilities.sleep(61000);
    d = tryCall('analytics day (units, revenue)', 'https://api-seller.ozon.ru/v1/analytics/data', { date_from: from, date_to: to, metrics: ['ordered_units', 'revenue'], dimension: ['day'], limit: 1000, offset: 0 });
    Logger.log('   → ' + sum(d));
    Utilities.sleep(61000);
    d = tryCall('analytics sku (units, revenue)', 'https://api-seller.ozon.ru/v1/analytics/data', { date_from: from, date_to: to, metrics: ['ordered_units', 'revenue'], dimension: ['sku'], limit: 1000, offset: 0 });
    Logger.log('   → ' + sum(d));
    const since = new Date(Date.now() - 3 * 86400000).toISOString(), now = new Date().toISOString();
    tryCall('FBO v2 list', 'https://api-seller.ozon.ru/v2/posting/fbo/list', { dir: 'ASC', filter: { since: since, to: now, status: '' }, limit: 5, offset: 0, with: { financial_data: true } });
    tryCall('FBO v3 list', 'https://api-seller.ozon.ru/v3/posting/fbo/list', { dir: 'ASC', filter: { since: since, to: now, status: '' }, limit: 5, offset: 0, with: { financial_data: true } });
    tryCall('FBS v3 list', 'https://api-seller.ozon.ru/v3/posting/fbs/list', { dir: 'ASC', filter: { since: since, to: now, status: '' }, limit: 5, offset: 0, with: { financial_data: true } });
    tryCall('Отчёт по отправлениям (создать)', 'https://api-seller.ozon.ru/v1/report/postings/create', { filter: { processed_at_from: since, processed_at_to: now, delivery_schema: ['fbo'] }, language: 'DEFAULT' });
  });
}

function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const fn = t.getHandlerFunction();
    const base = fn.replace(/^T_/, '');
    if (['syncRecent', 'syncDaily', 'syncOrders', 'syncCpoOrders', 'syncSkuHistory', 'syncGeo', 'syncFinance', 'syncStocksWh', 'syncQueries', 'syncMonthly', 'compactQueries', 'syncQueriesFull', 'syncQueriesDaily'].indexOf(base) !== -1) ScriptApp.deleteTrigger(t);
  });
  // У бесплатного аккаунта Google суммарное время работы триггеров
  // ограничено (около 90 минут в сутки) — поэтому расписание пореже.
  // Свойство LIGHT=1 (таблица малых магазинов на обычном Gmail, лимит 90 мин в
  // сутки): заказы раз в 30 мин, свежие данные раз в час.
  const light = PropertiesService.getScriptProperties().getProperty('LIGHT') === '1';
  // LIGHT: всё реже — чтобы уложиться в 90 мин в сутки обычного Gmail.
  if (light) ScriptApp.newTrigger('T_syncOrders').timeBased().everyHours(1).create();
  else ScriptApp.newTrigger('T_syncOrders').timeBased().everyMinutes(10).create();
  if (light) ScriptApp.newTrigger('T_syncRecent').timeBased().everyHours(1).create();
  else ScriptApp.newTrigger('T_syncRecent').timeBased().everyMinutes(30).create();
  ScriptApp.newTrigger('T_syncCpoOrders').timeBased().everyHours(light ? 6 : 3).create();
  ScriptApp.newTrigger('T_syncDaily').timeBased().atHour(4).everyDays(1).create();
  ScriptApp.newTrigger('T_syncSkuHistory').timeBased().atHour(5).everyDays(1).create();
  ScriptApp.newTrigger('T_syncGeo').timeBased().everyHours(light ? 6 : 3).create();
  ScriptApp.newTrigger('T_syncFinance').timeBased().everyHours(light ? 12 : 6).create();
  setupFinanceTodayTrigger();
  ScriptApp.newTrigger('T_syncStocksWh').timeBased().everyHours(light ? 6 : 2).create();
  if (!light) ScriptApp.newTrigger('T_compactQueries').timeBased().atHour(5).nearMinute(30).everyDays(1).create();
  if (!light) ScriptApp.newTrigger('T_syncQueries').timeBased().atHour(6).everyDays(1).create(); // поисковые запросы — только с Premium
  ScriptApp.newTrigger('T_syncMonthly').timeBased().atHour(7).everyDays(1).create();
  Logger.log('Триггеры поставлены: syncOrders каждые 10 мин, syncRecent каждые 30 мин, syncCpoOrders каждые 3 часа, syncDaily в 4:00, syncSkuHistory в 5:00, syncGeo каждые 3 часа, сегодняшние начисления каждые 2 часа, сверка пяти дней каждые ' + (light ? 12 : 6) + ' ч.');
}

// ── История расхода «оплаты за клик» по каждому товару и дню ─────────────
// Быстрый метод statistics/products/sku отдаёт только вчера и сегодня
// (Ozon: "date range must contain only today or yesterday"). За прошлые дни —
// асинхронный отчёт по кампаниям (POST /api/client/statistics/json,
// groupBy=DATE, до 62 дней): в нём строки по каждому товару за каждый день.
// Запускается раз в сутки (триггер syncSkuHistory) и вручную.
function parseCampaignReport_(cab, text, out) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { Logger.log('Отчёт по кампаниям: не JSON. Начало: ' + text.slice(0, 300)); return 0; }
  // Ожидаем {"<id кампании>": {"report": {"rows": [...]}}}; на всякий случай
  // ищем массив строк и в других местах.
  const groups = [];
  Object.keys(obj || {}).forEach(function (k) {
    const v = obj[k];
    if (v && typeof v === 'object' && v.report && Array.isArray(v.report.rows)) groups.push([k, v.report.rows]);
  });
  if (!groups.length) { const rows = findRows_(obj, 0); if (rows) groups.push(['', rows]); }
  // В отчёте строка на каждый поисковый запрос, поэтому на один товар за
  // день по одной кампании строк бывает несколько — складываем их.
  const agg = {};
  let logged = false, campsWithRows = 0;
  groups.forEach(function (g) {
    const rows = g[1];
    if (!rows.length) return;
    campsWithRows++;
    const keys = Object.keys(rows[0]);
    if (!logged) { Logger.log('Отчёт по кампаниям: колонки ' + JSON.stringify(keys)); logged = true; }
    const kDate = pickKey_(keys, [/^date$/, /дата/, /date/], /created/);
    const kSku = pickKey_(keys, [/^sku$/, /sku/]);
    const kExp = pickKey_(keys, [/moneyspent/, /expense/, /расход/, /spent/]);
    const kViews = pickKey_(keys, [/^views$/, /показ/, /views/]);
    const kClicks = pickKey_(keys, [/^clicks$/, /клик/, /clicks/]);
    const kCart = pickKey_(keys, [/tocart/, /корзин/, /cart/]);
    const kOrders = pickKey_(keys, [/^orders$/, /^заказы/, /orders/], /money|руб|sum|стоим/);
    const kSales = pickKey_(keys, [/ordersmoney/, /sales/, /выручк|заказы, ₽|стоимость заказов/]);
    const kCamp = pickKey_(keys, [/campaignid|campaign_id/, /кампан/]);
    if (!kDate || !kSku || !kExp) { Logger.log('Отчёт по кампаниям: не распознал колонки — пришлите журнал Claude'); return; }
    rows.forEach(function (r) {
      const date = normDate_(r[kDate]);
      if (!date || !r[kSku]) return;
      const camp = String(g[0] || (kCamp ? r[kCamp] : '') || '');
      const key = date + '|' + camp + '|' + r[kSku];
      const a = agg[key] || (agg[key] = { date: date, camp: camp, sku: String(r[kSku]), v: 0, c: 0, t: 0, o: 0, s: 0, e: 0 });
      a.v += kViews ? parseRuNumber_(r[kViews]) : 0;
      a.c += kClicks ? parseRuNumber_(r[kClicks]) : 0;
      a.t += kCart ? parseRuNumber_(r[kCart]) : 0;
      a.o += kOrders ? parseRuNumber_(r[kOrders]) : 0;
      a.s += kSales ? parseRuNumber_(r[kSales]) : 0;
      a.e += parseRuNumber_(r[kExp]);
    });
  });
  let n = 0, noCamp = 0, spend = 0;
  Object.keys(agg).forEach(function (k) {
    const a = agg[k];
    if (!a.camp) noCamp++;
    spend += a.e;
    out.push([cab.id, a.date, a.camp, a.sku, a.v, a.c, a.t, a.o, a.s, Math.round(a.e * 100) / 100, a.c > 0 ? Math.round(a.e / a.c * 100) / 100 : 0]);
    n++;
  });
  Logger.log('  кампаний со строками ' + campsWithRows + ', товаро-дней ' + n + ', расход ' + Math.round(spend) + ' ₽' + (noCamp ? ', БЕЗ id кампании: ' + noCamp : ''));
  return n;
}

// Если кампаний много и не успели за один запуск (лимит Apps Script 6 мин),
// продолжение запускается само через минуту с того же места.
function syncSkuHistoryContinue() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncSkuHistoryContinue') ScriptApp.deleteTrigger(t);
  });
  syncSkuHistory(30, true);
}

function syncSkuHistory(days, resume) {
  const window = typeof days === 'number' ? days : 30;
  const props = PropertiesService.getScriptProperties();
  if (!resume) props.deleteProperty('SKU_HIST_PROGRESS');
  const progress = JSON.parse(props.getProperty('SKU_HIST_PROGRESS') || '{}');
  const started = Date.now();
  let outOfTime = false;
  const rows = [];
  getCabinets_().forEach(function (cab) {
    if (outOfTime || !perfHeaders_(cab) || progress[cab.id] >= 1e9) return;
    let withSpend = null;
    try { withSpend = collectCampaignsAndStats_(cab, mskDate_(window - 1), mskDate_(0), [], []); } catch (e) { Logger.log('Кампании ' + cab.id + ': ' + e.message); return; }
    const cpc = (withSpend || []).filter(function (c) { return c.paymentType.toUpperCase() !== 'CPO'; }).map(function (c) { return c.id; });
    Logger.log('История по товарам ' + cab.id + ': кампаний с расходом ' + cpc.length);
    // По 10 кампаний в отчёте, отчёты — по очереди (Ozon не любит параллельные).
    for (let i = progress[cab.id] || 0; i < cpc.length; i += 10) {
      if (Date.now() - started > 240000) {
        progress[cab.id] = i;
        outOfTime = true;
        break;
      }
      const chunk = cpc.slice(i, i + 10);
      try {
        const text = runPerfReport_(cab, 'https://api-performance.ozon.ru/api/client/statistics/json',
          { campaigns: chunk, dateFrom: mskDate_(window - 1), dateTo: mskDate_(0), groupBy: 'DATE' }, 'Отчёт по кампаниям ' + cab.id);
        Logger.log('Отчёт по кампаниям ' + cab.id + ' (' + chunk.length + ' РК): строк ' + parseCampaignReport_(cab, text, rows));
      } catch (e) { Logger.log('Отчёт по кампаниям ' + cab.id + ': ' + e.message); }
    }
    if (!outOfTime) progress[cab.id] = 1e9; // кабинет готов
  });
  if (outOfTime) {
    props.setProperty('SKU_HIST_PROGRESS', JSON.stringify(progress));
    ScriptApp.newTrigger('syncSkuHistoryContinue').timeBased().after(60 * 1000).create();
    Logger.log('syncSkuHistory: не успели всё за один запуск — продолжу автоматически через минуту.');
  } else {
    props.deleteProperty('SKU_HIST_PROGRESS');
  }
  mergeIntoSheet_(SHEET_NAMES.skuStats, SKU_STATS_HEADERS, rows, [0, 1, 2, 3], 1);
  const ds = {};
  rows.forEach(function (r) { ds[r[1]] = true; });
  const list = Object.keys(ds).sort();
  Logger.log('syncSkuHistory: строк ' + rows.length + ', дней ' + list.length + (list.length ? ' (' + list[0] + ' … ' + list[list.length - 1] + ')' : ''));
}
