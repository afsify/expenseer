# Expenseer

Expenseer is an ad-free personal ledger for India. It records money manually across cash, savings and current accounts and credit cards. It uses INR, Indian number formatting and Asia/Kolkata reporting dates. The React and TypeScript client calls a versioned JSON API written in TypeScript on Node.js and Express. PostgreSQL stores the ledger and account data.

The implementation includes a public fictional demo, local sign-in, private workspaces, accounts and categories, monthly balances and totals, and manual income, expenses and transfers. Ledger history supports filters, edits and voids. The current Free export downloads one workspace-scoped page of ledger activity as JSON. Complete personal CSV export is planned for M2 and is committed to remain free. See the [API contract](docs/API.md) and [roadmap](docs/ROADMAP.md).

## M1 status

**M1 passed synthetic qualification** on commit b4a50ce451b3003843db9dc4198a75e3d32b7f12 in [GitHub Actions run 52701716913](https://github.com/afsify/expenseer/actions/runs/52701716913). That run passed 33 unit tests, typecheck, lint, the Vite build, 10 PostgreSQL 17.12 integration tests, authenticated desktop, mobile and restart browser scenarios, and managed PostgreSQL TLS and restricted startup checks. The separate gateway candidate still awaits CI and provider-specific verification. These results do not establish a deployed preview or M2 qualification.

## Run locally on Windows

Use Node.js 22.18 or newer within Node 22, npm, and a supported PostgreSQL installation with its CLI tools. Expenseer serves the client and API from the same origin on `127.0.0.1`. Use a dedicated loopback PostgreSQL instance on port `55432`, an `expenseer_dev` database for synthetic development, and a separate disposable `expenseer_test` database for integration tests. Confirm the port is free before starting a new instance. Keep cluster data and logs under `.local/` if you provision it in the project.

If the cluster and databases are already provisioned, proceed to configuration. Otherwise, the following existing CLI steps bootstrap a dedicated cluster with password authentication. Use a new local bootstrap password when prompted. Before configuring the application, provision separate restricted development and test roles with independent credentials and the privileges needed to migrate their respective databases. Keep the bootstrap credentials out of the application configuration.

```powershell
New-Item -ItemType Directory -Path .local -Force
initdb -D .local/pg-data -U expenseer_local -A scram-sha-256 -W
pg_ctl -D .local/pg-data -l .local/postgres.log -o "-h 127.0.0.1 -p 55432" -w start
createdb -h 127.0.0.1 -p 55432 -U expenseer_local expenseer_dev
createdb -h 127.0.0.1 -p 55432 -U expenseer_local expenseer_test
```

For initial configuration, copy `.env.example` to `.env` if `.env` does not already exist. Set `DATABASE_URL` to the dedicated development database and `TEST_DATABASE_URL` to the separate test database. Use each database's local role and password, and percent-encode URL-reserved characters in passwords. Confirm the server address, port, database name and role before running migrations or tests. The template disables synthetic authentication by default.

```powershell
Copy-Item .env.example .env
```

Install the locked dependencies from the npm registry, then migrate, build and start the app.

```powershell
npm.cmd ci
npm.cmd run migrate
npm.cmd run build
npm.cmd start
```

For offline dependency installation, use `npm.cmd ci --offline --no-audit --no-fund --no-update-notifier --cache .local/npm-final-cache` with a prepopulated cache at that path. Once the app starts, open the [home page](http://127.0.0.1:4173/) or [fictional demo](http://127.0.0.1:4173/demo). The [health endpoint](http://127.0.0.1:4173/api/v1/health) requires a recorded entry for every migration shipped with the app. It returns HTTP 503 if any required entry is missing or the check fails. The migration command performs the separate checksum validation. Live PostgreSQL verification of this readiness check remains pending.

### Synthetic sign-in and seed

For fictional testing on loopback, explicitly set `EXPENSEER_LOCAL_TEST=1` in your local `.env` and leave `NODE_ENV` unset or set it to `development` or `test`. Run `npm.cmd run seed` against `expenseer_dev`, then start or restart the app to load the local settings. Registration and password reset can return a one-time code for fictional `@example.test` accounts. Codes expire after 20 minutes. Use this mode and the seeded accounts only with disposable fictional data.

| Fixture | Email | Fictional password |
|---|---|---|
| Workspace owner | fixture.owner@example.test | Fictional-Ledger-M1-2026! |
| Operational admin | fixture.ops@example.test | Fictional-Operations-M1-2026! |

Select **June 2026** in the seeded owner's Overview. The expected net balance is ₹46,500 and the expected net flow is ₹24,500. Set `EXPENSEER_LOCAL_TEST=0` and restart the app to disable synthetic code issuance and consumption.

## Checks

Run these database-free commands sequentially. The routing regression uses an ephemeral loopback HTTP listener within the test runner.

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run build
```

Run `npm.cmd run test:db` separately against the verified `expenseer_test` database when qualifying changes in CI. The integration suite applies migrations there, opens ephemeral loopback API listeners, and uses synthetic rows. The green M1 browser run covered desktop and mobile workflows, private-response and export authorization, retry after a lost posting response, and persistence after restarting the app. Rerun those checks for an updated candidate.
