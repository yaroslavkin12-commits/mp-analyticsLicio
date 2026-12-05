export const BUYOUT_CHECK_HINT = 'По предельной цене Ozon на момент заказа, за вычетом возвратов';

export function buyoutCheckDays(pnl, offers) {
  if (!pnl?.buyoutPrices) return null;
  const rows = pnl.dates.map(() => ({ value:0, qty:0, missing:0 }));
  for (const [ai,di,value,qty] of pnl.buyoutPrices) {
    if (!offers.has(pnl.articles[ai]?.o)) continue;
    const day = rows[di];
    if (Number.isFinite(value)) {
      day.value += value;
      day.qty += qty;
    } else day.missing += Math.abs(qty);
  }
  return rows;
}

export function buyoutCheckOf(rows, { allowPartial = false } = {}) {
  let value = 0, qty = 0, missing = 0;
  for (const row of rows) {
    if (!row) continue;
    value += row.value;
    qty += row.qty;
    missing += row.missing;
  }
  return { check:(allowPartial || !missing) && qty > 0 ? value / qty : null, missing };
}
