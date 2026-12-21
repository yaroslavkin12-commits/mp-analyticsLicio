import { ozonCoinvestStats as stats, coinvestPeriodChanges, summarizeCoinvestChanges } from '../lib/ozonCoinvest';
import DateRangePicker from '../components/DateRangePicker';
import QuickPeriods from '../components/QuickPeriods';
import { createPortal } from 'react-dom';
import CategoryNav from '../components/CategoryNav';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import ArtSearch, { artMatch, isExactArt } from '../components/ArtSearch';
import dayjs from 'dayjs';
import { getDiscountOverview, getDiscountHistory, getAdsGroups, addAdsGroup, assignAdsGroup } from '../api';
import { fmtInt, Delta, naturalCompare, shortModel, CAT_COLORS, ChartPane, niceScale, useTip, groupColorMap, AddToGroup } from './AdsStats2';
import './ads2.css';
import './sales.css';

// ─────────────────────────────────────────────────────────────────────────
// Соинвест Ozon по категориям: категория → подкатегория → артикул.
// Средний Соинвест считается с весом по выручке за 30 дней (так он
// показывает, сколько реально даёт Ozon на продажах), рядом — простое
// среднее, изменение за сутки и неделю, разброс и цены по артикулу.
// Цены собирает расширение браузера «Соинвест Ozon» (см. browser-extension/).
// ─────────────────────────────────────────────────────────────────────────

const SEP = ' / ';
const OTHER = 'var(--a-ink3)';
const pct = v => (v === null || v === undefined || !Number.isFinite(v)) ? '—' : `${v.toFixed(1).replace('.', ',')}%`;
const PeriodDelta = ({value}) => Number.isFinite(value) ? <Delta value={value} unit="pp" goodWhen="up" /> : <span className="muted">—</span>;

// График СПП по дням для выбранного набора товаров (среднее с весом по
// выручке за 30 дней): две линии — с Ozon Картой и по картам других банков.
function SppChart({ hist, list, tip }) {
  const [hover, setHover] = useState(null);
  const series = useMemo(() => {
    if (!hist) return null;
    const weight = new Map(list.map(a => [a.o, a.revenue30 || 1]));
    const N = hist.dates.length;
    const cur = new Map();
    for (const [o, p, pc] of hist.base) if (weight.has(o)) cur.set(o, [p, pc]);
    const byDay = Array.from({ length: N }, () => []);
    for (const r of hist.rows) if (weight.has(r[0])) byDay[r[1]].push(r);
    const card = [], bank = [];
    for (let d = 0; d < N; d++) {
      for (const [o, , p, pc] of byDay[d]) cur.set(o, [p, pc]);
      let w = 0, sp = 0, sc = 0;
      for (const [o, [p, pc]] of cur) { const k = weight.get(o); w += k; sp += k * p; sc += k * (pc ?? p); }
      bank.push(w ? sp / w : null); card.push(w ? sc / w : null);
    }
    return { card, bank };
  }, [hist, list]);
  if (!series) return <div className="a-empty">Загрузка истории…</div>;
  const nums = [...series.card, ...series.bank].filter(v => v !== null);
  if (!nums.length) return <div className="a-empty">История появится после нескольких сборов цен расширением.</div>;
  const scale = niceScale(Math.min(...nums), Math.max(...nums), true);
  const S = [
    { key: 'card', label: 'СПП с Ozon Картой', fmt: 'pct', color: 'var(--a-accent)', kind: 'line', side: 'left', values: series.card, scale },
    { key: 'bank', label: 'СПП: другие банки', fmt: 'pct', color: 'var(--a-spend)', kind: 'line', side: 'left', values: series.bank, scale },
  ];
  return (
    <>
      <ChartPane dates={hist.dates} series={S} events={[]} tip={tip} height={220} showX onHover={setHover} hoverIdx={hover} />
      <div className="s-legend">{S.map(x => <span key={x.key}><i style={{ background: x.color }} />{x.label}</span>)}</div>
    </>
  );
}

export default function SoinvestCats({ cabinet, active = true, headerTarget }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sel, setSel] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(() => new Set());
  const [sort, setSort] = useState({ key: 'rev', dir: -1 });
  const [historyResult, setHist] = useState(null);
  const [histFrom,setHistFrom]=useState(dayjs().subtract(29,'day').format('YYYY-MM-DD'));
  const [histTo,setHistTo]=useState(dayjs().format('YYYY-MM-DD'));
  const [histError,setHistError]=useState('');
  const [groupsData, setGroupsData] = useState({ groups: [], members: {} });
  const [group, setGroup] = useState('');
  const [newGroup, setNewGroup] = useState(null);
  const requestId = useRef(0);
  const tip = useTip();
  const historyKey = JSON.stringify([cabinet,histFrom,histTo]);
  const hist = historyResult?.key === historyKey ? historyResult.data : null;
  const changes = useMemo(() => coinvestPeriodChanges(hist),[hist]);
  useEffect(() => { let cancelled=false;setHist(null);setHistError('');getDiscountHistory(cabinet,{dateFrom:histFrom,dateTo:histTo}).then(r=>{if(!cancelled)setHist({key:historyKey,data:r.data.data});}).catch(e=>{if(!cancelled){setHistError(e.response?.data?.error || 'История не загрузилась');setHist({key:historyKey,data:{dates:[],rows:[],base:[]}});}});return()=>{cancelled=true;};},[cabinet,histFrom,histTo,historyKey]);
  useEffect(() => { getAdsGroups(cabinet).then(r => setGroupsData(r.data.data || { groups: [], members: {} })).catch(() => {}); }, [cabinet]);

  const load = useCallback(() => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    setData(prev => prev?.cabinet === cabinet ? prev : null);
    getDiscountOverview(cabinet).then(r => {
      if (id !== requestId.current) return;
      const payload = r.data?.data;
      if (r.data?.success !== true || !Array.isArray(payload?.items) || payload.cabinet !== cabinet) {
        throw new Error('Сервер вернул некорректный ответ. Нажмите «Повторить загрузку».');
      }
      setData(payload);
    }).catch(e => { if (id === requestId.current) setError(e.response?.data?.error || e.message || 'Не удалось связаться с сервером'); })
      .finally(() => { if (id === requestId.current) setLoading(false); });
  }, [cabinet]);
  useEffect(() => {
    // Раздел остаётся в памяти при переходах: загружаем при каждом открытии,
    // чтобы результат фоновой попытки не оставался на странице навсегда.
    if (active) load();
    return () => { requestId.current++; };
  }, [load, active]);

  const items = useMemo(() => (data?.items || []).map(a => ({ ...a, parts: a.cat.split(SEP), short: shortModel(a.n) || a.n })), [data]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(a => (!sel || a.cat === sel || a.cat.startsWith(sel + SEP)) && (!group || groupsData.members[a.o] === group)
      && artMatch(a.o, a.n, q));
  }, [items, sel, search, group, groupsData]);
  const groupColors = useMemo(() => groupColorMap(groupsData.groups), [groupsData]);
  const tops = useMemo(() => {
    // Тот же порядок (и цвета), что в «Аналитике продаж».
    const rank = new Map(['Чехлы', 'Дефлекторы', 'Утеплители', 'Аксессуары'].map((x, i) => [x, i]));
    return [...new Set(items.map(a => a.parts[0]))].sort((x, y) => ((rank.has(x) ? rank.get(x) : 99) - (rank.has(y) ? rank.get(y) : 99)) || naturalCompare(x, y));
  }, [items]);

  if (loading && !data) return <div className="mpui"><div className="a-empty" style={{ padding: 40, textAlign: 'center' }}>Загрузка…</div></div>;

  const last = data?.lastCheckedAt ? dayjs(data.lastCheckedAt) : null;
  const ageH = last ? dayjs().diff(last, 'minute') / 60 : null;
  const loadError = error && <div className="a-card" role="alert" style={{ padding: 16, marginBottom: 12 }}>
    <b>Не удалось загрузить Соинвест с сервера.</b>
    <div style={{ margin: '6px 0', color: 'var(--a-ink3)' }}>{error}</div>
    <div style={{ marginBottom: 10 }}>Расширение на этом компьютере не требуется. Данные хранятся на сервере; проверьте соединение и блокировщики запросов.</div>
    <button type="button" className="a-btn" onClick={load} disabled={loading}>{loading ? 'Загрузка…' : 'Повторить загрузку'}</button>
  </div>;
  if (!items.length) {
    if (error) return <div className="mpui">{loadError}</div>;
    return (
      <div className="mpui">
        <div className="a-card" style={{ padding: 22, lineHeight: 1.6 }}>
          <b>Данных о Соинвесте по этому кабинету пока нет.</b><br />
          Цену на витрине с учётом Соинвеста Ozon отдаёт только кабинет продавца, а запросы с серверов Ozon блокирует.
          Поэтому цены собирает маленькое расширение браузера «Соинвест Ozon» — в том браузере, где вы вошли в seller.ozon.ru.
          Оно раз в час собирает цены доступных магазинов и сохраняет их на сервере. Сохранённые цены доступны с любого компьютера — устанавливать расширение для просмотра не нужно. Как поставить — в файле README рядом с расширением.
          <div style={{ marginTop: 10 }}><button type="button" className="a-btn" onClick={load} disabled={loading}>{loading ? 'Загрузка…' : 'Обновить данные'}</button></div>
        </div>
      </div>
    );
  }

  const depth = sel ? sel.split(SEP).length : 0;
  const all = stats(filtered);
  const selectedChanges = summarizeCoinvestChanges(filtered,changes);
  const dateFormat = histFrom.slice(0,4) === histTo.slice(0,4) ? 'DD.MM' : 'DD.MM.YYYY';
  const periodLabel = `${dayjs(histFrom).format(dateFormat)}–${dayjs(histTo).format(dateFormat)}`;
  const groupBy = (list, d) => {
    const m = new Map();
    for (const a of list) { const k = a.parts[d]; if (!k) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(a); }
    return m;
  };
  const sortVal = (st, a) => {
    switch (sort.key) {
      case 'avg': return st.avgW ?? -1; case 'card': return st.avgCardW ?? -1; case 'd1': return st.c1 ?? -999; case 'd7': return st.c7 ?? -999; case 'period': return st.period ?? -999; case 'n': return st.n;
      default: return st.rev + (a ? 0 : 0);
    }
  };
  const rows = [];
  const comparePeriod = (a,b) => Number.isFinite(a) && Number.isFinite(b) ? (a-b)*sort.dir : Number.isFinite(a) ? -1 : Number.isFinite(b) ? 1 : 0;
  const sortArts = l => [...l].sort((x, y) => sort.key === 'period' ? comparePeriod(changes.get(x.o)?.card,changes.get(y.o)?.card) : (sort.key === 'avg' ? y.pct - x.pct : sort.key === 'card' ? y.pctCard - x.pctCard : sort.key === 'd1' ? (y.c1 ?? -999) - (x.c1 ?? -999) : y.revenue30 - x.revenue30));
  const pushLevel = (list, d, prefix) => {
    const m = groupBy(list, d);
    const groups = [...m.entries()].map(([k, l]) => ({ k, l, st: {...stats(l), period:summarizeCoinvestChanges(l,changes).card} })).sort((x, y) => sort.key === 'period' ? comparePeriod(x.st.period,y.st.period) : (sortVal(x.st) - sortVal(y.st)) * sort.dir);
    groups.forEach(({ k, l, st }, gi) => {
      const path = prefix ? prefix + SEP + k : k;
      const isOpen = open.has(path);
      const color = d === 0 ? (CAT_COLORS[tops.indexOf(k)] || OTHER) : null;
      rows.push(
        <tr key={'c' + path} className={`row s-cat d${d - depth} ${isOpen ? 'open' : ''}`} onClick={() => setOpen(p => { const n = new Set(p); n.has(path) ? n.delete(path) : n.add(path); return n; })}>
          <td><div className="a-art" style={{ paddingLeft: (d - depth) * 16 }}><span className="a-chev">▶</span>{color && <i className="s-dot" style={{ background: color }} />}<span className="s-cname">{k}</span><span className="a-hint">{l.length}</span>
            <button type="button" className="s-focus" title="Показать только эту категорию" onClick={e => { e.stopPropagation(); setSel(path); }}>⌕</button></div></td>
          <td className="r"><b className="n">{pct(st.avgW)}</b></td>
          <td className="r"><b className="n sv-card">{pct(st.avgCardW)}</b></td>
          <td className="r"><Delta value={st.c1} unit="pp" goodWhen="up" /></td>
          <td className="r"><Delta value={st.c7} unit="pp" goodWhen="up" /></td>
          <td className="r"><PeriodDelta value={st.period} /></td>
          <td className="n r muted">{pct(st.min)} – {pct(st.max)}</td>
          <td className="n r">{fmtInt(st.rev)}</td>
          <td colSpan={4} />
        </tr>
      );
      if (!isOpen) return;
      const deeper = l.some(a => a.parts.length > d + 1);
      if (deeper) pushLevel(l, d + 1, path);
      else sortArts(l).slice(0, 200).forEach(a => rows.push(artRow(a, (d - depth + 1) * 16 + 14)));
    });
  };
  const changeGroup = async (offer, target) => {
    try { const r = await assignAdsGroup(cabinet, offer, target); setGroupsData(r.data.data); }
    catch (error) { window.alert(error.response?.data?.error || 'Не удалось сохранить состав группы'); }
  };
  function artRow(a, indent, showCat) {
    return (
          <tr key={'a' + a.o} className="s-art">
            <td><div className="a-art" style={{ paddingLeft: indent }}><div style={{ minWidth: 0 }}><div className="id">{a.o}
              {groupsData.members[a.o] && <i className="s-dot" style={{ background: groupColors[groupsData.members[a.o]], marginLeft: 6 }} title={(groupsData.groups.find(g => g.id === groupsData.members[a.o]) || {}).name} />}</div>
              <div className="model" title={a.n}>{showCat ? `${a.short} · ${a.cat}` : a.short}</div></div>
              {groupsData.groups.length > 0 && <select className="a-sel" aria-label={`Группа артикула ${a.o}`} value={groupsData.members[a.o] || ''} onChange={e => changeGroup(a.o, e.target.value || null)}>
                <option value="">Без группы</option>
                {groupsData.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>}
            </div></td>
            <td className="r"><b className="n">{pct(a.pct)}</b></td>
            <td className="r"><b className="n sv-card">{pct(a.pctCard)}</b></td>
            <td className="r"><Delta value={a.c1} unit="pp" goodWhen="up" /></td>
            <td className="r"><Delta value={a.c7} unit="pp" goodWhen="up" /></td>
            <td className="r"><PeriodDelta value={changes.get(a.o)?.card} /></td>
            <td />
            <td className="n r">{fmtInt(a.revenue30)}</td>
            <td className="n r">{fmtInt(a.seller)}</td>
            <td className="n r">{fmtInt(a.site)}</td>
            <td className="n r sv-card">{a.card ? fmtInt(a.card) : '—'}</td>
            <td className="r a-hint">{a.schema || ''}</td>
          </tr>
    );
  }
  // При поиске — сразу список найденных артикулов с ценами, без раскрытия категорий.
  if (search.trim() || group || (sel && !filtered.some(a => a.parts.length > depth))) sortArts(filtered).slice(0, 300).forEach(a => rows.push(artRow(a, 0, true)));
  else pushLevel(filtered, depth, sel);

  const TH = (k, t) => <th className={`r ${k ? 'sortable' : ''} ${sort.key === k ? 'sorted' : ''}`} onClick={() => k && setSort(p => p.key === k ? { key: k, dir: -p.dir } : { key: k, dir: -1 })}>{t}{sort.key === k ? (sort.dir < 0 ? ' ↓' : ' ↑') : ''}</th>;

  const headerTools = (
    <div className="soinvest-tools">
        <ArtSearch value={search} onChange={setSearch} options={items} style={{ minWidth: 220 }} />
        <span className="a-fresh" style={{ marginLeft: 0 }}>
          <span className={`a-dot ${ageH === null ? 'bad' : ageH > 6 ? 'bad' : ageH > 2 ? 'warn' : ''}`} />
          {last ? `Цены обновлены ${last.format('DD.MM HH:mm')}` : 'Цены ещё не собирались'}
        </span>
        <button type="button" className="a-btn" onClick={load} disabled={loading} title="Загрузить сохранённые на сервере цены; расширение на этом компьютере не требуется">{loading ? 'Загрузка…' : 'Обновить'}</button>
      </div>
  );

  return (
    <div className="mpui">
      {loadError}
      {headerTarget ? createPortal(headerTools,headerTarget) : headerTools}
      <CategoryNav tops={tops} value={sel} onChange={setSel} childrenOf={path=>[...new Set(items.filter(a=>a.cat.startsWith(path+SEP)).map(a=>a.parts[path.split(SEP).length]).filter(Boolean))]} groups={<>
          <span className="a-hint" style={{ marginRight: 4 }}>Группы:</span>
          <button type="button" className={`a-tab ${!group ? 'on' : ''}`} onClick={() => setGroup('')}>Все товары</button>
          {groupsData.groups.map(g => (
            <button key={g.id} type="button" className={`a-tab ${group === g.id ? 'on' : ''}`} onClick={() => setGroup(group === g.id ? '' : g.id)}>
              <i className="s-dot" style={{ background: groupColors[g.id] }} />{g.name}<span className="c">{Object.values(groupsData.members).filter(x => x === g.id).length}</span>
            </button>
          ))}

      </>} actions={<>
          {newGroup === null ? (
            <button type="button" className="a-tab add" onClick={() => setNewGroup('')}>+ Группа</button>
          ) : (
            <form style={{ display: 'flex', gap: 6 }} onSubmit={e => { e.preventDefault(); const n = newGroup.trim(); if (!n) return; addAdsGroup(cabinet, n).then(r => { const created = r.data.data.groups.filter(g => g.name === n.slice(0, 100) && !groupsData.groups.some(old => old.id === g.id)).at(-1); setGroupsData(r.data.data); if (created) setGroup(created.id); setNewGroup(null); }).catch(err => window.alert(err.response?.data?.error || 'Не удалось создать группу')); }}>
              <input className="a-input" autoFocus value={newGroup} onChange={e => setNewGroup(e.target.value)} placeholder="Название группы" onKeyDown={e => { if (e.key === 'Escape') setNewGroup(null); }} style={{ padding: '5px 10px' }} />
              <button type="submit" className="a-btn" disabled={!newGroup.trim()}>Создать</button>
            </form>
          )}
      </>} />
      {group && <div className="a-bar">
        <AddToGroup allowScoped catalog={items.map(a => ({ offerId: a.o, productName: a.n }))} exclude={Object.entries(groupsData.members).filter(([, g]) => g === group).map(([o]) => o)}
          onPick={o => changeGroup(o, group)} />
      </div>}
      <div className="a-hint" style={{ marginTop: -8 }}>Группы общие с вкладкой «Реклама»: созданная здесь группа появится и там.</div>

      <div className="a-bar" style={{gap:8,flexWrap:'wrap'}}>
        <b>Период изменения СПП</b>
        <QuickPeriods from={histFrom} to={histTo} onChange={(f,t)=>{setHistFrom(f);setHistTo(t);}} periods={[1,7,14,30,90]}/>
        <DateRangePicker from={histFrom} to={histTo} onChange={(f,t)=>{setHistFrom(f);setHistTo(t);}}/>
        <span className="a-hint">{hist ? `Сопоставимых товаров: ${fmtInt(selectedChanges.cards)} из ${fmtInt(filtered.length)}` : 'Загружаем историю…'}</span>
      </div>

      <div className="a-kpis s-kpis">
        <div className="a-kpi"><span className="lbl">СПП с Ozon Картой (по выручке)</span><span className="val n sv-card">{pct(all.avgCardW)}</span>
          <span className="sub"><PeriodDelta value={selectedChanges.card} /> за {periodLabel} · <Delta value={all.c1} unit="pp" goodWhen="up" /> за сутки</span></div>
        <div className="a-kpi"><span className="lbl">СПП по картам других банков</span><span className="val n">{pct(all.avgW)}</span>
          <span className="sub"><PeriodDelta value={selectedChanges.bank} /> за {periodLabel} · простое среднее {pct(all.avg)}</span></div>
        <div className="a-kpi"><span className="lbl">Товаров с СПП</span><span className="val n">{fmtInt(filtered.filter(a => a.pctCard >= 0.05).length)} <small className="s-of">из {fmtInt(filtered.length)}</small></span>
          <span className="sub">разброс (Ozon Карта) {pct(all.min)} – {pct(all.max)}</span></div>
        <div className="a-kpi"><span className="lbl">Изменилось за период</span><span className="val n">{selectedChanges.cards ? fmtInt(selectedChanges.up + selectedChanges.down) : '—'}</span>
          <span className="sub"><span style={{ color: 'var(--a-good)' }}>▲ {selectedChanges.cards ? selectedChanges.up : '—'}</span> · <span style={{ color: 'var(--a-bad)' }}>▼ {selectedChanges.cards ? selectedChanges.down : '—'}</span> (на 0,5 п.п. и больше)</span></div>
      </div>

      <div className="a-card" style={{ padding: 14 }}>
        <div className="a-bar" style={{ marginBottom: 8 }}>
          <b style={{ fontSize: 14 }}>Как менялся СПП{group ? ` · ${(groupsData.groups.find(g => g.id === group) || {}).name || ''}` : sel ? ` · ${sel.split(SEP).pop()}` : ''}</b>
          <span className="a-hint">среднее по выбранным товарам с весом по выручке за 30 дней</span>
          <span className="a-hint" style={{marginLeft:'auto'}}>{periodLabel}</span>
        </div>
        {histError && <div className="c-msg bad">{histError}</div>}
        {hist?.available?.mn && <div className="a-hint">История сохранена с {dayjs(hist.available.mn).format('DD.MM.YYYY')} · снимки накапливаются при сборе цен</div>}
        <SppChart hist={hist} list={filtered} tip={tip} />
      </div>

      <div className={`a-card ${loading ? 'a-loading' : ''}`}>
        <div className="a-scroll">
          <table className="a-t s-tree">
            <thead><tr>
              <th>Категория / артикул</th>{TH('avg', 'СПП: другие банки')}{TH('card', 'СПП: Ozon Карта')}{TH('d1', 'За сутки')}{TH('d7', 'За неделю')}{TH('period', `Δ ${periodLabel}`)}{TH(null, 'Разброс')}
              {TH('rev', 'Выручка 30 дн, ₽')}{TH(null, 'Цена реализации')}{TH(null, 'Цена: другие банки')}{TH(null, 'Цена: Ozon Карта')}{TH(null, 'Схема')}
            </tr></thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      </div>
      {tip.node}
      <div className="a-hint" style={{ lineHeight: 1.5 }}>
        СПП (Соинвест) = (цена реализации − цена клиента) / цена реализации, в двух уровнях: по картам других банков и с Ozon Картой.
        Цена берётся по схеме доставки, где товар в наличии (её и видит покупатель). В строках категорий — среднее с весом по выручке за 30 дней.
        Изменение за выбранный период — разница между известными замерами в начале и конце периода, в п.п.; для категории — среднее изменение сопоставимых артикулов.
        На сайте цена может отличаться на ~0,5–1% в зависимости от адреса доставки покупателя.
      </div>
    </div>
  );
}
