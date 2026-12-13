const express = require('express');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { isOwner } = require('../lib/accessPolicy');

function createRouter(directory = '/var/lib/mp/fbs-import') {
  const router = express.Router();
  const pending = join(directory, 'pending');
  const limit = 48 * 1024 * 1024;
  router.use(async (req, res, next) => {
    res.set({ 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'" });
    if (!isOwner(req)) return res.status(403).json({ error:'Доступно только владельцу' });
    if (!req.secure || !/^(?:app\.)?defly-analytics\.ru$/i.test(req.get('Host'))) return res.sendStatus(404);
    try { await fs.access(directory, constants.R_OK | constants.W_OK); }
    catch { return res.sendStatus(404); }
    return next();
  });
  router.get('/', (_req, res) => res.type('html').send(`<!doctype html><html lang="ru"><meta charset="utf-8"><title>Импорт FBS Control</title>
<h1>Разовый импорт FBS Control</h1><label>Подготовленный файл <input id="snapshot" type="file" accept=".fbs-transfer"></label>
<button id="upload" type="button">Загрузить снимок</button><p id="result" role="status"></p><script src="/api/fbs-import/upload.js"></script></html>`));
  router.get('/upload.js', (_req, res) => res.type('application/javascript').send(`document.getElementById('upload').onclick=async () => {
    const file = document.getElementById('snapshot').files[0];
    const status = document.getElementById('result');
    if (!file) { status.textContent='Выберите подготовленный снимок'; return; }
    document.getElementById('upload').disabled = true;
    status.textContent='Загружаем снимок…';
    try {
      const r=await fetch('/api/fbs-import/snapshot',{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
      const data=await r.json();
      status.textContent=r.ok?'Снимок принят. Сервер проверит его и запустит FBS Control.':data.error;
    } catch { status.textContent='Загрузка не завершилась. Обновите страницу для повторной попытки.'; }
  };`));
  router.post('/snapshot', (req, res, next) => {
    if (req.get('Origin') !== 'https://' + req.get('Host') || !req.is('application/octet-stream') ||
        (req.get('Content-Encoding') || 'identity') !== 'identity') return res.status(403).json({error:'Запрос отклонён'});
    return next();
  }, express.raw({ type:'application/octet-stream', limit, inflate:false }), async (req, res) => {
    const {body} = req;
    if (!Buffer.isBuffer(body) || body.length < 4136 || body.subarray(0,8).toString() !== 'FBSDBv1\n' ||
        body.subarray(40,56).toString() !== 'SQLite format 3\x00') {
      return res.status(400).json({error:'Неверный формат снимка FBS Control'});
    }
    const temporary = join(directory, `upload-${randomUUID()}`);
    try {
      await fs.writeFile(temporary, body, {flag:'wx',mode:0o600});
      await fs.link(temporary,pending);
      return res.status(202).json({ok:true});
    } catch (error) {
      return error.code === 'EEXIST' ? res.status(409).json({error:'Снимок уже принят'}) :
        res.status(503).json({error:'Сервер не смог сохранить снимок'});
    } finally { await fs.unlink(temporary).catch(() => {}); }
  });
  router.use((error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : 400).json({error:'Проверьте размер и формат файла'});
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
