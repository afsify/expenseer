# M4 foreign currency account release proposal (not enabled)

This is the prospective first real-currency storage slice, not a currently
supported user feature. The normal migrator and managed-preview catalogue
still require the exact 001–012 migration set. The prospective up/down SQL
lives outside that directory and has no normal startup or hosted provisioning
caller. Real-code account storage and JSON export have a dedicated disposable
HTTP rehearsal only; no ordinary runtime option is passed by startup.

## Currency definitions

The limited proposed ISO 4217 subset is AED (2), EUR (2), GBP (2), JPY (0),
KWD (3), USD (2). INR remains in the existing ledger. This is deliberately
not a claim of support for all currencies, funds or crypto. Definitions are
stored with accounts and checked against a pinned reviewed catalogue, not
looked up over the network at runtime.

- ISO 4217 maintenance agency: [SIX Financial Data Standards — current List One](https://www.six-group.com/en/products-services/financial-information/market-reference-data/data-standards.html). The official XML link was identified but the document was not accessible in the research tool, so this is not represented as a directly downloaded current list.
- The six selected code/precision facts were cross-checked against [Adyen's documented currency-code table](https://docs.adyen.com/development-resources/currency-codes/), which explicitly identifies its deviations from ISO (none of the six selected codes is an exception). This is reference evidence only; no payment-provider integration.
- The [Central Bank of Kuwait currency law](https://www.cbk.gov.kw/en/legislation-and-regulation/cbk-law/chapter-one), [Bank of Japan currency denominations](https://www.boj.or.jp/en/note_tfjgs/note/valid/issue.htm) and [U.S. Mint dollar explanation](https://kids.usmint.gov/about-the-mint/dollar) corroborate the selected unit scales. Recheck against the official ISO list before actual release.

## Release boundary and upgrade

The proposed SQL adds separate owner-scoped foreign-currency account and
currency definition relations and an initially empty workspace permit
relation. It never changes the existing INR tables or views. An account
requires a matching owner/workspace, supported code and exact precision,
and a database permit for the proposed `personal-currency-v2` contract.
The storage service is disabled by default, requires explicit server
configuration in addition to a permit, and is reachable from the isolated
HTTP rehearsal only.
No code grants permits in normal or hosted runtime. Synthetic CI may
insert permits only into its disposable PostgreSQL database to exercise
the future path.

**Do not enable any workspace or insert a production permit yet.**
The prospective `personal-currency-v2` JSON service now covers the same
complete bounded ledger entities as personal CSV/XLSX, plus the separate
foreign opening-account records. It uses exact minor-unit strings, explicit
codes and precision, and independent ledger/account namespaces; no mixed
currency total or foreign current balance is implied. JSON is data-only, not
a spreadsheet or HTML document; user text is retained literally. It is not
a complete application backup, importer, or posting/FX export.

Legacy complete CSV/XLSX readers fail closed with `currency_export_required`
if any foreign account exists in that workspace (including archived records).
They retain their previous exact bytes when none exists, including before 013
exists. Detection and reads use the same read-only repeatable-read transaction;
permission or query errors never mean no records. Migration 013 must be applied
offline before enabling any permit, and concurrent account writes after an
export snapshot belong to the next export. Existing filtered history exports
remain explicitly partial INR history. The JSON attachment has a gated HTTP and Settings rehearsal, not a reason to
activate a workspace. Before deployment, coordinate backup/restore/import,
ownership/runtime grants, future posting fields, migration readiness, managed
provisioner catalogue and globally enforced export size/cardinality admission.
No permit is provisioned by this code.

The account stores signed opening minor units, not a computed current
balance. No actual ledger postings, balance aggregation, currency rate
feed, settlement, payment or trade exists here. The scoped manual quote
reads two real-code foreign accounts and previews exact source/target
minor units with explicit user-entered rate and one target rounding.
It is not a posting. INR-to-foreign transfer, expense/income treatment,
fees, void/edit/audit lifecycle and valuation/reporting are later design
and approval gates.

The up/down SQL must be applied transactionally by a future reviewed
migration procedure, not a normal startup. Qualification starts from the
existing 12 migrations, tests empty schema upgrade and rollback, verifies
legacy records and results, and rehearses the permitted model only with
fictional owners and amounts. Rollback locks the new tables and fails
closed when accounts or permits exist; never delete real records or use
CASCADE to make a rollback succeed. Actual rollback after users hold data
requires an approved complete export and migration/restore strategy.

## Real-code HTTP rehearsal (not an activation)

Only the explicit `realCurrencyReleaseFixture: 'synthetic-only'` option in
`createApp`, the isolated CI branch/environment, loopback origin and request
socket, a verified disposable PostgreSQL identity, synthetic owner identity
and explicit owner permit expose the
list/detail/create endpoints at `/api/v1/foreign-accounts` and the complete JSON
attachment at `/api/v1/exports/personal-currency-v2.json`. The normal
`start.ts`, hosted runtime, and environment configuration never pass the option.
A server-derived Settings marker is emitted only for the same disposable
identity and an authenticated owner with a permit. It is absent for ordinary,
hosted, unpermitted or operational-admin sessions. Standard authenticated
workspace scope, CSRF and same-origin checks apply. Create accepts only the validated
body and a UUID Idempotency-Key header; same key/body replays the same record,
a conflicting body is denied, and no caller supplies owner/workspace/id.

The account creation transaction takes the same workspace advisory lock as
ordinary ledger/CSV mutation commands, then the currency-account lock. It
validates the complete currency JSON snapshot **including the inserted record**
under those locks before committing; a failed readiness check rolls back the
insert. The download itself uses a repeatable-read read-only snapshot.
A pre-existing matching replay does not write again. This is not a global
production guarantee: future ledger mutation admission, additional foreign
posting records, cardinality/byte bounds, all writers participating in the
same protocol, restore compatibility and operational grants must be designed
before a real permit may be provisioned. No normal route is allowed to activate
foreign accounts in this revision.

## Settings rehearsal

The dedicated `m4-real-currency-ui-qualification` branch runs the earlier
actual HTTP qualification before the browser flow. Only its disposable
starter enrolls fictional owners and inserts permits (two permitted, one
unpermitted). Application startup and runtime never insert permits.

The Settings panel displays exact signed opening amounts and currency unit
precision, without current foreign balances or postings. Pending create uses
one immutable request key/body until receipt confirmation, retains it across
in-app navigation, and never writes retry data to browser storage. Leaving or
reloading the workspace clears temporary retry state; the user must check the
list before making another account. A lost response must be resolved by retrying
the same request. A verified empty foreign list may show legacy export buttons;
with foreign rows or an uncertain pending write, the panel explains why legacy
CSV/XLSX cannot be used and offers the versioned JSON attachment. The backend
remains authoritative and independently refuses partial legacy exports.

The browser test exercises actual login, exact decimal validation, committed
response-loss replay after navigation, JSON download parsing, another owner,
unpermitted and ordinary restart denial, unchanged INR and empty browser data
stores. This is source qualification only, not a deployment or real migration.
