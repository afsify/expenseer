CREATE TABLE labels (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40 AND name = btrim(name)),
  PRIMARY KEY (workspace_id, id)
);
CREATE UNIQUE INDEX labels_workspace_name ON labels(workspace_id, lower(name));

CREATE TABLE transaction_labels (
  workspace_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  label_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, transaction_id, label_id),
  FOREIGN KEY (workspace_id, transaction_id) REFERENCES transactions(workspace_id, id),
  FOREIGN KEY (workspace_id, label_id) REFERENCES labels(workspace_id, id)
);
