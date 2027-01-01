import type { Pool } from 'pg';
import { requireLegacyCurrencyExport } from '../m4/currency-export-guard.ts';
import { rupeeInput } from '../../shared/money.ts';
import { inTransaction } from '../db.ts';
import { HttpError } from '../error.ts';
import type { Scope } from '../model.ts';
import { loadBoundedImportSnapshot } from '../m2/csv-snapshot.ts';

type Snapshot = Extract<Awaited<ReturnType<typeof loadBoundedImportSnapshot>>, { complete: true }>;
const bounds = { accounts: 1000, categories: 1000, transactions: 5000 } as const;
export const personalXlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const maxBytes = 32 * 1024 * 1024;
const mainNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkgRelNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function unavailable(): never {
  throw new HttpError(422, 'xlsx_snapshot_unavailable', 'A complete ledger workbook is unavailable. No partial file was generated.');
}

// Inline strings do not execute spreadsheet formulas. Escape literal OOXML escape
// sequences before encoding control characters, including CR (XML normalizes it).
function xmlText(value: string) {
  const escaped = value.replace(/_(?=x[0-9a-fA-F]{4}_)/g, '_x005F_');
  return Array.from(escaped, char => {
    const code = char.codePointAt(0)!;
    return code < 32 && code !== 9 && code !== 10 || code === 0xfffe || code === 0xffff
      || code >= 0xd800 && code <= 0xdfff ? '_x' + code.toString(16).toUpperCase().padStart(4, '0') + '_' : char;
  }).join('')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function worksheet(rows: readonly (readonly string[])[]) {
  const encoded = rows.map((row, index) => {
    const n = index + 1;
    return '<row r="' + n + '">' + row.map((value, column) =>
      '<c r="' + String.fromCharCode(65 + column) + n + '" t="inlineStr"><is><t xml:space="preserve">'
      + xmlText(value) + '</t></is></c>').join('') + '</row>';
  }).join('');
  return declaration + '<worksheet xmlns="' + mainNs + '"><sheetData>' + encoded + '</sheetData></worksheet>';
}

// Small, fixed-entry ZIP32 "store" package. No compression, network, temp files,
// external links, macros, shared strings, styles, or untrusted archive filenames.
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const value of bytes) {
    crc ^= value;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries: readonly (readonly [string, string])[]) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0, directorySize = 0;
  for (const [path, xml] of entries) {
    const name = Buffer.from(path);
    const bytes = Buffer.from(xml);
    const checksum = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x21, 12); // fixed DOS date: 1980-01-01
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    index.writeUInt16LE(20, 6);
    index.writeUInt16LE(0x21, 14);
    index.writeUInt32LE(checksum, 16);
    index.writeUInt32LE(bytes.length, 20);
    index.writeUInt32LE(bytes.length, 24);
    index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE(offset, 42);
    offset += header.length + name.length + bytes.length;
    directorySize += index.length + name.length;
    if (offset + directorySize + 22 > maxBytes) unavailable();
    local.push(header, name, bytes);
    central.push(index, name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

/** Same bounded ledger scope as personal CSV, in three worksheets. Amounts are
 * deliberately exact decimal TEXT: Excel numeric cells round above 15 digits.
 * This is not a split/labels/budget backup or an import format. */
export function formatPersonalXlsx(snapshot: Snapshot): Buffer {
  const { accounts, categories } = snapshot.references;
  const { transactions } = snapshot;
  if (accounts.length > bounds.accounts || categories.length > bounds.categories || transactions.length > bounds.transactions) unavailable();
  const sheets = [
    worksheet([['id', 'name', 'kind', 'currency', 'opening_balance_inr', 'balance_inr', 'archived_at'],
      ...accounts.map(row => [row.id, row.name, row.kind, row.currency, rupeeInput(row.openingPaise),
        rupeeInput(row.balancePaise), row.archivedAt ?? ''])]),
    worksheet([['id', 'name', 'kind', 'archived_at'],
      ...categories.map(row => [row.id, row.name, row.kind, row.archivedAt ?? ''])]),
    worksheet([['id', 'kind', 'currency', 'account_id', 'destination_account_id', 'category_id', 'amount_inr',
      'occurred_at', 'voided_at', 'notes'], ...transactions.map(row => [row.id, row.kind, 'INR', row.accountId,
      row.destinationId ?? '', row.categoryId ?? '', rupeeInput(row.amountPaise), row.occurredAt,
      row.voidedAt ?? '', row.notes])]),
  ];
  const names = ['Accounts', 'Categories', 'Transactions'];
  return zip([
    ['[Content_Types].xml', declaration + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + names.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1)
        + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>'],
    ['_rels/.rels', declaration + '<Relationships xmlns="' + pkgRelNs + '"><Relationship Id="rId1" Type="'
      + relNs + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', declaration + '<workbook xmlns="' + mainNs + '" xmlns:r="' + relNs + '"><sheets>'
      + names.map((name, i) => '<sheet name="' + name + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('')
      + '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', declaration + '<Relationships xmlns="' + pkgRelNs + '">'
      + names.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + relNs
        + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '</Relationships>'],
    ['xl/worksheets/sheet1.xml', sheets[0]], ['xl/worksheets/sheet2.xml', sheets[1]], ['xl/worksheets/sheet3.xml', sheets[2]],
  ]);
}

export async function readPersonalXlsx(pool: Pool, scope: Readonly<Scope>) {
  return inTransaction(pool, async client => {
    const owner = await client.query("SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND role = 'owner'",
      [scope.workspaceId, scope.userId]);
    if (owner.rowCount !== 1) throw new HttpError(404, 'not_found', 'This API route is unavailable.');
    await requireLegacyCurrencyExport(client, scope.workspaceId);
    const snapshot = await loadBoundedImportSnapshot(client, scope, bounds);
    if (!snapshot.complete || snapshot.workspaceId !== scope.workspaceId) unavailable();
    return formatPersonalXlsx(snapshot);
  }, true);
}
