import type { Identity } from '../../shared/contracts.ts';

export const importMenuItem = { path: '/app/import', name: 'Import CSV', icon: '⇧' } as const;

export function importSession(identity: Identity | undefined, enabled = false) {
  if (!enabled || !identity || identity.isAdmin || identity.plan !== 'free'
      || !identity.workspaceName || !identity.csrfToken) return;

  // The workspace name is a display value. The session's CSRF token is the
  // changing identity component used by ImportReview's keyed session boundary.
  return { sessionKey: identity.workspaceName, csrf: identity.csrfToken };
}
