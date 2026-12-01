const express = require('express');
const { randomUUID } = require('crypto');
const V = require('../lib/wbViews');
const wbBridge = require('../lib/wbBridge');
const { isWb, isConnected } = require('../config/cabinets');
const router = express.Router();
const groups = p => ({ groups: p.groups, members: p.members });
const bounded = (v, max = 500) => String(v || '').trim().slice(0, max);
const finite = v => v !== '' && v != null && Number.isFinite(Number(v));
router.use(async (req, res) => {
  try {
    const cabinet = req.query.cabinet || req.body?.cabinet || wbBridge.CABINET;
    if (!isWb(cabinet) || (cabinet !== wbBridge.CABINET && !isConnected(cabinet))) throw new Error('Кабинет WB не подключён');
    if (req.categoryContext && req.categoryContext.cabinet !== cabinet) return res.status(403).json({ success: false, error: 'Нет доступа к этому кабинету' });
    const sheets = require('../collectors/wb/sheetSync');
    const bridge = cabinet === wbBridge.CABINET ? wbBridge : wbBridge.forCabinet(cabinet);
    const source = cabinet === wbBridge.CABINET ? sheets : sheets.forCabinet(cabinet);
    const path = req.path.replace(/^\/ads(?=\/|$)/, '/promo'), body = req.body || {};
    if (req.categoryContext && path === '/sales/builder-templates') {
      const route = require('./sales').stack.find(l => l.route?.path === '/builder-templates' && l.route.methods[req.method === 'HEAD' ? 'get' : req.method.toLowerCase()]);
      return route.route.stack[0].handle(req, res);
    }
    if (['POST', 'DELETE'].includes(req.method)) {
      if (req.categoryContext && path === '/orders/self') {
        const { items, on } = body;
        if (!Array.isArray(items) || !items.length || items.length > 2000 || typeof on !== 'boolean') {
          return res.status(400).json({success:false,error:'Выберите заказы'});
        }
        const allowed = req.categoryContext.allowed;
        const rows = await bridge.read({ kinds: ['orders'], projection: 'metrics' });
        const offers = new Map([...allowed].map(([offer, entry]) => [String(entry.sku), offer]));
        const permitted = new Set((rows.find(x => x.kind === 'orders')?.rows || [])
          .filter(r => allowed.has(r.offer || offers.get(String(r.nmId))))
          .map(r => JSON.stringify([String(r.srid || r.id), String(r.nmId)])));
        if (!items.every(item => item && typeof item.p === 'string' && permitted.has(JSON.stringify([item.p, String(item.sku)])))) {
          return res.status(403).json({success:false,error:'Нет доступа к одному из заказов'});
        }
        await V.update(p => {
          for (const item of items) {
            const key = item.p + '|' + item.sku;
            if (on) p.self[key] = true;
            else delete p.self[key];
          }
        }, cabinet);
        return res.json({success:true,data:{changed:items.length}});
      }
      if (path === '/promo/collect') { await source.sync(true); return res.json({ success: true, data: { running: false } }); }
      if (path === '/sales/costs') {
        const route = require('./sales').stack.find(l => l.route?.path === '/costs' && l.route.methods.post);
        return route.route.stack[0].handle(req, res);
      }
      const result = await V.update(p => {
        const id = bounded(body.offerId, 128), groupId = body.id || path.split('/').at(-1);
        if (path === '/promo/order') { if (!Array.isArray(body.order) || body.order.length > 5000) throw new Error('Некорректный порядок'); p.order = [...new Set(body.order.map(x => bounded(x, 128)))]; return p.order; }
        if (path === '/promo/transit') { if (!id) throw new Error('Укажите артикул'); const old = p.transit[id] || {}; p.transit[id] = { q: body.qty === undefined ? old.q || 0 : Math.max(0, Math.min(1000000, Math.round(Number(body.qty) || 0))), d: body.date === undefined ? old.d || '' : bounded(body.date, 10) }; return p.transit; }
        if (path === '/promo/manual') { if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !['views', 'pdpViews', 'cart', 'orders', 'revenue'].includes(body.metric)) throw new Error('Некорректная ручная метрика'); const key = id + '|' + body.date; p.manual[key] ||= {}; if (body.value == null || body.value === '') delete p.manual[key][body.metric]; else { if (!finite(body.value) || Number(body.value) < 0) throw new Error('Укажите неотрицательное число'); p.manual[key][body.metric] = Number(body.value); } return p.manual[key]; }
        if (path === '/promo/groups' && req.method === 'POST') { const name = bounded(body.name, 100); if (!name) throw new Error('Введите название'); p.groups.push({ id: randomUUID(), name, ...(req.categoryContext && {createdBy:req.categoryContext.userId}) }); return groups(p); }
        if (path.startsWith('/promo/groups/') && req.method === 'DELETE') { p.groups = p.groups.filter(g => g.id !== groupId); for (const [o, g] of Object.entries(p.members)) if (g === groupId) delete p.members[o]; return groups(p); }
        if (path === '/promo/groups/assign') {
          if (!id || (body.groupId && !p.groups.some(g => g.id === body.groupId))) throw new Error('Неизвестный артикул или группа');
          const ctx = req.categoryContext;
          if (ctx && body.groupId && !p.groups.some(g => g.id === body.groupId && g.createdBy === ctx.userId) && !Object.entries(p.members).some(([offer, group]) => group === body.groupId && ctx.allowed.has(offer))) {
            throw new Error('Нет доступа к группе');
          }
          if (body.groupId) p.members[id] = body.groupId; else delete p.members[id];
          return groups(p);
        }
        if (path === '/promo/groups/rename') { const g = p.groups.find(g => g.id === body.id); if (!g || !bounded(body.name, 100)) throw new Error('Неизвестная группа'); g.name = bounded(body.name, 100); return groups(p); }
        if (path === '/promo/groups/reorder') { const ids = Array.isArray(body.order) ? body.order : []; p.groups.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); return groups(p); }
        if (path === '/promo/groups/from-cluster') { const name = bounded(body.name, 100), offers = body.offerIds; if (!name || !Array.isArray(offers) || offers.length > 5000) throw new Error('Некорректная группа'); const g = { id: randomUUID(), name }; p.groups.push(g); for (const o of offers) p.members[bounded(o, 128)] = g.id; return groups(p); }
        if (path === '/promo/events' && req.method === 'POST') { if (!bounded(body.text) || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) throw new Error('Введите дату и текст'); const e = { id: randomUUID(), offerId: id, date: body.date, text: bounded(body.text), kind: 'note', manual: true }; p.events.unshift(e); return e; }
        if (path.startsWith('/promo/events/') && req.method === 'DELETE') { p.events = p.events.filter(e => e.id !== path.split('/').at(-1)); return {}; }
        if (path === '/sales/category') { if (!Array.isArray(body.offerIds) || body.offerIds.length > 5000) throw new Error('Выберите артикулы'); for (const o of body.offerIds) { if (body.path) p.categories[bounded(o, 128)] = bounded(body.path); else delete p.categories[bounded(o, 128)]; } return { path: bounded(body.path) }; }
        if (path === '/sales/sewing') { p.sewing = body.items || {}; return { items: p.sewing }; }
        if (path === '/sales/builder-templates') { p.templates = body.templates; return { templates: p.templates }; }
        if (path === '/orders/self') { if (!Array.isArray(body.items) || body.items.length > 2000) throw new Error('Выберите заказы'); for (const item of body.items) { const key = bounded(item.p, 150) + '|' + bounded(item.sku, 30); if (body.on) p.self[key] = true; else delete p.self[key]; } return { changed: body.items.length }; }
        if (path === '/clusters/decide') { if (!Array.isArray(body.offers) || !['add', 'ignore', 'reset'].includes(body.action)) throw new Error('Некорректное действие'); for (const o of body.offers) { if (body.action === 'reset') delete p.clusterDecisions[o]; else p.clusterDecisions[o] = body.action === 'add' ? bounded(body.id, 128) : null; } return {}; }
        throw new Error('Эта операция WB пока недоступна');
      }, cabinet);
      if (path === '/clusters/decide') { const m = V.build(await bridge.read({excludeFinance:true}), await V.preferences(cabinet)); return res.json({ success: true, data: m.clusters() }); }
      return res.json({ success: true, data: result });
    }
    if(path==='/sales/history')return res.json({success:true,data:await require('../lib/shopsHistory').load(req.query,req.categoryContext)});
    const prefs = await V.preferences(cabinet);
    if (path === '/promo/groups') return res.json({ success: true, data: groups(prefs) });
    if (path === '/promo/order') return res.json({ success: true, data: prefs.order });
    if (path === '/promo/transit') return res.json({ success: true, data: prefs.transit });
    if (path === '/promo/events') return res.json({ success: true, data: prefs.events.filter(e => (!req.query.dateFrom || e.date >= req.query.dateFrom) && (!req.query.dateTo || e.date <= req.query.dateTo)) });
    if (path === '/sales/sewing') return res.json({ success: true, data: { items: prefs.sewing } });
    if (path === '/sales/builder-templates') return res.json({ success: true, data: { templates: prefs.templates } });
    if (path === '/finance/buyer-share') return res.json({ success: true, data: { periods: [] } });
    if (path === '/promo/data-status') {
      const ds = await bridge.read({excludeFinance:true}), status = source.status();
      return res.json({ success: true, data: { running: status.busy, jobs: [['catalog', 'catalog'], ['analytics', ds.some(x => x.kind === 'funnel') ? 'funnel' : 'orders'], ['perf', 'ads'], ['stocks', 'stocks']].map(([job, kind]) => ({ job, everyMin: 60, lastSuccessAt: ds.find(x => x.kind === kind)?.meta.collectedAt || null, lastError: status.error })) } });
    }
    const supported = ['/orders/feed', '/sales/data', '/sales/geo', '/sales/costs', '/sales/skus', '/promo/stats', '/promo/catalog', '/promo/sibling-clusters', '/stocks/data', '/finance/coefs', '/finance/pnl', '/finance/ops', '/finance/buyout', '/finance/calc-base', '/clusters', '/queries/season', '/discounts/wb-prices'];
    if (!supported.includes(path)) return res.status(503).json({ success: false, error: 'Данные WB для этого раздела пока не подключены' });
    const financial=['/finance/pnl','/finance/ops','/finance/coefs','/finance/calc-base'].includes(path);
    const summaryInput=path==='/sales/data'&&req.query.projection==='summary';
    const summaryFinance=financial&&req.query.projection==='summary';
    const skuLookup=path==='/sales/skus';
    const compactPnl=summaryFinance&&path==='/finance/pnl';
    const coefficients=path==='/finance/coefs';
    const selection=path==='/discounts/wb-prices'?['catalog','prices','orders']:compactPnl||skuLookup?['catalog','orders','sales']:coefficients?['catalog','orders','sales','prices']:financial?['catalog','orders','sales','prices','ads','campaigns']:summaryInput?['catalog','orders','ads','campaigns']:null;
    const readOptions=selection?{kinds:selection,...(compactPnl||skuLookup?{projection:'aliases'}:coefficients||summaryInput?{projection:'metrics'}:{}),...(summaryInput&&req.query.dateFrom&&req.query.dateTo?{from:req.query.dateFrom,to:req.query.dateTo}:{})}:{excludeFinance:true};
    let ds = await bridge.read(readOptions);
    const forceRefresh = !req.categoryContext && req.query.fresh === '1';
    if (forceRefresh || !ds.length) { await source.sync(forceRefresh); ds = await bridge.read(readOptions); }
    else source.sync().catch(()=>{});
    if (financial) { const options=['/finance/coefs','/finance/calc-base'].includes(path)?{latest:true}:req.query.dateFrom&&req.query.dateTo?{dateFrom:req.query.dateFrom,dateTo:req.query.dateTo}:{};const finance=await bridge.readFinance(options);if(finance)ds.push(finance); }
    const m = V.build(ds, prefs, req.query); let out;
    if (path === '/discounts/wb-prices') {
      const storefront = require('../lib/wbStorefrontPrices');
      const [daily, latest] = await Promise.all([storefront.history(cabinet, m.dates), storefront.latest(cabinet)]);
      return res.json({ success: true, data: require('../lib/wbDiscounts')(ds, m.articles, m.dates, prefs, daily, latest) });
    }
    if (path === '/sales/data') out = m.sales();
    if (path === '/promo/stats') out = m.ads();
    if (path === '/orders/feed') out = m.feed();
    if (path === '/stocks/data') out = m.stocks();
    if (path === '/finance/coefs') { const costs=await require('../db').query("SELECT article,cost_price FROM product_costs WHERE cabinet='defly' OR cabinet IS NULL ORDER BY updated_at DESC"); out = m.coefs(costs); }
    if (path === '/finance/ops') { const d=ds.find(d=>d.kind==='finance'),bucket=String(req.query.bucket||'');if(!require('../lib/wbFinance').BUCKETS.includes(bucket))throw new Error('Неизвестная статья');const di=new Map(m.dates.map((d,i)=>[d,i])),offers=new Map(m.articles.map(a=>[String(a.sku),a.o]));out={rows:d?require('../lib/wbFinance').entries(d.rows).filter(e=>e.bucket===bucket&&di.has(e.date)).map(e=>[di.get(e.date),e.operation+(e.reason?' · '+e.reason:''),e.offer||offers.get(String(e.sku))||null,e.amount,e.qty]):[]}; }
    if(path==='/finance/ops'&&req.query.bucket==='ads'&&req.query.adsBasis==='activity'){
      const d=require('../lib/wbActivityPnl').activityPnl(m.pnl()),ad=d.adStatistics;
      out={rows:ad?[...ad.rows.map(([ai,di,v])=>[di,'Расход WB Продвижение',d.articles[ai].o,-v,0]),...ad.unallocated.map((v,di)=>[di,'Расход WB без артикула',null,-v,0]).filter(r=>r[3])].filter(r=>d.dates[r[0]]>=d.available.mn&&d.dates[r[0]]<=d.available.mx):[]};
    }
    if (path === '/finance/buyout') out=m.buyout();
    if (path === '/finance/pnl') { const costs=await require('../db').query("SELECT article,cost_price FROM product_costs WHERE cabinet='defly' OR cabinet IS NULL ORDER BY updated_at DESC"); out = m.pnl(costs);if(req.query.adsBasis==='activity')out=require('../lib/wbActivityPnl').activityPnl(out); }
    if (path === '/sales/geo') out = m.geo(req.categoryContext?.allowed);
    if (path === '/queries/season') out = m.season();
    if (path === '/clusters') out = m.clusters();
    if (path === '/promo/sibling-clusters') out = m.clusters().clusters.map(c => ({ primary: c.members[0], members: c.members, name: c.name }));
    if (path === '/promo/catalog') out = m.articles.map(a => ({ offerId: a.o, productName: a.n, sku: a.sku }));
    if (path === '/sales/skus') out = Object.fromEntries(m.articles.map(a => [a.o, a.sku]));
    if (['/sales/costs','/finance/calc-base'].includes(path)) { const costs = await require('../db').query("SELECT article,cost_price,updated_at FROM product_costs WHERE cabinet='defly' OR cabinet IS NULL ORDER BY updated_at DESC"); out = path === '/sales/costs' ? m.costs(costs) : m.calcBase(costs); }
    res.set('Cache-Control', 'no-store'); res.json({ success: true, data: out });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});
module.exports = router;
