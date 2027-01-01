import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import type { Account, Category, Dashboard, Identity, Page, Transaction } from '../shared/contracts.ts';
import { transactionKinds } from '../shared/contracts.ts';
import { currentIndiaMonth } from '../shared/money.ts';
import { api, errorMessage, postingSession, splitMutationSession, RequestFailure, useRequest, useSubmission } from './api.ts';
import { AccountForm, CategoryForm, PostingDetail, PostingForm } from './forms.tsx';
import type { SubmitPosting } from './forms.tsx';
import { emptyPostingSnapshot } from './posting-attempts.ts';
import type { PostingAttempts } from './posting-attempts.ts';
import { emptySplitSnapshot } from './m3/split-mutation-attempts.ts';
import type { SplitAttempts, SubmitSplit } from './m3/split-mutation-attempts.ts';
import { accountLabels, Brand, Empty, kindLabels, LedgerRows, Metrics, Modal, Money, Status } from './widgets.tsx';
import { ImportReview } from './m2/ImportReview.tsx';
import { importMenuItem, importSession } from './m2/import-navigation.ts';
import { CategoryReport } from './m2/CategoryReport.tsx';
import { reportMenuItem } from './m2/report-controller.ts';
import { ReconcileStatement } from './m2/ReconcileStatement.tsx';
import { PersonalCsvDownload } from './m2/PersonalCsvDownload.tsx';
import { PersonalXlsxDownload } from './m3/PersonalXlsxDownload.tsx';
import { ForeignAccountDrafts } from './m4/ForeignAccountDrafts.tsx';
import { RealCurrencyAccounts } from './m4/RealCurrencyAccounts.tsx';
import { RealCurrencyTransfers } from './m4/RealCurrencyTransfers.tsx';
import { ManualDebtFixture } from './m4/ManualDebtFixture.tsx';
import { ManualCardFixture } from './m4/ManualCardFixture.tsx';
import { ManualInvestmentFixture } from './m4/ManualInvestmentFixture.tsx';
import { TransactionLabelEditor } from './m2/TransactionLabelEditor.tsx';
import { Budgets } from './m3/Budgets.tsx';
import { Goals } from './m3/Goals.tsx';
import { PlannedPayments } from './m3/PlannedPayments.tsx';
import { RecurringReminders } from './m3/RecurringReminders.tsx';
import { TransactionTemplates } from './m3/TransactionTemplates.tsx';
import { ExpenseForecast } from './m3/ExpenseForecast.tsx';
import { SavedHistoryFilters } from './m3/SavedHistoryFilters.tsx';
import { CategoryRules } from './m3/CategoryRules.tsx';
import { BulkExpenseCategory } from './m3/BulkExpenseCategory.tsx';
import { historyFilterParams } from '../shared/history-filter-form.ts';
import type { HistoryFilterForm } from '../shared/history-filter-form.ts';
import type { TemplateDraft } from '../shared/transaction-templates.ts';
import type { CloneDraft } from './transaction-clone.ts';
import { reconciliationMenuItem } from './m2/reconciliation-controller.ts';

const menu = [
  { path: '/app', name: 'Overview', icon: '◫' }, { path: '/app/accounts', name: 'Accounts', icon: '▤' },
  { path: '/app/transactions', name: 'Activity', icon: '⇄' }, { path: '/app/categories', name: 'Categories', icon: '◇' },
  { path: '/app/preferences', name: 'Settings', icon: '⚙' },
] as const;

type Selection =
  | { kind: 'add'; title: string; separate?: boolean; draft?: TemplateDraft; clone?: CloneDraft }
  | { kind: 'account-form'; title: string; account?: Account }
  | { kind: 'account'; title: string; id: string }
  | { kind: 'category'; title: string; category?: Category }
  | { kind: 'transaction'; title: string; id: string };

type Select = (selection: Selection) => void;

const noPostingSubscription = () => () => {};
const noPostingSnapshot = () => emptyPostingSnapshot;
const noSplitSnapshot = () => emptySplitSnapshot;

function PostingRetries({ attempts, busy, retry }: {
  attempts: ReturnType<PostingAttempts['getSnapshot']>['unresolved']; busy: boolean; retry: (key: string) => void;
}) {
  return <section className="field-stack" aria-label="Unresolved transaction requests">
    <p>Expenseer could not confirm these requests. They may already have been saved. Retry the original request to recover its result.</p>
    {attempts.map(attempt => <div className="field-stack" key={attempt.key}>
      <strong>{attempt.description}</strong>
      <p className="error-message">{attempt.error}</p>
      <button className="button secondary" disabled={busy} onClick={() => retry(attempt.key)}>Retry original request</button>
    </div>)}
  </section>;
}

function AccountRows({ items, select }: { items: Account[]; select: Select }) {
  return <ul className="compact-list account-list">{items.map(account => <li key={account.id}>
    <button className="account-row" onClick={() => select({ kind: 'account', title: 'Account details', id: account.id })}>
      <span className="account-icon" aria-hidden="true">{account.kind === 'credit_card' ? '▰' : account.kind === 'cash' ? '₹' : '▤'}</span>
      <span className="account-name"><strong>{account.name}</strong><small>{accountLabels[account.kind]}{account.archivedAt ? ' · Archived' : ''}</small></span>
      <Money value={account.balancePaise} />
    </button>
  </li>)}</ul>;
}

function Overview({ identity, revision, select, navigate }: { identity: Identity; revision: number; select: Select; navigate: (path: string) => void }) {
  const [month, setMonth] = useState(currentIndiaMonth);
  const result = useRequest<Dashboard>('/dashboard?month=' + month, revision);
  const data = result.data;
  const visibleAccounts = data?.accounts.filter(account => identity.showArchivedAccounts || !account.archivedAt) ?? [];
  return <>
    <div className="page-heading"><div><h1>Overview</h1><p>Welcome, {identity.name}. Here’s where your money stands.</p></div>
      <label className="month-select"><span>Reporting month · IST</span><input type="month" min="2000-01" max="2099-12" value={month}
        onChange={event => { if (/^20\d\d-(0[1-9]|1[0-2])$/.test(event.target.value)) setMonth(event.target.value); }} /></label>
    </div>
    {data ? <>
      <Metrics data={data} />
      <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-title"><h2>Accounts</h2><button className="text-button" onClick={() => navigate('/app/accounts')}>View accounts</button></div>
          {visibleAccounts.length ? <AccountRows items={visibleAccounts} select={select} /> : <Empty title="No visible accounts">
            <button className="button secondary small" onClick={() => select({ kind: 'account-form', title: 'Add account' })}>Add account</button>
          </Empty>}
        </section>
        <section className="panel">
          <div className="panel-title"><h2>Recent activity</h2><button className="text-button" onClick={() => navigate('/app/transactions')}>View activity</button></div>
          {data.recent.length ? <LedgerRows items={data.recent} onSelect={id => select({ kind: 'transaction', title: 'Transaction details', id })} />
            : <Empty title="No transactions yet">Add an income, expense or transfer to start.</Empty>}
        </section>
      </div>
    </> : <Status error={result.error} retry={result.retry} />}
  </>;
}

function AccountPage({ identity, revision, select }: { identity: Identity; revision: number; select: Select }) {
  const result = useRequest<{ items: Account[] }>('/accounts', revision);
  const [showArchived, setShowArchived] = useState(identity.showArchivedAccounts);
  const items = result.data?.items.filter(account => showArchived || !account.archivedAt);
  return <>
    <div className="page-heading"><div><h1>Accounts</h1><p>Track cash, bank accounts and cards independently.</p></div>
      <button className="button primary" onClick={() => select({ kind: 'account-form', title: 'Add account' })}>+ Add account</button>
    </div>
    <section className="panel">
      <label className="check"><input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />Show archived accounts</label>
      {items ? items.length ? <AccountRows items={items} select={select} />
        : <Empty title="No accounts to show">Add an account or show archived accounts.</Empty>
        : <Status error={result.error} retry={result.retry} />}
    </section>
  </>;
}

function AccountDetail({ id, identity, select, changed }: { id: string; identity: Identity; select: Select; changed: () => void }) {
  const result = useRequest<Account>('/accounts/' + id);
  const history = useRequest<Page<Transaction>>('/transactions?accountId=' + id + '&limit=5');
  const request = useSubmission(identity.csrfToken);
  if (!result.data) return <Status error={result.error} retry={result.retry} />;
  const account = result.data;
  return <div className="field-stack">
    <div><h3>{account.name}</h3><p className="detail-value"><Money value={account.balancePaise} /></p></div>
    <dl className="detail-list"><dt>Type</dt><dd>{accountLabels[account.kind]}</dd>
      <dt>Opening balance</dt><dd><Money value={account.openingPaise} /></dd>
      <dt>Status</dt><dd>{account.archivedAt ? 'Archived' : 'Active'}</dd></dl>
    {request.error && <p role="alert" className="error-message">{request.error}</p>}
    <div className="actions">
      <button className="button primary" onClick={() => select({ kind: 'account-form', title: 'Edit account', account })}>Edit account</button>
      <button className="button secondary" disabled={request.busy} onClick={() => void request.submit('/accounts/' + id, 'PATCH',
        { version: account.version, archived: !account.archivedAt }, () => { changed(); result.retry(); })}>
        {request.busy ? 'Saving…' : account.archivedAt ? 'Restore account' : 'Archive account'}
      </button>
    </div>
    <h3>Recent transactions</h3>
    {history.data ? history.data.items.length ? <LedgerRows items={history.data.items} onSelect={item => select({ kind: 'transaction', title: 'Transaction details', id: item })} />
      : <Empty title="No activity on this account" /> : <Status error={history.error} retry={history.retry} />}
  </div>;
}

function CategoryItem({ category, identity, select, changed }: { category: Category; identity: Identity; select: Select; changed: () => void }) {
  const request = useSubmission(identity.csrfToken);
  return <li className="category-row">
    <span><strong>{category.name}</strong>{category.archivedAt && <small>Archived</small>}
      {request.error && <small className="error-message" role="alert">{request.error}</small>}</span>
    <div className="actions">
      <button className="text-button" aria-label={'Rename ' + category.name}
        onClick={() => select({ kind: 'category', title: 'Rename category', category })}>Rename</button>
      <button className="text-button" disabled={request.busy} aria-label={(category.archivedAt ? 'Restore ' : 'Archive ') + category.name}
        onClick={() => void request.submit('/categories/' + category.id, 'PATCH',
          { version: category.version, archived: !category.archivedAt }, changed)}>
        {request.busy ? 'Saving…' : category.archivedAt ? 'Restore' : 'Archive'}
      </button>
    </div>
  </li>;
}

function CategoryPage({ identity, revision, select, changed }: { identity: Identity; revision: number; select: Select; changed: () => void }) {
  const result = useRequest<{ items: Category[] }>('/categories', revision);
  const categoryItems = result.data?.items;
  return <>
    <div className="page-heading"><div><h1>Categories</h1><p>Organise income and expenses with categories for your workspace.</p></div>
      <button className="button primary" onClick={() => select({ kind: 'category', title: 'Add category' })}>+ Add category</button>
    </div>
    {categoryItems ? <div className="two-columns">{(['expense', 'income'] as const).map(kind => <section className="panel" key={kind}>
      <h2>{kindLabels[kind]} categories</h2>
      <ul className="compact-list">{categoryItems.filter(category => category.kind === kind).map(category =>
        <CategoryItem key={category.id} category={category} identity={identity} select={select} changed={changed} />)}</ul>
    </section>)}</div> : <Status error={result.error} retry={result.retry} />}
  </>;
}

function LedgerPage({ revision, select, savedFilterCsrf, bulkExpenseCsrf, refresh }: { revision: number; select: Select; savedFilterCsrf?: string; bulkExpenseCsrf?: string; refresh?: () => void }) {
  const accounts = useRequest<{ items: Account[] }>('/accounts', revision);
  const categories = useRequest<{ items: Category[] }>('/categories', revision);
  const [query, setQuery] = useState('');
  const [filterFailure, setFilterFailure] = useState('');
  const [applied, setApplied] = useState<HistoryFilterForm>({});
  const [preset, setPreset] = useState<HistoryFilterForm>({});
  const [formKey, setFormKey] = useState(0);
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim() || undefined;
    const from = value('from');
    const to = value('to');
    if (from && to && from > to) {
      setFilterFailure('The last date must be on or after the first date.');
      return;
    }
    const filters: HistoryFilterForm = {
      accountId: value('accountId'), categoryId: value('categoryId'),
      kind: transactionKinds.find(kind => kind === data.get('kind')), search: value('search'),
      includeVoided: data.get('includeVoided') === 'true', from, to,
    };
    setFilterFailure('');
    setApplied(filters);
    setQuery(historyFilterParams(filters).toString());
  }
  function applySaved(filters: HistoryFilterForm) {
    if ((filters.accountId && !accounts.data?.items.some(item => item.id === filters.accountId && !item.archivedAt))
      || (filters.categoryId && !categories.data?.items.some(item => item.id === filters.categoryId && !item.archivedAt))) return false;
    setFilterFailure('');
    setApplied(filters);
    setPreset(filters);
    setFormKey(value => value + 1);
    setQuery(historyFilterParams(filters).toString());
    return true;
  }
  function clearFilters() {
    setQuery('');
    setFilterFailure('');
    setApplied({});
    setPreset({});
    setFormKey(value => value + 1);
  }
  return <>
    <div className="page-heading"><div><h1>Activity</h1><p>Search and review income, expenses and transfers.</p></div></div>
    <section className="panel filters">
      <form key={formKey} onSubmit={filter} onReset={clearFilters}>
        <div className="filter-grid">
          <label>Search<input type="search" name="search" defaultValue={preset.search} placeholder="Notes, accounts, categories" maxLength={120} /></label>
          <label>Account<select name="accountId" defaultValue={preset.accountId}><option value="">All accounts</option>{accounts.data?.items.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          <label>Category<select name="categoryId" defaultValue={preset.categoryId}><option value="">All categories</option>{categories.data?.items.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          <label>Type<select name="kind" defaultValue={preset.kind}><option value="">All types</option>{transactionKinds.map(kind => <option value={kind} key={kind}>{kindLabels[kind]}</option>)}</select></label>
          <label>From (IST)<input type="date" name="from" defaultValue={preset.from} min="2000-01-01" max="2099-12-31" /></label>
          <label>Through (IST)<input type="date" name="to" defaultValue={preset.to} min="2000-01-01" max="2099-12-31" /></label>
        </div>
        {(accounts.error || categories.error) && <Status error={accounts.error ?? categories.error} retry={() => { accounts.retry(); categories.retry(); }} />}
        {filterFailure && <p className="error-message" role="alert">{filterFailure}</p>}
        <div className="filter-bottom">
          <label className="check"><input type="checkbox" name="includeVoided" value="true" defaultChecked={preset.includeVoided} />Include voided</label>
          <div className="actions"><button type="reset" className="button secondary small">Clear</button><button className="button primary small">Apply filters</button></div>
        </div>
      </form>
    </section>
    {savedFilterCsrf && <SavedHistoryFilters csrf={savedFilterCsrf} current={applied} onApply={applySaved} />}
    <HistoryResults key={query + ':' + revision} query={query} select={select} bulkExpenseCsrf={bulkExpenseCsrf} refresh={refresh} />
  </>;
}

function HistoryResults({ query, select, bulkExpenseCsrf, refresh }: { query: string; select: Select; bulkExpenseCsrf?: string; refresh?: () => void }) {
  const url = '/transactions?' + query;
  const result = useRequest<Page<Transaction>>(url);
  const [extra, setExtra] = useState<Page<Transaction> | null>(null);
  const [failed, setFailed] = useState('');
  const [loading, setLoading] = useState(false);
  const cursor = extra ? extra.nextCursor : result.data?.nextCursor;
  const items = [...(result.data?.items ?? []), ...(extra?.items ?? [])];

  async function loadMore() {
    if (!cursor || loading) return;
    const params = new URLSearchParams(query);
    params.set('cursor', cursor);
    setLoading(true);
    setFailed('');
    try {
      const page = await api<Page<Transaction>>('/transactions?' + params);
      setExtra(current => ({ ...page, items: [...(current?.items ?? []), ...page.items] }));
    } catch (error) {
      setFailed(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }

  return <section className="panel history-results" aria-label="Transaction results">
    {result.data ? items.length ? <LedgerRows items={items} onSelect={id => select({ kind: 'transaction', title: 'Transaction details', id })} />
      : <Empty title="No matching transactions">Change your filters or add a transaction.</Empty>
      : <Status error={result.error} retry={result.retry} />}
    {bulkExpenseCsrf && refresh && result.data && !loading && <BulkExpenseCategory
      key={JSON.stringify(items.slice(-25).map(({ id, version }) => [id, version]))}
      items={items.slice(-25)} csrf={bulkExpenseCsrf} refresh={refresh} />}
    {failed && <p role="alert" className="error-message">{failed}</p>}
    {cursor && <button className="button secondary load-more" disabled={loading} onClick={() => void loadMore()}>{loading ? 'Loading…' : 'Load more'}</button>}
  </section>;
}

function Preferences({ identity, update, signOut }: { identity: Identity; update: (showArchivedAccounts: boolean) => void; signOut: () => void }) {
  const request = useSubmission(identity.csrfToken);
  const [showArchived, setShowArchived] = useState(identity.showArchivedAccounts);
  const [notice, setNotice] = useState('');
  return <>
    <div className="page-heading"><div><h1>Settings</h1><p>Manage display preferences for your personal workspace.</p></div></div>
    <section className="panel preferences">
      <h2>Display preferences</h2>
      <form className="field-stack" onSubmit={event => {
        event.preventDefault();
        setNotice('');
        void request.submit<{ showArchivedAccounts: boolean }>('/preferences', 'PATCH', { showArchivedAccounts: showArchived },
          value => { update(value.showArchivedAccounts); setNotice('Preferences saved.'); });
      }}>
        <label className="check"><input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />Show archived accounts in account lists by default</label>
        <dl className="detail-list"><dt>Currency</dt><dd>Indian rupee (INR)</dd><dt>Time zone</dt><dd>Asia/Kolkata</dd><dt>Locale</dt><dd>English (India)</dd><dt>Plan</dt><dd>Free</dd></dl>
        {notice && <p role="status" className="success-message">{notice}</p>}
        {request.error && <p role="alert" className="error-message">{request.error}</p>}
        <div className="actions"><button className="button primary" disabled={request.busy}>{request.busy ? 'Saving…' : 'Save preferences'}</button>
          <button className="button secondary" type="button" onClick={signOut}>Sign out</button></div>
      </form>
    </section>
  </>;
}

function Operations({ signOut }: { signOut: () => void }) {
  const info = useRequest<{ counts: Record<string, string>; plans: { code: string; name: string; activeSubscriptions: string }[] }>('/admin/overview');
  return <main className="wrap demo-page"><div className="page-heading"><div><h1>Operations</h1><p>Workspace and subscription counts.</p></div>
    <button className="button secondary" onClick={signOut}>Sign out</button></div>
    {info.data ? <section className="panel"><dl className="detail-list">
      {Object.entries({ users: 'Users', verifiedUsers: 'Verified users', workspaces: 'Workspaces', activeSessions: 'Active sessions' }).map(([key, label]) =>
        <div className="detail-pair" key={key}><dt>{label}</dt><dd>{info.data?.counts[key]}</dd></div>)}
      {info.data.plans.map(plan => <div className="detail-pair" key={plan.code}><dt>{plan.name} subscriptions</dt><dd>{plan.activeSubscriptions}</dd></div>)}
    </dl></section> : <Status error={info.error} retry={info.retry} />}
  </main>;
}

type WorkspaceIdentity = Identity & { features?: { reconciliation?: boolean; personalCsv?: boolean; personalXlsx?: boolean; foreignAccountDrafts?: boolean; foreignTransferDrafts?: boolean; realCurrencyAccounts?: boolean; realCurrencyTransferRecords?: boolean; realCurrencyExportV3?: boolean; realCurrencyAccountAdmissionV3?: boolean; manualDebtFixture?: boolean; manualDebtFixtureRecords?: boolean; manualInvestmentFixture?: boolean; manualInvestmentFixtureRecords?: boolean; manualCardFixture?: boolean; manualCardFixtureRecords?: boolean; labels?: boolean; budgets?: boolean; goals?: boolean; plannedPayments?: boolean; recurringReminders?: boolean; transactionTemplates?: boolean; expenseForecast?: boolean; savedHistoryFilters?: boolean; categoryRules?: boolean; bulkExpenseCategory?: boolean; reportingExclusions?: boolean } };

export function Workspace({ enableCsvImport = false, enableCategoryReports = false, enableReconciliation = false }: {
  enableCsvImport?: boolean; enableCategoryReports?: boolean; enableReconciliation?: boolean;
}) {
  const [auth, setAuth] = useState<{ identity: WorkspaceIdentity; posting: PostingAttempts | null; splits: SplitAttempts | null } | null>(null);
  const identity = auth?.identity;
  const posting = auth?.posting;
  const splits = auth?.splits;
  const [cloneSession, setCloneSession] = useState<PostingAttempts | null>(null);
  const [failure, setFailure] = useState('');
  const [logoutFailure, setLogoutFailure] = useState('');
  const [check, setCheck] = useState(0);
  const [path, setPath] = useState(window.location.pathname.replace(/\/$/, ''));
  const [selection, select] = useState<Selection | null>(null);
  const [revision, setRevision] = useState(0);
  const { busy, unresolved } = useSyncExternalStore(posting?.subscribe ?? noPostingSubscription,
    posting?.getSnapshot ?? noPostingSnapshot);

  const splitState = useSyncExternalStore(splits?.subscribe ?? noPostingSubscription, splits?.getSnapshot ?? noSplitSnapshot);
  const splitBlocked = splitState.busyId !== null || splitState.unresolved !== null;
  useLayoutEffect(() => () => posting?.dispose(), [posting]);
  useLayoutEffect(() => () => splits?.dispose(), [splits]);

  useEffect(() => {
    if (!posting || import.meta.env.VITE_EXPENSEER_M3_TRANSACTION_CLONE !== '1') return;
    const controller = new AbortController();
    void api<{ syntheticCodes: boolean }>('/auth/local-mode', { signal: controller.signal }).then(
      mode => {
        if (!controller.signal.aborted && mode.syntheticCodes === true) setCloneSession(posting);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [posting]);

  useEffect(() => {
    const cancel = new AbortController();
    api<WorkspaceIdentity>('/auth/me', { signal: cancel.signal }).then(
      value => {
        // Each authenticated workspace owns attempts bound to its server session's CSRF token.
        if (!cancel.signal.aborted) setAuth({ identity: value, posting: value.isAdmin ? null : postingSession(value.csrfToken), splits: value.isAdmin ? null : splitMutationSession(value.csrfToken) });
      },
      error => {
        if (cancel.signal.aborted) return;
        if (error instanceof RequestFailure && error.status === 401) window.location.replace('/sign-in');
        else setFailure(errorMessage(error));
      },
    );
    const pop = () => { setPath(window.location.pathname.replace(/\/$/, '')); select(null); };
    const expire = () => { setAuth(null); window.location.replace('/sign-in'); };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) { setAuth(null); select(null); setCheck(value => value + 1); }
    };
    window.addEventListener('popstate', pop);
    window.addEventListener('expenseer-session-expired', expire);
    window.addEventListener('pageshow', restore);
    return () => {
      cancel.abort();
      window.removeEventListener('popstate', pop);
      window.removeEventListener('expenseer-session-expired', expire);
      window.removeEventListener('pageshow', restore);
    };
  }, [check]);

  function navigate(to: string) {
    if (path === to) return;
    window.history.pushState(null, '', to);
    select(null);
    setPath(to);
    window.scrollTo(0, 0);
    window.requestAnimationFrame(() => document.getElementById('workspace-main')?.focus({ preventScroll: true }));
  }

  async function signOut() {
    if (!identity) return;
    setLogoutFailure('');
    try {
      await api('/auth/logout', { method: 'POST', csrf: identity.csrfToken });
      posting?.dispose();
      splits?.dispose();
      setAuth(null);
      select(null);
      window.location.replace('/sign-in');
    } catch (error) {
      setLogoutFailure(errorMessage(error));
    }
  }

  if (!identity) return <main className="wrap demo-page"><Brand /><Status error={failure} retry={() => { setFailure(''); setCheck(value => value + 1); }} pending="Opening workspace…" /></main>;
  if (identity.isAdmin) return <>{logoutFailure && <p role="alert" className="error-message">{logoutFailure}</p>}<Operations signOut={() => void signOut()} /></>;

  const changed = () => setRevision(value => value + 1);
  const close = () => select(null);
  const saved = () => { changed(); close(); };
  function postingSaved() {
    changed();
    select(current => current === selection ? null : current);
  }
  const submitPosting: SubmitPosting = async request => {
    if (splits?.getSnapshot().busyId || splits?.getSnapshot().unresolved) return 'Resolve the pending category split first.';
    const outcome = await posting?.start(request, selection?.kind === 'add' && selection.separate);
    if (outcome?.kind === 'confirmed') postingSaved();
    if (outcome?.kind === 'unresolved' && selection?.kind === 'add' && selection.separate) {
      select(current => current === selection ? { ...selection, separate: false } : current);
    }
    return outcome?.kind === 'rejected' ? outcome.message : '';
  };
  async function retryPosting(key: string) {
    if ((await posting?.retry(key))?.kind === 'confirmed') postingSaved();
  }
  const retry = (key: string) => { if (!splitBlocked) void retryPosting(key); };
  const submitSplit: SubmitSplit = async request => {
    const postingState = posting?.getSnapshot();
    if (!splits || selection?.kind !== 'transaction' || request.id !== selection.id || postingState?.busy || postingState?.unresolved.length) return { kind: 'ignored' };
    const outcome = await splits.start(request);
    if (outcome.kind === 'confirmed') changed();
    return outcome;
  };
  async function retrySplit() {
    if ((await splits?.retry())?.kind === 'confirmed') changed();
  }
  const fixtureCloneAttemptPath = selection?.kind === 'add' && selection.clone?.fixtureSource
    ? '/transactions/' + selection.clone.fixtureSource.id + '/fixture-clone' : undefined;
  const modalAttempts = unresolved.filter(attempt => {
    if (selection?.kind === 'add') return !selection.separate && attempt.path === (fixtureCloneAttemptPath ?? '/transactions');
    if (selection?.kind !== 'transaction') return false;
    const path = '/transactions/' + selection.id;
    return attempt.path === path || attempt.path === path + '/void';
  });
  const csvSession = importSession(identity, enableCsvImport);
  const reportSession = importSession(identity, enableCategoryReports);
  const reconciliationSession = importSession(identity, enableReconciliation && identity.features?.reconciliation === true);
  const workspaceMenu = [...menu, ...(csvSession ? [importMenuItem] : []), ...(reportSession ? [reportMenuItem] : []),
    ...(reconciliationSession ? [reconciliationMenuItem] : []),
    ...(identity.features?.budgets === true ? [{ path: '/app/budgets', name: 'Budgets', icon: '₹' }] : []),
    ...(identity.features?.goals === true ? [{ path: '/app/goals', name: 'Goals', icon: '◎' }] : []),
    ...(identity.features?.plannedPayments === true ? [{ path: '/app/planned-payments', name: 'Planned payments', icon: '◷' }] : []),
    ...(identity.features?.recurringReminders === true ? [{ path: '/app/recurring-reminders', name: 'Monthly reminders', icon: '↻' }] : []),
    ...(identity.features?.transactionTemplates === true ? [{ path: '/app/transaction-templates', name: 'Templates', icon: '▤' }] : []),
    ...(identity.features?.expenseForecast === true ? [{ path: '/app/expense-forecast', name: 'Upcoming expenses', icon: '↗' }] : [])];
  const active = workspaceMenu.some(item => item.path === path) ? path : '/app';

  return <div className="workspace">
    <a className="skip-link" href="#workspace-main">Skip to content</a>
    <aside className="sidebar">
      <Brand />
      <div className="workspace-name"><span className="avatar" aria-hidden="true">{identity.name.slice(0, 1).toUpperCase()}</span><span>{identity.workspaceName}<small>Free workspace</small></span></div>
      <nav aria-label="Workspace navigation">{workspaceMenu.map(item => <a key={item.path} href={item.path} aria-current={active === item.path ? 'page' : undefined}
        onClick={event => {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); navigate(item.path); }
        }}>
        <span aria-hidden="true">{item.icon}</span>{item.name}</a>)}</nav>
      <button className="button primary sidebar-add" onClick={() => select({ kind: 'add', title: 'Add transaction' })}><span aria-hidden="true">＋</span> New transaction</button>
    </aside>
    <main id="workspace-main" className="workspace-main" tabIndex={-1}>
      {logoutFailure && <p role="alert" className="error-message">{logoutFailure}</p>}
      {unresolved.length > 0 && <div className="panel"><PostingRetries attempts={unresolved} busy={busy || splitBlocked} retry={retry} /></div>}
      {splitState.unresolved && <div className="panel" aria-label="Pending category split">
        <p role="alert">The category split result is uncertain. Retry the same request before making another transaction change. Reloading or signing out clears this retry state; check Activity before starting over.</p>
        <p>{splitState.unresolved.error}</p>
        <button className="button secondary" disabled={splitState.busyId !== null} onClick={() => void retrySplit()}>Retry category split</button>
      </div>}
      {csvSession && <div hidden={active !== importMenuItem.path}>
        <div className="page-heading"><div><h1>CSV imports</h1>
          <p>Reloading or leaving this workspace clears the retry state. If an import outcome is unclear, check Activity before starting over.</p>
        </div><button type="button" className="button secondary" onClick={() => navigate('/app/transactions')}>Check activity</button></div>
        <ImportReview sessionKey={csvSession.sessionKey} csrf={csvSession.csrf} />
      </div>}
      {reportSession && active === reportMenuItem.path &&
        <CategoryReport key={JSON.stringify([reportSession.sessionKey, reportSession.csrf])} />}
      {reconciliationSession && active === reconciliationMenuItem.path &&
        <ReconcileStatement key={JSON.stringify([reconciliationSession.sessionKey, reconciliationSession.csrf])}
          csrf={reconciliationSession.csrf} revision={revision} />}
      {active === '/app' && <Overview identity={identity} revision={revision} select={select} navigate={navigate} />}
      {active === '/app/accounts' && <AccountPage identity={identity} revision={revision} select={select} />}
      {active === '/app/transactions' && <LedgerPage key={identity.csrfToken} revision={revision} select={select}
        savedFilterCsrf={identity.features?.savedHistoryFilters === true ? identity.csrfToken : undefined}
        bulkExpenseCsrf={!splitBlocked && identity.features?.bulkExpenseCategory === true ? identity.csrfToken : undefined} refresh={changed} />}
      {active === '/app/categories' && <CategoryPage identity={identity} revision={revision} select={select} changed={changed} />}
      {active === '/app/budgets' && identity.features?.budgets === true &&
        <Budgets key={identity.csrfToken} csrf={identity.csrfToken} revision={revision} />}
      {active === '/app/goals' && identity.features?.goals === true &&
        <Goals key={identity.csrfToken} csrf={identity.csrfToken} revision={revision} />}
      {active === '/app/planned-payments' && identity.features?.plannedPayments === true &&
        <PlannedPayments key={identity.csrfToken} csrf={identity.csrfToken} revision={revision} />}
      {active === '/app/recurring-reminders' && identity.features?.recurringReminders === true &&
        <RecurringReminders key={identity.csrfToken} csrf={identity.csrfToken} revision={revision} />}
      {active === '/app/transaction-templates' && identity.features?.transactionTemplates === true &&
        <TransactionTemplates key={identity.csrfToken} csrf={identity.csrfToken} revision={revision}
          onUse={draft => select({ kind: 'add', title: 'Review transaction draft', draft })} />}
      {active === '/app/expense-forecast' && identity.features?.expenseForecast === true &&
        <ExpenseForecast key={identity.csrfToken} revision={revision} />}
      {active === '/app/preferences' && <Preferences identity={identity} update={showArchivedAccounts =>
        setAuth(current => current && current.posting === posting
          ? { ...current, identity: { ...current.identity, showArchivedAccounts } } : current)} signOut={() => void signOut()} />}
      {active === '/app/preferences' && identity.features?.categoryRules === true &&
        <CategoryRules key={identity.csrfToken} csrf={identity.csrfToken} revision={revision} />}
      {active === '/app/preferences' && identity.features?.personalCsv === true && identity.features?.realCurrencyAccounts !== true && identity.features?.manualDebtFixture !== true && identity.features?.manualInvestmentFixture !== true && identity.features?.manualCardFixture !== true &&
        <PersonalCsvDownload key={identity.csrfToken} />}
      {active === '/app/preferences' && identity.features?.personalXlsx === true && identity.features?.realCurrencyAccounts !== true && identity.features?.manualDebtFixture !== true && identity.features?.manualInvestmentFixture !== true && identity.features?.manualCardFixture !== true &&
        <PersonalXlsxDownload key={identity.csrfToken} />}
      {identity.features?.manualCardFixture === true && <div hidden={active !== '/app/preferences'}>
        <ManualCardFixture key={identity.csrfToken} csrf={identity.csrfToken} visible={active === '/app/preferences'} revision={revision} legacyCsv={identity.features?.personalCsv === true} legacyXlsx={identity.features?.personalXlsx === true}/>
      </div>}
      {identity.features?.manualInvestmentFixture === true && <div hidden={active !== '/app/preferences'}>
        <ManualInvestmentFixture key={identity.csrfToken} csrf={identity.csrfToken} visible={active === '/app/preferences'} legacyCsv={identity.features?.personalCsv === true} legacyXlsx={identity.features?.personalXlsx === true}/>
      </div>}
      {identity.features?.manualDebtFixture === true && <div hidden={active !== '/app/preferences'}>
        <ManualDebtFixture key={identity.csrfToken} csrf={identity.csrfToken} visible={active === '/app/preferences'} legacyCsv={identity.features?.personalCsv === true} legacyXlsx={identity.features?.personalXlsx === true} />
      </div>}
      {identity.features?.realCurrencyTransferRecords === true && identity.features?.realCurrencyExportV3 === true &&
        <div hidden={active !== '/app/preferences'}>
          <RealCurrencyTransfers key={identity.csrfToken} csrf={identity.csrfToken} visible={active === '/app/preferences'} admissionV3={identity.features?.realCurrencyAccountAdmissionV3 === true} />
        </div>}
      {identity.features?.realCurrencyAccounts === true &&
        <div hidden={active !== '/app/preferences'}>
          <RealCurrencyAccounts key={identity.csrfToken} csrf={identity.csrfToken} visible={active === '/app/preferences'}
            legacyCsv={identity.features?.personalCsv === true} legacyXlsx={identity.features?.personalXlsx === true} />
        </div>}
      {active === '/app/preferences' && identity.features?.foreignAccountDrafts === true &&
        <ForeignAccountDrafts key={identity.csrfToken} csrf={identity.csrfToken}
          enableTransfers={identity.features?.foreignTransferDrafts === true} />}
    </main>
    {selection && <Modal key={selection.kind + ('id' in selection ? selection.id : '')} title={selection.title} onClose={close}>
      {modalAttempts.length > 0 && <PostingRetries attempts={modalAttempts} busy={busy} retry={retry} />}
      {selection.kind === 'add' && (modalAttempts.length > 0
        ? (fixtureCloneAttemptPath ? <p>Retry this clone request to confirm its result before creating another copy.</p>
          : <button className="button primary" disabled={busy} onClick={() => select({ ...selection, separate: true })}>Start a separate transaction</button>)
        : <PostingForm draft={selection.draft} clone={selection.clone} enableCategoryRules={identity.features?.categoryRules === true} onCancelClone={close} key={selection.draft?.id} submit={submitPosting} busy={busy || splitBlocked} onCreateAccount={() => select({ kind: 'account-form', title: 'Add account' })} />)}
      {selection.kind === 'account-form' && <AccountForm identity={identity} account={selection.account} done={saved} />}
      {selection.kind === 'category' && <CategoryForm identity={identity} category={selection.category} done={saved} />}
      {selection.kind === 'account' && <AccountDetail id={selection.id} identity={identity} select={select} changed={changed} />}
      {selection.kind === 'transaction' && modalAttempts.length === 0 && <PostingDetail id={selection.id}
        submit={submitPosting} busy={busy || splitBlocked} close={close} revision={revision}
        splitState={splitState} submitSplit={submitSplit} retrySplit={() => void retrySplit()} postingBlocked={busy || unresolved.length > 0}
        reportingCsrf={identity.features?.reportingExclusions === true ? identity.csrfToken : undefined} onReportingChanged={changed}
        onClone={cloneSession === posting && posting ? clone => select({ kind: 'add', title: 'Review cloned transaction draft', clone }) : undefined}
        labels={identity.features?.labels === true && <TransactionLabelEditor transactionId={selection.id}
          csrf={identity.csrfToken} revision={revision} changed={changed} />} />}
    </Modal>}
  </div>;
}
