import { useCallback, useEffect, useRef, useState } from 'react';

type Availability = 'checking' | 'available' | 'unavailable' | 'unconfirmed';

export function canSubmitAuth(availability: Availability, busy: boolean) {
  return availability === 'available' && !busy;
}

export async function readAuthAvailability(signal: AbortSignal, request = fetch): Promise<Exclude<Availability, 'checking'>> {
  try {
    const response = await request('/api/v1/health', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', signal,
    });
    const body = await response.json() as {
      status?: unknown; milestone?: unknown; error?: { code?: unknown };
    } | null;
    if (response.status === 200 && body?.status === 'ok' && body.milestone === 'M1') return 'available';
    if (response.status === 503 && body?.error?.code === 'database_unavailable') return 'unavailable';
    return 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

export function useAuthAvailability() {
  const [availability, setAvailability] = useState<Availability>('checking');
  const [attempt, setAttempt] = useState(0);
  const active = useRef<AbortController | null>(null);

  const retry = useCallback(() => {
    active.current?.abort();
    setAvailability('checking');
    setAttempt(value => value + 1);
  }, []);

  useEffect(() => {
    const check = new AbortController();
    active.current = check;
    const signal = AbortSignal.any([check.signal, AbortSignal.timeout(10_000)]);

    void readAuthAvailability(signal).then(result => {
      if (!check.signal.aborted) setAvailability(result);
    });
    return () => check.abort();
  }, [attempt]);

  return { availability, retry };
}
