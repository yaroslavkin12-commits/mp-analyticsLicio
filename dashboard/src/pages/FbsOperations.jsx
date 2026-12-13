import React, { useEffect, useState } from 'react';

const url = '/api/fbs-operations/';

export default function FbsOperations({ active }) {
  const [status, setStatus] = useState({ loading: true });
  const [attempt, retry] = useState(0);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    fetch(url + 'api/real', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (response.ok) return setStatus({ ready: true });
      const result = await response.json().catch(() => ({}));
      setStatus({ error: result.error || 'Не удалось открыть FBS Control' });
    }).catch(() => {
      if (!controller.signal.aborted) setStatus({ error: 'Не удалось подключиться к FBS Control' });
    });
    return () => controller.abort();
  }, [active, attempt]);

  if (status.ready) return <iframe
    title="FBS Control"
    src={url}
    style={{ display:'block', width:'100%', height:'100%', border:0, background:'#f3f5f8' }}
  />;

  return <section className="mpui" style={{ padding:24 }}>
    <h1>FBS Control</h1>
    <p role="status">{status.loading ? 'Открываем рабочие данные…' : status.error}</p>
    {status.error && <button className="a-btn" type="button" onClick={() => {
      setStatus({ loading:true });
      retry(value => value + 1);
    }}>Обновить</button>}
  </section>;
}
