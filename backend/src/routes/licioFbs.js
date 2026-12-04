const express = require('express');
const crypto = require('node:crypto');
const { getPool, query } = require('../db');
const { isAdmin, isOwner } = require('../lib/accessPolicy');
const { autoPath, OV_SQL, overrideArgs } = require('../lib/categories');
const fbs = require('../lib/licioFbs');
const router = express.Router();
const syncedFields = ['live','postings','finance','rating','financeRun','cancellations'];
const maxRows = 35000;

let schema;
function ensure() {
  schema ||= getPool().query(`
    CREATE TABLE IF NOT EXISTS licio_fbs_postings (
      id text PRIMARY KEY, created_at timestamptz NOT NULL, observed_at timestamptz NOT NULL, info jsonb NOT NULL
    );
    CREATE INDEX IF NOT EXISTS licio_fbs_postings_created ON licio_fbs_postings(created_at);
    CREATE TABLE IF NOT EXISTS licio_fbs_status_history (
      posting_id text NOT NULL, observed_at timestamptz NOT NULL, info jsonb NOT NULL,
      PRIMARY KEY (posting_id, observed_at)
    );
    CREATE TABLE IF NOT EXISTS licio_fbs_charges (
      charge_day date NOT NULL, id text NOT NULL, posting_id text, info jsonb NOT NULL, PRIMARY KEY (charge_day,id)
    );
    CREATE INDEX IF NOT EXISTS licio_fbs_charges_posting ON licio_fbs_charges(posting_id);
    CREATE TABLE IF NOT EXISTS licio_fbs_cancellations (
      posting_id text PRIMARY KEY, cancelled_at timestamptz NOT NULL, party text NOT NULL, reason text NOT NULL,
      warehouse text NOT NULL DEFAULT '', date_only boolean NOT NULL DEFAULT false
    );
    ALTER TABLE licio_fbs_cancellations ADD COLUMN IF NOT EXISTS date_only boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS licio_fbs_cancellations_date ON licio_fbs_cancellations(cancelled_at);
    CREATE TABLE IF NOT EXISTS licio_fbs_sync (
      stream text NOT NULL, day text NOT NULL, at timestamptz, error text, data jsonb,
      PRIMARY KEY(stream,day)
    );
  `).catch(error => { schema = null; throw error; });
  return schema;
}

const safeError = (res, status, error) => res.status(status).json({success:false,error});
const hashKey = key => crypto.createHash('sha256').update(key).digest();
async function verify(req) {
  const credential = req.get('X-Licio-Fbs-Key');
  if (credential) {
    if (!/^fbs_[a-f0-9]{64}$/.test(credential)) return 401;
    await ensure();
    const [keeper] = await query("SELECT data->>'hash' AS hash FROM licio_fbs_sync WHERE stream='connector' AND day='current'");
    if (!keeper?.hash) return 401;
    return crypto.timingSafeEqual(hashKey(credential),Buffer.from(keeper.hash,'hex')) ? 0 : 401;
  }
  const secret = process.env.LICIO_FBS_SYNC_SECRET;
  const ts = req.get('X-Sync-Timestamp') || '';
  const signature = req.get('X-Sync-Signature') || '';
  if (!secret || secret.length < 32) return 503;
  if (!req.wbRawBody || !/^\d{13}$/.test(ts) || Math.abs(Date.now()-Number(ts)) > 600000 || !/^[0-9a-f]{64}$/i.test(signature)) return 401;
  const expected = crypto.createHmac('sha256', secret).update(ts+'.').update(req.wbRawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature,'hex')) ? 0 : 401;
}

const text = (v, max = 180) => typeof v === 'string' ? v.slice(0,max) : '';
const stamp = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) && Date.parse(v)>0 ? new Date(v).toISOString() : null;
const int = v => Number.isSafeInteger(v) ? v : null;
function posting(row) {
  const id = text(row.id, 100), createdAt = stamp(row.createdAt);
  if (!id || !createdAt || !text(row.status) || !Array.isArray(row.products)) throw Error('Неполная запись отправления');
  const products = row.products.map(p => ({
    offer:text(p.offer), sku:text(p.sku), name:text(p.name,250), qty:int(p.qty), valueCents:int(p.valueCents),
  }));
  return { id, createdAt, order:text(row.order), status:text(row.status), substatus:text(row.substatus),
    warehouse:text(row.warehouse), warehouseId:text(row.warehouseId), zone:text(row.zone),
    delivery:text(row.delivery), deliveryId:text(row.deliveryId), cancelAt:stamp(row.cancelAt),
    cancelReason:text(row.cancelReason), cancelParty:text(row.cancelParty), handedAt:stamp(row.handedAt),
    deadline:stamp(row.deadline),
    onTimeTariffRate:Number.isFinite(row.onTimeTariffRate) && row.onTimeTariffRate>=0 && row.onTimeTariffRate<=100 ? row.onTimeTariffRate : null,
    products };
}
function charge(row, date) {
  const id = text(row.id,240), originalId = text(row.originalId), name = text(row.name,300), cents = int(row.cents);
  if (!id || !originalId || !name || cents == null) throw Error('Неполная запись начисления');
  return {id, originalId, name, cents, date, kind:fbs.classify(name), postingId:text(row.postingId,100),
    sku:text(row.sku,64), typeId:text(row.typeId,64), scheme:text(row.scheme,24).toUpperCase()};
}
function cancellation(row,day) {
  const id = text(row.id,100), at = stamp(row.at);
  if (!id || !at || fbs.moscowDay(at)<fbs.START || Date.parse(at)>Date.now()) throw Error('Неверная дата или номер отмены');
  if (day !== 'current' && fbs.moscowDay(at)!==day) throw Error('Дата отмены не совпадает с днём снимка');
  const party = ['seller','buyer','ozon'].includes(row.party) ? row.party : 'unknown';
  return {id,at,party,reason:text(row.reason,400),warehouse:text(row.warehouse),dateOnly:day!=='current'};
}
async function ingest(client, { stream, day, at, rows, error, index, indexFrom, indexTo }) {
  // Один подписанный снимок за конкретный день. При повторной отправке
  // или опоздавшем запросе выигрывает более свежий снимок.
  await client.query('SELECT pg_advisory_xact_lock(736047)');
  const previous = (await client.query('SELECT at FROM licio_fbs_sync WHERE stream=$1 AND day=$2',[stream,day])).rows[0];
  if (previous?.at && new Date(previous.at).toISOString() >= at) return;
  if (error) {
    await client.query(`INSERT INTO licio_fbs_sync(stream,day,error) VALUES ($1,$2,$3)
      ON CONFLICT(stream,day) DO UPDATE SET error=excluded.error`,[stream,day,error]);
    return;
  }
  if (stream === 'finance') {
    await client.query('DELETE FROM licio_fbs_charges WHERE charge_day=$1',[day]);
    await client.query(`INSERT INTO licio_fbs_charges(charge_day,id,posting_id,info)
      SELECT $1, rec->>'id', nullif(rec->>'postingId',''), rec FROM jsonb_array_elements($2::jsonb) rec`,[day,JSON.stringify(rows)]);
  }
  if (stream === 'cancellations') {
    await client.query(`INSERT INTO licio_fbs_cancellations(posting_id,cancelled_at,party,reason,warehouse,date_only)
      SELECT n->>'id',(n->>'at')::timestamptz,n->>'party',n->>'reason',n->>'warehouse',(n->>'dateOnly')::boolean FROM jsonb_array_elements($1::jsonb) n
      ON CONFLICT(posting_id) DO UPDATE SET cancelled_at=excluded.cancelled_at,party=excluded.party,
        reason=excluded.reason,warehouse=excluded.warehouse,date_only=excluded.date_only
      WHERE NOT excluded.date_only OR licio_fbs_cancellations.date_only AND excluded.cancelled_at<=licio_fbs_cancellations.cancelled_at`,[JSON.stringify(rows)]);
  }
  if (stream === 'postings' || stream === 'live') {
    const params = [at,JSON.stringify(rows)];
    await client.query(`INSERT INTO licio_fbs_status_history(posting_id,observed_at,info)
      SELECT n->>'id',$1,jsonb_build_object('status',n->>'status','substatus',n->>'substatus','deadline',n->>'deadline')
      FROM jsonb_array_elements($2::jsonb) n
      LEFT JOIN licio_fbs_postings old ON old.id=n->>'id'
      WHERE (old.observed_at IS NULL OR old.observed_at <= $1) AND
        (old.info->>'status',old.info->>'substatus',old.info->>'deadline') IS DISTINCT FROM
        (n->>'status',n->>'substatus',n->>'deadline')
      ON CONFLICT DO NOTHING`,params);
    await client.query(`INSERT INTO licio_fbs_postings(id,created_at,observed_at,info)
      SELECT n->>'id',(n->>'createdAt')::timestamptz,$1::timestamptz,
        n || jsonb_build_object('liveObservedAt',CASE WHEN $3='live' THEN $1::timestamptz ELSE NULL END,'lateObservedAt',CASE WHEN n->>'status' IN ('awaiting_packaging','awaiting_deliver','awaiting_approve','not_accepted')
          AND (n->>'deadline')::timestamptz < $1::timestamptz AND n->>'handedAt' IS NULL THEN $1::timestamptz ELSE NULL END)
      FROM jsonb_array_elements($2::jsonb) n
      ON CONFLICT (id) DO UPDATE SET created_at=excluded.created_at, observed_at=excluded.observed_at,
      info=excluded.info || jsonb_strip_nulls(jsonb_build_object(
        'deadline',coalesce(excluded.info->>'deadline',licio_fbs_postings.info->>'deadline'),
        'handedAt',coalesce(excluded.info->>'handedAt',licio_fbs_postings.info->>'handedAt'),
        'cancelAt',coalesce(excluded.info->>'cancelAt',licio_fbs_postings.info->>'cancelAt'),
        'cancelParty',coalesce(nullif(nullif(excluded.info->>'cancelParty','unknown'),''),licio_fbs_postings.info->>'cancelParty'),
        'cancelReason',coalesce(nullif(excluded.info->>'cancelReason',''),licio_fbs_postings.info->>'cancelReason'),
        'lateObservedAt',coalesce(licio_fbs_postings.info->>'lateObservedAt',excluded.info->>'lateObservedAt'),
        'liveObservedAt',coalesce(excluded.info->>'liveObservedAt',licio_fbs_postings.info->>'liveObservedAt'),
        'cancelObservedAt',coalesce(licio_fbs_postings.info->>'cancelObservedAt',CASE
          WHEN $3='live' AND licio_fbs_postings.info->>'status' <> 'cancelled'
            AND excluded.info->>'status'='cancelled' THEN excluded.observed_at::text ELSE NULL END)))
      WHERE licio_fbs_postings.observed_at <= excluded.observed_at`,[...params,stream]);
  }
  const data = stream === 'rating' ? {index,indexFrom,indexTo} : null;
  await client.query(`INSERT INTO licio_fbs_sync(stream,day,at,error,data) VALUES ($1,$2,$3,NULL,$4)
    ON CONFLICT(stream,day) DO UPDATE SET at=excluded.at,error=NULL,data=excluded.data`,[stream,day,at,data]);
  if (stream === 'financeRun') await client.query(`DELETE FROM licio_fbs_sync WHERE stream='refresh' AND at<=$1`,[at]);
}
router.post('/ingest', async (req,res,next) => {
  let denied;
  try { denied = await verify(req); } catch(error) { return next(error); }
  if (denied) return safeError(res,denied,'Подключение сборщика LICIO не подтверждено');
  const { cabinet, stream, day, at, error, index, indexFrom, indexTo, rows } = req.body || {};
  if (cabinet !== 'licio' || !syncedFields.includes(stream) || !stamp(at) || (!error && !Array.isArray(rows))
    || rows?.length > maxRows || (['postings','finance'].includes(stream) || stream==='cancellations' && day!=='current'
      ? !fbs.validDay(day) || day < fbs.START : day !== 'current')) {
    return safeError(res,400,'Неверный снимок LICIO FBS');
  }
  let items;
  try {
    items = (error ? [] : rows).map(r => stream === 'finance' ? charge(r,day) : stream === 'cancellations' ? cancellation(r,day) : posting(r));
    if (new Set(items.map(x => x.id)).size !== items.length) throw Error('Повтор идентификатора в снимке');
  } catch (e) { return safeError(res,400,e.message); }
  try {
    await ensure();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await ingest(client,{stream,day,at:stamp(at),rows:items,error:text(error,300),index:Number.isFinite(index)?index:null,
        indexFrom:fbs.validDay(indexFrom)?indexFrom:null,indexTo:fbs.validDay(indexTo)?indexTo:null});
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    const [queued] = await query("SELECT at FROM licio_fbs_sync WHERE stream='refresh' AND day='current'");
    res.json({success:true, data:{rows:items.length, refreshRequestedAt:queued?.at || null}});
  } catch(e) { next(e); }
});

router.use((req,res,next) => {
  if (req.query.cabinet !== 'licio' || !isAdmin(req) || req.user?.accessScope) {
    return safeError(res,403,'Раздел доступен администраторам кабинета LICIO Ozon');
  }
  res.set('Cache-Control','no-store');
  next();
});
router.post('/connect', async (req,res,next) => {
  if (!isOwner(req)) return safeError(res,403,'Ключ выпускает владелец сервиса');
  const origin = req.get('origin');
  if (origin && origin !== req.protocol+'://'+req.get('host')) return safeError(res,403,'Откройте настройки из Defly');
  try {
    await ensure();
    const credential = 'fbs_'+crypto.randomBytes(32).toString('hex');
    await query(`INSERT INTO licio_fbs_sync(stream,day,at,data) VALUES ('connector','current',now(),$1)
      ON CONFLICT(stream,day) DO UPDATE SET at=excluded.at,data=excluded.data`,[{hash:hashKey(credential).toString('hex')}]);
    res.json({success:true,data:{credential}});
  } catch(error) { next(error); }
});
router.post('/refresh', async (_req,res,next) => {
  try {
    await ensure();
    const [connector] = await query("SELECT at FROM licio_fbs_sync WHERE stream='connector' AND day='current'");
    if (!connector?.at && !process.env.LICIO_FBS_SYNC_SECRET) return safeError(res,503,'Сборщик LICIO FBS ещё не подключён');
    await query(`INSERT INTO licio_fbs_sync(stream,day,at) VALUES ('refresh','current',now())
      ON CONFLICT (stream,day) DO NOTHING`);
    res.status(202).json({success:true});
  } catch(e) { next(e); }
});

router.get('/data', async (req,res,next) => {
  const today = fbs.moscowDay();
  const { from, to } = req.query;
  if (!fbs.validDay(from) || !fbs.validDay(to) || from > to || from < fbs.START || to > today || Date.parse(to)-Date.parse(from)>366*fbs.DAY) {
    return safeError(res,400,'Выберите период до года, начиная с 01.11.2026');
  }
  try {
    await ensure();
    const [postings, operations, states, overrides, unmatched] = await Promise.all([
      query(`SELECT p.info,p.observed_at,x.cancelled_at,x.party,x.reason,x.warehouse,x.date_only
        FROM licio_fbs_postings p LEFT JOIN licio_fbs_cancellations x ON x.posting_id=p.id WHERE
        created_at >= ($1::date - 60)::timestamp AT TIME ZONE 'Europe/Moscow' AND created_at < ($2::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow'
        OR info->>'status' IN ('awaiting_packaging','awaiting_deliver','awaiting_approve','not_accepted')
        OR (info->>'handedAt')::timestamptz >= $3
        OR coalesce(info->>'cancelAt',info->>'cancelObservedAt')::timestamptz >= $3
        OR ((info->>'deadline')::timestamptz AT TIME ZONE 'Europe/Moscow')::date BETWEEN $1 AND $2
        OR (coalesce(info->>'cancelAt',info->>'cancelObservedAt')::timestamptz AT TIME ZONE 'Europe/Moscow')::date BETWEEN $1 AND $2
        OR x.cancelled_at >= ($1::date - 1)::timestamp AT TIME ZONE 'Europe/Moscow'
           AND x.cancelled_at < ($2::date + 2)::timestamp AT TIME ZONE 'Europe/Moscow'
        OR EXISTS(SELECT 1 FROM licio_fbs_charges a WHERE a.posting_id=p.id AND a.charge_day BETWEEN $1 AND $2)`,
      [from,to,today+'T00:00:00+03:00']),
      query(`SELECT c.info FROM licio_fbs_charges c
        LEFT JOIN licio_fbs_postings p ON p.id=c.posting_id
        WHERE charge_day BETWEEN $1 AND $2 OR
        p.created_at >= ($1::date - 60)::timestamp AT TIME ZONE 'Europe/Moscow' AND p.created_at < ($2::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow'`,[from,to]),
      query(`SELECT stream,day,at,error,CASE WHEN stream='connector' THEN NULL ELSE data END AS data
        FROM licio_fbs_sync WHERE day='current' OR day BETWEEN $1 AND $2`,[from,to]),
      query(OV_SQL,overrideArgs('licio')).catch(e => { if (e.code==='42P01') return []; throw e; }),
      query(`SELECT x.posting_id,x.cancelled_at,x.party,x.reason,x.warehouse,x.date_only
        FROM licio_fbs_cancellations x LEFT JOIN licio_fbs_postings p ON p.id=x.posting_id
        WHERE p.id IS NULL AND (x.cancelled_at AT TIME ZONE 'Europe/Moscow')::date BETWEEN $1 AND $2`,[from,to]),
    ]);
    const paths = new Map(overrides.map(r=>[r.offer_id,r.path]));
    const allPostings = postings.map(({info,observed_at,cancelled_at,party,reason,warehouse,date_only}) => ({
      ...info, observedAt:observed_at,
      ...(cancelled_at ? {status:'cancelled',cancelAt:cancelled_at,cancelDateOnly:date_only,cancelParty:party==='unknown'?info.cancelParty:party,
        cancelReason:reason||info.cancelReason,warehouse:info.warehouse||warehouse} : {}),
      products:info.products.map(p=>({...p,category:paths.get(p.offer)||autoPath('licio',p.name,p.offer).join(' / ')})),
    }));
    for (const row of unmatched) allPostings.push({id:row.posting_id,status:'cancelled',cancelAt:row.cancelled_at,
      cancelDateOnly:row.date_only,cancelParty:row.party,cancelReason:row.reason,warehouse:row.warehouse,createdAt:'',order:'',products:[],eventOnly:true});
    const byId = new Map(allPostings.map(p=>[p.id,p]));
    const charges = operations.map(r=>r.info).filter(op=>op.kind && (op.scheme === 'FBS' || (!op.scheme && (byId.has(op.postingId) || op.typeId==='139' && op.kind==='extended'))))
      .map(op=>{
        const allocations = fbs.allocate(op,byId.get(op.postingId)?.products || []);
        return {...op,allocations:allocations.length ? allocations : [{index:null,share:op.cents,estimated:false}]};
      });
    res.json({success:true,data:{postings:allPostings,charges,states,today}});
  } catch(e) { next(e); }
});
module.exports = router;
