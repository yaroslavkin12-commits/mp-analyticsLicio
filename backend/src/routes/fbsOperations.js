const express = require('express');
const http = require('node:http');
const { pipeline } = require('node:stream');
const { canUseFbs } = require('../lib/accessPolicy');

const router = express.Router();
const csp = "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

router.use((req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' });
  const fail = (status, error) => res.status(status).json({ error });
  if (!req.user) return fail(401, 'Нужен вход');
  if (!canUseFbs(req)) return fail(403, 'Нет доступа к FBS Control');

  const path = req.url.split('?')[0];
  const api = /^\/api\/(?:real|demo)(?:\/[a-zA-Z0-9_.~:%-]+)*$/.test(path);
  const asset = /^\/assets\/[a-zA-Z0-9_.-]+\.(?:js|css)$/.test(path);
  const method = req.method;
  if (!(method === 'GET' || method === 'HEAD' || method === 'POST' && api) ||
      !(path === '/' || api || asset)) return fail(404, 'Страница не найдена');
  if (method === 'POST' && (!req.is('application/json') || !req.body || req.get('Sec-Fetch-Site') === 'cross-site' ||
      req.get('Origin') && req.get('Origin') !== req.protocol + '://' + req.get('Host'))) {
    return fail(403, 'Запрос отклонён');
  }

  const port = Number(process.env.FBS_OPERATIONS_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(503, 'Рабочий сервер FBS Control ещё не подключён');
  if (req.path === '/' && !req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(302, '/api/fbs-operations/');
  const body = method === 'POST' ? Buffer.from(JSON.stringify(req.body)) : null;
  if (body && body.length > 512000) return fail(413, 'Слишком много данных для одного запроса');
  const source = http.request({
    hostname: '127.0.0.1', port, path: req.url, method,
    headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {},
    timeout: 125000,
  }, upstream => {
    res.status(upstream.statusCode);
    for (const header of ['content-type', 'content-disposition', 'referrer-policy']) {
      if (upstream.headers[header]) res.set(header, upstream.headers[header]);
    }
    pipeline(upstream, res, () => {});
  });
  source.on('timeout', () => source.destroy());
  source.on('error', () => {
    if (!res.headersSent && !res.destroyed) fail(503, 'Сервер FBS Control недоступен. Попробуйте обновить раздел.');
  });
  res.on('close', () => source.destroy());
  source.end(body);
});

module.exports = router;
