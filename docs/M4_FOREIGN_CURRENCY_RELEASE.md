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
The prospective `personal-currency-v2` JSON service now covers the same\ncomplete bounded ledger entities as personal CSV/XLSX, plus the separate\nforeign opening-account records. It uses exact minor-unit strings, explicit\ncodes and precision, and independent ledger/account namespaces; no mixed\ncurrency total or foreign current balance is implied. JSON is data-only, not\na spreadsheet or HTML document; user text is retained literally. It is not\na complete application backup, importer, or posting/FX export.\n\nLegacy complete CSV/XLSX readers fail closed with `currency_export_required`\nif any foreign account exists in that workspace (including archived records).\nThey retain their previous exact bytes when none exists, including before 013\nexists. Detection and reads use the same read-only repeatable-read transaction;\npermission or query errors never mean no records. Migration 013 must be applied\noffline before enabling any permit, and concurrent account writes after an\nexport snapshot belong to the next export. Existing filtered history exports\nremain explicitly partial INR history. The new JSON has no route or UI and is\nnot a reason to activate a workspace. Before deployment, coordinate the actual\nauthenticated download, backup/restore/import, ownership/runtime grants,\nfuture posting fields, migration readiness and managed provisioner catalogue.\nNo permit is provisioned by this code.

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
