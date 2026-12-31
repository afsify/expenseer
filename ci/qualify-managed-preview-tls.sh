#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
[[ ${CI:-} == true && ${GITHUB_ACTIONS:-} == true && $(id -u) != 0 ]]
test "$(node --version)" = v22.23.5
test "${EXPENSEER_PG_BIN:?}" = "${EXPENSEER_PG_BUILD_ROOT:?}/install/bin"
bin=$EXPENSEER_PG_BIN
test "$("$bin/postgres" --version)" = 'postgres (PostgreSQL) 17.12'
test ! -e .env && test ! -L .env
for port in 4174 55434 55435; do test -z "$(ss -H -ltn "sport = :$port")"; done
for name in pg-preview.example.test wrong-preview.example.test; do
  if getent hosts "$name" >/dev/null; then exit 1; fi
done

work=$(mktemp -d "${RUNNER_TEMP:?}/expenseer-managed-tls.XXXXXXXX")
marker="expenseer-managed-tls-$(openssl rand -hex 12)"
hosts_added=0
app_pid=''
stage=fixture
stop_app() {
  if [[ -n "$app_pid" ]]; then
    kill -TERM "$app_pid" 2>/dev/null || true
    for attempt in {1..20}; do
      kill -0 "$app_pid" 2>/dev/null || break
      sleep 0.2
    done
    kill -KILL "$app_pid" 2>/dev/null || true
    wait "$app_pid" || true
    app_pid=''
  fi
}
cleanup() {
  rc=$?
  trap - EXIT
  set +e
  stop_app
  for name in tls plain; do
    if [[ -f "$work/$name/postmaster.pid" ]]; then
      "$bin/pg_ctl" -D "$work/$name" -w -t 15 -m fast stop >/dev/null 2>&1 || rc=1
    fi
  done
  if (( hosts_added )); then sudo sed -i "/# $marker\$/d" /etc/hosts || rc=1; fi
  if [[ "$work" == "$RUNNER_TEMP"/expenseer-managed-tls.* && -d "$work" && ! -L "$work" && ! -f "$work/tls/postmaster.pid" && ! -f "$work/plain/postmaster.pid" ]]; then
    rm -rf -- "$work" || rc=1
  else
    rc=1
  fi
  if (( rc )); then printf 'Managed PostgreSQL qualification failed at %s or cleanup.\n' "$stage"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
hosts_added=1
printf '127.0.0.1 pg-preview.example.test wrong-preview.example.test # %s\n' "$marker" | sudo tee -a /etc/hosts >/dev/null

secret() { openssl rand -hex 32; }
bootstrap=$(secret)
runtime=$(secret)
ingress=$(secret)
printf '%s\n' "$bootstrap" > "$work/bootstrap"
for name in tls plain; do
  "$bin/initdb" -D "$work/$name" -U expenseer_ci_bootstrap --pwfile="$work/bootstrap" --auth=scram-sha-256 --encoding=UTF8 --locale=C >"$work/$name-init.log" 2>&1
done
rm -- "$work/bootstrap"
new_ca() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=Expenseer synthetic $1 CA" -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout "$work/$1.key" -out "$work/$1.pem" 2>>"$work/openssl.log"
}
new_ca trusted
new_ca unrelated
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=pg-preview.example.test' -keyout "$work/tls/server.key" -out "$work/server.csr" 2>>"$work/openssl.log"
printf '%s\n' 'subjectAltName=DNS:pg-preview.example.test' 'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' > "$work/leaf.ext"
openssl x509 -req -in "$work/server.csr" -CA "$work/trusted.pem" -CAkey "$work/trusted.key" -CAcreateserial -days 1 -extfile "$work/leaf.ext" -out "$work/tls/server.crt" 2>>"$work/openssl.log"
"$bin/pg_ctl" -D "$work/tls" -l "$work/tls.log" -w -t 15 -o "-h 127.0.0.1 -p 55434 -c unix_socket_directories='' -c ssl=on" start >/dev/null
"$bin/pg_ctl" -D "$work/plain" -l "$work/plain.log" -w -t 15 -o "-h 127.0.0.1 -p 55435 -c unix_socket_directories='' -c ssl=off" start >/dev/null

admin() {
  PGSSLMODE=verify-full PGSSLROOTCERT="$work/trusted.pem" PGPASSWORD="$bootstrap" "$bin/psql" -Xq -v ON_ERROR_STOP=1 -h pg-preview.example.test -p 55434 -U expenseer_ci_bootstrap "$@" >>"$work/provision.log" 2>&1
}
stage=provision
admin -d postgres <<SQL
CREATE ROLE expenseer_preview_owner NOLOGIN;
CREATE ROLE expenseer_preview_runtime LOGIN PASSWORD '$runtime';
CREATE ROLE expenseer_ci_negative NOLOGIN;
CREATE DATABASE expenseer_preview OWNER expenseer_preview_owner;
REVOKE ALL ON DATABASE expenseer_preview FROM PUBLIC;
GRANT CONNECT ON DATABASE expenseer_preview TO expenseer_preview_runtime;
SQL
admin -d expenseer_preview <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO expenseer_preview_runtime;
SQL
# Use the application's migration runner as the schema owner.
EXPENSEER_CI_BOOTSTRAP="$bootstrap" EXPENSEER_CI_CA_FILE="$work/trusted.pem" node --input-type=module >"$work/migration.log" 2>&1 <<'JS'
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { migrate } from './server/migrate.ts';
const pool = new pg.Pool({
  host: 'pg-preview.example.test', port: 55434, database: 'expenseer_preview',
  user: 'expenseer_ci_bootstrap', password: process.env.EXPENSEER_CI_BOOTSTRAP,
  options: '-c role=expenseer_preview_owner',
  ssl: { ca: await readFile(process.env.EXPENSEER_CI_CA_FILE, 'utf8'), rejectUnauthorized: true },
});
try { await migrate(pool); } finally { await pool.end(); }
JS
admin -d expenseer_preview -c 'GRANT SELECT ON expenseer_migrations TO expenseer_preview_runtime'

unset DATABASE_URL TEST_DATABASE_URL EXPENSEER_PREVIEW_DATABASE_URL NODE_TLS_REJECT_UNAUTHORIZED PGREPLICATION PGBINARY
export HOST=127.0.0.1 PORT=4174 EXPENSEER_MODE=hosted-preview-managed EXPENSEER_LOCAL_TEST=0
export EXPENSEER_PREVIEW_ORIGIN=https://expenseer-preview.example.test
export EXPENSEER_PREVIEW_INGRESS_TOKEN="$ingress"
export EXPENSEER_PREVIEW_PG_HOST=pg-preview.example.test EXPENSEER_PREVIEW_PG_PORT=55434
export EXPENSEER_PREVIEW_PG_DATABASE=expenseer_preview EXPENSEER_PREVIEW_PG_USER=expenseer_preview_runtime
export EXPENSEER_PREVIEW_PG_PASSWORD="$runtime" EXPENSEER_PREVIEW_PG_CA_PEM="$(cat "$work/trusted.pem")"
export EXPENSEER_CI_OTHER_CA_PEM="$(cat "$work/unrelated.pem")" EXPENSEER_CI_PLAINTEXT_PORT=55435
stage=transport
if ! node --experimental-test-isolation=none --test tests/managed-preview-tls.test.ts >"$work/test.log" 2>&1; then
  grep -E '^# (tests|pass|fail|cancelled|skipped) [0-9]+$' "$work/test.log" || true
  exit 1
fi
for count in 'tests 3' 'pass 3' 'fail 0' 'cancelled 0' 'skipped 0'; do grep -Fxq "# $count" "$work/test.log"; done

stage=startup
printf 'header = "Host: expenseer-preview.example.test"\nheader = "X-Forwarded-Proto: https"\nheader = "X-Expenseer-Ingress: %s"\n' "$ingress" > "$work/ingress.curl"
start_app() {
  node --experimental-strip-types server/start.ts >"$work/app.log" 2>&1 &
  app_pid=$!
}
start_app
ready=0
for attempt in {1..30}; do
  kill -0 "$app_pid"
  if curl --noproxy '*' --config "$work/ingress.curl" --fail --silent --max-time 2 --output /dev/null http://127.0.0.1:4174/api/v1/health; then ready=1; break; fi
  sleep 0.2
done
test "$ready" = 1
test "$(curl --noproxy '*' --silent --max-time 2 --output /dev/null --write-out '%{http_code}' -H 'Host: expenseer-preview.example.test' -H 'X-Forwarded-Proto: https' http://127.0.0.1:4174/api/v1/health)" = 403
stop_app

expect_denied() {
  test -z "$(ss -H -ltn 'sport = :4174')"
  start_app
  for attempt in {1..50}; do
    test -z "$(ss -H -ltn 'sport = :4174')"
    if ! kill -0 "$app_pid" 2>/dev/null; then
      rc=0
      wait "$app_pid" || rc=$?
      app_pid=''
      test "$rc" = 1
      grep -Fq 'Hosted preview could not verify its dedicated database and restricted role.' "$work/app.log"
      return
    fi
    sleep 0.1
  done
  return 1
}
stage=role-membership
admin -d expenseer_preview -c 'GRANT expenseer_ci_negative TO expenseer_preview_runtime'
expect_denied
admin -d expenseer_preview -c 'REVOKE expenseer_ci_negative FROM expenseer_preview_runtime'
stage=schema-privilege
admin -d expenseer_preview -c 'GRANT CREATE ON SCHEMA public TO expenseer_preview_runtime'
expect_denied
admin -d expenseer_preview -c 'REVOKE CREATE ON SCHEMA public FROM expenseer_preview_runtime'
stage=database-privilege
admin -d expenseer_preview -c 'GRANT CREATE ON DATABASE expenseer_preview TO expenseer_preview_runtime'
expect_denied
printf '%s\n' 'PASS managed PostgreSQL TLS tests (3), restricted startup, and direct ingress-token boundary'
admin -d expenseer_preview -c 'REVOKE CREATE ON DATABASE expenseer_preview FROM expenseer_preview_runtime'

stage=gateway-fixture
for port in 4175 4176; do test -z "$(ss -H -ltn "sport = :$port")"; done
admin -d expenseer_preview <<'SQL'
GRANT SELECT ON users, sessions, memberships, workspaces, subscriptions, operational_admins,
  accounts, ledger_entries, transactions TO expenseer_preview_runtime;
GRANT UPDATE (verified_at) ON users TO expenseer_preview_runtime;
GRANT INSERT, DELETE ON sessions TO expenseer_preview_runtime;
GRANT UPDATE (show_archived_accounts) ON memberships TO expenseer_preview_runtime;
SQL
export EXPENSEER_CI_OWNER_ONE=first-gateway-owner@example.test EXPENSEER_CI_OWNER_TWO=second-gateway-owner@example.test
export EXPENSEER_CI_PASSWORD_ONE="$(secret)" EXPENSEER_CI_PASSWORD_TWO="$(secret)"
export EXPENSEER_CI_EDGE_KEY="$work/edge.key" EXPENSEER_CI_EDGE_CERT="$work/edge.crt" EXPENSEER_CI_EDGE_CA="$work/trusted.pem"
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=expenseer-preview.example.test' -keyout "$work/edge.key" -out "$work/edge.csr" >>"$work/openssl.log" 2>&1
printf '%s\n' 'subjectAltName=DNS:expenseer-preview.example.test' 'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' > "$work/edge.ext"
openssl x509 -req -in "$work/edge.csr" -CA "$work/trusted.pem" -CAkey "$work/trusted.key" -CAserial "$work/trusted.srl" -days 1 -extfile "$work/edge.ext" -out "$work/edge.crt" >>"$work/openssl.log" 2>&1
EXPENSEER_CI_BOOTSTRAP="$bootstrap" node --input-type=module >"$work/account-id" 2>"$work/gateway-provision.log" <<'JS'
import pg from 'pg';
import { consumeToken, register } from './server/auth.ts';
import { inTransaction } from './server/db.ts';
import { createAccount } from './server/model.ts';
const env = process.env;
const pool = new pg.Pool({
  host: env.EXPENSEER_PREVIEW_PG_HOST, port: 55434, database: 'expenseer_preview',
  user: 'expenseer_ci_bootstrap', password: env.EXPENSEER_CI_BOOTSTRAP,
  ssl: { ca: env.EXPENSEER_PREVIEW_PG_CA_PEM, rejectUnauthorized: true },
});
try {
  for (const suffix of ['ONE', 'TWO']) {
    const email = env['EXPENSEER_CI_OWNER_' + suffix];
    const password = env['EXPENSEER_CI_PASSWORD_' + suffix];
    const issued = await register(pool, { email, password, name: 'Fictional gateway owner' }, true);
    if (!issued.localToken) throw new Error('Synthetic verification unavailable.');
    await consumeToken(pool, 'verify', issued.localToken);
  }
  const { rows: [owner] } = await pool.query(
    'SELECT m.workspace_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1',
    [env.EXPENSEER_CI_OWNER_ONE]);
  const account = await inTransaction(pool, client =>
    createAccount(client, owner.workspace_id, { name: 'Fictional gateway cash', kind: 'cash', opening: '0' }));
  process.stdout.write(account.id);
} finally { await pool.end(); }
JS
export EXPENSEER_CI_ACCOUNT_ONE="$(cat "$work/account-id")"
[[ "$EXPENSEER_CI_ACCOUNT_ONE" =~ ^[a-f0-9-]{36}$ ]]
unset EXPENSEER_PREVIEW_INGRESS_TOKEN
stage=gateway-launcher
if ! timeout --signal=TERM --kill-after=10s 75s node --experimental-test-isolation=none --test tests/gateway-launcher-ci.test.ts >"$work/gateway-test.log" 2>&1; then
  grep -E '^# (tests|pass|fail|cancelled|skipped) [0-9]+$' "$work/gateway-test.log" || true
  exit 1
fi
for count in 'tests 1' 'pass 1' 'fail 0' 'cancelled 0' 'skipped 0'; do grep -Fxq "# $count" "$work/gateway-test.log"; done
for port in 4175 4176; do test -z "$(ss -H -ltn "sport = :$port")"; done
printf '%s\n' 'PASS same-instance gateway launcher, synthetic HTTPS edge, tenant boundary and restart'

stage=managed-provision-fixture
# The plaintext negative-control cluster is disposable and no longer needed.
"$bin/pg_ctl" -D "$work/plain" -w -t 15 -m fast stop >/dev/null
cp -- "$work/tls/server.crt" "$work/plain/server.crt"
cp -- "$work/tls/server.key" "$work/plain/server.key"
chmod 600 "$work/plain/server.key"
"$bin/pg_ctl" -D "$work/plain" -l "$work/provision-cluster.log" -w -t 15 -o "-h 127.0.0.1 -p 55435 -c unix_socket_directories='' -c ssl=on" start >/dev/null
owner_password=$(secret)
reviewer_runtime=$(secret)
admin_provision() {
  PGSSLMODE=verify-full PGSSLROOTCERT="$work/trusted.pem" PGPASSWORD="$bootstrap" "$bin/psql" -XqAt -v ON_ERROR_STOP=1 -h pg-preview.example.test -p 55435 -U expenseer_ci_bootstrap "$@" 2>>"$work/provision-admin.log"
}
admin_provision -d postgres <<SQL
CREATE ROLE expenseer_preview_owner LOGIN PASSWORD '$owner_password';
CREATE ROLE expenseer_preview_runtime LOGIN PASSWORD '$reviewer_runtime';
CREATE DATABASE expenseer_preview OWNER expenseer_preview_owner;
REVOKE ALL ON DATABASE expenseer_preview FROM PUBLIC;
SQL
admin_provision -d expenseer_preview -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'

export EXPENSEER_CI_OWNER_ONE=expenseer-reviewer-1@example.test EXPENSEER_CI_OWNER_TWO=expenseer-reviewer-2@example.test
export EXPENSEER_CI_PASSWORD_ONE="$(secret)" EXPENSEER_CI_PASSWORD_TWO="$(secret)"
export EXPENSEER_PREVIEW_PG_PORT=55435
provision() (
  unset EXPENSEER_PREVIEW_PG_PASSWORD
  export EXPENSEER_PROVISION_PREVIEW=fictional-only EXPENSEER_PREVIEW_PG_USER=expenseer_preview_owner
  export EXPENSEER_PREVIEW_OWNER_PASSWORD="$owner_password"
  export EXPENSEER_PREVIEW_REVIEWER_ONE_PASSWORD="$1" EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD="$EXPENSEER_CI_PASSWORD_TWO"
  node --experimental-strip-types server/provision-managed-preview.ts >"$work/provision-cli.log" 2>&1
)
expect_provision_hold() {
  local code=0
  provision "$1" || code=$?
  test "$code" = 1
  grep -Fxq 'Managed preview provisioning held. Verify the dedicated database, role grants and synthetic fixture inputs.' "$work/provision-cli.log"
}
stage=managed-provision-tls-negatives
EXPENSEER_PREVIEW_PG_HOST=wrong-preview.example.test expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
EXPENSEER_PREVIEW_PG_CA_PEM="$EXPENSEER_CI_OTHER_CA_PEM" expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
test "$(admin_provision -d expenseer_preview -c "SELECT to_regclass('public.users') IS NULL")" = t

stage=managed-provision-first-and-repeat
provision "$EXPENSEER_CI_PASSWORD_ONE"
fixture_ids() {
  admin_provision -d expenseer_preview -c "SELECT string_agg(u.id::text || ':' || m.workspace_id::text, ',' ORDER BY u.email) FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.verified_at IS NOT NULL AND m.role = 'owner'"
}
initial=$(fixture_ids)
[[ "$initial" =~ ^[a-f0-9-]{36}:[a-f0-9-]{36},[a-f0-9-]{36}:[a-f0-9-]{36}$ ]]
test "$(admin_provision -d expenseer_preview -c 'SELECT count(DISTINCT workspace_id) FROM memberships')" = 2
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$initial"
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM expenseer_migrations')" = 12

stage=managed-provision-recovery
# Simulate an interrupted verification on the runner's second fictional user.
admin_provision -d expenseer_preview -c "UPDATE users SET verified_at = NULL WHERE email = 'expenseer-reviewer-2@example.test'"
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$initial"
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM local_auth_tokens')" = 0

stage=managed-provision-foreign-inputs
expect_provision_hold "$(secret)"
test "$(fixture_ids)" = "$initial"
admin_provision -d expenseer_preview -c "INSERT INTO users (id, email, name, password_hash) VALUES ('aaaaaaaa-0000-4000-8000-000000000099', 'foreign-fixture@example.test', 'Fictional foreign user', 'invalid fixture hash')"
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c "DELETE FROM users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000099' AND email = 'foreign-fixture@example.test'"
admin_provision -d postgres -c 'ALTER ROLE expenseer_preview_runtime CREATEDB'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d postgres -c 'ALTER ROLE expenseer_preview_runtime NOCREATEDB'
test "$(fixture_ids)" = "$initial"

stage=managed-provision-dormant-denials
admin_provision -d expenseer_preview -c 'GRANT SELECT ON reporting_exclusion_events TO expenseer_preview_runtime'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'REVOKE SELECT ON reporting_exclusion_events FROM expenseer_preview_runtime'
admin_provision -d expenseer_preview -c 'GRANT INSERT ON monthly_budgets TO expenseer_preview_runtime'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'REVOKE INSERT ON monthly_budgets FROM expenseer_preview_runtime'
admin_provision -d expenseer_preview -c 'GRANT SELECT (name) ON labels TO PUBLIC'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'REVOKE SELECT (name) ON labels FROM PUBLIC'
admin_provision -d expenseer_preview -c 'ALTER DEFAULT PRIVILEGES FOR ROLE expenseer_preview_owner IN SCHEMA public GRANT SELECT ON TABLES TO expenseer_preview_runtime'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'ALTER DEFAULT PRIVILEGES FOR ROLE expenseer_preview_owner IN SCHEMA public REVOKE SELECT ON TABLES FROM expenseer_preview_runtime'
admin_provision -d expenseer_preview -c "INSERT INTO labels (workspace_id,id,name) SELECT workspace_id,'aaaaaaaa-0000-4000-8000-000000000098','Fictional dormant row' FROM memberships ORDER BY workspace_id LIMIT 1"
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
test "$(admin_provision -d expenseer_preview -c "SELECT count(*) FROM labels WHERE id = 'aaaaaaaa-0000-4000-8000-000000000098'")" = 1
admin_provision -d expenseer_preview -c "DELETE FROM labels WHERE id = 'aaaaaaaa-0000-4000-8000-000000000098'"
admin_provision -d expenseer_preview -c 'CREATE TABLE public.unexpected_fixture (id int)'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'DROP TABLE public.unexpected_fixture'
test "$(fixture_ids)" = "$initial"

stage=managed-provision-real-m1-upgrade
create_preview_prefix() {
admin_provision -d postgres -c 'DROP DATABASE expenseer_preview'
admin_provision -d postgres -c 'CREATE DATABASE expenseer_preview OWNER expenseer_preview_owner'
admin_provision -d postgres -c 'REVOKE ALL ON DATABASE expenseer_preview FROM PUBLIC'
admin_provision -d expenseer_preview -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'
(
  unset EXPENSEER_PREVIEW_PG_PASSWORD
  export EXPENSEER_PROVISION_PREVIEW=fictional-only EXPENSEER_PREVIEW_PG_USER=expenseer_preview_owner
  export EXPENSEER_PREVIEW_OWNER_PASSWORD="$owner_password"
  export EXPENSEER_PREVIEW_REVIEWER_ONE_PASSWORD="$EXPENSEER_CI_PASSWORD_ONE" EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD="$EXPENSEER_CI_PASSWORD_TWO"
  EXPENSEER_CI_PREVIEW_PREFIX="$1" node --input-type=module >"$work/m1-upgrade-fixture.log" 2>&1 <<'JS'
import { readFile } from 'node:fs/promises';
import { loadManagedPreviewOwner } from './server/config.ts';
import { database, inTransaction } from './server/db.ts';
import { register, consumeToken } from './server/auth.ts';
import { fictionalReviewers } from './server/provision-managed-preview.ts';
import { sha256 } from './server/security.ts';
import { migrationNames } from './server/migration-readiness.ts';
const pool = database(loadManagedPreviewOwner(process.env));
try {
  await inTransaction(pool, async client => {
    await client.query('CREATE TABLE expenseer_migrations (name text PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of (await migrationNames()).slice(0, Number(process.env.EXPENSEER_CI_PREVIEW_PREFIX))) {
      const sql = (await readFile('migrations/' + name, 'utf8')).replaceAll('\r\n', '\n');
      await client.query(sql);
      await client.query('INSERT INTO expenseer_migrations (name, checksum) VALUES ($1, $2)', [name, sha256(sql)]);
    }
  });
  for (const reviewer of fictionalReviewers(process.env)) {
    const issued = await register(pool, reviewer, true);
    if (!issued.localToken) throw new Error('Missing fictional fixture code.');
    await consumeToken(pool, 'verify', issued.localToken);
  }
} finally {
  await pool.end();
}
JS
)
}
create_preview_prefix 2
upgrade_ids=$(fixture_ids)
[[ "$upgrade_ids" =~ ^[a-f0-9-]{36}:[a-f0-9-]{36},[a-f0-9-]{36}:[a-f0-9-]{36}$ ]]
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM expenseer_migrations')" = 2
checksum=$(admin_provision -d expenseer_preview -c "SELECT checksum FROM expenseer_migrations WHERE name = '002_ledger.sql'")
[[ "$checksum" =~ ^[a-f0-9]{64}$ ]]
admin_provision -d expenseer_preview -c "UPDATE expenseer_migrations SET checksum = repeat('0',64) WHERE name = '002_ledger.sql'"
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
test "$(admin_provision -d expenseer_preview -c "SELECT to_regclass('public.labels') IS NULL")" = t
admin_provision -d expenseer_preview -c "UPDATE expenseer_migrations SET checksum = '$checksum' WHERE name = '002_ledger.sql'"
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$upgrade_ids"
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM expenseer_migrations')" = 12
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$upgrade_ids"

stage=managed-split-011-upgrade
create_preview_prefix 11
split_upgrade_ids=$(fixture_ids)
[[ "$split_upgrade_ids" =~ ^[a-f0-9-]{36}:[a-f0-9-]{36},[a-f0-9-]{36}:[a-f0-9-]{36}$ ]]
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM expenseer_migrations')" = 11
test "$(admin_provision -d expenseer_preview -c "SELECT to_regclass('public.expense_category_splits') IS NULL")" = t
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(admin_provision -d expenseer_preview -c 'SELECT count(*) FROM expenseer_migrations')" = 12
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$split_upgrade_ids"

stage=managed-split-privilege-negatives
admin_provision -d expenseer_preview -c 'GRANT SELECT (workspace_id) ON expense_category_splits TO expenseer_preview_runtime WITH GRANT OPTION'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'REVOKE SELECT (workspace_id) ON expense_category_splits FROM expenseer_preview_runtime'
admin_provision -d expenseer_preview -c 'GRANT EXECUTE ON FUNCTION public.guard_expense_category_allocation() TO PUBLIC'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'REVOKE EXECUTE ON FUNCTION public.guard_expense_category_allocation() FROM PUBLIC'
admin_provision -d expenseer_preview -c 'ALTER TABLE public.expense_category_allocations DISABLE TRIGGER expense_category_allocation_guard'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'ALTER TABLE public.expense_category_allocations ENABLE TRIGGER expense_category_allocation_guard'
admin_provision -d expenseer_preview -c 'ALTER TABLE public.expense_category_split_events RENAME TO unexpected_split_events'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'ALTER TABLE public.unexpected_split_events RENAME TO expense_category_split_events'
# Bootstrap-only corruption fixture in the disposable cluster. Keep application constraints intact.
admin_provision -d expenseer_preview -c "BEGIN; SET LOCAL session_replication_role = replica;
  INSERT INTO public.expense_category_split_events (workspace_id, transaction_id, transaction_version, actor_id, allocations)
  VALUES ('aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 2,
          'aaaaaaaa-0000-4000-8000-000000000003', '[]'); COMMIT;"
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c "DELETE FROM public.expense_category_split_events
  WHERE workspace_id = 'aaaaaaaa-0000-4000-8000-000000000001' AND transaction_id = 'aaaaaaaa-0000-4000-8000-000000000002';"
admin_provision -d expenseer_preview -c 'ALTER DEFAULT PRIVILEGES FOR ROLE expenseer_preview_owner GRANT EXECUTE ON FUNCTIONS TO expenseer_preview_runtime'
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c 'ALTER DEFAULT PRIVILEGES FOR ROLE expenseer_preview_owner REVOKE EXECUTE ON FUNCTIONS FROM expenseer_preview_runtime'
split_checksum=$(admin_provision -d expenseer_preview -c "SELECT checksum FROM expenseer_migrations WHERE name = '012_expense_category_splits.sql'")
[[ "$split_checksum" =~ ^[a-f0-9]{64}$ ]]
admin_provision -d expenseer_preview -c "UPDATE expenseer_migrations SET checksum = repeat('0',64) WHERE name = '012_expense_category_splits.sql'"
expect_provision_hold "$EXPENSEER_CI_PASSWORD_ONE"
admin_provision -d expenseer_preview -c "UPDATE expenseer_migrations SET checksum = '$split_checksum' WHERE name = '012_expense_category_splits.sql'"
provision "$EXPENSEER_CI_PASSWORD_ONE"
test "$(fixture_ids)" = "$split_upgrade_ids"

stage=managed-runtime-privilege-negatives
runtime_sql() {
  PGSSLMODE=verify-full PGSSLROOTCERT="$work/trusted.pem" PGPASSWORD="$reviewer_runtime" "$bin/psql" -XqAt -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -h pg-preview.example.test -p 55435 -U expenseer_preview_runtime -d expenseer_preview "$@"
}
for sql in 'CREATE TABLE public.must_fail (id integer)' 'SELECT token_hash FROM local_auth_tokens' "UPDATE users SET password_hash = 'no' WHERE false"; do
  if runtime_sql -c "$sql" >"$work/runtime-denial.log" 2>&1; then exit 1; fi
  grep -Fq '42501' "$work/runtime-denial.log"
done
test "$(runtime_sql -c 'SELECT count(*) FROM expenseer_migrations')" = 12
for routine in guard_expense_category_allocation check_expense_category_split_total deny_expense_split_truncate; do
  test "$(runtime_sql -c "SELECT has_function_privilege('public.$routine()', 'EXECUTE')")" = f
done
for table in labels transaction_labels monthly_budgets savings_goals planned_payments recurring_reminders transaction_templates saved_history_filters category_rules reporting_exclusion_events expense_category_splits expense_category_allocations expense_category_split_events; do
  if runtime_sql -c "SELECT * FROM public.$table LIMIT 0" >"$work/runtime-denial.log" 2>&1; then exit 1; fi
  grep -Fq '42501' "$work/runtime-denial.log"
done
export EXPENSEER_M2_CSV_IMPORT=1 EXPENSEER_M2_CATEGORY_REPORTS=1 EXPENSEER_M2_RECONCILIATION=1 EXPENSEER_M2_PERSONAL_CSV=1 EXPENSEER_M2_LABELS=1
export EXPENSEER_M3_BUDGETS=1 EXPENSEER_M3_GOALS=1 EXPENSEER_M3_PLANNED_PAYMENTS=1 EXPENSEER_M3_RECURRING_REMINDERS=1
export EXPENSEER_M3_TRANSACTION_TEMPLATES=1 EXPENSEER_M3_EXPENSE_FORECAST=1 EXPENSEER_M3_SAVED_HISTORY_FILTERS=1 EXPENSEER_M3_CATEGORY_RULES=1 EXPENSEER_M3_BULK_EXPENSE_CATEGORY=1 EXPENSEER_M2_REPORTING_EXCLUSIONS=1
unset owner_password
export EXPENSEER_PREVIEW_PG_PASSWORD="$reviewer_runtime" EXPENSEER_CI_PROVISIONED=1
unset EXPENSEER_CI_ACCOUNT_ONE
stage=managed-provisioned-gateway
if ! timeout --signal=TERM --kill-after=10s 75s node --experimental-test-isolation=none --test tests/gateway-launcher-ci.test.ts >"$work/provisioned-gateway.log" 2>&1; then
  grep -E '^# (tests|pass|fail|cancelled|skipped) [0-9]+$' "$work/provisioned-gateway.log" || true
  exit 1
fi
for count in 'tests 1' 'pass 1' 'fail 0' 'cancelled 0' 'skipped 0'; do grep -Fxq "# $count" "$work/provisioned-gateway.log"; done
for port in 4175 4176; do test -z "$(ss -H -ltn "sport = :$port")"; done
printf '%s\n' 'PASS managed provisioner first run, repeat and verification recovery, denial cases, and authenticated ledger writes'
