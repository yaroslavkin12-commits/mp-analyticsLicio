const express = require('express');
const { createHash } = require('node:crypto');
const dayjs = require('dayjs');
const { query } = require('../db');
const { listCabinets } = require('../config/cabinets');
const { cutoff, validMonth } = require('../lib/ozonPlanData');
const { planFacts, planHistory } = require('../lib/salesMarkets');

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
const PREFIX = 'plan:monthly:v1:';
const prefixOf = (bundle, month) => PREFIX + JSON.stringify([bundle, month]).slice(0, -1) + ',';
function keyOf(bundle, month, category, market, volume) {
  const encode = path => PREFIX + JSON.stringify(volume === 'buyouts' ? [bundle, month, path, market, volume] : [bundle, month, path, market]);
  const legacy = encode(category);
  return [...legacy].length <= 128 ? legacy : encode('#' + createHash('sha256').update(category).digest('hex'));
}
const TARGET_FIELDS = ['orders', 'orderRub', 'buyouts', 'buyoutRub', 'spp', 'check', 'payout'];
const COUNT_FIELDS = new Set(['orders','buyouts']);
const cabinetList = () => listCabinets().filter(s => s.family === 'defly' && s.connected && ['ozon', 'wb'].includes(s.platform));
const bundleOf = s => s.id.replace(/_wb$/, '');
const contains = (path, parent) => path === parent || path.startsWith(parent + ' / ');
const DIRECTIONS_KEY = 'plan:monthly:directions:v1';
async function loadDirections() {
  const [row] = await query('SELECT value FROM app_settings WHERE key = $1', [DIRECTIONS_KEY]);
  return row ? JSON.parse(row.value) : { revision: 0, groups: [] };
}

router.post('/directions', wrap(async req => {
  if (req.categoryContexts || req.user?.accessScope) throw fail('Настройки направлений доступны только владельцу', 403);
  const { groups, revision } = req.body || {};
  if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(groups) || groups.length > 50) throw fail('Проверьте направления');
  const ids = new Set(), names = new Set(), paths = [];
  const normalized = groups.map(group => {
    const name = typeof group?.name === 'string' ? group.name.trim() : '';
    const id = group?.id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id) || !name || name.length > 80 || names.has(name.toLocaleLowerCase('ru')) || !Array.isArray(group.paths) || group.paths.length > 250) throw fail('У каждого направления должно быть уникальное название');
    ids.add(id); names.add(name.toLocaleLowerCase('ru'));
    const members = group.paths.map(path => {
      if (typeof path !== 'string' || !path.trim() || path.length > 256 || paths.some(other => contains(path, other) || contains(other, path))) throw fail('Категории в направлениях не должны пересекаться');
      paths.push(path);
      return path;
    });
    return { id, name, paths: members };
  });
  const value = { revision: revision + 1, groups: normalized };
  const [saved] = revision === 0 ? await query(`INSERT INTO app_settings AS current_directions (key,value,updated_at)
    VALUES ($1,$2,NOW()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()
    WHERE (current_directions.value::jsonb->>'revision')::int = 0 RETURNING value`, [DIRECTIONS_KEY, JSON.stringify(value)]) : await query(`UPDATE app_settings SET value=$2, updated_at=NOW()
    WHERE key=$1 AND (value::jsonb->>'revision')::int=$3 RETURNING value`, [DIRECTIONS_KEY, JSON.stringify(value), revision]);
  if (!saved) throw fail('Направления изменились в другом окне. Обновите страницу и повторите сохранение.', 409);
  return JSON.parse(saved.value);
}));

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
  const detailed = req.query.layout === 'table';
  const eligible = cabinetList().filter(s => !ctx || ctx[s.id]);
  const cabinetOptions = eligible.map(({id,label,platform}) => ({id,label,platform}));
  const bundles = [...new Map(cabinetOptions.map(s => [bundleOf(s), { id: bundleOf(s), label: s.label.replace(/ WB$/, '') }])).values()];
  if (detailed && req.query.projection === 'allocation') {
    return { history:await planHistory(eligible,month,category,ctx), _categoryFiltered:!!ctx };
  }
  const prefixes = [...new Set([bundle, ...(detailed ? ['all',...eligible.map(bundleOf)] : [])])].map(id => prefixOf(id, month));
  const canSeeGoal = (id, path, market) => {
    const targets = cabinetList().filter(s => (id === 'all' || bundleOf(s) === id) && (market === 'all' || market === s.platform));
    return targets.length && targets.every(s => !ctx || (ctx[s.id] && (
      ctx[s.id].scope.allCategories || (path && ctx[s.id].scope.paths.some(p => contains(path, p)))
    )));
  };
  const start = dayjs(month + '-01');
  const to = [start.endOf('month').format('YYYY-MM-DD'), (detailed ? dayjs(cutoff()).add(1, 'day').format('YYYY-MM-DD') : cutoff())].sort()[0];
  const dates = Array.from({ length: start.daysInMonth() }, (_, i) => start.add(i, 'day').format('YYYY-MM-DD'));
  const closed = dates.filter(d => d <= to);
  const [stored, fact, directions] = await Promise.all([
    query(`SELECT key, value FROM app_settings
      WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) AS p(prefix) WHERE starts_with(key,p.prefix))`, [prefixes]),
    planFacts(visible, closed.length ? closed : [dates[0]], category, ctx, { detailed }),
    detailed ? loadDirections() : null,
  ]);
  if (!closed.length) for (const shop of fact.shops) { shop.daily = []; shop.byPath = {}; }
  const storedTargets = Object.create(null);
  for (const row of stored) {
    const [id, , keyPath, market, unit = 'orders'] = JSON.parse(row.key.slice(PREFIX.length));
    const { _category, ...goal } = JSON.parse(row.value);
    const path = _category ?? keyPath;
    if (!MARKETS.includes(market) || !canSeeGoal(id, path, market)) continue;
    const goalByUnit = (((storedTargets[id] ||= Object.create(null))[path] ||= Object.create(null))[market] ||= Object.create(null));
    goalByUnit[unit] = { ...goal, revision: goal.revision ?? 0 };
  }
  const goalsByPath = Object.fromEntries(Object.entries(storedTargets[bundle] || {}).map(([path, markets]) => [
    path, Object.fromEntries(Object.entries(markets).flatMap(([market, goals]) => goals[volume] ? [[market, goals[volume]]] : [])),
  ]));
  const targets = detailed ? Object.fromEntries(Object.entries(storedTargets).map(([id, paths]) => [
    id, Object.fromEntries(Object.entries(paths).map(([path, markets]) => [
      path, Object.fromEntries(Object.entries(markets).map(([market, units]) => [
        market, { buyouts:units.buyouts?.orders ?? null, revision:0, ...units.orders },
      ])),
    ])),
  ])) : undefined;
  const aggregate = targets?.all?.[category];
  const usesHistory = MARKETS.some(market => {
    const goal = aggregate?.[market];
    return ['orders','orderRub','buyouts','buyoutRub'].some(metric => Number.isFinite(goal?.[metric]))
      || Object.values(goal?.allocation?.quantities || {}).some(counts => Object.keys(counts).length > 0);
  });
  const history = usesHistory ? await planHistory(eligible,month,category,ctx) : undefined;
  const visibleDirections = directions && ctx ? { ...directions, groups: directions.groups.map(group => ({
    ...group, paths: group.paths.filter(path => fact.categories.some(visiblePath => contains(visiblePath, path)) && visible.some(shop => {
      const scope = ctx[shop.id]?.scope;
      return scope?.allCategories || scope?.paths.some(allowed => contains(path, allowed));
    })),
  })).filter(group => group.paths.length) } : directions;
  return { ...fact, dates, bundles, to: closed.at(-1) || null, goals: goalsByPath[category] || {}, goalsByPath,
    ...(detailed ? { targets, cabinetOptions, history, directions: visibleDirections } : {}), _categoryFiltered: !!ctx };
}));

router.post('/', wrap(async req => {
  const { bundle, month, category, market, volume, shops } = requestScope(req.body || {});
  if (req.categoryContexts) throw fail('Планы доступны только для просмотра', 403);
  if (!shops.some(s => market === 'all' || market === s.platform)) throw fail('Площадка не подключена');
  const { revision, targets } = req.body;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647) throw fail('Обновите данные плана перед сохранением');
  let patch;
  if (targets && volume === 'orders') {
    patch = {};
    for (const field of TARGET_FIELDS) {
      if (!Object.hasOwn(targets, field)) continue;
      const value = targets[field];
      const limit = field === 'spp' ? 100 : 1e8;
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > limit || (COUNT_FIELDS.has(field) && !Number.isInteger(value)))) {
        throw fail('Проверьте значения целей за месяц');
      }
      patch[field] = value;
    }
  } else {
    const { orders, payout } = req.body;
    if (!Number.isSafeInteger(orders) || orders < 0 || orders > 1e8 || !Number.isFinite(payout) || payout <= 0 || payout > 1e8) {
      throw fail('Введите целое число в штуках и положительное поступление за выкуп');
    }
    patch = { orders, payout };
  }
  if (req.body.allocation !== undefined && bundle === 'all' && volume === 'orders') {
    const { months, weights, quantities = {} } = req.body.allocation || {};
    const groups = [
      ...(market === 'all' ? [['ozon','wb']] : []),
      ...MARKETS.filter(id => id !== 'all' && (market === 'all' || id === market))
        .map(id => shops.filter(s => s.platform === id).map(s => s.id)),
    ];
    const ids = new Set(groups.flat());
    if (![1,2,3].includes(months) || !weights || typeof weights !== 'object' || Array.isArray(weights)
      || Object.entries(weights).some(([id,value]) => !ids.has(id) || !Number.isFinite(value) || value < 0 || value > 100)) {
      throw fail('Проверьте период и доли распределения');
    }
    if (groups.some(group => group.reduce((sum,id) => sum + (weights[id] || 0),0) > 100.000001)) {
      throw fail('Сумма ручных долей площадок или магазинов одной площадки превышает 100%');
    }
    if (!quantities || typeof quantities !== 'object' || Array.isArray(quantities)
      || Object.entries(quantities).some(([field, entries]) => !COUNT_FIELDS.has(field)
        || !entries || typeof entries !== 'object' || Array.isArray(entries)
        || Object.entries(entries).some(([id,value]) => !ids.has(id) || !Number.isSafeInteger(value) || value < 0 || value > 1e8))) {
      throw fail('Введите целое количество заказов или выкупов для площадки или магазина');
    }
    patch.allocation = { months, weights, ...(Object.keys(quantities).length ? { quantities } : {}) };
  }
  if (!Object.keys(patch).length) throw fail('Укажите цели за месяц');
  const key = keyOf(bundle, month, category, market, volume);
  const payload = JSON.stringify({ ...patch, _category:category, revision:revision + 1 });
  // Первое сохранение, включая планы без номера версии, и обновление с проверкой версии.
  const [saved] = revision === 0
    ? await query(`INSERT INTO app_settings AS current_plan (key,value,updated_at)
        VALUES ($1,$2,NOW()) ON CONFLICT (key) DO UPDATE
        SET value = (current_plan.value::jsonb || EXCLUDED.value::jsonb)::text, updated_at = NOW()
        WHERE COALESCE((current_plan.value::jsonb->>'revision')::int, 0) = 0 RETURNING value`, [key,payload])
    : await query(`UPDATE app_settings SET value = (value::jsonb || $2::jsonb)::text, updated_at = NOW()
        WHERE key = $1 AND (value::jsonb->>'revision')::int = $3::int RETURNING value`, [key,payload,revision]);
  if (!saved) throw fail('План уже изменился. Обновите страницу и повторите сохранение.', 409);
  const { _category, ...value } = JSON.parse(saved.value);
  return value;
}));

module.exports = router;
