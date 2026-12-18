import React, { useMemo, useState } from 'react';
import dayjs from 'dayjs';
import MonthlyPlanGrid from '../components/MonthlyPlanGrid';
import { DirectionEditor, DirectionOverview, DirectionValues, useDirectionComparisons, useDirectionReports } from '../components/PlanDirections';
import PlanMetricsPicker, { usePlanMetrics } from '../components/PlanMetricsPicker';
import CategoryNav from '../components/CategoryNav';
import DateRangePicker from '../components/DateRangePicker';
import QuickPeriods from '../components/QuickPeriods';
import { PlanGoalForm, usePlanReports } from '../components/PlanComparison';
import { useReadOnly } from '../lib/AccessContext';
import { moscowDate, planIdentity, planShops, preparePlanComparison } from '../lib/planComparison';
import { bucketsOf } from './SalesAnalytics';
import './ads2.css';
import './sales.css';

const PERIODS = [['day','День'],['week','Неделя'],['month','Месяц']];
const SCOPES = [['all','Все кабинеты'],['ozon','Ozon'],['wb','WB']];
const SEP = ' / ';
const labelsScope = scope => SCOPES.some(([id]) => id === scope) ? 'all' : scope.replace(/_wb$/,'');
const caption = (dates, gran) => {
  const format = (day, pattern) => dayjs(day).format(pattern);
  if (gran === 'month') return format(dates[0],'MMMM YYYY');
  if (dates.length === 1) return format(dates[0],'DD.MM');
  return format(dates[0],'DD.MM') + ' — ' + format(dates.at(-1),'DD.MM');
};

export default function MonthlyPlanTable({ cabinet, active = true, onDashboard, onHistory }) {
  const readOnly = useReadOnly();
  const visibleMetrics = usePlanMetrics();
  const [range,setRange] = useState(() => {
    const now = dayjs(moscowDate());
    return [now.startOf('month').format('YYYY-MM-DD'),now.endOf('month').format('YYYY-MM-DD')];
  });
  const [scope,setScope] = useState('all');
  const [mode,setMode] = useState('directions');
  const [direction,setDirection] = useState('');
  const [directionEditor,setDirectionEditor] = useState(false);
  const [directionConfig,setDirectionConfig] = useState({revision:0,groups:[]});
  const [directionRefresh,setDirectionRefresh] = useState(0);
  const [category,setCategory] = useState('');
  const [gran,setGran] = useState('day');
  const [editing,setEditing] = useState(false);
  const [feedback,setFeedback] = useState('');
  const [from,to] = range;
  const { reports,error,reload } = usePlanReports({enabled:active,from,to,category,bundle:labelsScope(scope)});
  const [catalog,setCatalog] = useState({paths:[],shops:[]});
  React.useEffect(() => {
    if (!reports) return;
    setCatalog(old => ({
      shops:[...new Map(reports.flatMap(r => (r.cabinetOptions || r.shops)).map(s => [s.id,{id:s.id, label:s.label, platform:s.platform}])).values()],
      paths:[...new Set([...old.paths,...reports.flatMap(r => r.categories)])],
    }));
    const config = reports.at(-1)?.directions;
    if (config) setDirectionConfig(old => config.revision >= old.revision ? config : old);
  },[reports]);
  const {shops,paths} = catalog;
  const labels = new Map([...SCOPES,...shops.map(s => [s.id,s.label])]);
  const childNames = path => {
    const prefix = path ? path + SEP : '';
    return paths.flatMap(name => {
      const rest = name.startsWith(prefix) ? name.slice(prefix.length) : '';
      return rest && !rest.includes(SEP) ? [rest] : [];
    });
  };
  const select = (setter,value) => { setter(value); setEditing(false); setFeedback(''); };
  const columns = useMemo(() => {
    const dates = (reports || []).flatMap(report => report.dates.filter(day => day >= from && day <= to));
    return bucketsOf(dates,gran).map(bucket => {
      const days = bucket.idx.map(i => dates[i]);
      return { key:bucket.key, dates:days, label:caption(days,gran) };
    });
  },[reports,from,to,gran]);
  const visibleShops = useMemo(() => planShops(scope,shops),[scope,shops]);
  const identity = planIdentity(scope,shops);
  const groups = directionConfig.groups;
  const currentDirection = mode === 'directions' ? groups.find(group => group.id === direction) : null;
  const isDirectionTotal = !!currentDirection && !category;
  const directionReports = useDirectionReports({enabled:active && mode === 'directions',groups,from,to,bundle:labelsScope(scope),refresh:directionRefresh});
  const directionCompare = useDirectionComparisons(directionReports.reports);
  const dates = useMemo(() => columns.flatMap(column => column.dates),[columns]);
  const comparisonForScope = useMemo(() => isDirectionTotal ? id => directionCompare(currentDirection.paths,id) : null,[isDirectionTotal,currentDirection,directionCompare]);
  const groupComparison = isDirectionTotal ? comparisonForScope(scope) : null;
  const groupError = isDirectionTotal && currentDirection.paths.some(path => directionReports.errors.has(path));
  const summaryComparison = useMemo(() => reports && !isDirectionTotal ? preparePlanComparison(reports,category,scope) : groupComparison,[reports,category,scope,isDirectionTotal,groupComparison]);
  const selectDirection = id => { select(setDirection,id); setCategory(''); };
  const selectMode = value => { select(setMode,value); setCategory(''); setDirection(''); };
  const scopeButton = (id,label) => <button key={id} type="button" className={scope === id ? 'on' : ''} aria-pressed={scope === id} onClick={() => select(setScope,id)}>{label}</button>;
  const market = SCOPES.some(([id]) => id === scope) ? scope : shops.find(shop => shop.id === scope)?.platform || 'all';
  const refreshReports = () => { reload(); setDirectionRefresh(v => v + 1); };
  const overview = <section className="a-card op-plan-overview"><div className="op-direction-title"><h3>{category.split(SEP).join(' › ') || currentDirection?.name || 'Все категории'}</h3><span>{labels.get(scope)}</span></div>{groupError ? <p className="a-hint">Не удалось загрузить часть категорий направления. <button className="a-btn" onClick={refreshReports}>Повторить</button></p> : isDirectionTotal && !currentDirection.paths.length ? <p className="a-hint">В направлении пока нет категорий.</p> : <DirectionValues compare={summaryComparison} dates={dates} forecast />}</section>;

  return <div className="mpui sa-page">
    <div className="page-sticky">
      <div className="a-top">
        <h1>План / Факт</h1>
        <QuickPeriods from={from} to={to} onChange={(f,t) => select(setRange,[f,t])} periods={[7,14,30,90]} />
        <DateRangePicker from={from} to={to} onChange={(f,t) => select(setRange,[f,t])} />
        <div className="a-seg" role="group" aria-label="Площадки">{SCOPES.filter(([id]) => id === 'all' || shops.some(s => s.platform === id)).map(([id,label]) => <button type="button" key={id} className={market === id ? 'on' : ''} aria-pressed={market === id} onClick={() => select(setScope,id)}>{label}</button>)}</div>
        {!readOnly && <button type="button" className="a-btn primary" disabled={!reports || !identity || editing || isDirectionTotal} title={isDirectionTotal ? 'Выберите категорию направления для настройки её плана' : undefined} onClick={() => {setEditing(true);setFeedback('');}}>Настроить план</button>}
        <button type="button" className="a-btn ghost" onClick={onDashboard}>Дашборд</button>
        <button type="button" className="a-btn ghost" onClick={onHistory}>Прежние планы</button>
      </div>
      <div className="op-plan-shop-filters">{SCOPES.slice(1).filter(([id]) => (market === 'all' || market === id) && shops.some(s => s.platform === id)).map(([id,label]) => <div key={id} className="op-plan-filter-row"><span>{label}</span><div className="a-seg" role="group" aria-label={`Кабинеты ${label}`}>{scopeButton(id,'Все')}{shops.filter(s => s.platform === id).map(s => scopeButton(s.id,s.label.replace(/ WB$/,'')))}</div></div>)}</div>
      <div className="op-plan-filter-row op-plan-mode"><div className="a-seg" role="group" aria-label="Разрез ассортимента">{[['categories','Категории'],['directions','Направления']].map(([id,label]) => <button type="button" key={id} className={mode === id ? 'on' : ''} aria-pressed={mode === id} onClick={() => selectMode(id)}>{label}</button>)}</div>{!readOnly && <button className="a-btn ghost" disabled={!reports} onClick={() => {setDirectionEditor(v => !v);setEditing(false);}}>Настроить направления</button>}</div>
      {mode === 'categories' && (category || paths.length > 0) && <CategoryNav tops={childNames('')} value={category} onChange={path => select(setCategory,path)} childrenOf={childNames} />}
      {mode === 'directions' && <div className="op-plan-filter-row"><div className="a-seg" role="group" aria-label="Направления">{[['','Все категории'],...groups.map(g=>[g.id,g.name])].map(([id,label]) => <button type="button" key={id} className={direction === id ? 'on' : ''} aria-pressed={direction === id} onClick={() => selectDirection(id)}>{label}</button>)}</div></div>}
      {currentDirection && <div className="op-plan-filter-row"><div className="a-seg" role="group" aria-label="Категории направления">{[['','Все'],...currentDirection.paths.map(path=>[path,path.split(SEP).join(' › ')])].map(([id,label]) => <button type="button" key={id} className={category === id ? 'on' : ''} aria-pressed={category === id} onClick={() => select(setCategory,id)}>{label}</button>)}</div></div>}
    </div>
    {directionEditor && !readOnly && <DirectionEditor config={directionConfig} paths={paths} onClose={() => setDirectionEditor(false)} onSaved={config => {setDirectionConfig(config);setDirectionEditor(false);setMode('directions');if (!config.groups.find(g=>g.id===direction)?.paths.includes(category)) setCategory('');setDirectionRefresh(v => v+1);reload();setFeedback('Направления сохранены');}} />}
    {editing && reports && identity && <PlanGoalForm {...{reports,identity,category}} label={labels.get(scope)}
      onSaved={() => { setEditing(false);setFeedback('План сохранён');refreshReports(); }} onClose={() => setEditing(false)} />}
    {feedback && <p role="status" className="a-hint">{feedback}</p>}
    {error ? <div role="alert" className="a-empty">{error} <button type="button" className="a-btn" onClick={reload}>Повторить</button></div>
      : !reports ? <div role="status" className="a-empty">Загружаем заказы и начисления…</div>
      : <>
        {mode === 'directions' && groups.length ? <DirectionOverview groups={groups} selected={direction} category={category} onSelect={selectDirection} onCategory={path => select(setCategory,path)} compare={directionCompare} scope={scope} dates={dates} errors={directionReports.errors}>{overview}</DirectionOverview> : <>{mode === 'directions' && <div className="a-card op-directions-comparison"><h3>Направления бизнеса</h3><p className="a-hint">{readOnly ? 'Направления для доступных категорий пока не настроены.' : 'Создайте направление и добавьте в него категории через «Настроить направления».'}</p></div>}{overview}</>}
        <section className="a-card plan-compare-card">
        <div className="a-bar plan-compare-toolbar">
          <PlanMetricsPicker {...visibleMetrics} />
          <b>{category.split(SEP).join(' › ') || currentDirection?.name || 'Все категории'}</b>
          <div className="a-seg" role="group" aria-label="Разбивка плана">{PERIODS.map(([id,label]) =>
            <button type="button" key={id} aria-pressed={gran === id} className={gran === id ? 'on' : ''} onClick={() => setGran(id)}>{label}</button>)}</div>
        </div>
        {isDirectionTotal && !groupComparison ? <div className="a-empty">{groupError ? 'Не удалось загрузить данные направления.' : !currentDirection.paths.length ? 'Добавьте категории в направление.' : 'Загружаем категории направления…'}</div> : <MonthlyPlanGrid {...{reports,category,scope,columns,comparisonForScope}} shops={visibleShops} metrics={visibleMetrics.metrics} />}
        <p className="a-hint plan-compare-note">Цвет факта показывает выполнение плана за завершённые дни. * Неполные данные. СПП рассчитана по заказам с известной ценой продавца и покупателя.</p>
      </section></>}
  </div>;
}
