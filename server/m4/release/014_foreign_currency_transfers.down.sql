-- Prospective 014 rollback; explicit transaction, no destructive migration.
LOCK TABLE public.foreign_currency_transfer_release_permits,public.foreign_currency_transfer_records IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.foreign_currency_transfer_records)
      OR EXISTS (SELECT 1 FROM public.foreign_currency_transfer_release_permits) THEN
    RAISE EXCEPTION 'Foreign transfer rollback requires empty records and permit tables' USING ERRCODE='23514';
  END IF;
END;
$$;
DROP VIEW public.foreign_currency_transfer_legs;
DROP TABLE public.foreign_currency_transfer_records;
DROP TABLE public.foreign_currency_transfer_release_permits;
DROP FUNCTION public.reject_foreign_currency_transfer_mutation();
