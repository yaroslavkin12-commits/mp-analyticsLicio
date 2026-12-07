// Проверка доступна при сбое входа. Наружу уходят только фиксированные категории ошибок.
function reasonOf(error) {
  const code = error?.code;
  const message = String(error?.message ?? '');
  if (/quota|compute time limit|data transfer limit|usage limit|plan limit/i.test(message)) return 'database_limit';
  if (/endpoint (?:is )?(?:disabled|suspended)|project (?:is )?(?:disabled|suspended)/i.test(message)) return 'database_suspended';
  if (code === '53100' || /no space left on device/i.test(message)) return 'storage_full';
  if (code === '28P01' || code === '28000') return 'database_credentials';
  if (code === '3D000') return 'database_missing';
  if (code === '53300' || /too many connections/i.test(message)) return 'database_connections';
  if (code === '57014' || /timeout|timed out/i.test(message)) return 'timeout';
  if (/^(08\w{3}|57P0[123]|ECONN\w+|ENOTFOUND|EAI_AGAIN|ENETUNREACH)$/.test(code ?? '')) return 'database_connection';
  if (code === '42P01' || code === '42703' || code === '42501') return 'database_schema_or_permissions';
  return 'internal';
}

module.exports = function serviceHealth({ checkDatabase, checkAuth }) {
  let started = false, startupFailure, lastCheck, pending;

  async function check() {
    try { await checkDatabase(); }
    catch (error) { return { status: 'unavailable', component: 'database', reason: reasonOf(error) }; }
    if (startupFailure) return { status: 'unavailable', component: 'startup', reason: startupFailure };
    if (!started) return { status: 'starting' };
    try { await checkAuth(); }
    catch (error) { return { status: 'unavailable', component: 'authorization', reason: reasonOf(error) }; }
    return { status: 'ok' };
  }

  return {
    markStarted() {
      started = true;
      startupFailure = undefined;
      lastCheck = undefined;
    },
    markStartupFailed(error) {
      started = false;
      startupFailure = reasonOf(error);
      lastCheck = undefined;
    },
    requireStarted(req, res, next) {
      if (started) return next();
      res.set('Cache-Control', 'no-store').status(503).send('Defly временно недоступен');
    },
    async route(req, res) {
      if (!lastCheck || Date.now() - lastCheck.at >= 5000) {
        pending ??= check().then(result => { lastCheck = { result, at: Date.now() }; })
          .finally(() => { pending = undefined; });
        await pending;
      }
      const result = lastCheck.result;
      res.set('Cache-Control', 'no-store').status(result.status === 'ok' ? 200 : 503)
        .json({ ...result, time: new Date().toISOString() });
    },
  };
};
