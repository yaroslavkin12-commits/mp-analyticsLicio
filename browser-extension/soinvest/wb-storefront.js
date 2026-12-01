// Читаем явно подписанную цену из открытой в браузере карточки WB.
function readWbWallet(nmId) {
  if (location.pathname !== '/catalog/' + nmId + '/detail.aspx') return null;
  if (/captcha|проверка безопасности|доступ ограничен|подтвердите, что вы/i.test(document.title)) return { blocked: true };
  const labels = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const wallet = /^с\s+(?:wb|вб)\s+кошельком$/i;
  const amount = /(?:^|[^\d])([\d][\d \u00a0\u202f\u2009]*)(?:[,.](\d{2}))?\s*₽\s*$/;
  let found, value = null;
  while ((found = labels.nextNode())) {
    if (!wallet.test(found.textContent.trim())) continue;
    const label = found.parentElement;
    if (!label?.getClientRects().length) continue;
    for (let box = label; box && box !== document.body; box = box.parentElement) {
      const text = box.innerText || '';
      if (text.length > 240) break;
      const before = text.trim().split(/с\s+(?:wb|вб)\s+кошельком/i)[0].trim();
      const match = amount.exec(before);
      if (!match) continue;
      const price = Number(match[1].replace(/\D/g, '') + (match[2] ? '.' + match[2] : ''));
      if (price > 0) {
        if (value !== null && value !== price) return null;
        value = price;
        break;
      }
    }
  }
  return value == null ? null : { walletPrice: value };
}

const wbHosts = ['https://www.wildberries.ru/*', 'https://wildberries.ru/*'];
const wbBatchSize = 12;
let wbRunning = false;

async function readWbCard(tabId, nmId) {
  const ready = waitComplete(tabId, 12000);
  await chrome.tabs.update(tabId, { url: 'https://www.wildberries.ru/catalog/' + nmId + '/detail.aspx' });
  if (!await ready) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    await sleep(900);
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: readWbWallet, args: [nmId] });
    if (frame?.result) return frame.result;
  }
  return null;
}

async function runWbPrices(nmId, manual = false) {
  if (wbRunning || !await chrome.permissions.contains({ origins: wbHosts })) return;
  if (wbRunning) return;
  wbRunning = true;
  const state = { running: true, at: new Date().toISOString(), checked: 0, saved: 0 };
  let tab, paused = false;
  try {
    const { wbPriceBlockedAt } = await chrome.storage.local.get('wbPriceBlockedAt');
    paused = !manual && Date.now() - (wbPriceBlockedAt || 0) < 30 * 60000;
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
    let lastId = cursor;
    tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    for (const id of batch) {
      let result = null;
      try { result = await readWbCard(tab.id, id); } catch { /* карточка недоступна */ }
      if (result?.blocked) {
        await chrome.storage.local.set({ wbPriceBlockedAt: Date.now() });
        state.error = 'WB запросил проверку браузера. Откройте Wildberries и пройдите её вручную.';
        break;
      }
      state.checked++;
      lastId = id;
      if (result?.walletPrice) items.push({ nmId: id, walletPrice: result.walletPrice });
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
    if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
    wbRunning = false;
    if (!paused) await chrome.storage.local.set({ wbPriceRun: { ...state, running: false } });
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'wb-prices') runWbPrices();
});
chrome.alarms.get('wb-prices').then(alarm => {
  if (!alarm) chrome.alarms.create('wb-prices', { delayInMinutes: 2, periodInMinutes: 2 });
});
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type !== 'runWbPrices') return false;
  const nmId = /^[1-9]\d{0,14}$/.test(message.nmId || '') ? message.nmId : null;
  runWbPrices(nmId, true).then(() => reply({ ok: true }), () => reply({ ok: false }));
  return true;
});
