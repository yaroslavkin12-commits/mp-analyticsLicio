export const OZON_ACCRUAL_CHANGE = '2026-12-01';
const realization = /^(сумма реализации|выручка)(?:$|\s*\()/i;
const reversal = /^(возврат суммы реализации|возврат выручки)(?:$|\s*\()/i;
const partners = /^программы партн[её]ров/i;
const points = /^баллы за скидки/i;
export const serviceAdjustment = /^пересч[её]т стоимости услуг/i;

export function bucketOfReport(group, type, separateAdjustments = true) {
  const g = String(group || '').trim(), t = String(type || '').trim();
  if (separateAdjustments && serviceAdjustment.test(t)) return 'adjustment';
  if (/^Продажи/i.test(g)) return 'sale';
  if (/^Возвраты/i.test(g)) return 'return';
  if (/вознаграждени|комисси/i.test(t) || /вознаграждение/i.test(g)) return 'commission';
  if (/эквайр/i.test(t)) return 'acquiring';
  if (/клик|оплатой за заказ|оплата за заказ|трафарет|продвижение в поиске/i.test(t)) return 'ads';
  if (/размещени|хранени/i.test(t)) return 'storage';
  if (/премиум|premium|аналитика|бейдж|отзыв/i.test(t) || /Озон Технологии|Продвижение/i.test(g)) return 'promo';
  if (/логистик|доставк|кросс[- ]?док|drop[- ]?off|упаков|выдача товара|обработка возврат/i.test(t) || /Услуги доставки|Услуги партн|Услуги FBO/i.test(g)) return 'logistics';
  return 'other';
}

export function legacyBuyerShare(rows, from, to) {
  if (!from || !to || from >= OZON_ACCRUAL_CHANGE) return null;
  const legacyTo = to < OZON_ACCRUAL_CHANGE ? to : '2026-11-30';
  const by = new Map();
  let paid = 0, all = 0;
  for (const r of rows) {
    if (r.d < from || r.d > legacyTo || !['Продажи', 'Возвраты'].includes(r.group)) continue;
    const sale = r.group === 'Продажи' && realization.test(r.type);
    const isPaid = sale || (r.group === 'Возвраты' && reversal.test(r.type)) || partners.test(r.type);
    if (!isPaid && !points.test(r.type)) continue;
    const x = by.get(r.art) || [0, 0, 0];
    if (isPaid) { x[0] += r.amount; paid += r.amount; }
    x[1] += r.amount; all += r.amount;
    if (sale) x[2] += r.qty > 0 ? r.qty : 1;
    by.set(r.art, x);
  }
  if (!(paid > 0 && all >= paid)) return null;
  const byOffer = Object.fromEntries([...by].filter(([o, [p, a, q]]) => o && p > 0 && a >= p && q > 0)
    .map(([o, [p, a, q]]) => [o, [p / a, q]]));
  return { from, to: legacyTo, total: paid / all, byOffer };
}

export function decemberAccruals(rows) {
  let sales = 0, legacy = 0, undated = 0, adjustments = 0, amount = 0;
  for (const r of rows) {
    if (r.d < OZON_ACCRUAL_CHANGE) continue;
    if (r.group === 'Продажи' && realization.test(r.type)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.orderDay)) undated++;
      else if (r.orderDay >= OZON_ACCRUAL_CHANGE) sales++;
      else legacy++;
    }
    if (serviceAdjustment.test(r.type)) { adjustments++; amount += r.amount; }
  }
  return { sales, legacy, undated, adjustments, amount };
}

// Берём количество только из строк реализации и возврата. Комиссия,
// программы партнёров и пересчёт услуг повторяют то же количество.
export function reportBuyoutPrices(rows, from, to) {
  const sums = new Map();
  for (const r of rows) {
    if (!r.d || r.d < OZON_ACCRUAL_CHANGE || r.d < from || r.d > to) continue;
    const kind = r.group === 'Продажи' && realization.test(r.type) ? 'sale'
      : r.group === 'Возвраты' && reversal.test(r.type) ? 'return' : null;
    if (!kind || !/^[1-9]\d{0,14}$/.test(r.sku)) continue;
    const key = JSON.stringify([r.d,r.sku,kind]);
    const entry = sums.get(key) || { amount:0, qty:0, missing:false };
    const qty = Math.abs(r.qty);
    if (r.limitPrice > 0 && Number.isInteger(qty) && qty > 0) {
      entry.amount += Math.round(r.limitPrice * 100) * qty;
      entry.qty += qty;
    } else entry.missing = true;
    sums.set(key,entry);
  }
  return [...sums].filter(([,v]) => !v.missing && v.qty > 0)
    .map(([k,v]) => [...JSON.parse(k),v.amount / 100,v.qty]);
}
