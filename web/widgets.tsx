import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { AccountKind, Dashboard, Transaction } from '../shared/contracts.ts';
import { formatPaise, LOCALE, TIME_ZONE } from '../shared/money.ts';

export const accountLabels: Record<AccountKind, string> = {
  cash: 'Cash', savings: 'Savings', current: 'Current', credit_card: 'Credit card',
};
export const kindLabels = { income: 'Income', expense: 'Expense', transfer: 'Transfer' } as const;
export const shortDate = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, day: 'numeric', month: 'short' });
export const fullDate = new Intl.DateTimeFormat(LOCALE, { timeZone: TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' });

export function Brand() {
  return <a className="brand" href="/" aria-label="Expenseer home"><span className="brand-mark" aria-hidden="true">▥</span>Expenseer<span className="brand-period" aria-hidden="true">.</span></a>;
}

export function Money({ value }: { value: string }) {
  return <span className="money">{formatPaise(value)}</span>;
}

export function Status({ error, retry, pending = 'Loading…' }: { error?: string; retry?: () => void; pending?: string }) {
  return <div className="state" role={error ? 'alert' : 'status'}>
    <p>{error || pending}</p>{error && retry && <button className="button secondary small" onClick={retry}>Try again</button>}
  </div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="state"><strong>{title}</strong>{children && <div className="muted">{children}</div>}</div>;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);
  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby="modal-title">
    <div className="modal-head">
      <h2 id="modal-title">{title}</h2>
      <button className="icon-button" type="button" aria-label="Close dialog" onClick={onClose}>×</button>
    </div>
    {children}
  </dialog>;
}

export function Metrics({ data }: { data: Dashboard }) {
  return <div className="metrics">
    <div className="net-card">
      <span className="metric-label">Net balance</span>
      <strong><Money value={data.netBalancePaise} /></strong>
      <dl className="net-breakdown">
        <div><dt>Assets</dt><dd><Money value={data.assetsPaise} /></dd></div>
        <div><dt>Liabilities</dt><dd><Money value={data.liabilitiesPaise} /></dd></div>
      </dl>
    </div>
    <div className="flow-card">
      <span className="metric-label">Monthly net flow</span>
      <strong><Money value={data.netFlowPaise} /></strong>
      <dl className="net-breakdown">
        <div><dt>Income</dt><dd className="income"><Money value={data.incomePaise} /></dd></div>
        <div><dt>Expenses</dt><dd><Money value={data.expensesPaise} /></dd></div>
      </dl>
    </div>
  </div>;
}

export function LedgerRows({ items, onSelect }: { items: Transaction[]; onSelect?: (id: string) => void }) {
  return <ul className="ledger-list">{items.map(item => {
    const contents = <>
      <span className={'ledger-icon ' + item.kind} aria-hidden="true">{item.kind === 'income' ? '↙' : item.kind === 'expense' ? '↗' : '⇄'}</span>
      <span className="ledger-name"><strong>{item.notes || item.categoryName || kindLabels[item.kind]}</strong>
        <small>{item.accountName}{item.destinationName ? ' → ' + item.destinationName : item.categoryName ? ' · ' + item.categoryName : ''}</small>
      </span>
      <span className={'ledger-amount ' + item.kind}><Money value={item.kind === 'expense' ? '-' + item.amountPaise : item.amountPaise} />
        <small>{item.voidedAt ? 'Voided · ' : ''}{shortDate.format(new Date(item.occurredAt))}</small>
      </span>
    </>;
    return <li key={item.id}>{onSelect
      ? <button className="ledger-row" onClick={() => onSelect(item.id)}>{contents}</button>
      : <div className="ledger-row">{contents}</div>}</li>;
  })}</ul>;
}

export function localDateTime(at = new Date()) {
  return new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 16);
}

export function dayStart(date: string, nextDay = false) {
  const day = new Date(date + 'T00:00:00Z');
  if (nextDay) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10) + 'T00:00:00+05:30';
}