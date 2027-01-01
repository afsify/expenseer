import type { Direction } from '../../shared/contracts.ts';
import { validLedgerDate } from '../../shared/money.ts';

type Group = Readonly<{ categoryId: string; categoryName: string; kind: Direction; count: number; amountPaise: string }>;
type Report = Readonly<{ incomePaise: string; expensesPaise: string; netFlowPaise: string; groups: readonly Group[];
  reportingExclusions?: Readonly<{ count: number; amountPaise: string }>; allocationAware?: true }>;
type Dates = Readonly<{ from: string; through: string }>;
type State = Readonly<{ dates: Dates; phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error' | 'too-large';
  report?: Report; error?: string }>;
type Load = (path: string, signal: AbortSignal) => Promise<unknown>;

export const reportMenuItem = { path: '/app/reports/categories', name: 'Category reports', icon: '▥' } as const;
export class ReportTooLarge extends Error {}

export function reportRange({ from, through }: Dates) {
  const first = from + 'T00:00:00+05:30';
  const last = through + 'T00:00:00+05:30';
  if (from.length !== 10 || through.length !== 10 || !validLedgerDate(first) || !validLedgerDate(last) || from > through) {
    throw new Error('Choose a valid start date and an end date on or after it.');
  }
  const end = new Date(Date.parse(last) + 86_400_000).toISOString();
  if (!validLedgerDate(end)) throw new Error('Choose an earlier end date.');
  return { from: new Date(first).toISOString(), to: end };
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const paise = (value: unknown): value is string => typeof value === 'string' && value.length <= 21
  && /^(?:0|-?[1-9][0-9]*)(?![\s\S])/.test(value);
const categoryId = (value: unknown): value is string => typeof value === 'string' && value.length === 36
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const badReport = () => new Error('Expenseer returned an incomplete or invalid category report.');

function readReport(value: unknown, range: ReturnType<typeof reportRange>): Report {
  if (!object(value) || value.ok !== true || value.from !== range.from || value.to !== range.to
      || !paise(value.incomePaise) || !paise(value.expensesPaise) || !paise(value.netFlowPaise)
      || !Array.isArray(value.groups) || ('allocationAware' in value && value.allocationAware !== true)) throw badReport();
  // The API caps underlying rows at 5000. Its explicit synthetic allocation-aware response
  // may contribute each expense to up to eight distinct category groups.
  const maxContributions = value.allocationAware === true ? 40000 : 5000;
  if (value.groups.length > maxContributions) throw badReport();

  let income = 0n;
  let expenses = 0n;
  let rows = 0;
  const ids = new Set<string>();
  const groups = (value.groups as unknown[]).map(raw => {
    if (!object(raw) || !categoryId(raw.categoryId) || (raw.kind !== 'income' && raw.kind !== 'expense')
        || typeof raw.categoryName !== 'string' || !raw.categoryName.trim() || raw.categoryName.length > 80
        || typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) || raw.count < 1 || raw.count > 5000
        || !paise(raw.amountPaise) || BigInt(raw.amountPaise) <= 0n) throw badReport();
    const id = raw.categoryId.toLowerCase();
    if (ids.has(id)) throw badReport();
    ids.add(id);
    rows += raw.count;
    if (rows > maxContributions) throw badReport();
    if (raw.kind === 'income') income += BigInt(raw.amountPaise);
    else expenses += BigInt(raw.amountPaise);
    const group: Group = { categoryId: id, categoryName: raw.categoryName, kind: raw.kind,
      count: raw.count, amountPaise: raw.amountPaise };
    return Object.freeze(group);
  });
  if (value.incomePaise !== income.toString() || value.expensesPaise !== expenses.toString()
      || value.netFlowPaise !== (income - expenses).toString()) throw badReport();
  let reportingExclusions: Report['reportingExclusions'];
  if ('reportingExclusions' in value) {
    const omitted = value.reportingExclusions;
    if (!object(omitted) || typeof omitted.count !== 'number' || !Number.isSafeInteger(omitted.count)
        || omitted.count < 0 || omitted.count > 5000 || rows + omitted.count > maxContributions || !paise(omitted.amountPaise)
        || BigInt(omitted.amountPaise) < 0n || (omitted.count === 0) !== (BigInt(omitted.amountPaise) === 0n)) throw badReport();
    reportingExclusions = Object.freeze({ count: omitted.count, amountPaise: omitted.amountPaise });
  }
  return Object.freeze({ groups: Object.freeze(groups), incomePaise: value.incomePaise,
    expensesPaise: value.expensesPaise, netFlowPaise: value.netFlowPaise,
    ...(reportingExclusions ? { reportingExclusions } : {}),
    ...(value.allocationAware === true ? { allocationAware: true as const } : {}) });
}

export function createReportController(load: Load) {
  let state: State = Object.freeze({ dates: Object.freeze({ from: '', through: '' }), phase: 'idle' });
  let pending: AbortController | undefined;
  const listeners = new Set<() => void>();
  function publish(next: State) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function cancel() {
    pending?.abort();
    pending = undefined;
  }
  function setDate(field: keyof Dates, value: string) {
    if (state.dates[field] === value) return;
    cancel();
    publish({ dates: Object.freeze({ ...state.dates, [field]: value }), phase: 'idle' });
  }
  async function submit() {
    cancel();
    const { dates } = state;
    const request = new AbortController();
    pending = request;
    try {
      const range = reportRange(dates);
      publish({ dates, phase: 'loading' });
      const value = await load('/reports/categories?' + new URLSearchParams(range), request.signal);
      if (pending !== request) return;
      const report = readReport(value, range);
      publish(report.groups.length || (report.reportingExclusions?.count ?? 0) > 0
        ? { dates, phase: 'ready', report } : { dates, phase: 'empty' });
    } catch (error) {
      if (pending !== request) return;
      const failure = error instanceof Error && !(error instanceof TypeError)
        ? error.message : 'Could not connect to Expenseer.';
      publish(error instanceof ReportTooLarge
        ? { dates, phase: 'too-large', error: 'Choose a shorter date range. No totals are available for this range.' }
        : { dates, phase: 'error', error: failure });
    } finally {
      if (pending === request) pending = undefined;
    }
  }
  return { getState: () => state, setDate, submit, cancel,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}
