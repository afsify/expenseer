CREATE TABLE transaction_templates (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  account_id uuid NOT NULL,
  account_version integer NOT NULL CHECK (account_version > 0),
  category_id uuid NOT NULL,
  category_version integer NOT NULL CHECK (category_version > 0),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 500),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, account_id) REFERENCES accounts(workspace_id, id),
  FOREIGN KEY (workspace_id, category_id, kind) REFERENCES categories(workspace_id, id, kind)
);
