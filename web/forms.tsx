import { useRef, useState } from 'react';
import { CategorySuggestion } from './m3/CategorySuggestion.tsx';
import { ReportingExclusion } from './m2/ReportingExclusion.tsx';
import { ExpenseSplitPanel } from './m3/ExpenseSplitPanel.tsx';
import type { SplitSnapshot, SubmitSplit } from './m3/split-mutation-attempts.ts';
import type { FormEvent, ReactNode } from 'react';
import { accountKinds, transactionKinds } from '../shared/contracts.ts';
import type { Account, Category, Identity, Transaction, TransactionInput, TransactionKind } from '../shared/contracts.ts';
import { postingDateBounds, rupeeInput } from '../shared/money.ts';
import { hasTemplateReferences } from '../shared/transaction-templates.ts';
import type { TemplateDraft } from '../shared/transaction-templates.ts';
import { cloneTransactionDraft, hasCloneReferences } from './transaction-clone.ts';
import type { CloneDraft } from './transaction-clone.ts';
import { useRequest, useSubmission } from './api.ts';
import type { PostingRequest } from './posting-attempts.ts';
import { accountLabels, Empty, fullDate, kindLabels, localDateTime, Money, Status } from './widgets.tsx';

function value(data: FormData, name: string) { return String(data.get(name) ?? ''); }

export function AccountForm({ identity, account, done }: { identity: Identity; account?: Account; done: () => void }) {
  const request = useSubmission(identity.csrfToken);
  const frozen = Boolean(account?.hasHistory || account?.archivedAt);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = value(data, 'name');
    const financial = frozen ? {} : { kind: value(data, 'kind'), opening: value(data, 'opening') };
    void request.submit(account ? '/accounts/' + account.id : '/accounts', account ? 'PATCH' : 'POST',
      account ? { name, ...financial, version: account.version } : { name, ...financial }, done);
  }
  return <form className="field-stack" onSubmit={save}>
    <label>Account name<input name="name" required maxLength={80} defaultValue={account?.name} placeholder="e.g. Everyday savings" /></label>
    <label>Account type<select name="kind" defaultValue={account?.kind ?? 'cash'} disabled={frozen}>
      {accountKinds.map(kind => <option key={kind} value={kind}>{accountLabels[kind]}</option>)}
    </select></label>
    <label>Opening balance (₹)<input name="opening" defaultValue={account ? rupeeInput(account.openingPaise) : '0.00'}
      inputMode="decimal" required maxLength={18} disabled={frozen} />
      <small>{frozen ? 'Type and opening balance are locked for this account.' : 'Enter a negative balance for money owed.'}</small>
    </label>
    {request.error && <p role="alert" className="error-message">{request.error}</p>}
    <button className="button primary" type="submit" disabled={request.busy}>{request.busy ? 'Saving…' : 'Save account'}</button>
  </form>;
}

export function CategoryForm({ identity, category, done }: { identity: Identity; category?: Category; done: () => void }) {
  const request = useSubmission(identity.csrfToken);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = value(data, 'name');
    void request.submit(category ? '/categories/' + category.id : '/categories', category ? 'PATCH' : 'POST',
      category ? { name, version: category.version } : { name, kind: value(data, 'kind') }, done);
  }
  return <form className="field-stack" onSubmit={save}>
    <label>Category name<input name="name" required maxLength={80} defaultValue={category?.name} /></label>
    <label>Applies to<select name="kind" defaultValue={category?.kind ?? 'expense'} disabled={Boolean(category)}>
      <option value="expense">Expenses</option><option value="income">Income</option>
    </select></label>
    {request.error && <p role="alert" className="error-message">{request.error}</p>}
    <button className="button primary" type="submit" disabled={request.busy}>{request.busy ? 'Saving…' : 'Save category'}</button>
  </form>;
}

export type SubmitPosting = (request: PostingRequest) => Promise<string>;

export function PostingForm({ item, draft, clone, submit, busy, onCreateAccount, onCancelClone, enableCategoryRules }: {
  item?: Transaction; draft?: TemplateDraft; clone?: CloneDraft; submit: SubmitPosting; busy: boolean;
  onCreateAccount: () => void; onCancelClone?: () => void; enableCategoryRules?: boolean;
}) {
  const [kind, setKind] = useState<TransactionKind>(item?.kind ?? draft?.kind ?? clone?.kind ?? 'expense');
  const [ruleNotes, setRuleNotes] = useState(item?.notes ?? draft?.notes ?? clone?.notes ?? '');
  const categorySelect = useRef<HTMLSelectElement | null>(null);
  const accounts = useRequest<{ items: Account[] }>('/accounts');
  const categories = useRequest<{ items: Category[] }>('/categories');
  const [error, setError] = useState('');
  if (!accounts.data || !categories.data) {
    return <Status error={accounts.error ?? categories.error} retry={() => { accounts.retry(); categories.retry(); }} />;
  }
  if (draft && !hasTemplateReferences(draft, accounts.data.items, categories.data.items)) {
    return <p role="alert">The template account or category changed. Close this draft and create a new template.</p>;
  }
  if (clone && !hasCloneReferences(clone, accounts.data.items, categories.data.items)) {
    return <div className="field-stack"><p role="alert">The original account or category changed or is no longer active.</p>
      <button type="button" className="button secondary" onClick={onCancelClone}>Cancel draft</button></div>;
  }
  const eligible = accounts.data.items.filter(account => !account.archivedAt || account.id === item?.accountId || account.id === item?.destinationId);
  const categoryOptions = categories.data.items.filter(category => category.kind === kind && (!category.archivedAt || category.id === item?.categoryId));
  if (!eligible.length) {
    return <Empty title="Create an account to get started"><button className="button primary" onClick={onCreateAccount}>Add account</button></Empty>;
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const input: TransactionInput = {
      kind, accountId: value(data, 'accountId'), amount: value(data, 'amount'),
      occurredAt: value(data, 'occurredAt') + ':00+05:30', notes: value(data, 'notes'),
      ...(kind === 'transfer' ? { destinationId: value(data, 'destinationId') } : { categoryId: value(data, 'categoryId') }),
    };
    if (item && value(data, 'occurredAt') === localDateTime(new Date(item.occurredAt))) input.occurredAt = item.occurredAt;
    const account = eligible.find(candidate => candidate.id === input.accountId)?.name;
    const destination = eligible.find(candidate => candidate.id === input.destinationId)?.name;
    const description = `${item ? 'Edit' : 'Add'} ${kindLabels[kind].toLowerCase()} of ₹${input.amount} · ${account ?? 'Account'}${destination ? ' → ' + destination : ''} · ${value(data, 'occurredAt').replace('T', ' ')} IST`;
    setError('');
    if (!item && clone?.fixtureSource) {
      setError(await submit({ path: '/transactions/' + clone.fixtureSource.id + '/fixture-clone', method: 'POST',
        body: { version: clone.fixtureSource.version, transaction: input }, description }));
      return;
    }
    setError(await submit({ path: item ? '/transactions/' + item.id : '/transactions', method: item ? 'PATCH' : 'POST',
      body: item ? { version: item.version, transaction: input } : input, description }));
  }
  const existingDate = item ? localDateTime(new Date(item.occurredAt)) : undefined;
  const bounds = postingDateBounds(existingDate);
  const options = eligible.map(account => <option key={account.id} value={account.id}>{account.name}{account.archivedAt ? ' (archived)' : ''}</option>);
  return <form className="field-stack" onSubmit={save}>
    {clone && <p className="local-notice">Review this new draft before saving. The original transaction and its labels stay unchanged.</p>}
    {clone?.fixtureSource && <p>Saving also copies any category split. For a split expense, keep the original account, category, and amount.</p>}
    <fieldset className="type-picker"><legend>Type</legend>
      {transactionKinds.map(option => <label key={option}><input type="radio" name="kind" checked={kind === option} onChange={() => setKind(option)} />{kindLabels[option]}</label>)}
    </fieldset>
    <label>Amount (₹)<input name="amount" inputMode="decimal" placeholder="0.00" required maxLength={17} defaultValue={item ? rupeeInput(item.amountPaise) : clone ? rupeeInput(clone.amountPaise) : draft && rupeeInput(draft.amountPaise)} /></label>
    <div className="form-columns">
      <label>{kind === 'transfer' ? 'From account' : 'Account'}<select name="accountId" defaultValue={item?.accountId ?? draft?.accountId ?? clone?.accountId ?? ''} required>
        <option value="" disabled>Choose account</option>{options}
      </select></label>
      {kind === 'transfer' ? <label>To account<select name="destinationId" defaultValue={item?.destinationId ?? ''} required>
        <option value="" disabled>Choose destination</option>{options}
      </select></label> : <label>Category<select ref={categorySelect} key={kind} name="categoryId" defaultValue={item?.categoryId ?? (draft?.kind === kind ? draft.categoryId : undefined) ?? (clone?.kind === kind ? clone.categoryId : undefined) ?? ''} required>
        <option value="" disabled>{categoryOptions.length ? 'Choose category' : 'No active categories'}</option>
        {categoryOptions.map(category => <option key={category.id} value={category.id}>{category.name}{category.archivedAt ? ' (archived)' : ''}</option>)}
      </select></label>}
    </div>
    <label>Date and time (IST)<input name="occurredAt" type="datetime-local" min={bounds.min} max={bounds.max}
      required defaultValue={existingDate ?? localDateTime()} /></label>
    <label>Notes <small>(optional)</small><textarea name="notes" rows={2} maxLength={500} defaultValue={item?.notes ?? draft?.notes ?? clone?.notes}
      onChange={enableCategoryRules ? event => setRuleNotes(event.target.value) : undefined} /></label>
    {enableCategoryRules && !item && kind !== 'transfer' && <CategorySuggestion notes={ruleNotes} kind={kind}
      categories={categoryOptions} onAccept={id => { if (categorySelect.current) categorySelect.current.value = id; }} />}
    {kind === 'transfer' && eligible.length < 2 && <p className="local-notice">Add a second active account to record a transfer.</p>}
    {error && <p role="alert" className="error-message">{error}</p>}
    <button className="button primary" type="submit" disabled={busy || (kind === 'transfer' ? eligible.length < 2 : !categoryOptions.length)}>
      {busy ? 'Saving…' : 'Save transaction'}
    </button>
    {clone && <button type="button" className="button secondary" onClick={onCancelClone}>Cancel draft</button>}
  </form>;
}

export function PostingDetail({ id, submit, busy, close, revision, labels, onClone, reportingCsrf, onReportingChanged, splitState, submitSplit, retrySplit, postingBlocked }: {
  id: string; submit: SubmitPosting; busy: boolean; close: () => void; revision?: number; labels?: ReactNode;
  onClone?: (draft: CloneDraft) => void;
  reportingCsrf?: string; onReportingChanged?: () => void;
  splitState: SplitSnapshot; submitSplit: SubmitSplit; retrySplit: () => void; postingBlocked: boolean;
}) {
  const result = useRequest<Transaction & { syntheticCloneSource?: true }>('/transactions/' + id, revision);
  const [error, setError] = useState('');
  const [view, setView] = useState<'detail' | 'edit' | 'void'>('detail');
  if (!result.data) return <Status error={result.error} retry={result.retry} />;
  const item = result.data;
  const splitBlocked = splitState.busyId !== null || splitState.unresolved !== null;
  const cloned = onClone ? cloneTransactionDraft(item) : null;
  async function confirmVoid() {
    setError('');
    setError(await submit({ path: '/transactions/' + id + '/void', method: 'POST', body: { version: item.version, confirm: true },
      description: `Void ${kindLabels[item.kind].toLowerCase()} of ₹${rupeeInput(item.amountPaise)} · ${item.accountName} · ${fullDate.format(new Date(item.occurredAt))} IST` }));
  }
  if (view === 'edit') return <PostingForm item={item} submit={submit} busy={busy} onCreateAccount={close} />;
  if (view === 'void') return <div className="field-stack">
    <p>Void this transaction? Its record will stay in history and its effect on balances and monthly totals will be removed.</p>
    {error && <p role="alert" className="error-message">{error}</p>}
    <div className="actions">
      <button className="button danger" disabled={busy} onClick={() => void confirmVoid()}>{busy ? 'Voiding…' : 'Confirm void'}</button>
      <button className="button secondary" onClick={() => setView('detail')}>Cancel</button>
    </div>
  </div>;
  return <div className="field-stack">
    <p className="detail-value"><Money value={item.kind === 'expense' ? '-' + item.amountPaise : item.amountPaise} /></p>
    <dl className="detail-list">
      <dt>Type</dt><dd>{kindLabels[item.kind]}</dd>
      <dt>Account</dt><dd>{item.accountName}{item.destinationName ? ' → ' + item.destinationName : ''}</dd>
      {item.categoryName && <><dt>Category</dt><dd>{item.categoryName}</dd></>}
      <dt>Date and time</dt><dd>{fullDate.format(new Date(item.occurredAt))} IST</dd>
      <dt>Notes</dt><dd>{item.notes || '—'}</dd><dt>Status</dt><dd>{item.voidedAt ? 'Voided' : 'Active'}</dd>
    </dl>
    {!splitBlocked && labels}
    {item.syntheticCloneSource === true && item.kind === 'expense' &&
      <ExpenseSplitPanel key={id} item={item} revision={revision} refreshDetail={result.retry}
        splitState={splitState} submit={submitSplit} retry={retrySplit} postingBusy={postingBlocked} />}
    {!splitBlocked && reportingCsrf && onReportingChanged && !item.voidedAt && item.kind === 'expense' &&
      <ReportingExclusion key={id} id={id} csrf={reportingCsrf} revision={revision}
        changed={() => { result.retry(); onReportingChanged(); }} />}
    {!item.voidedAt && <div className="actions">
      <button className="button primary" disabled={splitBlocked} onClick={() => setView('edit')}>Edit transaction</button>
      {onClone && cloned && <button type="button" className="button secondary" disabled={busy}
        onClick={() => onClone(cloned)}>Clone as draft</button>}
      {onClone && item.kind === 'transfer' && <p>Cloning is unavailable for transfers.</p>}
      <button className="button secondary" disabled={splitBlocked} onClick={() => setView('void')}>Void transaction</button>
    </div>}
  </div>;
}
