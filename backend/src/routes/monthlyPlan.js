const express = require('express');
const dayjs = require('dayjs');
const { query } = require('../db');
const { listCabinets } = require('../config/cabinets');
const { cutoff, validMonth } = require('../lib/ozonPlanData');
const { planFacts } = require('../lib/salesMarkets');

const router = express.Router();
const MARKETS = ['all', 'ozon', 'wb'];
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const wrap = fn => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: await fn(req) });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Не удалось получить или сохранить месячный план' });
  }
};
const keyOf = (bundle, month, category, market, volume) => `plan:monthly:v1:${JSON.stringify(volume === 'buyouts' ? [bundle, month, category, market, volume] : [bundle, month, category, market])}`;
const cabinetList = () => listCabinets().filter(s => s.family === 'defly' && s.connected && ['ozon', 'wb'].includes(s.platform));
const bundleOf = s => s.id.replace(/_wb$/, '');
const contains = (path, parent) => path === parent || path.startsWith(parent + ' / ');

function requestScope(input) {
  const { bundle, month, category = '', market = 'all', volume = 'orders' } = input;
  if (typeof month !== 'string' || !validMonth(month) || typeof category !== 'string' || category.length > 256 || !MARKETS.includes(market) || !['orders','buyouts'].includes(volume)) throw fail('Выберите месяц, категорию и площадку');
  const shops = cabinetList().filter(s => bundle === 'all' || bundleOf(s) === bundle);
  if (!shops.length) throw fail('Кабинет не подключён');
  return { bundle, month, category, market, volume, shops };
}

router.get('/', wrap(async req => {
  const { bundle, month, category, volume, shops } = requestScope(req.query);
  const ctx = req.categoryContexts;
  const visible = shops.filter(s => !ctx || ctx[s.id]);
  if (!visible.length) throw fail('Нет доступа к этому кабинету', 403);
  const canSeeGoal = (path, market) => {
    const targets = shops.filter(s => market === 'all' || market === s.platform);
    return targets.length && targets.every(s => !ctx || (ctx[s.id] && (
      ctx[s.id].scope.allCategories || (path && ctx[s.id].scope.paths.some(p => contains(path, p)))
    )));
  };
  const prefix = 'plan:monthly:v1:' + JSON.stringify([bundle, month]).slice(0, -1) + ',';
  const start = dayjs(month + '-01');
  const to = [start.endOf('month').format('YYYY-MM-DD'), cutoff()].sort()[0];
  const dates = Array.from({ length: start.daysInMonth() }, (_, i) => start.add(i, 'day').format('YYYY-MM-DD'));
  const closed = dates.filter(d => d <= to);
  const [stored, fact] = await Promise.all([
    query('SELECT key, value FROM app_settings WHERE starts_with(key, $1)', [prefix]),
    planFacts(visible, closed.length ? closed : [dates[0]], category, ctx),
  ]);
  if (!closed.length) for (const shop of fact.shops) { shop.daily = []; shop.byPath = {}; }
  const goalsByPath = Object.create(null);
  for (const row of stored) {
    const [, , path, market, unit = 'orders'] = JSON.parse(row.key.slice('plan:monthly:v1:'.length));
    if (unit !== volume || !MARKETS.includes(market) || !canSeeGoal(path, market)) continue;
    (goalsByPath[path] ||= {})[market] = JSON.parse(row.value);
  }
  const bundles = [...new Map(cabinetList().filter(s => !ctx || ctx[s.id]).map(s => [bundleOf(s), { id: bundleOf(s), label: s.label.replace(/ WB$/, '') }])).values()];
  return { ...fact, dates, bundles, to: closed.at(-1) || null, goals: goalsByPath[category] || {}, goalsByPath, _categoryFiltered: !!ctx };
}));

router.post('/', wrap(async req => {
  const { bundle, month, category, market, volume, shops } = requestScope(req.body || {});
  if (!shops.some(s => market === 'all' || market === s.platform)) throw fail('Площадка не подключена');
  const { orders, payout, revision } = req.body;
  if (!Number.isSafeInteger(orders) || orders < 0 || orders > 1e8 || !Number.isFinite(payout) || payout <= 0 || payout > 1e8 || !Number.isSafeInteger(revision) || revision < 0) throw fail('Введите целое число заказов и положительное поступление за выкуп');
  const value = { orders, payout, revision: revision + 1 };
  const [saved] = await query(`INSERT INTO app_settings AS current_plan (key, value, updated_at)
    SELECT $1, $2, NOW() WHERE $3::int = 0 OR EXISTS (SELECT 1 FROM app_settings WHERE key = $1)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    WHERE (current_plan.value::jsonb->>'revision')::int = $3
    RETURNING key`, [keyOf(bundle, month, category, market, volume), JSON.stringify(value), revision]);
  if (!saved) throw fail('План уже изменился. Обновите страницу и повторите сохранение.', 409);
  return value;
}));

module.exports = router;
