const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const express = require('express');
const fbsOperations = require('../src/routes/fbsOperations');
const { middleware, publicScope, validate } = require('../src/lib/categoryAccess');

const users = {
  owner: { login: 'evgeniy', role: 'owner' },
  admin: { login: 'admin', role: 'admin' },
  worker: { login: 'worker', role: 'user', fbsAccess: true, accessScope: { fbsOnly: true, paths: [] } },
  other: { login: 'other', role: 'user', fbsAccess: false },
  revoked: { login: 'revoked', role: 'user', fbsAccess: false, accessScope: { fbsOnly: true, paths: [] } },
  both: { login: 'both', role: 'user', fbsAccess: true },
};
async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('FBS Control проверяет сессию и отдельное право, а профиль FBS закрывает аналитику', async t => {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie });
    res.setHeader('content-type', 'text/html');
    res.end('FBS Control');
  });
  const oldPort = process.env.FBS_OPERATIONS_PORT;
  process.env.FBS_OPERATIONS_PORT = String(await listen(t, upstream));
  t.after(() => {
    if (oldPort === undefined) delete process.env.FBS_OPERATIONS_PORT;
    else process.env.FBS_OPERATIONS_PORT = oldPort;
  });

  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.user = users[req.get('X-Test-User')];
    next();
  });
  app.use('/api/fbs-operations', fbsOperations);
  app.use(middleware());
  app.get('/api/sales/data', (_req, res) => res.json({ ok: true }));
  const base = 'http://127.0.0.1:' + await listen(t, http.createServer(app));
  const get = (path, user) => fetch(base + path, { headers: user ? { 'X-Test-User': user, Cookie: 'mp_s=test' } : {} });

  assert.equal((await get('/api/fbs-operations/', null)).status, 401);
  for (const user of ['admin', 'other', 'revoked']) {
    assert.equal((await get('/api/fbs-operations/', user)).status, 403);
    assert.equal((await get('/api/fbs-operations/api/real', user)).status, 403);
  }
  assert.equal(calls.length, 0);
  assert.equal((await get('/api/fbs-operations/api/demo', 'owner')).status, 404);
  for (const user of ['owner', 'worker', 'both']) {
    const response = await get('/api/fbs-operations/', user);
    assert.equal(await response.text(), 'FBS Control');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await get('/api/sales/data', 'worker')).status, 403);
  assert.equal((await get('/api/sales/data', 'revoked')).status, 403);
  assert.equal((await get('/api/sales/data', 'both')).status, 200);
  assert.deepEqual(publicScope(await validate({ fbsOnly:true })).pages, []);
  assert.deepEqual(publicScope({ fbsOnly:true }).cabinets, []);

  const url = base + '/api/fbs-operations/api/real/defly/batch?day=2026-12-13';
  const post = origin => fetch(url, {
    method:'POST', headers:{ 'X-Test-User':'worker', 'Content-Type':'application/json', Origin:origin }, body:'{"items":[]}',
  });
  assert.equal((await post('https://other.invalid')).status, 403);
  assert.equal((await post(base)).status, 200);
  assert.deepEqual(calls.at(-1), { path:'/api/real/defly/batch?day=2026-12-13', body:'{"items":[]}', cookie:undefined });
});
