CREATE TABLE reporting_exclusion_events (
  workspace_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  transaction_version integer NOT NULL CHECK (transaction_version > 1),
  actor_id uuid NOT NULL,
  excluded boolean NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, transaction_id, transaction_version),
  FOREIGN KEY (workspace_id, transaction_id) REFERENCES transactions(workspace_id, id),
  FOREIGN KEY (workspace_id, actor_id) REFERENCES memberships(workspace_id, user_id)
);
REVOKE ALL ON reporting_exclusion_events FROM PUBLIC;
