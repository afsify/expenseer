# Expenseer M1 JSON API

The base is /api/v1 on the same loopback origin as the web app. UTF-8 JSON requests use Content-Type application/json on POST and PATCH. All API responses, including failures and downloads, carry Cache-Control no-store.

## Access

- Public reads include health and the local verification mode. Registration and password-reset requests return a generic accepted result. An eligible fictional account can also receive a synthetic localToken when explicit local test mode is enabled.
- State-changing requests require the precise configured Origin. Authenticated writes also require X-CSRF-Token, returned by GET /auth/me. Browser sessions use the HttpOnly, SameSite=Strict expenseer_session cookie and expire after eight hours. Logout revokes the server session. Password reset revokes all sessions for that user.
- Every workspace request resolves membership from the session. The API rejects workspace IDs in strict request bodies and scopes resources, foreign references, filters and exports to the caller's workspace.
- Operational admin principals are granted in PostgreSQL. Their overview contains aggregate counts plus Free plan and active subscription metadata. They receive 403 on personal-workspace routes.
- Local verification and reset consumption require explicit local test mode. Token issuance is limited to @example.test. Delivery is entirely local. Use fictional accounts only. The loopback HTTP cookie is configured for local development. A future HTTPS deployment or native app needs a separately reviewed authentication contract.

## Endpoints

| Method and path | Input | Success |
|---|---|---|
| GET /health | — | 200 with status and milestone after checking the migration table |
| GET /auth/local-mode | — | 200 with syntheticCodes boolean |
| POST /auth/register | name, email, password | 202 with accepted and optional localToken |
| POST /auth/verify | token | 200 with verified |
| POST /auth/login | email, password | 200 with signedIn and session cookie |
| GET /auth/me | Session | 200 with name, workspaceName, plan, currency, locale, timeZone, showArchivedAccounts, csrfToken and isAdmin. Admin workspaceName and plan are null. |
| POST /auth/logout | Empty object | 200 with signedOut and cleared cookie |
| POST /auth/reset-request | email | 202 with accepted and optional localToken |
| POST /auth/reset | token, password | 200 with reset |
| PATCH /preferences | showArchivedAccounts boolean | 200 with the saved preference |
| GET /dashboard | Optional month as YYYY-MM | 200 with month, assetsPaise, liabilitiesPaise, netBalancePaise, incomePaise, expensesPaise, netFlowPaise, accounts and recent activity |
| GET /accounts | — | 200 with items |
| GET /accounts/:id | Account UUID | 200 with account |
| POST /accounts | name, kind, opening decimal rupee string | 201 with account |
| PATCH /accounts/:id | version and one or more of name, kind, opening, archived | 200 with updated account |
| GET /categories | — | 200 with items |
| POST /categories | name, kind | 201 with category |
| PATCH /categories/:id | version and name or archived boolean | 200 with updated category |
| GET /transactions | History filters | 200 with items and nextCursor |
| GET /transactions/:id | Transaction UUID | 200 with transaction |
| POST /transactions | Posting fields below | 201 with transaction |
| PATCH /transactions/:id | version and transaction object containing complete posting fields | 200 with one updated logical transaction |
| POST /transactions/:id/void | version, confirm true | 200 with voided record |
| GET /exports/transactions | Same filters and paging as history | 200 with a workspace-scoped page as a JSON attachment |
| GET /admin/overview | Operational administrator session | 200 with counts and plans |

A posting contains kind (income, expense or transfer), accountId, positive amount as a decimal rupee string, occurredAt as ISO 8601 with seconds and an offset or Z, and optional notes up to 500 characters. Income and expense require a same-kind categoryId. Transfer requires destinationId. An account kind is cash, savings, current or credit_card. Account opening accepts signed decimal INR including zero. Account and category names use trimmed text up to 80 characters and are unique case-insensitively within an account workspace or a workspace/category kind.

Account output includes id, name, kind, currency, openingPaise, balancePaise, archivedAt, version and hasHistory. Category output includes id, name, kind, archivedAt and version. Transaction output includes id, kind, accountId, destinationId, categoryId, accountName, destinationName, categoryName, amountPaise, occurredAt, notes, voidedAt and version. Timestamps serialize as UTC ISO strings. Absent relational fields or timestamps are null.

Money outputs are decimal integer **paise strings**, including negative balances. Inputs reject exponent notation, grouping separators, extra decimal places and amounts beyond 9,000,000,000,000,000 paise per posting or opening balance. Assets and liabilities are sums of positive balances and absolute negative balances respectively, including archived accounts. Monthly income and expense cover the half-open Asia/Kolkata interval and include active income/expense events dated in that interval. Each transfer derives two equal and opposite postings. A credit card purchase counts as an expense and repayment counts as a transfer.

### History and idempotency

History and the limited JSON attachment accept accountId, categoryId, kind, from inclusive, to exclusive, search, includeVoided as true/false, limit from 1 through 100 (default 25) and an opaque cursor. Match either account side when filtering transfers. Search matches case-insensitive text in notes, account names and category names. Keep filters with the cursor returned in nextCursor. Ordering uses occurrence time then UUID, both descending. Live history may change between pages.

Account, category and transaction mutations require Idempotency-Key set to a UUID. A committed retry with the same key, scope, operation and matching payload returns its original snapshot. A different payload with that key and operation returns 409. Submit identical genuine purchases with new keys. Reuse the key after an unknown network outcome. Versions guard edits, archiving and voids. Stale versions return 409. Restore an archived account before posting to it or altering a historical posting's balance effect. Archived categories remain visible in historical references and cannot be newly assigned.

The JSON attachment is paginated ledger activity. M2 adds a complete personal CSV export on Free.

### Errors

Failures return an error object with code, message and optional fields keyed by input field. Expected statuses are 400 for input, 401 for expired sessions or credentials, 403 for origin, CSRF or privilege, 404 for missing or foreign resources, 409 for conflicts, 413 for oversized JSON, 415 for unsupported request content type, 429 for local rate limits, 500 for unexpected failures and 503 for database availability. Authentication rate limits use a local process window per caller and per submitted email/route.