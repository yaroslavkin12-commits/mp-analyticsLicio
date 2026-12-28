// Кабинеты (юрлица/магазины) — задел на мультитенантность. Пока полноценно
// разведена только реклама (см. collectors/ads/*), Дашборд и Остатки
// по-прежнему работают только с "родными" переменными окружения (Licio),
// но структура готова к тому, чтобы позже завести туда и Defly.
//
// Токены Defly — это ДВА разных API Ozon:
//  - Seller API (Client-Id + Api-Key)      — тот же тип ключа, что уже
//    используется для Licio (остатки/заказы/аналитика).
//  - Performance API (Client-Id + Client-Secret) — отдельный OAuth-токен
//    именно для рекламного кабинета (расходы, ставки, статистика по кампаниям).

const CABINETS = {
  licio: {
    label: 'Licio',
    ozonClientId: process.env.OZON_CLIENT_ID || null,
    ozonApiKey: process.env.OZON_API_KEY || null,
    ozonPerfClientId: process.env.OZON_PERF_CLIENT_ID || null,
    ozonPerfSecret: process.env.OZON_PERF_SECRET || null,
    // Сессия кабинета seller.ozon.ru (не Seller API!) — нужна только для
    // получения реальной цены на витрине с учётом Соинвеста Ozon, которую
    // публичный Seller API не отдаёт (см. collectors/ads/ozonInternalPrices.js).
    ozonSellerCookie: process.env.OZON_SELLER_COOKIE || null,
    ozonCompanyId: process.env.OZON_COMPANY_ID || null,
  },
  defly: {
    label: 'Defly',
    ozonClientId: process.env.DEFLY_OZON_CLIENT_ID || null,
    ozonApiKey: process.env.DEFLY_OZON_API_KEY || null,
    ozonPerfClientId: process.env.DEFLY_OZON_PERF_CLIENT_ID || null,
    ozonPerfSecret: process.env.DEFLY_OZON_PERF_SECRET || null,
    ozonSellerCookie: process.env.DEFLY_OZON_SELLER_COOKIE || null,
    ozonCompanyId: process.env.DEFLY_OZON_COMPANY_ID || null,
  },
};

// Магазины Ozon, которые собирает отдельная Google-таблица (свой скрипт Apps
// Script, ключи — только в его свойствах). Кабинет включается, когда на Render
// задана переменная ADS_SHEET_ID_<ID> (например ADS_SHEET_ID_NABAUTO).
// family: 'defly' — те же товары (дефлекторы): категории и марки авто по
// правилам Defly, ручные категории Defly действуют и здесь.
const SHEET_SHOPS = [
  ['nabauto', 'NABauto', '3614467'],
  ['alex', 'Alex', '1051512'],
  ['fullgas', 'Fullgas', '2974129'],
  ['accent', 'Accent Line', '3333052'],
  ['adcars', 'ADCars', null],
];
// Публичные номера компаний сверены с действовавшим сбором Render 14.11.2026.
// Это не API-ключи; переменная окружения имеет приоритет.
for (const [id, label, companyId] of SHEET_SHOPS) CABINETS[id] = { label, platform: 'ozon', family: 'defly', sheetOnly: true, ozonCompanyId: process.env[`${id.toUpperCase()}_OZON_COMPANY_ID`] || companyId };
// Неполный архив нового кабинета не должен обнулять периоды общего производства.
CABINETS.adcars.productionDemand = false;
CABINETS.defly.platform = 'ozon'; CABINETS.defly.family = 'defly';

const WB_SHOPS = ['defly', 'nabauto', 'alex', 'accent', 'adcars'];
for (const id of WB_SHOPS) {
  CABINETS[id + '_wb'] = { label: CABINETS[id].label + ' WB', platform: 'wb', family: 'defly', wbBridge: true };
}
CABINETS.licio_wb = { label: 'Licio WB', platform: 'wb', family: 'licio', wbBridge: true };
const isWb = id => typeof id === 'string' && Object.hasOwn(CABINETS, id) && CABINETS[id].wbBridge === true;

const sheetEnv = id => process.env[`ADS_SHEET_ID_${id.toUpperCase()}`] || null;
// Кабинет подключён: для магазинов из отдельной таблицы — задан её ID.
function isConnected(id) {
  const c = CABINETS[id];
  if (!c) return false;
  if (c.wbBridge) return !!sheetEnv(id);
  if (c.sheetOnly) return !!sheetEnv(id);
  return true;
}
const familyOf = id => (CABINETS[id] && CABINETS[id].family) || id;

function listCabinets() {
  return Object.entries(CABINETS).map(([id, c]) => ({
    id,
    label: c.label,
    platform: c.platform || null,
    family: c.family || null,
    connected: isConnected(id),
    ozonSellerConfigured: !!(c.ozonClientId && c.ozonApiKey),
    ozonPerfConfigured: !!(c.ozonPerfClientId && c.ozonPerfSecret),
    ozonSessionConfigured: !!(c.ozonSellerCookie && c.ozonCompanyId),
  }));
}

function getCabinet(id) {
  const cfg = CABINETS[id];
  if (!cfg) throw new Error(`Неизвестный кабинет: ${id}`);
  return cfg;
}

module.exports = { CABINETS, listCabinets, getCabinet, isConnected, familyOf, isWb };
