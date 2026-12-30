import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage, RequestFailure, useRequest } from './api.ts';
import { canSubmitAuth, useAuthAvailability } from './auth-health.ts';
import { demo } from './demo.ts';
import { accountLabels, Brand, LedgerRows, Metrics, Money } from './widgets.tsx';

function PublicNav() {
  return <header className="public-nav wrap">
    <Brand />
    <nav aria-label="Public navigation">
      <a className="nav-link" href="/demo">Demo</a>
      <a className="nav-link" href="/sign-in">Sign in</a>
      <a className="button primary small" href="/register">Create workspace</a>
    </nav>
  </header>;
}

export function PublicPage({ example }: { example: boolean }) {
  return <>
    <PublicNav />
    {example ? <main tabIndex={-1} className="wrap demo-page">
      <div className="page-heading">
        <div><h1>Explore the ledger</h1><p>Fictional example · June 2026 · INR</p></div>
        <a className="button primary" href="/register">Create workspace</a>
      </div>
      <Metrics data={demo} />
      <div className="dashboard-grid">
        <section className="panel"><h2>Accounts</h2>
          <ul className="compact-list">{demo.accounts.map(account => <li key={account.id}>
            <span><strong>{account.name}</strong><small>{accountLabels[account.kind]}</small></span><Money value={account.balancePaise} />
          </li>)}</ul>
        </section>
        <section className="panel"><h2>Recent activity</h2><LedgerRows items={demo.recent} /></section>
      </div>
    </main> : <main tabIndex={-1} className="wrap">
      <section className="hero">
        <div className="hero-copy">
          <p className="hero-label"><span aria-hidden="true" /> The everyday ledger</p>
          <h1>Money in<br />clear view<span>.</span></h1>
          <p>Track what comes in, what goes out, and what you owe. Keep cash, bank accounts and cards together in your own private workspace.</p>
          <div className="actions">
            <a className="button accent" href="/register">Create a free workspace <span aria-hidden="true">↗</span></a>
            <a className="button ghost" href="/demo">View the demo</a>
          </div>
        </div>
        <div className="hero-visual">
          <div className="hero-preview">
            <div className="preview-top"><span>June overview</span><span className="preview-indicator" aria-hidden="true">•••</span></div>
            <div className="preview-balance"><span>Net balance</span><strong><Money value={demo.netBalancePaise} /></strong></div>
            <div className="preview-lines">
              <div><span className="mini-icon income" aria-hidden="true">↙</span><span>Income</span><strong><Money value={demo.incomePaise} /></strong></div>
              <div><span className="mini-icon expense" aria-hidden="true">↗</span><span>Expenses</span><strong><Money value={demo.expensesPaise} /></strong></div>
              <div><span className="mini-icon transfer" aria-hidden="true">⇄</span><span>Card repayment</span><strong><Money value="300000" /></strong></div>
            </div>
            <p>Fictional example · INR</p>
          </div>
        </div>
      </section>
      <section className="features" aria-label="What you can do">
        <article><span aria-hidden="true">▤</span><h2>Bring every account together</h2><p>See your cash, savings, current accounts and credit cards in one place.</p></article>
        <article><span aria-hidden="true">⇄</span><h2>Record a transfer once</h2><p>Move money between accounts, including card repayments, without counting it as spending.</p></article>
        <article><span aria-hidden="true">◷</span><h2>Follow the month in rupees</h2><p>Review income, expenses and available balances using Indian time and number formats.</p></article>
      </section>
    </main>}
    <footer className="public-footer wrap"><Brand /><span>Private by design · Ad-free</span></footer>
  </>;
}

export function NotFoundPage() {
  return <>
    <PublicNav />
    <main tabIndex={-1} className="wrap demo-page">
      <section className="panel">
        <div className="page-heading"><div>
          <h1>Page not found</h1>
          <p>This address does not lead to a page in Expenseer.</p>
        </div></div>
        <div className="actions">
          <a className="button primary" href="/">Back to Home</a>
          <a className="button secondary" href="/demo">Explore the fictional demo</a>
        </div>
      </section>
    </main>
  </>;
}

type Entry = 'register' | 'sign-in' | 'verify' | 'reset';
const headings: Record<Entry, string> = {
  register: 'Create your workspace', 'sign-in': 'Welcome back', verify: 'Verify your account', reset: 'Reset your password',
};

export function AuthPage({ entry }: { entry: Entry }) {
  const local = useRequest<{ syntheticCodes: boolean }>('/auth/local-mode');
  const { availability, retry } = useAuthAvailability();
  const available = availability === 'available';
  const statusText = {
    checking: 'Checking account service availability.',
    available: 'Account services are available.',
    unavailable: 'Account services are temporarily unavailable. You can still explore the fictional demo.',
    unconfirmed: 'We could not confirm account service availability. Retry the check or explore the fictional demo.',
  }[availability];
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState('');
  const [phase, setPhase] = useState(entry === 'verify' ? 'verify' : 'default');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmitAuth(availability, busy)) return;
    const data = new FormData(event.currentTarget);
    const email = String(data.get('email') ?? '');
    const password = String(data.get('password') ?? '');
    setBusy(true);
    setMessage('');
    setFailure('');
    try {
      if (phase === 'verify') {
        await api('/auth/verify', { method: 'POST', body: { token } });
        window.location.assign('/sign-in');
      } else if (phase === 'reset') {
        await api('/auth/reset', { method: 'POST', body: { token, password } });
        window.location.assign('/sign-in');
      } else if (entry === 'sign-in') {
        await api('/auth/login', { method: 'POST', body: { email, password } });
        window.location.assign('/app');
      } else {
        const isRegistration = entry === 'register';
        const body = isRegistration ? { email, password, name: String(data.get('name') ?? '') } : { email };
        const reply = await api<{ localToken?: string }>(isRegistration ? '/auth/register' : '/auth/reset-request', { method: 'POST', body });
        if (reply.localToken) {
          setToken(reply.localToken);
          setPhase(isRegistration ? 'verify' : 'reset');
          setMessage('Your local test code is ready. Confirm it below.');
        } else {
          setMessage(isRegistration ? 'Registration received. This workspace requires email verification.' : 'Reset request received for eligible accounts.');
        }
      }
    } catch (error) {
      if (error instanceof RequestFailure && error.status === 503 && error.code === 'database_unavailable') retry();
      else setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const codeForm = phase === 'verify' || phase === 'reset';
  const label = phase === 'verify' ? 'Verify account' : phase === 'reset' ? 'Save new password'
    : entry === 'register' ? 'Create workspace' : entry === 'reset' ? 'Request a reset code' : 'Sign in';
  return <>
    <PublicNav />
    <main tabIndex={-1} className="auth-layout wrap">
      <div className="auth-aside"><div className="auth-aside-mark" aria-hidden="true">▥</div><h2>A clearer picture of your everyday money.</h2>
        <p>Your own space to organise accounts, track spending, and see where the month stands.</p>
      </div>
      <section className="auth-panel"><h1>{headings[entry]}</h1>
        {entry === 'register' && <p className="muted">Start with the free personal ledger.</p>}
        {local.data?.syntheticCodes && entry !== 'sign-in' && <p className="local-notice">Local testing uses a fictional address ending in <strong>@example.test</strong>.</p>}
        <p id="auth-availability" role="status">{statusText}</p>
        {!available && availability !== 'checking' && (
          <div className="actions">
            <button type="button" className="button secondary" onClick={retry}>Retry</button>
            <a href="/demo">Explore the fictional demo</a>
          </div>
        )}
        <form onSubmit={submit} key={phase} aria-describedby="auth-availability">
          <fieldset className="field-stack auth-fields" aria-label="Account details" disabled={!canSubmitAuth(availability, busy)}>
          {entry === 'register' && !codeForm && <label>Name<input name="name" required maxLength={80} autoComplete="name" /></label>}
          {!codeForm && <label>Email<input name="email" type="email" required maxLength={254} autoComplete="username" placeholder="name@example.test" /></label>}
          {codeForm && <label>Local code<input name="token" value={token} onChange={event => setToken(event.target.value)} pattern="[a-f0-9]{64}" required autoComplete="off" spellCheck={false} /></label>}
          {(phase === 'reset' || !codeForm && entry !== 'reset') && <label>{phase === 'reset' ? 'New password' : 'Password'}
            <input name="password" type="password" minLength={entry === 'sign-in' ? 1 : 12} maxLength={128} required
              autoComplete={entry === 'sign-in' ? 'current-password' : 'new-password'} />
            {entry !== 'sign-in' && <small>Use at least 12 characters.</small>}
          </label>}
          {message && <p role="status" className="success-message">{message}</p>}
          {failure && <p role="alert" className="error-message">{failure}</p>}
          <button type="submit" className="button primary" disabled={busy}>{busy ? 'Working…' : label}</button>
          </fieldset>
        </form>
        <div className="auth-links">
          {entry === 'sign-in' ? <><a href="/reset">Forgot password?</a><a href="/register">Create workspace</a></> : <a href="/sign-in">Back to sign in</a>}
        </div>
      </section>
    </main>
  </>;
}
