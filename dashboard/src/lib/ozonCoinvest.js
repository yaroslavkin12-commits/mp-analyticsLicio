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
