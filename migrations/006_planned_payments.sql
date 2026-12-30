CREATE TABLE planned_payments (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  due_date date NOT NULL CHECK (due_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31'),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'completed', 'cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id)
);
