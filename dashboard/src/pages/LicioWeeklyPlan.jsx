import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getLicioWeeklyActual, getLicioWeeklyPlan, saveLicioWeeklyPlan } from '../api';
import { buildLicioWeekly, mainMetrics, platforms, secondaryMetrics } from '../lib/licioWeeklyModel';
import './ads2.css';
import './licioWeekly.css';

const moscowMonth = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date()).slice(0, 7);
const amount = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const show = (value, unit) => Number.isFinite(value) ? (unit === '%' ? decimal : amount).format(value) + (unit === '%' ? '%' : unit ? ' ' + unit : '') : '—';
const fraction = (fact, target) => Number.isFinite(fact) && target > 0 ? Math.round(100 * fact / target) : null;
const dateLabel = date => date ? date.slice(8) + '.' + date.slice(5, 7) : '';
const errorText = error => error.response?.data?.error || error.message;
const inputFields = [...mainMetrics.slice(0, 3), ...secondaryMetrics.slice(0, 4)];

function PlanEditor({ month, categories, initial, initialPlatform, onClose, onSave }) {
  const ref = useRef(null);
  const [platform, setPlatform] = useState(initialPlatform === 'wb' ? 'wb' : 'ozon');
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { ref.current.showModal(); }, []);
  const fields = platform === 'workshop' ? [['plan', 'План', 'шт.'], ['fact', 'Факт', 'шт.']] : inputFields;
  function change(name, key, value) {
    setDraft(old => ({ ...old, [platform]: { ...old[platform], [name]: { ...old[platform][name], [key]: value === '' ? null : Number(value) } } }));
  }
  async function save(event) {
    event.preventDefault();
    setError(''); setSaving(true);
    try {
      const result = await saveLicioWeeklyPlan({ month, ...draft });
      onSave(result.data.data);
    } catch (error) {
      setError(errorText(error));
    } finally { setSaving(false); }
  }
  return <dialog ref={ref} aria-label="План Licio по категориям" onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <form className="lw-editor" onSubmit={save}>
      <div className="lw-details-head"><h3>План по категориям · {month}</h3><button className="a-btn ghost" type="button" disabled={saving} onClick={onClose}>Закрыть</button></div>
      <fieldset disabled={saving}>
        <div className="a-seg lw-filters" role="group" aria-label="Площадка плана">
          {Object.entries({ ozon: 'Ozon', wb: 'WB', workshop: 'Цех · общий' }).map(([id, name]) =>
            <button type="button" key={id} className={id === platform ? 'on' : ''} aria-pressed={id === platform} onClick={() => setPlatform(id)}>{name}</button>)}
        </div>
        <div className="lw-scroll"><table><thead><tr><th>Категория</th>{fields.map(([id, name, unit]) => <th key={id}>{name}, {unit}</th>)}</tr></thead>
          <tbody>{categories.map(name => <tr key={name}><th scope="row">{name}</th>{fields.map(([id, label, unit]) =>
            <td key={id}><input type="number" step={unit === 'шт.' ? 1 : 'any'} min={['margin','roi'].includes(id) ? undefined : 0}
              max={['margin','buyoutRate'].includes(id) ? 100 : undefined} aria-label={name + ' · ' + label} value={draft[platform]?.[name]?.[id] ?? ''}
              placeholder="—" onChange={event => change(name, id, event.target.value)} /></td>)}</tr>)}</tbody></table></div>
        <p className="lw-note">{platform === 'workshop' ? 'План и факт цеха вводятся вручную за месяц.' : 'Начисления рассчитываются из плановых выкупов и среднего поступления. План в штуках распределяется по календарным дням.'}</p>
        <button className="a-btn primary" type="submit">{saving ? 'Сохраняем…' : 'Сохранить план'}</button>
      </fieldset>
      {error && <p className="lw-panel-error" role="alert">{error}</p>}
    </form>
  </dialog>;
}

function WeekChart({ row, weeks, week, setWeek, metric, name, unit }) {
  const current = week === null ? row.month : row.weeks[week];
  const actual = current.fact[metric], target = current.expected[metric];
  const delta = Number.isFinite(actual) && Number.isFinite(target) ? actual - target : null;
  const values = row.weeks.flatMap(w => [w.fact[metric], w.expected[metric] ?? w.plan[metric]]).filter(Number.isFinite);
  const min = Math.min(0, ...values), max = Math.max(1, ...values);
  const position = value => 94 * (value - min) / (max - min);
  const zero = position(0);
  return <section className="a-card lw-insight" aria-label="Динамика выбранной категории">
    <div className="lw-block-head"><h3>{row.name}</h3><span>{week === null ? 'За месяц' : weeks[week].label}</span></div>
    <div className="lw-insight-main"><strong>{show(actual)}</strong><span>{unit} · {name}</span></div>
    <small>План на дату {show(target, unit)}{current.through[metric === 'orders' ? 'orders' : 'finance'] && ' · по ' + dateLabel(current.through[metric === 'orders' ? 'orders' : 'finance'])}{delta !== null && <> · <b className={delta < 0 ? 'lw-lag' : ''}>{delta > 0 ? '+' : ''}{show(delta, unit)}</b></>}</small>
    <div className="lw-legend"><span><i />Факт</span><span><i className="lw-tick" />План</span></div>
    <div className="lw-plot" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }}>{weeks.map((w, index) => {
      const period = row.weeks[index], act = period.fact[metric], target = period.expected[metric] ?? period.plan[metric];
      return <button type="button" key={w.from} aria-pressed={index === week} onClick={() => setWeek(index === week ? null : index)}
        aria-label={w.label + ' · факт ' + show(act, unit) + ' · план ' + show(target, unit)}>
        <b>{show(act)}</b><span className="lw-column" aria-hidden="true">
          {Number.isFinite(act) && <span className="lw-fill" style={{ bottom: Math.min(zero, position(act)) + '%', height: Math.abs(position(act) - zero) + '%' }} />}
          {Number.isFinite(target) && <span className="lw-target" style={{ bottom: position(target) + '%' }} />}
        </span><span>{w.label}</span>
      </button>;
    })}</div>
  </section>;
}

export default function LicioWeeklyPlan({ active = true }) {
  const [month, setMonth] = useState(moscowMonth);
  const [market, setMarket] = useState('all');
  const [metric, setMetric] = useState('orders');
  const [category, setCategory] = useState('');
  const [week, setWeek] = useState(null);
  const [plan, setPlan] = useState(null);
  const [actual, setActual] = useState(null);
  const [editing, setEditing] = useState(false);
  const [planError, setPlanError] = useState('');
  const [actualError, setActualError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setPlan(null); setActual(null); setPlanError(''); setActualError('');
    getLicioWeeklyPlan(month, controller.signal).then(result => {
      if (!controller.signal.aborted) setPlan(result.data.data);
    }).catch(error => { if (!controller.signal.aborted) setPlanError(errorText(error)); });
    getLicioWeeklyActual(month, controller.signal).then(result => {
      if (!controller.signal.aborted) setActual(result.data.data);
    }).catch(error => { if (!controller.signal.aborted) setActualError(errorText(error)); });
    return () => controller.abort();
  }, [active, month, reload]);

  const model = useMemo(() => buildLicioWeekly(month, plan?.categories || [], plan?.plan, actual, market), [month, plan, actual, market]);
  const [, metricName, unit] = mainMetrics.find(([id]) => id === metric);
  const selected = model.rows.find(row => row.id === category) || model.total;
  const detail = selected.month;
  const wb = actual?.markets.wb;
  const onlyWbOrders = market !== 'ozon' && actual?.to && (!wb?.financialPayout || !wb?.finance?.mx || wb.finance.mx < actual.to);
  const weeks = model.weeks.map(w => ({ ...w, label: w.label + ' · ' + w.from.slice(5, 7) }));

  return <div className="mpui licio-weekly">
    <header className="a-top lw-header"><h1>План / факт</h1>
      <div className="lw-header-actions"><label>Месяц <input type="month" value={month} onChange={event => {
        if (event.target.value) { setMonth(event.target.value); setWeek(null); setCategory(''); }
      }} /></label></div>
      <div className="a-seg lw-filters" role="group" aria-label="Площадка">
        {Object.entries(platforms).map(([id, name]) => <button type="button" key={id} className={market === id ? 'on' : ''} aria-pressed={market === id} onClick={() => setMarket(id)}>{name}</button>)}
      </div>
      <button type="button" className="a-btn primary" disabled={!plan} onClick={() => setEditing(true)}>Настроить план</button>
      <small className="lw-status">{actual?.to ? 'Закрытые дни по ' + dateLabel(actual.to) : !actual && !actualError ? 'Загружаем факт…' : 'Нет завершённых дней'}</small>
    </header>
    {(planError || actualError) && <p className="lw-panel-error" role="alert">{[planError, actualError].filter(Boolean).join(' · ')} <button type="button" onClick={() => setReload(x => x + 1)}>Повторить</button></p>}
    <div className="lw-kpis" aria-label="Итого за месяц">{mainMetrics.map(([key, name, unit]) => {
      const month = model.total.month, score = fraction(month.fact[key], month.expected[key]);
      return <div className="a-kpi lw-kpi" key={key}><small>{name}</small><strong>{show(month.fact[key])} <span>{unit}</span></strong>
        <small><span>План месяца {show(month.plan[key])}</span>{score !== null && <b className={score < 90 ? 'lw-lag' : ''}>{score}% на дату</b>}</small></div>;
    })}</div>
    {onlyWbOrders && <p className="lw-note">Начисления WB пока не покрывают весь выбранный период. Общий факт рассчитан по совпадающим датам. Дата расчёта показана рядом с графиком.</p>}
    <div className="lw-workspace">
      <section className="a-card lw-board" aria-label="План по неделям">
        <div className="lw-block-head"><h3>Как идём по неделям</h3>
          <div className="a-seg lw-metrics" role="group" aria-label="Недельный показатель">
            {mainMetrics.map(([id, name]) => <button type="button" className={metric === id ? 'on' : ''} aria-pressed={metric === id}
              onClick={() => setMetric(id)} key={id}>{name}</button>)}
          </div>
        </div>
        <small>Факт от плана на дату · отставание ниже 90%</small>
        <div className="lw-scroll"><table><thead><tr><th scope="col">Категория</th>{weeks.map(w => <th scope="col" key={w.from}>{w.label}</th>)}<th scope="col">Месяц</th></tr></thead>
          <tbody>{[...model.rows, model.total].map(row => <tr key={row.id} className={row.id ? '' : 'lw-total'}>
            <th scope="row"><button type="button" aria-pressed={row.id === category} onClick={() => { setCategory(row.id); setWeek(null); }}>{row.name}</button></th>
            {[...row.weeks, row.month].map((period, index) => {
              const selectedWeek = index === weeks.length ? null : index;
              const value = period.fact[metric], score = fraction(value, period.expected[metric]);
              return <td key={index}><button type="button" className={score !== null && score < 90 ? 'lw-lag' : ''}
                aria-pressed={category === row.id && week === selectedWeek} aria-label={row.name + ' · ' + (weeks[index]?.label || 'месяц') + ' · факт ' + show(value, unit) + ' · план на дату ' + show(period.expected[metric], unit)}
                onClick={() => { setCategory(row.id); setWeek(selectedWeek); }}>{score !== null ? score + '%' : show(value)}</button></td>;
            })}
          </tr>)}</tbody></table></div>
      </section>
      <WeekChart row={selected} weeks={weeks} week={week} setWeek={setWeek} metric={metric} name={metricName} unit={unit} />
    </div>
    <section className="a-card lw-details" aria-label="Показатели выбранной категории">
      <div className="lw-details-head"><h3>{selected.name} · показатели за месяц</h3><span>{platforms[market]}</span></div>
      <div className="lw-detail-grid">{[...mainMetrics, ...secondaryMetrics].map(([key, name, unit]) =>
        <div className="lw-detail-cell" key={key}><small>{name}{key === 'workshop' ? ' · обе площадки' : ''}</small>
          <strong>{show(detail.fact[key], unit)}</strong><small>План {show(detail.plan[key], unit)}</small></div>)}</div>
    </section>
    {editing && plan && <PlanEditor month={month} categories={plan.categories} initial={plan.plan} initialPlatform={market}
      onClose={() => setEditing(false)} onSave={saved => { setPlan({ ...plan, plan: saved }); setEditing(false); }} />}
  </div>;
}
