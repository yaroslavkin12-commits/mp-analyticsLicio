// Проверяем origin, путь и маркер запроса. При отказе WB не открываем вкладку.
let active;
chrome.runtime.onMessage.addListener((message,sender,reply) => {
  if (message?.type === 'wb-card-price' && active && message.token === active.token) {
    let source;
    try { source = new URL(sender.url); } catch { return false; }
    if (!['https://www.wildberries.ru','https://wildberries.ru'].includes(source.origin) ||
        source.pathname !== active.path || source.hash !== '#defly-price=' + active.token) return false;
    const value = message.result?.walletPrice;
    active.finish(message.result?.blocked ? { blocked:true }
      : Number.isFinite(value) && value > 0 ? { walletPrice:value } : { missing:true });
    return false;
  }
  if (message?.type !== 'wb-read-card') return false;
  if (sender.id !== chrome.runtime.id || sender.tab || active || !/^[1-9]\d{0,14}$/.test(message.nmId)) {
    reply({ unavailable:true });
    return false;
  }
  const token = crypto.randomUUID(), path = '/catalog/' + message.nmId + '/detail.aspx';
  const frame = document.createElement('iframe');
  function finish(result) {
    clearTimeout(timeout);
    frame.remove();
    active = null;
    reply(result);
  }
  const timeout = setTimeout(() => finish({ unavailable:true }),13000);
  active = { token,path,finish };
  frame.title = 'Карточка WB';
  frame.width = '1024';
  frame.height = '768';
  frame.src = 'https://www.wildberries.ru' + path + '#defly-price=' + token;
  document.body.append(frame);
  return true;
});
