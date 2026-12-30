# Expenseer roadmap and parity register

Each milestone is gated independently. M1 is the current review. Later milestones below are future product scope.

| Milestone | Scope |
|---|---|
| M1 · Foundation and core ledger | Original public experience and fictional demo, verified local auth, private workspaces, Free entitlement, dashboard, accounts, categories, manual income/expense/transfer, filters, history, edits, voids, and operational metadata foundations. |
| M2 · Data portability and reporting | CSV mapping and preview, duplicate review, atomic idempotent imports, reconciliation, complete free personal CSV export, labels, enhanced categories and reports, reporting exclusions, operational admin, entitlements, backup and restore, and PWA readiness. |
| M3 · Plan and automate manually | Budgets, goals, planned and recurring personal payments or transfers, reminders, templates, deterministic rules, split/clone/bulk actions, saved filters, forecasting, and XLS. |
| M4 · Broader finances | Multi-currency with manual FX, card statements, debts, loans, mortgages, manual investments, and net worth. |
| M5 · Households and groups | Multiple members, households and shared groups, explicit account grants, granular permissions and revocation, private personal workspaces, Splitwise-style shared expenses, equal/exact/percentage allocations, per-member balances, manually recorded settlements, and multi-session consistency. |
| M6 · Separately gated services | Hosted sync, notifications, receipts, external APIs/MCP, market data, and a live payment provider or gateway. Plan individual and household/group Plus memberships, entitlements, and subscription administration. Provider credentials, live charges and gateway integration require separate approval. |

## Wallet workflow comparison

| Workflow | Expenseer coverage |
|---|---|
| Manual accounts, balances, categorisation, transactions, transfers and activity filters | M1 source. Card repayments are transfers. |
| File import, reporting and exports | M2 for CSV workflows and full personal export, M3 for XLS. OFX and PDF remain comparison candidates. |
| Labels and reporting exclusions | M2 |
| Budgeting, goals and planning | M3 |
| Rules, templates, splits, cloning and bulk edits | M3 |
| Multi-currency, credit statements, debts, investments and net worth | M4 |
| Shared household and group expenses | M5 |
| Connected services and advanced entitlements | M6, separately gated |
| Bank/open-banking sync, SMS sync, Google Pay and Apple Pay ingestion | Permanently excluded, including associated credentials, tokens and permissions. |

Expenseer remains ad-free. Core personal use remains practical on Free and complete personal CSV export remains free. Subscription billing is separate from manually recording group settlements and recurring personal outflows. The register describes selected workflows for comparison. Future parity findings can add items during milestone review.