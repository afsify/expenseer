-- PROSPECTIVE rollback; run in one explicit transaction. NO CASCADE.
-- Nonempty accounts or release permits are a hard blocker, never delete personal records.
LOCK TABLE public.foreign_currency_release_permits, public.foreign_currency_accounts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.foreign_currency_accounts)
      OR EXISTS (SELECT 1 FROM public.foreign_currency_release_permits) THEN
    RAISE EXCEPTION 'Foreign currency rollback requires empty account and release permit tables' USING ERRCODE = '23514';
  END IF;
END;
$$;
DROP TABLE public.foreign_currency_accounts;
DROP TABLE public.foreign_currency_release_permits;
DROP TABLE public.foreign_currency_units;
