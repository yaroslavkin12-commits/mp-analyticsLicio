// Один скрытый документ на весь пакет. Окна и вкладки для WB не создаются.
const wbHosts = ['https://www.wildberries.ru/*', 'https://wildberries.ru/*'];
const wbAlarm = 'wb-prices';
const wbPeriod = 15;
const wbBatchSize = 12;
const wbFrame = 'wb-background.html';
const wbReader = 'wb-background-card';
let wbRunning = false;

async function openWbBackground() {
  if (!chrome.offscreen?.createDocument) throw new Error('В этом браузере недоступен фоновой сбор WB. Обновите браузер.');
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids:[wbReader] });
  if (!registered.length) await chrome.scripting.registerContentScripts([{
    id:wbReader, matches:['https://www.wildberries.ru/catalog/*','https://wildberries.ru/catalog/*'],
    js:['wb-card-reader.js'], allFrames:true, persistAcrossSessions:false, runAt:'document_idle',
  }]);
  const opened = chrome.offscreen.hasDocument ? await chrome.offscreen.hasDocument()
    : (await chrome.runtime.getContexts({ contextTypes:['OFFSCREEN_DOCUMENT'],documentUrls:[chrome.runtime.getURL(wbFrame)] })).length > 0;
  if (!opened) await chrome.offscreen.createDocument({
    url:wbFrame, reasons:['IFRAME_SCRIPTING'],
    justification:'Проверка цены WB Кошелька в карточке без открытых вкладок',
  });
}

async function runWbPrices(nmId, manual = false) {
  if (wbRunning || !await chrome.permissions.contains({ origins:wbHosts })) return;
  if (wbRunning) return;
  wbRunning = true;
  const state = { running: true, at: new Date().toISOString(), checked: 0, saved: 0 };
  let opened = false, paused = false;
  try {
    const { wbPriceBlockedAt } = await chrome.storage.local.get('wbPriceBlockedAt');
    paused = !manual && Date.now() - (wbPriceBlockedAt || 0) < 60 * 60000;
    if (paused) return;
    await chrome.storage.local.set({ wbPriceRun: state });
    const server = await getServer();
    const response = await srvFetch(server + '/api/discounts/wb-targets');
    if (!response.ok) throw new Error('Сервис не выдал артикулы WB (' + response.status + ')');
    const ids = (await response.json()).data || [];
    if (!ids.length) throw new Error('В сервисе пока нет карточек WB с ценой продавца');
    if (nmId && !ids.includes(nmId)) throw new Error('Этот артикул WB не найден среди подключённых кабинетов');
    const { wbPriceCursor } = await chrome.storage.local.get('wbPriceCursor');
    const cursor = wbPriceCursor || '';
    const next = ids.findIndex(id => id > cursor);
    const ordered = next < 0 ? ids : ids.slice(next).concat(ids.slice(0, next));
    const batch = nmId ? [nmId] : ordered.slice(0, wbBatchSize);
    const items = [];
    let lastId = cursor, misses = 0;
    await openWbBackground();
    opened = true;
    for (const id of batch) {
      const result = await chrome.runtime.sendMessage({ type:'wb-read-card',nmId:id }).catch(() => null);
      if (!result || result.blocked || result.unavailable) {
        await chrome.storage.local.set({ wbPriceBlockedAt:Date.now() });
        state.error = result?.blocked ? 'WB запросил проверку. Откройте Wildberries вручную.'
          : 'WB не загрузился в фоне. Следующая автоматическая попытка не раньше чем через час.';
        break;
      }
      state.checked++;
      lastId = id;
      if (result.walletPrice) {
        items.push({ nmId:id,walletPrice:result.walletPrice });
        misses = 0;
      } else if (++misses >= 2) {
        break;
      }
    }
    if (items.length) {
      const uploaded = await srvFetch(server + '/api/discounts/wb-ingest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
      });
      if (!uploaded.ok) throw new Error('Сервис не сохранил цены WB (' + uploaded.status + ')');
      state.saved = (await uploaded.json()).saved || 0;
    }
    if (state.saved && !state.error) await chrome.storage.local.remove('wbPriceBlockedAt');
    if (!nmId) await chrome.storage.local.set({ wbPriceCursor: lastId });
    if (!state.saved && !state.error) state.error = 'В просмотренных карточках не найдено цены с WB Кошельком';
  } catch (error) {
    state.error = error.message;
  } finally {
    if (opened) await chrome.offscreen.closeDocument().catch(() => {});
    wbRunning = false;
    if (!paused) await chrome.storage.local.set({ wbPriceRun: { ...state, running: false } });
  }
}

async function scheduleWbPrices() {
  const alarm = await chrome.alarms.get(wbAlarm);
  if (alarm?.periodInMinutes !== wbPeriod) {
    await chrome.alarms.create(wbAlarm,{ delayInMinutes:wbPeriod,periodInMinutes:wbPeriod });
  }
}
chrome.runtime.onInstalled.addListener(() => { scheduleWbPrices().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { scheduleWbPrices().catch(() => {}); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === wbAlarm) runWbPrices();
});
scheduleWbPrices().catch(() => {});
chrome.runtime.onMessage.addListener((message,_sender,reply) => {
  if (message?.type !== 'runWbPrices') return false;
  const nmId = /^[1-9]\d{0,14}$/.test(message.nmId || '') ? message.nmId : null;
  runWbPrices(nmId,true).then(() => reply({ok:true}), () => reply({ok:false}));
  return true;
});
