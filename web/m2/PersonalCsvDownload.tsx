import { useLayoutEffect, useRef, useState } from 'react';

const filename = 'expenseer-personal.csv';

export function PersonalCsvDownload() {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useLayoutEffect(() => () => active.current?.abort(), []);

  async function download() {
    if (active.current) return;
    const task = new AbortController();
    active.current = task;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch('/api/v1/exports/personal.csv', {
        headers: { Accept: 'text/csv' }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: task.signal,
      });
      if (task.signal.aborted) return;
      if (response.status === 401) {
        window.dispatchEvent(new Event('expenseer-session-expired'));
        return;
      }
      if (response.status === 422) throw new Error('A complete export is unavailable. No partial file was downloaded.');
      if (response.status !== 200 || !/^text\/csv(?:;|$)/i.test(response.headers.get('content-type') ?? '')
          || response.headers.get('content-disposition') !== 'attachment; filename="' + filename + '"') {
        throw new Error('Expenseer could not download your personal CSV.');
      }
      const file = await response.blob();
      if (task.signal.aborted) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setMessage('Personal CSV download started.');
    } catch (failure) {
      if (!task.signal.aborted) setError(failure instanceof Error && !(failure instanceof TypeError)
        ? failure.message : 'Could not connect to Expenseer.');
    } finally {
      if (active.current === task) {
        active.current = null;
        if (!task.signal.aborted) setBusy(false);
      }
    }
  }

  return <section className="panel field-stack" aria-label="Personal CSV export">
    <div><h2>Export personal data</h2><p>Download accounts, categories and transactions from this workspace.</p></div>
    <div className="actions"><button type="button" className="button secondary" disabled={busy} onClick={() => void download()}>
      {busy ? 'Preparing CSV…' : 'Download personal CSV'}
    </button></div>
    {message && <p role="status">{message}</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </section>;
}
