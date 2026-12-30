CREATE TABLE recurring_reminders (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  anchor_day smallint NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
  next_due_date date NOT NULL CHECK (next_due_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31'),
  last_completed_due_date date CHECK (last_completed_due_date >= DATE '2000-01-01' AND last_completed_due_date < next_due_date),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id)
);
