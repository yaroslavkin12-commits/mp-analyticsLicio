const express = require('express');
const dayjs = require('dayjs');
const { query, getPool } = require('../db');
const { isOwner } = require('../lib/accessPolicy');
const { categories, ozon, wb } = require('../lib/licioWeeklyFacts');

const router = express.Router();
const planFields = ['orders', 'buyouts', 'average', 'buyoutRate', 'margin', 'roi', 'stock'];
const workshopFields = ['plan', 'fact'];
const todayInMoscow = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
const storageKey = month => 'plan:licio:weekly:' + month;
const empty = () => ({ revision: 0, ozon: {}, wb: {}, workshop: {} });

router.use((req, res, next) => {
  if (!isOwner(req)) return res.status(403).json({ success: false, error: 'Доступно владельцу Licio' });
  next();
});

function readMonth(value) {
  if (typeof value !== 'string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(value)) throw Object.assign(new Error('Выберите месяц плана'), { status: 400 });
  return value;
}

async function loadPlan(month) {
  const values = await query('SELECT key,value FROM app_settings WHERE key=ANY($1::text[])', [[storageKey(month), 'plan:licio:v2:' + month, 'plan:licio:' + month]]);
  const settings = new Map(values.map(r => [r.key, JSON.parse(r.value)]));
  if (settings.has(storageKey(month))) return settings.get(storageKey(month));
  const plan = empty();
  const version = settings.get('plan:licio:v2:' + month);
  const old = settings.get('plan:licio:' + month) || {};
  for (const name of categories) {
    const row = old[name] || {};
    const target = version?.versions?.find(v => v.id === version.activeId)?.targets?.find(t => t.path === name);
    const buyouts = target?.qty ?? row.salesQty ?? null;
    const average = target?.mean ?? (buyouts > 0 && Number.isFinite(row.payout) ? row.payout / buyouts : null);
    plan.ozon[name] = { orders: row.orders ?? null, buyouts, average, margin: row.margin ?? null };
  }
  return plan;
}

function clean(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('Проверьте категории и значения плана'), { status: 400 });
  const result = {};
  for (const [name, values] of Object.entries(input)) {
    if (!categories.includes(name) || !values || typeof values !== 'object') throw Object.assign(new Error('Неизвестная категория Licio'), { status: 400 });
    const row = {};
    for (const field of fields) {
      const value = values[field];
      if (value == null || value === '') continue;
      const isCount = ['orders','buyouts','stock','plan','fact'].includes(field);
      const min = ['margin','roi'].includes(field) ? -10000 : 0;
      const max = ['margin','buyoutRate'].includes(field) ? 100 : 1e9;
      if (!Number.isFinite(value) || value < min || value > max || (isCount && !Number.isInteger(value))) {
        throw Object.assign(new Error('Проверьте число в категории «' + name + '»'), { status: 400 });
      }
      row[field] = value;
    }
    if (row.orders != null && row.buyouts != null && row.buyouts > row.orders) {
      throw Object.assign(new Error('Выкупы не могут превышать заказы в категории «' + name + '»'), { status: 400 });
    }
    result[name] = row;
  }
  return result;
}

router.get('/', async (req, res, next) => {
  try {
    const month = readMonth(req.query.month);
    res.json({ success: true, data: { plan: await loadPlan(month), categories } });
  } catch (error) { next(error); }
});

router.get('/actual', async (req, res, next) => {
  try {
    const month = readMonth(req.query.month);
    const from = month + '-01';
    const end = dayjs(from).endOf('month').format('YYYY-MM-DD');
    const yesterday = dayjs(todayInMoscow()).subtract(1, 'day').format('YYYY-MM-DD');
    const to = end < yesterday ? end : yesterday;
    const results = from <= to ? await Promise.allSettled([ozon(from, to), wb(from, to)]) : [];
    const markets = {};
    for (const [index, id] of ['ozon', 'wb'].entries()) {
      if (results[index]?.status === 'rejected') console.warn('[План Licio]', id, results[index].reason.message);
      markets[id] = results[index]?.value || null;
    }
    res.json({ success: true, data: { from, to: from <= to ? to : null, end, markets } });
  } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
  try {
    const { month, revision, ozon, wb, workshop } = req.body;
    const key = storageKey(readMonth(month));
    const updated = { revision: revision + 1, ozon: clean(ozon, planFields), wb: clean(wb, planFields), workshop: clean(workshop, workshopFields) };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const { rows } = await client.query('SELECT value FROM app_settings WHERE key=$1 FOR UPDATE', [key]);
      const saved = rows[0] ? JSON.parse(rows[0].value) : empty();
      if (revision !== saved.revision) throw Object.assign(new Error('План изменён в другом окне. Обновите страницу.'), { status: 409 });
      await client.query('INSERT INTO app_settings (key,value,updated_at) VALUES ($1,$2,NOW()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()', [key, JSON.stringify(updated)]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    res.json({ success: true, data: updated });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (!error.status) console.error('[План Licio]', error.message);
  res.status(error.status || 500).json({ success: false, error: error.status ? error.message : 'Не удалось загрузить или сохранить план Licio' });
});

module.exports = router;
