import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../shared/contracts.ts';
import { createPostingAttempts, PostingRejected } from './posting-attempts.ts';
import { createSplitAttempts, SplitRejected } from './m3/split-mutation-attempts.ts';

export class RequestFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Options = { method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: unknown; csrf?: string; key?: string; signal?: AbortSignal; expectedStatus?: number };

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.method) headers.set('Content-Type', 'application/json');
  if (options.csrf) headers.set('X-CSRF-Token', options.csrf);
  if (options.key) headers.set('Idempotency-Key', options.key);
  const response = await fetch('/api/v1' + path, {
    headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    method: options.method, signal: options.signal,
    body: options.method ? JSON.stringify(options.body ?? {}) : undefined,
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as ApiError | null;
    if (response.status === 401 && path !== '/auth/login' && path !== '/auth/me') {
      window.dispatchEvent(new Event('expenseer-session-expired'));
    }
    throw new RequestFailure(response.status, result?.error.code ?? 'request_failed',
      result?.error.message ?? 'Expenseer could not complete this request.');
  }
  if (options.expectedStatus !== undefined && response.status !== options.expectedStatus) {
    throw new Error('Expenseer returned an unexpected status for the transaction.');
  }
  return response.json() as Promise<T>;
}

export function errorMessage(error: unknown) {
  return error instanceof RequestFailure || error instanceof Error && !(error instanceof TypeError)
    ? error.message : 'Could not connect to Expenseer. Check that the local server is running.';
}

const postingRejections = new Set([
  'invalid_input', 'invalid_json', 'invalid_host', 'payload_too_large', 'unsupported_media_type',
  'origin_denied', 'csrf_denied', 'sign_in_required', 'workspace_required', 'rate_limited', 'not_found',
  'currency_export_admission_unavailable', 'currency_mismatch', 'category_type', 'archived_account', 'archived_category', 'stale_version', 'already_voided',
]);
const fixtureCloneRejections = new Set([
  'clone_unavailable', 'split_clone_posting_changed', 'split_clone_invalid_allocations', 'unavailable_category',
]);

export function postingSession(csrf: string) {
  return createPostingAttempts(csrf, async ({ path, method, body, key }, csrfToken, signal) => {
    const fixtureClone = method === 'POST'
      && /^\/transactions\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/fixture-clone(?![\s\S])/.test(path);
    try {
      return await api<unknown>(path, { method, body, key, csrf: csrfToken, signal,
        expectedStatus: path === '/transactions' || fixtureClone ? 201 : 200 });
    } catch (error) {
      if (error instanceof RequestFailure && error.status >= 400 && error.status < 500
          && (postingRejections.has(error.code)
            || (fixtureClone && error.status === 409 && fixtureCloneRejections.has(error.code)))) {
        throw new PostingRejected(error.message);
      }
      throw new Error(errorMessage(error), { cause: error });
    }
  });
}

const splitRejections = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'invalid_expense', 'invalid_allocations',
  'duplicate_category', 'unavailable_category', 'amount_mismatch', 'expense_split_version_limit', 'currency_export_admission_unavailable']);

export function splitMutationSession(csrf: string) {
  return createSplitAttempts(csrf, async ({ id, method, body, key }, csrfToken, signal) => {
    try {
      return await api<unknown>('/transactions/' + id + '/expense-category-split',
        { method, body, key, csrf: csrfToken, signal, expectedStatus: 200 });
    } catch (error) {
      if (error instanceof RequestFailure && error.status >= 400 && error.status < 500 && splitRejections.has(error.code)) {
        throw new SplitRejected(error.message);
      }
      throw new Error(errorMessage(error), { cause: error });
    }
  });
}

export function useRequest<T>(path: string, revision = 0) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>({ path: '' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setResult({ path: '' }); setAttempt(value => value + 1); }, []);
  useEffect(() => {
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setResult({ path, data }); },
      error => { if (!controller.signal.aborted) setResult({ path, error: errorMessage(error) }); },
    );
    return () => controller.abort();
  }, [path, revision, attempt]);
  return { ...(result.path === path ? result : {}), retry };
}

export function useSubmission(csrf: string) {
  const previous = useRef<{ signature: string; key: string } | null>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit<T>(path: string, method: 'POST' | 'PATCH', body: unknown, onSuccess: (value: T) => void) {
    if (pending.current) return;
    const signature = JSON.stringify([method, path, body]);
    if (previous.current?.signature !== signature) previous.current = { signature, key: crypto.randomUUID() };
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const value = await api<T>(path, { method, body, csrf, key: previous.current.key });
      previous.current = null;
      onSuccess(value);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { submit, busy, error };
}
