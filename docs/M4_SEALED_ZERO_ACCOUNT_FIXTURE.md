# Trusted zero-opening writer transaction prototype (disposable only)

This is an actual-schema **zero-opening synthetic foreign account** rehearsal,
not a financial writer release. The existing qualified independent broker-to-
writer handoff and actual-schema policy probe remain unchanged. CI alone applies
the exact prospective 013/014 after 001–012 on a disposable PostgreSQL database.
No actual authentication, payments/transfers/INR account data, live provider,
real owner data or production grant/migration is implemented.

The trusted synthetic broker issues an opaque digest-backed proof of one
literal create-zero-opening-account command, bound to its principal, workspace,
fixture policy generation, UUID/idempotency key, explicitly synthetic fixture
name, reviewed currency code/precision, v2/v3 export contract, audience and
database clock expiry. The EXECUTE-only sealed begin function derives actor
from proof, shares the exact existing workspace then FX advisory lock names
and retains actual owner/verified active Free/nonadmin, v2/v3 permit and unit
FOR SHARE checks. It creates exactly a version-1 savings metadata account
whose opening is hardcoded zero; neither caller nor fixture writer can
supply an amount/kind or invoke a transfer. An exact existing fixture receipt
is returned only after current authority/generation and immutable body/row
validation; a conflicting key or revoked generation cannot replay.

The separate trusted test writer module owns one PoolClient and transaction.
After begin, the experimental fixture read context binds the database-assigned
transaction ID to proof-derived scope. Explicit disposable SELECT RLS policies
and narrow column grants let the **existing** exact TypeScript
requireCompleteCurrencySnapshot / requireCompleteCurrencyV3Snapshot execute
on that same client including the inserted row. No password/session or
cross-workspace data is read. The policies are fixture SQL, not production
migration edits. A second scope's real synthetic rows, stale or forged GUC,
no active context and completed transaction cannot widen access. No caller
role has direct public DML, UPDATE on policy/catalogue, broad table grant,
or schema/role creation. The fixture owner bypass is trusted setup only.

After successful **existing** snapshot validation, the trusted module invokes
finalize in the SAME transaction, creates an exact fixture receipt and marks
the attempt complete. A deferred constraint trigger rejects commit if a
candidate was begun but finalization omitted. Actual incomplete export
admission rolls back candidate/context/receipt. Replay does not perform a
new insertion. This coordinates the exact application validation rather
than substituting an approximate count or reimplementing its schema/byte
checks in SQL.

**Trust limitation / release HOLD:** the fixture writer role can deliberately
call finalize after begin without running the application's exact admission
if its credential is compromised. The deferred invariant proves omission
fails, not that a malicious trusted writer cannot falsely claim application
admission. The qualification assumes independently trusted broker and
trusted writer process; this test harness owns both generated roles and does
not qualify actual process credential custody, real user authentication, TLS
or production RLS/policy lifecycle. Real approval requires a sealed boundary
or trusted isolated writer execution with enforceable custody, coordinated
legacy/FX mutation and global export completeness, real revocation/provisioner
protocol, no direct runtime bypass, and independent backup/restore correction.
No real release permit activation, existing migration or application route,
production role, financial transactions or money movement is added.
