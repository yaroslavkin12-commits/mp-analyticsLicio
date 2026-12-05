import React, { useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { planDays, planPeriod } from '../lib/monthlyPlan';

const SEP = ' / ';
export const marketName = { all: 'Все площадки', ozon: 'Ozon', wb: 'Wildberries' };
const marketColor = { ozon: '#2379f5', wb: '#8b54f7' };
const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const fmt = value => Number.isFinite(value) ? nf.format(value) : '—';
const rub = value => Number.isFinite(value) ? `${fmt(value)} ₽` : '—';
const number = value => Number.isFinite(value) ? `${fmt(value)} шт.` : '—';
const pct = value => Number.isFinite(value) ? `${fmt(value)}%` : '—';
const delta = (a,b) => Number.isFinite(a) && Number.isFinite(b) ? a-b : null;
const sign = (v, display) => Number.isFinite(v) ? `${v > 0 ? '+' : ''}${display(v)}` : '—';
const ratio = (a,b) => Number.isFinite(a) && b > 0 ? a / b * 100 : null;
const clamp = (v,max=100) => Math.min(max, Math.max(0, v ?? 0));
const tone = value => value == null ? '' : value < 0 ? 'op-bad' : 'op-good';
const dayName = date => date ? date.slice(8) + '.' + date.slice(5,7) : '—';

function Trend({ kind, dates, days, month, shown, volumeLabel, daily }) {
  const money = kind === 'mean';
  const display = money ? rub : number;
  const forecast = money ? month.mean : month.forecast;
  let volume = 0, buyouts = 0, payout = 0, goal = 0, volumeKnown = true;
  const compared = days.map((d,i) => {
    const value = money ? d.mean : d.orders;
    const target = money ? d.payoutGoal : d.orderGoal;
    goal += target ?? 0;
    if (d.orders === null) volumeKnown = false;
    else volume += d.orders;
    if (d.buyouts !== null && d.payout !== null) { buyouts += d.buyouts; payout += d.payout; }
    return {
      date: d.date, day: i + 1,
      plan: target === null ? null : money || daily ? target : goal,
      fact: daily ? value : money ? (d.buyouts !== null && buyouts > 0 ? payout / buyouts : null) : volumeKnown ? volume : null,
    };
  });
  const last = compared.findLastIndex(d => d.fact !== null);
  const items = (daily ? compared.slice(shown[0],shown[1]) : compared).map(d => ({
    ...d,
    forecast: !daily && last >= 0 && last < dates.length - 1 && forecast !== null && d.day >= last + 1
      ? compared[last].fact + (forecast - compared[last].fact) * (d.day - last - 1) / (dates.length - last - 1)
      : null,
  }));
  const itemsKnown = items.some(d => d.plan !== null || d.fact !== null);
  const negative = items.some(d => d.fact < 0 || d.forecast < 0);
  return <div className="op-trend">
    <h3>{money ? 'Среднее поступление' : daily ? volumeLabel + ' по дням' : volumeLabel === 'Выкупы' ? 'Накопительные выкупы' : 'Накопительные заказы'} <span>план / факт{daily ? '' : ' / прогноз'}</span></h3>
    <div className="mp-reference-chart" role="img" aria-label={money ? 'График среднего поступления за выкуп' : 'График выполнения плана в штуках'}>
      {itemsKnown ? <ResponsiveContainer width="100%" height="100%"><LineChart data={items} margin={{ top: 8, right: 12, bottom: 1, left: 1 }}>
        <CartesianGrid vertical={false} stroke="var(--a-line)" />
        <XAxis dataKey="day" tick={{fill:'var(--a-ink2)',fontSize:10}} minTickGap={14} />
        <YAxis width={money ? 66 : 42} tick={{fill:'var(--a-ink2)',fontSize:10}} tickFormatter={money ? rub : fmt} allowDecimals={false} domain={money ? ['dataMin', 'dataMax'] : [negative?'auto':0,'auto']} />
        {!daily && last >= 0 && <ReferenceLine x={compared[last].day} stroke="var(--a-ink3)" strokeDasharray="3 4" />}
        <Tooltip labelFormatter={(_, points) => dayName(points?.[0]?.payload?.date)} formatter={display} contentStyle={{background:'var(--a-panel)',color:'var(--a-ink)',borderColor:'var(--a-line2)',borderRadius:8}} />
        <Line dataKey="plan" name="План" dot={false} isAnimationActive={false} stroke="var(--a-ink3)" strokeDasharray="5 4" strokeWidth={2} />
        <Line dataKey="fact" name="Факт" dot={false} isAnimationActive={false} stroke={marketColor.ozon} strokeWidth={2.5} />
        {!daily && <Line dataKey="forecast" name="Прогноз" dot={false} isAnimationActive={false} stroke={marketColor.wb} strokeDasharray="5 4" strokeWidth={2} />}
      </LineChart></ResponsiveContainer> : <div className="op-chart-empty">Пока нет данных</div>}
    </div>
    <div className="op-chart-legend"><span className="plan">План</span><span className="fact">Факт</span>{!daily && <span className="forecast">Прогноз</span>}</div>
  </div>;
}

function Summary({ title, target, actual, forecast, display, progress }) {
  return <div className="op-metric-summary"><h2>{title}</h2><div className="op-stat-grid">
    {[
      ['План', display(target), ''],
      ['Факт', display(actual), ''],
      ['Выполнение', pct(ratio(actual,target)), tone(progress)],
      ['Δ к плану', sign(delta(actual,target), display), tone(delta(actual,target))],
      ['Прогноз месяца', display(forecast), ''],
    ].map(([label,value,className]) => <div key={label} className={`op-stat ${className}`}><span>{label}</span><b>{value}</b></div>)}
  </div></div>;
}

function MarketPanels({ markets, volumeLabel, orderPanel, onMarket }) {
  const sum = markets.reduce((n, m) => n + (m.target?.orders ?? 0), 0);
  return <section className="a-card op-market-panel">
    <h2>{orderPanel ? `Распределение плана · ${volumeLabel.toLowerCase()}` : 'Среднее поступление Ozon / WB'}</h2>
    {orderPanel ? <>
      {sum > 0 && <div className="op-market-stack">{markets.filter(m => m.target?.orders > 0).map(m => <span key={m.id} style={{width:pctExact(m.target.orders/sum*100), background:marketColor[m.id]}}>{m.target.orders / sum >= .12 ? pct(m.target.orders / sum * 100) : ''}</span>)}</div>}
      <div className="op-market-legend">{markets.map(m => <div key={m.id}><i style={{background:marketColor[m.id]}} /><button className="mp-plan-link" onClick={() => onMarket(m.id)}>{marketName[m.id]}</button><b>{number(m.target?.orders)}{sum > 0 && m.target ? ` / ${pct(m.target.orders / sum * 100)}` : ''}</b></div>)}</div>
    </> : <div className="op-market-means">{markets.map(m => {
      const rate = ratio(m.fact.mean,m.target?.payout);
      return <div key={m.id}><div className="op-market-mean-label"><b><button className="mp-plan-link" onClick={() => onMarket(m.id)}>{marketName[m.id]}</button></b><span>Факт: <strong>{rub(m.fact.mean)}</strong></span><span>План: {rub(m.target?.payout)}</span><span className={`op-badge ${tone(delta(m.fact.mean,m.target?.payout))}`}>{pct(rate)}</span></div>
        <div className="op-target-meter"><i style={{width:pctExact(clamp(rate,120)/1.2),background:marketColor[m.id]}} />{m.target && <b title="Цель 100%" />}</div></div>;
    })}</div>}
  </section>;
}
const pctExact = n => `${n}%`;

function TableCells({ target, fact }) {
  return [[target?.orders,fact.orders,number],[target?.payout,fact.mean,rub]].map(([planned,actual,display],i) => {
    const rate = ratio(actual,planned), difference = delta(actual,planned);
    return <React.Fragment key={i}><td>{display(planned)}</td><td>{display(actual)}</td><td><span className={`op-badge ${tone(difference)}`}>{pct(rate)}</span></td><td className={tone(difference)}>{sign(difference,display)}</td><td><div className="op-meter"><span><i style={{width:pctExact(clamp(rate))}} /></span><b>{pct(rate)}</b></div></td></React.Fragment>;
  });
}

function shopsAt(shops, category) {
  return shops.map(s => ({ ...s, daily: s.byPath?.[category] || s.daily.map(d => ({
    date:d.date, orders:d.orders === null ? null : 0, buyouts:d.buyouts === null ? null : 0, payout:d.payout === null ? null : 0,
  })) }));
}

export default function MonthlyPlanBoard({ data, shops, market, category, volume, onMarket, onPath }) {
  const [view,setView] = useState('assortment');
  const [open,setOpen] = useState(new Set());
  const [daily,setDaily] = useState(false);
  const [week,setWeek] = useState(null);
  const { dates, goalsByPath, goals } = data;
  const volumeLabel = volume === 'buyouts' ? 'Выкупы' : 'Заказы';
  const monthlyGoal = goals[market];
  const series = planDays(dates, shops, monthlyGoal, volume);
  const month = planPeriod(series);
  const elapsed = Math.max(0, dates.indexOf(data.to) + 1);
  month.forecast = month.orderDays === elapsed && elapsed > 0 ? Math.round(month.orders * dates.length / elapsed) : null;
  const pace = delta(month.orders, month.goalToDate);
  const weekIndex = week ?? Math.floor(Math.max(0, elapsed - 1) / 7);
  const shown = [weekIndex*7, (weekIndex+1)*7];
  const weekDays = series.slice(...shown), weekFact = planPeriod(weekDays);
  const markets = [...new Set(data.shops.map(s=>s.platform))].map(id => ({
    id, target: goals[id], fact: planPeriod(planDays(dates, data.shops.filter(s=>s.platform===id), goals[id], volume)),
  }));
  const paths = [...new Set(shops.flatMap(s=>Object.keys(s.byPath || {})))].sort((a,b)=>a.localeCompare(b,'ru'));
  const childOf = parent => paths.filter(p => (!parent || p.startsWith(parent+SEP)) && p.split(SEP).length === (parent ? parent.split(SEP).length+1 : 1));
  const toggle = key => setOpen(old=>{const next=new Set(old);next.has(key)?next.delete(key):next.add(key);return next;});
  const row = (key,label,depth,target,fact,children,select) => <tr key={key} className={depth===0?'op-total-row':children?.length?'op-tree-parent':''}>
    <th scope="row"><div className="op-tree-label" style={{paddingLeft:depth*14}}>{children?.length ? <button aria-expanded={open.has(key)} aria-label={(open.has(key)?'Свернуть ':'Раскрыть ')+label} onClick={()=>toggle(key)}>{open.has(key)?'⌄':'›'}</button> : <i />}{select ? <button className="mp-plan-link mp-row-link" onClick={select}>{label}</button> : label}</div></th><TableCells target={target} fact={fact} />
  </tr>;
  const marketRows = (subset,path,depth) => markets.filter(m=>market==='all'||market===m.id).flatMap(m => {
    const key = `market:${path}:${m.id}`, target = goalsByPath[path]?.[m.id], cabinets = subset.filter(s=>s.platform===m.id);
    const childRows = view === 'markets' && cabinets.length > 1 ? cabinets.map(s=>row(s.id,s.label,depth+1,undefined,planPeriod(planDays(dates,[s],null,volume)))) : [];
    return [row(key,marketName[m.id],depth,target,planPeriod(planDays(dates,cabinets,target,volume)),childRows,view==='markets'?()=>onMarket(m.id):null),...(open.has(key)?childRows:[])];
  });
  const tree = (path,depth) => childOf(path).flatMap(p=>{
    const key='path:'+p, subset=shopsAt(shops,p), target=goalsByPath[p]?.[market];
    const children=open.has(key)?(childOf(p).length?tree(p,depth+1):marketRows(subset,p,depth+1)):[];
    return [row(key,p.split(SEP).at(-1),depth,target,planPeriod(planDays(dates,subset,target,volume)),[true],()=>onPath(p)),...children];
  });
  return <>
    <div className="mp-plan-controls mp-reference-tools"><div className="a-seg" role="group" aria-label="Вид графика"><button aria-pressed={!daily} className={!daily?'on':''} onClick={()=>setDaily(false)}>Накопительно</button><button aria-pressed={daily} className={daily?'on':''} onClick={()=>setDaily(true)}>По дням</button></div>
      {daily && <><button className="a-btn" aria-label="Предыдущая неделя" disabled={weekIndex===0} onClick={()=>setWeek(weekIndex-1)}>‹</button><span>{dayName(weekDays[0]?.date)} — {dayName(weekDays.at(-1)?.date)}</span><button className="a-btn" aria-label="Следующая неделя" disabled={shown[1]>=dates.length} onClick={()=>setWeek(weekIndex+1)}>›</button><span>{fmt(weekFact.orders)} / {fmt(weekFact.orderGoal)} шт. · {rub(weekFact.mean)} за выкуп</span></>}
      <small>Данные по {dayName(data.to)}{month.orderDays < elapsed ? ` · ${volumeLabel.toLowerCase()} за ${month.orderDays} из ${elapsed} дней` : ''}{month.financeDays < elapsed ? ` · финансы за ${month.financeDays} из ${elapsed} дней` : ''}</small>
    </div>
    <div className="mp-reference-grid">
      <section className="a-card mp-reference-main"><Summary title={volumeLabel + ', шт.'} target={monthlyGoal?.orders} actual={month.orders} forecast={month.forecast} display={number} progress={pace} /><Trend kind="volume" {...{dates,days:series,month,shown,volumeLabel,daily}} /></section>
      <MarketPanels {...{markets,volumeLabel,onMarket}} orderPanel />
      <section className="a-card mp-reference-main"><Summary title="Среднее поступление на счёт за один выкуп" target={monthlyGoal?.payout} actual={month.mean} forecast={month.mean} display={rub} progress={delta(month.mean,monthlyGoal?.payout)} /><Trend kind="mean" {...{dates,days:series,month,shown,volumeLabel,daily}} /></section>
      <MarketPanels {...{markets,volumeLabel,onMarket}} />
    </div>
    {daily && <details className="a-card mp-plan-section"><summary>Цифры за каждый день</summary><div className="op-scroll"><table className="op-table"><thead><tr><th>Дата</th><th>{volumeLabel} · план</th><th>{volumeLabel} · факт</th><th>За выкуп · цель</th><th>За выкуп · факт</th></tr></thead><tbody>{weekDays.map(d=><tr key={d.date}><td>{dayName(d.date)}</td><td>{fmt(d.orderGoal)}</td><td>{fmt(d.orders)}</td><td>{rub(d.payoutGoal)}</td><td>{rub(d.mean)}</td></tr>)}</tbody></table></div></details>}
    <section className="a-card op-unified-section">
      <div className="op-section-head"><div className="op-view-switch" role="group" aria-label="Разрез таблицы">{[['assortment','По ассортименту'],['markets','По площадкам']].map(([id,label])=><button key={id} className={view===id?'active':''} aria-pressed={view===id} onClick={()=>setView(id)}>{label}</button>)}</div></div>
      <div className="op-scroll"><table className="op-table op-unified"><thead><tr><th rowSpan="2">Наименование</th><th colSpan="5">{volumeLabel}, шт.</th><th colSpan="5">Среднее поступление, ₽ / выкуп</th></tr><tr>{[0,1].flatMap(i=>['План','Факт','Выполнение','Δ к плану','Прогресс'].map(t=><th key={i+t}>{t}</th>))}</tr></thead><tbody>
        {row('all',category || 'Итого по выбранным кабинетам',0,monthlyGoal,month)}
        {view==='assortment' ? tree(category,1) : marketRows(shops,category,1)}
      </tbody></table></div>
    </section>
  </>;
}
