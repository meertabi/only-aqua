export interface NavHistoryState {
  p2pNav: true;
  idx: number;
  stack: string[];
  overlays?: string[];
}

export interface NavigationSnapshot {
  currentPath: string;
  previousPath: string | null;
  stack: string[];
  idx: number;
  canGoBack: boolean;
}

type NavListener = (snapshot: NavigationSnapshot) => void;

const listeners = new Set<NavListener>();
let initialized = false;
let currentIdx = 0;
let navStack: string[] = [];
let pendingResetTarget: string | null = null;

// Active modal/sheet/sub-view overlays stacked cleanly atop currentPath
let activeOverlays: string[] = [];
const overlayClosers = new Map<string, () => void>();
let pendingOverlayBackSteps = 0;
let backFlushScheduled = false;
let ignoredExpectedPopCount = 0;

// Root double-back-to-exit state
const ROOT_BACK_EXIT_WINDOW_MS = 2000;
let rootBackWarningHandler: (() => void) | null = null;
let lastRootBackAt = 0;
let trapArmed = false;
let rearmTrapTimer: number | null = null;

export function setRootBackWarningHandler(handler: (() => void) | null): void {
  rootBackWarningHandler = handler;
}

function isAtRootDepth(): boolean {
  return activeOverlays.length === 0 && currentIdx === 0 && pendingResetTarget === null;
}

function hasBrowserUserActivation(): boolean {
  if (typeof navigator === 'undefined') return false;
  const navWithActivation = navigator as Navigator & {
    userActivation?: { hasBeenActive?: boolean };
  };
  return Boolean(navWithActivation.userActivation?.hasBeenActive);
}

function armRootBackTrap(): void {
  if (typeof window === 'undefined' || trapArmed || !isAtRootDepth()) return;
  if (lastRootBackAt > 0 && Date.now() - lastRootBackAt < ROOT_BACK_EXIT_WINDOW_MS) return;
  if (!hasBrowserUserActivation()) return;
  try {
    const currentUrl = navStack[0] || readBrowserPath();
    window.history.pushState({ p2pNavTrap: true }, '', currentUrl);
    trapArmed = true;
  } catch {
    // Ignore restricted history API calls
  }
}

function scheduleArmRootBackTrap(): void {
  if (typeof window === 'undefined') return;
  queueMicrotask(() => {
    armRootBackTrap();
  });
}

function triggerRootBackWarning(): void {
  lastRootBackAt = Date.now();
  if (rearmTrapTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(rearmTrapTimer);
    rearmTrapTimer = null;
  }
  if (typeof window !== 'undefined') {
    rearmTrapTimer = window.setTimeout(() => {
      rearmTrapTimer = null;
      lastRootBackAt = 0;
      armRootBackTrap();
    }, ROOT_BACK_EXIT_WINDOW_MS + 120);
  }
  try {
    rootBackWarningHandler?.();
  } catch {
    // Ignore callback errors
  }
}

export function normalizeAppPath(rawPath: string): string {
  const trimmed = (rawPath || '/').trim() || '/';
  const qIndex = trimmed.indexOf('?');
  const rawPathname = qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed;
  const search = qIndex >= 0 ? trimmed.slice(qIndex) : '';

  let cleanPath = rawPathname.startsWith('/') ? rawPathname : `/${rawPathname}`;
  if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
    cleanPath = cleanPath.replace(/\/+$/, '') || '/';
  }
  return `${cleanPath}${search}`;
}

function readBrowserPath(): string {
  if (typeof window === 'undefined') return '/';
  return normalizeAppPath(`${window.location.pathname}${window.location.search}`);
}

function buildSnapshot(): NavigationSnapshot {
  const safeIdx = Math.max(0, Math.min(currentIdx, Math.max(0, navStack.length - 1)));
  const currentPath = navStack[safeIdx] || readBrowserPath();
  const previousPath = safeIdx > 0 ? navStack[safeIdx - 1] || null : null;
  return {
    currentPath,
    previousPath,
    stack: [...navStack],
    idx: safeIdx,
    canGoBack: safeIdx > 0,
  };
}

function notifyListeners(): void {
  const snap = buildSnapshot();
  for (const fn of listeners) {
    fn(snap);
  }
}

function isValidNavState(raw: unknown): raw is NavHistoryState {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<NavHistoryState>;
  return (
    candidate.p2pNav === true &&
    typeof candidate.idx === 'number' &&
    Number.isInteger(candidate.idx) &&
    candidate.idx >= 0 &&
    Array.isArray(candidate.stack) &&
    candidate.stack.length > 0 &&
    candidate.idx < candidate.stack.length &&
    candidate.stack.every((item) => typeof item === 'string')
  );
}

function writeHistoryState(
  mode: 'push' | 'replace',
  idx: number,
  stack: string[],
  path: string,
  overlays: string[] = []
): void {
  if (typeof window === 'undefined') return;
  const nextState: NavHistoryState = {
    p2pNav: true,
    idx,
    stack,
    ...(overlays.length > 0 ? { overlays: [...overlays] } : {}),
  };
  try {
    if (mode === 'push') {
      window.history.pushState(nextState, '', path);
    } else {
      window.history.replaceState(nextState, '', path);
    }
  } catch {
    // Ignore restricted history API calls in sandboxed frames
  }
}

function schedulePendingOverlayBackFlush(): void {
  if (backFlushScheduled || typeof window === 'undefined') return;
  backFlushScheduled = true;
  queueMicrotask(() => {
    backFlushScheduled = false;
    const steps = pendingOverlayBackSteps;
    pendingOverlayBackSteps = 0;
    if (steps <= 0) return;
    ignoredExpectedPopCount += 1;
    try {
      window.history.go(-steps);
    } catch {
      ignoredExpectedPopCount = Math.max(0, ignoredExpectedPopCount - 1);
    }
  });
}

function closeRemovedOverlays(targetOverlays: string[]): void {
  const targetSet = new Set(targetOverlays);
  const toClose: Array<{ id: string; closer: () => void }> = [];

  for (let i = activeOverlays.length - 1; i >= 0; i--) {
    const id = activeOverlays[i];
    if (!targetSet.has(id)) {
      const closer = overlayClosers.get(id);
      if (closer) {
        toClose.push({ id, closer });
      }
      overlayClosers.delete(id);
    }
  }

  // Update activeOverlays before invoking React state setters so cleanup hooks don't double-pop history
  activeOverlays = targetOverlays.filter((id) => overlayClosers.has(id));

  for (const item of toClose) {
    try {
      item.closer();
    } catch {
      // ignore close handler errors
    }
  }
}

function handlePopState(event: PopStateEvent): void {
  const browserPath = readBrowserPath();

  // Completing an explicit stack reset (e.g., Sign Out / Account Deletion returning to idx 0)
  if (pendingResetTarget !== null) {
    const target = normalizeAppPath(pendingResetTarget);
    pendingResetTarget = null;
    pendingOverlayBackSteps = 0;
    ignoredExpectedPopCount = 0;
    trapArmed = false;
    lastRootBackAt = 0;
    closeRemovedOverlays([]);
    currentIdx = 0;
    navStack = [target];
    writeHistoryState('replace', 0, navStack, target, []);
    notifyListeners();
    scheduleArmRootBackTrap();
    return;
  }

  const state = event.state;

  // Skip pop events triggered cleanly by UI X/close buttons calling popOverlay()
  if (ignoredExpectedPopCount > 0) {
    ignoredExpectedPopCount -= 1;
    trapArmed = false;
    if (isValidNavState(state)) {
      const restoredIdx = Math.max(0, Math.min(state.idx, state.stack.length - 1));
      currentIdx = restoredIdx;
      navStack = state.stack.slice(0, restoredIdx + 1).map(normalizeAppPath);
      const liveOverlays = activeOverlays.filter((id) => overlayClosers.has(id));
      activeOverlays = liveOverlays;
      writeHistoryState('replace', currentIdx, navStack, browserPath, activeOverlays);
      notifyListeners();
    }
    if (isAtRootDepth()) {
      scheduleArmRootBackTrap();
    }
    return;
  }

  // First hardware/browser Back press at root popped our armed trap sentinel -> warn once instead of exiting
  if (
    trapArmed &&
    isAtRootDepth() &&
    isValidNavState(state) &&
    state.idx === 0 &&
    (!state.overlays || state.overlays.length === 0)
  ) {
    trapArmed = false;
    triggerRootBackWarning();
    return;
  }

  trapArmed = false;

  if (isValidNavState(state)) {
    const restoredIdx = Math.max(0, Math.min(state.idx, state.stack.length - 1));
    const stackAtIdx = normalizeAppPath(state.stack[restoredIdx]);
    const stateOverlays = Array.isArray(state.overlays) ? state.overlays : [];

    if (stackAtIdx === browserPath) {
      closeRemovedOverlays(stateOverlays);
      currentIdx = restoredIdx;
      navStack = state.stack.slice(0, restoredIdx + 1).map(normalizeAppPath);
      if (state.stack.length > restoredIdx + 1 || stateOverlays.length !== activeOverlays.length) {
        writeHistoryState('replace', currentIdx, navStack, browserPath, activeOverlays);
      }
      notifyListeners();
      if (isAtRootDepth()) {
        scheduleArmRootBackTrap();
      }
      return;
    }
  }

  // Browser popped outside managed state or onto an unmanaged URL
  closeRemovedOverlays([]);
  currentIdx = 0;
  navStack = [browserPath];
  writeHistoryState('replace', 0, navStack, browserPath, []);
  notifyListeners();
  scheduleArmRootBackTrap();
}

export function initNavigation(): NavigationSnapshot {
  if (typeof window === 'undefined') {
    return buildSnapshot();
  }
  if (!initialized) {
    initialized = true;
    const initialPath = readBrowserPath();
    const existing = window.history.state;

    if (isValidNavState(existing) && normalizeAppPath(existing.stack[existing.idx]) === initialPath) {
      currentIdx = existing.idx;
      navStack = existing.stack.slice(0, currentIdx + 1).map(normalizeAppPath);
      writeHistoryState('replace', currentIdx, navStack, initialPath, []);
    } else {
      currentIdx = 0;
      navStack = [initialPath];
      writeHistoryState('replace', 0, navStack, initialPath, []);
    }

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pointerdown', armRootBackTrap, { passive: true, capture: true });
    window.addEventListener('keydown', armRootBackTrap, { passive: true, capture: true });
  }
  return buildSnapshot();
}

export function getNavigationState(): NavigationSnapshot {
  if (!initialized && typeof window !== 'undefined') {
    return initNavigation();
  }
  return buildSnapshot();
}

export function subscribeNavigation(listener: NavListener): () => void {
  if (!initialized && typeof window !== 'undefined') {
    initNavigation();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pushOverlay(overlayId: string, onClose: () => void): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  overlayClosers.set(overlayId, onClose);
  if (activeOverlays.includes(overlayId)) {
    return;
  }

  activeOverlays = [...activeOverlays, overlayId];
  const currentUrl = navStack[currentIdx] || readBrowserPath();

  // If another overlay closed in this exact same React commit, reuse its history slot cleanly
  if (pendingOverlayBackSteps > 0) {
    pendingOverlayBackSteps -= 1;
    if (pendingOverlayBackSteps === 0) {
      trapArmed = false;
      writeHistoryState('replace', currentIdx, navStack, currentUrl, activeOverlays);
    }
    return;
  }

  // Reuse armed root trap slot so Back from the overlay pops directly back to root
  if (trapArmed) {
    trapArmed = false;
    writeHistoryState('replace', currentIdx, navStack, currentUrl, activeOverlays);
    return;
  }

  writeHistoryState('push', currentIdx, navStack, currentUrl, activeOverlays);
}

/** True while `overlayId` is registered (its Back entry exists). */
export function isOverlayRegistered(overlayId: string): boolean {
  return activeOverlays.includes(overlayId) && overlayClosers.has(overlayId);
}

export function popOverlay(overlayId: string): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  overlayClosers.delete(overlayId);
  const idx = activeOverlays.indexOf(overlayId);
  if (idx === -1) {
    return;
  }

  activeOverlays = activeOverlays.filter((id) => id !== overlayId);
  pendingOverlayBackSteps += 1;
  schedulePendingOverlayBackFlush();
}

export function navigateTo(
  rawNextPath: string,
  options?: { replace?: boolean; scrollTop?: boolean }
): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  const nextPath = normalizeAppPath(rawNextPath);
  const currentPath = navStack[currentIdx] || readBrowserPath();

  // Drop open overlays cleanly without triggering UI flicker when navigating routes
  const prevOverlayCount = activeOverlays.length + pendingOverlayBackSteps;
  activeOverlays = [];
  overlayClosers.clear();
  pendingOverlayBackSteps = 0;

  if (nextPath === currentPath) {
    if (prevOverlayCount > 0 || trapArmed) {
      trapArmed = false;
      writeHistoryState('replace', currentIdx, navStack, nextPath, []);
    }
    return;
  }

  // If navigating straight back to the immediate previous screen, pop cleanly
  if (!options?.replace && prevOverlayCount === 0 && currentIdx > 0 && navStack[currentIdx - 1] === nextPath) {
    trapArmed = false;
    window.history.back();
    return;
  }

  if (options?.replace) {
    trapArmed = false;
    const nextStack = navStack.slice(0, currentIdx + 1);
    nextStack[currentIdx] = nextPath;
    navStack = nextStack;
    writeHistoryState('replace', currentIdx, navStack, nextPath, []);
    notifyListeners();
    if (options?.scrollTop !== false) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
    return;
  }

  const truncated = navStack.slice(0, currentIdx + 1);
  if (truncated[truncated.length - 1] === nextPath) {
    return;
  }
  navStack = [...truncated, nextPath];
  currentIdx = navStack.length - 1;

  // Replace top slot if transitioning directly from an open overlay or armed root trap
  const shouldReplaceSlot = prevOverlayCount === 1 || trapArmed;
  trapArmed = false;
  writeHistoryState(shouldReplaceSlot ? 'replace' : 'push', currentIdx, navStack, nextPath, []);
  notifyListeners();
  if (options?.scrollTop !== false) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

export function goBack(fallbackPath = '/chats'): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  if (activeOverlays.length > 0 || currentIdx > 0) {
    trapArmed = false;
    window.history.back();
    return;
  }

  const normalizedFallback = normalizeAppPath(fallbackPath);
  const currentPath = navStack[currentIdx] || readBrowserPath();
  if (currentPath !== normalizedFallback) {
    navigateTo(normalizedFallback, { replace: true });
  }
}

export function handleNativeBack(onExitApp?: () => void): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  if (activeOverlays.length > 0 || currentIdx > 0) {
    trapArmed = false;
    window.history.back();
    return;
  }

  const now = Date.now();
  if (lastRootBackAt > 0 && now - lastRootBackAt <= ROOT_BACK_EXIT_WINDOW_MS) {
    lastRootBackAt = 0;
    if (rearmTrapTimer !== null) {
      window.clearTimeout(rearmTrapTimer);
      rearmTrapTimer = null;
    }
    if (onExitApp) {
      trapArmed = false;
      onExitApp();
      return;
    }
    if (trapArmed) {
      trapArmed = false;
      window.history.go(-2);
      return;
    }
    window.history.back();
    return;
  }

  triggerRootBackWarning();
}

export function resetNavigation(rawTargetPath: string): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  const targetPath = normalizeAppPath(rawTargetPath);
  if (pendingResetTarget === targetPath) {
    return;
  }

  const depth = currentIdx + activeOverlays.length + (trapArmed ? 1 : 0);
  activeOverlays = [];
  overlayClosers.clear();
  pendingOverlayBackSteps = 0;
  trapArmed = false;
  lastRootBackAt = 0;

  if (depth <= 0) {
    pendingResetTarget = null;
    currentIdx = 0;
    navStack = [targetPath];
    writeHistoryState('replace', 0, navStack, targetPath, []);
    notifyListeners();
    window.scrollTo({ top: 0, behavior: 'auto' });
    scheduleArmRootBackTrap();
    return;
  }

  // Pop back to depth 0 in browser history so Back after Sign Out/Login exits instead of reopening protected views
  pendingResetTarget = targetPath;
  window.history.go(-depth);
}

export function popToOrNavigate(rawTargetPath: string): void {
  if (typeof window === 'undefined') return;
  initNavigation();

  const targetPath = normalizeAppPath(rawTargetPath);
  const currentPath = navStack[currentIdx] || readBrowserPath();
  if (currentPath === targetPath && activeOverlays.length === 0) {
    return;
  }

  for (let i = currentIdx - 1; i >= 0; i--) {
    if (navStack[i] === targetPath) {
      const stepsBack = currentIdx - i + activeOverlays.length + (trapArmed ? 1 : 0);
      activeOverlays = [];
      overlayClosers.clear();
      pendingOverlayBackSteps = 0;
      trapArmed = false;
      window.history.go(-stepsBack);
      return;
    }
  }

  navigateTo(targetPath);
}
