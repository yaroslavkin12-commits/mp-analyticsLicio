import React, { useEffect, useMemo, useState } from 'react';
import { getMonthlyPlan, savePlanDirections } from '../api';
import dayjs from 'dayjs';
import { combinePlanComparisons, formatPlanValue, monthsInRange, moscowDate, PLAN_METRICS, preparePlanComparison } from '../lib/planComparison';

const SEP = ' / ';
const inPath = (path, parent) => path === parent || path.startsWith(parent + SEP);
const displayPath = path => path.split(SEP).join(' › ');
const metric = id => PLAN_METRICS.find(m => m.id === id);
const format = (value, id) => formatPlanValue(value, metric(id));
const percent = (actual, plan) => Number.isFinite(actual) && plan > 0 ? Math.round(actual / plan * 100) : null;
const tone = value => value == null ? '' : value >= 0 ? 'op-direction-good' : 'op-direction-bad';

export function useDirectionReports({ enabled, groups, from, to, bundle, refresh }) {
  const paths = [...new Set(groups.flatMap(group => group.paths))];
  const key = JSON.stringify([paths, from, to, bundle, refresh]);
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!enabled || !paths.length) return;
    const controller = new AbortController();
    const months = monthsInRange(from, to);
    if (months.length > 12) return;
    const reports = new Map(), errors = new Map();
    async function read() {
      for (let i = 0; i < paths.length && !controller.signal.aborted; i++) {
        const path = paths[i];
        try {
          const result = [];
          for (let j = 0; j < months.length && !controller.signal.aborted; j += 2) {
            result.push(...await Promise.all(months.slice(j,j+2).map(month => getMonthlyPlan({ bundle, month, category:path, layout:'table' },controller.signal))));
          }
          reports.set(path,result.map(response => response.data.data));
        } catch (error) { errors.set(path,error.response?.data?.error || error.message); }
        if (!controller.signal.aborted) setState({key,reports:new Map(reports),errors:new Map(errors)});
      }
    }
    read();
    return () => controller.abort();
  }, [enabled, key]);
  return state?.key === key ? state : { reports:new Map(), errors:new Map() };
}

export function useDirectionComparisons(reports) {
  return useMemo(() => {
    const cache = new Map();
    return (paths, scope) => {
      if (!paths.length || paths.some(path => !reports.has(path))) return null;
      const comparisons = paths.map(path => {
        const key = JSON.stringify([path,scope]);
        if (!cache.has(key)) cache.set(key,preparePlanComparison(reports.get(path),path,scope));
        return cache.get(key);
      });
      return comparisons.length === 1 ? comparisons[0] : combinePlanComparisons(comparisons);
    };
  }, [reports]);
}

function Meter({ value, status }) {
  return <div className={`op-direction-meter ${tone(status)}`}><i style={{width: `${Math.min(100,Math.max(0,value ?? 0))}%`}} /></div>;
}

export function DirectionValues({ compare, dates, compact = false, forecast = false }) {
  if (!compare) return <span className="a-hint">Загружаем данные…</span>;
  const buyouts = compare(metric('buyouts'), dates), payout = compare(metric('payout'), dates);
  const qtyPercent = percent(buyouts.fact, buyouts.plan);
  const payoutPercent = percent(payout.fact, payout.plan);
  const pace = percent(buyouts.closedFact,buyouts.elapsedPlan);
  const today = moscowDate();
  const fullCurrentMonth = dates[0] === today.slice(0,7) + '-01' && dates.length === dayjs(today).daysInMonth();
  const completedDays = dates.filter(date => date < today).length;
  const estimate = forecast && fullCurrentMonth && completedDays > 0;
  const projectedQty = estimate && !buyouts.closedPartial && Number.isFinite(buyouts.closedFact) ? Math.round(buyouts.closedFact * dates.length / completedDays) : null;
  const projectedMean = estimate && !payout.closedPartial && Number.isFinite(payout.closedFact) ? payout.closedFact : null;
  return <div className={`op-direction-values${compact ? ' compact' : ''}`}>
    <div><small>Выкупы, шт.</small><strong title={buyouts.partial ? 'Показаны доступные выкупы за период' : undefined}>{format(buyouts.fact,'buyouts')} <em>/ {format(buyouts.plan,'buyouts')}</em></strong><Meter value={qtyPercent} status={buyouts.difference}/><small className={tone(buyouts.difference)}>{buyouts.difference == null ? 'Темп —' : `${pace == null ? '' : pace + '% темпа · '}${formatPlanValue(buyouts.difference,metric('buyouts'),true)} шт. к плану на дату`}</small>{estimate && <small className="op-direction-forecast">Прогноз месяца <b>{format(projectedQty,'buyouts')} шт.</b></small>}</div>
    <div><small>Поступление за выкуп, ₽</small><strong title={payout.partial ? 'Среднее рассчитано по доступным начислениям' : undefined}>{format(payout.fact,'payout')} <em>/ {format(payout.plan,'payout')}</em></strong><Meter value={payoutPercent} status={payout.difference}/><small className={tone(payout.difference)}>{payout.difference == null ? 'Отклонение —' : `${payoutPercent == null ? '' : payoutPercent+'% цели · '}${formatPlanValue(payout.difference,metric('payout'),true)} ₽ к цели`}</small>{estimate && <small className="op-direction-forecast">Прогноз месяца <b>{format(projectedMean,'payout')} ₽</b></small>}</div>
  </div>;
}

export function DirectionOverview({ groups, selected, category, onSelect, onCategory, compare, scope, dates, errors }) {
  const current = groups.find(group => group.id === selected);
  const status = paths => !paths.length ? 'Добавьте категории' : paths.some(path => errors.has(path)) ? 'Не удалось загрузить часть данных' : null;
  return <>
    {groups.length > 1 && <div className="op-directions-board" aria-label="Направления бизнеса">
      {groups.map(group => <button type="button" className={`a-card op-direction-card${selected === group.id ? ' selected' : ''}`} key={group.id} aria-pressed={selected === group.id} onClick={() => onSelect(group.id)}>
        <div className="op-direction-title"><b>{group.name}</b><span>{group.paths.length} кат.</span></div>
        {status(group.paths) ? <span className="a-hint">{status(group.paths)}</span> : <DirectionValues compare={compare(group.paths,scope)} dates={dates} compact />}
      </button>)}
    </div>}
    {current?.paths.length > 1 && <section className="a-card op-directions-comparison" aria-label={`Категории направления ${current.name}`}>
      <div className="op-direction-title"><h3>{current.name}</h3><span>Сравнение категорий · {current.paths.length}</span></div>
      <div className="op-direction-category-grid">{current.paths.map(path => <button type="button" className={`op-direction-category${category === path ? ' selected' : ''}`} key={path} aria-pressed={category === path} onClick={() => onCategory(category === path ? '' : path)}>
        <b>{displayPath(path)}</b>{errors.has(path) ? <span className="a-hint">Не удалось загрузить данные</span> : <DirectionValues compare={compare([path],scope)} dates={dates} />}
      </button>)}</div>
    </section>}
  </>;
}

export function DirectionEditor({ config, paths, onClose, onSaved }) {
  const [groups, setGroups] = useState(() => config.groups.map(group => ({...group,paths:[...group.paths]})));
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const knownPaths = [...new Set([...paths,...groups.flatMap(group => group.paths)])].sort((a,b) => a.localeCompare(b,'ru'));
  const owner = path => groups.find(group => group.paths.some(member => inPath(path,member)));
  const containing = selected && owner(selected)?.paths.find(path => path !== selected && inPath(selected,path));
  function move(id) {
    if (containing || !selected) return;
    setGroups(previous => previous.map(group => ({...group,paths:[...group.paths.filter(path => !inPath(path,selected)),...(group.id === id ? [selected] : [])]})));
    setSelected('');
  }
  async function save() {
    setBusy(true); setError('');
    try { const result = await savePlanDirections({revision:config.revision, groups}); onSaved(result.data.data); }
    catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setBusy(false); }
  }
  const add = () => setGroups(previous => [...previous,{id:crypto.randomUUID(),name:'',paths:[]}]);
  return <section className="a-card op-directions-editor" aria-label="Настройка направлений">
    <div className="op-direction-title"><h3>Настройка направлений</h3><button className="a-btn ghost" disabled={busy} onClick={onClose}>Закрыть</button></div>
    <div className="op-direction-editor-grid">
      <div><div className="op-direction-title"><b>Категории</b><span>Выберите для переноса</span></div><div className="op-direction-paths">{knownPaths.map(path => <button type="button" key={path} disabled={busy} aria-pressed={selected === path} className={selected === path ? 'selected' : ''} style={{paddingInlineStart:8+(path.split(SEP).length-1)*12}} onClick={() => setSelected(path)}><span>{path.split(SEP).at(-1)}</span><small>{owner(path)?.name || 'Без направления'}</small></button>)}</div></div>
      <div><div className="op-direction-title"><b>Направления</b><button type="button" className="a-btn" disabled={busy || groups.length >= 50} onClick={add}>+ Создать</button></div>
        {groups.map(group => <div key={group.id} className="op-direction-edit-group"><input className="a-input" aria-label="Название направления" placeholder="Название направления" disabled={busy} maxLength={80} value={group.name} onChange={event => setGroups(previous => previous.map(g => g.id === group.id ? {...g,name:event.target.value} : g))}/><small>{group.paths.map(displayPath).join(' · ') || 'Нет категорий'}</small><button className="a-btn" type="button" disabled={busy || !selected || !!containing} onClick={() => move(group.id)}>Перенести сюда</button></div>)}
        {selected && <p className="a-hint">{containing ? `Категория входит в «${displayPath(containing)}». Выберите эту родительскую категорию и освободите её, чтобы распределить подкатегории отдельно.` : `Выбрано: ${displayPath(selected)}`}</p>}
        <button className="a-btn ghost" type="button" disabled={busy || !selected || !!containing} onClick={() => move(null)}>Убрать из направления</button>
      </div>
    </div>
    {error && <p role="alert" className="s-down">{error}</p>}
    <div className="a-bar"><button type="button" className="a-btn primary" disabled={busy || groups.some(g => !g.name.trim())} onClick={save}>{busy ? 'Сохраняем…' : 'Сохранить направления'}</button><button type="button" className="a-btn ghost" disabled={busy} onClick={onClose}>Отмена</button></div>
  </section>;
}
