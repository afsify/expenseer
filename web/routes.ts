const authentication = {
  '/register': { entry: 'register', title: 'Create your workspace' },
  '/sign-in': { entry: 'sign-in', title: 'Sign in' },
  '/verify': { entry: 'verify', title: 'Verify your account' },
  '/reset': { entry: 'reset', title: 'Reset your password' },
} as const;

type AuthEntry = typeof authentication[keyof typeof authentication]['entry'];
type Route = { kind: 'home' | 'demo' | 'workspace' | 'not-found'; title: string }
  | { kind: 'auth'; title: string; entry: AuthEntry };

const title = (name: string) => name + ' | Expenseer';

export function normalizePath(pathname: string) {
  return pathname.replace(/\/$/, '') || '/';
}

export function resolveRoute(path: string): Route {
  const auth = authentication[path as keyof typeof authentication];
  if (auth) return { kind: 'auth', entry: auth.entry, title: title(auth.title) };
  if (path === '/') return { kind: 'home', title: title('Your everyday money ledger') };
  if (path === '/demo') return { kind: 'demo', title: title('Fictional demo') };
  if (path === '/app' || path.startsWith('/app/')) return { kind: 'workspace', title: title('Workspace') };
  return { kind: 'not-found', title: title('Page not found') };
}
