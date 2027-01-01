# M4 foreign currency account release proposal (not enabled)

This is the prospective first real-currency storage slice, not a currently
supported user feature. The normal migrator and managed-preview catalogue
still require the exact 001–012 migration set. The prospective up/down SQL
lives outside that directory and has no normal startup, route, or hosted
provisioning caller.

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
configuration in addition to a permit, and has no application caller.
No code grants permits in normal or hosted runtime. Synthetic CI may
insert permits only into its disposable PostgreSQL database to exercise
the future path.

**Do not enable any workspace or insert a production permit yet.**
The existing complete personal CSV/XLSX only knows the INR ledger. It must
not be described as complete when foreign financial records exist.
Before deployment or permit provision, coordinate a versioned complete
currency-aware export (including account and later posting/FX fields),
legacy export handling for opted-in workspaces, backup/restore/import
compatibility, ownership/runtime grants and a migration-readiness/managed
provisioner catalogue update. The existing INR contract remains unchanged
while no foreign accounts are permitted. Synthetic tests verify old
exports before permit activation but do not assert they cover the
separate foreign records.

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
