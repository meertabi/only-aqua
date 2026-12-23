export type ThemeMode = 'light' | 'dark';
export type VerificationBadge = 'none' | 'green' | 'gold';

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  contactEmail?: string | null;
  accountStatus: 'active' | 'suspended' | 'banned';
  isPrivate: boolean;
  isPremium?: boolean;
  effectivePremium?: boolean;
  verificationBadge?: VerificationBadge;
  isTrustedWeekUser?: boolean;
  isOnline?: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  inviteToken?: string | null;
  isAdmin?: boolean;
  adminRole?: string | null;
  theme?: ThemeMode;
  hasKeyBackup?: boolean;
  keyFingerprint?: string | null;
  keyVersion?: number;
  firebaseUid?: string | null;
}

export interface PrivacySettings {
  theme: ThemeMode;
  photoVisibility: 'everyone' | 'nobody';
  showLastSeen: boolean;
  showOnlineStatus: boolean;
  showReadReceipts: boolean;
  privateAccount: boolean;
  hasKeyBackup?: boolean;
}

export interface PeerUser {
  id: string;
  username: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  accountStatus: string;
  isPrivate: boolean;
  isPremium?: boolean;
  verificationBadge?: VerificationBadge;
  isTrustedWeekUser?: boolean;
  isOnline: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  publicKeyJwk?: JsonWebKey | null;
  fingerprint?: string | null;
  firebaseUid?: string | null;
}

export interface EncryptedAttachmentMeta {
  fileName: string;
  mimeType: string;
  fileSize: number;
  ext: string;
  /** Round 37 (optional, inside the E2EE meta): photo / video size, video duration, tiny preview. */
  w?: number;
  h?: number;
  dur?: number;
  thumb?: string;
  /** Round 37: random id shared by photos / videos sent together (drawn as one album). */
  album?: string;
  /** Round 39: sticker made from a photo (transparent WebP/PNG, shown without a bubble). */
  sticker?: boolean;
  /** Round 40: sticker from an imported pack: "<packId>:<index>:<fmt>" (lets the receiver add the pack). */
  stickerPack?: string;
}

export interface ChatAttachment {
  id: string;
  encryptedMeta: string;
  encryptedMetaIv: string;
  mimeCategory: 'image' | 'document';
  fileSizeBytes: number;
  sha256Ciphertext: string;
  downloadUrl?: string;
  decryptedMeta?: EncryptedAttachmentMeta;
  /** Round 36: 'scheduled' = every member has it, cloud copy goes in 5 min; 'removed' = only on devices. */
  cloud?: 'scheduled' | 'removed';
}

export interface MessageReaction {
  userId: string;
  emoji: string;
  createdAt?: string;
}

export type ChatThemeId = 'default' | 'emerald' | 'midnight' | 'ocean' | 'sand' | 'rose';

export interface EncryptedMessage {
  id: string;
  clientId?: string;
  conversationId: string;
  senderId: string;
  ciphertext: string;
  iv: string;
  senderPublicKey: JsonWebKey;
  encryptionVersion: string;
  messageType: 'text' | 'file';
  replyToId: string | null;
  editedAt: string | null;
  deletedForEveryone: boolean;
  deliveredAt: string | null;
  readAt: string | null;
  expiresAt?: string | null;
  createdAt: string;
  reactions?: MessageReaction[];
  attachment: ChatAttachment | null;
  plaintext?: string;
  recoveredPlaintext?: string | null;
  decryptionError?: boolean;
  isDecrypting?: boolean;
  deliveryState?: 'sending' | 'queued' | 'sent' | 'failed';
  /** Client-only: how many times this message was forwarded (0/undefined = original). Carried E2E inside the ciphertext. */
  forwardHops?: number;
}

/** Round 36: group chats */
export interface GroupMember {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  publicKeyJwk: JsonWebKey | null;
  isAdmin: boolean;
  /** Round 41: the group owner (creator, or whoever it passed to). */
  isOwner?: boolean;
  joinedAt: string;
}

export interface GroupJoinRequestView {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  at: string;
}

export interface GroupWrappedKey {
  gen: number;
  pub: JsonWebKey;
  byPub: JsonWebKey;
  by: string;
  wrapped: { c: string; i: string };
}

export interface GroupInfo {
  name: string;
  avatarUrl: string | null;
  createdBy: string;
  createdAt: string;
  isAdmin: boolean;
  /** Round 41: owner / invite link / join requests (invite, approveJoins, pending: admins only). */
  ownerId?: string;
  isOwner?: boolean;
  invite?: { token: string; createdAt: string } | null;
  approveJoins?: boolean;
  pending?: GroupJoinRequestView[];
  /** Round 43: welcome message for new members (admins only; '' = off). */
  welcome?: string;
  memberCount: number;
  members: GroupMember[];
  keys: GroupWrappedKey[];
  currentGen: number;
}

export interface ConversationSummary {
  id: string;
  updatedAt: string;
  isSelfChat?: boolean;
  /** Round 36: true for group chats (peer is then a synthetic stand-in carrying the group name). */
  isGroup?: boolean;
  group?: GroupInfo;
  isPinned: boolean;
  isBlocked: boolean;
  isArchived?: boolean;
  isMuted?: boolean;
  isLocked?: boolean;
  isFavorite?: boolean;
  isMarkedUnread?: boolean;
  lists?: string[];
  chatTheme?: ChatThemeId;
  disappearingSeconds?: number;
  clearedBeforeAt?: string | null;
  peer: PeerUser;
  unreadCount: number;
  lastMessage: {
    id: string;
    senderId: string;
    ciphertext: string;
    iv: string;
    senderPublicKey: JsonWebKey;
    messageType: 'text' | 'file';
    deletedForEveryone: boolean;
    deliveredAt: string | null;
    readAt: string | null;
    createdAt: string;
    previewText?: string;
    recoveredPlaintext?: string | null;
  } | null;
}

export type OfflineMediaCategory = 'image' | 'video' | 'document' | 'other';

export interface OfflineCachePreferences {
  autoManage: boolean;
  maxCacheMb: number;
  keepRecentChats: number;
  autoCacheImages: boolean;
  autoCacheVideos: boolean;
  autoCacheAttachments: boolean;
  offlineAccessEnabled: boolean;
}

export interface OfflineStorageBreakdown {
  messagesBytes: number;
  imagesBytes: number;
  videosBytes: number;
  documentsBytes: number;
  otherBytes: number;
  avatarsBytes: number;
  outboxBytes: number;
  totalLocalBytes: number;
  messageCount: number;
  conversationCount: number;
  imageCount: number;
  videoCount: number;
  documentCount: number;
  otherCount: number;
  avatarCount: number;
  outboxCount: number;
  browserUsageBytes: number | null;
  browserQuotaBytes: number | null;
  persisted: boolean | null;
}

export interface BlockedUserEntry {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  userCode: string;
  blockedAt: string;
}

export interface UserDevice {
  id: string;
  deviceLabel: string;
  userAgent: string;
  lastActiveAt: string;
  createdAt: string;
  isCurrent: boolean;
}

export type AppReleasePlatform = 'android' | 'desktop';

export interface AppReleaseSummary {
  platform: AppReleasePlatform;
  version: string;
  fileName: string;
  notes: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
  updatedAt: string;
}

export interface AdminAppReleaseRecord extends AppReleaseSummary {
  contentType: string;
  storageProvider: 'b2' | 'local';
  b2FileId: string | null;
  b2FileName: string | null;
  localFileName: string | null;
  updatedBy: string | null;
  fileAvailable: boolean;
}

export interface PlatformPublicStatus {
  registrationEnabled: boolean;
  messagingEnabled: boolean;
  attachmentsEnabled: boolean;
  imageUploadsEnabled: boolean;
  documentUploadsEnabled: boolean;
  premiumStorageEnabled: boolean;
  premiumPrivilegesEnabled: boolean;
  readReceiptsEnabled: boolean;
  typingIndicatorsEnabled: boolean;
  onlineStatusEnabled: boolean;
  lastSeenEnabled: boolean;
  profilePhotoUploadsEnabled: boolean;
  userSearchEnabled: boolean;
  inviteLinksEnabled: boolean;
  messageEditingEnabled: boolean;
  messageDeletionEnabled: boolean;
  deleteForEveryoneEnabled: boolean;
  userReportsEnabled: boolean;
  userBlockingEnabled: boolean;
  maintenanceMode: boolean;
  pwaInstallEnabled: boolean;
  p2pBuddyEnabled?: boolean;
  mikoVoiceEnabled?: boolean;
  voiceCallsEnabled: boolean;
  turnRelayEnabled?: boolean;
  realtimeMode?: 'metered' | 'websocket';
  meteredRealtimeEnabled?: boolean;
  realtimeForceWebsocket?: boolean;
  realtimeFallbackReason?: string | null;
  freeStorageQuotaMb: number;
  freeMaxFileSizeMb: number;
  premiumMaxFileSizeMb: number;
  maxAvatarSizeMb: number;
  maxFileSizeMb: number;
  quotaMb: number;
  usedBytes: number;
  infraFreeBytes: number;
  maxSupportableFileBytes: number;
  supabaseConfigured: boolean;
  maintenanceBanner: string;
  turnstileSiteKey?: string | null;
  appReleases?: {
    android: AppReleaseSummary | null;
    desktop: AppReleaseSummary | null;
  };
}

export interface AdminPlatformSettings {
  registrationEnabled: boolean;
  messagingEnabled: boolean;
  attachmentsEnabled: boolean;
  imageUploadsEnabled: boolean;
  documentUploadsEnabled: boolean;
  premiumStorageEnabled: boolean;
  premiumPrivilegesEnabled: boolean;
  readReceiptsEnabled: boolean;
  typingIndicatorsEnabled: boolean;
  onlineStatusEnabled: boolean;
  lastSeenEnabled: boolean;
  profilePhotoUploadsEnabled: boolean;
  userSearchEnabled: boolean;
  inviteLinksEnabled: boolean;
  messageEditingEnabled: boolean;
  messageDeletionEnabled: boolean;
  deleteForEveryoneEnabled: boolean;
  userReportsEnabled: boolean;
  userBlockingEnabled: boolean;
  maintenanceMode: boolean;
  pwaInstallEnabled: boolean;
  p2pBuddyEnabled: boolean;
  mikoVoiceEnabled: boolean;
  mikoVoiceDailyMinutes: number;
  mikoVoiceMaxCallMinutes: number;
  mikoVoiceSilenceSeconds: number;
  mikoVoicePitchEn: number;
  mikoVoicePitchOther: number;
  voiceCallsEnabled: boolean;
  turnRelayEnabled: boolean;
  turnWarn80Enabled: boolean;
  turnWarn90Enabled: boolean;
  turnAutoDisabledByQuota: boolean;
  turnQuotaGb: number;
  turnSafetyBufferGb: number;
  turnLastUsageGb: number | null;
  turnLastCycleResetAt: string | null;
  turnLastCheckedAt: string | null;
  meteredRealtimeEnabled: boolean;
  realtimeForceWebsocket: boolean;
  meterRtWarn80Enabled: boolean;
  meterRtWarn90Enabled: boolean;
  meterRtAutoDisabledByQuota: boolean;
  meterRtQuotaMsgs: number;
  meterRtBufferMsgs: number;
  meterRtLastUsageMsgs: number | null;
  meterRtLastPeriodStart: number | null;
  meterRtLastPeriodEnd: number | null;
  meterRtLastCycleResetAt: string | null;
  meterRtLastCheckedAt: string | null;
  freeStorageQuotaMb: number;
  freeMaxFileSizeMb: number;
  premiumMaxFileSizeMb: number;
  maxAvatarSizeMb: number;
  platformStorageCapMb: number;
  maintenanceBanner: string;
}

export interface MikoCallStatus {
  enabled: boolean;
  configured: boolean;
  dailyMinutes: number;
  usedSeconds: number;
  remainingSeconds: number;
  maxCallMinutes: number;
  pitchEn: number;
  pitchOther: number;
}

export interface MikoVoiceAdminStats {
  configured: boolean;
  activeCallsCount: number;
  minutesUsedTodayAllUsers: number;
}

export interface UserStorageStatus {
  userId: string;
  isPremium: boolean;
  effectivePremium: boolean;
  globalPremiumEnabled: boolean;
  premiumPrivilegesEnabled: boolean;
  usedBytes: number;
  pendingBytes: number;
  fileCount: number;
  freeQuotaMb: number;
  quotaBytes: number | null;
  remainingBytes: number;
  maxFileSizeMb: number;
  maxFileSizeBytes: number;
  quotaReached: boolean;
  infraFreeBytes: number;
  storageProvider: 'cloudsql-postgres' | 'local-disk' | 'supabase-hybrid';
  providerNotice: string;
}

export interface UserStoredFileItem {
  id: string;
  messageId: string;
  conversationId: string;
  encryptedMeta: string;
  encryptedMetaIv: string;
  mimeCategory: 'image' | 'document';
  fileSizeBytes: number;
  createdAt: string;
  peerUsername: string;
  peerDisplayName: string;
  peerPublicKey: JsonWebKey;
  decryptedFileName?: string;
}

export interface AdminUserItem {
  id: string;
  username: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  accountStatus: 'active' | 'suspended' | 'banned';
  isPrivate: boolean;
  isPremium?: boolean;
  effectivePremium?: boolean;
  premiumUpdatedAt?: string | null;
  verificationBadge?: VerificationBadge;
  isTrustedWeekUser?: boolean;
  isOnline: boolean;
  lastSeenAt: string;
  createdAt: string;
  adminRole: string | null;
  messageCount: number;
  reportCount: number;
  usedStorageBytes?: number;
  fileCount?: number;
  quotaReached?: boolean;
  mikoDailyQuotaMinutes?: number | null;
}

export interface StorageErrorEntry {
  id: string;
  userId: string | null;
  username: string | null;
  conversationId: string | null;
  errorCode: string;
  errorMessage: string;
  fileName: string | null;
  attemptedBytes: number | null;
  createdAt: string;
}

export interface AdminStorageOverview {
  infra: {
    storageProvider: 'cloudsql-postgres' | 'local-disk' | 'supabase-hybrid';
    supabaseConfigured: boolean;
    infraFreeBytes: number;
    infraTotalBytes: number;
    totalPlatformUsedBytes: number;
    platformCapBytes: number | null;
    availablePlatformBytes: number;
    maxSupportableFileBytes: number;
    providerNotice: string;
  };
  summary: {
    totalPlatformUsedBytes: number;
    totalUsers: number;
    totalPremiumUsers: number;
    quotaReachedUsersCount: number;
    uploadErrorCount: number;
    freeStorageQuotaMb: number;
    freeMaxFileSizeMb: number;
    premiumMaxFileSizeMb: number;
    premiumStorageEnabled: boolean;
    premiumPrivilegesEnabled: boolean;
  };
  users: {
    id: string;
    username: string;
    displayName: string;
    userCode: string;
    isPremium: boolean;
    effectivePremium: boolean;
    accountStatus: string;
    usedBytes: number;
    fileCount: number;
    quotaReached: boolean;
  }[];
  quotaReachedUsers: {
    id: string;
    username: string;
    displayName: string;
    userCode: string;
    isPremium: boolean;
    effectivePremium: boolean;
    accountStatus: string;
    usedBytes: number;
    fileCount: number;
    quotaReached: boolean;
  }[];
  recentErrors: StorageErrorEntry[];
}

export interface AdminReportItem {
  id: string;
  reporterId: string;
  reporterUsername: string;
  reporterDisplayName: string;
  reportedUserId: string;
  reportedUsername: string;
  reportedDisplayName: string;
  reportedStatus: string;
  reason: string;
  details: string;
  voluntaryEvidenceText: string | null;
  status: 'open' | 'reviewing' | 'resolved' | 'dismissed';
  adminNotes: string;
  createdAt: string;
  updatedAt: string;
}

export type CallStatus =
  | 'ringing'
  | 'accepted'
  | 'rejected'
  | 'missed'
  | 'ended'
  | 'busy'
  | 'failed';

export type CallSignalingMode = 'firestore' | 'websocket';

export interface CallLogItem {
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  callType: 'audio';
  status: CallStatus;
  signalingMode: CallSignalingMode;
  firestoreCallId: string | null;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  updatedAt: string;
  direction?: 'outgoing' | 'incoming';
  peer?: PeerUser;
}

export interface IceServersResponse {
  iceServers: RTCIceServer[];
  hasTurnRelay: boolean;
  relayMode: 'stun-only' | 'turn-metered';
  turnDisabledReason?: string | null;
}

export interface AdminCallingOverview {
  callingSettings: {
    voiceCallsEnabled: boolean;
    turnRelayEnabled: boolean;
    turnQuotaGb: number;
    turnSafetyBufferGb: number;
    cutoffGb: number;
    turnWarn80Enabled: boolean;
    turnWarn90Enabled: boolean;
    turnAutoDisabledByQuota: boolean;
    effectiveTurnActive: boolean;
  };
  meteredConfig: {
    appConfigured: boolean;
    apiKeyConfigured: boolean;
    secretKeyConfigured: boolean;
    appHost: string | null;
    credentialLabel?: string;
  };
  usage: {
    available: boolean;
    quotaProtectionActive: boolean;
    usageInGb: number | null;
    lastKnownUsageGb?: number | null;
    isStale?: boolean;
    remainingGb: number | null;
    usagePercent: number | null;
    quotaLimitGb: number;
    safetyBufferGb: number;
    cutoffGb: number;
    meteredReportedQuotaGb: number | null;
    overageInGb: number | null;
    warningLevel: 'ok' | 'alert_80' | 'alert_90' | 'cutoff' | 'unavailable';
    activeAlerts: string[];
    errorReason: string | null;
    checkedAt: string | null;
    lastCycleResetAt: string | null;
    cyclePeriodLabel?: string | null;
    autoDisabledByQuota: boolean;
    cycleAutoResetDetected: boolean;
  };
  callStats: {
    totalCalls: number;
    activeOrRingingCalls: number;
    missedCalls: number;
    last30dCalls: number;
  };
}


export interface MeteredRealtimeTokenResponse {
  enabled: boolean;
  mode: 'metered' | 'websocket';
  reason: string | null;
  wsUrl: string | null;
  token: string | null;
  expiresAt: string | null;
  channels: string[];
  conversationChannelMap: Record<string, string>;
}

export interface AdminRealtimeOverview {
  realtimeSettings: {
    meteredRealtimeEnabled: boolean;
    realtimeForceWebsocket: boolean;
    meterRtQuotaMsgs: number;
    meterRtBufferMsgs: number;
    cutoffMsgs: number;
    meterRtWarn80Enabled: boolean;
    meterRtWarn90Enabled: boolean;
    meterRtAutoDisabledByQuota: boolean;
    effectiveTransport: 'metered' | 'websocket';
    fallbackReason: string | null;
  };
  meteredConfig: {
    skIdConfigured: boolean;
    skSecretConfigured: boolean;
    ready: boolean;
    appId: string | null;
  };
  usage: {
    available: boolean;
    quotaProtectionActive: boolean;
    messagesUsed: number | null;
    remainingMessages: number | null;
    usagePercent: number | null;
    quotaLimitMsgs: number;
    safetyBufferMsgs: number;
    cutoffMsgs: number;
    concurrentNow: number | null;
    peakConcurrent: number | null;
    overageMessages: number | null;
    planName: string | null;
    planMaxMessagesPerPeriod: number | null;
    periodStartUnix: number | null;
    periodEndUnix: number | null;
    warningLevel: 'ok' | 'alert_80' | 'alert_90' | 'cutoff' | 'unavailable';
    activeAlerts: string[];
    errorReason: string | null;
    checkedAt: string | null;
    lastCycleResetAt: string | null;
    autoDisabledByQuota: boolean;
    cycleAutoResetDetected: boolean;
  };
  wsStats: {
    onlineUsers: number;
  };
}

export interface ExclusiveEmojiItem {
  id: string;
  shortcode: string;
  slug: string;
  name: string;
  category: string;
  keywords: string[];
  mimeType: string;
  imageUrl: string;
  sortOrder: number;
  isBeta: boolean;
  isActive: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}
