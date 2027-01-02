# Nonfinancial broker-to-writer handoff rehearsal

The independently qualified sealed-authority SQL fixture is unchanged. This is
a next isolation boundary, not an Expenseer authentication system or financial
writer. Two separate non-root Node child processes listen on independently
allocated loopback ports; each receives only its own generated disposable DB
role URL, private peer credential and mode-specific fixture inputs once over
stdin. The broker alone receives fixture caller mappings. Environment is
allowlisted; the other role's password, production URLs and runtime role
credentials are not inherited. No credential/proof/data is logged, sent to a
real user, or placed in a URL. Runner owns both subprocesses and data cleanup.

A synthetic caller authenticates to the broker with a generated unpersisted
credential. The broker derives scope from its own fixture mapping, validates
a literal nonfinancial command and UUID key, requests an opaque scope-bound
proof from the same already qualified broker SQL function, and forwards only
to the fixed writer loopback peer. The writer independently authenticates the
generated peer credential and invokes the existing sealed SQL function. SQL
rechecks proof audience/command/key/scope/expiry/current generation and atomic
capacity admission. A client receives only a small confirmed record identifier
or an allowlisted error; it never receives a proof or peer credential. A fresh
proof for the same current authorized command/key supports exact replay after
response loss. Invalid, stale or misbound forwards cannot create records or
receipts. A successfully issued but unused or rejected proof digest may remain
as disposable metadata, not a committed command.

The fixture deliberately assumes independent process-generated secrets and a
trusted broker identity mapping, not real user authentication. Loopback service
bearer authorization is not production channel security, TLS, cryptographic
workload identity, durable replay recovery, or proof of OS-level sandboxing.
The test harness owns and may exercise both roles' synthetic credentials to
check corrupt peer forwards; an actual runtime must never gain these roles or
credentials. Threat model: untrusted ordinary shared SQL runtime or network
caller, not a compromised trusted broker, writer process or DB owner. Actual
auth proof issuance/peer authentication, secret custody, recovery/rotation,
actual FX+INR sealed writers, global complete export admission, migration/grant
transition and separate physical restore discrepancy all remain release gates.
No live endpoints, actual identities, financial records, production grants or
migrations are included.
