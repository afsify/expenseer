import { useRequest, useSubmission } from '../api.ts';
import { Status } from '../widgets.tsx';

export function ReportingExclusion({ id, csrf, revision, changed }: {
  id: string; csrf: string; revision?: number; changed: () => void;
}) {
  const path = '/transactions/' + id + '/reporting-exclusion';
  const request = useRequest<{ excluded: boolean; version: number; eligible: boolean }>(path, revision);
  const write = useSubmission(csrf);
  if (!request.data) return <Status error={request.error} retry={request.retry} pending="Loading reporting status…" />;
  const { excluded, version, eligible } = request.data;
  if (!eligible) return null;
  return <section aria-label="Category report inclusion" className="field-stack">
    <p>{excluded ? 'Excluded from category reports' : 'Included in category reports'}</p>
    <p>Balances, budgets, history and exports are unaffected.</p>
    {write.error && <><p role="alert">{write.error}</p>
      <button type="button" disabled={write.busy} onClick={request.retry}>Refresh reporting status</button></>}
    <button type="button" disabled={write.busy} onClick={() =>
      void write.submit(path, 'PATCH', { excluded: !excluded, version }, () => { request.retry(); changed(); })}>
      {excluded ? 'Include in category reports' : 'Exclude from category reports'}
    </button>
  </section>;
}
