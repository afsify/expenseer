CREATE TABLE monthly_budgets (
  workspace_id uuid NOT NULL,
  category_id uuid NOT NULL,
  category_kind text NOT NULL DEFAULT 'expense' CHECK (category_kind = 'expense'),
  month text NOT NULL CHECK (month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$' AND length(month) = 7),
  limit_paise bigint NOT NULL CHECK (limit_paise BETWEEN 1 AND 9000000000000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (workspace_id, month, category_id),
  FOREIGN KEY (workspace_id, category_id, category_kind) REFERENCES categories(workspace_id, id, kind)
);
CREATE INDEX monthly_budget_expenses ON transactions(workspace_id, category_id, occurred_at)
  WHERE kind = 'expense' AND voided_at IS NULL;
