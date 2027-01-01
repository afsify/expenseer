import type { TransactionInput } from '../shared/contracts.ts';
import { parseRupees } from '../shared/money.ts';

export type PostingRequest = {
  path: string;
  method: 'POST' | 'PATCH';
  body: TransactionInput | { version: number; transaction: TransactionInput } | { version: number; confirm: true };
  description: string;
};

type Attempt = PostingRequest & { key: string };
type Unresolved = Attempt & { error: string };
type Snapshot = { busy: boolean; unresolved: readonly Unresolved[] };
type Outcome = { kind: 'confirmed' | 'unresolved' | 'ignored' } | { kind: 'rejected'; message: string };
type Send = (attempt: Attempt, csrf: string, signal: AbortSignal) => Promise<unknown>;

export class PostingRejected extends Error {}

export const emptyPostingSnapshot: Snapshot = { busy: false, unresolved: [] };

function confirmed(attempt: Attempt, result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  const row = result as Record<string, unknown>;
  const { id, amountPaise, version, voidedAt } = row;
  const { body } = attempt;
  const [, , target, action] = attempt.path.split('/');
  const fixtureClone = attempt.method === 'POST' && action === 'fixture-clone' && 'transaction' in body;
  const revisionMatches = fixtureClone ? version === 1 || version === 2 : version === ('version' in body ? body.version + 1 : 1);
  const identityMatches = fixtureClone ? id !== target : !target || id === target;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
      || typeof amountPaise !== 'string' || !/^[1-9]\d*$/.test(amountPaise)
      || !revisionMatches || !identityMatches) return false;
  if ('confirm' in body) return typeof voidedAt === 'string' && Number.isFinite(Date.parse(voidedAt));
  const input = 'transaction' in body ? body.transaction : body;
  return voidedAt === null && row.kind === input.kind && row.accountId === input.accountId
    && row.destinationId === (input.destinationId ?? null) && row.categoryId === (input.categoryId ?? null)
    && amountPaise === parseRupees(input.amount).toString() && row.notes === input.notes.trim()
    && typeof row.occurredAt === 'string' && Date.parse(row.occurredAt) === Date.parse(input.occurredAt);
}

export function createPostingAttempts(csrf: string, send: Send) {
  let snapshot = emptyPostingSnapshot;
  let active = true;
  let controller: AbortController | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Snapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function run(attempt: Attempt, retry: boolean): Promise<Outcome> {
    const abort = new AbortController();
    controller = abort;
    publish({ ...snapshot, busy: true });
    try {
      if (!active) return { kind: 'ignored' };
      const result = await send(attempt, csrf, abort.signal);
      if (!active) return { kind: 'ignored' };
      if (!confirmed(attempt, result)) throw new Error('Expenseer returned an unexpected transaction response.');
      publish({ busy: true, unresolved: snapshot.unresolved.filter(entry => entry.key !== attempt.key) });
      return { kind: 'confirmed' };
    } catch (error) {
      if (!active) return { kind: 'ignored' };
      if (!retry && error instanceof PostingRejected) return { kind: 'rejected', message: error.message };
      const unresolved = { ...attempt, error: error instanceof Error ? error.message : 'The request could not be confirmed.' };
      publish({ busy: true, unresolved: retry
        ? snapshot.unresolved.map(entry => entry.key === attempt.key ? unresolved : entry)
        : [...snapshot.unresolved, unresolved] });
      return { kind: 'unresolved' };
    } finally {
      controller = undefined;
      if (active) publish({ ...snapshot, busy: false });
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async start(request: PostingRequest, separate = false): Promise<Outcome> {
      if (!active || snapshot.busy || (!separate && snapshot.unresolved.some(entry => entry.path === request.path))) {
        return { kind: 'ignored' };
      }
      return run({ ...request, body: structuredClone(request.body), key: crypto.randomUUID() }, false);
    },
    async retry(key: string): Promise<Outcome> {
      const attempt = snapshot.unresolved.find(entry => entry.key === key);
      if (!active || snapshot.busy || !attempt) return { kind: 'ignored' };
      return run(attempt, true);
    },
    dispose() {
      active = false;
      controller?.abort();
      publish(emptyPostingSnapshot);
    },
  };
}

export type PostingAttempts = ReturnType<typeof createPostingAttempts>;
