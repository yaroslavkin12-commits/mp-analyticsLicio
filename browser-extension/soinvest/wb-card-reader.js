// Выполняется только в карточке внутри фонового документа расширения.
function readWbWallet(nmId) {
  if (location.pathname !== '/catalog/' + nmId + '/detail.aspx') return null;
  if (/captcha|проверка безопасности|доступ ограничен|подтвердите, что вы/i.test(document.title) ||
      document.querySelector('script[src^="/__wbaas/challenges/"]')) return { blocked:true };
  if (!document.body) return null;
  const labels = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const wallet = /^с\s+(?:wb|вб)\s+кошельком$/i;
  const amount = /(?:^|[^\d])([\d][\d \u00a0\u202f\u2009]*)(?:[,.](\d{2}))?\s*₽\s*$/;
  let found, value = null;
  while ((found = labels.nextNode())) {
    if (!wallet.test(found.textContent.trim())) continue;
    const label = found.parentElement;
    if (!label || ['SCRIPT','STYLE','TEMPLATE'].includes(label.tagName)) continue;
    // В скрытом документе Chromium может не рассчитывать прямоугольники.
    // Скрытые версии виджета отбрасываем по стилям и атрибутам.
    let hidden = false;
    for (let box = label; box && box !== document.body; box = box.parentElement) {
      const style = getComputedStyle(box);
      if (box.hidden || box.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden') {
        hidden = true;
        break;
      }
    }
    if (hidden) continue;
    for (let box = label; box && box !== document.body; box = box.parentElement) {
      const text = box.innerText || box.textContent || '';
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

const wbRequest = /^#defly-price=([0-9a-f-]+)$/.exec(location.hash);
const wbProduct = /^\/catalog\/([1-9]\d{0,14})\/detail\.aspx$/.exec(location.pathname);
if (window.top !== window && wbRequest && wbProduct) {
  let finished = false, timer;
  const observer = new MutationObserver(check);
  const deadline = setTimeout(() => send(null), 9500);
  function send(result) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    clearTimeout(timer);
    observer.disconnect();
    chrome.runtime.sendMessage({ type:'wb-card-price', token:wbRequest[1], result }).catch(() => {});
  }
  function check() {
    if (timer || finished) return;
    timer = setTimeout(() => {
      timer = null;
      const result = readWbWallet(wbProduct[1]);
      if (result) send(result);
    },250);
  }
  observer.observe(document.documentElement,{ childList:true,subtree:true,characterData:true });
  check();
}
