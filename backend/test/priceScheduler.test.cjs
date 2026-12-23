const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.resolve(__dirname, '../../browser-extension/soinvest/background.js'), 'utf8');

function setup(lastRun, alarms = []) {
  const active = new Map(alarms.map(alarm => [alarm.name, alarm]));
  const calls = [];
  const listeners = [];
  const event = { addListener() {} };
  const chrome = {
    runtime: { onInstalled: event, onStartup: event, onMessage: event },
    alarms: {
      async getAll() { return [...active.values()]; },
      get() {},
      async create(name, options) { active.set(name, { name, ...options }); },
      onAlarm: { addListener(fn) { listeners.push(fn); } },
    },
    storage: { local: { async get() { return { lastRun }; } } },
  };
  const ctx = vm.createContext({ chrome, console, Date, importScripts() {}, calls });
  vm.runInContext(source + `\nrun = async reason => { calls.push(reason); }; retryPrices = async () => { calls.push('retry'); }; this.probe = { scheduledPrices, ensurePriceAlarms };`, ctx);
  return { ...ctx.probe, active, calls, listeners };
}

test('Исчезнувшие будильники восстанавливаются, работающие не сдвигаются', async () => {
  const hourly = { name: 'soinvest', periodInMinutes: 60, scheduledTime: 12345 };
  const s = setup(null, [hourly]);
  await s.ensurePriceAlarms();
  assert.equal(s.active.get('soinvest'), hourly);
  assert.equal(s.active.get('soinvest-retry').periodInMinutes, 5);
});
test('Одновременные будильники выполняют пропущенный сбор и повтор отправки один раз', async () => {
  const s = setup({ finished: new Date(Date.now() - 3 * 86400000).toISOString() });
  await Promise.all([s.scheduledPrices(), s.scheduledPrices()]);
  assert.deepEqual(s.calls, ['по расписанию', 'retry']);
});
test('Свежий сбор не повторяется, прерванный возобновляется', async () => {
  const fresh = setup({ finished: new Date().toISOString() });
  await fresh.scheduledPrices();
  assert.deepEqual(fresh.calls, ['retry']);
  const stalled = setup({ running: true, updatedAt: new Date(Date.now() - 20 * 60000).toISOString() });
  await stalled.scheduledPrices();
  assert.deepEqual(stalled.calls, ['по расписанию', 'retry']);
});
