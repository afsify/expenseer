CREATE TABLE savings_goals (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  target_paise bigint NOT NULL CHECK (target_paise BETWEEN 1 AND 9000000000000000),
  saved_paise bigint NOT NULL CHECK (saved_paise BETWEEN 0 AND 9000000000000000),
  target_date date CHECK (target_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31'),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id)
);
