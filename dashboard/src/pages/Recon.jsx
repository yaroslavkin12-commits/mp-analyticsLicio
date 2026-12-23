import React, { useState, useMemo, useEffect } from 'react';
import dayjs from 'dayjs';
import { getAdsCabinets, getFinancePnl, saveBuyerShare, deleteBuyerShare, getOzonBuyoutPriceImports, saveOzonBuyoutPrices, importFinanceArchive, getArchiveCoverage, importOrderArchive } from '../api';
import { parseWbReport, parseWbFinanceArchive } from '../lib/wbRecon';
import { ozonFinanceArchive } from '../lib/financeArchive';
import { parseOzonOrders,parseWbOrders } from '../lib/orderArchiveReport';
import { bucketOfReport, decemberAccruals, legacyBuyerShare, OZON_ACCRUAL_CHANGE, reportBuyoutPrices } from '../lib/ozonAccrualReport';
import { useAccess } from '../lib/AccessContext';
import { isWbCabinet, shopOf } from '../lib/cabinets';
import { useBuyerShare } from './buyerShare';
import { fmtInt } from './AdsStats2';
import { Kpi, Empty, pct1 } from './finShared';
import './ads2.css';
import './sales.css';

// ─────────────────────────────────────────────────────────────────────────
// «Сверка» — загружаете отчёт Ozon «Начисления» (xlsx из кабинета продавца:
// Финансы → Начисления → Скачать), сервис раскладывает его по тем же
// статьям, что P&L, и сравнивает с тем, что собрал скрипт: по статьям, по
// дням и по артикулам. Расхождение показывает, где данные неполные или
// статья отнесена не туда. Файл никуда не отправляется — разбор в браузере.
// ─────────────────────────────────────────────────────────────────────────

const BUCKETS = [['sale', 'Выручка (продажи)'], ['return', 'Возвраты'], ['commission', 'Комиссия'], ['logistics', 'Логистика и доставка'], ['acquiring', 'Эквайринг'],
  ['storage', 'Хранение и размещение'], ['ads', 'Реклама'], ['promo', 'Подписки, отзывы, бейджи'], ['other', 'Прочее и штрафы'], ['adjustment', 'Пересчёт стоимости услуг']];
const LABEL = Object.fromEntries(BUCKETS);

const day = v => (v instanceof Date ? dayjs(v).format('YYYY-MM-DD') : /^\d{2}\.\d{2}\.\d{4}/.test(String(v)) ? `${String(v).slice(6, 10)}-${String(v).slice(3, 5)}-${String(v).slice(0, 2)}` : String(v || '').slice(0, 10));
// Отчёт Ozon записан строками вида <c t="str"><v>&#x41F;…</v></c> — библиотека
// xlsx портит такую кириллицу, поэтому читаем лист сами (zip → XML).
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = t => String(t).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e] ?? m)));
function readSheet(XLSX, buf) {
  const cfb = XLSX.CFB.read(new Uint8Array(buf), { type: 'array' });
  const file = name => { const i = cfb.FullPaths.findIndex(p => p.endsWith(name)); return i >= 0 ? new TextDecoder().decode(cfb.FileIndex[i].content) : null; };
  const sheetXml = file('xl/worksheets/sheet1.xml');
  if (!sheetXml) { const wb = XLSX.read(buf, { type: 'array', cellDates: true }); return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true }); }
  const sst = []; const sx = file('xl/sharedStrings.xml') || '';
  sx.replace(/<si>([\s\S]*?)<\/si>/g, (m, inner) => { sst.push(unxml((inner.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join(''))); return m; });
  const col = ref => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const out = [];
  for (const rowXml of sheetXml.split('<row').slice(1)) {
    const row = []; let ci = 0;
    const re = /<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g; let m;
    while ((m = re.exec(rowXml))) {
      const attrs = m[1], body = m[2] || '';
      const r = attrs.match(/\br="([A-Z]+\d+)"/); if (r) ci = col(r[1]);
      const t = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const v = (body.match(/<v>([\s\S]*?)<\/v>/) || body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
      let val = v === undefined ? '' : unxml(v);
      if (t === 's') val = sst[Number(val)] ?? '';
      else if ((t === 'n' || !t) && val !== '' && !Number.isNaN(Number(val))) val = Number(val);
      row[ci++] = val;
    }
    out.push(row);
  }
  // Даты в отчёте — числа Excel: переводим в колонках «Дата …».
  const hi = out.findIndex(r => r.some(c => String(c).trim() === 'Тип начисления'));
  if (hi >= 0) out[hi].forEach((h, ci) => { if (/^Дата/.test(String(h))) for (let i = hi + 1; i < out.length; i++) { const v = out[i][ci]; if (typeof v === 'number' && v > 30000) out[i][ci] = new Date(Math.round((v - 25569) * 86400e3)); } });
  return out;
}
async function archiveBooks(XLSX,buffer,fileName) {
  if(!/\.zip$/i.test(fileName))return [XLSX.read(buffer,{type:'array',cellDates:true})];
  const {unzipSync}=await import('fflate');
  let bytes=0;
  const files=unzipSync(new Uint8Array(buffer),{filter:entry=>{
    if(!/\.(xlsx|xls|csv)$/i.test(entry.name))return false;
    bytes+=entry.originalSize;if(bytes>200*1024*1024)throw Error('ZIP-отчёт слишком большой, выгрузите меньший период');return true;
  }});
  const entries=Object.values(files);
  if(!entries.length)throw Error('В ZIP-архиве не найдены XLSX или CSV отчёты');
  return entries.map(entry=>XLSX.read(entry,{type:'array',cellDates:true}));
}
const ok = (a, b) => Math.abs(a - b) <= Math.max(100, Math.abs(a) * 0.01);
const Diff = ({ a, b }) => {
  const d = b - a;
  return <span className={`pill ${ok(a, b) ? 'g' : Math.abs(d) <= Math.max(1000, Math.abs(a) * 0.05) ? 'w' : 'b'}`}>{d > 0 ? '+' : ''}{fmtInt(d)}</span>;
};

// Загруженные периоды отчёта «Начисления» — из них считается налоговая база
// (доля цены, которую заплатил покупатель). Каждый период действует на свои дни.
function TaxPeriods({ cabinet }) {
  const { periods } = useBuyerShare(cabinet, null);
  const [busy, setBusy] = useState(false);
  const today = dayjs().format('YYYY-MM-DD');
  const last = periods.reduce((m, p) => (p.to > m ? p.to : m), '');
  const del = async p => {
    if (busy) return;
    setBusy(true);
    try { await deleteBuyerShare(cabinet, p.from, p.to); window.dispatchEvent(new Event('mp-buyer-share')); } finally { setBusy(false); }
  };
  return (
    <div className="a-card" style={{ marginBottom: 12 }}>
      <div className="a-bar" style={{ gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
        <b style={{ fontSize: 14 }}>Налоговая база: загруженные периоды</b>
        <span className="a-hint" style={{ margin: 0 }}>налог считается от суммы, которую заплатил покупатель (без «Баллов за скидки» Ozon) — доля берётся из отчёта «Начисления» за тот период, куда попадает день</span>
      </div>
      {!periods.length ? (
        <div className="a-hint" style={{ margin: 0, color: 'var(--a-warn)' }}>Отчётов нет — налог считается от всей выручки (завышен). Загрузите «Начисления» за прошлый месяц.</div>
      ) : (
        <>
          <table className="a-t" style={{ maxWidth: 760 }}>
            <thead><tr><th style={{ textAlign: 'left' }}>Период</th><th>Платит покупатель</th><th>Артикулов</th><th style={{ textAlign: 'left' }}>Загружен</th><th /></tr></thead>
            <tbody>{periods.map(p => (
              <tr key={p.from + p.to}>
                <td style={{ textAlign: 'left' }}><b>{dayjs(p.from).format('DD.MM.YYYY')} – {dayjs(p.to).format('DD.MM.YYYY')}</b>{p.file ? <small className="muted" style={{ display: 'block' }}>{p.file}</small> : null}</td>
                <td className="n r">{pct1(p.total * 100)}</td>
                <td className="n r">{fmtInt(Object.keys(p.byOffer || {}).length)}</td>
                <td style={{ textAlign: 'left' }}>{p.at ? dayjs(p.at).format('DD.MM.YYYY HH:mm') : '—'}</td>
                <td className="r"><button type="button" className="a-btn ghost" disabled={busy} onClick={() => del(p)} title="Убрать этот период">×</button></td>
              </tr>
            ))}</tbody>
          </table>
          <div className="a-hint" style={{ marginTop: 6 }}>
            {last < today ? `Дни после ${dayjs(last).format('DD.MM')} и до первого периода считаются по ближайшему загруженному периоду. ` : ''}
            Уже загруженные периоды не меняются: новый отчёт заменяет только те, что целиком лежат внутри него (например, октябрь до 26-го заменит октябрь до 19-го). Загружать текущий месяц раз в неделю — можно: свежие дни будут считаться по своей, а не по прошлой доле.
          </div>
        </>
      )}
    </div>
  );
}

export default function Recon({ cabinet, active }) {
  const scope = useAccess()?.accessScope;
  const [platform, setPlatform] = useState(isWbCabinet(cabinet) ? 'wb' : 'ozon');
  const [selected, setSelected] = useState(cabinet);
  const [connected, setConnected] = useState([]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    getAdsCabinets().then(r => {
      if (!cancelled) setConnected((r.data.data || []).filter(c => c.connected !== false).map(c => c.id));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [active]);
  const shops = [...new Set([cabinet, ...connected])].filter(id => (!scope || scope.cabinets.includes(id)) && isWbCabinet(id) === (platform === 'wb'));
  const preferred = platform === 'wb' ? cabinet + '_wb' : cabinet.replace(/_wb$/, '');
  const chosen = shops.includes(selected) ? selected : shops.includes(preferred) ? preferred : shops[0];
  const controls = <><span className="a-seg">{[['ozon', 'Ozon'], ['wb', 'WB']].map(([id, title]) =>
    <button type="button" key={id} className={platform === id ? 'on' : ''} aria-pressed={platform === id} onClick={() => setPlatform(id)}>{title}</button>
  )}</span>{chosen && <select className="a-input" aria-label="Кабинет для сверки" value={chosen} onChange={e => setSelected(e.target.value)}>
    {shops.map(id => <option key={id} value={id}>{shopOf(id)?.label || id}</option>)}
  </select>}</>;
  if (!chosen) return <div className="mpui sa-page"><div className="a-top"><h1>Сверка отчётов</h1>{controls}</div><Empty>Нет подключённых кабинетов на этой площадке.</Empty></div>;
  return <ReconReport key={chosen} cabinet={chosen} controls={controls} />;
}

function OrderArchiveUpload({cabinet,onSaved}) {
  const wb=isWbCabinet(cabinet),[report,setReport]=useState(null),[preview,setPreview]=useState(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  async function load(file){if(!file)return;setBusy(true);setPreview(null);setReport(null);setMessage('');try{const XLSX=await import('xlsx'),books=await archiveBooks(XLSX,await file.arrayBuffer(),file.name),matrices=books.flatMap(book=>book.SheetNames.map(name=>XLSX.utils.sheet_to_json(book.Sheets[name],{header:1,raw:true})));const parsed=wb?parseWbOrders([matrices[0][0],...matrices.flatMap(matrix=>matrix.slice(1))]):parseOzonOrders(matrices[0]);setReport({...parsed,file:file.name});}catch(e){setMessage(e.message);}finally{setBusy(false);}}
  async function submit(check){setBusy(true);setMessage('');try{const {data}=(await importOrderArchive({...report,cabinet,preview:check})).data;if(check)setPreview(data);else{setReport(null);setPreview(null);setMessage(`Восстановлено ${fmtInt(data.accepted)} периодов, ${fmtInt(data.saved)} строк.`);onSaved();}}catch(e){setMessage(e.response?.data?.error||e.message);}finally{setBusy(false);}}
  return <div className="a-card" style={{padding:14,marginBottom:12}}><div className="a-bar" style={{gap:8,flexWrap:'wrap'}}><b>Восстановление истории заказов</b><label className="a-btn" style={{cursor:'pointer'}}>Загрузить {wb?'CSV воронки WB':'отчёт по товарам Ozon'}<input type="file" accept={wb?'.csv,.xlsx,.zip':'.xlsx'} disabled={busy} style={{display:'none'}} onChange={e=>{load(e.target.files[0]);e.target.value='';}}/></label>{report&&<><span className="a-hint">{report.file} · {report.from} – {report.to}</span><button className="a-btn" type="button" disabled={busy} onClick={()=>submit(true)}>Проверить пропуски</button></>}{preview&&<><span className="a-hint">Добавится {fmtInt(preview.missing.length)} периодов, {fmtInt(preview.rows)} строк</span><button type="button" className="a-btn primary" disabled={busy||!preview.rows} onClick={()=>submit(false)}>Сохранить историю</button></>}</div><p className="a-hint">{wb?'Полный дневной отчёт DETAIL_HISTORY_REPORT по всему ассортименту, ZIP или CSV.':'Отчёт по всем товарам за один день или полный календарный месяц, все схемы работы.'}</p>{message&&<span className="a-hint" role="status">{message}</span>}</div>;
}

function ArchiveCoverage({cabinet,version}) {
  const [year,setYear]=useState(2026),[data,setData]=useState(null),[error,setError]=useState(''),[open,setOpen]=useState(false);
  useEffect(()=>{if(!open)return;let active=true;setData(null);setError('');getArchiveCoverage(cabinet,year).then(r=>{if(active)setData(r.data.data);}).catch(e=>{if(active)setError(e.response?.data?.error||e.message);});return()=>{active=false;};},[cabinet,year,version,open]);
  const f=v=>v==null?'—':fmtInt(v),cash=v=>v==null?'—':fmtInt(v)+' ₽';
  return <div className="a-card" style={{padding:14,marginBottom:12}}>
    <div className="a-bar" style={{gap:10}}><b>История с начала года</b><button type="button" className="a-btn" onClick={()=>setOpen(!open)}>{open?'Свернуть':'Показать покрытие'}</button>{open&&<select className="a-input" aria-label="Год архива" value={year} onChange={e=>setYear(Number(e.target.value))}>{[2024,2025,2026,2027].map(y=><option key={y}>{y}</option>)}</select>}</div>
    {open&&error&&<p className="a-hint">{error}</p>}{open&&!data&&!error&&<p className="a-hint">Сверяем сохранённые данные…</p>}
    {open&&data&&<div className="a-scroll"><table className="a-t s-slice"><thead><tr><th>Месяц</th><th>Заказы, шт</th><th>Заказы, ₽</th><th>Ср. чек заказа</th><th>Источник заказов</th><th>Выкупы, шт</th><th>Реализация, ₽</th><th>Начисления, ₽</th><th>Ср. начисление на выкуп</th><th>Дней с начислениями</th></tr></thead><tbody>{data.months.map(m=><tr key={m.month}><td>{dayjs(m.month+'-01').format('MM.YYYY')}</td><td>{f(m.orders)}</td><td>{cash(m.orderRub)}</td><td>{cash(m.orderAverage)}</td><td>{m.orderSource==='monthly'?'Месячный отчёт':m.orderSource==='daily'?`${m.orderDays} дней с заказами`:'—'}</td><td>{f(m.buyouts)}</td><td>{cash(m.buyoutRub)}</td><td>{cash(m.payout)}</td><td>{cash(m.payoutAverage)}</td><td>{m.financeDays||'—'}</td></tr>)}</tbody></table><p className="a-hint">Показаны только сохранённые данные. Дни без операций могут отсутствовать в отчёте. Среднее начисление считается по проведённым финансовым операциям.</p></div>}
  </div>;
}

function ReconReport({ cabinet, controls }) {
  const wb = isWbCabinet(cabinet), market = wb ? 'WB' : 'Ozon';
  const access = useAccess();
  const canArchive = cabinet !== 'licio' && access?.role === 'owner';
  const canSavePrices = !wb && canArchive;
  const [archivePreview,setArchivePreview] = useState(null);
  const [archiveMessage,setArchiveMessage] = useState('');
  const [shareMsg, setShareMsg] = useState('');
  const [priceMsg, setPriceMsg] = useState('');
  const [priceSaved, setPriceSaved] = useState(false);
  const [imports, setImports] = useState([]);
  const [importsError, setImportsError] = useState(false);
  const [importsVersion, refreshImports] = useState(0);
  useEffect(() => {
    if (!canSavePrices) return;
    let active = true;
    setImportsError(false);
    getOzonBuyoutPriceImports(cabinet).then(({ data }) => {
      if (active) setImports(data.data);
    }).catch(() => { if (active) setImportsError(true); });
    return () => { active = false; };
  }, [cabinet, canSavePrices, importsVersion]);
  const [rep, setRep] = useState(null);
  const [ours, setOurs] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const [openArt, setOpenArt] = useState(null);

  async function onFile(file) {
    if (!file) return;
    setArchivePreview(null); setArchiveMessage('');
    setError(null); setBusy('Читаю отчёт…'); setOurs(null); setRep(null); setShareMsg(''); setPriceMsg(''); setPriceSaved(false);
    try {
      const XLSX = await import('xlsx');
      const buffer = await file.arrayBuffer();
      if (wb) {
        const books=await archiveBooks(XLSX,buffer,file.name);
        const matrices=books.flatMap(book=>book.SheetNames.map(name=>XLSX.utils.sheet_to_json(book.Sheets[name],{header:1,raw:true})));
        const report = parseWbReport(matrices,day);
        let archiveRows;
        if(canArchive)try{archiveRows=parseWbFinanceArchive(matrices,day);}catch(e){setArchiveMessage(e.message);}
        setRep({ ...report, name: file.name, archiveRows });
        setBusy('Загружаю данные сервиса за тот же период…');
        const response = await getFinancePnl(cabinet, { dateFrom: report.from, dateTo: report.to });
        const data = response.data.data;
        if (data.financeSource !== 'wb' || !data.available?.mn || !data.available?.mx || data.available.mn > report.from || data.available.mx < report.to) {
          throw new Error('В сервисе нет финансового отчёта WB за весь период файла');
        }
        setOurs(data);
        return;
      }
      const aoa = readSheet(XLSX, buffer);
      const hi = aoa.findIndex(r => r && r.some(c => String(c).trim() === 'Тип начисления'));
      if (hi < 0) throw new Error('Не нашёл колонку «Тип начисления» — это точно отчёт «Начисления»?');
      const H = aoa[hi].map(c => String(c || '').trim());
      const col = name => H.findIndex(h => h.startsWith(name));
      const cG = col('Группа услуг'), cT = col('Тип начисления'), cA = col('Артикул'), cS = col('Сумма итого'), cD = col('Дата начисления'), cSch = col('Схема работы'), cQ = col('Количество'), cOrder = col('Дата принятия заказа'), cSku = col('SKU'), cLimit = col('Предельная цена');
      if ([cG, cT, cS, cD].some(i => i < 0)) throw new Error('В отчёте отсутствует обязательная колонка начислений');
      const rows = [];
      for (const r of aoa.slice(hi + 1)) {
        if (!r || r[cT] === undefined || r[cT] === null || r[cT] === '') continue;
        const amount = Number(String(r[cS]).replace(/\s/g, '').replace(',', '.')) || 0;
        rows.push({ d: day(r[cD]), orderDay: day(r[cOrder]), qty: Number(r[cQ]) || 0, art: String(r[cA] || ''), sku:String(r[cSku] || ''), limitPrice:Number(String(r[cLimit] ?? '').replace(/\s/g,'').replace(',','.')), b: bucketOfReport(r[cG], r[cT], cabinet !== 'licio'), group: String(r[cG] || ''), type: String(r[cT] || ''), scheme: String(r[cSch] || ''), amount });
      }
      if (!rows.length) throw new Error('В отчёте нет строк начислений');
      const dates = rows.map(r => r.d).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      const period = (String(aoa[0]?.[0] || '').match(/(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/) || []);
      const from = period[1] ? day(period[1]) : dates[0], to = period[2] ? day(period[2]) : dates[dates.length - 1];
      const december = to >= OZON_ACCRUAL_CHANGE ? decemberAccruals(rows) : null;
      setRep({ rows, from, to, name: file.name, december });
      const share = legacyBuyerShare(rows, from, to);
      if (share) {
        try {
          await saveBuyerShare(cabinet, { ...share, file: file.name });
          window.dispatchEvent(new Event('mp-buyer-share'));
          setShareMsg(`Доля оплаты за ${dayjs(share.from).format('DD.MM')}–${dayjs(share.to).format('DD.MM.YYYY')} сохранена: ${pct1(share.total * 100)} · ${fmtInt(Object.keys(share.byOffer).length)} арт.`);
        } catch (e) { setShareMsg('Не удалось сохранить долю оплаты покупателем: ' + (e.response?.data?.error || e.message)); }
      }
      setBusy('Загружаю данные сервиса за тот же период…');
      const p = await getFinancePnl(cabinet, { dateFrom: from, dateTo: to, fresh: 1 });
      setOurs(p.data.data);
    } catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setBusy(''); }
  }

  const priceRows = useMemo(() => canSavePrices && rep ? reportBuyoutPrices(rep.rows,rep.from,rep.to) : [], [canSavePrices,rep]);
  async function savePrices() {
    setBusy('Сохраняю предельные цены…');
    setPriceMsg('');
    try {
      const { data } = (await saveOzonBuyoutPrices(cabinet,priceRows,rep.name)).data;
      setPriceSaved(true);
      refreshImports(version => version + 1);
      setPriceMsg(data.incomplete ? 'Дни с неполным отчётом пропущены. Принятые даты указаны в истории.'
        : 'Предельные цены загружены. Показатель появится после сверки количества выкупов и возвратов.');
    } catch (e) { setPriceMsg(e.response?.data?.error || 'Не удалось сохранить предельные цены'); }
    finally { setBusy(''); }
  }

  async function archive(preview) {
    if (!rep) return;
    setBusy(preview ? 'Проверяю недостающие дни…' : 'Сохраняю архив…'); setArchiveMessage('');
    try {
      const rows=wb?rep.archiveRows:ozonFinanceArchive(rep.rows,rep.from,rep.to);
      if(!rows?.length)throw Error('В отчёте нет подходящих финансовых строк');
      const {data}=(await importFinanceArchive({cabinet,from:rep.from,to:rep.to,file:rep.name,rows,preview})).data;
      if(preview){setArchivePreview(data);return;}
      setArchivePreview(null);
      refreshImports(v=>v+1);
      setArchiveMessage(`Добавлено ${fmtInt(data.acceptedDays)} дней, ${fmtInt(data.saved)} строк. Уже сохранено ${fmtInt(data.skippedDays)} дней.`);
      const response=await getFinancePnl(cabinet,{dateFrom:rep.from,dateTo:rep.to});setOurs(response.data.data);setError(null);
    } catch(e){setArchiveMessage(e.response?.data?.error||e.message);}
    finally{setBusy('');}
  }

  const cmp = useMemo(() => {
    if (!rep || !ours) return null;
    const R = { b: {}, d: new Map(), a: new Map(), types: new Map() }, O = { b: {}, d: new Map(), a: new Map() };
    const addA = (M, art, b, v) => { const k = art || '—'; const x = M.get(k) || {}; x[b] = (x[b] || 0) + v; x.all = (x.all || 0) + v; M.set(k, x); };
    for (const r of rep.rows) {
      if (r.d < rep.from || r.d > rep.to) continue;
      R.b[r.b] = (R.b[r.b] || 0) + r.amount; R.d.set(r.d, (R.d.get(r.d) || 0) + r.amount); addA(R.a, r.art, r.b, r.amount);
      const tk = r.group + ' · ' + r.type; const t = R.types.get(tk) || { group: r.group, type: r.type, b: r.b, sum: 0, n: 0 }; t.sum += r.amount; t.n++; R.types.set(tk, t);
    }
    for (const [ai, di, bi, a] of ours.rows) {
      const b = ours.buckets[bi], d = ours.dates[di], art = ours.articles[ai]?.o || '';
      O.b[b] = (O.b[b] || 0) + a; O.d.set(d, (O.d.get(d) || 0) + a); addA(O.a, art, b, a);
    }
    for (const [di, bi, a] of ours.noSku) { const b = ours.buckets[bi], d = ours.dates[di]; O.b[b] = (O.b[b] || 0) + a; O.d.set(d, (O.d.get(d) || 0) + a); addA(O.a, '', b, a); }
    const tot = o => Object.values(o).reduce((s, v) => s + v, 0);
    const days = [...new Set([...R.d.keys(), ...O.d.keys()])].filter(d => d >= rep.from && d <= rep.to).sort();
    const arts = [...new Set([...R.a.keys(), ...O.a.keys()])].map(k => ({ k, r: R.a.get(k) || {}, o: O.a.get(k === '—' ? '—' : k) || {} }))
      .map(x => ({ ...x, diff: (x.o.all || 0) - (x.r.all || 0) })).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff));
    return { R, O, totR: tot(R.b), totO: tot(O.b), days, arts, types: [...R.types.values()].sort((x, y) => Math.abs(y.sum) - Math.abs(x.sum)) };
  }, [rep, ours]);

  return (
    <div className="mpui sa-page">
      <div className="page-sticky"><div className="a-top">
        <h1>Сверка отчётов</h1>{controls}
        <label className="a-btn primary" style={{ cursor: 'pointer' }}>
          {rep ? 'Загрузить другой отчёт' : wb ? 'Загрузить детализацию WB' : 'Загрузить отчёт «Начисления» (xlsx)'}
          <input type="file" accept={wb?'.xlsx,.xls,.zip':'.xlsx,.xls'} style={{ display: 'none' }} disabled={!!busy} onChange={e => { const file = e.target.files[0]; e.target.value = ''; onFile(file); }} />
        </label>
        {priceRows.length > 0 && <button className="a-btn" type="button" disabled={!!busy || priceSaved} onClick={savePrices}>{priceSaved ? 'Импорт завершён' : `Сохранить предельные цены для ${shopOf(cabinet)?.label || cabinet}`}</button>}
        {priceMsg && <span className="a-hint" role="status">{priceMsg}</span>}
        {shareMsg && <span className="a-hint" style={{ color: 'var(--a-good)' }}>{shareMsg}</span>}
        {rep && <span className="a-hint">{priceRows.length > 0 && !priceSaved && 'Файл открыт для сверки · '}{rep.name} · {dayjs(rep.from).format('DD.MM')}–{dayjs(rep.to).format('DD.MM.YYYY')} · {fmtInt(rep.rows.length)} строк</span>}
        {busy && <span className="a-hint">{busy}</span>}
      </div></div>

      {canArchive && <ArchiveCoverage cabinet={cabinet} version={importsVersion} />}
      {canArchive && <OrderArchiveUpload cabinet={cabinet} onSaved={()=>refreshImports(v=>v+1)} />}
      {canArchive && rep && <div className="a-card" style={{padding:14,marginBottom:12}}>
        <b>Восстановление истории начислений</b>
        <p className="a-hint">Кабинет {shopOf(cabinet)?.label || cabinet}. Сервис сохранит дни, по которым отсутствуют начисления, с указанием исходного файла.</p>
        <div className="a-bar" style={{gap:8,flexWrap:'wrap'}}>
          <button type="button" className="a-btn" disabled={!!busy || (wb&&!rep.archiveRows?.length)} onClick={()=>archive(true)}>Проверить недостающие дни</button>
          {archivePreview && <><span className="a-hint">В файле {fmtInt(archivePreview.days)} дней · из API {fmtInt(archivePreview.automatic)} · ранее загружено {fmtInt(archivePreview.manual)} · добавится {fmtInt(archivePreview.missing.length)} дней, {fmtInt(archivePreview.rows)} строк</span>
            <button type="button" className="a-btn primary" disabled={!!busy || !archivePreview.rows} onClick={()=>archive(false)}>Восстановить недостающие дни</button></>}
          {archiveMessage && <span className="a-hint" role="status">{archiveMessage}</span>}
        </div>
      </div>}
      {error && <div className="c-msg bad">{error}</div>}
      {!wb && <TaxPeriods cabinet={cabinet} />}
      {canSavePrices && (imports.length > 0 || importsError) && (
        <div className="a-card" style={{ padding: 14, marginBottom: 12 }}>
          <b>Сохранённые предельные цены</b>
          {importsError && <p className="a-hint" role="status">Не удалось загрузить историю отчётов.</p>}
          {imports.length > 0 && <div className="a-scroll"><table className="a-t s-slice">
            <thead><tr><th>Отчёт</th><th>Период принятых строк</th><th>Сохранено, МСК</th><th className="r">Строк принято</th></tr></thead>
            <tbody>{imports.map(item => <tr key={item.id}>
              <td>{item.file || 'Начисления Ozon'}</td>
              <td>{dayjs(item.from).format('DD.MM')}–{dayjs(item.to).format('DD.MM.YYYY')}</td>
              <td>{new Date(item.savedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}</td>
              <td className="r">{fmtInt(item.rows)}</td>
            </tr>)}</tbody>
          </table></div>}
        </div>
      )}
      {!rep && (wb ? <Empty>В WB Partners откройте «Финансы → Финансовые отчёты → Отчёты реализации» и загрузите сюда XLSX с детализацией. Сверка использует финансовые даты и начисления. Файл обрабатывается в браузере.</Empty> :
        <Empty>
          <b>Как сверить:</b> в кабинете Ozon откройте <i>Финансы → Начисления</i>, выберите период (до месяца), нажмите «Скачать» и загрузите файл сюда.
          Сервис разложит отчёт по статьям P&L и сравнит с тем, что собрал Google-скрипт: итоги по статьям, по дням и по артикулам.
          Расхождение до 1% (или до 100 ₽) — норма: часть начислений Ozon проводит с задержкой. Файл обрабатывается прямо в браузере и никуда не отправляется.
        </Empty>
      )}

      {rep?.december && <div className="a-card" style={{ padding: 14, marginBottom: 12 }}>
        <b>Переход Ozon с 1 декабря</b>
        <div className="a-hint">
          Строк реализации по декабрьским заказам: {fmtInt(rep.december.sales)}. По более ранним заказам: {fmtInt(rep.december.legacy)}.
          {rep.december.undated > 0 && ` Без даты заказа: ${fmtInt(rep.december.undated)}.`}
          {rep.december.adjustments > 0 && ` Пересчёт стоимости услуг: ${fmtInt(rep.december.adjustments)} строк, ${rep.december.amount.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽.`}
          {' '}Декабрьский отчёт не меняет сохранённую долю оплаты до перехода.
        </div>
      </div>}
      {cmp && (
        <>
          <div className="a-kpis s-kpis">
            <Kpi label={`Итого по отчёту ${market}`} value={`${fmtInt(cmp.totR)} ₽`} sub="сумма всех начислений" />
            <Kpi label="Итого в сервисе" value={`${fmtInt(cmp.totO)} ₽`} sub={<Diff a={cmp.totR} b={cmp.totO} />} />
            <Kpi label="Совпадение" value={pct1(cmp.totR ? Math.max(0, 100 - Math.abs(cmp.totO - cmp.totR) / Math.abs(cmp.totR) * 100) : null)} sub="100% − расхождение к сумме отчёта" />
            <Kpi label="Дней с расхождением" value={`${cmp.days.filter(d => !ok(cmp.R.d.get(d) || 0, cmp.O.d.get(d) || 0)).length} из ${cmp.days.length}`} sub="больше 1% или 100 ₽" />
          </div>

          <div className="s-two">
            <div className="a-card">
              <div className="a-bar" style={{ padding: '12px 14px 4px' }}><b style={{ fontSize: 14 }}>По статьям</b></div>
              <table className="a-t s-slice">
                <thead><tr><th>Статья</th><th className="r">Отчёт {market}</th><th className="r">Сервис</th><th className="r">Разница</th></tr></thead>
                <tbody>
                  {BUCKETS.filter(([k]) => cmp.R.b[k] || cmp.O.b[k]).map(([k, l]) => (
                    <tr key={k}><td>{l}</td><td className="n r">{fmtInt(cmp.R.b[k] || 0)}</td><td className="n r">{fmtInt(cmp.O.b[k] || 0)}</td><td className="r"><Diff a={cmp.R.b[k] || 0} b={cmp.O.b[k] || 0} /></td></tr>
                  ))}
                  <tr className="s-total"><td><b>Итого</b></td><td className="n r">{fmtInt(cmp.totR)}</td><td className="n r">{fmtInt(cmp.totO)}</td><td className="r"><Diff a={cmp.totR} b={cmp.totO} /></td></tr>
                </tbody>
              </table>
            </div>
            <div className="a-card">
              <div className="a-bar" style={{ padding: '12px 14px 4px' }}><b style={{ fontSize: 14 }}>По дням</b><span className="a-hint">по дате начисления</span></div>
              <table className="a-t s-slice">
                <thead><tr><th>День</th><th className="r">Отчёт {market}</th><th className="r">Сервис</th><th className="r">Разница</th></tr></thead>
                <tbody>{cmp.days.map(d => (
                  <tr key={d}><td>{dayjs(d).format('DD.MM, dd')}</td><td className="n r">{fmtInt(cmp.R.d.get(d) || 0)}</td><td className="n r">{fmtInt(cmp.O.d.get(d) || 0)}</td><td className="r"><Diff a={cmp.R.d.get(d) || 0} b={cmp.O.d.get(d) || 0} /></td></tr>
                ))}</tbody>
              </table>
            </div>
          </div>

          <div className="a-card">
            <div className="a-bar" style={{ padding: '12px 14px 4px' }}><b style={{ fontSize: 14 }}>Артикулы с наибольшим расхождением</b><span className="a-hint">клик — по статьям; «—» — начисления без артикула</span></div>
            <table className="a-t s-slice">
              <thead><tr><th>Артикул</th><th className="r">Отчёт {market}</th><th className="r">Сервис</th><th className="r">Разница</th></tr></thead>
              <tbody>
                {cmp.arts.filter(x => !ok(x.r.all || 0, x.o.all || 0)).slice(0, 40).map(x => (
                  <React.Fragment key={x.k}>
                    <tr className={`row ${openArt === x.k ? 'open' : ''}`} style={{ cursor: 'pointer' }} onClick={() => setOpenArt(openArt === x.k ? null : x.k)}>
                      <td><b>{x.k}</b></td><td className="n r">{fmtInt(x.r.all || 0)}</td><td className="n r">{fmtInt(x.o.all || 0)}</td><td className="r"><Diff a={x.r.all || 0} b={x.o.all || 0} /></td>
                    </tr>
                    {openArt === x.k && BUCKETS.filter(([k]) => x.r[k] || x.o[k]).map(([k, l]) => (
                      <tr key={k} className="sub"><td style={{ paddingLeft: 28 }} className="muted">{l}</td><td className="n r">{fmtInt(x.r[k] || 0)}</td><td className="n r">{fmtInt(x.o[k] || 0)}</td><td className="r"><Diff a={x.r[k] || 0} b={x.o[k] || 0} /></td></tr>
                    ))}
                  </React.Fragment>
                ))}
                {!cmp.arts.some(x => !ok(x.r.all || 0, x.o.all || 0)) && <tr><td colSpan={4} className="muted" style={{ padding: 16 }}>Расхождений по артикулам нет</td></tr>}
              </tbody>
            </table>
          </div>

          <div className="a-card">
            <div className="a-bar" style={{ padding: '12px 14px 4px' }}><b style={{ fontSize: 14 }}>Типы начислений в отчёте</b><span className="a-hint">как сервис относит каждый тип — для проверки разноски</span></div>
            <table className="a-t s-slice">
              <thead><tr><th>Группа услуг</th><th>Тип начисления</th><th>Статья в сервисе</th><th className="r">Строк</th><th className="r">Сумма</th></tr></thead>
              <tbody>{cmp.types.map(t => (
                <tr key={t.group + t.type}><td className="muted">{t.group}</td><td>{t.type}</td><td>{LABEL[t.b]}</td><td className="n r">{fmtInt(t.n)}</td><td className="n r">{fmtInt(t.sum)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
