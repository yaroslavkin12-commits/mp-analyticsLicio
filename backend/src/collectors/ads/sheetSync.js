const axios = require('axios');
const { clusterOfWarehouse } = require('../../lib/warehouses');
const { campLabel } = require('../../lib/adZone');
const { query } = require('../../db');
const { bulkUpsert } = require('./ozonHttp');
const rowDiff = require('../../lib/rowDiff');
const { CABINETS } = require('../../config/cabinets');

// Запасной источник данных Ozon, когда прямые запросы с Render блокируются
// сетью (см. /api/netcheck). Google Apps Script (другой скрипт, живёт в
// Google Таблице пользователя — см. google-apps-script/ozon-sheet-sync.gs)
// ходит в Ozon со стороны Google и кладёт результат в таблицу; мы читаем её
// как обычный CSV (вкладка "Опубликовано"/доступна по ссылке — без
// служебного аккаунта и OAuth на нашей стороне).
//
// Используется как fallback: сначала всегда пробуем настоящий запрос к Ozon
// (см. jobs.js), и только если он падает — берём то, что успел собрать
// скрипт в таблице. Как только сеть разблокируется, всё само вернётся на
// прямой сбор, никаких ручных переключений не нужно.

// Таблица кабинета: ADS_SHEET_ID_<КАБИНЕТ> (отдельная таблица/скрипт, например
// для малых магазинов), иначе общая ADS_SHEET_ID (Defly и Licio).
function sheetId(cabinet) {
  const own = cabinet ? process.env[`ADS_SHEET_ID_${String(cabinet).toUpperCase()}`] : null;
  return own || (CABINETS[cabinet]?.sheetOnly ? null : process.env.ADS_SHEET_ID || null);
}

function csvUrl(sheetName, cabinet) {
  return `https://docs.google.com/spreadsheets/d/${sheetId(cabinet)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
}

// Простой CSV-парсер (с поддержкой кавычек/экранирования) — без внешней
// библиотеки, чтобы не тащить лишнюю зависимость ради одного маленького
// фида раз в 15-20 минут.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* пропускаем, перевод строки обработает \n */ }
    else field += c;
  }
  if(inQuotes)throw new Error('CSV-выгрузка оборвалась. Накопленная история не изменена.');
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => !(r.length === 1 && r[0] === ''));
}

// Обязательные колонки каждой вкладки. ВАЖНО: если вкладки с таким именем
// ещё нет, Google отдаёт по ссылке ПЕРВУЮ вкладку таблицы — без этой
// проверки мы прочитали бы, например, Analytics вместо CpoProducts.
const REQUIRED_COLUMNS = {
  // CpoOrders: order_date не обязателен (старая версия скрипта его не пишет).
  Catalog: ['offer_id', 'sku'],
  Cabinets: ['cabinet', 'client_id'],
  Analytics: ['date', 'sku', 'hits_view'],
  AnalyticsHistory: ['date', 'sku', 'hits_view'],
  AnalyticsOrders2026: ['cabinet', 'date', 'sku', 'orders_item', 'revenue'],
  PostingOrders2026: ['cabinet','date','sku','offer_id','orders','revenue'],
  Stocks: ['offer_id', 'fbo_present'],
  Campaigns: ['campaign_id', 'title'],
  Stats: ['campaign_id', 'spend'],
  CampaignSkus: ['campaign_id', 'checked_at'],
  Orders: ['posting_number', 'created_at'],
  SkuStats: ['campaign_id', 'expense', 'to_cart'],
  CpoProducts: ['enabled', 'bid_pct'],
  CpcBids: ['campaign_id', 'bid'],
  CpoOrders: ['order_id', 'promoted_sku', 'expense'],
  GeoOrders: ['cluster', 'qty', 'revenue'],
  Buyout: ['ordered', 'delivered', 'in_progress'],
  Prices: ['pct_fbo', 'fbo_deliv', 'acquiring'],
  Finance: ['name', 'amount', 'qty'],
  FinanceHistory2026: ['cabinet', 'date', 'sku', 'name', 'amount', 'qty'],
  StocksWh: ['warehouse', 'available', 'transit'],
  Queries: ['query', 'position', 'searches'],
  AnalyticsMonthly: ['month', 'revenue', 'orders'],
};

const HEAVY_TABS = ['Finance', 'FinanceHistory2026', 'AnalyticsOrders2026', 'PostingOrders2026', 'Buyout', 'GeoOrders', 'Prices', 'StocksWh', 'Queries', 'AnalyticsMonthly'];
// Короткий кэш вкладок (60 с): вкладка содержит оба кабинета, и при сборе
// Licio сразу после Defly её не нужно скачивать и разбирать второй раз.
const SHEET_CACHE = new Map();
// Performance API ADCars пока отдаёт кампании Defly. Seller API остаётся активным.
const ADS_TABS = new Set(['Campaigns', 'Stats', 'CampaignSkus', 'SkuStats', 'CpoOrders', 'CpoProducts', 'CpcBids']);
async function fetchSheetRows(sheetName, cabinet) {
  if (cabinet === 'adcars' && ADS_TABS.has(sheetName)) return [];
  const id = sheetId(cabinet);
  if (!id) return null; // ADS_SHEET_ID не настроен — считаем, что фоллбек не включён
  const ck = `${id}|${sheetName}`;
  const hit = SHEET_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 60000) return hit.p;
  const p = fetchSheetRowsRaw(sheetName, cabinet);
  SHEET_CACHE.set(ck, { at: Date.now(), p });
  p.catch(() => SHEET_CACHE.delete(ck));
  // Через минуту отпускаем память.
  setTimeout(() => { const h = SHEET_CACHE.get(ck); if (h && h.p === p) SHEET_CACHE.delete(ck); }, 61000).unref?.();
  return p;
}
async function fetchSheetRowsRaw(sheetName, cabinet) {
  const resp = await axios.get(csvUrl(sheetName, cabinet), { timeout: HEAVY_TABS.includes(sheetName) ? 90000 : 20000, responseType: 'text', maxContentLength: 100 * 1024 * 1024 });
  const rows = parseCsv(String(resp.data));
  if (!rows.length) return [];
  const headers = rows[0];
  const required = REQUIRED_COLUMNS[sheetName] || [];
  if (required.some(c => !headers.includes(c))) {
    // Вкладки ещё нет (скрипт не обновлён) — Google подсунул другую.
    return null;
  }
  return rows.slice(1).map(r => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = r[i] !== undefined ? r[i] : ''; });
    return obj;
  });
}

function num(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return isNaN(n) ? 0 : n;
}

async function syncCatalogFromSheet(cabinet) {
  const rows = await fetchSheetRows('Catalog', cabinet);
  if (rows === null) return { rows: 0 };
  const filtered = rows.filter(r => r.cabinet === cabinet && r.offer_id);
  // Пусто — не «успех»: иначе следующая попытка только через 6 ч (новый магазин,
  // скрипт ещё не собрал каталог). С ошибкой повтор через 10 мин.
  if (!filtered.length) throw new Error(`в Google-таблице нет каталога «${cabinet}» (вкладка Catalog) — запустите syncDaily в скрипте`);
  // Склейка Ozon (model_id объединённой карточки), дата создания и архив — колонки появились
  // в обновлённом скрипте; в старой таблице их нет — пишем как раньше.
  const ext = filtered.some(r => r.model_id !== undefined);
  if (ext) for (const c of ['model_id TEXT', 'model_count INT', 'created_ozon DATE', 'archived BOOLEAN']) await query(`ALTER TABLE ad_product_catalog ADD COLUMN IF NOT EXISTS ${c}`).catch(() => {});
  const dt = v => { const m = String(v || '').match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
  const out = filtered.map(r => [cabinet, 'ozon', r.offer_id, r.sku || null, r.product_name ? String(r.product_name).slice(0, 500) : null,
    ...(ext ? [r.model_id ? String(r.model_id) : null, r.model_count ? Math.round(num(r.model_count)) : null, dt(r.created_at), String(r.archived) === 'true' || r.archived === '1'] : []), new Date()]);
  // Ozon сменил SKU у артикула — старый запоминаем, чтобы история не оторвалась.
  const alias = require('../../lib/skuAlias');
  await alias.rememberChanged(cabinet, filtered.filter(r => r.sku).map(r => ({ offer_id: r.offer_id, sku: r.sku }))).catch(e => console.warn('[SKU]', e.message));
  await alias.backfill(cabinet);
  const saved = await bulkUpsert('ad_product_catalog',
    ['cabinet', 'platform', 'offer_id', 'sku', 'product_name', ...(ext ? ['model_id', 'model_count', 'created_ozon', 'archived'] : []), 'updated_at'],
    out, ['cabinet', 'platform', 'offer_id'], undefined, { diff: `catalog${ext ? '2' : ''}:${cabinet}`, skip: ['updated_at'] });
  console.log(`[SheetCatalog:${cabinet}] ${saved} (из Google-таблицы)`);
  return { rows: saved };
}

async function syncAnalyticsFromSheet(cabinet, { includeArchive = true } = {}) {
  const current = await fetchSheetRows('Analytics', cabinet);
  if (current === null && (!includeArchive || cabinet === 'licio')) return { rows: 0 };
  const cur = current || [];
  // История (вкладка AnalyticsHistory, её пишет syncAnalyticsHistory и не обрезает
  // по сроку хранения) + свежая вкладка. Пропущенная воронка в свежих
  // данных не должна затирать уже собранные показатели за тот же день.
  const funnelColumns = ['hits_view', 'hits_view_search', 'hits_view_pdp', 'hits_tocart', 'position_category'];
  const empty = value => value == null || String(value).trim() === '';
  const [hist, archive] = await Promise.all([
    fetchSheetRows('AnalyticsHistory', cabinet).catch(() => null),
    includeArchive && cabinet !== 'licio' ? fetchSheetRows('AnalyticsOrders2026', cabinet) : Promise.resolve(null),
  ]);
  let rows = cur;
  if (hist?.length || archive?.length) {
    const m = new Map();
    // Архив заказов дополняет прежнюю дневную аналитику, не затирая воронку.
    for (const r of archive || []) if (r.cabinet === cabinet) m.set(r.cabinet + '|' + r.date + '|' + r.sku, r);
    for (const r of hist || []) m.set(r.cabinet + '|' + r.date + '|' + r.sku, r);
    for (const r of cur) {
      const key = r.cabinet + '|' + r.date + '|' + r.sku;
      const prev = m.get(key);
      if (!prev || cabinet === 'licio') { m.set(key, r); continue; }
      const merged = { ...r };
      for (const col of funnelColumns) if (empty(merged[col])) merged[col] = prev[col];
      m.set(key, merged);
    }
    rows = [...m.values()];
  }
  const mine = rows.filter(r => r.cabinet === cabinet);
  if (!mine.length) throw new Error(`в Google-таблице нет аналитики «${cabinet}» (вкладка Analytics) — запустите syncDaily в скрипте`);
  const same = rowDiff.sameAsLast(`analytics:${cabinet}`, mine);
  if (same.same) return { rows: 0 };
  const catalog = await query(`SELECT sku, offer_id FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon' AND sku IS NOT NULL`, [cabinet]);
  const offerBySku = await require('../../lib/skuAlias').extend(new Map(catalog.map(r => [String(r.sku), r.offer_id])), cabinet);
  const funnelValue = value => cabinet !== 'licio' && empty(value) ? null : num(value);
  const out = rows
    .filter(r => r.cabinet === cabinet && r.sku && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
    .map(r => [
      cabinet, 'ozon', r.date, r.sku, offerBySku.get(String(r.sku)) || null,
      funnelValue(r.hits_view), funnelValue(r.hits_view_search), funnelValue(r.hits_view_pdp), funnelValue(r.hits_tocart),
      num(r.orders_item), num(r.revenue), r.position_category || null, new Date(),
    ]);
  const keepFunnel = cabinet === 'licio' ? undefined : [
    'offer_id', 'orders_item', 'revenue', 'collected_at',
    ...funnelColumns.map(col => `${col} = COALESCE(EXCLUDED.${col}, product_analytics_daily.${col})`),
  ];
  const saved = await bulkUpsert('product_analytics_daily',
    ['cabinet', 'platform', 'date', 'sku', 'offer_id', 'hits_view', 'hits_view_search', 'hits_view_pdp',
     'hits_tocart', 'orders_item', 'revenue', 'position_category', 'collected_at'],
    out, ['cabinet', 'platform', 'date', 'sku'], keepFunnel, { diff: `pad:${cabinet}`, skip: ['collected_at'] });
  same.save();
  console.log(`[SheetAnalytics:${cabinet}] ${saved} (из Google-таблицы)`);
  return { rows: saved };
}

async function syncStocksFromSheet(cabinet) {
  const rows = await fetchSheetRows('Stocks', cabinet);
  if (rows === null) return { rows: 0 };
  const filtered = rows.filter(r => r.cabinet === cabinet && r.offer_id);
  if (!filtered.length) throw new Error(`в Google-таблице нет остатков «${cabinet}» (вкладка Stocks) — их собирает syncRecent`);
  const today = new Date().toISOString().slice(0, 10);
  const out = filtered.map(r => [cabinet, 'ozon', today, r.product_id || null, r.offer_id,
    num(r.fbo_present), num(r.fbo_reserved), num(r.fbs_present), num(r.fbs_reserved)]);
  // Остатки те же, что час назад, — в базу не пишем (и пополнений быть не может).
  const same = rowDiff.sameAsLast(`stocks:${cabinet}`, out);
  if (same.same) return { rows: 0 };
  await require('../../lib/stockSnapshot').saveStockSnapshot(cabinet,today,out);
  same.save();
  console.log(`[SheetStocks:${cabinet}] ${out.length} (из Google-таблицы)`);
  // Пополнения остатков → уведомления (см. restock.js).
  try {
    const { detectRestocks } = require('../../restock');
    await detectRestocks(cabinet, filtered.map(r => ({ offer_id: r.offer_id, fbo: num(r.fbo_present), fbs: num(r.fbs_present) })));
  } catch (e) { console.warn(`[Restock:${cabinet}]`, e.message); }
  return { rows: out.length };
}

async function syncCampaignsFromSheet(cabinet) {
  const rows = await fetchSheetRows('Campaigns', cabinet);
  if (rows === null) return { rows: 0 };
  const filtered = rows.filter(r => r.cabinet === cabinet && r.campaign_id);
  const same = rowDiff.sameAsLast(`campaigns:${cabinet}`, filtered);
  if (same.same) return { rows: 0 };
  if (!budgetColsReady) {
    await query(`ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS daily_budget NUMERIC(14,2)`).catch(() => {});
    await query(`ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS weekly_budget NUMERIC(14,2)`).catch(() => {});
    await query(`ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS total_budget NUMERIC(14,2)`).catch(() => {});
    await query(`ALTER TABLE ad_campaigns ADD COLUMN IF NOT EXISTS extra TEXT`).catch(() => {});
    budgetColsReady = true;
  }
  // Бюджет в API Ozon — в миллионных долях рубля (500 ₽ = 500000000); пусто или 0 — без ограничения.
  const rub = v => { const n = Number(String(v ?? '').replace(',', '.')); if (!Number.isFinite(n) || n <= 0) return null; return n >= 1e6 ? Math.round(n / 1e6 * 100) / 100 : n; };
  const hasBudget = filtered.some(r => 'daily_budget' in r);
  const hasExtra = filtered.some(r => 'extra' in r);
  const out = filtered.map(r => [cabinet, 'ozon', r.campaign_id, r.title || null, r.state || null, r.adv_object_type || null,
    r.payment_type || null, r.autopilot_strategy || null, r.placement || null, r.expense_strategy || null,
    ...(hasBudget ? [rub(r.daily_budget), rub(r.weekly_budget), rub(r.budget)] : []),
    ...(hasExtra ? [r.extra ? String(r.extra).slice(0, 4000) : null] : []), new Date()]);
  // Прежние статусы и бюджеты — чтобы записать в журнал включение/выключение РК и смену бюджета.
  const prevCamps = await query(`SELECT campaign_id, state, matched_offer_id, daily_budget, weekly_budget, total_budget FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]).catch(() => []);
  const saved = await bulkUpsert('ad_campaigns',
    ['cabinet', 'platform', 'campaign_id', 'title', 'state', 'adv_object_type', 'payment_type',
     'autopilot_strategy', 'placement', 'expense_strategy', ...(hasBudget ? ['daily_budget', 'weekly_budget', 'total_budget'] : []),
     ...(hasExtra ? ['extra'] : []), 'updated_at'],
    out, ['cabinet', 'platform', 'campaign_id'], undefined, { diff: `camps:${cabinet}`, skip: ['updated_at'] });
  if (hasBudget) await logBudgetChanges(cabinet, filtered, prevCamps, rub).catch(e => console.warn('[SheetCampaigns] бюджет:', e.message));

  // Привязка кампании к артикулу по вхождению offer_id в название — тот же
  // запасной вариант, что и в ozonPerf.js, только без похода за товарами
  // кампании (дорого делать из Apps Script на весь список кампаний).
  // Артикул ищем целым словом и берём самый длинный: в «… Hnd1-2K (ЦР)» — это Hnd1-2K, а
  // не Hnd1-2; в «… V017-2 (АС)» — V017-2, а не V017. Пишем артикул как в каталоге (регистр).
  const catalogRows = await query(`SELECT offer_id FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]);
  const offers = catalogRows.map(r => String(r.offer_id)).filter(o => o && o.length >= 4).sort((x, y) => y.length - x.length);
  const isWord = ch => !ch || !/[0-9a-zа-яё\-]/i.test(ch);
  const findOffer = title => {
    const t = String(title).toLowerCase();
    for (const o of offers) {
      const lo = o.toLowerCase();
      let i = t.indexOf(lo);
      while (i >= 0) {
        if (isWord(t[i - 1]) && isWord(t[i + lo.length])) return o;
        i = t.indexOf(lo, i + 1);
      }
    }
    return null;
  };
  const ids = [], matches = [];
  for (const r of filtered) {
    if (!r.title) continue;
    const match = findOffer(r.title);
    if (match) { ids.push(String(r.campaign_id)); matches.push(match); }
  }
  // Одним запросом, а не по UPDATE на каждую из ~900 кампаний (это одно
  // занимало десятки секунд и роняло задачу по таймауту). Старые неточные
  // привязки (по части артикула, в нижнем регистре) переписываем.
  if (ids.length) {
    await query(
      `UPDATE ad_campaigns c SET matched_offer_id = m.offer_id
         FROM unnest($2::text[], $3::text[]) AS m(campaign_id, offer_id)
        WHERE c.cabinet = $1 AND c.platform = 'ozon' AND c.campaign_id = m.campaign_id AND c.matched_offer_id IS DISTINCT FROM m.offer_id`,
      [cabinet, ids, matches]);
  }
  try { await logCampaignSwitches(cabinet, filtered, prevCamps); } catch (e) { console.warn(`[SheetCampaigns:${cabinet}] журнал:`, e.message); }
  try { await backfillNewCampaigns(cabinet, filtered); } catch (e) { console.warn(`[SheetCampaigns:${cabinet}] журнал (новые РК):`, e.message); }
  same.save();
  console.log(`[SheetCampaigns:${cabinet}] ${saved} (из Google-таблицы)`);
  return { rows: saved };
}

// Товары РК по статистике Ozon по товарам (последние 60 дней) — точнее артикула в названии.
async function statOffersOf(cabinet, ids) {
  const r = await query(`SELECT DISTINCT s.campaign_id::text AS id, c.offer_id FROM ad_sku_stats_daily s
      JOIN sku_offer c ON c.cabinet = s.cabinet AND c.platform = s.platform AND c.sku::text = s.sku::text
     WHERE s.cabinet = $1 AND s.platform = 'ozon' AND s.campaign_id::text = ANY($2) AND s.date >= CURRENT_DATE - 60`, [cabinet, ids]).catch(() => []);
  const m = new Map();
  for (const x of r) { if (!m.has(x.id)) m.set(x.id, new Set()); m.get(x.id).add(x.offer_id); }
  return m;
}

// Журнал: РК включилась / выключилась — запись у каждого её товара.
const RUNNING = st => String(st || '') === 'CAMPAIGN_STATE_RUNNING';
async function logCampaignSwitches(cabinet, rows, prevCamps) {
  if (!prevCamps.length) return; // первый импорт — сравнивать не с чем
  const prev = new Map(prevCamps.map(c => [String(c.campaign_id), c]));
  // Сменился статус — или РК новая и сразу запущена (раньше новые РК в журнал не попадали).
  const changed = rows.filter(r => { const p = prev.get(String(r.campaign_id)); return p ? RUNNING(p.state) !== RUNNING(r.state) : RUNNING(r.state); });
  if (!changed.length) return;
  // Массовая смена статусов разом — скорее сбой выгрузки, чем действия продавца.
  if (changed.length > 60) { console.warn(`[SheetCampaigns:${cabinet}] сменилось ${changed.length} статусов — в журнал не пишем`); return; }
  const ids = changed.map(r => String(r.campaign_id));
  const skuRows = await query(`SELECT s.campaign_id, c.offer_id FROM ad_campaign_skus s
      JOIN sku_offer c ON c.cabinet = s.cabinet AND c.platform = s.platform AND c.sku::text = s.sku::text
     WHERE s.cabinet = $1 AND s.platform = 'ozon' AND s.campaign_id::text = ANY($2)`, [cabinet, ids]).catch(() => []);
  const offersOf = new Map();
  for (const r of skuRows) { const k = String(r.campaign_id); if (!offersOf.has(k)) offersOf.set(k, new Set()); offersOf.get(k).add(r.offer_id); }
  // Привязка по названию уже обновлена выше (matched_offer_id) — берём свежую, для новых РК её в prev нет.
  const nowM = await query(`SELECT campaign_id, matched_offer_id FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon' AND campaign_id::text = ANY($2)`, [cabinet, ids]).catch(() => []);
  const matchedNow = new Map(nowM.map(r => [String(r.campaign_id), r.matched_offer_id]));
  const byStats = await statOffersOf(cabinet, ids);
  for (const r of changed) {
    const id = String(r.campaign_id), on = RUNNING(r.state), isNew = !prev.has(id);
    const set = offersOf.get(id) || new Set();
    if (!set.size && byStats.has(id)) for (const o of byStats.get(id)) set.add(o);
    const m = matchedNow.get(id) || prev.get(id)?.matched_offer_id; if (m && !set.size) set.add(m);
    const title = String(r.title || '').slice(0, 80);
    const verb = isNew ? 'запущена (новая)' : on ? 'включена' : 'выключена';
    for (const o of [...set].slice(0, 200)) {
      await addAutoEvent(cabinet, o, on ? 'camp_on' : 'camp_off', `РК ${verb}${title ? ` — «${title}»` : ''} (РК ${id})`, on ? 'off' : 'on', on ? 'on' : 'off');
    }
  }
}

// Запущенные за последние 3 недели РК, о запуске которых в журнале ничего нет (созданы
// до того, как журнал стал ловить новые РК), — запись задним числом: на дату создания
// (createdAt из сырых полей), иначе на первый день расхода.
async function backfillNewCampaigns(cabinet, rows) {
  const running = rows.filter(r => RUNNING(r.state));
  if (!running.length) return;
  const ids = running.map(r => String(r.campaign_id));
  const logged = await query(`SELECT DISTINCT substring(text from '\\(РК (\\d+)\\)') AS id FROM ad_events
     WHERE cabinet = $1 AND platform = 'ozon' AND kind IN ('camp_on', 'camp_off')`, [cabinet]).catch(() => null);
  if (!logged) return;
  const has = new Set(logged.map(r => r.id).filter(Boolean));
  const firstSpend = await query(`SELECT campaign_id::text AS id, MIN(date)::text AS d FROM ad_stats_daily
     WHERE cabinet = $1 AND platform = 'ozon' AND spend > 0 AND campaign_id::text = ANY($2) GROUP BY 1`, [cabinet, ids]).catch(() => []);
  const fsOf = new Map(firstSpend.map(r => [r.id, r.d]));
  const minDate = new Date(Date.now() - 21 * 864e5).toISOString().slice(0, 10);
  const todo = [];
  for (const r of running) {
    const id = String(r.campaign_id);
    if (has.has(id)) continue;
    let created = null;
    try { const x = r.extra ? JSON.parse(r.extra) : null; created = x && (x.createdAt || x.created_at || x.fromDate) ? String(x.createdAt || x.created_at || x.fromDate).slice(0, 10) : null; } catch { /* нет сырых полей */ }
    const d = created || fsOf.get(id);
    if (!d || d < minDate) continue;
    todo.push({ r, id, d });
  }
  if (!todo.length || todo.length > 30) return;
  const tIds = todo.map(t => t.id);
  const skuRows = await query(`SELECT s.campaign_id, c.offer_id FROM ad_campaign_skus s
      JOIN sku_offer c ON c.cabinet = s.cabinet AND c.platform = s.platform AND c.sku::text = s.sku::text
     WHERE s.cabinet = $1 AND s.platform = 'ozon' AND s.campaign_id::text = ANY($2)`, [cabinet, tIds]).catch(() => []);
  const m = await query(`SELECT campaign_id::text AS id, matched_offer_id FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon' AND campaign_id::text = ANY($2)`, [cabinet, tIds]).catch(() => []);
  const offersOf = new Map();
  for (const x of skuRows) { const k = String(x.campaign_id); if (!offersOf.has(k)) offersOf.set(k, new Set()); offersOf.get(k).add(x.offer_id); }
  const byStats = await statOffersOf(cabinet, tIds);
  for (const [k, v] of byStats) if (!offersOf.has(k)) offersOf.set(k, new Set(v));
  for (const x of m) if (x.matched_offer_id && !offersOf.has(x.id)) offersOf.set(x.id, new Set([x.matched_offer_id]));
  for (const { r, id, d } of todo) {
    const title = String(r.title || '').slice(0, 80);
    for (const o of [...(offersOf.get(id) || [])].slice(0, 200)) {
      await addAutoEvent(cabinet, o, 'camp_on', `РК запущена (новая)${title ? ` — «${title}»` : ''} (РК ${id})`, 'off', 'on', d);
    }
  }
}

async function syncStatsFromSheet(cabinet) {
  const rows = await fetchSheetRows('Stats', cabinet);
  if (rows === null) return { rows: 0 };
  const filtered = rows.filter(r => r.cabinet === cabinet && r.campaign_id && r.date);
  const out = filtered.map(r => [cabinet, 'ozon', r.date, r.campaign_id, num(r.views), num(r.clicks), num(r.ctr), num(r.avg_bid),
    num(r.orders), num(r.orders_money), num(r.spend), new Date()]);
  const saved = await bulkUpsert('ad_stats_daily',
    ['cabinet', 'platform', 'date', 'campaign_id', 'views', 'clicks', 'ctr', 'avg_bid', 'orders', 'orders_money', 'spend', 'collected_at'],
    out, ['cabinet', 'platform', 'date', 'campaign_id'],
    ['views', 'clicks', 'ctr', 'avg_bid', 'orders', 'orders_money', 'collected_at',
     'spend = GREATEST(COALESCE(ad_stats_daily.spend, 0), EXCLUDED.spend)'], { diff: `stats:${cabinet}`, skip: ['collected_at'] });
  console.log(`[SheetStats:${cabinet}] ${saved} (из Google-таблицы)`);
  return { rows: saved };
}

// Товары мультитоварных кампаний ("Оплата за заказ: выбранные товары" и
// подобные — см. комментарий у ad_campaign_skus в postgres/init.sql).
// sku='0' — служебная отметка Apps Script'а "кампанию проверили, товаров
// нет/Ozon не отдал" (см. google-apps-script/ozon-sheet-sync.gs), её тоже
// сохраняем как есть — нужна backend'у, чтобы не запрашивать эту кампанию
// повторно (хотя сам backend сейчас это не перезапрашивает, т.к. список
// товаров кампаний в фоллбек-режиме собирает только Apps Script).
async function syncCampaignSkusFromSheet(cabinet) {
  const rows = await fetchSheetRows('CampaignSkus', cabinet);
  if (rows === null) return { rows: 0 };
  const filtered = rows.filter(r => r.cabinet === cabinet && r.campaign_id && r.sku !== '' && r.sku !== undefined);
  const out = filtered.map(r => [cabinet, 'ozon', r.campaign_id, num(r.sku), new Date()]);
  const saved = await bulkUpsert('ad_campaign_skus',
    ['cabinet', 'platform', 'campaign_id', 'sku', 'updated_at'],
    out, ['cabinet', 'platform', 'campaign_id', 'sku'], undefined, { diff: `campskus:${cabinet}`, skip: ['updated_at'] });
  console.log(`[SheetCampaignSkus:${cabinet}] ${saved} (из Google-таблицы)`);
  return { rows: saved };
}

// ── Точные рекламные данные по товарам (см. google-apps-script) ──────────
async function syncSkuStatsFromSheet(cabinet) {
  const rows = await fetchSheetRows('SkuStats', cabinet);
  if (rows === null) return { rows: 0 };
  const out = rows.filter(r => r.cabinet === cabinet && r.sku && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
    .map(r => [cabinet, 'ozon', r.date, r.campaign_id || '', num(r.sku), num(r.views), num(r.clicks), num(r.to_cart),
      num(r.orders), num(r.sales), num(r.expense), num(r.avg_cpc), new Date()]);
  const saved = await bulkUpsert('ad_sku_stats_daily',
    ['cabinet', 'platform', 'date', 'campaign_id', 'sku', 'views', 'clicks', 'to_cart', 'orders', 'sales', 'expense', 'avg_cpc', 'updated_at'],
    out, ['cabinet', 'platform', 'date', 'campaign_id', 'sku'], undefined, { diff: `skustats:${cabinet}`, skip: ['updated_at'] });
  return { rows: saved };
}

let cpoColsReady = false;
async function syncCpoOrdersFromSheet(cabinet) {
  const rows = await fetchSheetRows('CpoOrders', cabinet);
  if (rows === null) return { rows: 0 };
  // Колонки дня заказа могло ещё не быть (таблица создана раньше).
  if (!cpoColsReady) {
    await query(`ALTER TABLE ad_cpo_orders ADD COLUMN IF NOT EXISTS order_date DATE`).catch(() => {});
    await query(`ALTER TABLE ad_cpo_orders ADD COLUMN IF NOT EXISTS order_number VARCHAR(64)`).catch(() => {});
    // kind: '' — «выбранные товары» (продвижение в поиске), 'all' — «все товары».
    await query(`ALTER TABLE ad_cpo_orders ADD COLUMN IF NOT EXISTS kind VARCHAR(8) NOT NULL DEFAULT ''`).catch(() => {});
    cpoColsReady = true;
  }
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const out = rows.filter(r => r.cabinet === cabinet && isDate(r.date) && (r.sku || r.promoted_sku))
    .map(r => [cabinet, 'ozon', r.date, String(r.order_id || ''), String(r.sku || ''), String(r.promoted_sku || ''),
      r.offer_id || null, num(r.quantity) || 1, num(r.cost), num(r.expense),
      isDate(r.order_date) ? r.order_date : null, r.order_number || null, new Date(), r.kind === 'all' ? 'all' : '']);
  // Одна строка на ключ таблицы (иначе Postgres отказывает всему пакету).
  const uniq = new Map();
  for (const r of out) uniq.set([r[3], r[4], r[5], r[2]].join('|'), r);
  const saved = await bulkUpsert('ad_cpo_orders',
    ['cabinet', 'platform', 'date', 'order_id', 'sku', 'promoted_sku', 'offer_id', 'quantity', 'cost', 'expense', 'order_date', 'order_number', 'updated_at', 'kind'],
    [...uniq.values()], ['cabinet', 'platform', 'order_id', 'sku', 'promoted_sku', 'date'], undefined, { diff: `cpo:${cabinet}`, skip: ['updated_at'] });
  return { rows: saved };
}

// Запись в журнал (ad_events) при реальном изменении — кто бы ни менял:
// продавец в личном кабинете или автостратегия Ozon.
let budgetColsReady = false;
// Смена бюджета РК → запись «авто» в журнал каждого артикула кампании.
async function logBudgetChanges(cabinet, rows, prevCamps, rub) {
  const prev = new Map(prevCamps.map(c => [String(c.campaign_id), c]));
  const num = v => (v === null || v === undefined ? null : Number(v));
  const fmt = v => (v === null ? 'без ограничения' : `${Math.round(v).toLocaleString('ru-RU')} ₽`);
  // Первая выгрузка бюджетов (колонки только появились) — это не изменения.
  if (prevCamps.every(p => p.daily_budget === null && p.weekly_budget === null && p.total_budget === null)) return;
  const changes = [];
  for (const r of rows) {
    const p = prev.get(String(r.campaign_id));
    if (!p) continue;
    for (const [k, col, label] of [['daily_budget', 'daily_budget', 'в день'], ['weekly_budget', 'weekly_budget', 'в неделю'], ['budget', 'total_budget', 'общий']]) {
      const a = num(p[col]), b = rub(r[k]);
      if (a === b || (a !== null && b !== null && Math.abs(a - b) < 0.5)) continue;
      changes.push({ id: String(r.campaign_id), title: String(r.title || '').slice(0, 80), text: `Бюджет ${label}: ${fmt(a)} → ${fmt(b)}`, a, b });
    }
  }
  if (!changes.length) return;
  if (changes.length > 60) { console.warn(`[SheetCampaigns:${cabinet}] сменилось ${changes.length} бюджетов — в журнал не пишем`); return; }
  const ids = [...new Set(changes.map(c => c.id))];
  const skuRows = await query(`SELECT s.campaign_id, c.offer_id FROM ad_campaign_skus s
      JOIN sku_offer c ON c.cabinet = s.cabinet AND c.platform = s.platform AND c.sku::text = s.sku::text
     WHERE s.cabinet = $1 AND s.platform = 'ozon' AND s.campaign_id::text = ANY($2)`, [cabinet, ids]).catch(() => []);
  const offersOf = new Map();
  for (const r of skuRows) { const k = String(r.campaign_id); if (!offersOf.has(k)) offersOf.set(k, new Set()); offersOf.get(k).add(r.offer_id); }
  for (const c of changes) {
    const set = offersOf.get(c.id) || new Set();
    const m = prev.get(c.id)?.matched_offer_id; if (m) set.add(m);
    for (const o of [...set].slice(0, 200)) {
      await addAutoEvent(cabinet, o, 'budget', `${c.text}${c.title ? ` — «${c.title}»` : ''} (РК ${c.id})`, c.a, c.b);
    }
  }
}

async function addAutoEvent(cabinet, offerId, kind, text, oldValue, newValue, date = null) {
  require('../../lib/dataVersion').bump();
  await query(
    `INSERT INTO ad_events (cabinet, platform, offer_id, date, kind, text, old_value, new_value, auto)
     VALUES ($1, 'ozon', $2, COALESCE($7::date, (NOW() AT TIME ZONE 'Europe/Moscow')::date), $3, $4, $5, $6, true)`,
    [cabinet, offerId, kind, text, oldValue === null || oldValue === undefined ? null : String(oldValue), newValue === null || newValue === undefined ? null : String(newValue), date]);
}
const fmtRub = v => `${Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;

async function syncCpoProductsFromSheet(cabinet) {
  const rows = await fetchSheetRows('CpoProducts', cabinet);
  if (rows === null) return { rows: 0 };
  const list = rows.filter(r => r.cabinet === cabinet && r.sku);
  if (!list.length) return { rows: 0 };
  const same = rowDiff.sameAsLast(`cpoprod:${cabinet}`, list);
  if (same.same) return { rows: 0 };
  const prev = await query(`SELECT sku, offer_id, enabled, bid_pct FROM ad_cpo_products WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]);
  const prevBySku = new Map(prev.map(r => [String(r.sku), r]));
  const catalog = await query(`SELECT sku, offer_id FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon' AND sku IS NOT NULL`, [cabinet]);
  const offerBySku = await require('../../lib/skuAlias').extend(new Map(catalog.map(r => [String(r.sku), r.offer_id])), cabinet);
  const out = [];
  for (const r of list) {
    const enabled = String(r.enabled) === '1' || String(r.enabled).toLowerCase() === 'true';
    const bidPct = r.bid_pct === '' ? null : num(r.bid_pct);
    const offerId = offerBySku.get(String(r.sku)) || r.offer_id || null;
    out.push([cabinet, 'ozon', num(r.sku), offerId, enabled, String(r.available) !== '0', bidPct, r.bid_rub === '' ? null : num(r.bid_rub), new Date()]);
    const p = prevBySku.get(String(r.sku));
    if (p && offerId) {
      if (p.enabled !== enabled) {
        await addAutoEvent(cabinet, offerId, enabled ? 'cpo_on' : 'cpo_off', enabled ? 'Оплата за заказ включена' : 'Оплата за заказ выключена', p.enabled, enabled);
      } else if (enabled && bidPct !== null && p.bid_pct !== null && Math.abs(Number(p.bid_pct) - bidPct) >= 0.01) {
        await addAutoEvent(cabinet, offerId, 'bid_cpo', `Ставка за заказ ${Number(p.bid_pct)}% → ${bidPct}%`, p.bid_pct, bidPct);
      }
    }
  }
  const saved = await bulkUpsert('ad_cpo_products',
    ['cabinet', 'platform', 'sku', 'offer_id', 'enabled', 'available', 'bid_pct', 'bid_rub', 'checked_at'],
    out, ['cabinet', 'platform', 'sku'], undefined, { diff: `cpoprod:${cabinet}`, skip: ['checked_at'] });
  same.save();
  return { rows: saved };
}

// Ставка за клик в Performance API приходит в миллионных долях рубля
// (15000000 = 15 ₽) — переводим в рубли, если число явно такое.
const bidToRub = v => { const n = num(v); return n > 10000 ? n / 1e6 : n; };

async function syncCpcBidsFromSheet(cabinet) {
  const rows = await fetchSheetRows('CpcBids', cabinet);
  if (rows === null) return { rows: 0 };
  const list = rows.filter(r => r.cabinet === cabinet && r.sku && r.campaign_id);
  if (!list.length) return { rows: 0 };
  const same = rowDiff.sameAsLast(`bids:${cabinet}`, list);
  if (same.same) return { rows: 0 };
  const prev = await query(`SELECT campaign_id, sku, bid FROM ad_cpc_bids WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]);
  const prevByKey = new Map(prev.map(r => [`${r.campaign_id}|${r.sku}`, r]));
  const catalog = await query(`SELECT sku, offer_id FROM ad_product_catalog WHERE cabinet = $1 AND platform = 'ozon' AND sku IS NOT NULL`, [cabinet]);
  const offerBySku = await require('../../lib/skuAlias').extend(new Map(catalog.map(r => [String(r.sku), r.offer_id])), cabinet);
  const camps = await query(`SELECT campaign_id, title, placement, payment_type FROM ad_campaigns WHERE cabinet = $1 AND platform = 'ozon'`, [cabinet]).catch(() => []);
  const campById = new Map(camps.map(c => [String(c.campaign_id), c]));
  const out = [];
  for (const r of list) {
    const bid = bidToRub(r.bid);
    out.push([cabinet, 'ozon', String(r.campaign_id), num(r.sku), bid, new Date()]);
    const p = prevByKey.get(`${r.campaign_id}|${num(r.sku)}`);
    const offerId = offerBySku.get(String(r.sku));
    if (p && offerId && p.bid !== null && Math.abs(Number(p.bid) - bid) >= 0.01) {
      await addAutoEvent(cabinet, offerId, 'bid_cpc', `Ставка за клик ${fmtRub(p.bid)} → ${fmtRub(bid)} (${campLabel(campById.get(String(r.campaign_id)), r.campaign_id)})`, p.bid, bid);
    }
  }
  const saved = await bulkUpsert('ad_cpc_bids', ['cabinet', 'platform', 'campaign_id', 'sku', 'bid', 'checked_at'],
    out, ['cabinet', 'platform', 'campaign_id', 'sku'], undefined, { diff: `bids:${cabinet}`, skip: ['checked_at'] });
  same.save();
  return { rows: saved };
}

// География заказов (вкладка GeoOrders): день × артикул × регион × город.
let geoTableReady = false;
async function syncGeoFromSheet(cabinet, { requireRows = false } = {}) {
  if (!geoTableReady) {
    await query(`CREATE TABLE IF NOT EXISTS sales_geo_daily (
      cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, offer_id VARCHAR(128) NOT NULL, sku BIGINT,
      region VARCHAR(128) NOT NULL, city VARCHAR(128) NOT NULL DEFAULT '', qty INT DEFAULT 0, revenue DECIMAL(14,2) DEFAULT 0,
      cancelled INT DEFAULT 0, updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (cabinet, date, offer_id, region, city))`);
    geoTableReady = true;
  }
  const rows = await fetchSheetRows('GeoOrders', cabinet);
  // Регион Ozon в списках отправлений почти всегда пустой — тогда берём
  // кластер доставки. Таблица хранит полные данные за свои 45 дней, поэтому
  // диапазон дат из неё заменяем целиком (без дублей и «хвостов» после отмен).
  const map = new Map();
  for (const r of rows || []) {
    if (r.cabinet !== cabinet || !r.offer_id || !r.date) continue;
    // Только кластер доставки (регион/город Ozon отдаёт не всегда).
    const region = (String(r.cluster || '').trim() || 'Кластер не указан').slice(0, 128);
    const city = '';
    const date = String(r.date).slice(0, 10);
    const k = [date, r.offer_id, region, city].join('|');
    // Строка на (день, артикул, кластер) в таблице одна. Повторы — «хвосты»
    // старого скрипта на границе окна (неполные копии дня, дописанные ниже
    // полной) — их не суммируем, берём первую, полную строку.
    if (map.has(k)) continue;
    map.set(k, [cabinet, date, r.offer_id, r.sku ? num(r.sku) || null : null, region, city, Math.round(num(r.qty)), num(r.revenue), Math.round(num(r.cancelled)), new Date()]);
  }
  const out = [...map.values()];
  if (!out.length) {
    if (requireRows) throw new Error('Выгрузка GeoOrders пуста или недоступна');
    return { rows: 0 };
  }
  let warning = null;
  const saved = await require('../../lib/historyImport').importHistory('sales_geo_daily', cabinet, out,
    ['cabinet', 'date', 'offer_id', 'sku', 'region', 'city', 'qty', 'revenue', 'cancelled', 'updated_at'],
    ['cabinet', 'date', 'offer_id', 'region', 'city'], ['updated_at'],
    { preserveIncompleteDays: requireRows, onIncomplete: message => { warning = message; } });
  return { rows: saved, warning };
}

// ── Выкуп, цены/комиссии и финансы (для «% выкупа», юнит-экономики и P&L) ──
let finTablesReady = null;
function ensureFinTables() {
  if (!finTablesReady) finTablesReady = (async () => {
  await query(`CREATE TABLE IF NOT EXISTS buyout_daily (cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, offer_id VARCHAR(128) NOT NULL, sku BIGINT,
    ordered INT DEFAULT 0, delivered INT DEFAULT 0, cancelled INT DEFAULT 0, in_progress INT DEFAULT 0, PRIMARY KEY (cabinet, date, offer_id))`);
  await query(`CREATE TABLE IF NOT EXISTS product_prices (cabinet VARCHAR(32) NOT NULL, offer_id VARCHAR(128) NOT NULL, product_id BIGINT,
    price DECIMAL(12,2), seller_price DECIMAL(12,2), acquiring DECIMAL(12,2), pct_fbo DECIMAL(6,2), pct_fbs DECIMAL(6,2),
    fbo_deliv DECIMAL(12,2), fbo_direct_max DECIMAL(12,2), fbo_return DECIMAL(12,2), fbs_deliv DECIMAL(12,2), fbs_direct_max DECIMAL(12,2), fbs_return DECIMAL(12,2),
    checked_at TIMESTAMP, PRIMARY KEY (cabinet, offer_id))`);
  await query(`CREATE TABLE IF NOT EXISTS finance_daily (cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, sku VARCHAR(32) NOT NULL DEFAULT '',
    name VARCHAR(160) NOT NULL, amount DECIMAL(14,2) DEFAULT 0, qty DECIMAL(10,2) DEFAULT 0, PRIMARY KEY (cabinet, date, sku, name))`);
  await query(`CREATE TABLE IF NOT EXISTS finance_report_day (cabinet VARCHAR(32) NOT NULL,date DATE NOT NULL,source_file TEXT NOT NULL,incoming_rows INT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(cabinet,date))`);
  await query(`CREATE TABLE IF NOT EXISTS finance_report_daily (cabinet VARCHAR(32) NOT NULL,date DATE NOT NULL,sku VARCHAR(32) NOT NULL,offer VARCHAR(128) NOT NULL,name VARCHAR(160) NOT NULL,bucket VARCHAR(20) NOT NULL,amount NUMERIC(18,2) NOT NULL,qty NUMERIC(14,2) NOT NULL,tax_base NUMERIC(18,2) NOT NULL,PRIMARY KEY(cabinet,date,sku,offer,name,bucket))`);
  await query(`CREATE OR REPLACE VIEW finance_effective_daily AS
    SELECT cabinet,date,sku,name,amount::numeric,qty::numeric FROM finance_daily
    UNION ALL SELECT m.cabinet,m.date,m.sku,m.name,SUM(m.amount),SUM(m.qty) FROM finance_report_daily m
    WHERE right(m.cabinet,3) <> '_wb' AND NOT EXISTS(SELECT 1 FROM finance_daily a WHERE a.cabinet=m.cabinet AND a.date=m.date)
    GROUP BY m.cabinet,m.date,m.sku,m.name`);
  await query(`CREATE TABLE IF NOT EXISTS ozon_buyout_price_daily (
    cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, sku VARCHAR(32) NOT NULL,
    kind VARCHAR(8) NOT NULL CHECK (kind IN ('sale','return')), amount NUMERIC(14,2) NOT NULL, qty NUMERIC(10,2) NOT NULL,
    PRIMARY KEY (cabinet,date,sku,kind))`);
  await query(`CREATE TABLE IF NOT EXISTS ozon_buyout_price_report_daily (LIKE ozon_buyout_price_daily INCLUDING ALL)`);
  await query(`ALTER TABLE buyout_daily ADD COLUMN IF NOT EXISTS ordered_fbs INT DEFAULT 0`);
  await query(`ALTER TABLE product_prices ADD COLUMN IF NOT EXISTS volume_weight DECIMAL(10,3)`);
  await query(`CREATE TABLE IF NOT EXISTS stock_cluster_daily (cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, offer_id VARCHAR(128) NOT NULL,
    warehouse VARCHAR(160) NOT NULL, cluster VARCHAR(160), sku BIGINT, available INT DEFAULT 0, transit INT DEFAULT 0, reserved INT DEFAULT 0,
    ads DECIMAL(10,3), idc DECIMAL(10,1), PRIMARY KEY (cabinet, date, offer_id, warehouse))`);
  await query(`CREATE TABLE IF NOT EXISTS search_query_daily (cabinet VARCHAR(32) NOT NULL, date DATE NOT NULL, sku BIGINT NOT NULL, query VARCHAR(200) NOT NULL,
    position DECIMAL(8,2), searches INT DEFAULT 0, views INT DEFAULT 0, clicks INT DEFAULT 0, orders INT DEFAULT 0, revenue DECIMAL(14,2) DEFAULT 0, conversion DECIMAL(8,3),
    PRIMARY KEY (cabinet, date, sku, query))`);
  await query(`CREATE TABLE IF NOT EXISTS analytics_monthly (cabinet VARCHAR(32) NOT NULL, month CHAR(7) NOT NULL, sku BIGINT NOT NULL,
    revenue DECIMAL(16,2) DEFAULT 0, orders INT DEFAULT 0, PRIMARY KEY (cabinet, month, sku))`);
  })().catch(e => { finTablesReady = null; throw e; });
  return finTablesReady;
}
// Внешняя таблица содержит скользящее окно. Накопленная история хранится
// независимо: атомарное добавление/обновление без удаления диапазона.
async function replaceRange(table, cabinet, rows, columns, conflict, skip = []) {
  return require('../../lib/historyImport').importHistory(table,cabinet,rows,columns,conflict,skip);
}
// Поисковые запросы: вкладка большая (десятки тысяч строк в день), поэтому
// тянем не всю, а только дни, где число строк в таблице изменилось с
// прошлого импорта. Сначала — сводка «дата → строк» (запрос gviz group by),
// потом строки только этих дней.
async function gvizRows(sheetName, tq, cabinet) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId(cabinet)}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(sheetName)}&tq=${encodeURIComponent(tq)}`;
  const resp = await axios.get(url, { timeout: 90000, responseType: 'text', maxContentLength: 100 * 1024 * 1024 });
  return parseCsv(String(resp.data));
}
async function syncQueriesIncremental(cabinet) {
  if (!sheetId(cabinet)) return 0;
  let counts;
  try { counts = await gvizRows('Queries', `select B, count(C) where A = '${cabinet}' group by B`, cabinet); } catch (e) { return 0; }
  const sheetCnt = {};
  for (const r of counts.slice(1)) if (/^\d{4}-\d{2}-\d{2}$/.test(String(r[0]).trim())) sheetCnt[String(r[0]).trim()] = Number(r[1]) || 0;
  const key = `queries_imported:${cabinet}`;
  const prevRows = await query(`SELECT value FROM app_settings WHERE key = $1`, [key]).catch(() => []);
  let prev = {};
  try { prev = JSON.parse((Array.isArray(prevRows) ? prevRows[0] : prevRows?.rows?.[0])?.value || '{}') || {}; } catch (e) { prev = {}; }
  // По одному дню и не больше 3 дней за запуск: вкладка большая (до ~15 тыс.
  // строк в день), а разбор сразу всех дней не помещался в память сервера.
  const changed = Object.keys(sheetCnt).filter(d => prev[d] !== sheetCnt[d]).sort().reverse().slice(0, 3);
  if (!changed.length) return 0;
  let n = 0;
  for (const d of changed) {
    let rows = await gvizRows('Queries', `select * where A = '${cabinet}' and B = '${d}'`, cabinet);
    if (!rows.length) continue;
    const h = rows[0];
    if (!['query', 'position', 'searches'].every(c => h.includes(c))) return n;
    const ix = Object.fromEntries(h.map((c, i) => [c, i]));
    const map = new Map();
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const g = c => (r[ix[c]] !== undefined ? r[ix[c]] : '');
      if (!g('sku') || !g('query') || !g('date')) continue;
      const row = [cabinet, String(g('date')).slice(0, 10), num(g('sku')), String(g('query')).slice(0, 200), g('position') === '' ? null : num(g('position')),
        Math.round(num(g('searches'))), Math.round(num(g('views'))), Math.round(num(g('clicks'))), Math.round(num(g('orders'))), num(g('revenue')), g('conversion') === '' ? null : num(g('conversion'))];
      map.set(row.slice(1, 4).join('|'), row);
    }
    rows = null;
    if (map.size) n += await replaceRange('search_query_daily', cabinet, [...map.values()], ['cabinet', 'date', 'sku', 'query', 'position', 'searches', 'views', 'clicks', 'orders', 'revenue', 'conversion'], ['cabinet', 'date', 'sku', 'query']);
    prev[d] = sheetCnt[d];
    await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(prev)]);
  }
  for (const d of Object.keys(prev)) if (!(d in sheetCnt)) delete prev[d];
  await query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(prev)]);
  return n;
}
// Цены и комиссии из вкладки Prices (отдельно — для кнопки «Обновить цены»).
async function importPrices(cabinet) {
  await ensureFinTables();
  let total = 0;
  const pr = await fetchSheetRows('Prices', cabinet);
  if (pr) {
    const out = pr.filter(r => r.cabinet === cabinet && r.offer_id).map(r => [cabinet, r.offer_id, r.product_id ? num(r.product_id) || null : null,
      num(r.price), num(r.seller_price), num(r.acquiring), num(r.pct_fbo), num(r.pct_fbs), num(r.fbo_deliv), num(r.fbo_direct_max), num(r.fbo_return),
      num(r.fbs_deliv), num(r.fbs_direct_max), num(r.fbs_return), r.checked_at ? new Date(r.checked_at) : new Date(), r.volume_weight === undefined || r.volume_weight === '' ? null : num(r.volume_weight)]);
    total += await bulkUpsert('product_prices', ['cabinet', 'offer_id', 'product_id', 'price', 'seller_price', 'acquiring', 'pct_fbo', 'pct_fbs',
      'fbo_deliv', 'fbo_direct_max', 'fbo_return', 'fbs_deliv', 'fbs_direct_max', 'fbs_return', 'checked_at', 'volume_weight'], out, ['cabinet', 'offer_id'], undefined, { diff: `prices:${cabinet}` });
  }
  return total;
}

async function syncFinanceFromSheet(cabinet, { coreOnly = false, includeGeo = true, includeMonthly = true } = {}) {
  // Отдельная задача 'finance' раз в час (см. jobs.js) — со своим, более
  // длинным таймаутом: вкладки большие (Finance ~30 тыс. строк).
  await ensureFinTables();
  let total = 0;
  const warnings = [];
  let financeError;
  const importFinance = () => syncFinanceOnlyFromSheet(cabinet, { onWarning: message => warnings.push(message) });
  const importReport = async (name, run) => {
    try { total += await run(); }
    catch (error) {
      if (coreOnly) throw error;
      warnings.push(`${name}: ${error.message}`);
    }
  };
  // Финансовые начисления загружаются до сопутствующих отчётов.
  // Облегчённый импорт сохраняет прежний порядок.
  if (!coreOnly) {
    try { total += await importFinance(); }
    catch (error) { financeError = error; }
    if (includeGeo) await importReport('География', async () => (await syncGeoFromSheet(cabinet)).rows || 0);
    await importReport('Поисковые запросы', () => syncQueriesIncremental(cabinet));
    if (includeMonthly) await importReport('Продажи по месяцам', () => syncMonthlyFromSheet(cabinet));
    await importReport('Остатки по складам', async () => {
      // Остатки FBO по складам/кластерам — снимок на сегодня (история копится по дням).
      const wh = await fetchSheetRows('StocksWh', cabinet);
      if (wh) {
        const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
        const map = new Map();
        for (const r of wh) {
          if (r.cabinet !== cabinet || !r.offer_id) continue;
          const w = String(r.warehouse || r.cluster || '—').slice(0, 160);
          const key = r.offer_id + '|' + w;
          const cur = map.get(key);
          const row = [cabinet, today, r.offer_id, w, String(r.cluster || clusterOfWarehouse(r.warehouse)).slice(0, 160), r.sku ? num(r.sku) || null : null,
            Math.round(num(r.available)), Math.round(num(r.transit)), Math.round(num(r.reserved)), r.ads === '' ? null : num(r.ads), r.idc === '' ? null : num(r.idc)];
          if (cur) { cur[6] += row[6]; cur[7] += row[7]; cur[8] += row[8]; } else map.set(key, row);
        }
        if (map.size) {
          // Дневные снимки накапливаются в базе, даже когда их нет в источнике.
          // Историю складских остатков сохраняем без ограничения срока.
          return replaceRange('stock_cluster_daily', cabinet, [...map.values()], ['cabinet', 'date', 'offer_id', 'warehouse', 'cluster', 'sku', 'available', 'transit', 'reserved', 'ads', 'idc'],
            ['cabinet', 'date', 'offer_id', 'warehouse']);
        }
      }
      return 0;
    });
  }
  await importReport('Выкупы по дате заказа', async () => {
    const buy = await fetchSheetRows('Buyout', cabinet);
    if (buy) {
      // Повторы (день, артикул) — неполные копии на границе окна; берём первую строку.
      const seenB = new Set();
      const out = buy.filter(r => { if (r.cabinet !== cabinet || !r.offer_id || !r.date) return false; const k = String(r.date).slice(0, 10) + '|' + r.offer_id; if (seenB.has(k)) return false; seenB.add(k); return true; }).map(r => [cabinet, String(r.date).slice(0, 10), r.offer_id,
        r.sku ? num(r.sku) || null : null, Math.round(num(r.ordered)), Math.round(num(r.delivered)), Math.round(num(r.cancelled)), Math.round(num(r.in_progress)), Math.round(num(r.ordered_fbs))]);
      return replaceRange('buyout_daily', cabinet, out, ['cabinet', 'date', 'offer_id', 'sku', 'ordered', 'delivered', 'cancelled', 'in_progress', 'ordered_fbs'], ['cabinet', 'date', 'offer_id']);
    }
    return 0;
  });
  await importReport('Цены', () => importPrices(cabinet));
  if (coreOnly) total += await importFinance();
  if (financeError) throw financeError;
  return { rows: total, warning: warnings.length ? warnings.join('; ') : null };
}

async function syncPostingArchive(cabinet) {
  const rows=await fetchSheetRows('PostingOrders2026',cabinet);
  if(!rows?.length)return 0;
  const mine=[...new Map(rows.filter(r=>r.cabinet===cabinet).map(r=>[r.date+'|'+r.sku,[r.date,String(r.sku),String(r.offer_id||''),Number(r.orders),Number(r.revenue)]])).values()];
  if(!mine.length)return 0;
  return (await require('../../lib/orderArchive').save(cabinet,mine,'day','Архив отправлений Ozon')).saved;
}

async function syncMonthlyFromSheet(cabinet) {
  await ensureFinTables();
  const mon = await fetchSheetRows('AnalyticsMonthly', cabinet);
  if (!mon) return 0;
  const rows = mon.filter(r => r.cabinet === cabinet && r.sku && /^\d{4}-\d{2}/.test(String(r.month)))
    .map(r => [cabinet, String(r.month).slice(0, 7), num(r.sku), num(r.revenue), Math.round(num(r.orders))]);
  return rows.length ? bulkUpsert('analytics_monthly', ['cabinet', 'month', 'sku', 'revenue', 'orders'], rows,
    ['cabinet', 'month', 'sku'], undefined, { diff: `monthly:${cabinet}` }) : 0;
}

async function syncFinanceOnlyFromSheet(cabinet,{onWarning,sheetName='Finance'}={}) {
  await ensureFinTables();
  let fin=await fetchSheetRows(sheetName,cabinet);
  const archive = sheetName === 'FinanceHistory2026';
  if (archive) {
    if (!fin?.length) return 0;
    // Архив уже агрегирован по дню, SKU и статье. Повтор записи после сбоя
    // не должен удвоить начисления.
    fin = [...new Map(fin.filter(r => r.cabinet === cabinet).map(r => [JSON.stringify([r.date,r.sku,r.name]),r])).values()];
    if (!fin.length) return 0;
  }
  if(!fin || !fin.length) throw new Error('Финансовая выгрузка пуста или недоступна. Накопленная история сохранена.');
  if (archive) {
    const months = new Map();
    for (const row of fin) {
      const month = String(row.date).slice(0, 7);
      if (!months.has(month)) months.set(month, []);
      months.get(month).push(row);
    }
    let total = 0;
    for (const [month, rows] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
      const same = rowDiff.sameAsLast(`finance-history-2026:${month}:${cabinet}`, rows);
      if (same.same) continue;
      total += await importFinanceRows(cabinet, rows, onWarning);
      same.save();
    }
    return total;
  }
  return importFinanceRows(cabinet, fin, onWarning);
}

async function importFinanceRows(cabinet, fin, onWarning) {
  const map=new Map(), prices=new Map();
  const { FIRST_DATE, ROW_NAMES } = require('../../lib/ozonBuyoutPrices');
  for(const r of fin){
    if(r.cabinet!==cabinet)continue;
    const amount=Number(String(r.amount ?? '').replace(/\s/g,'').replace(',','.')),qty=Number(String(r.qty ?? '').replace(/\s/g,'').replace(',','.'));
    if(!r.date||!r.name||String(r.amount??'').trim()===''||!Number.isFinite(amount)||!Number.isFinite(qty))throw new Error('Некорректная финансовая строка. Накопленная история сохранена.');
    const row=[cabinet,String(r.date).slice(0,10),String(r.sku||''),String(r.name).slice(0,160),amount,qty];
    const kind = ROW_NAMES.get(row[3]);
    if (kind) {
      if (row[1] >= FIRST_DATE && /^\d+$/.test(row[2]) && amount > 0 && qty > 0) {
        const key = JSON.stringify([row[1],row[2],kind]), prev = prices.get(key);
        if (prev) { prev[4] += amount; prev[5] += qty; }
        else prices.set(key,[cabinet,row[1],row[2],kind,amount,qty]);
      }
      continue;
    }
    const key=JSON.stringify(row.slice(1,4)),cur=map.get(key);
    if(cur){cur[4]+=row[4];cur[5]+=row[5];}else map.set(key,row);
  }
  if(!map.size)throw new Error('В выгрузке нет финансов выбранного кабинета. История сохранена.');
  const { importHistory } = require('../../lib/historyImport');
  const count = await importHistory('finance_daily',cabinet,[...map.values()],['cabinet','date','sku','name','amount','qty'],['cabinet','date','sku','name'],[],{preserveIncompleteDays:true,onIncomplete:m=>{console.warn('[SheetFinance] '+m);onWarning?.(m);}});
  if (prices.size) await importHistory('ozon_buyout_price_daily',cabinet,[...prices.values()],
    ['cabinet','date','sku','kind','amount','qty'],['cabinet','date','sku','kind'],[],
    {preserveIncompleteDays:true,onIncomplete:m=>onWarning?.(m)});
  return count;
}

async function syncAdDetailsFromSheet(cabinet) {
  const parts = await Promise.allSettled([
    syncSkuStatsFromSheet(cabinet), syncCpoOrdersFromSheet(cabinet),
    syncCpoProductsFromSheet(cabinet), syncCpcBidsFromSheet(cabinet),
  ]);
  let rows = 0;
  const errors = [];
  parts.forEach((p, i) => {
    if (p.status === 'fulfilled') rows += p.value?.rows || 0;
    else errors.push(`${['SkuStats', 'CpoOrders', 'CpoProducts', 'CpcBids'][i]}: ${p.reason?.message || p.reason}`);
  });
  if (errors.length) console.warn(`[SheetAdDetails:${cabinet}]`, errors.join('; '));
  return { rows, warning: errors.length ? errors.join('; ').slice(0, 300) : null };
}

// Разовая чистка 09.10.2026: до проверки обязательных колонок (см.
// REQUIRED_COLUMNS) сбор в 10:40 UTC прочитал вкладку Analytics вместо ещё не
// созданных SkuStats/CpoOrders/CpoProducts — всё, что попало в эти таблицы до
// 10:50 UTC, мусор (настоящие данные появятся только после обновления
// Google-скрипта). Безопасно запускать при каждом старте.
async function cleanupSheetJunk() {
  const cutoff = '2026-10-09 10:50:00';
  for (const [table, col] of [['ad_sku_stats_daily', 'updated_at'], ['ad_cpo_orders', 'updated_at'], ['ad_cpo_products', 'checked_at'], ['ad_cpc_bids', 'checked_at']]) {
    try {
      const r = await query(`DELETE FROM ${table} WHERE ${col} < $1 RETURNING 1`, [cutoff]);
      if (r.length) console.log(`[Cleanup] ${table}: удалено ${r.length} ошибочных строк`);
    } catch (e) { /* таблицы может не быть — не страшно */ }
  }
}

module.exports = { syncFinanceOnlyFromSheet, syncMonthlyFromSheet, syncPostingArchive,
  parseCsv,
  backfillNewCampaigns, logCampaignSwitches,
  addAutoEvent,
  importPrices,
  dropSheetCache: name => { for (const k of [...SHEET_CACHE.keys()]) if (k.endsWith('|' + name)) SHEET_CACHE.delete(k); },
  syncGeoFromSheet,
  syncFinanceFromSheet,
  ensureFinTables,
  cleanupSheetJunk,
  sheetId,
  fetchSheetRows,
  syncCatalogFromSheet,
  syncAnalyticsFromSheet,
  syncStocksFromSheet,
  syncCampaignsFromSheet,
  syncStatsFromSheet,
  syncCampaignSkusFromSheet,
  syncAdDetailsFromSheet,
};
