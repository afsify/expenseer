import type { SplitAllocation } from '../../shared/expense-category-splits.ts';

type Replace = { version: number; allocations: readonly SplitAllocation[] };
type Clear = { version: number };
type Request = { id: string; method: 'PUT'; body: Replace } | { id: string; method: 'DELETE'; body: Clear };
type Attempt = Request & { key: string };
export type SplitSnapshot = { busyId: string | null; unresolved: (Attempt & { error: string }) | null };
type Outcome = { kind: 'confirmed' | 'unresolved' | 'ignored' } | { kind: 'rejected'; message: string };
type Send = (attempt: Attempt, csrf: string, signal: AbortSignal) => Promise<unknown>;

export const emptySplitSnapshot: SplitSnapshot = { busyId: null, unresolved: null };
export class SplitRejected extends Error {}

function verified(attempt: Attempt, result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const row = result as Record<string, unknown>;
  if (typeof row.changed !== 'boolean' || row.version !== attempt.body.version + Number(row.changed)
      || !Array.isArray(row.allocations)) return false;
  const expected = attempt.method === 'PUT' ? [...attempt.body.allocations].sort((a,b) => a.categoryId.localeCompare(b.categoryId)) : [];
  return row.allocations.length === expected.length && row.allocations.every((value: unknown, index: number) =>
    !!value && typeof value === 'object' && (value as SplitAllocation).categoryId === expected[index].categoryId
      && (value as SplitAllocation).amountPaise === expected[index].amountPaise);
}

// One attempt per authenticated workspace. Closing a modal never discards an ambiguous command.
export function createSplitAttempts(csrf: string, send: Send) {
  let active = true;
  let snapshot = emptySplitSnapshot;
  let controller: AbortController | undefined;
  const listeners = new Set<() => void>();
  function publish(next: SplitSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  async function run(attempt: Attempt, retry: boolean): Promise<Outcome> {
    const abort = new AbortController();
    controller = abort;
    publish({ ...snapshot, busyId: attempt.id });
    try {
      const result = await send(attempt, csrf, abort.signal);
      if (!active) return { kind: 'ignored' };
      if (!verified(attempt, result)) throw new Error('The split response could not be verified.');
      publish({ busyId: attempt.id, unresolved: null });
      return { kind: 'confirmed' };
    } catch (error) {
      if (!active) return { kind: 'ignored' };
      if (!retry && error instanceof SplitRejected) return { kind: 'rejected', message: error.message };
      publish({ busyId: attempt.id, unresolved: { ...attempt, error: error instanceof Error ? error.message : 'Unknown split outcome' } });
      return { kind: 'unresolved' };
    } finally {
      controller = undefined;
      if (active) publish({ ...snapshot, busyId: null });
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async start(request: Request): Promise<Outcome> {
      if (!active || snapshot.busyId || snapshot.unresolved) return { kind: 'ignored' };
      return run({ ...structuredClone(request), key: crypto.randomUUID() }, false);
    },
    async retry(): Promise<Outcome> {
      if (!active || snapshot.busyId || !snapshot.unresolved) return { kind: 'ignored' };
      // Retry only the original command fields; display diagnostics are not part of the request.
      const { id, key, method, body } = snapshot.unresolved;
      return method === 'PUT' ? run({ id, key, method, body }, true) : run({ id, key, method, body }, true);
    },
    dispose() {
      active = false;
      controller?.abort();
      publish(emptySplitSnapshot);
    },
  };
}
export type SplitAttempts = ReturnType<typeof createSplitAttempts>;
export const replaceSplitRequest = (id: string, version: number, allocations: readonly SplitAllocation[]): Request =>
  ({ id, method: 'PUT', body: { version, allocations } });
export const clearSplitRequest = (id: string, version: number): Request => ({ id, method: 'DELETE', body: { version } });
export type SubmitSplit = (request: Request) => Promise<Outcome>;
