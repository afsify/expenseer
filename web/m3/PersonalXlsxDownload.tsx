import { useLayoutEffect, useRef, useState } from 'react';

const filename = 'expenseer-personal.xlsx';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function PersonalXlsxDownload() {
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
      const response = await fetch('/api/v1/exports/personal.xlsx', {
        headers: { Accept: mime }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: task.signal,
      });
      if (task.signal.aborted) return;
      if (response.status === 401) {
        window.dispatchEvent(new Event('expenseer-session-expired'));
        return;
      }
      if (response.status === 422) throw new Error('A complete export is unavailable. No partial file was downloaded.');
      if (response.status !== 200 || response.headers.get('content-type') !== mime
          || response.headers.get('content-disposition') !== 'attachment; filename="' + filename + '"') {
        throw new Error('Expenseer could not download your personal XLSX.');
      }
      const file = await response.blob();
      if (file.size < 22 || file.size > 32 * 1024 * 1024) throw new Error('Invalid ledger workbook.');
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
      setMessage('Personal XLSX download started.');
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

  return <section className="panel field-stack" aria-label="Personal XLSX export">
    <div><h2>Export ledger workbook</h2><p>Download accounts, categories and transactions as three Excel worksheets. Monetary amounts are exact decimal text. This ledger workbook does not contain split allocations, labels or planning data.</p></div>
    <div className="actions"><button type="button" className="button secondary" disabled={busy} onClick={() => void download()}>
      {busy ? 'Preparing XLSX…' : 'Download personal XLSX'}
    </button></div>
    {message && <p role="status">{message}</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </section>;
}
