import {useAccess,useReadOnly} from '../lib/AccessContext';
import CategoryNav, { categoryCompare } from '../components/CategoryNav';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { getOzonPlan, getOzonPlanBasis, previewOzonPlan, fixOzonPlan, getOzonPlanExecution } from '../api';
import { SHOPS } from '../lib/cabinets';
import { planTotal as total } from '../lib/planEvaluation';
import LicioWeeklyPlan from './LicioWeeklyPlan';
import PlanExecution from './PlanExecution';
import PlanDashboard from './PlanDashboard';
import MonthlyPlan from './MonthlyPlan';
import MonthlyPlanTable from './MonthlyPlanTable';
import './ads2.css';
import './plan.css';

const DEFAULT_SH = SHOPS.filter(s => s.family === 'defly' && ['ozon','wb'].includes(s.platform));
const LICIO_SH = SHOPS.filter(s => s.id === 'licio');
const draftKey = (month, scope) => `${scope === 'licio' ? 'mp-licio-plan-draft' : scope==='marketplaces'?'mp-marketplaces-plan-draft':'mp-ozon-plan-draft'}:${month}`;
const SEP = ' / ';
const fmt = (v, digits = 0) => v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toLocaleString('ru-RU', { maximumFractionDigits: digits });
const rub = v => v === null || v === undefined ? '—' : `${fmt(v, 2)} ₽`;
const pct = v => v === null || v === undefined ? '—' : `${fmt(v, 1)}%`;
const errorText = e => e.response?.data?.error || e.message;
const stamp = v => v ? new Date(v).toLocaleString('ru-RU') : '—';
const readDraft = (month, scope) => { try { return JSON.parse(localStorage.getItem(draftKey(month, scope))); } catch { return null; } };
const number = v => typeof v === 'string' ? Number(v.replace(/\s/g, '').replace(',', '.')) : Number(v);
const inPath = (p, parent) => !parent || p === parent || p.startsWith(parent + SEP);
function draftRows(targets) {
  return Object.entries(targets).filter(([, t]) => t.qty !== '' && t.mean !== '' && t.qty !== undefined && t.mean !== undefined && Number.isFinite(number(t.qty)) && Number.isFinite(number(t.mean))).map(([path, t]) => ({ path, qty: number(t.qty), mean: number(t.mean), amount: number(t.qty) * number(t.mean) }));
}
function Input({ value, onChange, label, ...rest }) {
  return <input className="op-input n" aria-label={label} inputMode="decimal" value={value ?? ''} onChange={e => onChange(e.target.value)} {...rest} />;
}
function PlanEditor({children,onClose}) {
  const ref=useRef(null);useEffect(()=>{ref.current.showModal();},[]);
  return <dialog ref={ref} className="mpui op-page op-drawer" aria-label="Настройка месячного плана" onCancel={e=>{e.preventDefault();onClose();}}><div className="op-section-head"><h2>Настроить план</h2><button className="a-btn" onClick={onClose}>Закрыть</button></div>{children}</dialog>;
}
function AllocationTable({row:r}) {
  const markets=r.markets||[...new Set(r.shops.map(s=>s.platform||'ozon'))].map(id=>{const shops=r.shops.filter(s=>(s.platform||'ozon')===id),qty=shops.reduce((n,s)=>n+s.qty,0),amount=shops.reduce((n,s)=>n+s.amount,0);return {id,label:id==='wb'?'Wildberries':'Ozon',shops,qty,amount,share:r.qty?qty/r.qty:0,mean:qty?amount/qty:null};});
  return <div className="op-scroll"><table className="op-table"><thead><tr><th>Площадка / кабинет</th><th>Доля</th><th>План, шт.</th><th>База, ₽/выкуп</th><th>Цель, ₽/выкуп</th><th>Всего к поступлению</th></tr></thead><tbody>{markets.map(m=><React.Fragment key={m.id}><tr className="op-parent"><td>{m.label}</td><td>{pct(m.share*100)}</td><td>{fmt(m.qty)}</td><td/><td>{rub(m.mean)}</td><td>{rub(m.amount)}</td></tr>{m.shops.map(s=><tr key={s.id}><td style={{paddingLeft:28}}>{s.label}{(s.manualWeight||s.manualMean)&&<small>Ручная настройка</small>}</td><td>{pct(r.qty?s.qty/r.qty*100:0)}</td><td>{fmt(s.qty)}</td><td>{rub(s.baseMean)}</td><td>{rub(s.mean)}</td><td>{rub(s.amount)}</td></tr>)}</React.Fragment>)}<tr className="op-parent"><td>Общий итог</td><td>{r.qty?'100%':'—'}</td><td>{fmt(r.qty)}</td><td/><td>{rub(r.mean)}</td><td>{rub(r.amount)}</td></tr></tbody></table></div>;
}
export default function PlanFact(props) {
  const user = useAccess();
  const [history, setHistory] = useState(false);
  const [dashboard,setDashboard] = useState(false);
  if (props.cabinet === 'licio') return user?.role === 'owner' && !user.accessScope ? <LicioWeeklyPlan active={props.active} /> : <LegacyPlan {...props} />;
  if (history) return <LegacyPlan {...props} onMonthly={() => setHistory(false)} />;
  if (dashboard) return <MonthlyPlan key={props.cabinet} {...props} onTable={() => setDashboard(false)} onHistory={() => setHistory(true)} />;
  return <MonthlyPlanTable key={props.cabinet} {...props} onDashboard={() => setDashboard(true)} onHistory={() => setHistory(true)} />;
}

function LegacyPlan({ active = true, cabinet, onMonthly }) {
  const readOnly=useReadOnly(),access=useAccess()?.accessScope;
  const scope = cabinet === 'licio' ? 'licio' : 'marketplaces';
  const groupLabel = scope==='licio' ? 'Licio' : 'Ozon + Wildberries';
  const [month, setMonth] = useState(dayjs().format('YYYY-MM'));
  const [mode, setMode] = useState('actual');
  const [state, setState] = useState(null), [loadError, setLoadError] = useState('');
  const SH=(state?.shops?.length?state.shops.map(s=>({...SHOPS.find(x=>x.id===s.id),...s})):(scope==='licio'?LICIO_SH:DEFAULT_SH)).filter(s=>!access||access.cabinets.includes(s.id));
  const [targets, setTargets] = useState({});
  const [period, setPeriod] = useState({ from: '', to: '' });
  const [source, setSource] = useState('fact');
  const [basis, setBasis] = useState(null), [basisError, setBasisError] = useState(''), [basisBusy, setBasisBusy] = useState(false);
  const [preview, setPreview] = useState(null), [previewBusy, setPreviewBusy] = useState(false);
  const [actionError, setActionError] = useState(''), [notice, setNotice] = useState('');
  const [ack, setAck] = useState(false), [note, setNote] = useState(''), [saving, setSaving] = useState(false);
  const [manual, setManual] = useState('');
  const [version, setVersion] = useState('');
  const [fact, setFact] = useState(null), [factBusy, setFactBusy] = useState(false), [factError, setFactError] = useState('');
  const [shop, setShop] = useState(''), [path, setPath] = useState('');
  const [refresh, setRefresh] = useState(0), [basisRefresh, setBasisRefresh] = useState(0);
  const factKey = useRef('');
  const factInFlight = useRef(false);
  const factLoadedAt = useRef(0);
  const fingerprint = JSON.stringify({ scope, month, targets, period, source, revision: state?.revision });
  const currentInput = useRef(fingerprint); currentInput.current = fingerprint;
  const fixed = state?.versions.find(v => v.id === state.activeId);
  const rawViewed = state?.versions.find(v => v.id === (version || state.activeId));
  const viewed=useMemo(()=>{
    if(!readOnly)return rawViewed;
    const rows=[...(rawViewed?.rows||[])];
    for(const path of new Set(Object.values(fact?.shops||{}).flatMap(s=>Object.keys(s.byPath||{}))))if(!rows.some(r=>inPath(path,r.path)))rows.push({path,qty:null,amount:null,mean:null,shops:SH.map(s=>({...s,qty:null,amount:null,mean:null}))});
    return {...rawViewed,rows};
  },[rawViewed,fact,readOnly]);

  useEffect(() => {
    if (!active) return;
    let off = false;
    setState(null); setLoadError(''); setPreview(null); setActionError(''); setNotice(''); setFact(null); setFactBusy(false); setFactError(''); setVersion(''); setPath('');
    getOzonPlan(month, scope).then(r => {
      if (off) return;
      const s = r.data.data, v = s.versions.find(x => x.id === s.activeId) || s.migration, draft = readOnly?null:readDraft(month, scope);
      setTargets(draft?.targets || Object.fromEntries((v?.targets || []).map(t => [t.path, { ...t }])));
      setPeriod(!readOnly&&scope==='licio' ? (draft?.period || (v ? { from: v.basis?.from, to: v.basis?.to } : s.defaultPeriod)) : s.defaultPeriod);
      setSource(scope==='licio' ? (draft?.source || v?.basis?.source || 'fact') : 'fact');
      if (draft && draft.revision !== s.revision) setNotice('На сервере есть новая версия. Локальный черновик сохранён; перед фиксацией сравните его с действующим планом.');
      if(!readOnly&&s.migration&&!s.versions.length)setNotice('Прежний план Ozon сохранён. Его цели перенесены в черновик: проверьте распределение с Wildberries и зафиксируйте новую общую версию.');
      setState(s);
    }).catch(e => { if (!off) setLoadError(errorText(e)); });
    return () => { off = true; };
  }, [month, active, scope]);
  useEffect(() => {
    if (readOnly || !active || !state || state.month !== month) return;
    try { localStorage.setItem(draftKey(month, scope), JSON.stringify({ revision: state.revision, targets, period, source })); } catch { /* Черновик остаётся в памяти. */ }
  }, [targets, period, source, state, month, active]);
  useEffect(() => {
    if (!active || mode!=='plan' || !state || state.month !== month || !period.from || !period.to) return;
    let off = false;
    setBasis(null); setBasisError(''); setBasisBusy(true); setPreview(null);
    getOzonPlanBasis({ scope, month, ...period, source, refresh: basisRefresh }).then(r => { if (!off) setBasis(r.data.data); })
      .catch(e => { if (!off) setBasisError(errorText(e)); }).finally(() => { if (!off) setBasisBusy(false); });
    return () => { off = true; };
  }, [active, mode, scope, state?.month, month, period.from, period.to, source, basisRefresh]);
  useEffect(() => {
    if (!active || !state || (!readOnly&&!state.versions.length) || state.month !== month || mode !== 'actual') return;
    let off = false;
    const key = `${scope}:${month}:${version}:${state.revision}`;
    if (factKey.current !== key) setFact(null);
    factKey.current = key; factInFlight.current = true;
    setFactError(''); setFactBusy(true);
    getOzonPlanExecution({ scope, month, version: version || undefined, refresh }).then(r => { if (!off) {setFact(r.data.data);factLoadedAt.current=Date.now();} })
      .catch(e => { if (!off) setFactError(errorText(e)); }).finally(() => { if (!off) { factInFlight.current = false; setFactBusy(false); } });
    return () => { off = true; };
  }, [active, state?.revision, mode, month, version, refresh]);

  useEffect(()=>{
    if(!active||mode!=='actual')return;
    const update=()=>{if(document.visibilityState!=='hidden'&&!factInFlight.current&&Date.now()-factLoadedAt.current>=60000)setRefresh(v=>v+1);};
    const timer=setInterval(update,60*1000);
    window.addEventListener('focus',update);document.addEventListener('visibilitychange',update);
    return()=>{clearInterval(timer);window.removeEventListener('focus',update);document.removeEventListener('visibilitychange',update);};
  },[active,mode]);
  const paths = useMemo(() => [...new Set([...(basis?.paths || []), ...Object.keys(targets), ...(fixed?.targets.map(t => t.path) || [])])].sort((a,b)=>categoryCompare(a.split(SEP)[0],b.split(SEP)[0])||a.localeCompare(b,'ru')), [basis, targets, fixed]);
  const tops = [...new Set(paths.map(p => p.split(SEP)[0]))];
  const filled = draftRows(targets), draftTotal = total(filled);
  const update = (p, field, value) => { setTargets(t => ({ ...t, [p]: { ...(t[p] || {}), [field]: value } })); setPreview(null); setActionError(''); };
  const override = (p, field, id, value) => { setTargets(t => ({ ...t, [p]: { ...(t[p] || {}), [field]: { ...(t[p]?.[field] || {}), [id]: value } } })); setPreview(null); };
  const copy = async () => {
    try {
      const s = (await getOzonPlan(dayjs(month + '-01').subtract(1, 'month').format('YYYY-MM'), scope)).data.data;
      const v = s.versions.find(x => x.id === s.activeId)||s.migration;
      if (!v) { setNotice('В прошлом месяце нет общего плана.'); return; }
      setTargets(Object.fromEntries(v.targets.map(t => [t.path, { ...t, weights: {}, means: {} }]))); setPreview(null);
      setNotice('Цели прошлого месяца скопированы в черновик. Распределение нужно проверить и зафиксировать заново.');
    } catch (e) { setActionError(errorText(e)); }
  };
  const buildPreview = async () => {
    const inputAtStart = currentInput.current;
    setPreviewBusy(true); setActionError(''); setAck(false);
    try {
      const entered = Object.entries(targets).filter(([, t]) => (t.qty !== '' && t.qty !== undefined) || (t.mean !== '' && t.mean !== undefined)).map(([p, t]) => ({ ...t, path: p, qty: t.qty === '' || t.qty === undefined ? '' : number(t.qty), mean: t.mean === '' || t.mean === undefined ? '' : number(t.mean), weights: Object.fromEntries(Object.entries(t.weights || {}).map(([k, v]) => [k, v === '' ? '' : number(v)])), means: Object.fromEntries(Object.entries(t.means || {}).map(([k, v]) => [k, v === '' ? '' : number(v)])) }));
      const result = (await previewOzonPlan({ scope, month, ...period, source, targets: entered, expectedRevision: state.revision })).data.data;
      if (currentInput.current === inputAtStart) setPreview(result);
      else setNotice('Черновик изменился во время расчёта. Постройте предпросмотр ещё раз.');
    } catch (e) { setActionError(errorText(e)); }
    finally { setPreviewBusy(false); }
  };
  const fix = async () => {
    setSaving(true); setActionError('');
    try {
      const s = (await fixOzonPlan({ scope, month, previewId: preview.id, acknowledgeWarnings: ack, note })).data.data;
      setState(prev => ({ ...prev, ...s })); setPreview(null); setNote(''); setNotice('Распределение зафиксировано на месяц. Обновления факта его не изменят.'); setMode('actual'); setVersion(''); setRefresh(x => x + 1);
    } catch (e) { setActionError(errorText(e)); }
    finally { setSaving(false); }
  };
  if (!state || state.month !== month) return <div className="mpui op-page"><h1>План / факт · Ozon и Wildberries</h1>{onMonthly && <button className="a-btn" onClick={onMonthly}>К месячному плану</button>}<div className={loadError ? 'op-alert bad' : 'a-empty'}>{loadError || 'Загружаем общий план…'}</div>{loadError && <button className="a-btn" onClick={() => window.location.reload()}>Обновить страницу</button>}</div>;
  const rows = viewed?.rows || [];
  const displayRows = [];
  for (const top of tops) {
    const children = paths.filter(p => p.startsWith(top + SEP));
    if (children.length) displayRows.push({ path: top, parent: true, children });
    for (const p of paths.filter(p => p === top || p.startsWith(top + SEP))) displayRows.push({ path: p, parent: false });
  }
  return <div className="mpui op-page">
    <div className="page-sticky op-sticky"><div className="op-heading"><div><h1>{onMonthly ? 'Прежние планы' : 'План / факт'} <span>{scope==='licio'?'Licio':'Ozon + WB'}</span></h1></div><label className="op-month">Месяц<input type="month" value={month} onChange={e => { if (e.target.value) setMonth(e.target.value); }} /></label><div className="op-market-filter" role="group" aria-label="Маркетплейс">{[{id:'',label:'Все'},...([...new Set(SH.map(s=>s.platform))].map(p=>({id:'market:'+p,label:p==='wb'?'Wildberries':'Ozon'})))].map(m=><button key={m.id} className={(!shop&& !m.id)||shop===m.id?'active':''} aria-pressed={shop===m.id} onClick={()=>setShop(m.id)}>{m.label}</button>)}</div><div className="op-controls"><label>Магазины<select value={shop} onChange={e => setShop(e.target.value)}><option value="">{groupLabel}</option>{[...new Set(SH.map(s=>s.platform))].map(p=><optgroup key={p} label={p==='wb'?'Wildberries':'Ozon'}><option value={'market:'+p}>{p==='wb'?'Весь Wildberries':'Весь Ozon'}</option>{SH.filter(s=>s.platform===p).map(s=><option key={s.id} value={s.id}>{s.label}</option>)}</optgroup>)}</select></label><label>Версия<select value={version || state.activeId || ''} onChange={e => setVersion(e.target.value)}>{!state.versions.length && <option value="">План не задан</option>}{state.versions.map((v, i) => <option key={v.id} value={v.id}>{i + 1} · {stamp(v.createdAt)}{v.id === state.activeId ? ' · действующая' : ''}</option>)}</select></label></div>{onMonthly && <button className="a-btn" onClick={onMonthly}>К месячному плану</button>}{!readOnly&&<button className="a-btn primary" onClick={()=>setMode('plan')}>Настроить план</button>}</div><CategoryNav tops={[...new Set(rows.map(r=>r.path.split(SEP)[0]))]} value={path} onChange={setPath} childrenOf={p=>[...new Set(rows.filter(r=>r.path.startsWith(p+SEP)).map(r=>r.path.split(SEP)[p.split(SEP).length]).filter(Boolean))]} /></div>
    {notice && <div className="op-alert" role="status">{notice}<button className="op-close" aria-label="Скрыть сообщение" onClick={() => setNotice('')}>×</button></div>}
    {actionError && <div className="op-alert bad" role="alert">{actionError}</div>}
    {!readOnly&&mode === 'plan' ? <PlanEditor onClose={()=>setMode('actual')}>
      <section className="a-card op-section"><div className="op-section-head"><div><h2>План на месяц</h2></div><button className="a-btn" onClick={copy}>Взять цели прошлого месяца</button></div>
        <div className="op-summary"><span><b>{fmt(draftTotal.qty)}</b> выкупов</span><span><b>{rub(draftTotal.mean)}</b> за выкуп</span><small>План задан: {filled.length} из {paths.length} категорий · черновик сохраняется в этом браузере</small></div>
        {!paths.length && <p className="op-muted">{basisBusy ? (scope==='licio' ? 'Загружаем категории Licio…' : 'Загружаем категории площадок и кабинетов…') : 'Категории ещё не загружены.'}</p>}
        {!!paths.length && <div className="op-scroll"><table className="op-table op-targets"><thead><tr><th>Категория</th><th>Подкатегория</th><th>Выкупы за месяц, шт.</th><th>Поступление за выкуп, ₽</th><th>Распределение</th></tr></thead><tbody>{displayRows.map((r, idx) => {
          const t = targets[r.path] || {}, children = filled.filter(x => inPath(x.path, r.path)), sum = total(children);
          return <React.Fragment key={r.path + idx}><tr className={r.parent ? 'op-parent' : ''}><td>{r.path.split(SEP)[0]}</td><td className="op-name">{r.parent?'Итого категории':r.path.split(SEP).slice(1).join(' › ')||r.path}{r.parent && <small>План задан: {r.children.filter(p => filled.some(x => x.path === p)).length} из {r.children.length}</small>}</td>
            <td>{r.parent ? <b className="n">{children.length ? fmt(sum.qty) : '—'}</b> : <Input label={`Выкупы: ${r.path}`} value={t.qty} onChange={v => update(r.path, 'qty', v)} placeholder="Не задан" />}</td>
            <td>{r.parent ? <b className="n">{rub(sum.mean)}</b> : <Input label={`Поступление: ${r.path}`} value={t.mean} onChange={v => update(r.path, 'mean', v)} placeholder="Не задано" />}</td>
            <td>{!r.parent && <button className="op-link" onClick={() => setManual(manual === r.path ? '' : r.path)}>{manual === r.path ? 'Скрыть настройки' : 'Доли и база'}</button>}</td></tr>
            {!r.parent && manual === r.path && <tr><td colSpan={5}><div className="op-manual"><b>{r.path} · исходные значения и ручные поправки</b><p>Пустые поля используют историю. Ручные доли — относительные веса: сервис нормирует их до 100%. При отсутствии данных укажите долю явно, включая 0 для исключения магазина.</p><table className="op-table"><thead><tr><th>Магазин</th><th>Выкупы базы</th><th>Факт за выкуп</th><th>Прогноз за выкуп</th><th>Доля вручную</th><th>База поступления вручную, ₽</th></tr></thead><tbody>{SH.map(s => {
              const b = basis?.shops[s.id], v = b?.byPath[r.path], all = SH.reduce((n, x) => n + Math.max(0, basis?.shops[x.id]?.byPath[r.path]?.qty || 0), 0);
              return <tr key={s.id}><td>{s.platform==='wb'?'WB':'Ozon'} · {s.label}{(b?.error || b?.partial) && <small className="op-bad">{b.error || 'Неполный период'}</small>}</td><td className="n">{b?.error ? '—' : fmt(v?.qty ?? 0)}</td><td>{rub(v?.qty > 0 ? v.payout / v.qty : null)}</td><td>{source === 'forecast' ? rub(v?.forecast?.qty > 0 ? v.forecast.payout / v.forecast.qty : null) : 'Выберите источник «Прогноз»'}</td><td><Input label={`Доля ${s.label}: ${r.path}`} value={t.weights?.[s.id]} placeholder={all > 0 ? fmt(Math.max(0, v?.qty || 0) / all * 100, 2) : 'нет базы'} onChange={v => override(r.path, 'weights', s.id, v)} /></td><td><Input label={`База ${s.label}: ${r.path}`} value={t.means?.[s.id]} placeholder="Из источника" onChange={v => override(r.path, 'means', s.id, v)} /></td></tr>;
            })}</tbody></table></div></td></tr>}
          </React.Fragment>;
        })}</tbody></table></div>}
      </section>
      {basisBusy && !paths.length && <div className="op-state" role="status">Загружаем категории…</div>}
      {basisError && <div className="op-alert bad" role="alert">Не удалось подготовить распределение: {basisError}</div>}
      <div className="op-actions"><button className="a-btn primary" disabled={!basis || basisBusy || previewBusy || saving} onClick={buildPreview}>{previewBusy ? 'Рассчитываем…' : 'Предпросмотр распределения'}</button></div>
      {preview && <section className="a-card op-section" aria-label="Предпросмотр распределения"><h2>Предпросмотр распределения</h2><p className="op-muted">{period.from} — {period.to} · {source === 'fact' ? 'по факту' : 'по прогнозу'} · исходные данные на {stamp(preview.basis.asOf)}</p>
        {!!preview.errors.length && <div className="op-alert bad" role="alert"><b>Распределение пока нельзя зафиксировать</b><ul>{preview.errors.map(x => <li key={x}>{x}</li>)}</ul><p>Откройте «Доли и база» у соответствующей категории и уточните исходные значения.</p></div>}
        {preview.rows.map(r => <div className="op-preview-row" key={r.path}><h3>{r.path} <small>{fmt(r.qty)} шт. · {rub(r.mean)} за выкуп · коэффициент {fmt(r.factor, 4)}</small></h3><AllocationTable row={r} /></div>)}
        {!!preview.warnings.length && <div className="op-alert warn"><ul>{preview.warnings.map(x => <li key={x}>{x}</li>)}</ul><label className="op-check"><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} />Учёл предупреждения, распределение подходит</label></div>}
        <p className="op-muted">Штуки округлены с сохранением общего плана. Средние хранятся с полной точностью; округление до копеек используется только на экране.</p>
        <div className="op-controls"><label className="op-note">Комментарий к версии<input value={note} maxLength={300} onChange={e => setNote(e.target.value)} placeholder="Например: план после изменения цен" /></label><button className="a-btn primary" disabled={!!preview.errors.length || saving || (preview.warnings.length > 0 && !ack)} onClick={fix}>{saving ? 'Сохраняем…' : 'Зафиксировать на месяц'}</button></div>
        {fixed && <p className="op-muted">Появится новая версия. Предыдущее распределение останется в истории.</p>}
      </section>}
    </PlanEditor> : null}
    <>

      {!viewed && <><div className="op-alert">Общий план ещё не зафиксирован. Нажмите «Настроить план», заполните цели и проверьте распределение.</div><PlanDashboard shops={SH} rows={[]} fact={{ shops: {} }} month={month} shop={shop} path={path} elapsed={0} days={dayjs(month+'-01').daysInMonth()} empty /></>}
      {factBusy && !fact && <div className="op-alert" role="status">Загружаем фактические результаты площадок и кабинетов…</div>}
      {factError && <div className="op-alert bad" role="alert">Не удалось загрузить факт: {factError}. Нулевые результаты не подставлены.</div>}
      {fact && viewed && <PlanExecution shops={SH} groupLabel={groupLabel} month={month} viewed={viewed} paths={paths} fact={fact} shop={shop} path={path} setPath={setPath} />}
    </>
  </div>;
}
