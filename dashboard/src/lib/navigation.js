import { isWbCabinet, isDeflyLike } from './cabinets';
const DEFLY_NAV = [
    ['__h','Продажи'],['summary','🏬','Сводка по магазинам'],['sales','📈','Аналитика продаж'],['rnp','🩺','РНП'],['orders','🛒','Лента заказов'],['plan','🎯','План / факт'],['check','🧾','Средний чек'],['abc','🔤','ABC-анализ'],['season','🍂','Сезонность'],['geo','🗺️','География продаж'],
    ['__h','Реклама и поиск'],['ads','📣','Реклама'],['search','🔍','Позиции в поиске'],['discounts','💸','Соинвест'],
    ['__h','Склад'],['fbsOperations','📦','FBS Control'],['inventory','🏬','Остатки'],['production','🧵','Производство'],['buyout','📦','% выкупа'],
    ['__h','Деньги'],['unit','🧩','Юнит-экономика'],['margin','🏷️','Цены и маржа'],['pricelog','📝','Журнал цен'],['pnl','💰','P&L'],['recon','🔎','Сверка отчётов'],
    ['__h','Инструменты'],['notifications','🔔','Уведомления'],['calculator','🧮','Калькулятор'],['costs','🧾','Товары'],['access','🔐','Доступ'],
  ];
const LICIO_NAV = [...DEFLY_NAV.filter(([id]) => id !== 'production').flatMap(entry =>
  entry[0] === 'orders' ? [entry,['fbsControl','📦','Контроль FBS']] : [entry]), ['settings', '⚙️', 'Настройки']];
// Меню одинаковое; недоступные источники остаются на своих местах с подсказкой.
const WB_NAV = DEFLY_NAV;
export const unavailablePage = (cabinet, page) => isWbCabinet(cabinet) && ['search','notifications'].includes(page)
  ? 'Источник WB для этого раздела пока не подключён' : '';
export const navOf = cabinet => isWbCabinet(cabinet) ? WB_NAV : cabinet === 'licio' ? LICIO_NAV : isDeflyLike(cabinet) ? DEFLY_NAV : LICIO_NAV;
export const pagesOf = cabinet => ['sales', ...navOf(cabinet).map(([id]) => id).filter(id => id !== '__h' && id !== 'sales' && !unavailablePage(cabinet, id))];
export const navLabel = (cabinet, page) => (navOf(cabinet).find(([id]) => id === page) || [])[2] || '';
