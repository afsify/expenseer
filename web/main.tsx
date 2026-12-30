import { useEffect, useLayoutEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthPage, NotFoundPage, PublicPage } from './public.tsx';
import { Workspace } from './workspace.tsx';
import { normalizePath, resolveRoute } from './routes.ts';
import './styles.css';

function currentPath() {
  return normalizePath(window.location.pathname);
}

function App() {
  const [path, setPath] = useState(currentPath);
  const [focusPage, setFocusPage] = useState(false);
  const route = resolveRoute(path);
  const workspace = route.kind === 'workspace';
  const { title } = route;

  useEffect(() => {
    function backOrForward() {
      setFocusPage(true);
      setPath(currentPath());
    }
    window.addEventListener('popstate', backOrForward);
    return () => window.removeEventListener('popstate', backOrForward);
  }, []);

  useLayoutEffect(() => {
    document.title = title;
    if (focusPage && !workspace) document.querySelector('main')?.focus({ preventScroll: true });
  }, [path, title, focusPage, workspace]);

  function navigate(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        !(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement) || link.target || link.hasAttribute('download')) return;
    const url = new URL(link.href);
    const next = normalizePath(url.pathname);
    const destination = resolveRoute(next);
    if (url.origin !== location.origin || url.hash ||
        destination.kind === 'workspace' || destination.kind === 'not-found') return;
    event.preventDefault();
    if (url.href === location.href) return;
    window.history.pushState(null, '', url);
    window.scrollTo(0, 0);
    setFocusPage(true);
    setPath(next);
  }

  if (workspace) return <Workspace />;
  return <div onClick={navigate}>
    {route.kind === 'auth' ? <AuthPage key={route.entry} entry={route.entry} /> :
      route.kind === 'home' || route.kind === 'demo' ? <PublicPage example={route.kind === 'demo'} /> : <NotFoundPage />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
