import React from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { barSignals } from '../lib/chartSignals';

function SummaryTooltip({ active, payload, label }) {
  if (!active || !Number.isFinite(payload?.[0]?.payload?.avgPct)) return null;
  const p = payload[0].payload;
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px', fontSize: 12 }}>
      <div style={{ color: 'var(--text2)', marginBottom: 4 }}>{new Date(label).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}</div>
      <div style={{ fontWeight: 600 }}>{p.avgPct.toFixed(1)}% средняя скидка</div>
      <div style={{ color: 'var(--text3)' }}>{p.articles} артикулов{p.orders == null ? null : ` · заказов: ${p.orders}`}</div>
    </div>
  );
}

export function DiscountChartCard({ children }) {
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 16, marginBottom: 14 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text2)', marginBottom: 10 }}>Средняя скидка покупателя</div>
      {children}
    </div>
  );
}

export default function DiscountSummaryChart({ series = [], loading, trafficLight = true }) {
  if (loading) return <div style={{ padding: 32, textAlign: 'center', color: 'var(--text2)' }}>Загрузка…</div>;
  if (!series.some(point => Number.isFinite(point.avgPct))) return <div style={{ padding: 32, textAlign: 'center', color: 'var(--text3)' }}>Нет данных за выбранный период</div>;
  const today = trafficLight ? new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'}) : new Date().toISOString().slice(0,10);
  const signals = barSignals(series.map(s=>s.avgPct),{dates:series.map(s=>s.day),metric:'avgPct',pending:series.map(s=>s.day>=today)});
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--border)" vertical={false} />
        <XAxis dataKey="day" tickFormatter={d => new Date(d).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}
          stroke="var(--text3)" fontSize={11} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
        <YAxis stroke="var(--text3)" fontSize={11} tickLine={false} axisLine={false} width={40}
          tickFormatter={v => `${v}%`} domain={['dataMin - 2', 'dataMax + 2']} />
        <Tooltip content={<SummaryTooltip />} cursor={{ fill: 'var(--surface2)' }} />
        <Bar dataKey="avgPct" radius={[4, 4, 0, 0]}>
          {series.map((s, i) => <Cell key={s.day} fill={trafficLight ? signals[i].color : s.day === today ? 'var(--accent-oz-light, #93c5fd)' : 'var(--accent-oz)'} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
