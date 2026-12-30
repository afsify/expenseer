# Expenseer project brief

Expenseer is an India-first, mobile-first, multi-tenant personal finance web app and PWA project. It aims to cover the manual personal-finance workflows people use in BudgetBakers Wallet. The Expenseer name, code, interface, assets, interactions and sample data are original. The parity register in the [roadmap](ROADMAP.md) is a working comparison and carries no claim of exhaustive Wallet parity.

## M1 scope

- Public homepage and fictional demo, registration, sign-in, logout, local synthetic verification and reset.
- A private workspace, owner membership and active Free entitlement provisioned atomically. Operational admins have their own authorization boundary and can read aggregate operational counts plus plan and subscription metadata.
- Responsive dashboard, persistent quick add, accessible navigation and display settings for en-IN, INR and Asia/Kolkata.
- Unlimited named Cash, Savings, Current and Credit Card accounts with details, safe edits, archive and restore, plus workspace-owned income and expense categories.
- Manual income, expense and transfers with notes and an occurrence time. Filterable paginated history, detail, atomic edit, and confirmed void.
- Exact paise throughout, balances derived from opening balance plus active postings, monthly reporting that counts purchases once and excludes opening balances, transfers and voids.
- Server-resolved membership, versioned JSON contracts and same-origin browser sessions. Maintain the backend as the financial system of record for a possible future React Native or Expo client.
- Loopback operation with dedicated local development and disposable PostgreSQL databases using only fictional records. Private responses use no-store. Private ledger records live in memory while a page is in use.

## Product commitments

Core personal functions remain useful on Free. Complete personal CSV export remains free. Individual and household/group Plus entitlements may fund advanced features without ads. Subscription payments, manually recorded shared-expense settlements, and recurring personal expenses represent different product flows.

Bank and open-banking synchronisation, SMS synchronisation, Google Pay and Apple Pay ingestion, and the associated credentials, tokens and permissions are permanent exclusions. OFX and PDF remain comparison candidates. Integrations, hosting, external communications, and payment gateway work require separate authorization.

The [roadmap](ROADMAP.md) preserves the M2–M6 scope for review after M1.