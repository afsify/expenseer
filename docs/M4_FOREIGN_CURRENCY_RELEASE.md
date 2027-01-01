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
balance. Prospective 014 adds manual accounting-only foreign pair records
and separate per-account projections. No actual payment, bank balance,
settlement, rate feed or trade exists here. The scoped manual quote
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

## Prospective 014: manual foreign-to-foreign records and v3 export

This is a separate staged schema, outside automatic migrations. It preserves
013, the v2 account permit, and every INR table/view/export contract. It adds
an initially empty `foreign_currency_transfer_release_permits` relation;
a matching owner/workspace v2 account permit is required before a separate
`personal-currency-v3` permit can exist. No normal application or startup
caller provisions permits or applies 014. The new service is reachable only
from a separate strict disposable HTTP qualification gate.

A transfer record captures two existing, different-currency, active foreign
accounts, positive manually entered source and confirmed target, the exact
rate direction (target major units per source major unit), one target rounding,
explicit occurred timestamp and server recorded timestamp. The stored legs
are signed exact debit/credit minor strings, with currency/precision preserved.
Rate and rounding are independently constrained in SQL by cross multiplication;
composite foreign keys enforce both accounts' owner, workspace and denomination.
A single immutable row stores the pair atomically. Normal DML updates, deletes
and truncation are rejected by triggers. A later correction or void lifecycle
must use reviewed compensating records, not overwrite history. This is an
accounting record, never transfer execution, settlement, trading or a live FX
quote. No INR-to-foreign posting, fee, valuation or external rate is introduced.

The service serializes under the same workspace then foreign account locks as
existing creation, replays a matching key without another record, rejects
conflicting bodies, and validates a full prospective v3 export including a new
pair before committing. Bounds: 1,000 pairs and 32 MiB full file, plus the prior
v2 limits for INR accounts/categories/transactions and foreign opening accounts.
Any incomplete or invalid snapshot rolls the insert back. Global writer and
capacity enforcement still need coordinated release engineering; production
migration, grants, backup/restore/import, API and UI activation remain blocked.

The existing `personal-currency-v2` JSON contract remains byte-for-byte the
same for workspaces with no pair records, including when 014 is present but
empty. Once any pair exists, v2 download and existing v2-governed account
creation fail closed with `currency_v3_export_required`; no partial v2 file is
returned and no new v2 account is committed. This is intentional until a later
coordinated v3 account/API/UI integration. Legacy CSV/XLSX independently reject
foreign opening accounts; their original INR-only behavior is unchanged.

The distinct `personal-currency-v3` JSON envelope includes `inrLedger`,
`foreignOpeningAccounts`, `foreignTransferRecords` and
`foreignAccountProjections`. Projections are opening minor units plus signed
recorded transfer legs for exactly one account, owner, currency and precision;
no mixed total or bank/current balance is calculated. All amounts are exact
strings; name/note text remains inert JSON. The v3 download uses one read-only
repeatable-read snapshot, and both exports stay bounded and fail closed.
A strict disposable API qualification can serve v3; no ordinary or hosted
route or Settings UI serves v3 yet. It is not an importer or full application backup.

Prospective 014 rollback locks the new tables and refuses if any permit or
record exists, drops only empty 014 objects without CASCADE, and preserves
013 and 001-012. Disposable CI alone rehearses upgrades and rollback, owner
isolation, exact rate/rounding, atomic retry/rollback, immutable DML, export
version boundary and segregated projections. Never apply these scripts to
actual financial data as part of qualification.

## Prospective paired record HTTP rehearsal

Only the isolated `m4-real-currency-transfer-api-qualification` branch,
CI markers, explicit `realCurrencyReleaseFixture` **and**
`realCurrencyTransferReleaseFixture` options, verified disposable database
identity, loopback socket and synthetic authenticated owner with both permits
expose these endpoints. Neither normal start/config nor hosted runtime passes
the options. 013 and 014 are explicitly applied by disposable CI only.

- `POST /api/v1/foreign-transfers/quote`: owner-scoped read-only exact manual
  quote (CSRF/origin required), active distinct real currency accounts, positive
  source and nonzero target; `previewOnly: true`, no record written.
- `POST /api/v1/foreign-transfers`: explicitly confirmed exact target, manual
  rate, source amount and occurred timestamp, with UUID Idempotency-Key.
  Recalculate target on the server and require exact confirmation; no stale
  quote or mismatched confirmation can create a record. Matching same-key
  requests replay the immutable record. This is accounting, not funds movement.
- `GET /api/v1/foreign-transfers` and `GET /api/v1/foreign-transfers/:id`:
  complete bounded owner-scoped records/projections or specific record.
- `GET /api/v1/exports/personal-currency-v3.json`: complete v3 JSON attachment,
  private no-store response, exact local record references and minor strings.

The server emits `realCurrencyTransferRecords` and `realCurrencyExportV3`
only for a matching v3 owner. It suppresses the existing v2-only Settings
marker and legacy download markers for that owner in this rehearsal until
v3 UI exists, so an old panel cannot falsely present an incomplete export.
The previous v2 API remains unchanged for workspaces without pair rows;
its download and new account admission fail closed once pairs exist. Existing
legacy CSV/XLSX guards remain authoritative. Users with only v2 permits retain
the former v2 route/marker behavior and cannot read or write v3 records.
A later coordinated v3 UI/account-creation release must implement v3 admission
for any additional accounts after a pair exists. No INR-to-foreign posting or
live FX API is added.

## Coordinated v3 account admission and Settings rehearsal

The paired transfer Settings branch qualifies the v3 panel and retains the
separate v2-only panel unchanged. The subsequent
`m4-real-currency-v3-admission-qualification` branch adds the separate
`POST /api/v1/foreign-accounts-v3` route only with the existing strict pair
rehearsal gate and `EXPENSEER_CI_M4_V3_ACCOUNT_ADMISSION=1`. The
`realCurrencyAccountAdmissionV3` marker appears only for the permitted v3
owner and chooses this endpoint in Settings. The old v2 admission route
is not promoted; after a pair exists, its new inserts and v2 download remain
fail-closed. An exact replay of an already committed record does not insert
anything and stays governed by its original endpoint.

The new endpoint uses the existing account validation and same-key contract,
shares both v2 and v3 owner permits within its transaction before acquiring
the existing workspace-mutation then foreign-account advisory locks, and
checks a complete bounded v3 snapshot including the candidate before commit.
Any missing permission, invalid amount, count or byte limit, or incomplete
snapshot aborts a new insert. The new account has a separate currency
projection with zero transfer delta; existing records and projections remain
unchanged. Account edits, deletion, global writer admission, restore/import,
production migrations/provisioning and ordinary/hosted feature activation
remain outside this rehearsal. No real funds movement or live rates.

## Cross-writer currency export admission rehearsal

The existing prospective currency write admission alone did not protect a
previously complete file against a later INR writer. The workspace mutation
command now checks complete currency export admission after command effects,
before storing its idempotency success receipt and committing, using the same
transaction and advisory lock as currency opening and pair admission. On an
export admission failure the mutation and new key are both rolled back. A
previous successful same-key replay returns its stored receipt without another
mutation, and does not require new admission.

Ordinary 001-012 deployments without the foreign table and workspaces with
no actual foreign openings return immediately from the guard. A workspace
with actual foreign openings must keep a complete v2 snapshot; if it has a
v3 owner permit or any paired records it must instead keep the complete v3
snapshot. No row locks are acquired after taking the workspace lock. The
pre-existing v2/v3 permission and snapshot checks remain authoritative.
The guard operates even if ordinary or hosted routes do not expose FX features.
No ordinary/hosted activation, live rate, migration or permit provisioning
is added.

Audited writers: account create/update, category create/update, transaction
create/update/void/fixture-clone, CSV confirmation, transaction labels and
reporting-exclusion, expense split replace/clear and bulk recategorization
all pass through the shared command (including the version-changing
operations). Other command metadata writes also pass through it. Opening
account and paired records use their own already qualified admission under
the same workspace lock. Registration inserts initial categories into a
new workspace before it has foreign rows; preferences and reconciliation
do not modify exported ledger entities. Filtered transaction and split-history
exports are not complete personal backups. Personal CSV/XLSX remain fail
closed for foreign records. Existing seed paths use command admission; no
full backup/restore/import for the v3 contract or production 013/014 grants
or permit provisioner exists. Direct operational SQL remains outside the
application writer protocol and requires offline reviewed migration,
storage/restore compatibility and capacity planning before release.

Disposable PostgreSQL qualification covers supported legacy posting and
voiding after a pair; concurrent category commands at the exact snapshot
bound (one succeeds, one rolls back with its idempotency key); same-key
replay; ordinary and hosted restart denial of an over-bound change; v2-only
foreign owner bound; INR-only owner unchanged; and recovery after removal
of a synthetic capacity fixture. This is not production readiness or a
global storage quota for all application data.

## Restricted database runtime transition rehearsal

The existing managed preview provisioner only accepts reviewed 001-012 objects
and the original runtime table/column allowlist. It intentionally does not
accept prospective 013/014 or provision foreign currency permits. The
cross-writer admission guard now reads foreign tables if they exist, so
installing 013/014 beneath the old runtime without coordinated read privileges
can cause even ordinary INR legacy mutations to fail closed and roll back.

The independent disposable role rehearsal mirrors the old preview grant shape
for a different restricted synthetic role, proves the absent-read-permission
rollback, and tests a read-only bridge on exactly the four prospective relations read by the guard and exports (accounts, both permits and paired records). The
bridge leaves the currency catalogue and derived legs view ungranted and is sufficient for scoped v2/v3 export, account listing, manual quote
and legacy admission against a complete v3 snapshot, but grants no currency
table/column writes, delegation, trigger execution, or schema creation.
Ordinary/hosted startup still has no FX routes or markers.

This is explicitly a permission blocker, not a production grant or enabled
currency writer. PostgreSQL 17 row-locking SELECT (including FOR SHARE)
requires UPDATE privilege on at least one column of each selected table:
https://www.postgresql.org/docs/17/sql-select.html . Current write services
take such row locks on subscriptions, currency catalogue, v2/v3 authorization
permits and existing currency accounts. Merely granting INSERT/SELECT cannot
satisfy this locking pattern; broad UPDATE on entitlement/permit tables is
not an acceptable workaround. A separately reviewed transaction-lock and
provisioner design is required before restricted runtime FX write activation.
Production migration, backup/restore qualification, managed role grants,
tenant database trust model and any new activation remain HOLD.
