export const fields = ['kind', 'amount', 'occurredAt', 'account', 'category', 'destination', 'notes'] as const;
type Field = (typeof fields)[number];
type Choice = 'keep' | 'skip';
type Input = Readonly<{ csv: string; mapping: Readonly<Partial<Record<Field, string>>> }>;
type Group = Readonly<{ records: readonly number[]; existingMatchCount: number }>;
type Review = Readonly<{ revision: string; records: readonly number[]; possibleDuplicates: readonly Group[] }>;
type Confirm = Input & Readonly<{ revision: string; decisions: readonly Readonly<{ record: number; action: Choice }>[] }>;
type Transport = {
  preview(input: Input): Promise<unknown>;
  confirm(input: Confirm, key: string): Promise<unknown>;
};
export class StaleImportReview extends Error {}
type State = Readonly<{
  input: Input;
  phase: 'draft' | 'previewing' | 'review' | 'posting' | 'unresolved' | 'complete';
  review?: Review;
  decisions: Readonly<Partial<Record<number, Choice>>>;
  error?: string;
  completed?: Readonly<{ posted: number; skipped: number }>;
}>;

const limit = 16 * 1024;
const initialInput = (): Input => Object.freeze({ csv: '', mapping: Object.freeze({}) });
const flagged = (review: Review) => review.possibleDuplicates.flatMap(group => group.records);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const recordNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 2 && value <= 501;

function parseReview(value: unknown): Review {
  if (!object(value) || value.ok !== true || typeof value.revision !== 'string'
      || !/^[a-f0-9]{64}$/.test(value.revision) || value.revision.length !== 64
      || !Array.isArray(value.records) || !value.records.length || value.records.length > 500
      || !Array.isArray(value.possibleDuplicates) || value.possibleDuplicates.length > 500) {
    throw new Error('Expenseer returned an invalid import preview.');
  }
  const records = value.records as unknown[];
  if (!records.every((record, index) => recordNumber(record) && record === index + 2)) {
    throw new Error('Expenseer returned invalid preview records.');
  }
  const seen = new Set<number>();
  const possibleDuplicates = (value.possibleDuplicates as unknown[]).map(group => {
    if (!object(group) || !Array.isArray(group.records) || !group.records.length || group.records.length > records.length
        || typeof group.existingMatchCount !== 'number' || !Number.isInteger(group.existingMatchCount)
        || group.existingMatchCount < 0 || group.existingMatchCount > 5000
        || (group.records.length === 1 && group.existingMatchCount === 0)) {
      throw new Error('Expenseer returned invalid duplicate groups.');
    }
    const groupRecords: number[] = [];
    for (const record of group.records as unknown[]) {
      if (!recordNumber(record) || !records.includes(record) || seen.has(record)) {
        throw new Error('Expenseer returned invalid duplicate records.');
      }
      seen.add(record);
      groupRecords.push(record);
    }
    return Object.freeze({ records: Object.freeze(groupRecords), existingMatchCount: group.existingMatchCount });
  });
  return Object.freeze({ revision: value.revision, records: Object.freeze([...records] as number[]),
    possibleDuplicates: Object.freeze(possibleDuplicates) });
}

function receiptCounts(value: unknown, records: readonly number[], decisions: Confirm['decisions']) {
  const skipped = new Set(decisions.filter(item => item.action === 'skip').map(item => item.record));
  const posted = records.filter(record => !skipped.has(record));
  if (!object(value) || !Array.isArray(value.posted) || !Array.isArray(value.skippedRecords)
      || value.posted.length !== posted.length || value.skippedRecords.length !== skipped.size
      || !posted.every((record, index) => {
        const entry: unknown = (value.posted as unknown[])[index];
        return object(entry) && entry.record === record && typeof entry.transactionId === 'string' && entry.transactionId.length > 0;
      })
      || !records.filter(record => skipped.has(record)).every((record, index) => (value.skippedRecords as unknown[])[index] === record)) {
    throw new Error('Expenseer returned an invalid import receipt.');
  }
  return Object.freeze({ posted: posted.length, skipped: skipped.size });
}

const fits = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).length <= limit;
export const canConfirm = (state: State) => state.phase === 'review' && !!state.review
  && flagged(state.review).every(record => !!state.decisions[record]);

export function createImportReview(transport: Transport, makeKey: () => string = () => crypto.randomUUID()) {
  let state: State = Object.freeze({ input: initialInput(), phase: 'draft', decisions: Object.freeze({}) });
  let generation = 0;
  let attempt: { key: string; body: Confirm; records: readonly number[] } | undefined;
  const listeners = new Set<() => void>();
  function publish(next: State) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function update(input: Input) {
    if (attempt || state.phase === 'complete') return;
    generation++;
    publish({ input: Object.freeze(input), phase: 'draft', decisions: Object.freeze({}) });
  }
  async function preview() {
    if (attempt || state.phase === 'complete' || state.phase === 'previewing') return;
    const { input } = state;
    const current = ++generation;
    publish({ input, phase: 'previewing', decisions: Object.freeze({}) });
    try {
      if (!input.csv.trim() || fields.slice(0, 4).some(field => !input.mapping[field]?.trim())) {
        throw new Error('Enter CSV text and map Type, Amount, Date and Account.');
      }
      if (!fits(input)) throw new Error('This CSV and mapping exceed the 16 KiB request limit.');
      const review = parseReview(await transport.preview(input));
      if (generation === current) publish({ ...state, phase: 'review', review });
    } catch (error) {
      if (generation === current) publish({ ...state, phase: 'draft', error: message(error) });
    }
  }
  async function confirm() {
    if (state.phase === 'posting') return;
    const retrying = !!attempt;
    if (!attempt) {
      const { input, review } = state;
      if (!review || !canConfirm(state)) return;
      const decisions = flagged(review).sort((a, b) => a - b).map(record => {
        const action = state.decisions[record]!;
        return Object.freeze({ record, action });
      });
      const body = Object.freeze({ ...input, revision: review.revision, decisions: Object.freeze(decisions) });
      if (!fits(body)) {
        publish({ ...state, error: 'This import and its decisions exceed the 16 KiB request limit. Review a smaller CSV.' });
        return;
      }
      attempt = { key: makeKey(), body, records: review.records };
    }
    const original = attempt;
    publish({ ...state, phase: 'posting', error: undefined });
    try {
      const result = await transport.confirm(original.body, original.key);
      const completed = receiptCounts(result, original.records, original.body.decisions);
      attempt = undefined;
      publish({ input: initialInput(), phase: 'complete', decisions: Object.freeze({}), completed });
    } catch (error) {
      if (!retrying && error instanceof StaleImportReview) {
        attempt = undefined;
        publish({ input: state.input, phase: 'draft', decisions: Object.freeze({}), error: error.message });
        return;
      }
      publish({ ...state, phase: 'unresolved', error: message(error) });
    }
  }
  function startNew(acknowledgeUnresolved = false) {
    if (state.phase === 'posting' || (attempt && !acknowledgeUnresolved)) return false;
    generation++;
    attempt = undefined;
    publish({ input: initialInput(), phase: 'draft', decisions: Object.freeze({}) });
    return true;
  }
  return {
    getState: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setCsv(csv: string) { if (csv !== state.input.csv) update({ ...state.input, csv }); },
    setColumn(field: Field, column: string) {
      if (!fields.includes(field) || column === (state.input.mapping[field] ?? '')) return;
      const mapping = { ...state.input.mapping };
      if (column.trim()) mapping[field] = column;
      else delete mapping[field];
      update({ ...state.input, mapping: Object.freeze(mapping) });
    },
    decide(record: number, action: Choice) {
      if (state.phase === 'review' && state.review && flagged(state.review).includes(record)
          && (action === 'keep' || action === 'skip')) {
        publish({ ...state, error: undefined, decisions: Object.freeze({ ...state.decisions, [record]: action }) });
      }
    },
    preview, confirm, startNew,
  };
}

function message(error: unknown) {
  return error instanceof Error && !(error instanceof TypeError) ? error.message : 'Could not connect to Expenseer.';
}
