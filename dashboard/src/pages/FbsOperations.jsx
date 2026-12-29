import React, { useCallback, useEffect, useRef, useState } from 'react';
import { authLogout } from '../api';

const url = '/api/fbs-operations/';
const timeoutError = 'FBS Control не ответил за 15 секунд. Попробуйте обновить раздел.';

export default function FbsOperations({ active, fullWidth, onlyFbs, setExpanded }) {
  const iframe = useRef(null);
  const frameTimeout = useRef(null);
  const [status, setStatus] = useState({ loading: true });
  const [attempt, retry] = useState(0);

  const [logoutError, setLogoutError] = useState('');
  const sendLayout = useCallback(() => {
    iframe.current?.contentWindow?.postMessage({ type:'fbs:layout', fullWidth, onlyFbs }, window.location.origin);
  }, [fullWidth, onlyFbs]);
  const logout = useCallback(async () => {
    try {
      await authLogout();
      window.location.assign('/login');
    } catch {
      const error = 'Не удалось выйти. Попробуйте ещё раз.';
      setLogoutError(error);
      iframe.current?.contentWindow?.postMessage({ type:'fbs:logout-error', error }, window.location.origin);
    }
  }, []);
  useEffect(() => {
    const receive = event => {
      if (event.origin !== window.location.origin || event.source !== iframe.current?.contentWindow) return;
      if (event.data?.type === 'fbs:ready') sendLayout();
      if (active && !onlyFbs && event.data?.type === 'fbs:toggle-layout') setExpanded(value => !value);
      if (active && onlyFbs && event.data?.type === 'fbs:logout') logout();
    };
    window.addEventListener('message', receive);
    sendLayout();
    return () => window.removeEventListener('message', receive);
  }, [active, onlyFbs, sendLayout, setExpanded, logout]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setStatus({ error:timeoutError });
    }, 15_000);
    fetch(url + 'api/real', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (controller.signal.aborted) return;
      if (response.ok) return setStatus({ ready:true });
      const result = await response.json().catch(() => ({}));
      if (!controller.signal.aborted) setStatus({ error: result.error || 'Не удалось открыть FBS Control' });
    }).catch(() => {
      if (!controller.signal.aborted) setStatus({ error: 'Не удалось подключиться к FBS Control' });
    }).finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [active, attempt]);

  useEffect(() => {
    if (!status.ready) return;
    frameTimeout.current = setTimeout(() => setStatus({ error:timeoutError }), 15_000);
    return () => clearTimeout(frameTimeout.current);
  }, [status.ready]);

  function handleFrameLoad() {
    clearTimeout(frameTimeout.current);
    const document = iframe.current?.contentDocument;
    if (document?.contentType === 'application/json' || !document) {
      setStatus({ error:'Сервер FBS Control недоступен. Попробуйте обновить раздел.' });
      return;
    }
    sendLayout();
  }

  if (status.ready) return <iframe
    ref={iframe}
    onLoad={handleFrameLoad}
    title="FBS Control"
    src={url}
    style={{ display:'block', width:'100%', height:'100%', border:0, background:'#f3f5f8' }}
  />;

  return <section className="mpui" style={{ padding:24 }}>
    <h1>FBS Control</h1>
    <p role="status">{status.loading ? 'Открываем рабочие данные…' : status.error}</p>
    {onlyFbs && <button className="a-btn ghost" type="button" onClick={logout}>Выйти</button>}
    {logoutError && <p role="alert">{logoutError}</p>}
    {!onlyFbs && fullWidth && <button className="a-btn ghost" type="button" onClick={() => setExpanded(false)}>Показать меню</button>}
    {status.error && <button className="a-btn" type="button" onClick={() => {
      setStatus({ loading:true });
      retry(value => value + 1);
    }}>Обновить</button>}
  </section>;
}
