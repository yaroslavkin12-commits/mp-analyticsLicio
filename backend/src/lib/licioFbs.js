const START = '2026-11-01';
const DAY = 86400000;
const moscowDay = (timestamp = Date.now()) => new Date(new Date(timestamp).getTime() + 3 * 3600000).toISOString().slice(0, 10);
const validDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
function classify(name) {
  const text = name.toLowerCase().replace(/ё/g, 'е');
  if (/скидк/.test(text) && /отгруз/.test(text) && /своеврем|дополнител|срок|время/.test(text)) return 'discount';
  if (/сбор/.test(text) && /увеличенн/.test(text) && /(?:время|времени)/.test(text) && /отгруз/.test(text)) return 'extended';
  if (/просроч/.test(text) && /отгруз/.test(text) && /плат|штраф|обработ|наруш/.test(text)) return 'lateFee';
  if (/отмен/.test(text) && /продавц/.test(text) && /плат|штраф|обработ|наруш/.test(text)) return 'cancelFee';
  if (/операционн.{0,12}ошиб|нарушени.{0,12}FBS/i.test(text)) return 'other';
  // Итог кода 139 за 1–3 декабря совпал с отдельной строкой сборов
  // в кабинете LICIO. В коде 93 есть и отгрузки, и отмены, поэтому без
  // детализации Ozon он остаётся в расходах без деления по подвидам.
  if (text==='penaltyfeeshipmenttimeexceeded') return 'extended';
  if (text==='defectfineerrors') return 'other';
  if (/^defectfine(?:complaint|shipmentdelayrate)$/.test(text)) return 'unclassified';
  if (/отгруз|штраф|просроч|отмен|сторно|пересчет/.test(text)) return 'unclassified';
  return null;
}

// Наибольшие дробные остатки получают по копейке. Знак сторно сохраняется.
function splitCents(cents, weights) {
  if (!weights.length) return [];
  const sum = weights.reduce((s, x) => s + x, 0);
  if (!sum) return null;
  const total = Math.abs(cents);
  const fractions = weights.map(w => total * w / sum);
  const shares = fractions.map(Math.floor);
  const ranked = fractions.map((f, i) => [f - shares[i], i]).sort((a, b) => b[0] - a[0]);
  const remainder = total - shares.reduce((s, x) => s + x, 0);
  ranked.slice(0, remainder).forEach(([, i]) => { shares[i]++; });
  return shares.map(x => Math.sign(cents) * x);
}

function allocate(operation, products) {
  const eligible = products.map((p, i) => [p, i]).filter(([p]) => !operation.sku || p.sku === operation.sku);
  if (eligible.length === 1) return [{ index: eligible[0][1], share: operation.cents, estimated: false }];
  const weights = eligible.map(([p]) => p.valueCents);
  const shares = weights.every(Number.isSafeInteger) ? splitCents(operation.cents, weights) : null;
  if (!shares) return [{ index: null, share: operation.cents, estimated: false }];
  return eligible.map(([, index], i) => ({ index, share: shares[i], estimated: true }));
}

module.exports = { START, DAY, moscowDay, validDay, classify, splitCents, allocate };
