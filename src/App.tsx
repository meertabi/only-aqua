/**
 * P2P Books — standalone app shell.
 * Routes `/khuljasimsim` to the Admin Panel and everything else to BooksPage.
 */
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { isBooksPath } from './lib/books/booksStandalone.ts';
import { initNavigation, navigateTo, subscribeNavigation } from './lib/navigation.ts';

const BooksPage = lazy(async () => ({ default: (await import('./pages/BooksPage.tsx')).BooksPage }));
const AdminPage = lazy(async () => ({ default: (await import('./pages/AdminPage.tsx')).AdminPage }));

function isAdminRoute(pathname: string): boolean {
  return pathname === '/khuljasimsim' || pathname.startsWith('/khuljasimsim/');
}

export default function App() {
  const [pathname, setPathname] = useState(() =>
    typeof window !== 'undefined' ? initNavigation().currentPath : '/'
  );

  useEffect(() => {
    const unsub = subscribeNavigation((snap) => {
      setPathname(snap.currentPath);
    });
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => {
      unsub();
      window.removeEventListener('popstate', onPop);
    };
  }, []);

  const navigate = useCallback(
    (path: string, opts?: { replace?: boolean; resetStack?: boolean }) => {
      if (typeof window !== 'undefined') {
        const target = path === '/chats' ? '/' : path;
        navigateTo(target, { replace: Boolean(opts?.replace), scrollTop: false });
        setPathname(target.split('?')[0]);
      }
    },
    []
  );

  const onBooksNavigate = useCallback(
    (_path: string, _opts?: { replace?: boolean; resetStack?: boolean }) => {
      if (typeof window !== 'undefined' && isBooksPath()) {
        navigateTo('/', { replace: true, scrollTop: false });
        setPathname('/');
      }
    },
    []
  );

  const openAdmin = useCallback(() => {
    navigate('/khuljasimsim', { replace: false });
  }, [navigate]);

  const fallback = (
    <div className="min-h-[100dvh] bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black" />
  );

  const showAdmin = isAdminRoute(pathname);

  return (
    <AnimatePresence mode="wait" initial={false}>
      {showAdmin ? (
        <motion.div
          key="admin-route"
          initial={{ opacity: 0, y: 12, scale: 0.99 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -8, scale: 0.99 }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
        >
          <Suspense fallback={fallback}>
            <AdminPage onBackToLibrary={() => navigate('/', { replace: false })} />
          </Suspense>
        </motion.div>
      ) : (
        <motion.div
          key="books-route"
          initial={{ opacity: 0, scale: 0.995 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.99 }}
          transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        >
          <Suspense fallback={fallback}>
            <BooksPage onNavigate={onBooksNavigate} onOpenAdmin={openAdmin} />
          </Suspense>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
