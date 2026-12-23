/**
 * P2P Books — "Add to Home Screen" sheet. Puts a P2P Books icon on the phone / computer that
 * opens the library directly (/books), without the chats, and works even when the website is
 * down (books, places, highlights and settings are on the device; changes sync later).
 */
import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy, Download, MoreVertical, Share, SquarePlus, X } from 'lucide-react';
import {
  addNativeBooksShortcut,
  BOOKS_INSTALL_READY,
  canInstallBooks,
  deviceKind,
  installBooks,
  nativeBooksShortcut,
  nativeBooksShortcutMessage,
} from '../../lib/books/booksStandalone.ts';

interface Props {
  onClose: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-3 items-start">
      <span
        className="shrink-0 w-6 h-6 rounded-full text-[12px] font-bold flex items-center justify-center text-white"
        style={{ background: 'var(--pb-accent)' }}
      >
        {n}
      </span>
      <span className="text-[14px] leading-snug pt-0.5">{children}</span>
    </li>
  );
}

export default function AddToHomeSheet({ onClose, showToast }: Props) {
  const [canInstall, setCanInstall] = useState(canInstallBooks());
  const [copied, setCopied] = useState(false);
  // Android app 2.1.6+ / Windows app 2.0.3+: the app adds the icon itself (no Chrome, no link).
  const [native, setNative] = useState(nativeBooksShortcut());
  const [adding, setAdding] = useState(false);
  const kind = deviceKind();
  const link = `${window.location.origin}/books`;

  useEffect(() => {
    const on = () => setCanInstall(canInstallBooks());
    window.addEventListener(BOOKS_INSTALL_READY, on);
    return () => window.removeEventListener(BOOKS_INSTALL_READY, on);
  }, []);

  const install = async () => {
    const r = await installBooks();
    if (r === 'accepted') {
      showToast('P2P Books was added to your home screen', 'success');
      onClose();
    } else if (r === 'unavailable') setCanInstall(false);
  };

  const addNative = async () => {
    if (adding) return;
    setAdding(true);
    const r = await addNativeBooksShortcut();
    setAdding(false);
    const msg = nativeBooksShortcutMessage(r);
    if (msg) {
      showToast(msg, r === 'error' ? 'error' : r === 'exists' ? 'info' : 'success');
      if (r !== 'error') onClose();
    } else {
      setNative(null); // this launcher cannot pin icons: show the manual steps
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast(link, 'info');
    }
  };

  const icon = (
    <span
      aria-hidden
      className="w-[54px] h-[54px] rounded-[14px] shrink-0 flex items-center justify-center shadow-md"
      style={{ background: 'linear-gradient(180deg,#FFB340,#FF6B00)' }}
    >
      <svg viewBox="0 0 512 512" width="34" height="34">
        <path fill="#fff" d="M256 168c-34-26-82-38-142-36v220c60-2 108 10 142 36z" />
        <path fill="#f3f3f3" d="M256 168c34-26 82-38 142-36v220c-60-2-108 10-142 36z" />
      </svg>
    </span>
  );

  return (
    <>
      <motion.div
        className="absolute inset-0 z-40"
        style={{ background: 'rgba(0,0,0,.32)' }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
      />
      <motion.div
        role="dialog"
        aria-label="Add P2P Books to Home Screen"
        className="pb-glass pb-glass-strong pb-sheet absolute left-1/2 z-50 w-[calc(100%-16px)] max-w-[480px] max-h-[86dvh] overflow-y-auto"
        style={{ bottom: 'calc(env(safe-area-inset-bottom) + 8px)', x: '-50%' }}
        initial={{ y: 60, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 60, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 420, damping: 36 }}
      >
        <div className="flex items-center gap-3 p-4 pb-2">
          {icon}
          <div className="min-w-0 flex-1">
            <p className="font-bold text-[17px]">Add P2P Books to Home Screen</p>
            <p className="text-[13px]" style={{ color: 'var(--pb-fg-2)' }}>
              Opens your library directly. Works offline — even when the website is down.
            </p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="pb-icon-btn pb-press shrink-0">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-4 pb-4 space-y-4">
          {native && (
            <button
              type="button"
              onClick={() => void addNative()}
              disabled={adding}
              className="pb-pill pb-press w-full h-12 text-white font-semibold flex items-center justify-center gap-2"
              style={{ background: 'var(--pb-accent)', opacity: adding ? 0.7 : 1 }}
            >
              <SquarePlus className="w-5 h-5" /> {native === 'windows' ? 'Add to Desktop' : 'Add to Home Screen'}
            </button>
          )}

          {!native && canInstall && (
            <button
              type="button"
              onClick={() => void install()}
              className="pb-pill pb-press w-full h-12 text-white font-semibold flex items-center justify-center gap-2"
              style={{ background: 'var(--pb-accent)' }}
            >
              <Download className="w-5 h-5" /> Add to Home Screen
            </button>
          )}

          {!native && kind === 'ios' && (
            <ol className="space-y-3">
              <Step n={1}>
                Open this page in <b>Safari</b> and tap <Share className="inline w-4 h-4 -mt-1" /> <b>Share</b>.
              </Step>
              <Step n={2}>
                Scroll and tap <SquarePlus className="inline w-4 h-4 -mt-1" /> <b>Add to Home Screen</b>.
              </Step>
              <Step n={3}>
                Keep the name <b>P2P Books</b> and tap <b>Add</b>.
              </Step>
            </ol>
          )}

          {!native && kind === 'android' && !canInstall && (
            <ol className="space-y-3">
              <Step n={1}>
                In Chrome, tap the <MoreVertical className="inline w-4 h-4 -mt-1" /> menu (top right).
              </Step>
              <Step n={2}>
                Tap <b>Add to Home screen</b> (or <b>Install app</b>), then <b>Add</b>.
              </Step>
              <Step n={3}>
                Already installed p2p? You can also long-press the <b>p2p</b> icon and drag <b>P2P Books</b> to
                your home screen.
              </Step>
            </ol>
          )}

          {!native && kind === 'android-app' && (
            <ol className="space-y-3">
              <Step n={1}>Copy the P2P Books link below.</Step>
              <Step n={2}>
                Open it in <b>Chrome</b>, tap the <MoreVertical className="inline w-4 h-4 -mt-1" /> menu and choose{' '}
                <b>Add to Home screen</b>.
              </Step>
              <Step n={3}>Your books and highlights are shared with the app on this phone after you sign in once.</Step>
            </ol>
          )}

          {!native && kind === 'desktop' && !canInstall && (
            <ol className="space-y-3">
              <Step n={1}>
                <b>Chrome / Edge:</b> click the install icon in the address bar, or open the{' '}
                <MoreVertical className="inline w-4 h-4 -mt-1" /> menu → <b>Cast, save and share</b> →{' '}
                <b>Install page as app</b> (Edge: <b>Apps</b> → <b>Install this site as an app</b>).
              </Step>
              <Step n={2}>
                <b>Safari (Mac):</b> <b>File</b> → <b>Add to Dock</b>.
              </Step>
            </ol>
          )}

          {!native && (
          <div className="pb-glass rounded-2xl flex items-center gap-2 pl-3 pr-1.5 h-11">
            <span className="flex-1 truncate text-[13px] font-medium">{link}</span>
            <button type="button" onClick={() => void copy()} className="pb-pill pb-press h-8 px-3 text-[13px] font-semibold flex items-center gap-1.5">
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          )}
        </div>
      </motion.div>
    </>
  );
}
