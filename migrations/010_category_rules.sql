CREATE TABLE category_rules (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  needle text NOT NULL CHECK (char_length(btrim(needle)) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('income', 'expense')),
  category_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, category_id, kind) REFERENCES categories(workspace_id, id, kind)
);
