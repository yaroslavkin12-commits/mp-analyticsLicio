export function dailyOrderGoal(orders, index, days) {
  if (!Number.isSafeInteger(orders) || orders < 0 || !Number.isInteger(index) || index < 0 || index >= days) return null;
  return Math.round(orders * (index + 1) / days) - Math.round(orders * index / days);
}

function sumKnown(values) {
  return values.length && values.every(Number.isFinite) ? values.reduce((total, value) => total + value, 0) : null;
}

export function planDays(dates, shops, goal, volume = 'orders') {
  const sources = shops.map(shop => new Map(shop.daily.map(day => [day.date, day])));
  return dates.map((date, index) => {
    const values = sources.map(source => source.get(date));
    const orders = sumKnown(values.map(day => day?.orders));
    const buyouts = sumKnown(values.map(day => day?.buyouts));
    const payout = sumKnown(values.map(day => day?.payout));
    return { date, orders: volume === 'buyouts' ? buyouts : orders, buyouts, payout, mean: buyouts > 0 && payout !== null ? payout / buyouts : null, orderGoal: dailyOrderGoal(goal?.orders, index, dates.length), payoutGoal: goal?.payout ?? null };
  });
}

export function planPeriod(days) {
  const withOrders = days.filter(d => d.orders !== null);
  const withFinance = days.filter(d => d.buyouts !== null && d.payout !== null);
  const buyouts = sumKnown(withFinance.map(d => d.buyouts));
  const payout = sumKnown(withFinance.map(d => d.payout));
  return {
    orders: sumKnown(withOrders.map(d => d.orders)),
    orderGoal: sumKnown(days.map(d => d.orderGoal)),
    goalToDate: sumKnown(withOrders.map(d => d.orderGoal)),
    mean: buyouts > 0 ? payout / buyouts : null,
    orderDays: withOrders.length,
    financeDays: withFinance.length,
  };
}
