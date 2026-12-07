import React, { useEffect, useState } from 'react';
import { accessStorage } from '../lib/accessClient';

export const inSalesBranch = (path, branch) => !branch || path === branch || path.startsWith(branch + ' / ');

export function useSalesColumns(key, defaults, options) {
  const storageKey = 'mp-sales-columns-' + key;
  const [columns, setColumns] = useState(() => {
    try {
      const saved = JSON.parse(accessStorage.getItem(storageKey));
      if (Array.isArray(saved)) return [...new Set(saved.filter(id => options.some(([key]) => key === id)))];
    } catch { /* Используем исходный набор, если настройки недоступны. */ }
    return defaults;
  });
  useEffect(() => {
    try { accessStorage.setItem(storageKey, JSON.stringify(columns)); } catch { /* Настройки действуют в текущей вкладке. */ }
  }, [columns, storageKey]);
  return [columns, setColumns];
}

export function SalesBranchFilter({ branches, selected, onChange }) {
  if (!branches.length) return null;
  function toggle(path) {
    onChange(selected.includes(path)
      ? selected.filter(value => value !== path)
      : [...selected.filter(value => !inSalesBranch(value, path)), path]);
  }
  return <details className="sales-table-menu">
    <summary className="a-btn">Подкатегории{selected.length > 0 && ` · ${selected.length}`}</summary>
    <div className="sales-table-popover">
      <div className="a-bar">
        <b>Подкатегории таблицы</b>
        <button type="button" className="a-btn ghost" disabled={!selected.length} onClick={() => onChange([])}>Сбросить</button>
      </div>
      <div className="sales-table-options">
        {branches.map(({ path, label, depth }) => {
          const covered = selected.some(value => value !== path && inSalesBranch(path, value));
          return <label key={path} style={{ paddingInlineStart: 4 + depth * 14 }}>
            <input type="checkbox" checked={covered || selected.includes(path)} disabled={covered} onChange={() => toggle(path)} />
            {label}
          </label>;
        })}
      </div>
    </div>
  </details>;
}

export function SalesColumnPicker({ options, columns, onChange, defaults }) {
  const [dragged, setDragged] = useState(null);
  const ordered = [...columns, ...options.map(([id]) => id).filter(id => !columns.includes(id))];
  const labels = new Map(options);
  function move(id, index) {
    const next = columns.filter(value => value !== id);
    next.splice(index, 0, id);
    onChange(next);
  }
  return <details className="sales-table-menu">
    <summary className="a-btn">Колонки</summary>
    <div className="sales-table-popover">
      <div className="a-bar">
        <b>Колонки таблицы</b>
        <button type="button" className="a-btn ghost" onClick={() => onChange(defaults)}>По умолчанию</button>
      </div>
      <div className="sales-table-options">
        {ordered.map((id, index) => {
          const visible = index < columns.length;
          return <div key={id} className={visible ? 'sales-column-visible' : undefined}
            draggable={visible} onDragStart={event => {
              event.dataTransfer.setData('text/plain', id);
              setDragged(id);
            }} onDragEnd={() => setDragged(null)}
            onDragOver={event => { if (dragged && visible) event.preventDefault(); }}
            onDrop={event => {
              if (!dragged || !visible) return;
              event.preventDefault();
              move(dragged, index);
              setDragged(null);
            }}>
            <label>
              <input type="checkbox" checked={visible} onChange={() => onChange(visible ? columns.filter(key => key !== id) : [...columns, id])} />
              {labels.get(id)}
            </label>
            {visible && <span className="sales-column-move">
              <button type="button" className="a-btn ghost" disabled={!index} aria-label={`Выше: ${labels.get(id)}`} onClick={() => move(id, index - 1)}>↑</button>
              <button type="button" className="a-btn ghost" disabled={index === columns.length - 1} aria-label={`Ниже: ${labels.get(id)}`} onClick={() => move(id, index + 1)}>↓</button>
            </span>}
          </div>;
        })}
      </div>
    </div>
  </details>;
}
