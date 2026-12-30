import { parseRupees, validLedgerDate } from '../../shared/money.ts';

const requiredFields = ['kind', 'amount', 'occurredAt', 'account'] as const;
const fields = [...requiredFields, 'category', 'destination', 'notes'] as const;
type Field = (typeof fields)[number];
type Mapping = Partial<Record<Field, string>>;
type ErrorCode = 'limit' | 'malformed_csv' | 'header' | 'mapping' | 'missing_rows' |
  'column_count' | 'kind' | 'amount' | 'date' | 'account' | 'category' | 'destination' | 'notes';
type Issue = { record: number; code: ErrorCode };
type Row = {
  record: number;
  kind: 'income' | 'expense' | 'transfer';
  amountPaise: string;
  occurredAt: string;
  account: string;
  category?: string;
  destination?: string;
  notes: string;
};
type Preview = { ok: true; headers: string[]; rows: Row[] } | { ok: false; issues: Issue[] };

const maxInputLength = 256 * 1024;
const maxDataRows = 500;
const maxColumns = 32;
const maxCellLength = 4096;

function readCsv(text: string): string[][] | Issue {
  if (text.length > maxInputLength) return { record: 1, code: 'limit' };
  if (text.includes('\0')) return { record: 1, code: 'malformed_csv' };
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';

  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (state === 'quoted') {
      if (char === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (char === '"') {
        state = 'closed';
      } else {
        value += char;
      }
    } else if (char === ',' || char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] !== '\n') return { record: rows.length + 1, code: 'malformed_csv' };
      row.push(value);
      value = '';
      state = 'start';
      if (char !== ',') {
        if (char === '\r') i++;
        rows.push(row);
        if (row.length > maxColumns || rows.length > maxDataRows + 1) return { record: rows.length, code: 'limit' };
        row = [];
      }
    } else if (char === '"' && state === 'start') {
      state = 'quoted';
    } else if (char === '"' || state === 'closed') {
      return { record: rows.length + 1, code: 'malformed_csv' };
    } else {
      state = 'plain';
      value += char;
    }
    if (value.length > maxCellLength || row.length >= maxColumns) return { record: rows.length + 1, code: 'limit' };
  }

  if (state === 'quoted') return { record: rows.length + 1, code: 'malformed_csv' };
  if (row.length || state !== 'start') rows.push([...row, value]);
  if (rows.length > maxDataRows + 1) return { record: rows.length, code: 'limit' };
  return rows;
}

const columnKey = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const validLabel = (value: string) => value.length > 0 && value.length <= 80
  && [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);

function validateRow(cells: string[], record: number, indices: Map<Field, number>): Row | ErrorCode {
  const value = (field: Field) => (cells[indices.get(field) ?? -1] ?? '').trim();
  const kind = value('kind');
  if (kind !== 'income' && kind !== 'expense' && kind !== 'transfer') return 'kind';

  let paise: bigint;
  try {
    paise = parseRupees(value('amount'));
  } catch {
    return 'amount';
  }
  if (paise <= 0n) return 'amount';

  const occurredAt = value('occurredAt');
  if (!validLedgerDate(occurredAt)) return 'date';
  const account = value('account');
  if (!validLabel(account)) return 'account';

  const category = value('category');
  const destination = value('destination');
  if (kind === 'transfer' ? category !== '' : !validLabel(category)) return 'category';
  if (kind === 'transfer' ? !validLabel(destination) || columnKey(destination) === columnKey(account) : destination !== '') {
    return 'destination';
  }
  const notes = value('notes');
  if (notes.length > 500) return 'notes';
  return { record, kind, amountPaise: paise.toString(), occurredAt, account,
    ...(kind === 'transfer' ? { destination } : { category }), notes };
}

/** The CSV inputs are already decoded text. Labels stay unresolved until a future workspace-scoped step. */
export function previewCsv(text: string, mapping: Mapping): Preview {
  const parsed = readCsv(text);
  if (!Array.isArray(parsed)) return { ok: false, issues: [parsed] };

  const headers = parsed[0]?.map(value => value.trim()) ?? [];
  const keys = headers.map(columnKey);
  if (keys.length === 0 || !headers.every(validLabel) || new Set(keys).size !== keys.length) {
    return { ok: false, issues: [{ record: 1, code: 'header' }] };
  }
  const indices = new Map<Field, number>();
  if (!mapping || Array.isArray(mapping) || typeof mapping !== 'object') {
    return { ok: false, issues: [{ record: 1, code: 'mapping' }] };
  }
  for (const [field, column] of Object.entries(mapping)) {
    if (!fields.includes(field as Field) || typeof column !== 'string') {
      return { ok: false, issues: [{ record: 1, code: 'mapping' }] };
    }
    const index = keys.indexOf(columnKey(column));
    if (index < 0 || [...indices.values()].includes(index)) {
      return { ok: false, issues: [{ record: 1, code: 'mapping' }] };
    }
    indices.set(field as Field, index);
  }
  if (!requiredFields.every(field => indices.has(field))) return { ok: false, issues: [{ record: 1, code: 'mapping' }] };
  if (parsed.length < 2) return { ok: false, issues: [{ record: 2, code: 'missing_rows' }] };

  const rows: Row[] = [];
  const issues: Issue[] = [];
  for (let i = 1; i < parsed.length; i++) {
    const record = i + 1;
    const cells = parsed[i];
    const row = cells.length === headers.length ? validateRow(cells, record, indices) : 'column_count';
    if (typeof row === 'string') issues.push({ record, code: row });
    else rows.push(row);
  }
  return issues.length ? { ok: false, issues } : { ok: true, headers, rows };
}
