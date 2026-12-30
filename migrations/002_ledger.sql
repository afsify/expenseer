CREATE TABLE accounts (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('cash', 'savings', 'current', 'credit_card')),
  currency char(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  opening_paise bigint NOT NULL CHECK (opening_paise BETWEEN -9000000000000000 AND 9000000000000000),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, currency)
);
CREATE UNIQUE INDEX accounts_name ON accounts(workspace_id, lower(name));

CREATE TABLE categories (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, kind)
);
CREATE UNIQUE INDEX categories_name ON categories(workspace_id, kind, lower(name));

CREATE TABLE transactions (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('income', 'expense', 'transfer')),
  account_id uuid NOT NULL,
  destination_id uuid,
  category_id uuid,
  currency char(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  occurred_at timestamptz(3) NOT NULL,
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  voided_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, account_id, currency) REFERENCES accounts(workspace_id, id, currency),
  FOREIGN KEY (workspace_id, destination_id, currency) REFERENCES accounts(workspace_id, id, currency),
  FOREIGN KEY (workspace_id, category_id, kind) REFERENCES categories(workspace_id, id, kind),
  CHECK (
    (kind = 'transfer' AND destination_id IS NOT NULL AND destination_id <> account_id AND category_id IS NULL)
    OR (kind IN ('income', 'expense') AND destination_id IS NULL AND category_id IS NOT NULL)
  )
);
CREATE INDEX transactions_history ON transactions(workspace_id, occurred_at DESC, id DESC);
CREATE INDEX transactions_account ON transactions(workspace_id, account_id);
CREATE INDEX transactions_destination ON transactions(workspace_id, destination_id) WHERE destination_id IS NOT NULL;

-- Ledger entries are a read-only projection. One event changes every leg together.
CREATE VIEW ledger_entries AS
  SELECT workspace_id, id AS transaction_id, account_id,
    CASE WHEN kind = 'income' THEN amount_paise ELSE -amount_paise END AS signed_paise
  FROM transactions WHERE voided_at IS NULL
  UNION ALL
  SELECT workspace_id, id, destination_id, amount_paise
  FROM transactions WHERE kind = 'transfer' AND voided_at IS NULL;

CREATE TABLE idempotency_keys (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  operation text NOT NULL,
  key uuid NOT NULL,
  request_hash char(64) NOT NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, operation, key),
  FOREIGN KEY (workspace_id, user_id) REFERENCES memberships(workspace_id, user_id)
);