const FIRST_DATE = '2026-12-01';
const ROW_NAMES = new Map([
  ['Предельная цена выкупа', 'sale'],
  ['Предельная цена возврата', 'return'],
]);

// Пары дата/SKU/операция проверяются отдельно: возврат не может скрыть пропуск продажи.
function buyoutPriceRows(finance, prices, dates, catalog, bucketOf) {
  const index = new Map(dates.map((date, i) => [date, i]));
  const keyOf = (date, sku, kind) => JSON.stringify([date, String(sku || ''), kind]);
  const source = new Map();
  for (const r of prices) {
    const key = keyOf(r.d,r.sku,r.kind);
    const candidates = source.get(key) || [];
    candidates.unshift(r);
    source.set(key,candidates);
  }
  const groups = new Map();
  for (const r of finance) {
    const kind = bucketOf(r.name);
    if (kind !== 'sale' && kind !== 'return') continue;
    const k = keyOf(r.d, r.sku, kind);
    const group = groups.get(k) || { ...r, kind, value:0, qty:0 };
    group.value += Number(r.a);
    group.qty += Math.abs(Number(r.q));
    groups.set(k,group);
  }
  return [...groups].flatMap(([key,r]) => {
    const di = index.get(r.d), offer = catalog.offerBySku.get(String(r.sku));
    if (di === undefined || !offer || !(r.qty > 0)) return [];
    const exact = source.get(key)?.find(p => Number(p.qty) === r.qty && Number(p.amount) > 0);
    const value = r.d < FIRST_DATE ? r.value
      : exact
        ? Number(exact.amount) * (r.kind === 'return' ? -1 : 1) : null;
    return [[catalog.art(offer),di,value,r.kind === 'return' ? -r.qty : r.qty]];
  });
}

module.exports = { FIRST_DATE, ROW_NAMES, buyoutPriceRows };
