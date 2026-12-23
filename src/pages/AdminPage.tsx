/**
 * /khuljasimsim — P2P Books Admin Panel.
 * Authenticates via email + password against /api/khuljasimsim/login and renders
 * the bookstore management dashboard (AdminBookStoreTab).
 */
import { type FormEvent, useEffect, useState } from 'react';
import { ArrowLeft, Loader2, LogOut, ShieldCheck } from 'lucide-react';
import { adminApiRequest, setAdminToken } from '../lib/api.ts';
import { AdminBookStoreTab } from '../components/AdminBookStoreTab.tsx';
import { ThemeSwitcherButton } from '../components/books/ThemeSwitcherButton.tsx';

interface AdminSession {
  email: string;
  role: string;
  b2Configured?: boolean;
  token?: string;
}

interface Props {
  onBackToLibrary: () => void;
}

export function AdminPage({ onBackToLibrary }: Props) {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [checking, setChecking] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const me = await adminApiRequest<AdminSession>('/khuljasimsim/me');
        if (!cancelled) {
          setSession(me);
        }
      } catch {
        if (!cancelled) setSession(null);
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError('Enter both admin email and password.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await adminApiRequest<AdminSession>('/khuljasimsim/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (res.token) {
        setAdminToken(res.token);
      }
      setPassword('');
      setSession(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Admin sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const onSignOut = async () => {
    try {
      await adminApiRequest('/khuljasimsim/logout', { method: 'POST' });
    } catch {
      // ignore network errors on logout
    }
    setAdminToken(null);
    setSession(null);
  };

  if (checking) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black text-slate-500 dark:text-slate-300">
        <Loader2 className="w-6 h-6 animate-spin" />
      </div>
    );
  }

  if (!session) {
    return (
      <div className="h-[100dvh] relative flex flex-col items-center justify-center p-6 pt-16 pb-8 bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black text-slate-900 dark:text-white overflow-y-auto overscroll-y-contain">
        <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
          <ThemeSwitcherButton />
        </div>
        <button
          type="button"
          onClick={onBackToLibrary}
          className="fixed top-4 left-4 z-20 pb-glass pb-pill h-10 px-3.5 inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Library
        </button>

        <div className="w-full max-w-[380px] rounded-3xl bg-white dark:bg-[#111927] oled:bg-[#0c0c0e] border border-slate-200/80 dark:border-white/10 shadow-xl p-7">
          <div className="flex flex-col items-center text-center mb-6">
            <span className="w-12 h-12 rounded-2xl bg-[#00A884]/15 text-[#00A884] flex items-center justify-center mb-3">
              <ShieldCheck className="w-6 h-6" />
            </span>
            <h1 className="text-[22px] font-extrabold tracking-tight">Admin Panel</h1>
            <p className="text-[13px] text-slate-500 dark:text-slate-400 mt-1">
              Sign in to manage P2P Books Store.
            </p>
          </div>

          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
            <div>
              <label
                htmlFor="admin-email"
                className="block text-[12px] font-semibold text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Admin email
              </label>
              <input
                id="admin-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@example.com"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-black/40 text-sm outline-none focus:border-[#00A884]"
                required
              />
            </div>

            <div>
              <label
                htmlFor="admin-password"
                className="block text-[12px] font-semibold text-slate-600 dark:text-slate-300 mb-1.5"
              >
                Password
              </label>
              <input
                id="admin-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                className="w-full h-11 px-3.5 rounded-xl border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-black/40 text-sm outline-none focus:border-[#00A884]"
                required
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
              className="w-full h-11 rounded-xl bg-[#00A884] hover:bg-[#009172] disabled:opacity-60 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              Sign in to Admin
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="h-[100dvh] bg-[#F2F2F7] dark:bg-[#081019] oled:bg-black text-slate-900 dark:text-slate-100 overflow-y-auto overscroll-y-contain">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 dark:border-white/10 bg-white/85 dark:bg-[#0B141A]/90 oled:bg-black/90 backdrop-blur-md">
        <div className="max-w-[1160px] mx-auto px-4 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={onBackToLibrary}
              className="h-9 px-3 rounded-xl border border-slate-200 dark:border-white/15 text-[13px] font-semibold inline-flex items-center gap-1.5 hover:bg-slate-100 dark:hover:bg-white/10 cursor-pointer shrink-0"
            >
              <ArrowLeft className="w-4 h-4" />
              Library
            </button>
            <div className="min-w-0">
              <h1 className="text-[16px] font-bold truncate">P2P Books Admin</h1>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {session.email}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <ThemeSwitcherButton />
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="h-9 px-3 rounded-xl border border-slate-200 dark:border-white/15 text-[13px] font-semibold inline-flex items-center gap-1.5 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-500/10 dark:hover:text-red-400 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1160px] mx-auto px-4 py-6 pb-12">
        <AdminBookStoreTab />
      </main>
    </div>
  );
}
