export function ozonCoinvestStats(list) {
  // Два уровня: СПП по карте других банков (pct) и с Ozon Картой (pctCard).
  let w = 0, ws = 0, wc = 0, s0 = 0, sc = 0, n = 0, d1 = 0, d1n = 0, c1 = 0, c1n = 0, c7 = 0, c7n = 0, d7 = 0, d7n = 0;
  let min = Infinity, max = -Infinity, rev = 0, up = 0, down = 0;
  for (const a of list) {
    const weight = a.revenue30 || 0;
    w += weight; ws += weight * a.pct; wc += weight * a.pctCard; s0 += a.pct; sc += a.pctCard; n++; rev += weight;
    if (a.pctCard < min) min = a.pctCard; if (a.pctCard > max) max = a.pctCard;
    if (a.d1 !== null) { d1 += a.d1; d1n++; }
    if (a.d7 !== null) { d7 += a.d7; d7n++; }
    if (a.c1 !== null) { c1 += a.c1; c1n++; if (a.c1 >= 0.5) up++; if (a.c1 <= -0.5) down++; }
    if (a.c7 !== null) { c7 += a.c7; c7n++; }
  }
  return {
    n, rev, avgW: w ? ws / w : (n ? s0 / n : null), avgCardW: w ? wc / w : (n ? sc / n : null), avg: n ? s0 / n : null, avgCard: n ? sc / n : null,
    d1: d1n ? d1 / d1n : null, d7: d7n ? d7 / d7n : null, c1: c1n ? c1 / c1n : null, c7: c7n ? c7 / c7n : null,
    min: n ? min : null, max: n ? max : null, up, down,
  };
}

// Изменение от последнего известного замера до начала периода до конца периода.
// Если история начинается в первый день, используем его замер как начало
// многодневного периода. Без начального значения изменение неизвестно.
export function coinvestPeriodChanges(history) {
  const changes = new Map();
  if (!history?.dates?.length) return changes;
  const start = new Map(history.base.map(([offer, bank, card]) => [offer, [bank, card]]));
  const end = new Map(start);
  const rows = [...history.rows].sort((a,b) => a[1] - b[1]);
  for (const [offer, day, bank, card] of rows) {
    if (day === 0 && history.dates.length > 1 && !start.has(offer)) start.set(offer,[bank,card]);
    end.set(offer,[bank,card]);
  }
  const delta = (before, after) => Number.isFinite(before) && Number.isFinite(after) ? Math.round((after-before)*100)/100 : null;
  for (const [offer, first] of start) {
    const last = end.get(offer);
    changes.set(offer,{ bank:delta(first[0],last[0]),card:delta(first[1],last[1]) });
  }
  return changes;
}

export function summarizeCoinvestChanges(list, changes) {
  let bank = 0, card = 0, banks = 0, cards = 0, up = 0, down = 0;
  for (const item of list) {
    const change = changes.get(item.o);
    if (Number.isFinite(change?.bank)) { bank += change.bank; banks++; }
    if (Number.isFinite(change?.card)) {
      card += change.card; cards++;
      if (change.card >= 0.5) up++;
      if (change.card <= -0.5) down++;
    }
  }
  return {bank:banks ? bank/banks : null,card:cards ? card/cards : null,cards,up,down};
}
