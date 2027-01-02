# M4 sealed authority qualification candidate (nonfinancial fixture only)

This experiment does not enable any Expenseer release feature, authenticate real
users, apply migration 013/014 or modify managed-preview grants. It models the
narrow trust problem demonstrated in restricted-role qualification 53192274948:
the current shared runtime role can create session rows and perform direct INR
DML, while FX write paths need row locks on authorization tables. Broad UPDATE
grants, a caller-controlled Scope/GUC, or removal of row locks cannot establish
a trustworthy owner boundary.

The intentionally separate disposable schema stores only synthetic UUIDs and
literal nonfinancial commands. Dedicated broker, writer and shared-runtime login
roles have no role membership, superuser/CREATEROLE or production access. The
broker is assumed independently trusted; a future actual broker must itself
authenticate the person and be isolated from the ordinary SQL runtime. This
test does not implement that authentication, prove isolation of production
credentials, or defend against a compromised broker or database owner.

The broker issues a short-lived opaque random fixture proof, persisting only a
digest. The proof binds principal, workspace, current policy generation,
normalized command tuple, idempotency UUID, exact writer audience and database
clock expiry. Current session_user (not caller GUC/user ID) restricts issuing
and writing. The shared role can mint fake legacy fixture sessions but cannot
issue proofs, use the writer, or mutate any fixture record/receipt directly.
The proof is a synthetic bearer capability; actual transport, audience/key
management, expiry policy, replay and recovery require coordinated design.

Broker issue/revoke/regrant and sealed writer use the same ordered workspace
advisory lock before current policy and proof checks. The sealed writer retains
FOR SHARE under a restricted EXECUTE-only definer interface, qualified object
names and fixed search_path, no dynamic SQL. Current authority is checked before
even replay. A generation-bound receipt and record commit atomically only if
the synthetic shared capacity invariant holds across both literal command
kinds. No currency amounts, balances, payment, external data or real ledger
records are persisted in this fixture.

The disposable qualification is an architectural rehearsal only. Existing
production/session grants, actual FX/INR writer routes, export admission and
all 001–012 migrations remain untouched. Before a real release, independently
authenticate and isolate the actual broker, establish trusted actor proof and
sealed writer boundary for **all** actual FX and INR mutation paths, coordinate
permit changes/lock order, eliminate direct DML bypass, verify exact real
export admission/rollback and privileges, and resolve the independent physical
backup/restore CHECK discrepancy. No actual activation or migration is approved.
