/**
 * P2P Books — Auth context supporting Username + Password login/registration
 * (Cloud SQL PostgreSQL) as well as Google Sign-In (Firebase Auth).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { apiRequest, setAuthToken } from '../lib/api.ts';
import { auth, logOut, signInWithGoogle } from '../lib/firebase.ts';
import { rememberBooksUser } from '../lib/books/booksStandalone.ts';
import { ensureFirestoreUserProfile } from '../lib/books/firestoreSync.ts';

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  accountStatus: 'active' | 'suspended' | 'banned';
  isPrivate: boolean;
  isAdmin?: boolean;
  theme?: string;
  token?: string;
}

interface AuthState {
  user: UserProfile | null;
  firebaseUser: FirebaseUser | null;
  loading: boolean;
  error: string | null;
  loginWithPassword: (username: string, password: string) => Promise<boolean>;
  registerWithPassword: (
    username: string,
    password: string,
    displayName?: string
  ) => Promise<boolean>;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthState>({
  user: null,
  firebaseUser: null,
  loading: true,
  error: null,
  loginWithPassword: async () => false,
  registerWithPassword: async () => false,
  signIn: async () => {},
  signOut: async () => {},
  clearError: () => {},
});

function setExplicitLogoutFlag(loggedOut: boolean): void {
  try {
    if (loggedOut) {
      localStorage.setItem('p2p_explicit_logout', '1');
    } else {
      localStorage.removeItem('p2p_explicit_logout');
    }
  } catch {
    // ignore
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const applySession = useCallback((profile: UserProfile) => {
    setExplicitLogoutFlag(false);
    if (profile.token) {
      setAuthToken(profile.token);
    }
    if (profile.id) {
      rememberBooksUser(profile.id);
    }
    setUser(profile);
    setError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      void (async () => {
        if (cancelled) return;
        setFirebaseUser(fbUser);

        if (fbUser) {
          try {
            const idToken = await fbUser.getIdToken();
            const profile = await apiRequest<UserProfile>('/books/me', {
              headers: { Authorization: `Bearer ${idToken}` },
            });
            void ensureFirestoreUserProfile().catch((err) => {
              console.warn('Firestore profile sync warning:', err);
            });
            if (!cancelled) {
              applySession(profile);
              setLoading(false);
            }
            return;
          } catch (err) {
            if (!cancelled) {
              setError(err instanceof Error ? err.message : 'Could not verify your session.');
              setUser(null);
              setLoading(false);
            }
            return;
          }
        }

        // Fall back to existing server session cookie (username/password login).
        try {
          const profile = await apiRequest<UserProfile>('/books/me');
          if (!cancelled) {
            applySession(profile);
            setLoading(false);
          }
        } catch {
          setAuthToken(null);
          if (!cancelled) {
            setUser(null);
            setLoading(false);
          }
        }
      })();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [applySession]);

  const loginWithPassword = useCallback(
    async (username: string, password: string): Promise<boolean> => {
      setError(null);
      try {
        const profile = await apiRequest<UserProfile>('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        applySession(profile);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Invalid username or password.');
        return false;
      }
    },
    [applySession]
  );

  const registerWithPassword = useCallback(
    async (username: string, password: string, displayName?: string): Promise<boolean> => {
      setError(null);
      try {
        const profile = await apiRequest<UserProfile>('/auth/register', {
          method: 'POST',
          body: JSON.stringify({ username, password, displayName }),
        });
        applySession(profile);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not create account.');
        return false;
      }
    },
    [applySession]
  );

  const signIn = useCallback(async () => {
    setError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed. Please try again.');
    }
  }, []);

  const signOut = useCallback(async () => {
    setError(null);
    setExplicitLogoutFlag(true);
    setAuthToken(null);
    try {
      await apiRequest('/auth/logout', { method: 'POST' });
    } catch {
      // ignore logout network errors
    }
    try {
      await logOut();
    } catch {
      // ignore firebase signout errors if not signed in via google
    }
    setUser(null);
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return (
    <AuthContext.Provider
      value={{
        user,
        firebaseUser,
        loading,
        error,
        loginWithPassword,
        registerWithPassword,
        signIn,
        signOut,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
