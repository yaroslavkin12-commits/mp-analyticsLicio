import WbArticle from '../components/WbArticle';
import { isWbCabinet } from '../lib/cabinets';
import AdHypotheses from './AdHypotheses';
import FloatingInfo from '../components/FloatingInfo';
import { accessStorage, readPersonalOrder, savePersonalOrder } from '../lib/accessClient';
import { useReadOnly } from '../lib/AccessContext';
import { resultTint } from '../lib/resultTint';
import CategoryNav from '../components/CategoryNav';
import QuickPeriods from '../components/QuickPeriods';
import { barSignals } from '../lib/chartSignals';
import { useTax } from '../lib/taxSettings';
import React, { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import ArtSearch, { isExactArt } from '../components/ArtSearch';
import dayjs from 'dayjs';
import {
  getAdsStats, saveCampaignTarget, getAdsDataStatus, collectAds, saveManualAdsMetric, getAdsOrder, saveAdsOrder, getAdsTransit, saveAdsTransit, getSewing,
  getAdsGroups, addAdsGroup, removeAdsGroup, renameAdsGroup, assignAdsGroup, getSiblingClusters, addAdsGroupFromCluster,
  reorderAdsGroups, getAdsCatalog, getAdsEvents, addAdsEvent, deleteAdsEvent, getFinanceCoefs, latestOnly,
} from '../api';
import { unitCoefs, unitProfit, returnOnCost, ROI_HINT } from './unitModel';
import { useBuyerShare } from './buyerShare';
import DateRangePicker from '../components/DateRangePicker';
import { useTableCtl, ThCtl, ResetCtl } from '../components/TableTools';
// Лениво: AdSpendCats берёт график из SalesAnalytics, а тот — из этого файла
// (статический импорт дал бы цикл модулей).
// Если после обновления сервиса старый файл уже удалён — один раз перезагружаем страницу.
const AdSpendCats = React.lazy(() => import('./AdSpendCats').catch(e => {
  try { if (!sessionStorage.getItem('mp-chunk-reload')) { sessionStorage.setItem('mp-chunk-reload', '1'); window.location.reload(); } } catch (x) { /* ignore */ }
  throw e;
}));
import './ads2.css';

// ─────────────────────────────────────────────────────────────────────────
// Новая страница «Реклама» (Defly, Ozon). Старая (AdsStats.jsx) остаётся
// доступной кнопкой «Старый вид», пока новая не согласована.
//
// Данные — тот же GET /api/ads/stats (?compare=1 — плюс итоги прошлого
// периода той же длины для «лучше/хуже»). Переключатель «Только реклама»
// подменяет показы/переходы/заказы общей аналитики товара на цифры самих
// рекламных кампаний (adViews/clicks/adOrders/adRevenue).
// ─────────────────────────────────────────────────────────────────────────

export const fmtInt = v => (v === null || v === undefined || Number.isNaN(v)) ? '—' : Math.round(v).toLocaleString('ru-RU');
export const fmtMoney2 = v => v ? v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
export const fmtPct = v => (v === null || v === undefined || !Number.isFinite(v)) ? '—' : v.toFixed(1).replace('.', ',') + '%';
export function fmtBy(v, fmt) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '—';
  switch (fmt) {
    case 'money': case 'int': return fmtInt(v);
    case 'money0': return v ? fmtInt(v) : '—';
    case 'money2': return fmtMoney2(v);
    case 'pct': return fmtPct(v);
    case 'pct0': return v ? fmtPct(v) : '—';
    case 'pos': return v.toFixed(1).replace('.', ',');
    default: return String(v);
  }
}
export function heatColor(v, min, max, direction) {
  if (v === null || v === undefined || max === min || direction === 'neutral') return 'transparent';
  let t = (v - min) / (max - min);
  if (direction === 'down') t = 1 - t;
  t = Math.max(0, Math.min(1, t));
  return `hsla(${120 * t}, 62%, 42%, 0.32)`;
}
function priceHeatColor(v, min, max) {
  if (!Number.isFinite(v)) return 'transparent';
  const level = max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0.5;
  return `rgba(139, 92, 246, ${0.08 + level * 0.30})`;
}
// % СПП: плавная шкала, как у заказов (красный → жёлтый → зелёный), по своей строке.
// Шкала не уже 10 п.п.: колебание на 1 п.п. — лёгкий сдвиг оттенка, на 10 п.п. — от красного до зелёного.
const SPP_SPAN = 10;
function rangeOf(list) {
  const a = list.filter(Number.isFinite);
  return a.length ? [Math.min(...a), Math.max(...a)] : [null, null];
}
function sppHeatColor(v, lo, hi) {
  if (!Number.isFinite(v) || !Number.isFinite(lo)) return 'transparent';
  const mid = (lo + hi) / 2, span = Math.max(hi - lo, SPP_SPAN);
  const t = Math.max(0, Math.min(1, 0.5 + (v - mid) / span));
  return `hsla(${120 * t}, 62%, 42%, 0.32)`;
}
function positionHeatColor(v) {
  if (!Number.isFinite(v) || v <= 0) return 'transparent';
  // Постоянные ориентиры: выбросы не сжимают цвета позиций в первых десятках.
  const hue = v <= 10 ? 120 : v <= 30 ? 120 - (v - 10) * 3 : Math.max(0, 60 - (v - 30) * 2);
  return `hsla(${hue}, 62%, 42%, 0.32)`;
}
export function naturalCompare(a, b) {
  const re = /(\d+)|(\D+)/g;
  const pa = String(a || '').match(re) || [], pb = String(b || '').match(re) || [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || '', y = pb[i] || '';
    if (x !== y) {
      const nx = parseInt(x, 10), ny = parseInt(y, 10);
      if (!isNaN(nx) && !isNaN(ny)) return nx - ny;
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
// Короткое название — марка и модель авто, как у чехлов:
// "Дефлекторы окон 2D Haval Jolion, 2020-н.в., комплект 6 шт." → "Haval Jolion",
// "Дефлекторы окон "PSA" для ВАЗ 2109, 21099, 2114, 2115" → "ВАЗ 2109, 21099, 2114, 2115".
// Полное название — во всплывающей подсказке (title).
export function shortModel(name) {
  if (!name) return '';
  const s = String(name).trim();
  if (/^Утеплитель двигателя/i.test(s)) return s.replace(/^Утеплитель двигателя,\s*автоодеяло\s*/i, '').slice(0, 40);
  if (/^Рамка для номера/i.test(s)) return s.split(',').map(x => x.trim()).slice(-2).join(', ').slice(0, 40);
  let r = s.replace(/^(Дефлектор[а-я]* (?:окон|капота|люка)|Дефлектор[а-я]*|Чехлы на сиденья|Чехлы|Утеплитель радиатора|Брызговики универсальные|Брызговики|Коврики[а-я ]*)\s*/i, '');
  for (let i = 0; i < 4; i++) r = r.replace(/^(2D|3D|"[^"]{1,12}"|«[^»]{1,12}»|Defly)\s*,?\s*/i, '').replace(/^для\s+/i, '');
  const parts = r.split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return s.slice(0, 40);
  const out = [parts[0]];
  for (const p of parts.slice(1)) { if (/^\d{3,5}$/.test(p)) out.push(p); else break; }
  return out.join(', ');
}
// Цвет группы — как у категории во вкладке «Аналитика продаж» (Чехлы —
// синий, Дефлекторы — оранжевый…). Группа без категории в названии берёт
// следующий свободный цвет по порядку создания, чтобы цвет не прыгал при
// перестановке вкладок. Больше шести — нейтральный серый.
export const CAT_COLORS = ['var(--s-c1)', 'var(--s-c2)', 'var(--s-c3)', 'var(--s-c4)', 'var(--s-c5)', 'var(--s-c6)'];
const CAT_STEMS = [/чехл|чехол/i, /дефлект/i, /утепл|автоодеял/i, /аксесс/i];
export function groupColorMap(groups) {
  // Цвета четырёх категорий закреплены за ними, новые группы берут следующие.
  const slot = {}, used = new Set(CAT_STEMS.map((_, i) => i));
  const byAge = [...groups].sort((x, y) => naturalCompare(String(x.id), String(y.id)));
  for (const g of byAge) {
    const i = CAT_STEMS.findIndex(re => re.test(g.name || ''));
    if (i >= 0) { slot[g.id] = i; used.add(i); }
  }
  let next = 0;
  for (const g of byAge) {
    if (slot[g.id] !== undefined) continue;
    while (used.has(next)) next++;
    slot[g.id] = next; used.add(next);
  }
  const out = {};
  for (const g of groups) out[g.id] = CAT_COLORS[slot[g.id]] || 'var(--a-ink3)';
  return out;
}
// «В пути»: ручной ввод прямо в ячейке — количество и под ним плановая дата подсорта.
// Enter / уход с поля — сохранить, Esc — отмена.
const trQ = v => (typeof v === 'number' ? v : v?.q || 0);
const trD = v => (typeof v === 'object' && v ? v.d || '' : '');
// «Пошив (в пути)» из раздела «Производство» (файл чехлов) — добавляется к ручному «В пути».
const trSew = v => (typeof v === 'object' && v ? v.sew || 0 : 0);
const trAll = v => trQ(v) + trSew(v);
const SewLine = ({ v }) => (trSew(v) ? <span className="a-trsew" title="В пошиве у цехов — из файла «Пошив (в пути)» в разделе «Производство»">+{fmtInt(trSew(v))} пошив</span> : null);
function withSewing(t, sew) {
  if (!sew) return t;
  const out = { ...t }, lower = new Map(Object.keys(t).map(k => [k.toLowerCase(), k]));
  for (const [o, n] of Object.entries(sew)) {
    if (!(n > 0)) continue;
    const k = lower.get(o.toLowerCase()) || o, v = out[k];
    out[k] = typeof v === 'number' ? { q: v, sew: n } : { ...(v || {}), sew: n };
  }
  return out;
}
function TransitCell({ value, onSave }) {
  const [ed, setEd] = useState(null);
  const q = trQ(value), d = trD(value);
  const late = d && d < dayjs().format('YYYY-MM-DD');
  const doneQ = () => { const n = Math.max(0, Math.round(Number(String(ed).replace(/\s/g, '').replace(',', '.')) || 0)); setEd(null); if (n !== q) onSave({ qty: n }); };
  if (value?.managed) return <div className="a-trc" title={`По заявкам производства: ${value.productionQty} шт.; вручную: ${value.manualQty} шт.`}>
    <span className="a-transit">{fmtInt(q)}</span><span className={`a-trd ${late ? 'late' : ''}`}>{d ? dayjs(d).format('DD.MM') : 'по журналу'}</span>
    <SewLine v={value} />
    <details><summary className="muted" style={{fontSize:10}}>ручная добавка{value.manualQty ? ` ${value.manualQty}` : ''}</summary><TransitCell value={{ q:value.manualQty, d:value.manualDate }} onSave={onSave} /></details>
  </div>;
  return (
    <div className="a-trc">
      {ed === null
        ? <span className={`a-transit ${q ? '' : 'empty'}`} title="Сколько едет, шт — нажмите, чтобы ввести" onClick={() => setEd(q ? String(q) : '')}>{q ? fmtInt(q) : '+'}</span>
        : <input className="a-input a-transit-in" autoFocus inputMode="numeric" value={ed} onChange={e => setEd(e.target.value.replace(/[^\d\s]/g, ''))}
            onBlur={doneQ} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setEd(null); }} />}
      <label className={`a-trd ${d ? '' : 'empty'} ${late ? 'late' : ''}`} title={d ? `Плановый подсорт ${dayjs(d).format('DD.MM.YYYY')}${late ? ' — дата прошла' : ''} · нажмите, чтобы изменить` : 'Плановая дата подсорта — нажмите, чтобы выбрать'}>
        {d ? dayjs(d).format('DD.MM') : 'дата'}
        {d && <span className="a-trx" title="Убрать дату" onClick={e => { e.preventDefault(); e.stopPropagation(); onSave({ date: '' }); }}>×</span>}
        <input type="date" value={d} onChange={e => onSave({ date: e.target.value || '' })} />
      </label>
      <SewLine v={value} />
    </div>
  );
}
const isCpoCampaign = c => String(c.paymentType || '').toUpperCase() === 'CPO';
const isRunningCampaign = c => c.state === 'CAMPAIGN_STATE_RUNNING';
const isCpoActive = (cpo, campaigns) => cpo?.enabled ?? campaigns.some(c => isCpoCampaign(c) && isRunningCampaign(c) && !String(c.campaignId || c.id || '').startsWith('cpo:'));
// Стратегия РК с оплатой за клик (как в кабинете Ozon): поле productAutopilotStrategy.
export const STRATEGY = {
  TARGET_BIDS: { t: 'Средняя стоимость клика', s: 'ср. клик' },
  TARGET_CIR: { t: 'Целевой расход', s: 'ЦР' },
  // Сверено с кабинетом Ozon: TOP_MAX_CLICKS в интерфейсе — «Автостратегия».
  TOP_MAX_CLICKS: { t: 'Автостратегия', s: 'АС' },
  MAX_CLICKS: { t: 'Вывод в ТОП', s: 'ТОП' },
};
export function stratOf(c) {
  if (c.platform === 'wb') return { k: c.wbBidType === 'unified' ? 'WB_UNIFIED' : c.wbBidType === 'manual' ? 'WB_MANUAL' : 'WB_UNKNOWN', t: c.wbBidType === 'unified' ? 'Единая ставка' : c.wbBidType === 'manual' ? 'Ручная ставка' : 'Стратегия WB не получена', s: c.wbBidType === 'unified' ? 'единая ставка' : c.wbBidType === 'manual' ? 'ручная ставка' : 'стратегия —' };
  if (isCpoCampaign(c)) return { k: 'cpo', t: 'Оплата за заказ', s: 'за заказ' };
  const k = String(c.autopilotStrategy || '').toUpperCase();
  const st = STRATEGY[k] || (k && k !== 'NO_AUTO_STRATEGY' ? { t: k, s: k } : STRATEGY.TARGET_BIDS);
  // У «средней стоимости клика» важна зона показа — поиск или поиск + рекомендации.
  if (!STRATEGY[k] || k === 'TARGET_BIDS') {
    const z = c.zone === 'search' ? 'поиск' : c.zone === 'rec' ? 'поиск + рек.' : '';
    return { k: k || 'TARGET_BIDS', t: z ? `${st.t} · ${z}` : st.t, s: z ? (c.zone === 'search' ? 'поиск' : 'п+р') : st.s };
  }
  return { k, t: st.t, s: st.s };
}
function cpoText(cpo) {
  if (!cpo) return 'нет данных';
  if (!cpo.available) return 'недоступна для товара';
  if (!cpo.enabled) return 'выключена';
  const bid = cpo.bidPct !== null ? `${String(cpo.bidPct).replace('.', ',')}%` : '';
  const rub = cpo.bidRub ? ` (${fmtInt(cpo.bidRub)} ₽)` : '';
  return `включена${bid ? ` · ставка ${bid}${rub}` : ''}`;
}
export const drrClass = v => v === null || v === undefined || !Number.isFinite(v) ? 'm' : v < 15 ? 'g' : v <= 30 ? 'w' : 'b';

// ── Модель: сырые суммы по дням для одного артикула или группы ─────────
const RAW_KEYS = ['views', 'pdpViews', 'cart', 'orders', 'revenue', 'spend', 'spendCpc', 'spendCpo', 'spendOther', 'clicks', 'adViews', 'adOrders', 'adRevenue',
  'spendSearch', 'clicksSearch', 'spendRec', 'clicksRec', 'spendCir', 'clicksCir', 'spendAuto', 'clicksAuto', 'spendTop', 'clicksTop',
  'spendCpoUndated', 'expRev', 'profitF', 'expQtyF', 'payoutF', 'costF', 'missingCostF', 'selfQ', 'selfR', 'selfFbs'];
// Коэффициенты юнит-экономики по артикулам (ставит страница «Реклама»): для ДРР
// с учётом выкупа и прогнозируемой прибыли по дням.
const UNIT_CTX = { k: null, tax: 6 };
// Расход и клики по стратегиям оплаты за клик: ручные ставки / «средняя стоимость клика»
// по зоне (поиск, поиск + рек.) и автостратегии Ozon (целевой расход, автостратегия, ТОП).
const STRAT_PARTS = [
  { k: 'Search', t: 'ср. клик · поиск', s: 'поиск' },
  { k: 'Rec', t: 'ср. клик · поиск + рек.', s: 'п+р' },
  { k: 'Cir', t: 'целевой расход', s: 'ЦР' },
  { k: 'Auto', t: 'автостратегия', s: 'АС' },
  { k: 'Top', t: 'вывод в ТОП', s: 'ТОП' },
];
const zoneRaw = d => {
  const o = { spendCpoUndated: d.spendCpoUndated || 0, selfQ: d.selfQ || 0, selfR: d.selfR || 0, selfFbs: d.selfFbs || 0 };
  for (const p of STRAT_PARTS) { o['spend' + p.k] = d['spend' + p.k] || 0; o['clicks' + p.k] = d['clicks' + p.k] || 0; }
  return o;
};

// Значения дня с учётом режима: "all" — общая аналитика товара, "ads" —
// только показатели, которые площадка отнесла к рекламе.
function dayRaw(day, mode) {
  const d = day || {};
  if (d._strict) { const read = k => d[k] == null ? NaN : d[k]; return { _strict:true, views:read(mode === 'ads' ? 'adViews' : 'views'), pdpViews:read(mode === 'ads' ? 'clicks' : 'pdpViews'), cart:read(mode === 'ads' ? 'adToCart' : 'cart'), orders:read(mode === 'ads' ? 'adOrders' : 'orders'), revenue:read(mode === 'ads' ? 'adRevenue' : 'revenue'), spend:read('spend'), spendCpc:read('spendCpc'), spendCpo:read('spendCpo'), spendOther:read('spendOther'), clicks:read('clicks'), adViews:read('adViews'), adOrders:read('adOrders'), adRevenue:read('adRevenue'), selfQ:read('selfQ'),selfR:read('selfR'),selfFbs:read('selfFbs'), ...zoneRaw(d) }; }
  if (mode === 'ads') {
    return {
      views: d.adViews || 0, pdpViews: d.clicks || 0, cart: d.adToCart ?? null, orders: d.adOrders || 0, revenue: d.adRevenue || 0,
      spend: d.spend || 0, spendCpc: d.spendCpc || 0, spendCpo: d.spendCpo || 0, clicks: d.clicks || 0, ...zoneRaw(d),
    };
  }
  return {
    views: d.views || 0, pdpViews: d.pdpViews || 0, cart: d.cart || 0, orders: d.orders || 0, revenue: d.revenue || 0,
    spend: d.spend || 0, spendCpc: d.spendCpc || 0, spendCpo: d.spendCpo || 0, clicks: d.clicks || 0, ...zoneRaw(d),
  };
}
export function derive(r, mode) {
  const out = { ...r };
  out.ctr = r.views > 0 ? r.pdpViews / r.views * 100 : null;
  if (mode === 'ads' && (r.cart === null || r.cart === undefined)) {
    // Корзин из рекламы нет (статистика по товарам ещё не пришла) — считаем клик → заказ.
    out.crToCart = null;
    out.crToOrder = r.pdpViews > 0 ? r.orders / r.pdpViews * 100 : null;
  } else {
    out.crToCart = r.pdpViews > 0 ? r.cart / r.pdpViews * 100 : null;
    out.crToOrder = r.cart > 0 ? r.orders / r.cart * 100 : null;
  }
  out.drr = r.revenue > 0 ? r.spend / r.revenue * 100 : null;
  // ДРР с учётом выкупа: расход / ожидаемая выручка (заказы × % выкупа артикула).
  out.payoutPerBuyoutF = r.expQtyF > 0 ? r.payoutF / r.expQtyF : null;
  out.marginF = r.expRev > 0 && r.missingCostF === 0 ? r.profitF / r.expRev * 100 : null;
  out.roiF = returnOnCost(r.profitF, r.costF, r.missingCostF !== 0);
  out.drrB = r.expRev > 0 ? r.spend / r.expRev * 100 : null;
  // Средняя цена клика: общая и отдельно по зонам (в поиске ставка выше,
  // в "поиск + рекомендации" ниже). Расход за заказ в цену клика не входит.
  out.avgCpc = r.clicks > 0 ? (r.spendCpc || r.spend) / r.clicks : null;
  out.avgCpcSearch = r.clicksSearch > 0 ? r.spendSearch / r.clicksSearch : null;
  out.avgCpcRec = r.clicksRec > 0 ? r.spendRec / r.clicksRec : null;
  out.avgCpcCir = r.clicksCir > 0 ? r.spendCir / r.clicksCir : null;
  out.avgCpcAuto = r.clicksAuto > 0 ? r.spendAuto / r.clicksAuto : null;
  out.avgCpcTop = r.clicksTop > 0 ? r.spendTop / r.clicksTop : null;
  return out;
}
function sumRaw(list) {
  const t = {};
  for (const k of RAW_KEYS) t[k] = 0;
  let cartKnown = false; const strict = list.some(r => r._strict);
  for (const r of list) {
    for (const k of RAW_KEYS) {
      if (strict && (r[k] == null || !Number.isFinite(r[k]))) { t[k] = NaN; if (k === 'cart') cartKnown = true; continue; }
      if (k === 'cart') { if (r.cart !== null && r.cart !== undefined) { t.cart += r.cart; cartKnown = true; } }
      else t[k] += r[k] || 0;
    }
  }
  if (strict) t._strict = true;
  if (!cartKnown) t.cart = null;
  return t;
}
// Модель по набору артикулов: byDate (с производными), totals, prev.
function buildModel(articles, dates, mode, unknown = false, units = UNIT_CTX) {
  const byDate = {};
  for (const d of dates) {
    const raw = sumRaw(unknown && !articles.length ? [dayRaw({_strict:true},mode)] : articles.map(a => dayRaw(a.byDate[d], mode)));
    let stock = 0, stockKnown = false, posSum = 0, posN = 0;
    for (const a of articles) {
      const s = a.byDate[d]?.stock;
      if (s !== null && s !== undefined) { stock += s; stockKnown = true; }
      const p = a.byDate[d]?.position;
      if (articles.length === 1 && p !== null && p !== undefined) { posSum += p; posN++; }
    }
    // Прогноз по заказам дня: ожидаемая выручка (с выкупом) и прибыль после рекламы.
    if (units.k) {
      let er = 0, pf = 0, qty = 0, payout = 0, cost = 0, missingCost = 0, any = false;
      for (const a of articles) {
        const k = units.k.get(a.offerId); if (!k) continue;
        const dr = dayRaw(a.byDate[d], mode);
        const u = unitProfit(k, { ordRub: dr.revenue, ordQty: dr.orders, ads: dr.spend, selfRub: dr.selfR, selfFbs: dr.selfFbs }, units.tax);
        er += u.expRev; pf += u.profit; qty += u.expQty; payout += u.payout; cost += u.cost;
        if (u.expQty > 0 && !(k.cost > 0)) missingCost++;
        any = true;
      }
      if (any) Object.assign(raw, { expRev: er, profitF: pf, expQtyF: qty, payoutF: payout, costF: cost, missingCostF: missingCost });
    }
    byDate[d] = { ...derive(raw, mode), stock: stockKnown ? stock : null, position: posN ? posSum / posN : null };
    for (const key of ['sellerPrice', 'clientPrice']) {
      const prices = articles.map(a => a.byDate[d]?.[key]).filter(v => Number.isFinite(v) && v > 0);
      byDate[d][key] = prices.length ? prices.reduce((s, v) => s + v, 0) / prices.length : null;
    }
    byDate[d].sellerFromOrders = articles.some(a => a.byDate[d]?.sellerFromOrders);
    // % СПП: скидка Ozon от предельной цены до цены клиента, среднее по артикулам с обеими ценами.
    const spp = articles.map(a => { const x = a.byDate[d]; return x && !x.sellerFromOrders && x.sellerPrice > 0 && x.clientPrice > 0 ? (1 - x.clientPrice / x.sellerPrice) * 100 : null; }).filter(v => v !== null);
    byDate[d].sppPct = spp.length ? spp.reduce((s, v) => s + v, 0) / spp.length : null;
    if (articles.length === 1) {
      const src = articles[0].byDate[d] || {};
      byDate[d].manual = src.manual || {};
      if (mode === 'all') byDate[d].avgCpc = src.avgCpc || (raw.clicks > 0 ? raw.spend / raw.clicks : null);
    }
  }
  const totals = derive(sumRaw(dates.map(d => byDate[d])), mode);
  const prevList = articles.filter(a => a.prevTotals).map(a => {
    const p = a.prevTotals;
    return mode === 'ads'
      ? { _strict: !!p._strict, views: p.adViews, pdpViews: p.clicks, cart: p.adToCart ?? null, orders: p.adOrders, revenue: p.adRevenue, spend: p.spend, clicks: p.clicks }
      : { _strict: !!p._strict, views: p.views, pdpViews: p.pdpViews, cart: p.cart, orders: p.orders, revenue: p.revenue, spend: p.spend, clicks: p.clicks };
  });
  const prev = prevList.length ? derive(sumRaw(prevList), mode) : null;
  const stockNow = articles.reduce((s, a) => s + (a.stock ? (a._strict ? a.stock.fboPresent ?? NaN : a.stock.fboPresent || 0) + (a._strict ? a.stock.fbsPresent ?? NaN : a.stock.fbsPresent || 0) : 0), 0);
  const hasStock = articles.some(a => a.stock);
  return { byDate, totals, prev, stockNow: hasStock ? stockNow : null };
}

export function changePct(cur, prev) {
  if (prev === null || prev === undefined || cur === null || cur === undefined) return null;
  if (prev === 0) return cur === 0 ? 0 : null;
  return (cur - prev) / prev * 100;
}
export function Delta({ value, unit = '%', goodWhen = 'up', title }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const flat = Math.abs(value) < 0.5;
  const cls = goodWhen === 'neutral' || flat ? 'flat' : (value > 0) === (goodWhen === 'up') ? 'good' : 'bad';
  // Рост больше чем в 4 раза (новый товар, сезон) — "в N раз" читается лучше, чем "+5004%".
  const txt = unit === 'pp' ? `${Math.abs(value).toFixed(1).replace('.', ',')} п.п.`
    : value > 300 ? `в ${Math.round(1 + value / 100)} раз` : `${Math.abs(value).toFixed(0)}%`;
  return <span className={`delta ${cls}`} title={title}>{flat ? '•' : value > 0 ? '▲' : '▼'} {txt}</span>;
}

// ── Мелкие графики ────────────────────────────────────────────────────────
export function AreaSpark({ values, color }) {
  const w = 240, h = 34;
  const vals = values.map(v => (v === null || !Number.isFinite(v)) ? 0 : v);
  const max = Math.max(...vals) || 1;
  const pts = vals.map((v, i) => [vals.length > 1 ? i / (vals.length - 1) * w : 0, h - 2 - (v / max) * (h - 6)]);
  if (!pts.length) return null;
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('');
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${line}L${w},${h}L0,${h}Z`} fill={color} opacity=".12" />
      <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r="2.5" fill={color} />
    </svg>
  );
}
export function SparkBars({ values, w = 96, h = 24, dates = [], metric = 'orders', trafficLight = true }) {
  const signals = barSignals(values, {dates,metric,pending:dates.map(d=>d>=new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'}))});
  const n = values.length || 1, max = Math.max(1, ...values.filter(Number.isFinite)), bw = w / n;
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" style={{ display: 'block', marginLeft: 'auto' }}>
      {values.map((v, i) => {
        const bh = v ? Math.max(2, v / max * (h - 2)) : 1;
        return <rect key={i} x={(i * bw + 0.4).toFixed(1)} y={(h - bh).toFixed(1)} width={Math.max(1, bw - 1.4).toFixed(1)}
          height={bh.toFixed(1)} rx="1" fill={trafficLight ? signals[i].color : v ? 'var(--a-accent)' : 'var(--a-line2)'} opacity={i >= n - 7 ? 1 : 0.55} />;
      })}
    </svg>
  );
}

// ── Общая всплывашка ──────────────────────────────────────────────────────
export function useTip() {
  const [tip, setTip] = useState(null);
  const show = useCallback((e, content) => setTip({ x: e.clientX, y: e.clientY, content }), []);
  const hide = useCallback(() => setTip(null), []);
  const node = tip ? <FloatingInfo x={tip.x} y={tip.y} onDismiss={hide}>{tip.content}</FloatingInfo> : null;
  return { show, hide, node };
}

// ── График по дням: два показателя на выбор, у каждого своя шкала ────────
// Левая шкала — первый показатель, правая — второй (цвет подписей шкалы =
// цвет линии). Три вида на выбор: «столбцы + линия», «две линии» и «два
// графика друг под другом». Подписи значений — только у максимума,
// минимума и последнего дня (при коротком периоде — у всех точек), чтобы
// график не превращался в кашу; остальное — во всплывашке.
export const CHART_METRICS = [
  { key: 'revenue', label: 'Заказано, ₽', fmt: 'int' },
  { key: 'orders', label: 'Заказы, шт', fmt: 'int' },
  { key: 'stock', label: 'Остаток, шт', fmt: 'int' },
  { key: 'position', label: 'Позиция в поиске', fmt: 'pos', free: true },
  { key: 'views', label: 'Показы', fmt: 'int' },
  { key: 'pdpViews', label: 'Переходы / клики', fmt: 'int' },
  { key: 'cart', label: 'Корзины', fmt: 'int' },
  { key: 'ctr', label: 'CTR', fmt: 'pct' },
  { key: 'crToCart', label: 'CR в корзину', fmt: 'pct' },
  { key: 'crToOrder', label: 'CR в заказ', fmt: 'pct' },
  { key: 'avgCpc', label: 'Ср. цена клика, ₽', fmt: 'money2', free: true },
  { key: 'avgCpcSearch', label: 'Цена клика: поиск, ₽', fmt: 'money2', free: true },
  { key: 'avgCpcRec', label: 'Цена клика: поиск+рек., ₽', fmt: 'money2', free: true },
  { key: 'avgCpcCir', label: 'Цена клика: целевой расход, ₽', fmt: 'money2', free: true },
  { key: 'avgCpcAuto', label: 'Цена клика: автостратегия, ₽', fmt: 'money2', free: true },
  { key: 'avgCpcTop', label: 'Цена клика: вывод в ТОП, ₽', fmt: 'money2', free: true },
  { key: 'spend', label: 'Расход, ₽', fmt: 'int' },
  { key: 'spendCpc', label: 'Расход за клик, ₽', fmt: 'int' },
  { key: 'spendCpo', label: 'Расход за заказ, ₽', fmt: 'int' },
  { key: 'drr', label: 'ДРР', fmt: 'pct', free: true },
];
const CHART_STORE = 'mp-ads2-chart';
function shortNum(v, fmt) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  if (fmt === 'pct') return `${v.toFixed(v < 10 ? 1 : 0).replace('.', ',')}%`;
  if (fmt === 'money2' || fmt === 'pos') return v.toFixed(v < 100 ? 1 : 0).replace('.', ',');
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(1).replace('.', ',')}м`;
  if (a >= 1e4) return `${Math.round(v / 1000)}к`;
  if (a >= 1000) return `${(v / 1000).toFixed(1).replace('.', ',')}к`;
  return String(Math.round(v));
}
export function niceScale(min, max, free) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
  if (!free) min = Math.min(0, min);
  if (max === min) max = min + 1;
  const pad = (max - min) * (free ? 0.12 : 0.1);
  const lo = free ? Math.max(0, min - pad) : min, hi = max + pad;
  const raw = (hi - lo) / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * pow).find(s => s >= raw) || raw;
  const start = Math.floor(lo / step) * step;
  const ticks = [start];
  while (ticks[ticks.length - 1] < hi - step * 0.001) ticks.push(+(ticks[ticks.length - 1] + step).toFixed(6));
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks };
}
// Индексы точек, которые подписываем: max, min, последний; все — если точек мало.
function labelIdx(vals, cap = 10) {
  // Нули не подписываем — это шум (дни без заказов/расхода).
  const idx = vals.map((v, i) => [v, i]).filter(([v]) => v !== null && v !== undefined && Number.isFinite(v) && v !== 0);
  if (!idx.length) return new Set();
  // Подписываем все точки, если на ширину графика они помещаются.
  if (vals.length <= cap) return new Set(idx.map(([, i]) => i));
  let mx = idx[0], mn = idx[0];
  for (const p of idx) { if (p[0] > mx[0]) mx = p; if (p[0] < mn[0]) mn = p; }
  return new Set([mx[1], mn[1], idx[idx.length - 1][1]]);
}

// Ширина контейнера — чтобы рисовать в реальных пикселях: иначе SVG
// растягивается и подписи становятся огромными.
function useWidth(ref, fallback) {
  const [w, setW] = useState(fallback);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(entries => { const cw = entries[0]?.contentRect?.width; if (cw) setW(Math.round(cw)); });
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

function testDay(date, test) {
  if (!test || date < test.start || date > test.end) return '';
  return 'ah-test-day' + (date === test.start ? ' ah-test-start' : '') + (date === test.end && test.closedEnd ? ' ah-test-end' : '');
}

export function ChartPane({ dates, series, events, tip, height, showX, onHover, hoverIdx, testPeriod }) {
  // series: [{ key, label, fmt, color, kind: 'bar'|'line', side: 'left'|'right', values, scale }]
  series = series.map(s => s.kind === 'bar' && s.signals === undefined ? {...s, signals:barSignals(s.values,{dates,metric:s.key,direction:s.good,pending:dates.map(d=>/^\d{4}-\d{2}-\d{2}$/.test(d) && d>=new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'}))})} : s);
  const testPattern = useId();
  const boxRef = useRef(null);
  const w = useWidth(boxRef, 680), h = height, pl = 48, pr = series.some(s => s.side === 'right') ? 48 : 12, pt = 26, pb = showX ? 22 : 8;
  const iw = w - pl - pr, ih = h - pt - pb, n = dates.length || 1, bw = iw / n;
  const x = i => pl + i * bw + bw / 2;
  const evByDate = {};
  for (const e of events) (evByDate[e.date] = evByDate[e.date] || []).push(e);
  const left = series.find(s => s.side === 'left'), right = series.find(s => s.side === 'right');
  const yOf = (s, v) => pt + ih - (v - s.scale.lo) / (s.scale.hi - s.scale.lo) * ih;
  const bars = series.filter(s => s.kind === 'bar');
  const xStep = Math.ceil(n / Math.max(2, Math.floor(iw / 70)));
  return (
    <div ref={boxRef} style={{ width: '100%' }}>
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" style={{ display: 'block' }} onMouseLeave={() => { tip.hide(); onHover(null); }}>
      {testPeriod && <g pointerEvents="none">
        <defs><pattern id={testPattern} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <path d="M0 0V7" fill="none" stroke="var(--a-accent)" strokeWidth="2" opacity=".25" />
        </pattern></defs>
        {dates.map((date, i) => {
          if (!testDay(date, testPeriod)) return null;
          const x0 = pl + i * bw;
          return <g key={date}>
            <rect x={x0} y={pt} width={bw} height={ih} fill={`url(#${testPattern})`} />
            {date === testPeriod.start && <line x1={x0} x2={x0} y1={pt} y2={pt + ih} stroke="var(--a-accent)" />}
            {date === testPeriod.end && testPeriod.closedEnd && <line x1={x0 + bw} x2={x0 + bw} y1={pt} y2={pt + ih} stroke="var(--a-accent)" />}
          </g>;
        })}
      </g>}
      {left && left.scale.ticks.map(v => (
        <g key={'l' + v}>
          <line x1={pl} x2={w - pr} y1={yOf(left, v)} y2={yOf(left, v)} stroke="var(--a-grid)" />
          <text x={pl - 6} y={yOf(left, v) + 3.5} textAnchor="end" fontSize="10" fill={left.color} fontFamily="JetBrains Mono, monospace">{shortNum(v, left.fmt)}</text>
        </g>
      ))}
      {right && right.scale.ticks.map(v => (
        <text key={'r' + v} x={w - pr + 6} y={yOf(right, v) + 3.5} fontSize="10" fill={right.color} fontFamily="JetBrains Mono, monospace">{shortNum(v, right.fmt)}</text>
      ))}
      {hoverIdx !== null && hoverIdx !== undefined && <rect x={pl + hoverIdx * bw} y={pt} width={bw} height={ih} fill="var(--a-accent-soft)" />}
      {bars.map((s, bi) => s.values.map((v, i) => {
        if (v === null || v === undefined || !v) return null;
        const y0 = yOf(s, Math.max(0, s.scale.lo)), y1 = yOf(s, v);
        const width = Math.max(1, (bw - 4) / bars.length);
        return <rect key={s.key + i} x={pl + i * bw + 2 + bi * width} y={Math.min(y0, y1)} width={width} height={Math.abs(y0 - y1)} rx="3" fill={s.signals?.[i]?.color || s.color} opacity=".9"><title>{s.label}: {fmtBy(v,s.fmt)} · {s.signals?.[i]?.text || ''}</title></rect>;
      }))}
      {series.filter(s => s.kind === 'line').map(s => {
        let d = '', pen = false;
        s.values.forEach((v, i) => {
          if (v === null || v === undefined || !Number.isFinite(v)) { pen = false; return; }
          d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${yOf(s, v).toFixed(1)}`; pen = true;
        });
        return (
          <g key={s.key}>
            <path d={d} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" />
            {s.values.map((v, i) => (v === null || v === undefined || !Number.isFinite(v)) ? null
              : <circle key={i} cx={x(i)} cy={yOf(s, v)} r={hoverIdx === i ? 4 : 2.4} fill={s.color} stroke="var(--a-panel)" strokeWidth="1.5" />)}
          </g>
        );
      })}
      {/* Подписи значений: max / min / последний */}
      {series.map((s, si) => {
        // Больше двух линий — подписи только у первой (итог), иначе цифры налезают друг на друга.
        if (series.length > 2 && si > 0 && !s.labels) return null;
        const keep = labelIdx(s.values, Math.max(10, Math.floor(iw / 38)));
        return s.values.map((v, i) => {
          if (!keep.has(i)) return null;
          const y = yOf(s, v);
          const above = s.kind === 'bar' || si === 0;
          return (
            <text key={'t' + s.key + i} x={x(i)} y={above ? y - 7 : y + 14} textAnchor="middle" fontSize="10" fontWeight="600"
              fill={s.color} fontFamily="JetBrains Mono, monospace" paintOrder="stroke" stroke="var(--a-panel)" strokeWidth="3">
              {shortNum(v, s.fmt)}
            </text>
          );
        });
      })}
      {dates.map((d, i) => evByDate[d] ? (
        <g key={'e' + d}>
          <line x1={x(i)} x2={x(i)} y1={pt - 8} y2={pt + ih} stroke="var(--a-accent)" strokeDasharray="3 3" opacity=".6" />
          <circle cx={x(i)} cy={pt - 8} r="4" fill="var(--a-accent)" stroke="var(--a-panel)" strokeWidth="1.5" />
        </g>
      ) : null)}
      {showX && dates.map((d, i) => ((i % xStep === 0 && n - 1 - i >= xStep / 2) || i === n - 1) ? (
        <text key={'x' + d} x={x(i)} y={h - 6} textAnchor="middle" fontSize="10" fill="var(--a-ink3)" fontFamily="JetBrains Mono, monospace">{d.slice(8)}.{d.slice(5, 7)}</text>
      ) : null)}
      {dates.map((d, i) => (
        <rect key={'h' + d} x={pl + i * bw} y={0} width={bw} height={h} fill="transparent"
          onMouseMove={e => {
            onHover(i);
            tip.show(e, (
              <div>
                <div style={{ color: 'var(--a-ink3)', marginBottom: 3 }}>{dayjs(d).format('DD.MM.YYYY')}</div>
                {series.map(s => <div key={s.key}><span style={{ color: s.kind === 'bar' ? s.signals?.[i]?.color || s.color : s.color }}>●</span> {s.label}: <b>{fmtBy(s.values[i], s.fmt)}</b>{s.kind === 'bar' && s.signals?.[i] && <div style={{fontSize:11,color:'var(--a-ink3)',maxWidth:260}}>{s.signals[i].text}</div>}</div>)}
                {testDay(d, testPeriod) && <div>Тест · {testPeriod.title}</div>}
                {(evByDate[d] || []).map(e => <div key={e.id} style={{ marginTop: 4, color: 'var(--a-accent)' }}>● {e.text}</div>)}
              </div>
            ));
          }} />
      ))}
    </svg>
    </div>
  );
}

export function DualChart({ dates, byDate, events, tip, mode, metricsList, storeKey = CHART_STORE, defaults, remember = true, singleMetric, trafficLight = true, gran = 'day', hideControls = false, signalBaseline = 'previous', testPeriod }) {
  const [cfg, setCfg] = useState(() => {
    try { return { left: 'revenue', right: 'spend', type: 'combo', ...(defaults || {}), ...(remember ? JSON.parse(accessStorage.getItem(storeKey) || '{}') : {}) }; }
    catch (e) { return { left: 'revenue', right: 'spend', type: 'combo', ...(defaults || {}) }; }
  });
  const [hover, setHover] = useState(null);
  useEffect(() => { try { if (remember) accessStorage.setItem(storeKey, JSON.stringify(cfg)); } catch (e) { /* ignore */ } }, [cfg, storeKey]);
  const metrics = (metricsList || CHART_METRICS).filter(m => !(mode === 'ads' && (m.key === 'position')));
  const mk = (key, side) => {
    const m = metrics.find(x => x.key === key) || metrics[0];
    const values = dates.map(d => { const v = byDate[d]?.[m.key]; return v === undefined ? null : v; });
    const nums = values.filter(v => v !== null && Number.isFinite(v));
    return {
      ...m, side, values,
      signals: trafficLight ? barSignals(values, { baseline: signalBaseline, dates, gran, metric: m.key, direction: m.good, durations: dates.map(d => byDate[d]?.[['buyoutRub','buyoutQty','payout','profitActual'].includes(m.key) ? '_actualDays' : '_days'] || 1), pending: dates.map(d => byDate[d]?._provisional ?? d >= new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'})) }) : null,
      color: side === 'left' ? 'var(--a-rev)' : 'var(--a-spend)',
      kind: (singleMetric || cfg.type === 'combo') && side === 'left' ? 'bar' : 'line',
      scale: niceScale(nums.length ? Math.min(...nums) : 0, nums.length ? Math.max(...nums) : 1, m.free),
    };
  };
  const L = mk(singleMetric || cfg.left, 'left');
  const R = !singleMetric && cfg.right ? mk(cfg.right, 'right') : null;
  const pick = (side) => (
    <select className="a-sel" value={cfg[side] || ''} onChange={e => setCfg(c => ({ ...c, [side]: e.target.value || null }))}
      style={{ borderColor: side === 'left' ? 'var(--a-rev)' : 'var(--a-spend)', padding: '4px 8px', fontSize: 12.5 }}>
      {side === 'right' && <option value="">— без второго —</option>}
      {metrics.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
    </select>
  );
  return (
    <div>
      {!hideControls && <div className="a-bar" style={{ marginBottom: 8, gap: 8 }}>
        <span className="a-hint">Слева</span>{pick('left')}
        <span className="a-hint">справа</span>{pick('right')}
        <span className="a-seg" style={{ marginLeft: 'auto' }}>
          {[['combo', 'Столбцы + линия'], ['lines', 'Две линии'], ['split', 'Два графика']].map(([v, l]) => (
            <button key={v} type="button" className={cfg.type === v ? 'on' : ''} onClick={() => setCfg(c => ({ ...c, type: v }))}>{l}</button>
          ))}
        </span>
      </div>
      }
      {cfg.type === 'split' && R ? (
        <>
          <ChartPane dates={dates} series={[{ ...L, kind: 'bar' }]} events={events} tip={tip} height={130} showX={false} onHover={setHover} hoverIdx={hover} testPeriod={testPeriod} />
          <ChartPane dates={dates} series={[{ ...R, side: 'left', kind: 'line' }]} events={[]} tip={tip} height={140} showX onHover={setHover} hoverIdx={hover} testPeriod={testPeriod} />
        </>
      ) : (
        <ChartPane dates={dates} series={R ? [L, R] : [L]} events={events} tip={tip} height={230} showX onHover={setHover} hoverIdx={hover} testPeriod={testPeriod} />
      )}
    </div>
  );
}

// ── Воронка с динамикой к прошлому периоду ───────────────────────────────
export function Funnel({ totals, prev, mode }) {
  const steps = mode === 'ads'
    ? (totals.cart !== null && totals.cart !== undefined
      ? [['Показы рекламы', 'views'], ['Клики', 'pdpViews'], ['Корзины с рекламы', 'cart'], ['Заказы с рекламы', 'orders']]
      : [['Показы рекламы', 'views'], ['Клики', 'pdpViews'], ['Заказы с рекламы', 'orders']])
    : [['Показы', 'views'], ['Переходы', 'pdpViews'], ['Корзины', 'cart'], ['Заказы', 'orders']];
  const first = totals[steps[0][1]] || 1;
  return (
    <div className="a-funnel">
      {steps.map(([label, k], i) => {
        const v = totals[k];
        const pk = i ? steps[i - 1][1] : null;
        const conv = i && totals[pk] > 0 && v !== null ? v / totals[pk] * 100 : null;
        const pconv = i && prev && prev[pk] > 0 && prev[k] !== null ? prev[k] / prev[pk] * 100 : null;
        return (
          <div key={k} className="a-fstep">
            <div>
              <div className="lab">{label}<b>{fmtInt(v)}</b></div>
              <div className="a-fbar"><div style={{ width: `${Math.max(2, Math.sqrt((v || 0) / first) * 100)}%` }} /></div>
            </div>
            <span><Delta value={prev ? changePct(v, prev[k]) : null} title="Изменение количества к прошлому периоду той же длины" /></span>
            <span className="a-fconv">{conv !== null ? fmtPct(conv) : ''}</span>
            <span>{conv !== null && pconv !== null ? <Delta value={conv - pconv} unit="pp" title={`Конверсия в прошлом периоде: ${fmtPct(pconv)}`} /> : null}</span>
          </div>
        );
      })}
      <div className="a-hint">Рядом с количеством — его изменение к прошлому периоду той же длины; справа — конверсия из предыдущего шага и её изменение.</div>
    </div>
  );
}

// ── Таблица по дням: все метрики, цвета по строкам (как раньше) ──────────
const DAY_ROWS = [
  { block: 'Цены текущие', tone: 'rev', prices: true },
  { key: 'sellerPrice', label: 'Предельная цена', fmt: 'money', total: 'avg', prices: true, hint: 'Цена продавца до скидки Ozon. Среднее по сохранённым замерам дня; для группы — среднее по артикулам с данными. Итого — среднее по дням с данными. Цвет: выше цена — зеленее, ниже — краснее.' },
  { key: 'clientPrice', label: 'Цена клиента', fmt: 'money', total: 'avg', prices: true, hint: 'Цена для покупателя с Ozon-картой. Среднее по сохранённым замерам дня; для группы — среднее по артикулам с данными. Итого — среднее по дням с данными. Цвет: ниже цена для покупателя — зеленее, выше — краснее.' },
  { key: 'sppPct', label: '% СПП', fmt: 'pct', total: 'avg', prices: true, hint: 'Скидка Ozon для покупателя: 1 − цена клиента / предельная цена. Для группы — среднее по артикулам с обеими ценами. Итого — среднее по дням с данными. Цвет: выше СПП — зеленее; разница 10 п.п. и больше — от красного до зелёного.' },
  { block: 'Заказы и остаток', tone: 'rev' },
  { key: 'revenue', label: 'Заказы, ₽', fmt: 'money', good: 'up', editable: true },
  { key: 'orders', label: 'Заказы, шт', fmt: 'int', good: 'up', editable: true },
  { key: 'selfQ', label: 'самовыкупы (не в заказах)', fmt: 'int', sub: true, hideEmpty: true, toggleOf: 'orders', hint: 'Отмечены в «Ленте заказов»: из заказов и ДРР убраны, их комиссия, эквайринг, налог и сервисный сбор 20 ₽ (FBS) вычтены из прогнозируемой прибыли' },
  { key: 'stock', label: 'Остаток, шт', fmt: 'int', good: 'up', total: 'last' },
  { block: 'Трафик и позиции', tone: 'traffic' },
  { key: 'position', label: 'Позиция в поиске', fmt: 'pos', good: 'down', editable: true, total: 'avg', onlyAll: true },
  { key: 'views', label: 'Показы', fmt: 'int', good: 'up', editable: true },
  { key: 'pdpViews', label: 'Клики (переходы на карточку)', adsLabel: 'Клики', fmt: 'int', good: 'up', editable: true },
  { key: 'cart', label: 'Корзины', fmt: 'int', good: 'up', editable: true },
  { block: 'Конверсии', tone: 'conv' },
  { key: 'ctr', label: 'CTR (клик / показ)', fmt: 'pct', good: 'up' },
  { key: 'crToCart', label: 'CR в корзину', fmt: 'pct', good: 'up' },
  { key: 'crToOrder', label: 'CR в заказ', fmt: 'pct', good: 'up' },
  { block: 'Расход и ДРР', tone: 'spend' },
  { key: 'avgCpc', label: 'Ср. цена клика, ₽', fmt: 'money2', good: 'down', editable: true },
  ...STRAT_PARTS.map(p => ({ key: 'avgCpc' + p.k, label: p.t, fmt: 'money2', good: 'down', sub: true, ratio: ['spend' + p.k, 'clicks' + p.k], clicks: 'clicks' + p.k, spendKey: 'spend' + p.k, hideEmpty: true,
    hint: p.k === 'Cir' ? 'Целевой расход: Ozon сам держит ставку так, чтобы ДРР кампании был около заданного. Цель ДРР — в списке кампаний артикула' : undefined })),
  { key: 'spend', label: 'Расход общий, ₽', fmt: 'money0', good: 'up', editable: true },
  { key:'spendOther',label:'оплата за показы / прочее',fmt:'money0',good:'up',sub:true,onlyWhenNonZero:true },
  { key: 'spendCpc', label: 'оплата за клик', fmt: 'money0', good: 'up', sub: true },
  ...STRAT_PARTS.map(p => ({ key: 'spend' + p.k, label: p.t, fmt: 'money0', good: 'up', sub: 2, clicks: 'clicks' + p.k, hideEmpty: true })),
  { key: 'spendCpo', label: 'оплата за заказ', fmt: 'money0', good: 'up', sub: true, hint: 'Оплата за заказ стоит в дне заказа — так видно эффективность дня. Ozon списывает её позже, в день выкупа: в P&L и финансах эти суммы в других днях' },
  { key: 'drr', label: 'ДРР', fmt: 'pct', good: 'down', hint: 'Расход / сумма заказов (без учёта выкупа)' },
  { key: 'drrB', label: 'ДРР с учётом выкупа', fmt: 'pct', good: 'down', sub: true, hint: 'Расход / (сумма заказов × % выкупа артикула) — сколько реклама будет стоить с каждой продажи. Так же считается ДРР в «Цены и маржа» и калькуляторе' },
  { block: 'Прогноз', tone: 'rev' },
  { key: 'payoutPerBuyoutF', label: 'Прогнозируемое поступление на счёт с 1 выкупа, ₽', fmt: 'money', good: 'up', hint: 'Ожидаемое перечисление после удержаний площадки и рекламы, до налога и себестоимости, / ожидаемое число выкупов' },
  { key: 'profitF', label: 'Прогнозируемая прибыль после рекламы, ₽', fmt: 'money0', good: 'up', hint: 'С заказов дня: ожидаемая выручка (с % выкупа) минус комиссия, логистика, эквайринг, хранение, себестоимость, налог и реклама — как в «Юнит-экономике». Самовыкупы в заказы не входят, но их комиссия, эквайринг, налог и сервисный сбор 20 ₽ за FBS-отправление вычитаются как расход (логистики у самовыкупа нет)' },
  { key: 'marginF', label: 'Прогнозируемая маржинальность, %', fmt: 'pct', good: 'up', hint: 'Прогнозируемая чистая прибыль / ожидаемая выручка × 100%' },
  { key: 'roiF', label: 'Прогнозируемый ROI, %', fmt: 'pct', good: 'up', hint: ROI_HINT },
];

function rowTotal(row, byDate, dates, totals) {
  if (row.ratio) {
    const [num, den] = row.ratio;
    const n = dates.reduce((acc, d) => acc + (byDate[d]?.[num] || 0), 0);
    const dd = dates.reduce((acc, d) => acc + (byDate[d]?.[den] || 0), 0);
    return dd > 0 ? n / dd : null;
  }
  if (row.total === 'last') {
    for (let i = dates.length - 1; i >= 0; i--) { const v = byDate[dates[i]]?.[row.key]; if (v !== null && v !== undefined) return v; }
    return null;
  }
  if (row.total === 'avg') {
    const vs = dates.map(d => byDate[d]?.[row.key]).filter(v => v !== null && v !== undefined);
    return vs.length ? vs.reduce((s, v) => s + v, 0) / vs.length : null;
  }
  return totals[row.key];
}

function EditCell({ value, fmt, bg, manual, onSave, dayClass = '' }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  if (editing) {
    return (
      <td className={dayClass} style={{ backgroundColor: bg }}>
        <input autoFocus type="number" min="0" value={draft} onChange={e => setDraft(e.target.value)}
          onBlur={() => { setEditing(false); if (draft !== String(value ?? '')) onSave(draft.trim() === '' ? null : draft.trim()); }}
          onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') setEditing(false); }} />
      </td>
    );
  }
  return (
    <td className={`edit ${dayClass}`} style={{ backgroundColor: bg }} title={manual ? 'Введено вручную — заменится данными Ozon, когда они появятся' : 'Нажмите, чтобы ввести вручную'}
      onClick={() => { setDraft(value !== null && value !== undefined ? String(value) : ''); setEditing(true); }}>
      {fmtBy(value, fmt)}{manual && <span className="mdot" />}
    </td>
  );
}

export function DaysTable({ dates, model, mode, editable, onManualSave, hideKeys, showPrices = false, testPeriod, showAdPosition = false }) {
  const ref = useRef(null);
  const [openSub, setOpenSub] = useState(false);
  const [expanded, setExpanded] = useState({});
  const today = dayjs().format('YYYY-MM-DD');
  useEffect(() => { if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth; }, [dates.length]);
  const availableRows = DAY_ROWS.filter(r => !r.prices || showPrices).filter(r => r.block || (!(mode === 'ads' && r.onlyAll && !(showAdPosition && r.key === 'position')) && !(hideKeys && hideKeys.includes(r.key))
    // Строки стратегий — только если у товара за период был такой расход.
    && !(r.onlyWhenNonZero && !dates.some(d => (model.byDate[d]?.[r.key] || 0) > 0))
    && !(r.hideEmpty && !dates.some(d => (model.byDate[d]?.[r.spendKey || r.key] || 0) > 0))
    // Самовыкупы — под «+» у строки заказов, чтобы не перегружать таблицу.
    && !(r.toggleOf && !openSub)));
  // Вложенность определяется теми же уровнями, что и отступы строк.
  // У каждого родителя свой переключатель; все детали изначально закрыты.
  const parents = new Map(), ancestors = [], annotated = [];
  for (const row of availableRows) {
    if (row.block) { ancestors.length = 0; annotated.push({ row, parents: [] }); continue; }
    const level = Number(row.sub) || 0;
    while (ancestors.length && ancestors.at(-1).level >= level) ancestors.pop();
    const chain = ancestors.map(x => x.key);
    if (chain.length && !row.toggleOf) parents.set(chain.at(-1), true);
    annotated.push({ row, parents: row.toggleOf ? [] : chain });
    ancestors.push({ key: row.key, level });
  }
  const rows = annotated.filter(x => x.parents.every(k => expanded[k])).map(x => x.row);
  const selfN = dates.reduce((s, d) => s + (model.byDate[d]?.selfQ || 0), 0);
  return (
    <div className="a-days" ref={ref}>
      <table className="a-dt">
        <thead>
          <tr>
            <th className="lbl">Метрика</th>
            <th className="tot">Итого</th>
            {dates.map(d => <th key={d} className={`${d === today ? 'today' : ''} ${testDay(d, testPeriod)}`} title={testDay(d, testPeriod) ? testPeriod.title : undefined}>{d.slice(8)}.{d.slice(5, 7)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ri) => {
            if (row.block) return <tr key={'b' + ri} className={`blk tone-${row.tone}`}><td colSpan={dates.length + 2}><span className="blk-l">{row.block}</span></td></tr>;
            const vals = dates.map(d => model.byDate[d]?.[row.key]);
            const nums = vals.filter(v => v !== null && v !== undefined && Number.isFinite(v));
            const min = nums.length ? Math.min(...nums) : 0, max = nums.length ? Math.max(...nums) : 0;
            const label = mode === 'ads' && row.adsLabel ? row.adsLabel : row.label;
            return (
              <tr key={row.key} className={row.sub ? `sub${row.sub === 2 ? ' sub2' : ''}` : ''}>
                <td className="lbl" title={row.hint || undefined} style={row.hint ? { textDecoration: 'underline dotted var(--a-line2)', textUnderlineOffset: 3 } : undefined}>{parents.has(row.key) ? <button type="button" className="a-day-expand" aria-expanded={!!expanded[row.key]} onClick={() => setExpanded(v => ({ ...v, [row.key]: !v[row.key] }))}><span aria-hidden="true">{expanded[row.key] ? '▾' : '▸'}</span> {label}</button> : <>{row.sub === 2 ? '· ' : row.sub ? '— ' : ''}{label}</>}
                  {row.key === 'orders' && selfN > 0 && <button type="button" className="a-subtg" onClick={e => { e.stopPropagation(); setOpenSub(v => !v); }} title="Самовыкупы: из заказов убраны">{openSub ? '−' : '+'} сам. {fmtInt(selfN)}</button>}</td>
                <td className="tot">{row.key === 'sellerPrice' && dates.some(d => model.byDate[d]?.sellerFromOrders) ? '≈ ' : ''}{fmtBy(rowTotal(row, model.byDate, dates, model.totals), row.fmt)}</td>
                {vals.map((v, i) => {
                  const d = dates[i];
                  const dayClass = testDay(d, testPeriod);
                  const bg = row.key === 'sppPct' ? sppHeatColor(v, min, max) : row.key === 'sellerPrice' ? heatColor(v, min, max, 'up') : row.key === 'clientPrice' ? heatColor(v, min, max, 'down') : row.prices ? priceHeatColor(v, min, max) : heatColor(v, min, max, row.good);
                  if ((row.key === 'drr' || row.key === 'drrB') && (v === null || v === undefined)) {
                    const spent = model.byDate[d]?.spend > 0;
                    return <td key={d} className={dayClass} style={{ color: 'var(--a-ink3)' }} title={spent ? 'Был расход, заказов не было' : ''}>{spent ? '×' : '—'}</td>;
                  }
                  if (editable && row.editable && onManualSave) {
                    return <EditCell key={d} value={v} fmt={row.fmt} bg={bg} dayClass={dayClass} manual={!!model.byDate[d]?.manual?.[row.key]}
                      onSave={val => onManualSave(d, row.key, val)} />;
                  }
                  const und = row.key === 'spendCpo' ? (model.byDate[d]?.spendCpoUndated || 0) : 0;
                  if (und > 0) {
                    return (
                      <td key={d} className={dayClass} style={{ backgroundColor: bg, position: 'relative' }}
                        title={`${fmtInt(und)} ₽ из ${fmtInt(v)} ₽: дата заказа не определилась — учтено по дню списания (выкупа). Как только дата найдётся, расход сам переедет на день заказа, без задвоения.`}>
                        {fmtBy(v, row.fmt)}<span className="a-undated">!</span>
                      </td>
                    );
                  }
                  const cl = row.clicks ? model.byDate[d]?.[row.clicks] : null;
                  if (row.key === 'sellerPrice' && model.byDate[d]?.sellerFromOrders) {
                    return <td key={d} className={dayClass} style={{ backgroundColor: bg }} title="Использована цена из отправлений Ozon за день сбоя.">≈ {fmtBy(v, row.fmt)}</td>;
                  }
                  return <td key={d} className={dayClass} style={{ backgroundColor: bg }} title={cl ? `${fmtInt(cl)} клик. · ${fmtInt(model.byDate[d]?.[row.spendKey || row.key] || 0)} ₽` : undefined}>{fmtBy(v, row.fmt)}</td>;
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── Журнал изменений ──────────────────────────────────────────────────────
// Подсветка: пополнение остатка и включение РК / оплаты за заказ — зелёным,
// выключение — красным.
const EV_TONE = { restock: 'ev-good', camp_on: 'ev-good', cpo_on: 'ev-good', camp_off: 'ev-bad', cpo_off: 'ev-bad', stock_in: 'ev-good', stock_out: 'ev-bad', stock: 'ev-bad', price_up: 'ev-price', price_down: 'ev-price', price: 'ev-price' };
function Journal({ events, offerId, onAdd, onDelete }) {
  const readOnly = useReadOnly();
  const canWrite = !readOnly || !!offerId;
  const [text, setText] = useState('');
  const [date, setDate] = useState(dayjs().format('YYYY-MM-DD'));
  const [saving, setSaving] = useState(false);
  async function submit(e) {
    e.preventDefault();
    if (!text.trim()) return;
    setSaving(true);
    try { if (await onAdd(offerId, date, text.trim()) !== false) setText(''); } finally { setSaving(false); }
  }
  return (
    <div>
      <div className="a-journal">
        {events.length === 0 && <div className="a-hint">{readOnly ? 'За выбранный период записей нет.' : 'Пока нет записей. Добавьте заметку: «снизил ставку до 20 ₽», «сменил главное фото»…'}</div>}
        {events.map(e => (
          <div key={e.id} className={`a-ev ${EV_TONE[e.kind] || ''}`}>
            <span className="dt">{e.date.slice(8)}.{e.date.slice(5, 7)}</span>
            <span>{e.auto && <span className="auto">{e.price ? 'цена' : 'авто'}</span>}{e.kind === 'price_up' ? '↑ ' : e.kind === 'price_down' ? '↓ ' : ''}{e.text}</span>
            {!e.auto && <button type="button" className="a-rm" title="Удалить заметку" onClick={() => onDelete(e.id)}>×</button>}
          </div>
        ))}
      </div>
      {canWrite && <form className="a-addnote" onSubmit={submit}>
        <input className="a-input n" type="date" value={date} onChange={e => setDate(e.target.value)} style={{ flex: '0 0 auto', minWidth: 0 }} />
        <input className="a-input" value={text} onChange={e => setText(e.target.value)} placeholder="Что сделали: снизил ставку, сменил фото…" />
        <button type="submit" className="a-btn" disabled={saving || !text.trim()}>Добавить</button>
      </form>}
      {readOnly && !offerId && <div className="a-hint">Откройте товар, чтобы добавить заметку.</div>}
      <div className="a-hint" style={{ marginTop: 8 }}>Изменения ставок (за клик и за заказ), включение/выключение РК и оплаты за заказ, пополнения остатка появляются здесь сами с пометкой «авто» — кто бы их ни менял: вы в кабинете Ozon или автостратегия. Сюда же попадают смена бюджета РК, «остаток закончился» и «снова в наличии». «Цена» — изменения цены клиента: из «Журнала цен» и по цене на сайте (сдвиг от 1,5%, который держится); колебания репрайсера и скидки Ozon (когда меняется только цена реализации) не показываются.</div>
    </div>
  );
}

function AdLive({ article }) {
  const { campaigns, cpo } = article;
  const cpcOn = campaigns.some(c => !isCpoCampaign(c) && isRunningCampaign(c));
  const cpoOn = isCpoActive(cpo, campaigns);
  const adsOn = cpcOn || cpoOn;
  const label = adsOn
    ? `Реклама работает: ${[cpcOn ? 'оплата за клик' : '', cpoOn ? 'оплата за заказ' : ''].filter(Boolean).join(' + ')}`
    : 'Реклама выключена: нет запущенных РК с оплатой за клик и выключена оплата за заказ';
  return <span className={`a-live ${adsOn ? 'on' : 'off'}`} role="img" aria-label={label} title={label} />;
}

// «Работает»: какие виды рекламы запущены у товара — по стратегиям и зонам, плюс ОЗЗ.
const KIND_ORDER = ['поиск', 'п+р', 'ср. клик', 'ЦР', 'АС', 'ТОП'];
function AdKinds({ cpcAll, cpo, cpoOn }) {
  const by = new Map();
  for (const c of cpcAll) {
    const st = stratOf(c), k = st.s;
    const x = by.get(k) || { k, t: st.t, on: [], off: [], target: null };
    (c.state === 'CAMPAIGN_STATE_RUNNING' ? x.on : x.off).push(c);
    if (c.targetDrr && c.state === 'CAMPAIGN_STATE_RUNNING') x.target = c.targetDrr;
    by.set(k, x);
  }
  const list = [...by.values()].sort((a, b) => (b.on.length > 0) - (a.on.length > 0) || (KIND_ORDER.indexOf(a.k) + 99) % 99 - (KIND_ORDER.indexOf(b.k) + 99) % 99);
  const chips = list.filter(x => x.on.length).map(x => (
    <span key={x.k} className="a-kind on" title={`${x.t}: запущено ${x.on.length}${x.off.length ? `, выключено ${x.off.length}` : ''}\n${x.on.map(c => `• ${c.title || c.campaignId}`).join('\n')}`}>
      {x.k}{x.target ? ` ${String(x.target).replace('.', ',')}%` : ''}</span>));
  if (cpoOn) chips.push(<span key="cpo" className="a-kind on cpo" title={cpo ? cpoText(cpo) : 'Оплата за заказ'}>ОЗЗ{cpo && cpo.bidPct !== null && cpo.bidPct !== undefined ? ` ${String(cpo.bidPct).replace('.', ',')}%` : ''}</span>);
  const offKinds = list.filter(x => !x.on.length);
  if (!chips.length) return <span className="tag off" title={offKinds.length ? `Выключены: ${offKinds.map(x => x.t).join(', ')}` : 'Нет рекламных кампаний'}>выкл</span>;
  return <span className="a-kinds">{chips}</span>;
}

// Кабинет страницы — для сохранения цели ДРР из списка кампаний.
const CAB_CTX = { cabinet: null };
function TargetInput({ c }) {
  const readOnly = useReadOnly();
  const [v, setV] = useState(c.targetDrr ? String(c.targetDrr).replace('.', ',') : '');
  const [st, setSt] = useState('');
  const save = () => {
    const cur = c.targetDrr ? String(c.targetDrr).replace('.', ',') : '';
    if (v.trim() === cur) return;
    setSt('…');
    saveCampaignTarget(CAB_CTX.cabinet, c.campaignId, v.trim() || null)
      .then(() => { c.targetDrr = v.trim() ? Number(v.replace(',', '.')) : null; setSt('✓'); })
      .catch(() => setSt('ошибка'));
  };
  return (
    <span className="a-target" title="Цель ДРР, которую вы поставили в стратегии «Целевой расход» в кабинете Ozon (Ozon её в API не отдаёт)">
      цель ДРР {readOnly ? (c.targetDrr || '—') : <input value={v} onChange={e => setV(e.target.value)} onBlur={save} onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }} placeholder="—" />}% {st}
    </span>
  );
}
function CampaignsTable({ campaigns }) {
  const sorted = [...campaigns].sort((a, b) => b.totalSpend - a.totalSpend);
  return (
    <div style={{ maxHeight: 260, overflowY: 'auto' }}>
      <table className="a-campaigns">
        <thead><tr><th>Кампания</th><th>Статус</th><th>Оплата</th><th>Цена клика</th><th>Расход, ₽</th><th title="Расход РК / выручка заказов, которые Ozon отнёс к этой РК">ДРР РК</th></tr></thead>
        <tbody>
          {sorted.map(c => (
            <tr key={c.campaignId}>
              <td>{c.title || c.campaignId}{c.splitAcross > 1 && <span className="a-approx" title={`Расход поделён поровну на ${c.splitAcross} артикула`}>÷{c.splitAcross}</span>}</td>
              <td><span className={`tag ${c.state === 'CAMPAIGN_STATE_RUNNING' ? 'on' : 'off'}`}>{c.state === 'CAMPAIGN_STATE_RUNNING' ? 'активна' : 'выкл.'}</span></td>
              <td>{c.platform === 'wb' && c.paymentType !== 'CPC' ? (c.paymentType === 'CPM' ? 'за показы' : 'не получена') : isCpoCampaign(c) ? 'за заказ' : <>за клик<small className="a-strat" style={{ display: 'block' }}>{stratOf(c).t}</small>{stratOf(c).k === 'TARGET_CIR' && <TargetInput c={c} />}</>}</td>
              <td className="n">{fmtMoney2(c.avgCpc)}</td>
              <td className="n">{fmtInt(c.totalSpend)}</td>
              <td className="n" title={c.targetDrr ? `Цель стратегии: ${String(c.targetDrr).replace('.', ',')}%` : undefined}
                style={c.targetDrr && c.adDrr !== null ? { color: c.adDrr > c.targetDrr * 1.15 ? 'var(--a-bad, #c0392b)' : 'var(--a-good, #1e8e5a)' } : undefined}>
                {c.adDrr === null || c.adDrr === undefined ? '—' : fmtPct(c.adDrr)}{c.targetDrr ? <small style={{ display: 'block', color: 'var(--a-ink3)' }}>цель {String(c.targetDrr).replace('.', ',')}%</small> : null}</td>
            </tr>
          ))}
          {!sorted.length && <tr><td colSpan={6} style={{ color: 'var(--a-ink3)' }}>Своих рекламных кампаний нет</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function AssociatedTable({ associated, dates }) {
  const [unit, setUnit] = useState('orders');
  if (!associated?.length) return null;
  const fmt = unit === 'revenue' ? 'money0' : 'int';
  return (
    <div className="a-box wide">
      <h4>Остальные артикулы склейки
        <span className="a-seg" style={{ fontWeight: 400 }}>
          <button type="button" className={unit === 'orders' ? 'on' : ''} onClick={() => setUnit('orders')}>Шт</button>
          <button type="button" className={unit === 'revenue' ? 'on' : ''} onClick={() => setUnit('revenue')}>₽</button>
        </span>
      </h4>
      <div className="a-days">
        <table className="a-dt">
          <thead><tr><th className="lbl">Артикул</th><th className="tot">Итого</th>{dates.map(d => <th key={d}>{d.slice(8)}.{d.slice(5, 7)}</th>)}</tr></thead>
          <tbody>
            {associated.map(a => (
              <tr key={a.offerId}>
                <td className="lbl" title={a.productName || ''}>{a.offerId} <span style={{ color: 'var(--a-ink3)', fontSize: 11 }}>{shortModel(a.productName)}</span></td>
                <td className="tot">{fmtBy(a.totals[unit], fmt)}</td>
                {dates.map(d => <td key={d}>{fmtBy(a.byDate[d]?.[unit], fmt)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Раскрытая строка артикула (или группы целиком) ───────────────────────
function Detail({ cabinet, unitCoefficients, taxPct, articles, dates, mode, events, isAggregate, onManualSave, onAddNote, onDeleteNote, groups, currentGroupId, onAssignGroup, tip, showAssoc, associated, activeGroupId, trafficLight = true }) {
  const readOnly = useReadOnly();
  const [editMode, setEditMode] = useState(false);
  const [showCampaigns, setShowCampaigns] = useState(false);
  const model = useMemo(() => buildModel(articles, dates, mode), [articles, dates, mode, UNIT_CTX.k, UNIT_CTX.tax]); // eslint-disable-line react-hooks/exhaustive-deps
  const a = articles[0];
  const offerId = isAggregate ? null : a?.offerId;
  const [marked, setMarked] = useState(true);
  const [hypothesis, setHypothesis] = useState(null);
  const testPeriod = marked && hypothesis && offerId ? {
    ...hypothesis,
    end: hypothesis.end || hypothesis.plannedEnd || new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' }),
    closedEnd: Boolean(hypothesis.end || hypothesis.plannedEnd),
  } : null;
  const compareHypothesis = useCallback(async (row, end) => {
    const days = dayjs(end).diff(row.start, 'day') + 1;
    if (days < 1 || days > 93) return null;
    if (['profitF', 'payoutPerBuyoutF'].includes(row.goal) && !unitCoefficients?.has(offerId)) return null;
    const previousEnd = dayjs(row.start).subtract(1, 'day').format('YYYY-MM-DD');
    const previousStart = dayjs(row.start).subtract(days, 'day').format('YYYY-MM-DD');
    const load = async (dateFrom, dateTo) => {
      const response = await getAdsStats(cabinet, { dateFrom, dateTo });
      const period = response.data.data;
      const article = period.articles.find(item => item.offerId === offerId);
      if (!article || period.dates.length !== days || period.dates[0] !== dateFrom || period.dates.at(-1) !== dateTo
        || period.dates.some(date => !article.byDate?.[date])) return null;
      const units = { k: unitCoefficients, tax: taxPct };
      const { totals } = buildModel([article], period.dates, row.mode, false, units);
      if (![totals.views, totals.pdpViews, totals.orders, totals.spend].some(v => v > 0)) return null;
      if (row.goal === 'profitF' && totals.missingCostF !== 0) return null;
      return { value: totals[row.goal], orderFromCart: totals.cart != null };
    };
    const [before, during] = await Promise.all([load(previousStart, previousEnd), load(row.start, end)]);
    if (!Number.isFinite(before?.value) || !Number.isFinite(during?.value)
      || (row.goal === 'crToOrder' && before.orderFromCart !== during.orderFromCart)) return null;
    return { before: before.value, during: during.value };
  }, [cabinet, offerId, unitCoefficients, taxPct]);
  const campaigns = useMemo(() => articles.flatMap(x => x.campaigns), [articles]);
  const offerSet = new Set(articles.map(x => x.offerId));
  const myEvents = useMemo(() => {
    const list = events.filter(e => isAggregate ? (!e.offerId || offerSet.has(e.offerId)) : e.offerId === offerId);
    if (!isAggregate) return list;
    // В общей аналитике изменения цены по артикулам сворачиваем в одну строку на день.
    const byDay = new Map(), stockDay = new Map(), rest = [];
    for (const e of list) {
      if (e.kind === 'stock_out' || e.kind === 'stock_in') {
        const v = stockDay.get(e.date) || { out: 0, inn: 0 };
        if (e.kind === 'stock_out') v.out++; else v.inn++;
        stockDay.set(e.date, v); continue;
      }
      if (!e.price) { rest.push(e); continue; }
      const v = byDay.get(e.date) || { up: 0, down: 0 };
      if (e.kind === 'price_up') v.up++; else v.down++;
      byDay.set(e.date, v);
    }
    for (const [d, v] of byDay) {
      const n = v.up + v.down;
      rest.push({ id: `pa:${d}`, date: d, kind: 'price', auto: true, price: true,
        text: `Цена клиента изменена у ${n} арт.${v.up ? ` · подняли ${v.up}` : ''}${v.down ? ` · снизили ${v.down}` : ''}` });
    }
    for (const [d, v] of stockDay) {
      rest.push({ id: `sa:${d}`, date: d, kind: v.out ? 'stock' : 'stock_in', auto: true,
        text: [v.out ? `Остаток закончился у ${v.out} арт.` : '', v.inn ? `снова в наличии у ${v.inn} арт.` : ''].filter(Boolean).join(' · ') });
    }
    return rest.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  }, [events, isAggregate, offerId, articles]); // eslint-disable-line react-hooks/exhaustive-deps
  const t = model.totals;
  const sumT = k => articles.reduce((s, x) => s + (x.totals[k] || 0), 0);
  const adDrr = sumT('adRevenue') > 0 ? sumT('spend') / sumT('adRevenue') * 100 : null;
  const adCtr = sumT('adViews') > 0 ? sumT('clicks') / sumT('adViews') * 100 : null;
  const assocList = associated || [];
  const assocOrders = assocList.reduce((s, x) => s + (x.totals.orders || 0), 0);
  const assocRevenue = assocList.reduce((s, x) => s + (x.totals.revenue || 0), 0);
  const perDay = dates.length ? t.orders / dates.length : null;
  const P = model.prev;
  const n1 = v => v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(v < 10 ? 1 : 0).replace('.', ',');
  const nDays = dates.length || 1;
  const stockNow = model.stockNow;
  const stockDays = !isAggregate ? a?.stockDays : (perDay > 0 && stockNow !== null ? stockNow / perDay : null);
  const selfN = sumT('selfQ');
  const margin = t.expRev > 0 && t.profitF !== undefined ? t.profitF / t.expRev * 100 : null;
  const cpcAll = campaigns.filter(c => !isCpoCampaign(c));
  return (
    <div className="a-dwrap a-dwrap2">
      <div className="a-dhead">
        {!isAggregate
          ? <><b className="a-dh-id">{isWbCabinet(cabinet) ? <WbArticle article={offerId} sku={a?.sku} /> : offerId}</b><span className="a-dh-nm">{a?.productName}</span></>
          : <><b className="a-dh-id">{articles.length} арт.</b><span className="a-dh-nm">итого по списку</span></>}
        {!isAggregate && <AdKinds cpcAll={cpcAll} cpo={a?.cpo} cpoOn={isCpoActive(a?.cpo, campaigns)} />}
        {!isAggregate && a?.cpo && !a.cpo.enabled && <span className="tag off" title={cpoText(a.cpo)}>ОЗЗ выкл</span>}
        {mode === 'ads' && <span className="tag off">только реклама</span>}
        {!isAggregate && offerId && groups && (
          <span className="a-dh-grp">
            <select className="a-sel" value={currentGroupId || ''} onChange={e => onAssignGroup(offerId, e.target.value || null)} title="Группа">
              <option value="">Без группы</option>
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
            {currentGroupId && (!activeGroupId || currentGroupId === activeGroupId) && (
              <button type="button" className="a-btn" onClick={() => onAssignGroup(offerId, null)}>Убрать из группы</button>
            )}
          </span>
        )}
      </div>
      <div className="a-dkpis">
        <div className="a-dk"><div className="l">Заказы, шт</div>
          <div className="v">{fmtInt(t.orders)} <Delta value={P ? changePct(t.orders, P.orders) : null} /></div>
          <div className="s">в день в среднем <b>{n1(perDay)}</b>
            {selfN > 0 && <><br />самовыкупов <b>{fmtInt(selfN)}</b> (не учтены)</>}
            {showAssoc && <><br />+ склейка <b>{fmtInt(assocOrders)}</b> → <b>{fmtInt(t.orders + assocOrders)}</b></>}</div></div>
        <div className="a-dk"><div className="l">Заказано, ₽</div>
          <div className="v">{fmtInt(t.revenue)} <Delta value={P ? changePct(t.revenue, P.revenue) : null} /></div>
          <div className="s">средний чек <b>{t.orders > 0 ? `${fmtInt(t.revenue / t.orders)} ₽` : '—'}</b><br />в день <b>{fmtInt(t.revenue / nDays)} ₽</b>
            {showAssoc && <><br />+ склейка <b>{fmtInt(assocRevenue)} ₽</b></>}</div></div>
        <div className="a-dk"><div className="l">Остаток</div>
          <div className="v">{stockNow === null ? '—' : `${fmtInt(stockNow)} шт`}</div>
          <div className="s">{stockDays !== null && stockDays !== undefined ? <>хватит на <b>≈{fmtInt(stockDays)} дн</b></> : perDay > 0 ? '' : 'заказов не было'}</div></div>
        <div className="a-dk"><div className="l">Расход на рекламу, ₽</div>
          <div className="v">{fmtInt(t.spend)} <Delta value={P ? changePct(t.spend, P.spend) : null} goodWhen="down" /></div>
          <div className="s">за клик <b>{fmtInt(t.spendCpc)}</b> · за заказ <b>{t.spendCpo ? fmtInt(t.spendCpo) : '—'}</b><br />в день <b>{fmtInt(t.spend / nDays)} ₽</b> · клик <b>{fmtMoney2(t.avgCpc)} ₽</b></div></div>
        <div className="a-dk"><div className="l">ДРР</div>
          <div className={`v drr-${drrClass(t.drr)}`}>{fmtPct(t.drr)} <Delta value={P && t.drr !== null && P.drr !== null ? t.drr - P.drr : null} unit="pp" goodWhen="down" /></div>
          <div className="s">с выкупом <b>{fmtPct(t.drrB)}</b><br />рекламный <b>{fmtPct(adDrr)}</b> · CTR рекл. <b>{fmtPct(adCtr)}</b></div></div>
        <div className="a-dk"><div className="l">Прогноз прибыли, ₽</div>
          <div className={`v ${t.profitF > 0 ? 'pos' : t.profitF < 0 ? 'neg' : ''}`}>{t.profitF === undefined || t.profitF === null ? '—' : `${t.profitF > 0 ? '+' : ''}${fmtInt(t.profitF)}`}</div>
          <div className="s">маржа <b>{fmtPct(margin)}</b><br />на заказ <b>{t.orders > 0 && t.profitF !== undefined ? `${fmtInt(t.profitF / t.orders)} ₽` : '—'}</b></div></div>
      </div>
      <ConversionStrip totals={t} prev={P} />
      <div className={offerId ? 'a-drow ah-journals' : 'ah-journal-only'}>
        {offerId && <AdHypotheses key={`${cabinet}:${offerId}`} cabinet={cabinet} offerId={offerId} mode={mode}
          compare={compareHypothesis} marked={marked} onMarked={setMarked} onSelection={setHypothesis} />}
        <div className="a-box">
          <h4>Журнал изменений</h4>
          <Journal events={myEvents} offerId={offerId} onAdd={onAddNote} onDelete={onDeleteNote} />
        </div>
      </div>
      <div className="a-box wide">
        <h4>По дням
          <span className="a-hint">свежие дни справа · «×» — был расход, заказов не было</span>
          {!readOnly && !isAggregate && mode === 'all' && (
            <button type="button" className="a-toggle" style={{ marginLeft: 'auto' }} onClick={() => setEditMode(v => !v)}>
              <span className={`a-sw ${editMode ? 'on' : ''}`} />Режим правки
            </button>
          )}
        </h4>
        <DaysTable showPrices showAdPosition={isWbCabinet(cabinet)} testPeriod={testPeriod} dates={dates} model={model} mode={mode} editable={editMode && !isAggregate && mode === 'all'}
          onManualSave={!readOnly && offerId ? (d, k, v) => onManualSave(offerId, d, k, v) : null} />
      </div>
      <div className="a-box wide">
        <h4>Динамика по дням
          <span className="a-legend"><span><i style={{ background: 'var(--a-accent)', borderRadius: '50%' }} />запись журнала</span></span>
        </h4>
        <DualChart testPeriod={testPeriod} dates={dates} byDate={model.byDate} events={myEvents} tip={tip} mode={mode} trafficLight={trafficLight} />
      </div>
      <div className="a-box wide">
        <h4 style={{ cursor: 'pointer', marginBottom: showCampaigns ? 10 : 0 }} onClick={() => setShowCampaigns(v => !v)}>
          <span className="a-chev" style={{ transform: showCampaigns ? 'rotate(90deg)' : 'none' }}>▶</span>Кампании ({campaigns.length})
          <span className="a-hint">запущено {campaigns.filter(c => c.state === 'CAMPAIGN_STATE_RUNNING').length} · нажмите, чтобы {showCampaigns ? 'свернуть' : 'развернуть'}</span>
        </h4>
        {showCampaigns && <CampaignsTable campaigns={campaigns} />}
      </div>
      {showAssoc && <AssociatedTable associated={assocList} dates={dates} />}
    </div>
  );
}

// Воронка ступенями: полосы в логарифмической шкале, между ступенями — конверсия и её изменение.
function ConversionStrip({ totals, prev }) {
  return <div className="a-box ah-conversions" aria-label="Конверсии за период">
    {[['ctr', 'CTR'], ['crToCart', 'CR в корзину'], ['crToOrder', 'CR в заказ']].map(([key, label]) => (
      <div key={key} title={key === 'crToOrder' && totals.cart == null ? 'Заказы из переходов. Данные о корзинах недоступны.' : undefined}>
        <span>{label}</span>
        <b>{fmtPct(totals[key])}</b>
        {Number.isFinite(totals[key]) && Number.isFinite(prev?.[key]) && <Delta value={totals[key] - prev[key]} unit="pp" />}
      </div>
    ))}
  </div>;
}

// ── Матрица «артикулы × дни» с выбором метрики ───────────────────────────
const MATRIX_METRICS = [
  { key: 'orders', label: 'Заказы, шт', fmt: 'int', good: 'up' },
  { key: 'revenue', label: 'Заказано, ₽', fmt: 'money', good: 'up' },
  { key: 'spend', label: 'Расход, ₽', fmt: 'money0', good: 'up' },
  { key: 'drr', label: 'ДРР', fmt: 'pct', good: 'down' },
  { key: 'views', label: 'Показы', fmt: 'int', good: 'up' },
  { key: 'pdpViews', label: 'Переходы', fmt: 'int', good: 'up' },
  { key: 'cart', label: 'Корзины', fmt: 'int', good: 'up' },
  { key: 'ctr', label: 'CTR', fmt: 'pct', good: 'up' },
  { key: 'crToOrder', label: 'CR в заказ', fmt: 'pct', good: 'up' },
  { key: 'position', label: 'Ср. позиция', fmt: 'pos', good: 'down', total: 'avg' },
  { key: 'stock', label: 'Остаток', fmt: 'int', good: 'up' },
  { key: 'sppPct', label: 'СПП, %', fmt: 'pct', good: 'up', total: 'avg' },
];
function Matrix({ rows, dates, mode, cabinet, scopeLabel, scopeActive, controls }) {
  const [metric, setMetric] = useState('orders');
  const [view,setView]=useState('articles');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState('');
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth; }, [dates.length, rows.length]);
  const cfg = MATRIX_METRICS.find(m => m.key === metric);
  const metricLabel = item => isWbCabinet(cabinet) && mode === 'ads' && item.key === 'pdpViews' ? 'Клики' : item.label;
  const models = useMemo(() => rows.map(a => ({ a, m: buildModel([a], dates, mode) })), [rows, dates, mode, UNIT_CTX.k, UNIT_CTX.tax]); // eslint-disable-line react-hooks/exhaustive-deps
  const all = useMemo(() => buildModel(rows, dates, mode), [rows, dates, mode, UNIT_CTX.k, UNIT_CTX.tax]); // eslint-disable-line react-hooks/exhaustive-deps
  const vals = [];
  for (const { m } of models) for (const d of dates) { const v = m.byDate[d]?.[metric]; if (v !== null && v !== undefined && Number.isFinite(v)) vals.push(v); }
  const min = vals.length ? Math.min(...vals) : 0, max = vals.length ? Math.max(...vals) : 0;
  const completedValues=dates.filter(d=>d<dayjs().format('YYYY-MM-DD')).map(d=>all.byDate[d]?.[metric]).filter(Number.isFinite);
  const periodMean=completedValues.length?completedValues.reduce((s,v)=>s+v,0)/completedValues.length:null;
  const totalOf = m => metric === 'stock' ? m.stockNow : rowTotal(cfg, m.byDate, dates, m.totals);

  async function exportMatrix() {
    setExportBusy(true);
    setExportError('');
    try {
      const XLSX = await import('xlsx');
      const metricCell = value => {
        if (!Number.isFinite(value)) return null;
        if (cfg.fmt === 'pct') return { t: 'n', v: value / 100, z: '0.0%' };
        const format = cfg.fmt === 'pos' ? '0.0' : '#,##0';
        return { t: 'n', v: value, z: format };
      };
      const values = model => [
        metricCell(totalOf(model)),
        Number.isFinite(model.stockNow) ? model.stockNow : null,
        ...dates.map(date => metricCell(model.byDate[date]?.[metric])),
      ];
      const sheet = XLSX.utils.aoa_to_sheet([
        ['Метрика', metricLabel(cfg)],
        ['Выборка', scopeLabel],
        ['Артикул', 'Товар', 'Итого', 'Остаток', ...dates.map(date => dayjs(date).format('DD.MM.YYYY'))],
        ...models.map(({ a, m }) => [a.offerId, a.productName || '', ...values(m)]),
        ['Итого', '', ...values(all)],
      ]);
      sheet['!cols'] = [{ wch: 22 }, { wch: 38 }, ...Array.from({ length: dates.length + 2 }, () => ({ wch: 14 }))];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Артикулы по дням');
      XLSX.writeFile(workbook, `Реклама_артикулы_по_дням_${cabinet}_${dates[0]}_${dates.at(-1)}.xlsx`);
    } catch {
      setExportError('Не удалось скачать Excel. Попробуйте ещё раз.');
    } finally {
      setExportBusy(false);
    }
  }

  return (
    <div className="a-card" style={{ padding: 14 }}>
      <div className="a-bar" style={{ marginBottom: 10 }}>
        <b style={{ fontSize: 14 }}>{view==='rnp'?'Сводная рекламная РНП':'Артикулы по дням'}</b>
        {cabinet!=='licio'&&<span className="a-seg"><button type="button" className={view==='articles'?'on':''} onClick={()=>setView('articles')}>Артикулы</button><button type="button" className={view==='rnp'?'on':''} onClick={()=>setView('rnp')}>Сводная РНП</button></span>}
        <span className="a-hint"><span className={scopeActive?'a-scope':''}>{scopeLabel}</span> · {rows.length} арт.</span>
        {controls}
        {view==='articles'&&<span className="a-seg">
          {MATRIX_METRICS.filter(m => !(mode === 'ads' && m.key === 'cart' && !isWbCabinet(cabinet))).map(m => (
            <button key={m.key} type="button" className={metric === m.key ? 'on' : ''} onClick={() => setMetric(m.key)}>{metricLabel(m)}</button>
          ))}
        </span>}
        {view === 'articles' && (
          <button type="button" className="a-btn" style={{ marginLeft: 'auto' }}
            onClick={exportMatrix} disabled={exportBusy || !rows.length || !dates.length}>
            {exportBusy ? 'Подготавливаем…' : 'Скачать Excel'}
          </button>
        )}
        {view === 'articles' && exportError && <span role="alert" className="a-hint">{exportError}</span>}
      </div>
      {!rows.length?<div className="a-empty">Под текущие фильтры ничего не подошло.</div>:view==='rnp'?<DaysTable showPrices showAdPosition={isWbCabinet(cabinet)} dates={dates} model={all} mode={mode} />:<React.Fragment>
      {metric === 'position' && <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: 'var(--a-ink3)', marginBottom: 8 }} title="Цветовая шкала постоянная и не зависит от периода, фильтров и крайних значений. Между ориентирами цвет меняется плавно.">
        <span>Цвет позиции:</span>
        {[[10, '1–10'], [30, '30'], [60, '60 и выше']].map(([v, label]) => <span key={v}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, marginRight: 4, background: positionHeatColor(v) }} />{label}</span>)}
      </div>}
      {metric === 'sppPct' && <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: 'var(--a-ink3)', marginBottom: 8 }}>
        <span>Цвет СПП — по строке артикула: зелёный — выше, красный — ниже; разница в 10 п.п. и больше — от красного до зелёного:</span>
        {[[0, 'ниже'], [5, ''], [10, 'выше']].map(([d, label], i) => <span key={i}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, marginRight: 4, background: sppHeatColor(d, 0, 10) }} />{label}</span>)}
      </div>}
      <div className="a-days" ref={ref}>
        <table className={`a-dt a-matrix a-matrix-with-status${cabinet === 'licio' ? '' : ' a-matrix-row-hover'}`}>
          <thead><tr><th className="a-ad-status" scope="col" aria-label="Статус рекламы" title="Статус рекламы" /><th className="lbl">Артикул</th><th className="tot">Итого</th><th className="stk">Остаток</th>{dates.map(d => <th key={d}>{d.slice(8)}.{d.slice(5, 7)}</th>)}</tr></thead>
          <tbody>
            {models.map(({ a, m }) => (
              <tr key={a.offerId}>
                <td className="a-ad-status"><AdLive article={a} /></td>
                <td className="lbl" title={a.productName || ''}>{isWbCabinet(cabinet) ? <WbArticle article={a.offerId} sku={a.sku} /> : a.offerId} <span style={{ color: 'var(--a-ink3)', fontSize: 11 }}>{shortModel(a.productName)}</span></td>
                <td className="tot">{fmtBy(totalOf(m), cfg.fmt)}</td>
                <td className="stk">{fmtInt(m.stockNow)}</td>
                {(() => { const [lo, hi] = metric === 'sppPct' ? rangeOf(dates.map(d => m.byDate[d]?.sppPct)) : [null, null]; return dates.map(d => {
                  const v = m.byDate[d]?.[metric];
                  return <td key={d} style={{ background: metric === 'position' ? positionHeatColor(v) : metric === 'sppPct' ? sppHeatColor(v, lo, hi) : heatColor(v, min, max, cfg.good) }}>{fmtBy(v, cfg.fmt)}</td>;
                }); })()}
              </tr>
            ))}
            <tr className="a-total-row">
              <td className="a-ad-status" />
              <td className="lbl" style={{ fontWeight: 600, color: 'var(--a-ink)' }}>Итого</td>
              <td className="tot">{fmtBy(totalOf(all), cfg.fmt)}</td>
              <td className="stk" style={{ fontWeight: 600 }}>{fmtInt(all.stockNow)}</td>
              {dates.map(d => <td key={d} style={{ fontWeight: 600, background: metric==='position'?positionHeatColor(all.byDate[d]?.[metric]):metric==='sppPct'?sppHeatColor(all.byDate[d]?.sppPct, ...rangeOf(dates.map(x => all.byDate[x]?.sppPct))):d<dayjs().format('YYYY-MM-DD')?resultTint(all.byDate[d]?.[metric],periodMean,cfg.good):undefined }}>{fmtBy(all.byDate[d]?.[metric], cfg.fmt)}</td>)}
            </tr>
          </tbody>
        </table>
      </div>
      </React.Fragment>}
    </div>
  );
}

// ── Строка статуса данных ────────────────────────────────────────────────
const STATUS_PARTS = [['perf', 'Расход'], ['clicks', 'Клики'], ['analytics', 'Заказы и воронка'], ['stocks', 'Остатки']];
function agoText(iso) {
  if (!iso) return 'ещё не было';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} ч назад` : `${Math.floor(h / 24)} дн назад`;
}
function Freshness({ status }) {
  if (!status) return null;
  const byJob = new Map(status.jobs.map(j => [j.job, j]));
  let worst = 'ok', oldest = null;
  const lines = STATUS_PARTS.map(([job, label]) => {
    const j = byJob.get(job) || {};
    // Красный — только если УСПЕШНОГО сбора давно нет (3 интервала). Разовые
    // таймауты между успешными запусками — норма, они видны в подсказке.
    const age = j.lastSuccessAt ? Date.now() - new Date(j.lastSuccessAt).getTime() : Infinity;
    const limit = Math.max(3 * (j.everyMin || 30), 90) * 60000;
    const st = age > limit * 2 ? 'bad' : age > limit ? 'warn' : 'ok';
    if (st === 'bad' || (st === 'warn' && worst === 'ok')) worst = st;
    if (j.lastSuccessAt && (!oldest || new Date(j.lastSuccessAt) < new Date(oldest))) oldest = j.lastSuccessAt;
    return `${label}: ${agoText(j.lastSuccessAt)}${j.lastError && j.lastErrorAt && j.lastErrorAt > (j.lastSuccessAt || '') ? ' (последняя попытка — ошибка, повторится сама)' : ''}`;
  });
  return (
    <span className="a-fresh" title={lines.join('\n')}>
      <span className={`a-dot ${worst === 'ok' ? '' : worst}`} />
      {status.running ? 'Идёт сбор…' : worst === 'bad' ? 'Данные давно не обновлялись' : `Обновлено ${agoText(oldest)}`}
    </span>
  );
}

// ── Поиск артикула для добавления в группу ───────────────────────────────
export function AddToGroup(props) { const readOnly=useReadOnly(); return readOnly && !props.allowScoped ? null : <AddToGroupForm {...props}/>; }
function AddToGroupForm({ catalog, exclude, onPick, disabled }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const ex = new Set(exclude);
  const s = q.trim().toLowerCase();
  const res = s ? catalog.filter(a => !ex.has(a.offerId) && (String(a.offerId || '').toLowerCase().includes(s) || (a.productName || '').toLowerCase().includes(s))).slice(0, 30) : [];
  const pick = offerId => { onPick(offerId); setQ(''); setOpen(false); };
  return (
    <div className="a-ac" style={{ marginLeft: 'auto' }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <input className="a-input" value={q} disabled={disabled} placeholder="+ Добавить артикул в группу…" style={{ minWidth: 260 }}
        onChange={e => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onKeyDown={event => {
          if (event.key === 'Escape') setOpen(false);
          if (event.key !== 'Enter' || !open) return;
          const match = res.find(a => a.offerId.toLowerCase() === s) || (res.length === 1 ? res[0] : null);
          if (match) { event.preventDefault(); pick(match.offerId); }
        }} />
      {open && s && (
        <div className="a-ac-list">
          {!res.length && <div className="a-ac-item" style={{ cursor: 'default' }}><span>Ничего не найдено</span></div>}
          {res.map(a => (
            <button key={a.offerId} type="button" className="a-ac-item a-ac-choice" onClick={() => pick(a.offerId)}>
              <b>{a.offerId}</b> <span>{(a.productName || '').slice(0, 60)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════
class AdsReportBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error('Ошибка таблицы рекламы', error);
    this.props.onReportError();
  }

  componentDidUpdate(previous) {
    if (this.state.failed && (previous.period !== this.props.period || previous.refresh !== this.props.refresh)) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="a-empty" role="alert">
      Не удалось показать отчёт за этот период. Выберите другие даты или{' '}
      <button type="button" className="a-btn" onClick={() => this.setState({ failed: false })}>Повторить</button>
    </div>;
  }
}

export default function AdsStats2({ cabinet }) {
  const readOnly = useReadOnly();
  const [dateFrom, setDateFrom] = useState(dayjs().subtract(29, 'day').format('YYYY-MM-DD'));
  const [dateTo, setDateTo] = useState(dayjs().format('YYYY-MM-DD'));
  const [collecting, setCollecting] = useState(false);
  const [reportLoading, setReportLoading] = useState(false);
  const [status, setStatus] = useState(null);
  const isWb = isWbCabinet(cabinet);
  const [mode, setMode] = useState(() => isWb ? 'ads' : 'all');
  const [search, setSearch] = useState('');
  const [selectedArticle, setSelectedArticle] = useState(false);
  const searchAllArticles = cabinet === 'defly';
  const editSearch = value => { setSearch(value); setSelectedArticle(false); };
  const selectArticle = value => { setSearch(value); setSelectedArticle(true); };
  const [artOpts, setArtOpts] = useState([]);
  const [refresh, setRefresh] = useState(0);
  const [collectError, setCollectError] = useState(false);
  const loadStatus = useCallback(() => getAdsDataStatus(cabinet).then(r => { setStatus(r.data.data); return r.data.data; }).catch(() => null), [cabinet]);
  useEffect(() => { loadStatus(); const t = setInterval(loadStatus, 60000); return () => clearInterval(t); }, [loadStatus]);

  const changePeriod = (from, to) => {
    setDateFrom(from);
    setDateTo(to);
  };

  async function handleRefresh() {
    if (readOnly) {
      loadStatus();
      setRefresh(v => v + 1);
      return;
    }
    setCollecting(true);
    setCollectError(false);
    try {
      await collectAds(cabinet, Math.min(90, Math.max(7, dayjs().diff(dayjs(dateFrom), 'day') + 1)));
      const started = Date.now();
      await new Promise(r => setTimeout(r, 4000));
      while (Date.now() - started < 6 * 60000) {
        const st = await loadStatus();
        if (st && !st.running) break;
        await new Promise(r => setTimeout(r, 5000));
      }
      setRefresh(v => v + 1);
    } catch { setCollectError(true); }
    finally { setCollecting(false); }
  }

  return <div className="mpui ads-page">
    <div className="page-sticky ads-page-header">
      <div className="a-top campaign-toolbar">
        <h1>Реклама</h1>
        <ArtSearch value={search} onChange={editSearch} onSelect={searchAllArticles ? selectArticle : undefined} selected={selectedArticle} placeholder="Артикул, модель или название РК" options={artOpts} style={{ width: 190, minWidth: 140 }} />
        <div className="ads-date-controls" role="group" aria-label="Период рекламы">
          <QuickPeriods from={dateFrom} to={dateTo} onChange={changePeriod} />
          <DateRangePicker from={dateFrom} to={dateTo} onChange={changePeriod} />
        </div>
        <span className="a-seg" title={isWb ? "Все заказы WB или показатели рекламных кампаний" : "Показы, переходы и заказы по всему товару или только от рекламы. Расход на рекламу одинаковый."}>
          <button type="button" className={mode === 'all' ? 'on' : ''} onClick={() => setMode('all')}>Общая воронка</button>
          <button type="button" className={mode === 'ads' ? 'on' : ''} onClick={() => setMode('ads')}>Рекламная воронка</button>
        </span>
        <div className="a-top-actions">
          <Freshness status={status} />
          <button type="button" className="a-btn" onClick={handleRefresh}
            title={readOnly ? 'Загрузить свежие данные отчёта за выбранный период' : undefined}
            disabled={collecting || (readOnly && reportLoading)}>
            {collecting ? 'Собираем…' : readOnly && reportLoading ? 'Загрузка…' : 'Обновить'}
          </button>
        </div>
      </div>
    </div>
    {isWb && mode === 'all' && <div className="a-hint" style={{ margin: '12px 20px 0' }}>
      Показы, клики и добавления в корзину с кампаний доступны в режиме «Рекламная статистика».
    </div>}
    {collectError && <div className="a-empty" role="alert">Не удалось запустить обновление рекламы.</div>}
    <AdsReportBoundary period={`${dateFrom}|${dateTo}`} refresh={refresh} onReportError={() => setReportLoading(false)}>
      <AdsReport cabinet={cabinet} dateFrom={dateFrom} dateTo={dateTo} mode={mode} search={search} searchAllArticles={searchAllArticles && !!search.trim()}
        selectedArticle={selectedArticle} onClearSearch={editSearch} refresh={refresh} setArtOpts={setArtOpts} setReportLoading={setReportLoading} />
    </AdsReportBoundary>
  </div>;
}

function AdsReport({ cabinet, dateFrom, dateTo, mode, search, searchAllArticles, selectedArticle, onClearSearch, refresh, setArtOpts, setReportLoading }) {
  const readOnly=useReadOnly();
  CAB_CTX.cabinet = cabinet;
  const [data, setData] = useState(null);
  // Юнит-экономика для прогнозной прибыли по артикулу (те же коэффициенты, что во вкладке «Юнит-экономика»).
  const [coefsData, setCoefsData] = useState(null);
  useEffect(() => { getFinanceCoefs(cabinet).then(r => setCoefsData(r.data.data)).catch(() => {}); }, [cabinet]);
  const coefArts = useMemo(() => (coefsData ? coefsData.articles.map(a => ({ o: a.o, parts: String(a.cat || '').split(' / ') })) : []), [coefsData]);
  const bs = useBuyerShare(cabinet, coefArts);
  const unitK = useMemo(() => {
    if (!coefsData || coefsData._metadataOnly) return null;
    const ks = unitCoefs(coefsData, coefArts, bs.shareOf);
    return new Map(coefArts.map((a, i) => [a.o, ks[i]]));
  }, [coefsData, coefArts, bs.shareOf]);
  // Прогноз чистой прибыли по заказам артикула за период (после рекламы, комиссии, логистики, себестоимости, налога).
  function profitOf(a) {
    const k = unitK && unitK.get(a.offerId);
    if (!k) return null;
    const t = a.totals || {};
    return unitProfit(k, { ordRub: (mode === 'ads' ? t.adRevenue : t.revenue) || 0, ordQty: (mode === 'ads' ? t.adOrders : t.orders) || 0, ads: t.spend || 0, selfRub: t.selfR || 0, selfFbs: t.selfFbs || 0 }, taxPct);
  }
  const [taxPct] = useTax(cabinet);
  UNIT_CTX.k = unitK; UNIT_CTX.tax = taxPct;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const assigningGroup = useRef(false);
  const [groupSaving, setGroupSaving] = useState(false);
  const [groupError, setGroupError] = useState('');
  const [groupsData, setGroupsData] = useState({ groups: [], members: {} });
  const [manualOrder, setManualOrder] = useState([]);
  const [groupOrder, setGroupOrder] = useState([]);
  const rowOrderKey = 'ads-row-order:' + cabinet, groupOrderKey = 'ads-group-order:' + cabinet;
  const [transit, setTransit] = useState({}); // «В пути», шт — ручной ввод
  const [catalog, setCatalog] = useState([]);
  const [clusters, setClusters] = useState([]);
  const [events, setEvents] = useState([]);
  const [selectedTab, setTab] = useState('all');
  const tab = searchAllArticles ? 'all' : selectedTab;
  const [sort, setSort] = useState({ key: 'spend', dir: -1 });
  const fctl = useTableCtl('ads-list'); // фильтры «от … до …» по колонкам
  const [onlyActive, setOnlyActive] = useState(false);
  const [open, setOpen] = useState(() => new Set());
  const [dragKey, setDragKey] = useState(null);
  const [overKey, setOverKey] = useState(null);
  const [dragTab, setDragTab] = useState(null);
  const [overTab, setOverTab] = useState(null);
  const [newGroup, setNewGroup] = useState(null);
  const [editGroup, setEditGroup] = useState(null);
  // Склейка (ассоциированные заказы по остальным артикулам склейки) —
  // нужна редко, поэтому включается переключателем и не грузит страницу.
  const [showAssoc, setShowAssoc] = useState(false);
  const tip = useTip();

  const load = useCallback(() => {
    setLoading(true);
    setReportLoading(true);
    setLoadError(false);
    const ok = latestOnly('ads:' + cabinet), okE = latestOnly('adsev:' + cabinet);
    getAdsStats(cabinet, { dateFrom, dateTo, compare: 1 })
      .then(ok(r => setData(r.data.data)))
      .catch(ok(() => setLoadError(true)))
      .finally(ok(() => { setLoading(false); setReportLoading(false); }));
    getAdsEvents(cabinet, dayjs(dateFrom).subtract(1, 'day').format('YYYY-MM-DD'), dateTo)
      .then(okE(r => setEvents(r.data.data || []))).catch(okE(() => setEvents([])));
  }, [cabinet, dateFrom, dateTo, setReportLoading]);
  useEffect(() => { load(); }, [load, refresh]);

  useEffect(() => {
    getAdsGroups(cabinet).then(r => setGroupsData(r.data.data || { groups: [], members: {} })).catch(() => {});
    const personal = readOnly && readPersonalOrder(rowOrderKey);
    if (personal) setManualOrder(personal);
    else getAdsOrder(cabinet).then(r => setManualOrder(r.data.data || [])).catch(() => {});
    setGroupOrder(readOnly ? readPersonalOrder(groupOrderKey) || [] : []);
    getAdsCatalog(cabinet).then(r => setCatalog(r.data.data || [])).catch(() => {});
    getSiblingClusters(cabinet).then(r => setClusters(r.data.data || [])).catch(() => {});
  }, [cabinet, readOnly, rowOrderKey, groupOrderKey]);

  useEffect(() => {
    let alive = true;
    const refresh = () => Promise.all([getAdsTransit(cabinet), getSewing(cabinet).catch(() => null)]).then(([r, sw]) => { if (alive) setTransit(withSewing(r.data.data || {}, sw?.data?.data?.items)); }).catch(console.error);
    refresh(); const timer = setInterval(refresh, 60000);
    window.addEventListener('mp-production-updated', refresh); window.addEventListener('focus', refresh);
    return () => { alive = false; clearInterval(timer); window.removeEventListener('mp-production-updated', refresh); window.removeEventListener('focus', refresh); };
  }, [cabinet]);

  const dates = data?.dates || [];
  const articlesRaw = useMemo(() => (data?.articles || []).filter(a => a.offerId), [data]);
  const artOpts = useMemo(() => articlesRaw.map(a => ({ o: a.offerId, n: a.productName })), [articlesRaw]);
  useEffect(() => { setArtOpts(artOpts); }, [artOpts, setArtOpts]);
  const groups = useMemo(() => {
    if (!readOnly || !groupOrder.length) return groupsData.groups;
    const positions = new Map(groupOrder.map((id, index) => [id, index]));
    return [...groupsData.groups].sort((a,b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity));
  }, [groupsData.groups, groupOrder, readOnly]);
  const members = groupsData.members;
  const activeGroup = tab !== 'all' ? groups.find(g => g.id === tab) : null;
  // Категории — как на других вкладках (вкладка 'cat:<путь>'), рядом с группами.
  const CSEP = ' / ';
  const catOf = useMemo(() => new Map((coefsData?.articles || []).map(a => [a.o, String(a.cat || 'Без категории')])), [coefsData]);
  const isCat = tab.startsWith('cat:');
  const catPath = isCat ? tab.slice(4) : '';
  const inCat = (o, path) => { const c = catOf.get(o); return !!c && (c === path || c.startsWith(path + CSEP)); };
  const catKids = useCallback(path => {
    const depth = path ? path.split(CSEP).length : 0;
    const cnt = new Map();
    for (const a of articlesRaw) {
      if (!a.campaigns.length) continue;
      const c = catOf.get(a.offerId); if (!c) continue;
      if (path && !(c === path || c.startsWith(path + CSEP))) continue;
      const part = c.split(CSEP)[depth]; if (!part) continue;
      cnt.set(part, (cnt.get(part) || 0) + 1);
    }
    const order = coefsData?.order || [];
    return [...cnt.entries()].sort((x, y) => ((order.indexOf(x[0]) + 1 || 1e6) - (order.indexOf(y[0]) + 1 || 1e6)) || y[1] - x[1]);
  }, [articlesRaw, catOf, coefsData]);
  const groupColors = useMemo(() => groupColorMap(groups), [groups]);
  useEffect(() => { if (selectedTab !== 'all' && !selectedTab.startsWith('cat:') && !groups.find(g => g.id === selectedTab)) setTab('all'); }, [groups, selectedTab]);

  function selectTab(id) {
    if (searchAllArticles) onClearSearch('');
    setTab(id);
    setSort(id === 'all' || id.startsWith('cat:') ? { key: 'spend', dir: -1 } : { key: 'manual', dir: 1 });
  }

  // Видимые артикулы: вкладка-группа → фильтры → сортировка.
  const { rows, hiddenByFilter } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const exact = searchAllArticles ? selectedArticle : isExactArt(q);
    let list = searchAllArticles ? articlesRaw : articlesRaw.filter(a => tab === 'all' ? a.campaigns.length > 0 : isCat ? a.campaigns.length > 0 && inCat(a.offerId, catPath) : members[a.offerId] === tab);
    const before = list.length;
    list = list.filter(a => {
      if (q && (exact ? String(a.offerId || '').toLowerCase() !== q : !(String(a.offerId || '').toLowerCase().includes(q) || (a.productName || '').toLowerCase().includes(q)
        || a.campaigns.some(c => (c.title || '').toLowerCase().includes(q))))) return false;
      if (!onlyActive) return true;
      if (isCpoActive(a.cpo, a.campaigns)) return true;
      if (a.campaigns.length === 0) return tab !== 'all' && !isCat;
      return a.campaigns.some(c => !isCpoCampaign(c) && isRunningCampaign(c));
    });
    const orderIndex = new Map(manualOrder.map((id, i) => [id, i]));
    const valK = (a, k) => {
      const t = a.totals;
      switch (k) {
        case 'id': return a.offerId;
        case 'revenue': return mode === 'ads' ? t.adRevenue : t.revenue;
        case 'orders': return mode === 'ads' ? t.adOrders : t.orders;
        case 'stock': return a.stock ? a.stock.fboPresent + a.stock.fbsPresent : -1;
        case 'transit': return trAll(transit[a.offerId]);
        case 'spend': return t.spend;
        case 'drr': { const r = mode === 'ads' ? t.adRevenue : t.revenue; return r > 0 ? t.spend / r * 100 : (t.spend > 0 ? 1e9 : -1); }
        case 'profit': { const p = profitOf(a); return p ? p.profit : -1e12; }
        case 'margin': { const p = profitOf(a); return p && p.margin !== null ? p.margin : -1e12; }
        default: return 0;
      }
    };
    const val = a => valK(a, sort.key);
    // Фильтры «от … до …» (ДРР — в %, без заглушек для пустых значений).
    const fk = Object.keys(fctl.filters);
    if (fk.length) list = list.filter(a => fk.every(k => {
      const t = a.totals, rev = mode === 'ads' ? t.adRevenue : t.revenue;
      const v = k === 'drr' ? (rev > 0 ? t.spend / rev * 100 : null) : k === 'stock' ? (a.stock ? a.stock.fboPresent + a.stock.fbsPresent : null) : k === 'transit' ? trAll(transit[a.offerId])
        : k === 'profit' ? (profitOf(a)?.profit ?? null) : k === 'margin' ? (profitOf(a)?.margin ?? null) : valK(a, k);
      const { min, max } = fctl.filters[k];
      if (v === null || v === undefined) return false;
      if (min !== '' && min != null && v < Number(min)) return false;
      if (max !== '' && max != null && v > Number(max)) return false;
      return true;
    }));
    if (sort.key === 'manual') {
      list.sort((x, y) => {
        const ix = orderIndex.has(x.offerId) ? orderIndex.get(x.offerId) : Infinity;
        const iy = orderIndex.has(y.offerId) ? orderIndex.get(y.offerId) : Infinity;
        return ix !== iy ? ix - iy : y.totals.spend - x.totals.spend;
      });
    } else {
      list.sort((x, y) => {
        const a = val(x), b = val(y);
        return typeof a === 'string' ? naturalCompare(a, b) * sort.dir : (a - b) * sort.dir;
      });
    }
    return { rows: list, hiddenByFilter: before - list.length };
  }, [articlesRaw, tab, members, search, searchAllArticles, selectedArticle, onlyActive, sort, manualOrder, mode, fctl.filters, unitK, taxPct, transit]);

  const total = useMemo(() => buildModel(rows, dates, mode, !!data?._wb), [rows, dates, mode, unitK, taxPct, data?._wb]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── действия ──
  function saveTransit(offerId, patch) {
    saveAdsTransit(cabinet, offerId, patch).then(() => Promise.all([getAdsTransit(cabinet), getSewing(cabinet).catch(() => null)])).then(([r, sw]) => setTransit(withSewing(r.data.data || {}, sw?.data?.data?.items))).catch(console.error);
  }

  function toggleOpen(key) {
    setOpen(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
  }
  async function assignGroup(offerId, groupId) {
    if (assigningGroup.current) return;
    assigningGroup.current = true;
    setGroupSaving(true);
    setGroupError('');
    try {
      const { data } = await assignAdsGroup(cabinet, offerId, groupId);
      setGroupsData(data.data);
      load();
    } catch (error) {
      setGroupError(error.response?.data?.error || 'Не удалось сохранить состав группы.');
    } finally {
      setGroupSaving(false);
      assigningGroup.current = false;
    }
  }
  function reorderRows(dragged, target) {
    if (!dragged || dragged === target) return;
    const orderIndex = new Map(manualOrder.map((id, i) => [id, i]));
    const all = [...new Set(articlesRaw.map(a => a.offerId))].sort((a, b) =>
      (orderIndex.has(a) ? orderIndex.get(a) : Infinity) - (orderIndex.has(b) ? orderIndex.get(b) : Infinity));
    // Порядок видимых строк задаёт относительный порядок; остальные артикулы
    // кабинета сохраняют свои места (как в старом виде).
    const visible = rows.map(r => r.offerId);
    const from = visible.indexOf(dragged), to = visible.indexOf(target);
    if (from === -1 || to === -1) return;
    const nextVisible = [...visible]; nextVisible.splice(from, 1); nextVisible.splice(to, 0, dragged);
    const slots = all.map((id, i) => visible.includes(id) ? i : -1).filter(i => i >= 0);
    const next = [...all];
    slots.forEach((slot, k) => { next[slot] = nextVisible[k]; });
    for (const id of nextVisible) if (!next.includes(id)) next.push(id);
    setManualOrder(next);
    if (readOnly) savePersonalOrder(rowOrderKey, next);
    else saveAdsOrder(cabinet, next).catch(console.error);
  }
  function reorderTabs(dragged, target) {
    if (!dragged || dragged === target) return;
    const ids = groups.map(g => g.id);
    const from = ids.indexOf(dragged), to = ids.indexOf(target);
    if (from === -1 || to === -1) return;
    ids.splice(from, 1); ids.splice(to, 0, dragged);
    if (readOnly) {
      setGroupOrder(ids);
      savePersonalOrder(groupOrderKey, ids);
      return;
    }
    const byId = new Map(groups.map(g => [g.id, g]));
    setGroupsData(prev => ({ ...prev, groups: ids.map(id => byId.get(id)) }));
    reorderAdsGroups(cabinet, ids).catch(console.error);
  }
  function saveGroupName() {
    const eg = editGroup; setEditGroup(null);
    const name = (eg?.name || '').trim();
    const g = groups.find(x => x.id === eg?.id);
    if (!g || !name || name === g.name) return;
    setGroupsData(prev => ({ ...prev, groups: prev.groups.map(x => (x.id === g.id ? { ...x, name } : x)) }));
    renameAdsGroup(cabinet, g.id, name).then(r => setGroupsData(r.data.data)).catch(err => window.alert(err.response?.data?.error || 'Не удалось переименовать группу'));
  }
  function removeGroup(id) {
    if (!window.confirm('Удалить группу? Артикулы останутся, просто станут «без группы».')) return;
    removeAdsGroup(cabinet, id).then(r => setGroupsData(r.data.data)).catch(console.error);
  }
  function createGroup(e) {
    e.preventDefault();
    const name = (newGroup || '').trim();
    if (!name) return;
    addAdsGroup(cabinet, name).then(r => {
      const created = r.data.data.groups.filter(g => g.name === name.slice(0, 100) && !groups.some(old => old.id === g.id)).at(-1);
      setGroupsData(r.data.data);
      if (created) setTab(created.id);
      setNewGroup(null);
    }).catch(err => window.alert(err.response?.data?.error || 'Не удалось создать группу'));
  }
  function createFromCluster(primary) {
    const c = clusters.find(x => x.primary === primary);
    if (!c) return;
    addAdsGroupFromCluster(cabinet, c.productName ? c.productName.slice(0, 40) : c.primary, c.members)
      .then(r => setGroupsData(r.data.data)).catch(err => window.alert(err.response?.data?.error || 'Не удалось создать группу'));
  }
  function manualSave(offerId, date, metric, value) {
    return saveManualAdsMetric(cabinet, offerId, date, metric, value).then(() => {
      setData(prev => prev && ({
        ...prev,
        articles: prev.articles.map(a => {
          if (a.offerId !== offerId) return a;
          const day = a.byDate[date] || {};
          const cleared = value === null || value === '';
          return { ...a, byDate: { ...a.byDate, [date]: { ...day, [metric]: cleared ? (metric === 'position' ? null : 0) : Number(value), manual: { ...day.manual, [metric]: !cleared } } } };
        }),
      }));
    }).catch(() => window.alert('Не удалось сохранить значение — попробуйте ещё раз.'));
  }
  async function addNote(offerId, date, text) {
    try {
      const r = await addAdsEvent(cabinet, offerId, date, text);
      setEvents(prev => [{ id: r.data.data.id, offerId, date, kind: 'note', text, auto: false }, ...prev].sort((x, y) => y.date.localeCompare(x.date)));
    } catch { window.alert('Не удалось сохранить заметку.'); return false; }
  }
  async function deleteNote(id) {
    try { await deleteAdsEvent(cabinet, id); setEvents(prev => prev.filter(e => e.id !== id)); }
    catch { window.alert('Не удалось удалить заметку. Автоматические записи удалять нельзя.'); }
  }

  const reportError = loadError && (
    <div className="a-empty" role="alert">
      Не удалось загрузить рекламу за выбранный период. <button type="button" className="a-btn" onClick={load}>Повторить</button>
    </div>
  );
  if (!data) return (
    <>
      {loading ? <div className="a-empty" role="status">Загрузка…</div> : reportError}
    </>
  );

  // ── KPI ──
  const T = total.totals, P = total.prev;
  const lowStock = rows.filter(a => a.stock && ((a.stock.fboPresent + a.stock.fbsPresent) < 5 || (a.stockDays !== null && a.stockDays < 7))).length;
  const series = key => dates.map(d => total.byDate[d]?.[key] || 0);
  const drrSeries = dates.map((_, i) => {
    const from = Math.max(0, i - 6);
    let r = 0, s = 0;
    for (let k = from; k <= i; k++) { r += total.byDate[dates[k]]?.revenue || 0; s += total.byDate[dates[k]]?.spend || 0; }
    return r ? s / r * 100 : 0;
  });
  const isGroup = !!activeGroup;
  const dragEnabled = !searchAllArticles && sort.key === 'manual';
  const memberIds = isGroup ? Object.entries(members).filter(([, g]) => g === tab).map(([id]) => id) : [];
  const ungroupedClusters = clusters.filter(c => {
    const gs = c.members.map(id => members[id]).filter(Boolean);
    return !gs.length || !gs.every(g => g === gs[0]) || gs.length < c.members.length;
  });
  const COLS = [
    { k: 'id', t: 'Артикул' }, { k: null, t: 'Заказы по дням' }, { k: 'revenue', t: 'Заказано, ₽' }, { k: 'orders', t: 'Заказы, шт' },
    { k: 'stock', t: 'Остаток, шт', h: 'Текущий остаток FBO + FBS' }, { k: 'transit', t: 'В пути, шт', h: 'Ручной ввод: сверху — сколько едет на склад (нажмите, введите число, Enter), под ним — плановая дата подсорта и «+N пошив» из файла «Пошив (в пути)» в «Производстве». Сортировка и итог — с пошивом' }, { k: 'spend', t: 'Расход, ₽', h: 'Оплата за клик + оплата за заказ. Оплата за заказ — в дне заказа (Ozon списывает её позже, в день выкупа; в P&L она в дне списания)' },
    { k: 'drr', t: 'ДРР', h: 'Расход / сумма заказов; ниже — с учётом выкупа: расход / (заказы × % выкупа артикула)', u: '%' },
    { k: 'profit', t: 'Прогнозируемая прибыль', h: 'Ожидаемая прибыль с заказов периода после выкупа, комиссии, логистики, рекламы, себестоимости и налога (коэффициенты — из «Юнит-экономики»)' },
    { k: 'margin', t: 'Маржа', h: 'Прогнозируемая прибыль / ожидаемая выручка', u: '%' },
    { k: null, t: 'Работает', h: 'Запущенные виды рекламы. Оплата за клик: поиск / п+р — средняя стоимость клика по зоне показа (поиск или поиск + рекомендации), ЦР — целевой расход (с целью ДРР), АС — автостратегия, ТОП — вывод в топ. ОЗЗ — оплата за заказ со ставкой. Ниже — сколько РК запущено из всех' },
  ];
  const ctlAds = {
    sort: sort.key && sort.key !== 'manual' ? { k: sort.key, dir: sort.dir } : null,
    cycleSort: k => clickSort(k), filters: fctl.filters, setFilter: fctl.setFilter,
    changed: fctl.changed || !(sort.key === 'spend' && sort.dir === -1) && !(sort.key === 'manual'),
    reset: () => { fctl.reset(); setSort(tab === 'all' || isCat ? { key: 'spend', dir: -1 } : { key: 'manual', dir: 1 }); },
  };
  const clickSort = k => {
    if (!k) return;
    setSort(prev => prev.key === k ? { key: k, dir: -prev.dir } : { key: k, dir: k === 'id' ? 1 : -1 });
  };
  const aggKey = `__total_${tab}`;

  // "+N склейка · итого M" под числом заказов/выручки (при включённой склейке).
  function assocLine(list, key, own) {
    const extra = (list || []).reduce((acc, x) => acc + (x.totals[key] || 0), 0);
    if (!extra) return <span className="a-spendsub">склейка —</span>;
    return <span className="a-spendsub">+{fmtInt(extra)} склейка → <b className="a-assoc-total">{fmtInt(own + extra)}</b></span>;
  }
  // Склейка для всего списка: артикулы склеек, которых нет среди строк
  // (иначе их заказы посчитались бы дважды), каждый один раз.
  const assocForRows = (() => {
    const own = new Set(rows.map(r => r.offerId));
    const byId = new Map();
    for (const r of rows) for (const x of (r.associated || [])) if (!own.has(x.offerId)) byId.set(x.offerId, x);
    return [...byId.values()];
  })();

  const assocOrdersAll = assocForRows.reduce((acc, x) => acc + (x.totals.orders || 0), 0);
  const assocRevenueAll = assocForRows.reduce((acc, x) => acc + (x.totals.revenue || 0), 0);

  function articleRow(a) {
    const key = a.offerId;
    const isOpen = open.has(key);
    const m = buildModel([a], dates, mode);
    const st = a.stock ? a.stock.fboPresent + a.stock.fbsPresent : null;
    const daysCls = st === null ? '' : (st < 5 || (a.stockDays !== null && a.stockDays < 7)) ? 'b' : (a.stockDays !== null && a.stockDays < 14) ? 'w' : '';
    const cpcAll = a.campaigns.filter(c => !isCpoCampaign(c));
    const cpoOn = isCpoActive(a.cpo, a.campaigns);
    const split = a.campaigns.some(c => c.splitAcross > 1 && c.totalSpend > 0);
    return (
      <React.Fragment key={key}>
        <tr className={`row ${isOpen ? 'open' : ''} ${dragKey === key ? 'dragging' : ''} ${overKey === key && dragKey && dragKey !== key ? 'dropover' : ''}`}
          onClick={() => toggleOpen(key)}
          draggable={dragEnabled}
          onDragStart={dragEnabled ? () => setDragKey(key) : undefined}
          onDragOver={dragEnabled ? e => { e.preventDefault(); setOverKey(key); } : undefined}
          onDrop={dragEnabled ? e => { e.preventDefault(); reorderRows(dragKey, key); setDragKey(null); setOverKey(null); } : undefined}
          onDragEnd={dragEnabled ? () => { setDragKey(null); setOverKey(null); } : undefined}>
          <td>
            <div className="a-art">
              <AdLive article={a} />
              {dragEnabled && <span className="a-handle" title="Перетащите, чтобы поменять порядок">⠿</span>}
              <span className="a-chev">▶</span>
              <div style={{ minWidth: 0 }}>
                <div className="id">{isWbCabinet(cabinet) ? <WbArticle article={a.offerId} sku={a.sku} /> : a.offerId}</div>
                <div className="model" title={a.productName || ''}>{shortModel(a.productName)}</div>
              </div>
              {isGroup && members[a.offerId] === tab && (
                <button type="button" className="a-ungroup" title={`Убрать из группы «${activeGroup.name}»`}
                  onClick={e => { e.stopPropagation(); if (window.confirm(`Убрать ${a.offerId} из группы «${activeGroup.name}»?`)) assignGroup(a.offerId, null); }}>×</button>
              )}
            </div>
          </td>
          <td><SparkBars trafficLight={cabinet !== 'licio'} dates={dates} values={dates.map(d => m.byDate[d]?.orders || 0)} w={78} /></td>
          <td className="n">{fmtInt(m.totals.revenue)}{showAssoc && assocLine(a.associated, 'revenue', m.totals.revenue)}</td>
          <td className="n">{fmtInt(m.totals.orders)}{showAssoc && assocLine(a.associated, 'orders', m.totals.orders)}</td>
          <td>
            <div className="a-stock">
              <span className="n">{fmtInt(st)}</span>
              <span className={`d ${daysCls}`}>{st === null ? 'нет данных' : st === 0 ? 'нет в наличии' : a.stockDays === null ? (isWbCabinet(cabinet) && !Number.isFinite(a.totals.orders) ? 'нет данных о темпе' : 'нет продаж') : `≈ ${Math.round(a.stockDays)} дн`}</span>
            </div>
          </td>
          <td className="n" onClick={e => e.stopPropagation()}><TransitCell value={transit[key]} onSave={p => saveTransit(key, p)} /></td>
          <td className="n">
            {fmtInt(m.totals.spend)}{split && <span className="a-approx" title="Часть расхода — мультитоварная РК, поделена поровну между её артикулами">≈</span>}
            <span className="a-spendsub">{m.totals.spendCpo ? <>клик {fmtInt(m.totals.spendCpc)}<br />заказ {fmtInt(m.totals.spendCpo)}</> : m.totals.spendCpc ? 'за клик' : ''}
              {m.totals.spendCpoUndated > 0 && <span className="a-undated" title={`${fmtInt(m.totals.spendCpoUndated)} ₽ расхода за заказ без найденной даты заказа — стоит на дне списания`}>!</span>}
            </span>
          </td>
          {(() => { const pr = profitOf(a); const db = pr && pr.expRev > 0 ? (m.totals.spend || 0) / pr.expRev * 100 : null; return (
            <td title="Сверху — расход / сумма заказов; ниже — с учётом выкупа: расход / (заказы × % выкупа)"><span className={`pill ${drrClass(m.totals.drr)}`}>{m.totals.drr === null ? (m.totals.spend > 0 ? '×' : '—') : fmtPct(m.totals.drr)}</span>
              {db !== null && m.totals.spend > 0 ? <span className="a-spendsub" title="С учётом выкупа">выкуп {fmtPct(db)}</span> : null}</td>); })()}
          {(() => { const pr = profitOf(a); return (
            <>
              <td className="n" title={pr ? `Ожидаемая выручка ${fmtInt(pr.expRev)} ₽ (выкуп), комиссия ${fmtInt(pr.comm)}, логистика ${fmtInt(pr.logi)}, эквайринг ${fmtInt(pr.acq)}, прочее ${fmtInt(pr.other)}, себестоимость ${fmtInt(pr.cost)}, налог ${fmtInt(pr.tax)}, реклама ${fmtInt(pr.ads)}${pr.selfCost ? `, самовыкупы ${fmtInt(pr.selfCost)}` : ''}` : 'Нет данных юнит-экономики'}>
                {pr ? <span style={{ color: pr.profit < 0 ? 'var(--a-bad)' : undefined, fontWeight: 600 }}>{fmtInt(pr.profit)}</span> : '—'}
                {pr && pr.noCost && <span className="a-spendsub" style={{ color: 'var(--a-warn)' }}>нет себестоимости</span>}
              </td>
              <td>{pr && pr.margin !== null ? <span className={`pill ${pr.margin < 0 ? 'b' : pr.margin < 10 ? 'w' : 'g'}`}>{fmtPct(pr.margin)}</span> : '—'}</td>
            </>
          ); })()}
          <td className="a-kinds-td"><AdKinds cpcAll={cpcAll} cpo={a.cpo} cpoOn={cpoOn} />
            <span className="a-spendsub" title="Рекламных кампаний: запущено / всего">РК {a.campaigns.filter(c => c.state === 'CAMPAIGN_STATE_RUNNING').length}/{a.campaigns.length}</span></td>
        </tr>
        {isOpen && (
          <tr className="a-detail"><td colSpan={COLS.length}>
            <Detail cabinet={cabinet} unitCoefficients={unitK} taxPct={taxPct} trafficLight={cabinet !== 'licio'} articles={[a]} dates={dates} mode={mode} events={events} onManualSave={manualSave} onAddNote={addNote} onDeleteNote={deleteNote}
              groups={groups} currentGroupId={members[a.offerId]} onAssignGroup={assignGroup} tip={tip}
              showAssoc={showAssoc} associated={a.associated || []} activeGroupId={isGroup ? tab : null} />
          </td></tr>
        )}
      </React.Fragment>
    );
  }

  return (
    <>
      {reportError}
      {groupError && <div className="c-msg bad" role="alert">{groupError}</div>}

      <CategoryNav allActive={tab==='all'} tops={catKids('').map(([c])=>c)} value={isCat?catPath:''} onChange={path=>selectTab(path?'cat:'+path:'all')} childrenOf={path=>catKids(path).map(([c])=>c)} groups={<>
          {groups.length > 0 && <span className="a-hint" style={{ margin: '0 2px 0 8px' }}>группы:</span>}
          {groups.map(g => {
            const cnt = Object.values(members).filter(x => x === g.id).length;
            return (
              <span key={g.id} role="button" tabIndex={0} aria-label={g.name}
                className={`a-tab ${tab === g.id ? 'on' : ''} ${overTab === g.id && dragTab && dragTab !== g.id ? 'drop' : ''}`}
                onClick={() => selectTab(g.id)} onKeyDown={e => { if (e.key === 'Enter') selectTab(g.id); }}
                draggable onDragStart={() => setDragTab(g.id)} onDragOver={e => { e.preventDefault(); setOverTab(g.id); }}
                onDrop={e => { e.preventDefault(); reorderTabs(dragTab, g.id); setDragTab(null); setOverTab(null); }}
                onDragEnd={() => { setDragTab(null); setOverTab(null); }}
                title={g.name}>
                <i className="s-dot" style={{ background: groupColors[g.id] }} />
                {editGroup && editGroup.id === g.id ? (
                  <input autoFocus className="a-input" value={editGroup.name} style={{ padding: '1px 6px', fontSize: 12.5, width: Math.max(90, editGroup.name.length * 8) }}
                    onClick={e => e.stopPropagation()} onChange={e => setEditGroup({ id: g.id, name: e.target.value })}
                    onBlur={() => saveGroupName()} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') saveGroupName(); if (e.key === 'Escape') setEditGroup(null); }} />
                ) : (
                  <span onDoubleClick={e => { e.stopPropagation(); setEditGroup({ id: g.id, name: g.name }); }}>{g.name.length > 28 ? g.name.slice(0, 27) + '…' : g.name}</span>
                )}
                <span className="c">{cnt}</span>
                {!readOnly && <button type="button" className="x" title="Переименовать группу" onClick={e => { e.stopPropagation(); setEditGroup({ id: g.id, name: g.name }); }}>✎</button>}
                {!readOnly && <button type="button" className="x" title="Удалить группу" onClick={e => { e.stopPropagation(); removeGroup(g.id); }}>×</button>}
              </span>
            );
          })}

      </>} actions={<>
          {newGroup === null ? (
            <button type="button" className="a-tab add" onClick={() => setNewGroup('')}>+ Группа</button>
          ) : (
            <form onSubmit={createGroup} style={{ display: 'flex', gap: 6 }}>
              <input className="a-input" autoFocus value={newGroup} onChange={e => setNewGroup(e.target.value)} placeholder="Название, напр. Haval M6"
                onKeyDown={e => { if (e.key === 'Escape') setNewGroup(null); }} style={{ padding: '5px 10px' }} />
              <button type="submit" className="a-btn" disabled={!newGroup.trim()}>Создать</button>
            </form>
          )}
          {!readOnly && ungroupedClusters.length > 0 && (
            <select className="a-sel" value="" onChange={e => createFromCluster(e.target.value)} title="Создать группу из готовой склейки одним действием">
              <option value="">+ по склейке…</option>
              {ungroupedClusters.map(c => <option key={c.primary} value={c.primary}>{c.primary} ({c.members.length} арт.)</option>)}
            </select>
          )}
      </>} />

      <div className={`a-kpis ${loading ? 'a-loading' : ''}`}>
        <div className="a-kpi">
          <span className="lbl">{mode === 'ads' ? 'Заказано с рекламы, ₽' : 'Заказано, ₽'}</span>
          <div className="a-valrow">
            <span className="val n">{fmtInt(T.revenue)}</span>
            {showAssoc && <span className="a-withassoc"><small>со склейкой</small><b className="n">{fmtInt(T.revenue + assocRevenueAll)}</b></span>}
          </div>
          <span className="sub"><Delta value={P && changePct(T.revenue, P.revenue)} /> к прошлому периоду</span>
          {showAssoc && <span className="sub">+{fmtInt(assocRevenueAll)} ₽ по склейке</span>}
          <AreaSpark values={series('revenue')} color="var(--a-rev)" />
        </div>
        <div className="a-kpi">
          <span className="lbl">{mode === 'ads' ? 'Заказы с рекламы, шт' : 'Заказы, шт'}</span>
          <div className="a-valrow">
            <span className="val n">{fmtInt(T.orders)}</span>
            {showAssoc && <span className="a-withassoc"><small>со склейкой</small><b className="n">{fmtInt(T.orders + assocOrdersAll)}</b></span>}
          </div>
          <span className="sub"><Delta value={P && changePct(T.orders, P.orders)} /> · ≈ {dates.length && Number.isFinite(T.orders) ? (T.orders / dates.length).toFixed(T.orders / dates.length < 10 ? 1 : 0).replace('.', ',') : '—'} в день</span>
          {showAssoc && <span className="sub">+{fmtInt(assocOrdersAll)} шт по склейке</span>}
          <AreaSpark values={series('orders')} color="var(--a-good)" />
        </div>
        <div className="a-kpi">
          <span className="lbl">Остаток сейчас, шт</span>
          <span className="val n">{fmtInt(total.stockNow)}</span>
          <span className="sub" style={{ color: lowStock ? 'var(--a-bad)' : undefined }}>{lowStock ? `${lowStock} арт. заканчиваются (< 7 дн)` : isWbCabinet(cabinet) && !Number.isFinite(T.orders) ? 'Нет данных о темпе продаж' : 'Запаса хватает'}</span>
          <AreaSpark values={series('stock')} color="var(--a-ink3)" />
        </div>
        <div className="a-kpi">
          <span className="lbl">Расход на рекламу, ₽</span>
          <span className="val n">{fmtInt(T.spend)}</span>
          <div className="split">
            <span>За клик <b className="n">{fmtInt(T.spendCpc)}</b></span>
            {isWbCabinet(cabinet) && <span>За показы / прочее <b className="n">{fmtInt(T.spendOther)}</b></span>}
            <span title="Оплата за заказ — в дне заказа. Ozon списывает её позже, в день выкупа: в P&L и финансах эти суммы в других днях">За заказ (по дню заказа) <b className="n">{T.spendCpo ? fmtInt(T.spendCpo) : '—'}</b></span>
          </div>
          <span className="sub"><Delta value={P && changePct(T.spend, P.spend)} goodWhen="neutral" /> к прошлому периоду</span>
        </div>
        <div className="a-kpi">
          <span className="lbl">{mode === 'ads' ? 'ДРР рекламный' : 'ДРР'}</span>
          <span className="val n">{fmtPct(T.drr)}</span>
          <span className="sub"><Delta value={P && T.drr !== null && P.drr !== null ? T.drr - P.drr : null} unit="pp" goodWhen="down" /> к прошлому периоду{T.drrB !== null && T.drrB !== undefined ? <span title="Расход / (сумма заказов × % выкупа) — так считается ДРР в «Цены и маржа» и калькуляторе"> · с выкупом <b className="n">{fmtPct(T.drrB)}</b></span> : null}</span>
          <AreaSpark values={drrSeries} color="var(--a-spend)" />
        </div>
      </div>


      <Matrix rows={rows} dates={dates} mode={mode} cabinet={cabinet} scopeLabel={searchAllArticles ? 'Результаты поиска' : isGroup ? activeGroup.name : isCat ? catPath : 'Все рекламируемые товары'} scopeActive={searchAllArticles || isGroup || isCat} controls={<>      <div className="a-bar a-table-controls">
        <button type="button" className="a-toggle" onClick={() => setOnlyActive(v => !v)}><span className={`a-sw ${onlyActive ? 'on' : ''}`} />Только с активными РК</button>
        <button type="button" className="a-toggle" onClick={() => setShowAssoc(v => !v)} title="Добавить заказы по остальным артикулам склейки: отдельно и итогом">
          <span className={`a-sw ${showAssoc ? 'on' : ''}`} />Показать склейку
        </button>
        {hiddenByFilter > 0 && <span className="a-hint">скрыто фильтром: {hiddenByFilter}</span>}
        {isGroup && sort.key !== 'manual' && (
          <button type="button" className="a-btn ghost" onClick={() => setSort({ key: 'manual', dir: 1 })}>↺ Свой порядок</button>
        )}
        {isGroup && <AddToGroup allowScoped disabled={groupSaving} catalog={catalog} exclude={memberIds} onPick={id => assignGroup(id, tab)} />}
      </div></>} />

      <div className={`a-card ${loading ? 'a-loading' : ''}`}>
        <div className="a-bar" style={{ marginBottom: 0 }}><b>Реклама по артикулам</b>{(isGroup||isCat)&&<span className="a-scope">{isGroup?activeGroup.name:catPath}</span>}<span style={{ marginLeft: 'auto' }}><ResetCtl ctl={ctlAds} /></span></div>
        <div className="a-scroll">
          <table className="a-t a-main">
            <thead>
              <tr>
                {COLS.map((c, i) => c.k ? (
                  <ThCtl key={i} ctl={ctlAds} k={c.k} className={`${i === 0 ? '' : 'r'} ${sort.key === c.k ? 'sorted' : ''}`} filter={c.k !== 'id'} hint={c.h} unit={c.u}>{c.t}</ThCtl>
                ) : <th key={i} title={c.h}>{c.t}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map(articleRow)}
              {!rows.length && (
                <tr><td colSpan={COLS.length} className="a-empty">
                  {isGroup ? 'В группе пока нет артикулов — добавьте через поиск справа.' : 'Под текущие фильтры ничего не подошло.'}
                </td></tr>
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                <tr className={`row ${open.has(aggKey) ? 'open' : ''}`} onClick={() => toggleOpen(aggKey)} title="Нажмите, чтобы открыть общую аналитику по всем строкам">
                  <td><div className="a-art"><span className="a-chev">▶</span>Итого · {rows.length} арт.{(isGroup||isCat)&&<span className="a-scope"> · {isGroup?activeGroup.name:catPath}</span>}</div></td>
                  <td />
                  <td className="n" style={{background:resultTint(T.revenue,P?.revenue,'up')}}>{fmtInt(T.revenue)}{showAssoc && assocLine(assocForRows, 'revenue', T.revenue)}</td>
                  <td className="n" style={{background:resultTint(T.orders,P?.orders,'up')}}>{fmtInt(T.orders)}{showAssoc && assocLine(assocForRows, 'orders', T.orders)}</td>
                  <td className="n">{fmtInt(total.stockNow)}</td>
                  <td className="n">{(() => { const t = rows.reduce((x, r) => x + trAll(transit[r.offerId]), 0); return t ? fmtInt(t) : '—'; })()}</td>
                  <td className="n" style={{background:resultTint(T.spend,P?.spend,'down')}}>{fmtInt(T.spend)}<span className="a-spendsub">{T.spendCpo ? <>клик {fmtInt(T.spendCpc)}<br />заказ {fmtInt(T.spendCpo)}</> : 'за клик'}</span></td>
                  <td style={{background:resultTint(T.drr,P?.drr,'down')}}><span className={`pill ${drrClass(T.drr)}`}>{fmtPct(T.drr)}</span>{T.drrB !== null && T.drrB !== undefined ? <span className="a-spendsub" title="С учётом выкупа">выкуп {fmtPct(T.drrB)}</span> : null}</td>
                  {(() => { let p = 0, e = 0, any = false; for (const r of rows) { const x = profitOf(r); if (x) { p += x.profit; e += x.expRev; any = true; } } return (
                    <><td className="n"><b style={{ color: p < 0 ? 'var(--a-bad)' : undefined }}>{any ? fmtInt(p) : '—'}</b></td>
                    <td>{any && e > 0 ? <span className={`pill ${p < 0 ? 'b' : p / e * 100 < 10 ? 'w' : 'g'}`}>{fmtPct(p / e * 100)}</span> : '—'}</td></>
                  ); })()}
                  <td />
                </tr>
                {open.has(aggKey) && (
                  <tr className="a-detail"><td colSpan={COLS.length}>
                    <Detail trafficLight={cabinet !== 'licio'} articles={rows} dates={dates} mode={mode} events={events} isAggregate onAddNote={addNote} onDeleteNote={deleteNote} tip={tip}
                      showAssoc={showAssoc} associated={assocForRows} />
                  </td></tr>
                )}
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <div className="a-hint" style={{ margin: '6px 2px 0' }}>{isWbCabinet(cabinet) ? 'WB: недоступные данные показаны «—». CPM учтён отдельно от оплаты за клик. ДРР — расход / сумма заказов.' : <>Оплата за заказ в этом разделе стоит в дне заказа — так видно эффективность каждого дня. Ozon списывает её позже, в день выкупа, поэтому в P&L и финансах эти суммы попадают в другие дни. ДРР здесь — от суммы заказов; «с выкупом» — от заказов × % выкупа, как в «Цены и маржа» и калькуляторе.</>}</div>

      <React.Suspense fallback={null}><AdSpendCats data={data} cabinet={cabinet} tip={tip} /></React.Suspense>

      {tip.node}
    </>
  );
}
