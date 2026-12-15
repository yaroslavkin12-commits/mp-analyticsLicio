import { useAccess, useReadOnly } from '../lib/AccessContext';
import React, { useState, useEffect } from 'react';
import { LogOut } from 'lucide-react';
import { authLogout } from '../api';
import Costs from './Costs';
import Clusters from './Clusters';
import Tax from './Tax';

// «Товары»: себестоимость, склейки и общий налог магазина.
const KEY = 'mp-products-tab';
export default function Products({ cabinet }) {
  const readOnly=useReadOnly();
  const account = useAccess();
  const [leaving, setLeaving] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const [tab, setTab] = useState(() => { try { return localStorage.getItem(KEY) || 'costs'; } catch (e) { return 'costs'; } });
  useEffect(() => {
    const open = e => { if (e.detail?.page === 'costs' && e.detail?.productTab === 'tax') setTab('tax'); };
    window.addEventListener('mp-open', open);
    return () => window.removeEventListener('mp-open', open);
  }, []);
  const pick = t => { setTab(t); try { localStorage.setItem(KEY, t); } catch (e) { /* ignore */ } };
  async function logout() {
    setLeaving(true);
    setLogoutError('');
    try {
      await authLogout();
      window.location.replace('/login');
    } catch {
      setLogoutError('Не удалось выйти. Попробуйте ещё раз.');
      setLeaving(false);
    }
  }
  const headerAction = account?.auth && (
    <div className="products-header-action">
      <button className="a-btn ghost" type="button" disabled={leaving} onClick={logout}>
        <LogOut size={16} strokeWidth={1.75} aria-hidden="true" />
        {leaving ? 'Выходим…' : 'Выйти из аккаунта'}
      </button>
      {logoutError && <p role="alert">{logoutError}</p>}
    </div>
  );
  const nav = (
    <span className="a-seg">
      {[['costs', 'Себестоимость'], ['clusters', 'Склейки'], ['tax', 'Налог']].map(([k, t]) => <button key={k} type="button" className={tab === k ? 'on' : ''} onClick={() => pick(k)}>{t}</button>)}
    </span>
  );
  if(readOnly)return <Costs cabinet={cabinet} nav={<></>} headerAction={headerAction} />;
  const Panel = tab === 'tax' ? Tax : tab === 'clusters' ? Clusters : Costs;
  return <Panel cabinet={cabinet} nav={nav} headerAction={headerAction} />;
}
