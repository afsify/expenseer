import { useEffect, useState } from 'react';
import type { Transaction } from '../../shared/contracts.ts';
import { MAX_PAISE } from '../../shared/money.ts';
import { api, errorMessage } from '../api.ts';
import { Money, Status } from '../widgets.tsx';
import { ExpenseSplitDraft } from './ExpenseSplitDraft.tsx';

type Allocation = { categoryId: string; amountPaise: string };
type SplitState = { version: number; editable: boolean; allocations: Allocation[] };
type DisplayAllocation = Allocation & { name: string; archived: boolean };
type PanelData = Omit<SplitState, 'allocations'> & { allocations: DisplayAllocation[] };
type PanelResult = { key: string; data?: PanelData; error?: string; detailChanged?: boolean };

const paiseText = /^[1-9][0-9]{0,15}(?![\s\S])/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/i;

class SplitDetailChanged extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidSnapshot(): never {
  throw new Error('The category split could not be verified. Please reload it.');
}

// A historical allocation can refer to an archived category or a voided expense.
// Read validation checks stored facts without applying the stricter mutation eligibility rules.
function splitState(value: unknown, detailVersion: number, amountPaise: string, voidedAt: string | null): SplitState {
  if (!record(value) || typeof value.version !== 'number' || !Number.isInteger(value.version)
      || value.version < 1 || value.version > 2147483647 || typeof value.editable !== 'boolean'
      || !Array.isArray(value.allocations)) return invalidSnapshot();
  if (value.version !== detailVersion || value.editable !== (voidedAt === null)) {
    throw new SplitDetailChanged('This transaction changed. Refresh its details to view the current split.');
  }
  if (!paiseText.test(amountPaise) || BigInt(amountPaise) > MAX_PAISE
      || value.allocations.length === 1 || value.allocations.length > 8) return invalidSnapshot();
  const allocations: Allocation[] = [];
  const seen = new Set<string>();
  let total = 0n;
  for (const row of value.allocations as unknown[]) {
    if (!record(row) || typeof row.categoryId !== 'string' || !uuid.test(row.categoryId)
        || typeof row.amountPaise !== 'string' || !paiseText.test(row.amountPaise)
        || seen.has(row.categoryId.toLowerCase())) return invalidSnapshot();
    seen.add(row.categoryId.toLowerCase());
    total += BigInt(row.amountPaise);
    allocations.push({ categoryId: row.categoryId, amountPaise: row.amountPaise });
  }
  if (allocations.length && total !== BigInt(amountPaise)) return invalidSnapshot();
  return { version: value.version, editable: value.editable, allocations };
}

function categoryLabels(value: unknown, allocations: readonly Allocation[]): DisplayAllocation[] {
  if (!record(value) || !Array.isArray(value.items)) return invalidSnapshot();
  const rows = value.items as unknown[];
  return allocations.map(allocation => {
    const matches = rows.filter(row => record(row) && row.id === allocation.categoryId);
    const category = matches[0];
    if (matches.length !== 1 || !record(category) || typeof category.name !== 'string'
        || !category.name.trim() || category.kind !== 'expense'
        || (category.archivedAt !== null && typeof category.archivedAt !== 'string')) return invalidSnapshot();
    return { ...allocation, name: category.name, archived: category.archivedAt !== null };
  });
}

export function ExpenseSplitPanel({ item, revision = 0, refreshDetail }: {
  item: Pick<Transaction, 'id' | 'version' | 'amountPaise' | 'voidedAt'>; revision?: number; refreshDetail: () => void;
}) {
  const { id, version: detailVersion, amountPaise, voidedAt } = item;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<PanelResult>({ key: '' });
  const [draftKey, setDraftKey] = useState<string | null>(null);
  const key = JSON.stringify([id, detailVersion, amountPaise, voidedAt, revision, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const value = await api<unknown>('/transactions/' + id + '/expense-category-split', { signal: controller.signal });
      const state = splitState(value, detailVersion, amountPaise, voidedAt);
      const allocations = state.allocations.length
        ? categoryLabels(await api<unknown>('/categories', { signal: controller.signal }), state.allocations) : [];
      if (!controller.signal.aborted) setResult({ key, data: { ...state, allocations } });
    }
    void read().catch(error => {
      if (!controller.signal.aborted) setResult({ key, error: errorMessage(error), detailChanged: error instanceof SplitDetailChanged });
    });
    return () => controller.abort();
  }, [id, detailVersion, amountPaise, voidedAt, key]);

  const current = result.key === key ? result : undefined;
  return <section className="field-stack" aria-label="Category split">
    <h3>Category split</h3>
    {!current ? <Status pending="Loading category split…" />
      : current.error ? current.detailChanged
        ? <div className="field-stack"><p role="alert">{current.error}</p>
          <button type="button" className="button secondary" onClick={refreshDetail}>Refresh transaction details</button></div>
        : <Status error={current.error} retry={() => setAttempt(value => value + 1)} />
      : current.data && (draftKey === key && current.data.editable
        ? <ExpenseSplitDraft key={key} expense={{ kind: 'expense', amountPaise, voidedAt }}
          allocations={current.data.allocations} version={current.data.version} cancel={() => setDraftKey(null)} />
        : <>
        <p>Version {current.data.version} · {current.data.editable ? 'Eligible for editing' : 'Read only (voided expense)'}</p>
        <p>Read-only preview</p>
        {current.data.allocations.length === 0 ? <p>No category split</p> : <dl className="detail-list">
          {current.data.allocations.map(allocation => <div key={allocation.categoryId} className="detail-pair">
            <dt>{allocation.name}{allocation.archived && <small> (Archived)</small>}</dt>
            <dd><Money value={allocation.amountPaise} /></dd>
          </div>)}
        </dl>}
        {current.data.editable && <button type="button" className="button secondary" onClick={() => setDraftKey(key)}>Edit split draft</button>}
      </>)}
  </section>;
}
