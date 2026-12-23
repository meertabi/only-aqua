/**
 * /books — P2P Books as its own page / home-screen app.
 * Users sign in or create an account with username and password (or Google).
 * Books stay on this device in IndexedDB while reading progress syncs to Cloud SQL.
 */
import { type FormEvent, Suspense, lazy, useEffect, useState } from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import {
  applyBooksAppIdentity,
  booksUserId,
  isBooksAppLaunch,
} from '../lib/books/booksStandalone.ts';
import { ThemeSwitcherButton } from '../components/books/ThemeSwitcherButton.tsx';

const P2PBooks = lazy(() => import('../components/books/P2PBooks.tsx'));

interface Props {
  onNavigate: (path: string, opts?: { replace?: boolean; resetStack?: boolean }) => void;
  onOpenAdmin?: () => void;
  addToHome?: boolean;
  openStoreBookId?: string | null;
}

export function BooksPage({ onNavigate, onOpenAdmin, addToHome = false, openStoreBookId = null }: Props) {
  const {
    user,
    loading,
    error,
    loginWithPassword,
    registerWithPassword,
    signIn,
    clearError,
  } = useAuth();
  const uid = booksUserId(user?.id);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => applyBooksAppIdentity(), []);

  if (loading && !uid) {
    return (
      <div className="min-h-[100dvh] bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black" />
    );
  }

  if (!uid) {
    const onSubmit = async (e: FormEvent) => {
      e.preventDefault();
      if (submitting) return;
      setSubmitting(true);
      try {
        if (mode === 'login') {
          await loginWithPassword(username, password);
        } else {
          await registerWithPassword(username, password, displayName);
        }
      } finally {
        setSubmitting(false);
      }
    };

    const toggleMode = () => {
      clearError();
      setMode((m) => (m === 'login' ? 'register' : 'login'));
    };

    return (
      <div className="min-h-[100dvh] relative flex flex-col items-center justify-center p-6 bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black text-slate-900 dark:text-white overflow-y-auto">
        <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
          <ThemeSwitcherButton />
          {onOpenAdmin && (
            <button
              type="button"
              onClick={onOpenAdmin}
              aria-label="Admin Panel"
              title="Admin Panel"
              className="pb-glass pb-pill pb-press h-[44px] px-3.5 inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer shrink-0"
              style={{ color: 'var(--pb-fg)' }}
            >
              <ShieldCheck className="w-[18px] h-[18px]" />
              <span>Admin</span>
            </button>
          )}
        </div>

        <div className="w-full max-w-[390px] rounded-3xl bg-white dark:bg-[#111927] oled:bg-[#0c0c0e] border border-slate-200/80 dark:border-white/10 shadow-xl p-7">
          <div className="flex flex-col items-center text-center mb-6">
            <span
              aria-hidden
              className="w-[64px] h-[64px] rounded-[18px] flex items-center justify-center shadow-lg mb-3"
              style={{ background: 'linear-gradient(180deg,#FFB340,#FF6B00)' }}
            >
              <svg viewBox="0 0 512 512" width="40" height="40">
                <path fill="#fff" d="M256 168c-34-26-82-38-142-36v220c60-2 108 10 142 36z" />
                <path fill="#f3f3f3" d="M256 168c34-26 82-38 142-36v220c-60-2-108 10-142 36z" />
              </svg>
            </span>
            <h1 className="text-[24px] font-extrabold tracking-tight">P2P Books</h1>
            <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-1">
              {mode === 'login'
                ? 'Sign in with your username and password.'
                : 'Create your account to sync your library.'}
            </p>
          </div>

          <form onSubmit={(e) => void onSubmit(e)} className="space-y-3.5">
            <div>
              <label
                htmlFor="login-username"
                className="block text-[12px] font-semibold text-slate-600 dark:text-slate-300 mb-1"
              >
                Username
              </label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="e.g. reader_01"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-black/40 text-sm outline-none focus:border-[#0a84ff]"
                required
                minLength={4}
                maxLength={32}
              />
            </div>

            {mode === 'register' && (
              <div>
                <label
                  htmlFor="login-displayname"
                  className="block text-[12px] font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Display name (optional)
                </label>
                <input
                  id="login-displayname"
                  type="text"
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Your name"
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-black/40 text-sm outline-none focus:border-[#0a84ff]"
                  maxLength={80}
                />
              </div>
            )}

            <div>
              <label
                htmlFor="login-password"
                className="block text-[12px] font-semibold text-slate-600 dark:text-slate-300 mb-1"
              >
                Password
              </label>
              <input
                id="login-password"
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-black/40 text-sm outline-none focus:border-[#0a84ff]"
                required
                minLength={mode === 'register' ? 6 : 1}
                maxLength={128}
              />
            </div>

            {error && (
              <p role="alert" className="text-[13px] text-red-600 dark:text-red-400">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-11 rounded-xl bg-[#0a84ff] hover:bg-[#0071e3] disabled:opacity-60 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {mode === 'login' ? 'Sign in' : 'Create account'}
            </button>
          </form>

          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={toggleMode}
              className="text-[13px] font-medium text-[#0a84ff] hover:underline cursor-pointer"
            >
              {mode === 'login'
                ? 'New here? Create an account'
                : 'Already have an account? Sign in'}
            </button>
          </div>

          <div className="my-5 flex items-center gap-3 text-[11px] uppercase tracking-wider text-slate-400">
            <span className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
            <span>or</span>
            <span className="flex-1 h-px bg-slate-200 dark:bg-white/10" />
          </div>

          <button
            type="button"
            onClick={() => void signIn()}
            className="w-full h-10 rounded-xl border border-slate-200 dark:border-white/15 text-[13px] font-semibold hover:bg-slate-50 dark:hover:bg-white/5 transition-colors cursor-pointer"
          >
            Continue with Google
          </button>
        </div>
      </div>
    );
  }

  const close = () => onNavigate(user || uid ? '/chats' : '/', { resetStack: true });

  return (
    <Suspense
      fallback={
        <div className="min-h-[100dvh] bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black" />
      }
    >
      {/* An iPhone home-screen icon may have been saved on /books?add=1: never reopen the sheet there. */}
      <P2PBooks
        userId={uid}
        onClose={close}
        onOpenAdmin={onOpenAdmin}
        standalone
        startWithAddToHome={addToHome && !isBooksAppLaunch()}
        initialStoreBookId={openStoreBookId}
      />
    </Suspense>
  );
}
