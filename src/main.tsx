/**
 * P2P Books — standalone entry point.
 *
 * This is the books-only deploy. It opens straight into the P2P Books library
 * (no chats). Auth is shared with the main site via the same `p2p_session`
 * cookie + SESSION_SECRET (the ECDSA session token is self-verifying).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from './context/AuthContext.tsx';
import { ToastProvider } from './context/ToastContext.tsx';
import {
  applyBooksAppIdentity,
  captureBooksLaunchMode,
  isBooksPath,
  listenForBooksInstall,
} from './lib/books/booksStandalone.ts';
import { initNavigation, setRootBackWarningHandler } from './lib/navigation.ts';
import { initAppTheme } from './lib/books/appTheme.ts';
import './index.css';
import './components/books/books.css';
import App from './App.tsx';

// Apply Light / Night / OLED Dark mode before React mounts.
if (typeof window !== 'undefined') initAppTheme();

// Capture books launch mode (home-screen icon vs. opened from chats) before the URL changes.
if (typeof window !== 'undefined') captureBooksLaunchMode();
// Apply the P2P Books app identity (own manifest/icon) when on /books.
if (typeof window !== 'undefined' && isBooksPath()) applyBooksAppIdentity();
// Capture the home-screen install prompt early.
listenForBooksInstall();

// Initialize the navigation layer (books standalone uses it for the close/back path).
initNavigation();
setRootBackWarningHandler(null);

const rootEl = document.getElementById('root')!;
createRoot(rootEl).render(
  <StrictMode>
    <ToastProvider>
      <AuthProvider>
        <App />
      </AuthProvider>
    </ToastProvider>
  </StrictMode>
);
