import { parseRupees, validLedgerDate } from '../../shared/money.ts';

export const reconciliationMenuItem = { path: '/app/reconciliation', name: 'Reconcile statements', icon: '≋' } as const;
type Draft = Readonly<{ accountId: string; cutoffIst: string; statementBalance: string }>;
type Payload = Readonly<{ cutoffExclusive: string; statementBalance: string }>;
type Comparison = Readonly<{ statementPaise: string; ledgerPaise: string; variancePaise: string }>;
type State = Readonly<{ draft: Draft; loading?: boolean; error?: string; comparison?: Comparison }>;
type Read = (path: string, body: Payload, signal: AbortSignal) => Promise<unknown>;

const identifier = (value: string) => value.length === 36
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const paise = (value: unknown): value is string => typeof value === 'string' && value.length <= 33
  && /^(?:0|-?[1-9][0-9]*)(?![\s\S])/.test(value);

export function comparisonRequest(draft: Draft) {
  if (!identifier(draft.accountId)) throw new Error('Choose an account.');
  const cutoff = draft.cutoffIst;
  if (cutoff.length !== 16 && cutoff.length !== 19) throw new Error('Choose a valid cutoff in India Standard Time.');
  const cutoffExclusive = cutoff + (cutoff.length === 16 ? ':00' : '') + '+05:30';
  if (!validLedgerDate(cutoffExclusive)) throw new Error('Choose a valid cutoff in India Standard Time.');
  const statementPaise = parseRupees(draft.statementBalance).toString();
  const accountId = draft.accountId.toLowerCase();
  return { accountId, statementPaise, path: '/accounts/' + accountId + '/reconcile',
    body: { cutoffExclusive, statementBalance: draft.statementBalance } };
}

function verifiedComparison(value: unknown, request: ReturnType<typeof comparisonRequest>): Comparison {
  if (!value || typeof value !== 'object') throw new Error('Expenseer returned an invalid comparison.');
  const data = value as Record<string, unknown>;
  if (data.ok !== true || data.accountId !== request.accountId
      || data.cutoffExclusive !== new Date(request.body.cutoffExclusive).toISOString()
      || data.statementPaise !== request.statementPaise || !paise(data.ledgerPaise) || !paise(data.variancePaise)
      || data.variancePaise !== (BigInt(request.statementPaise) - BigInt(data.ledgerPaise)).toString()) {
    throw new Error('Expenseer returned an invalid comparison.');
  }
  return Object.freeze({ statementPaise: request.statementPaise, ledgerPaise: data.ledgerPaise,
    variancePaise: data.variancePaise });
}

export function createReconciliationController(read: Read) {
  let state: State = Object.freeze({ draft: Object.freeze({ accountId: '', cutoffIst: '', statementBalance: '' }) });
  let active: AbortController | undefined;
  const listeners = new Set<() => void>();
  function publish(next: State) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function cancel() {
    active?.abort();
    active = undefined;
  }
  function edit(field: keyof Draft, value: string) {
    if (state.draft[field] === value) return;
    cancel();
    publish({ draft: Object.freeze({ ...state.draft, [field]: value }) });
  }
  async function submit() {
    if (active) return;
    const { draft } = state;
    const operation = new AbortController();
    active = operation;
    try {
      const request = comparisonRequest(draft);
      publish({ draft, loading: true });
      const response = await read(request.path, request.body, operation.signal);
      if (active === operation) publish({ draft, comparison: verifiedComparison(response, request) });
    } catch (error) {
      if (active === operation) publish({ draft, error: error instanceof Error && !(error instanceof TypeError)
        ? error.message : 'Could not connect to Expenseer.' });
    } finally {
      if (active === operation) active = undefined;
    }
  }
  return { getState: () => state, edit, submit, cancel,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}
