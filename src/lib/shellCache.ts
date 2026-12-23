import type {
  ConversationSummary,
  PlatformPublicStatus,
  PrivacySettings,
  UserProfile,
} from '../types/index.ts';

const SHELL_CACHE_KEY = 'p2p_shell_cache_v1';
const SHELL_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days non-sensitive metadata TTL

export interface SanitizedShellCache {
  version: 1;
  savedAt: number;
  user: UserProfile | null;
  settings: PrivacySettings | null;
  platformStatus: PlatformPublicStatus | null;
  conversations: ConversationSummary[];
}

function sanitizeUserForShellCache(user: UserProfile | null): UserProfile | null {
  if (!user || !user.id || !user.username) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    userCode: user.userCode,
    bio: user.bio,
    avatarUrl: user.avatarUrl ?? null,
    // Deliberately omit contactEmail from unencrypted local shell cache
    accountStatus: user.accountStatus,
    isPrivate: Boolean(user.isPrivate),
    isPremium: Boolean(user.isPremium),
    effectivePremium: Boolean(user.effectivePremium),
    verificationBadge: user.verificationBadge || 'none',
    isTrustedWeekUser: Boolean(user.isTrustedWeekUser),
    isOnline: Boolean(user.isOnline),
    lastSeenAt: user.lastSeenAt ?? null,
    createdAt: user.createdAt,
    inviteToken: user.inviteToken ?? null,
    isAdmin: Boolean(user.isAdmin),
    adminRole: user.adminRole ?? null,
    theme: user.theme,
    hasKeyBackup: Boolean(user.hasKeyBackup),
    keyFingerprint: user.keyFingerprint ?? null,
    keyVersion: user.keyVersion,
    firebaseUid: user.firebaseUid ?? null,
  };
}

function sanitizeConversationsForShellCache(
  conversations: ConversationSummary[]
): ConversationSummary[] {
  // Security boundary:
  // - Exclude blocked conversations
  // - NEVER store plaintext previews, ciphertext, IVs, or sender public keys in localStorage shell cache
  return conversations
    .filter((c) => c && c.id && c.peer && !c.isBlocked)
    .slice(0, 60)
    .map((c) => ({
      id: c.id,
      updatedAt: c.updatedAt,
      isSelfChat: Boolean(c.isSelfChat),
      isPinned: Boolean(c.isPinned),
      isBlocked: false,
      unreadCount: Number(c.unreadCount || 0),
      peer: {
        id: c.peer.id,
        username: c.peer.username,
        displayName: c.peer.displayName,
        userCode: c.peer.userCode,
        bio: c.peer.bio || '',
        avatarUrl: c.peer.avatarUrl ?? null,
        accountStatus: c.peer.accountStatus || 'active',
        isPrivate: Boolean(c.peer.isPrivate),
        isPremium: Boolean(c.peer.isPremium),
        verificationBadge: c.peer.verificationBadge || 'none',
        isTrustedWeekUser: Boolean(c.peer.isTrustedWeekUser),
        isOnline: false, // Revalidated live by WebSocket on mount
        lastSeenAt: c.peer.lastSeenAt ?? null,
        createdAt: c.peer.createdAt,
        firebaseUid: c.peer.firebaseUid ?? null,
      },
      lastMessage: null,
    }));
}

export function readShellCache(): SanitizedShellCache | null {
  if (typeof window === 'undefined') return null;
  try {
    if (localStorage.getItem('p2p_explicit_logout') === '1') {
      return null;
    }
    const raw = localStorage.getItem(SHELL_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SanitizedShellCache>;
    if (
      parsed.version !== 1 ||
      typeof parsed.savedAt !== 'number' ||
      Date.now() - parsed.savedAt > SHELL_CACHE_TTL_MS
    ) {
      localStorage.removeItem(SHELL_CACHE_KEY);
      return null;
    }
    return {
      version: 1,
      savedAt: parsed.savedAt,
      user: sanitizeUserForShellCache(parsed.user ?? null),
      settings: parsed.settings ?? null,
      platformStatus: parsed.platformStatus ?? null,
      conversations: Array.isArray(parsed.conversations)
        ? sanitizeConversationsForShellCache(parsed.conversations)
        : [],
    };
  } catch {
    return null;
  }
}

export function writeShellCache(patch: {
  user?: UserProfile | null;
  settings?: PrivacySettings | null;
  platformStatus?: PlatformPublicStatus | null;
  conversations?: ConversationSummary[];
}): void {
  if (typeof window === 'undefined') return;
  try {
    if (localStorage.getItem('p2p_explicit_logout') === '1') {
      return;
    }
    const existing = readShellCache();
    const nextUser =
      patch.user !== undefined ? sanitizeUserForShellCache(patch.user) : existing?.user ?? null;
    const next: SanitizedShellCache = {
      version: 1,
      savedAt: Date.now(),
      user: nextUser,
      settings: patch.settings !== undefined ? patch.settings : existing?.settings ?? null,
      platformStatus:
        patch.platformStatus !== undefined
          ? patch.platformStatus
          : existing?.platformStatus ?? null,
      conversations:
        patch.conversations !== undefined
          ? sanitizeConversationsForShellCache(patch.conversations)
          : existing?.conversations ?? [],
    };
    localStorage.setItem(SHELL_CACHE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export function removeBlockedPeerFromShellCache(peerId: string): void {
  if (typeof window === 'undefined' || !peerId) return;
  try {
    const existing = readShellCache();
    if (!existing) return;
    writeShellCache({
      conversations: existing.conversations.filter((c) => c.peer.id !== peerId),
    });
  } catch {
    // Ignore
  }
}

export function readBootConversations(userId?: string | null): ConversationSummary[] {
  if (!userId) return [];
  const cached = readShellCache();
  if (!cached || !cached.user || cached.user.id !== userId) {
    return [];
  }
  return cached.conversations;
}

export function writeBootConversations(
  userId: string | undefined | null,
  conversations: ConversationSummary[]
): void {
  if (!userId) return;
  const cached = readShellCache();
  if (cached?.user && cached.user.id !== userId) {
    return;
  }
  writeShellCache({ conversations });
}

export function removeBlockedPeerFromBootCache(
  userId: string | undefined | null,
  peerId: string
): void {
  if (!userId || !peerId) return;
  const cached = readShellCache();
  if (!cached || (cached.user && cached.user.id !== userId)) return;
  removeBlockedPeerFromShellCache(peerId);
}

export function readCachedConversationsList(userId?: string | null): ConversationSummary[] {
  if (!userId || typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(`p2p_conversations_cache_v1:${userId}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch {
    // Ignore parse error
  }
  return readBootConversations(userId);
}

export function writeCachedConversationsList(
  userId: string | undefined | null,
  conversations: ConversationSummary[]
): void {
  if (!userId || typeof window === 'undefined') return;
  try {
    if (localStorage.getItem('p2p_explicit_logout') === '1') return;
    const prepared = conversations
      .filter((c) => c && c.id && c.peer && !c.isBlocked)
      .slice(0, 100)
      .map((c) => (c.isLocked ? { ...c, lastMessage: null } : c));
    localStorage.setItem(
      `p2p_conversations_cache_v1:${userId}`,
      JSON.stringify(prepared)
    );
  } catch {
    // Ignore storage quota
  }
  writeBootConversations(userId, conversations);
}

export function clearShellCache(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(SHELL_CACHE_KEY);
    localStorage.removeItem('p2p_logged_in_hint');
    localStorage.removeItem('p2p_boot_session_v1');
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith('p2p_boot_convs_v1_') ||
          k.startsWith('p2p_conversations_cache_v1:') ||
          k.startsWith('p2p_calls_cache_v1:'))
      ) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // Ignore
  }
}
