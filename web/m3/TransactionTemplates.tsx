import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Account, Category, Direction } from '../../shared/contracts.ts';
import type { TemplateDraft, TransactionTemplate } from '../../shared/transaction-templates.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { kindLabels, Money, Status } from '../widgets.tsx';

type Draft = { title: string; kind: Direction; accountId: string; categoryId: string; amount: string; notes: string };
type Change = { path: string; body: Draft | { version: number; confirm: true }; key: string };

const rejected = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'template_archived', 'template_limit', 'template_version_limit', 'rate_limited']);

export function TransactionTemplates({ csrf, revision, onUse }: { csrf: string; revision: number; onUse: (draft: TemplateDraft) => void }) {
  const templates = useRequest<{ items: Omit<TransactionTemplate, 'accountId' | 'categoryId' | 'accountVersion' | 'categoryVersion'>[] }>('/transaction-templates', revision);
  const accounts = useRequest<{ items: Account[] }>('/accounts', revision);
  const categories = useRequest<{ items: Category[] }>('/categories', revision);
  const [kind, setKind] = useState<Direction>('expense');
  const request = useRef<AbortController | null>(null);
  const unresolved = useRef<Change | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);

  async function send(change: Change, retrying = false) {
    if (request.current || (unresolved.current && !retrying)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      await api<{ id: string; version: number }>(change.path, { method: 'POST', body: change.body, key: change.key,
        csrf, signal: controller.signal, expectedStatus: change.path === '/transaction-templates' ? 201 : 200 });
      if (controller.signal.aborted) return;
      unresolved.current = null;
      setRetry(false);
      templates.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (retrying || !(failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500
          && rejected.has(failure.code))) {
        unresolved.current = change;
        setRetry(true);
        setError('The result is unclear. Retry the original change, or reopen Transaction templates and check the list before submitting again.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const disabled = busy || retry;
  const eligibleAccounts = accounts.data?.items.filter(account => !account.archivedAt && account.currency === 'INR') ?? [];
  const eligibleCategories = categories.data?.items.filter(category => !category.archivedAt && category.kind === kind) ?? [];

  async function useTemplate(id: string) {
    if (request.current || unresolved.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const draft = await api<TemplateDraft>('/transaction-templates/' + id + '/draft', { signal: controller.signal });
      if (!controller.signal.aborted) onUse(draft);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void send({ path: '/transaction-templates', key: crypto.randomUUID(), body: {
      title: String(form.get('title')), kind, accountId: String(form.get('accountId')),
      categoryId: String(form.get('categoryId')), amount: String(form.get('amount')), notes: String(form.get('notes')),
    } });
  }

  return <>
    <div className="page-heading"><div><h1>Transaction templates</h1>
      <p>Reuse income or expense details in a draft. Review the amount, references and current IST date before saving the transaction.</p></div></div>
    {error && <div className="panel field-stack"><p role="alert" className="error-message">{error}</p>
      {retry ? <button className="button secondary" disabled={busy} onClick={() => {
        if (unresolved.current) void send(unresolved.current, true);
      }}>Retry original change</button> : <button className="text-button" onClick={templates.retry}>Refresh templates</button>}
    </div>}
    {!templates.data ? <Status error={templates.error} retry={templates.retry} pending="Loading transaction templates…" /> :
      <section className="panel field-stack" aria-label="Manual transaction templates">
        {!templates.data.items.length && <p>No transaction templates yet.</p>}
        {templates.data.items.map(template => <article key={template.id + ':' + template.version} className="field-stack">
          <h2>{template.title}</h2>
          {template.archived && <p>Archived · read-only</p>}
          <dl className="detail-list">
            <dt>Type</dt><dd>{kindLabels[template.kind]}</dd>
            <dt>Amount</dt><dd><Money value={template.amountPaise} /></dd>
            <dt>Account</dt><dd>{template.accountName}</dd><dt>Category</dt><dd>{template.categoryName}</dd>
            {template.notes && <><dt>Notes</dt><dd>{template.notes}</dd></>}
          </dl>
          {!template.archived && <div className="actions">
            <button type="button" className="button secondary" disabled={disabled}
              onClick={() => void useTemplate(template.id)}>Open transaction draft</button>
            <form onSubmit={event => {
              event.preventDefault();
              void send({ path: '/transaction-templates/' + template.id + '/archive', key: crypto.randomUUID(),
                body: { version: template.version, confirm: true } });
            }}>
              <fieldset className="field-stack" disabled={disabled}><legend>Archive template</legend>
                <label><input type="checkbox" required /> I understand this template will become read-only</label>
                <button className="button secondary">Archive template</button>
              </fieldset>
            </form>
          </div>}
        </article>)}
        {templates.data.items.length >= 100
          ? <p>This workspace has reached its 100-template limit, including archived templates.</p>
          : !accounts.data || !categories.data
            ? <Status error={accounts.error ?? categories.error} retry={() => { accounts.retry(); categories.retry(); }}
              pending="Loading accounts and categories…" />
            : <form onSubmit={create}><fieldset className="field-stack" disabled={disabled}>
              <legend>New transaction template</legend>
              <label>Title<input name="title" maxLength={80} required /></label>
              <label>Type<select name="kind" value={kind} onChange={event => setKind(event.target.value === 'income' ? 'income' : 'expense')}>
                <option value="expense">Expense</option><option value="income">Income</option>
              </select></label>
              <label>Account<select name="accountId" required defaultValue="">
                <option value="" disabled>Choose active account</option>
                {eligibleAccounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
              </select></label>
              <label>Category<select name="categoryId" key={kind} required defaultValue="">
                <option value="" disabled>Choose active category</option>
                {eligibleCategories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select></label>
              <label>Amount (INR)<input name="amount" inputMode="decimal" maxLength={17} required /></label>
              <label>Notes (optional)<textarea name="notes" maxLength={500} rows={2} /></label>
              <button className="button primary" disabled={!eligibleAccounts.length || !eligibleCategories.length}>Create template</button>
            </fieldset></form>}
      </section>}
  </>;
}
