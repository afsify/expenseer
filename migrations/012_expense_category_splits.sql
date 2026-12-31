-- Pin the original financial fields while an allocation set exists.
ALTER TABLE public.transactions ADD CONSTRAINT transactions_expense_split_source_key
  UNIQUE (workspace_id, id, kind, amount_paise, category_id);

CREATE TABLE public.expense_category_splits (
  workspace_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'expense' CHECK (kind = 'expense'),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  original_category_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, transaction_id),
  FOREIGN KEY (workspace_id, transaction_id, kind, amount_paise, original_category_id)
    REFERENCES public.transactions(workspace_id, id, kind, amount_paise, category_id)
);

CREATE TABLE public.expense_category_allocations (
  workspace_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  category_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'expense' CHECK (kind = 'expense'),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 9000000000000000),
  PRIMARY KEY (workspace_id, transaction_id, category_id),
  FOREIGN KEY (workspace_id, transaction_id) REFERENCES public.expense_category_splits(workspace_id, transaction_id),
  FOREIGN KEY (workspace_id, category_id, kind) REFERENCES public.categories(workspace_id, id, kind)
);

CREATE TABLE public.expense_category_split_events (
  workspace_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  transaction_version integer NOT NULL CHECK (transaction_version > 1),
  actor_id uuid NOT NULL,
  allocations jsonb NOT NULL CHECK (jsonb_typeof(allocations) = 'array'),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, transaction_id, transaction_version),
  FOREIGN KEY (workspace_id, actor_id) REFERENCES public.memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, transaction_id) REFERENCES public.transactions(workspace_id, id)
);

CREATE FUNCTION public.guard_expense_category_allocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  ws uuid;
  tx uuid;
  void_time timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    ws := OLD.workspace_id;
    tx := OLD.transaction_id;
  ELSE
    ws := NEW.workspace_id;
    tx := NEW.transaction_id;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.workspace_id, NEW.transaction_id, NEW.category_id)
      IS DISTINCT FROM (OLD.workspace_id, OLD.transaction_id, OLD.category_id) THEN
    RAISE EXCEPTION 'Allocation identity is immutable' USING ERRCODE = '23514';
  END IF;
  SELECT t.voided_at INTO void_time FROM public.transactions t
    WHERE t.workspace_id = ws AND t.id = tx FOR UPDATE;
  IF NOT FOUND OR void_time IS NOT NULL THEN
    RAISE EXCEPTION 'Allocations on unavailable or voided expenses are read-only' USING ERRCODE = '23514';
  END IF;
  -- Touch the header so concurrent direct allocation writers serialize, including at repeatable read.
  UPDATE public.expense_category_splits s SET amount_paise = s.amount_paise
    WHERE s.workspace_id = ws AND s.transaction_id = tx;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense split header is missing' USING ERRCODE = '23503';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM 1 FROM public.categories c
      WHERE c.workspace_id = ws AND c.id = NEW.category_id AND c.kind = 'expense' AND c.archived_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Allocation category must be an active expense category' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER expense_category_allocation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.expense_category_allocations
FOR EACH ROW EXECUTE FUNCTION public.guard_expense_category_allocation();

CREATE FUNCTION public.check_expense_category_split_total() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  ws uuid;
  tx uuid;
  expected bigint;
  entries bigint;
  allocated numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    ws := OLD.workspace_id;
    tx := OLD.transaction_id;
  ELSE
    ws := NEW.workspace_id;
    tx := NEW.transaction_id;
  END IF;
  SELECT s.amount_paise INTO expected FROM public.expense_category_splits s
    WHERE s.workspace_id = ws AND s.transaction_id = tx;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT count(*), coalesce(sum(a.amount_paise), 0) INTO entries, allocated
    FROM public.expense_category_allocations a WHERE a.workspace_id = ws AND a.transaction_id = tx;
  IF entries NOT BETWEEN 2 AND 8 OR allocated <> expected THEN
    RAISE EXCEPTION 'Expense category allocations must balance exactly' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER expense_category_split_total_header
AFTER INSERT OR UPDATE ON public.expense_category_splits DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.check_expense_category_split_total();
CREATE CONSTRAINT TRIGGER expense_category_split_total_allocations
AFTER INSERT OR UPDATE OR DELETE ON public.expense_category_allocations DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.check_expense_category_split_total();

CREATE FUNCTION public.deny_expense_split_truncate() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Expense allocation and audit tables cannot be truncated' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER expense_category_allocation_no_truncate BEFORE TRUNCATE ON public.expense_category_allocations
FOR EACH STATEMENT EXECUTE FUNCTION public.deny_expense_split_truncate();
CREATE TRIGGER expense_category_split_no_truncate BEFORE TRUNCATE ON public.expense_category_splits
FOR EACH STATEMENT EXECUTE FUNCTION public.deny_expense_split_truncate();
CREATE TRIGGER expense_category_split_events_no_truncate BEFORE TRUNCATE ON public.expense_category_split_events
FOR EACH STATEMENT EXECUTE FUNCTION public.deny_expense_split_truncate();

REVOKE ALL ON public.expense_category_splits, public.expense_category_allocations,
  public.expense_category_split_events FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_expense_category_allocation(), public.check_expense_category_split_total(),
  public.deny_expense_split_truncate() FROM PUBLIC;
