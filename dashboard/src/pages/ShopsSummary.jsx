import {useAccess} from '../lib/AccessContext';
import {accessStorage} from '../lib/accessClient';
import { resultTint } from '../lib/resultTint';
import CategoryNav from '../components/CategoryNav';
import QuickPeriods from '../components/QuickPeriods';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import dayjs from 'dayjs';
import { getFinancePnl, getBuyerShare, getSalesSummary, getSalesData, getFinanceCoefs } from '../api';
import { loadTaxSettings, watchTaxCabinets } from '../lib/taxSettings';
import DateRangePicker from '../components/DateRangePicker';
import ShopsWeekly from '../components/ShopsWeekly';
import {shopDaily,rangeTotals} from '../lib/shopsWeekly';
import { buyoutPnlTotals, pnlTotals } from '../lib/pnlCalc';
import { makeShareAt } from './buyerShare';
import { SHOPS } from '../lib/cabinets';
import { fmtInt, fmtPct } from './AdsStats2';
import './ads2.css';
import './sales.css';

// ─────────────────────────────────────────────────────────────────────────
// «Сводка по магазинам» — магазины Ozon и подключённый WB в одной таблице: заказы (без
// самовыкупов), выручка с выкупов, услуги Ozon, реклама, к перечислению,
// себестоимость, налог, прибыль и рентабельность. Выручка и услуги — из начислений.
// Для автомобильных магазинов Ozon применяем тот же учёт рекламы по дням,
// что и «Аналитика продаж». Магазин раскрывается до категорий.
// ─────────────────────────────────────────────────────────────────────────

const DEFAULT_OZON = SHOPS.filter(s => s.platform === 'ozon');
const LICIO = SHOPS.filter(s => s.id === 'licio');
const SEP = ' / ';
const pre = d => a => String(a.cat || 'Без категории').split(SEP).slice(0, d).join(SEP);
function summaryFinance(data, shop, opts) {
  const calculate = shop.platform === 'ozon' && shop.id !== 'licio' ? buyoutPnlTotals : pnlTotals;
  const { total, byGroup } = calculate(data, { ...opts, groupOf: pre(1) });
  const byPath = Object.assign(byGroup, ...[2, 3].map(d => calculate(data, { ...opts, groupOf: pre(d) }).byGroup));
  return { total, byPath };
}
const strictSum = list => list.length && list.every(Number.isFinite) ? list.reduce((a,b)=>a+b,0) : null;
const zeroFin = f => f ? Object.fromEntries(Object.entries(f).map(([k,v])=>[k,Number.isFinite(v)?0:null])) : null;
const priceBase = f => f && Object.hasOwn(f,'buyoutPriceRub') ? f.buyoutPriceRub : f?.revenue;
const FK = ['revenue', 'ozonX', 'ads', 'payout', 'cost', 'tax', 'profit', 'qty'];
const addF = (list) => { if (!list.length || list.some(f=>!f)) return null; const o = {}; for (const k of FK) o[k] = strictSum(list.map(f=>f[k])); o.buyoutPriceRub = strictSum(list.map(priceBase)); return o; };

function Delta({ cur, prev, pp }) {
  if (cur === null || prev === null || cur === undefined || prev === undefined || !Number.isFinite(cur) || !Number.isFinite(prev)) return null;
  if (pp) { const d = cur - prev; if (Math.abs(d) < 0.05) return null; return <small className={`ss-d ${d > 0 ? 's-up' : 's-down'}`}>{d > 0 ? '+' : '−'}{Math.abs(d).toFixed(1).replace('.', ',')} п.п.</small>; }
  if (!prev) return null;
  const d = (cur / Math.abs(prev) - 1) * 100 * Math.sign(prev);
  if (Math.abs(d) < 0.5) return null;
  return <small className={`ss-d ${d > 0 ? 's-up' : 's-down'}`}>{d > 0 ? '+' : '−'}{Math.abs(d) >= 100 ? Math.round(Math.abs(d)) : Math.abs(d).toFixed(0)}%</small>;
}

export default function ShopsSummary({ active, cabinet }) {
  const access=useAccess()?.accessScope;
  const MARKETS_ALL = cabinet === 'licio' ? LICIO : [...DEFAULT_OZON, ...SHOPS.filter(s=>s.platform === 'wb')];
  const MARKETS=MARKETS_ALL.filter(s=>!access||access.cabinets.includes(s.id));
  const catKey = cabinet === 'licio' ? 'mp-ss-licio-cat' : 'mp-ss-cat';
  const today = dayjs().format('YYYY-MM-DD');
  const [from, setFrom] = useState(dayjs().subtract(29, 'day').format('YYYY-MM-DD'));
  const [to, setTo] = useState(today);
  const [pct, setPct] = useState(() => { try { return localStorage.getItem('mp-ss-pct') !== '0'; } catch (e) { return true; } });
  useEffect(() => { try { localStorage.setItem('mp-ss-pct', pct ? '1' : '0'); } catch (e) { /* ignore */ } }, [pct]);
  const [showTax,setShowTax]=useState(()=>localStorage.getItem('mp-ss-tax-visible')==='1');
  useEffect(()=>{localStorage.setItem('mp-ss-tax-visible',showTax?'1':'0');},[showTax]);
  const [orders, setOrders] = useState(null);
  const [upperBusy,setUpperBusy]=useState(true);
  const [fin, setFin] = useState({}); // cab → { cur, prev } (итоги и по категориям)
  const [open, setOpen] = useState(new Set());
  const [err, setErr] = useState('');
  const [taxVersion, setTaxVersion] = useState(0);
  useEffect(() => { if (active) return watchTaxCabinets(MARKETS.map(s => s.id)); return undefined; }, [active, cabinet]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const update = () => setTaxVersion(v => v + 1); window.addEventListener('mp-tax-changed', update); return () => { window.removeEventListener('mp-tax-changed', update); }; }, []);
  // Тяжёлая страница (начисления всех магазинов) — грузим только когда её открыли, не в фоне.
  const [armed, setArmed] = useState(!!active);
  useEffect(() => { if (active) setArmed(true); }, [active]);

  const loadedKey=useRef('');
  useEffect(() => {
    if (!armed) return undefined;
    let off = false;
    const key=[cabinet,from,to].join(':');
    if(loadedKey.current!==key){setOrders(null);setFin({});loadedKey.current=key;}
    setErr('');setUpperBusy(true);
    const len = dayjs(to).diff(dayjs(from), 'day') + 1;
    const pTo = dayjs(from).subtract(1, 'day').format('YYYY-MM-DD'), pFrom = dayjs(from).subtract(len, 'day').format('YYYY-MM-DD');
    getSalesSummary(from, to, cabinet === 'licio' ? 'licio' : undefined).then(async r => {
      if (off) return;
      const summary = r.data.data;
      setOrders(summary);
      const connected = new Set(summary.shops.map(s => s.id));
      let forecasts=Promise.resolve();
      for (const s of MARKETS.filter(s => connected.has(s.id))) {
        try {
          const [cur, prev, bs, taxSettings] = await Promise.all([
            getFinancePnl(s.id, { dateFrom: from, dateTo: to, projection:'summary' }).then(r => r.data.data),
            getFinancePnl(s.id, { dateFrom: pFrom, dateTo: pTo, projection:'summary' }).then(r => r.data.data).catch(() => null),
            getBuyerShare(s.id).then(r => r.data.data).catch(() => null),
            loadTaxSettings(s.id),
          ]);
          if (off) return;
          const arts = cur.articles.map(a => ({ o: a.o, parts: String(a.cat || 'Без категории').split(SEP) }));
          const shareAt = makeShareAt(bs, arts);
          const tax = taxSettings.effectiveRate;
          const c = summaryFinance(cur, s, { tax, shareAt });
          // Прошлый период — только если начисления за него есть целиком.
          const pOk = prev && prev.available?.mn && prev.available.mn <= pFrom;
          const p = pOk ? summaryFinance(prev, s, { tax, shareAt }) : null;
          setFin(f => ({ ...f, [s.id]: { cur: c, prev: p, tax, raw:cur, shareAt, operational: !!cur._operational, through:cur.available?.mx, source:cur.financeSource } }));
        } catch (e) { if (!off) setFin(f => ({ ...f, [s.id]: { error: e.message } })); }
          forecasts=forecasts.then(async()=>{
            if(off)return;
            const [sales,coefs]=await Promise.all([
              getSalesData(s.id,{dateFrom:from,dateTo:to,projection:'summary'}).then(r=>r.data.data).catch(()=>null),
              getFinanceCoefs(s.id).then(r=>r.data.data).catch(()=>null),
            ]);
            if(!off)setFin(f=>({...f,[s.id]:{...f[s.id],rawSales:sales,coefs,forecastLoaded:true}}));
          });

      }
      await forecasts;
      if(!off)setUpperBusy(false);
    }).catch(e => {
      if (!off) {
        setErr(e.response?.data?.error || e.message);
        setUpperBusy(false);
      }
    });
    return () => { off = true; };
  }, [from, to, armed, cabinet, taxVersion]);

  const shops = useMemo(() => (orders?.shops || []).map(o => ({ ...o, shop: MARKETS.find(s => s.id === o.id) || { id: o.id, label: o.label, platform:o.platform, color: '#888' }, fin: fin[o.id] })), [orders, fin]);
  // Категория сверху: «Все» — магазины целиком, иначе — только эта категория.
  const [cat, setCat] = useState(() => { try { return accessStorage.getItem(catKey) || ''; } catch (e) { return ''; } });
  useEffect(() => { try { accessStorage.setItem(catKey, cat); } catch (e) { /* ignore */ } }, [cat]);
  const catList = useMemo(() => {
    const m = new Map();
    for (const s of orders?.shops || []) for (const [k, v] of Object.entries(s.cur.byCat)) m.set(k, (m.get(k) || 0) + v[1]);
    return [...m.entries()].sort((a, b) => (b[0] === 'Чехлы') - (a[0] === 'Чехлы') || b[1] - a[1]); // «Чехлы» — всегда первыми
  }, [orders]);
  const dailyByCategory=useMemo(()=>{
    const paths=new Set(['',cat]);
    for(const s of orders?.shops||[]) if(open.has(s.id)) for(const k of Object.keys(s.cur.byPath||{})) paths.add(k);
    return Object.fromEntries([...paths].map(path=>[path,Object.fromEntries(Object.entries(fin).map(([id,f])=>[id,shopDaily({sales:f.rawSales,coefs:f.coefs,pnl:f.raw,tax:f.tax,shareAt:f.shareAt,category:path})]))]));
  },[fin,cat,open,orders]);
  const forecast=(selected,path=cat)=>rangeTotals(selected.map(s=>dailyByCategory[path]?.[s.id]||null),from,to)?.payForecast;
  // Срез магазина под выбранную категорию: заказы, начисления, подгруппы для раскрытия.
  const viewOf = s => {
    const o0 = [0, 0];
    const depth = cat ? cat.split(SEP).length : 0;
    const kidsOf = keys => keys.filter(k => k.split(SEP).length === depth + 1 && (!cat || k.startsWith(cat + SEP))).map(k => ({
      k, name: k.split(SEP).pop(), oq: (s.cur.byPath[k] || o0)[0], or: (s.cur.byPath[k] || o0)[1], poq: (s.prev.byPath?.[k] || o0)[0], por: (s.prev.byPath?.[k] || o0)[1],
      forecast:forecast([s],k), F: s.fin?.cur?.byPath?.[k] || zeroFin(s.fin?.cur?.total), PF: s.fin?.prev?.byPath?.[k] || zeroFin(s.fin?.prev?.total) }));
    const keys = [...new Set([...Object.keys(s.cur.byPath || {}), ...Object.keys(s.fin?.cur?.byPath || {})])];
    if (!cat) return { oq: s.cur.q, or: s.cur.r, poq: s.prev.q, por: s.prev.r, F: s.fin?.cur?.total || null, PF: s.fin?.prev?.total || null, kids: kidsOf(keys) };
    return { oq: (s.cur.byPath[cat] || o0)[0], or: (s.cur.byPath[cat] || o0)[1], poq: (s.prev.byPath?.[cat] || o0)[0], por: (s.prev.byPath?.[cat] || o0)[1],
      F: s.fin?.cur?.byPath?.[cat] || zeroFin(s.fin?.cur?.total), PF: s.fin?.prev?.byPath?.[cat] || zeroFin(s.fin?.prev?.total), kids: kidsOf(keys) };
  };
  // Подкатегории выбранной верхней категории — для выпадающего списка.
  const catTop = cat ? cat.split(SEP)[0] : '';
  const subList = useMemo(() => {
    const m = new Map();
    for (const s of orders?.shops || []) for (const [k, v] of Object.entries(s.cur.byPath || {})) if (catTop && k.startsWith(catTop + SEP)) m.set(k, (m.get(k) || 0) + v[1]);
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }, [orders, catTop]);
  const sum = (list, f) => strictSum(list.map(f));
  const totalsOf = selectedShops => {
    const v = selectedShops.map(s => ({ s, v: viewOf(s) }));
    return {
      oq: sum(v, x => x.v.oq), or: sum(v, x => x.v.or), por: sum(v, x => x.v.por), poq: sum(v, x => x.v.poq),
      forecast:forecast(selectedShops),
      fin: addF(v.map(x => x.v.F)),
      pfin: v.every(x => x.s.fin?.prev) ? addF(v.map(x => x.v.PF)) : null,
      loading: selectedShops.some(s => !s.fin),
    };
  };
  const total = totalsOf(shops);
  const marketplaceGroups = (cabinet === 'licio' ? [{id:'licio',label:'Licio'}] : [{id:'ozon',label:'Ozon'},{id:'wb',label:'WB'}]).map(p=>({...p,shops:cabinet === 'licio' ? shops : shops.filter(s=>s.platform === p.id)})).filter(p=>p.shops.length);

  const money = (v, rev) => !Number.isFinite(v) ? '—' : (pct ? (rev > 0 && Number.isFinite(v) ? fmtPct((-v / rev) * 100) : '—') : `${fmtInt(-v)} ₽`);
  const row = ({ key, name, sub, color, oq, or, por, poq, F, PF, forecast:payForecast, depth, onToggle, isOpen, onOpenShop, loading }) => {
    const rev = F?.revenue;
    const tint=(v,p)=>depth===0?{background:resultTint(v,p)}:undefined;
    const expenseTint=(v,p)=>tint(pct&&rev>0?v/rev:v,pct&&PF?.revenue>0?p/PF.revenue:p);
    const chk = oq > 0 && Number.isFinite(or) ? or / oq : null, pchk = poq > 0 && Number.isFinite(por) ? por / poq : null;
    const bchk = Number.isFinite(priceBase(F)) && F.qty > 0 ? priceBase(F) / F.qty : null, pbchk = Number.isFinite(priceBase(PF)) && PF.qty > 0 ? priceBase(PF) / PF.qty : null;
    const pay1 = F && Number.isFinite(F.payout) && F.qty > 0 ? F.payout / F.qty : null, ppay1 = PF && Number.isFinite(PF.payout) && PF.qty > 0 ? PF.payout / PF.qty : null;
    const margin = F && Number.isFinite(F.profit) && rev > 0 ? (F.profit / rev) * 100 : null;
    const pMargin = PF && Number.isFinite(PF.profit) && PF.revenue > 0 ? (PF.profit / PF.revenue) * 100 : null;
    return (
      <tr key={key} className={`${depth === 0 ? 'ss-total' : depth === 1 ? 'ss-shop' : 'ss-cat'}`}>
        <td className="l">
          <div className="ss-name" style={{ paddingLeft: depth === 2 ? 34 : 0 }}>
            {onToggle ? <button type="button" className={`rnp-chev ${isOpen ? 'on' : ''}`} onClick={onToggle} title={isOpen ? 'Свернуть' : 'Раскрыть по категориям'}>▶</button> : depth === 1 ? <span style={{ width: 20 }} /> : null}
            {color && <i className="ss-dot" style={{ background: color }} />}
            <div style={{ minWidth: 0 }}>
              {onOpenShop ? <button type="button" className="ss-link" onClick={onOpenShop} title="Открыть аналитику магазина">{name}</button> : <b>{name}</b>}
              {sub && <small className="ss-sub">{sub}</small>}
            </div>
          </div>
        </td>
        <td className="n r" style={tint(or,por)}> {fmtInt(or)}{Number.isFinite(or) ? ' ₽' : ''}<small className="ss-sub">{fmtInt(oq)} шт <Delta cur={or} prev={por} /></small></td>
        <td className="n r" style={tint(chk,pchk)}> {chk !== null ? <>{fmtInt(chk)} ₽<Delta cur={chk} prev={pchk} /></> : '—'}</td>
        <td className="n r" style={tint(rev,PF?.revenue)}> {F ? <>{fmtInt(rev)} ₽<small className="ss-sub">{fmtInt(F.qty)} шт</small><Delta cur={rev} prev={PF?.revenue} /></> : loading ? '…' : '—'}</td>
        <td className="n r" style={tint(bchk,pbchk)}> {bchk !== null ? <>{fmtInt(bchk)} ₽<Delta cur={bchk} prev={pbchk} /></> : '—'}</td>
        <td className="n r ss-pay">{Number.isFinite(payForecast)?`${fmtInt(payForecast)} ₽`:'—'}</td>
        <td className="n r ss-pay" style={tint(pay1,ppay1)}> {pay1 !== null ? <><b>{fmtInt(pay1)} ₽</b><Delta cur={pay1} prev={ppay1} /></> : '—'}</td>
        <td className="n r" style={expenseTint(F?.ozonX,PF?.ozonX)}>{F ? money(F.ozonX, rev) : '—'}</td>
        <td className="n r" style={expenseTint(F?.ads,PF?.ads)}>{F ? money(F.ads, rev) : '—'}</td>
        <td className="n r" style={tint(F?.payout,PF?.payout)}> {F ? `${fmtInt(F.payout)}${Number.isFinite(F.payout) ? ' ₽' : ''}` : '—'}</td>
        <td className="n r" style={expenseTint(F?.cost,PF?.cost)}>{F ? money(F.cost, rev) : '—'}</td>
        {showTax && <td className="n r" style={expenseTint(F?.tax,PF?.tax)}>{F ? money(F.tax, rev) : '—'}</td>}
        <td className="n r ss-profit" style={tint(F?.profit,PF?.profit)}> {F ? <><b className={F.profit < 0 ? 's-down' : ''}>{fmtInt(F.profit)}{Number.isFinite(F.profit) ? ' ₽' : ''}</b><Delta cur={F.profit} prev={PF?.profit} /></> : '—'}</td>
        <td className="n r" style={tint(margin,pMargin)}> {margin !== null ? <><b className={margin < 0 ? 's-down' : ''}>{fmtPct(margin)}</b><Delta cur={margin} prev={pMargin} pp /></> : '—'}</td>
      </tr>
    );
  };
  const openShop = id => window.dispatchEvent(new CustomEvent('mp-open', { detail: { cabinet: id, page: 'pnl' } }));
  const periodBtn = n => { const f = dayjs().subtract(n - 1, 'day').format('YYYY-MM-DD'); return <button key={n} type="button" className={from === f && to === today ? 'on' : ''} onClick={() => { setFrom(f); setTo(today); }}>{n} дн</button>; };

  return (
    <div className="mpui">
      <div className="page-sticky">
        <div className="a-top">
          <h1>Сводка по магазинам</h1>
          <QuickPeriods from={from} to={to} onChange={(f,t)=>{setFrom(f);setTo(t);}} periods={[7, 14, 30, 90]} yearToDate />
          <DateRangePicker from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
          <button className={'a-btn '+(showTax?'on':'ghost')} aria-pressed={showTax} onClick={()=>setShowTax(v=>!v)}>Налог</button>
          <span className="a-seg" style={{ marginLeft: 'auto' }}>
            <button type="button" className={pct ? 'on' : ''} onClick={() => setPct(true)}>% от выручки</button>
            <button type="button" className={!pct ? 'on' : ''} onClick={() => setPct(false)}>в рублях</button>
          </span>
        </div>
      </div>
      {err && <div className="c-msg bad" style={{ margin: '10px 0' }}>{err}</div>}
      {!orders && !err && <div className="a-empty" style={{ padding: 40, textAlign: 'center' }}>Загрузка…</div>}
      {orders && <CategoryNav tops={catList.map(([k])=>k)} value={cat} onChange={setCat} childrenOf={path=>[...new Set((orders.shops||[]).flatMap(s=>Object.keys(s.cur.byPath||{})).filter(k=>k.startsWith(path+SEP)&&k.split(SEP).length===path.split(SEP).length+1).map(k=>k.split(SEP).at(-1)))]} />}
      {orders && (
        <div className="a-card" style={{ padding: 0, marginTop: 12 }}>
          <div className="a-scroll">
            <table className="a-t ss-t">
              <thead><tr>
                <th className="l">Магазин</th>
                <th className="r" title="Заказы по дню заказа, без самовыкупов">Заказы</th>
                <th className="r" title="Заказы ₽ / заказы шт">Ср. чек заказа</th>
                <th className="r" title="Выкупы минус возвраты по начислениям Ozon">Выручка (выкупы)</th>
                <th className="r" title="Ozon — предельная цена на момент заказа. WB — по выручке отчёта. За вычетом возвратов.">Ср. чек выкупа</th>
                <th className="r" title="По заказам периода и действующей модели юнит-экономики">Поступление · прогноз</th>
                <th className="r" title={cabinet === 'licio' ? 'К перечислению / выкупленные штуки: сколько в среднем приходит на счёт за 1 выкуп (до себестоимости и налога)' : 'Поступления после услуг площадки и рекламы / выкупы за вычетом возвратов, до себестоимости и налога. Для Ozon реклама учитывается по дню расхода, как в «Аналитике продаж».'}>Поступление · факт</th>
                <th className="r" title="Комиссия, логистика, эквайринг, хранение и прочие удержания Ozon (без рекламы)">Услуги площадки</th>
                <th className="r" title={cabinet === 'licio' ? undefined : 'Ozon — по дню расхода из рекламной статистики. При отсутствии статистики за день используются начисления.'}>Реклама</th>
                <th className="r" title="Выручка минус услуги Ozon и реклама">К перечислению</th>
                <th className="r" title="Себестоимость выкупленного (без самовыкупов)">Себестоимость</th>
                {showTax && <th className="r" title="Ставка — из «P&L» каждого магазина, от оплаты покупателя">Налог</th>}
                <th className="r">Прибыль</th>
                <th className="r" title="Прибыль / выручка">Рентаб.</th>
              </tr></thead>
              <tbody>
                {row({ key: 'total', name: cat ? `Итого · ${cat.split(SEP).join(' › ')}` : 'Итого', sub: `${dayjs(from).format('DD.MM')} — ${dayjs(to).format('DD.MM.YYYY')} · ${shops.length} маг.`, oq: total.oq, or: total.or, por: total.por, poq: total.poq, forecast:total.forecast, F: total.fin, PF: total.pfin, depth: 0, loading: total.loading })}
                {marketplaceGroups.map(platform => {
                  const subtotal = totalsOf(platform.shops);
                  return <React.Fragment key={platform.id}>
                {cabinet !== 'licio' && row({key:'platform-'+platform.id,name:platform.label,sub:`${platform.shops.length} маг.`,oq:subtotal.oq,or:subtotal.or,por:subtotal.por,poq:subtotal.poq,forecast:subtotal.forecast,F:subtotal.fin,PF:subtotal.pfin,depth:0,loading:subtotal.loading})}
                {platform.shops.map(s => {
                  const V = viewOf(s);
                  const isOpen = open.has(s.id);
                  const toggle = () => setOpen(o => { const n = new Set(o); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; });
                  const kids = [...V.kids].sort((a, b) => b.or - a.or);
                  return (
                    <React.Fragment key={s.id}>
                      {row({ key: s.id, name: s.shop.label, sub: s.error || ((s.cur.complete===false&&s.cur.coveredFrom?`Заказы ${dayjs(s.cur.coveredFrom).format('DD.MM')} — ${dayjs(s.cur.coveredTo).format('DD.MM')} · `:'')+(s.fin?.error ? 'начисления не загрузились' : s.fin?.operational ? 'Продажи и возвраты WB · начисления пока не подключены' : s.fin?.source === 'wb' ? `Финансы по ${dayjs(s.fin.through).format('DD.MM.YYYY')}${showTax?' · налог '+s.fin.tax+'%':''}` : s.fin && showTax ? `налог ${String(s.fin.tax).replace('.', ',')}%` : '')), color: s.shop.color, oq: V.oq, or: V.or, por: V.por, poq: V.poq, forecast:forecast([s]), F: V.F, PF: V.PF, depth: 1, onToggle: kids.length ? toggle : null, isOpen, onOpenShop: () => openShop(s.id), loading: !s.fin })}
                      {isOpen && kids.map(x => row({ key: s.id + x.k, name: x.name, oq: x.oq, or: x.or, por: x.por, poq: x.poq, forecast:x.forecast, F: x.F, PF: x.PF, depth: 2, loading: !s.fin }))}
                    </React.Fragment>
                  );
                })}</React.Fragment>; })}
              </tbody>
            </table>
          </div>
          <div className="a-hint" style={{ padding: '8px 14px 12px' }}>
            {cabinet === 'licio'
              ? 'Ozon — по начислениям, как в «P&L» каждого магазина; WB — по ежедневному отчёту реализации. Финансовые итоги включают только дни, за которые получен отчёт. За последние 1–2 дня Ozon начисления ещё не провёл — там реклама из кабинета, а выручка может быть неполной.'
              : 'Ozon — выкупы и услуги по начислениям, реклама по дню расхода, как в «Аналитике продаж». В «P&L» реклама отражается по дню начисления. WB — по ежедневному отчёту реализации. За последние дни начисления могут быть неполными.'}
            Расходы {pct ? 'в % от выручки своей строки — магазины сравниваются напрямую' : 'в рублях'}. Сравнение с прошлым периодом той же длины.
          </div>
        </div>
      )}
      <ShopsWeekly shops={shops.map(s => s.shop)} category={cat} active={active} ready={!!orders&&!upperBusy} taxVersion={taxVersion}/>
    </div>
  );
}
