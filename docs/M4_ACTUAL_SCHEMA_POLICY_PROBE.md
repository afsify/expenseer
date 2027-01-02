# Actual-schema sealed FX policy probe (disposable qualification only)

The two previous sealed-authority and independent peer-handoff rehearsals used
nonfinancial fixture tables. This next probe exercises the real prospective
013/014 schema and existing 001 owner/verified/Free/nonadmin authorization
joins, without adding an actual financial writer or enabling anything in the
application.

CI alone applies 001–012 plus reviewed 013/014 to its disposable database.
The fixture owner seeds synthetic users with non-working password placeholders,
workspaces/memberships/permits and zero-opening synthetic account metadata.
No authentication, contact delivery, actual financial record, external rate,
transfer, or payment exists. Three independent, nonprivileged broker, writer
and shared-runtime login roles receive no direct public table or column
permissions. They cannot lock or mutate actual FX/legacy tables, issue ledger
or idempotency DML, or use another role. The broker and writer get only their
respective fixture EXECUTE-only functions. No real role/provisioner or
migration changes occur outside this CI database.

The separately trusted fixture broker issues an opaque proof digest binding
principal/workspace, fixture generation, exact ordered account pair IDs,
literal normalized probe operation, UUID request, audience, expiration and
actual account currency/precision/version fingerprint. The writer derives
principal from proof rather than caller input. It acquires the **actual**
workspace-mutation then foreign-currency-account advisory lock names before
fresh proof and policy checks. Owner/verified Free active subscription,
nonadmin, both scoped export permit contracts, two distinct active owned
accounts with differing currencies and exact supported denomination are
checked under actual FOR SHARE row locks. Account rows and currency catalogue
are locked in deterministic order; the definer has fixed search_path and
schema-qualified object references. No broad UPDATE or direct DML role grant
is introduced. Current metadata or authority-generation mismatch, revoked
or missing permit, unverified/admin, cross scope, archived account, same
currency, wrong key/audience and expiration deny. The only positive result is
boolean true. There is no record, receipt, ledger write, amount or returned
account detail. A positive probe cannot authorize a later write.

The test simulates policy changes through the disposable owner with the same
workspace/FX locks and proves a waiting probe sees committed actual archive
changes. This is not an implementation of real permit/role/member lifecycle:
actual authorization changes (including insertion of an admin row and any
catalogue/permit change) must participate in an approved global lock and
generation/version protocol before production. A separate fixture generation
cannot substitute for actual broker authentication or durable production
revocation. A policy that becomes valid again without a generation change is
not claimed to invalidate prior proofs. Real broker/peer credential custody,
actual sealed FX and INR writers (including all direct DML bypass closure),
same-transaction complete export admission, real migration/provisioning/grants,
tenant authority, and the physical backup/restore CHECK discrepancy remain
separate release gates. Nothing in this candidate calls production startup,
changes existing migration/index/trigger definitions or deploys the app.
