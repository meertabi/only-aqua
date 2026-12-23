/**
 * P2P Books — saves changes made offline automatically, as soon as the website can be reached.
 *
 * Positions, highlights, notes, bookmarks and reader settings are always saved on the device first
 * (marked "not yet on the server"). If the server cannot be reached — no internet, reading mode,
 * or the website being down / showing 404 — they simply stay marked and this module sends them
 * later:
 *   - when the browser comes back online,
 *   - when the app comes back to the screen,
 *   - when a book is closed (reading mode ends),
 *   - and on a slowly growing timer (20 s → 10 min) while something is still waiting.
 * Nothing runs when nothing is waiting. Started once per signed-in user (App.tsx).
 */
import { SYNC_DONE, SYNC_FAILED, hasUnsyncedChanges, syncLibrary } from './bookSync.ts';
import { isReadingPaused, onReadingModeChange } from './readingMode.ts';

const MIN_DELAY = 20_000;
const MAX_DELAY = 10 * 60_000;

let activeUid: string | null = null;
let stopCurrent: (() => void) | null = null;

export function startBooksAutoSync(uid: string): () => void {
  if (activeUid === uid && stopCurrent) return stopCurrent;
  stopCurrent?.();
  activeUid = uid;

  let timer = 0;
  let delay = MIN_DELAY;
  let running = false;
  let stopped = false;

  const schedule = (ms = delay) => {
    if (stopped) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void attempt('timer'), ms);
  };

  const attempt = async (_reason: string) => {
    if (stopped || running) return;
    if (isReadingPaused()) return; // retried when the book closes
    running = true;
    try {
      if (!(await hasUnsyncedChanges(uid))) {
        window.clearTimeout(timer);
        delay = MIN_DELAY;
        return;
      }
      if (!navigator.onLine) {
        schedule();
        return;
      }
      const ok = await syncLibrary(uid);
      if (ok && !(await hasUnsyncedChanges(uid))) {
        window.clearTimeout(timer);
        delay = MIN_DELAY;
      } else {
        schedule();
        delay = Math.min(MAX_DELAY, Math.round(delay * 1.8));
      }
    } catch {
      schedule();
      delay = Math.min(MAX_DELAY, Math.round(delay * 1.8));
    } finally {
      running = false;
    }
  };

  const soon = (ms: number) => () => {
    if (stopped) return;
    delay = MIN_DELAY;
    schedule(ms);
  };
  const onOnline = soon(1500);
  const onVisible = () => {
    if (document.visibilityState === 'visible') soon(1200)();
  };
  const onFailed = () => {
    // a sync somewhere failed: make sure a retry is planned
    if (!stopped) schedule();
  };
  const onDone = () => {
    window.clearTimeout(timer);
    delay = MIN_DELAY;
  };
  const offReading = onReadingModeChange((paused) => {
    if (!paused) soon(2500)();
  });

  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener(SYNC_FAILED, onFailed);
  window.addEventListener(SYNC_DONE, onDone);
  // first check shortly after start (e.g. changes saved while the site was down last time)
  schedule(4000);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener(SYNC_FAILED, onFailed);
    window.removeEventListener(SYNC_DONE, onDone);
    offReading();
    if (activeUid === uid) {
      activeUid = null;
      stopCurrent = null;
    }
  };
  stopCurrent = stop;
  return stop;
}
