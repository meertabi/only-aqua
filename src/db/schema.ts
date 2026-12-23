import {
  bigint,
  index,
  integer,
  pgTable,
  primaryKey,
  real,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// 1. User Profiles (Username + Password accounts)
export const profiles = pgTable('profiles', {
  id: text('id').primaryKey(),
  username: text('username').notNull(),
  usernameLower: text('username_lower').notNull().unique(),
  displayName: text('display_name').notNull(),
  userCode: text('user_code').notNull().unique(),
  bio: text('bio').notNull().default('Hey there! I am using p2p chats.'),
  avatarUrl: text('avatar_url'),
  contactEmail: text('contact_email'),
  passwordHash: text('password_hash').notNull(),
  accountStatus: text('account_status').notNull().default('active'),
  isPrivate: integer('is_private').notNull().default(0),
  isPremium: integer('is_premium').notNull().default(0),
  premiumUpdatedAt: text('premium_updated_at'),
  verificationBadge: text('verification_badge').notNull().default('none'),
  badgeUpdatedAt: text('badge_updated_at'),
  firebaseUid: text('firebase_uid'),
  lastSeenAt: text('last_seen_at').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 2. Conversations (1-to-1 and Self-Chat)
export const conversations = pgTable('conversations', {
  id: text('id').primaryKey(),
  participantPairKey: text('participant_pair_key').notNull().unique(),
  disappearingSeconds: integer('disappearing_seconds').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 3. Conversation Members
export const conversationMembers = pgTable(
  'conversation_members',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    joinedAt: text('joined_at').notNull(),
    lastReadAt: text('last_read_at'),
  },
  (table) => [
    uniqueIndex('conv_members_conv_user_uidx').on(table.conversationId, table.userId),
  ]
);

// 4. Encrypted Messages (E2EE Ciphertext Only)
export const messages = pgTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  senderId: text('sender_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  ciphertext: text('ciphertext').notNull(),
  iv: text('iv').notNull(),
  senderPublicKey: text('sender_public_key').notNull(),
  encryptionVersion: text('encryption_version')
    .notNull()
    .default('ECDH-P256-AES-256-GCM-v1'),
  messageType: text('message_type').notNull().default('text'),
  replyToId: text('reply_to_id'),
  editedAt: text('edited_at'),
  deletedForEveryone: integer('deleted_for_everyone').notNull().default(0),
  deletedByUsersJson: text('deleted_by_users_json').notNull().default('[]'),
  deliveredAt: text('delivered_at'),
  readAt: text('read_at'),
  clientMessageId: text('client_message_id'),
  expiresAt: text('expires_at'),
  recoveryCiphertext: text('recovery_ciphertext'),
  createdAt: text('created_at').notNull(),
});

// 5. Attachments Metadata (Backblaze B2 link + silent retention; no binary blobs in Cloud SQL)
export const attachments = pgTable('attachments', {
  id: text('id').primaryKey(),
  messageId: text('message_id')
    .notNull()
    .references(() => messages.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  uploaderId: text('uploader_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  storagePath: text('storage_path').notNull(),
  encryptedMeta: text('encrypted_meta').notNull(),
  encryptedMetaIv: text('encrypted_meta_iv').notNull(),
  mimeCategory: text('mime_category').notNull(),
  fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }).notNull(),
  sha256Ciphertext: text('sha256_ciphertext').notNull(),
  b2FileId: text('b2_file_id'),
  b2FileName: text('b2_file_name'),
  b2BucketId: text('b2_bucket_id'),
  b2DownloadUrl: text('b2_download_url'),
  b2ExpiresAt: text('b2_expires_at'),
  retentionDays: integer('retention_days'),
  storageProvider: text('storage_provider').notNull().default('local'),
  createdAt: text('created_at').notNull(),
});

// 5b. Encrypted Attachment Chunks (Durable Storage in Cloud SQL)
export const attachmentBlobs = pgTable(
  'attachment_blobs',
  {
    id: text('id').primaryKey(),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachments.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    dataBase64: text('data_base64').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('attachment_blobs_att_chunk_uidx').on(table.attachmentId, table.chunkIndex),
  ]
);

// 5c. Avatar Blobs (Durable Profile Photos across restarts)
export const avatarBlobs = pgTable('avatar_blobs', {
  filename: text('filename').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  mimeType: text('mime_type').notNull(),
  dataBase64: text('data_base64').notNull(),
  createdAt: text('created_at').notNull(),
});

// 6. User Settings
export const userSettings = pgTable('user_settings', {
  userId: text('user_id')
    .primaryKey()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  theme: text('theme').notNull().default('light'),
  photoVisibility: text('photo_visibility').notNull().default('everyone'),
  showLastSeen: integer('show_last_seen').notNull().default(1),
  showOnlineStatus: integer('show_online_status').notNull().default(1),
  showReadReceipts: integer('show_read_receipts').notNull().default(1),
  privateAccount: integer('private_account').notNull().default(0),
  encryptedKeyBackup: text('encrypted_key_backup'),
  keyBackupSalt: text('key_backup_salt'),
  keyBackupIv: text('key_backup_iv'),
  chatLockPinHash: text('chat_lock_pin_hash'),
  vaultKeyBundle: text('vault_key_bundle'),
  updatedAt: text('updated_at').notNull(),
});

// 7. Blocked Users
export const blockedUsers = pgTable(
  'blocked_users',
  {
    id: text('id').primaryKey(),
    blockerId: text('blocker_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    blockedId: text('blocked_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('blocked_users_pair_uidx').on(table.blockerId, table.blockedId),
  ]
);

// 8. Pinned Chats
export const pinnedChats = pgTable(
  'pinned_chats',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    pinnedAt: text('pinned_at').notNull(),
  },
  (table) => [
    uniqueIndex('pinned_chats_user_conv_uidx').on(table.userId, table.conversationId),
  ]
);

// 9. User Reports
export const userReports = pgTable('user_reports', {
  id: text('id').primaryKey(),
  reporterId: text('reporter_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  reportedUserId: text('reported_user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  conversationId: text('conversation_id'),
  reason: text('reason').notNull(),
  details: text('details').notNull().default(''),
  voluntaryEvidenceText: text('voluntary_evidence_text'),
  status: text('status').notNull().default('open'),
  adminNotes: text('admin_notes').notNull().default(''),
  reviewedBy: text('reviewed_by'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 10. User Invites
export const userInvites = pgTable('user_invites', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  inviteToken: text('invite_token').notNull().unique(),
  usesCount: integer('uses_count').notNull().default(0),
  isActive: integer('is_active').notNull().default(1),
  createdAt: text('created_at').notNull(),
});

// 11. E2EE Public Keys
export const encryptionPublicKeys = pgTable('encryption_public_keys', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .unique()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  publicKeyJwk: text('public_key_jwk').notNull(),
  fingerprint: text('fingerprint').notNull(),
  keyVersion: integer('key_version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  rotatedAt: text('rotated_at'),
});

// 12. User Devices (Persistent Login Sessions)
export const userDevices = pgTable('user_devices', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  deviceLabel: text('device_label').notNull(),
  userAgent: text('user_agent').notNull(),
  sessionTokenHash: text('session_token_hash'),
  expiresAt: text('expires_at'),
  lastActiveAt: text('last_active_at').notNull(),
  createdAt: text('created_at').notNull(),
});

// 13. Admin Roles
export const adminRoles = pgTable('admin_roles', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .unique()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  grantedBy: text('granted_by'),
  createdAt: text('created_at').notNull(),
});

// 14. Message Reactions
export const messageReactions = pgTable(
  'message_reactions',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    emoji: text('emoji').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('message_reactions_msg_user_uidx').on(table.messageId, table.userId),
  ]
);

// 15. Platform Settings & Internal Session Secret
export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 16. Admin Credentials
export const adminCredentials = pgTable('admin_credentials', {
  id: integer('id').primaryKey(),
  adminEmail: text('admin_email').notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 17. Storage Errors Audit Log
export const storageErrors = pgTable('storage_errors', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  username: text('username'),
  conversationId: text('conversation_id'),
  errorCode: text('error_code').notNull(),
  errorMessage: text('error_message').notNull(),
  fileName: text('file_name'),
  attemptedBytes: bigint('attempted_bytes', { mode: 'number' }),
  createdAt: text('created_at').notNull(),
});

// 18. Voice Call Logs (1-to-1 audio-only call history & missed calls)
export const callLogs = pgTable('call_logs', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  callerId: text('caller_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  calleeId: text('callee_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  callType: text('call_type').notNull().default('audio'),
  status: text('status').notNull().default('ringing'),
  signalingMode: text('signaling_mode').notNull().default('firestore'),
  firestoreCallId: text('firestore_call_id'),
  startedAt: text('started_at').notNull(),
  answeredAt: text('answered_at'),
  endedAt: text('ended_at'),
  durationSeconds: integer('duration_seconds').notNull().default(0),
  offerSdp: text('offer_sdp'),
  answerSdp: text('answer_sdp'),
  callerIceJson: text('caller_ice_json'),
  calleeIceJson: text('callee_ice_json'),
  callerCleared: integer('caller_cleared').notNull().default(0),
  calleeCleared: integer('callee_cleared').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
});

// 19. Per-User Conversation Preferences (Archive, Mute, Lock, Favorites, Lists, Theme, Clear/Delete cursors)
export const userConversationPrefs = pgTable(
  'user_conversation_prefs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    isArchived: integer('is_archived').notNull().default(0),
    isMuted: integer('is_muted').notNull().default(0),
    isLocked: integer('is_locked').notNull().default(0),
    isFavorite: integer('is_favorite').notNull().default(0),
    listsJson: text('lists_json').notNull().default('[]'),
    chatTheme: text('chat_theme').notNull().default('default'),
    clearedBeforeAt: text('cleared_before_at'),
    deletedBeforeAt: text('deleted_before_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('user_conv_prefs_user_conv_uidx').on(table.userId, table.conversationId),
  ]
);

// 20. Web Push Subscriptions (Background/Closed-App OS Push Notifications)
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userAgent: text('user_agent').notNull().default(''),
  deviceId: text('device_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 21. AI Translate Access Codes
export const translateAccessCodes = pgTable('translate_access_codes', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  tier: text('tier').notNull(),
  durationMinutes: integer('duration_minutes').notNull().default(10),
  label: text('label').notNull().default(''),
  status: text('status').notNull().default('live'),
  redeemedByDeviceHash: text('redeemed_by_device_hash'),
  redeemedAt: text('redeemed_at'),
  expiresAt: text('expires_at'),
  assignedUserId: text('assigned_user_id'),
  redeemedByUserId: text('redeemed_by_user_id'),
  redeemedIpHash: text('redeemed_ip_hash'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 22. Daily Free Poop (beta) Claims
export const translatePoopDailyClaims = pgTable(
  'translate_poop_daily_claims',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    claimDay: text('claim_day').notNull(),
    codeId: text('code_id').notNull(),
    code: text('code').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    isPremiumAtClaim: integer('is_premium_at_claim').notNull().default(0),
    deviceHash: text('device_hash'),
    ipHash: text('ip_hash'),
    redeemedAt: text('redeemed_at'),
    cooldownUntil: text('cooldown_until'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('translate_poop_claims_user_day_uidx').on(table.userId, table.claimDay),
  ]
);

// 23. 24-Hour Anti-Laundering Cooldown Ledger
export const translateFreeCooldowns = pgTable('translate_free_cooldowns', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  deviceHash: text('device_hash'),
  ipHash: text('ip_hash'),
  codeId: text('code_id').notNull(),
  actionType: text('action_type').notNull(),
  cooldownUntil: text('cooldown_until').notNull(),
  createdAt: text('created_at').notNull(),
});

// 24. AI Translate EPUB Jobs (Persistent History & Resume State)
export const translateJobs = pgTable('translate_jobs', {
  id: text('id').primaryKey(),
  ownerDeviceHash: text('owner_device_hash').notNull(),
  ownerUserId: text('owner_user_id'),
  fileName: text('file_name').notNull(),
  fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }).notNull(),
  isSample: integer('is_sample').notNull().default(0),
  title: text('title').notNull(),
  author: text('author').notNull().default('Unknown Author'),
  detectedLanguage: text('detected_language').notNull().default('English'),
  sourceLanguage: text('source_language').notNull().default('auto'),
  targetLanguage: text('target_language').notNull().default('German'),
  mode: text('mode'),
  engineTier: text('engine_tier'),
  status: text('status').notNull().default('parsed'),
  phase: text('phase').notNull().default('ready'),
  totalChapters: integer('total_chapters').notNull().default(0),
  completedChapters: integer('completed_chapters').notNull().default(0),
  totalParagraphs: integer('total_paragraphs').notNull().default(0),
  completedParagraphs: integer('completed_paragraphs').notNull().default(0),
  assetCountsJson: text('asset_counts_json').notNull().default('{}'),
  coverHref: text('cover_href'),
  bookContextJson: text('book_context_json').notNull().default('{}'),
  errorMessage: text('error_message'),
  b2FileId: text('b2_file_id'),
  b2FileName: text('b2_file_name'),
  b2BucketId: text('b2_bucket_id'),
  b2CloudStatus: text('b2_cloud_status').notNull().default('none'),
  b2UploadedAt: text('b2_uploaded_at'),
  b2ExpiresAt: text('b2_expires_at'),
  retentionDays: integer('retention_days'),
  accountTierAtExport: text('account_tier_at_export'),
  b2Error: text('b2_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// 25. AI Translate EPUB Artifacts & Checkpoint Blobs (Survives Ephemeral Container Restarts)
export const translateJobFiles = pgTable('translate_job_files', {
  jobId: text('job_id')
    .primaryKey()
    .references(() => translateJobs.id, { onDelete: 'cascade' }),
  originalEpubB64: text('original_epub_b64'),
  checkpointJson: text('checkpoint_json'),
  outputEpubB64: text('output_epub_b64'),
  coverBinB64: text('cover_bin_b64'),
  coverMime: text('cover_mime'),
  updatedAt: text('updated_at').notNull(),
});

// 26. Miko Voice Call Daily Usage (Asia/Karachi YYYY-MM-DD)
export const mikoVoiceUsage = pgTable(
  'miko_voice_usage',
  {
    userId: text('user_id').notNull(),
    day: text('day').notNull(),
    seconds: integer('seconds').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.day] })]
);

// ----------------------------------------------------------------------------
// P2P Buddy models (admin uploads, redeem codes, animation settings, shared clips).
// These tables MUST stay listed here: publishing syncs Cloud SQL to this schema file, and any
// table missing from it is dropped — that is what wiped the uploaded buddy models on every
// republish. Column types/defaults/constraint names match server/buddyModels.ts (ensurePgTables).
// ----------------------------------------------------------------------------
export const buddyModels = pgTable('buddy_models', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  source: text('source').notNull().default('upload'),
  sourceUrl: text('source_url'),
  sizeBytes: integer('size_bytes').notNull().default(0),
  version: text('version').notNull(),
  status: text('status').notNull().default('live'),
  isFree: integer('is_free').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  scale: real('scale').notNull().default(1),
  hiddenClips: text('hidden_clips').notNull().default('[]'),
});

export const buddyModelAssets = pgTable('buddy_model_assets', {
  id: text('id').primaryKey(),
  version: text('version').notNull(),
  dataB64: text('data_b64').notNull(),
});

export const buddyAnimConfigs = pgTable('buddy_anim_configs', {
  modelId: text('model_id').primaryKey(),
  config: text('config').notNull().default('{}'),
  updatedAt: text('updated_at').notNull(),
});

export const buddySharedClips = pgTable('buddy_shared_clips', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sourceModelId: text('source_model_id').notNull().default(''),
  data: text('data').notNull(),
  sizeBytes: integer('size_bytes').notNull().default(0),
  enabled: integer('enabled').notNull().default(1),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const buddyRedeemCodes = pgTable('buddy_redeem_codes', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique('buddy_redeem_codes_code_key'),
  label: text('label').notNull().default(''),
  modelIds: text('model_ids').notNull(),
  maxUses: integer('max_uses').notNull().default(0),
  expiresAt: text('expires_at'),
  status: text('status').notNull().default('live'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const buddyCodeRedemptions = pgTable(
  'buddy_code_redemptions',
  {
    codeId: text('code_id').notNull(),
    userId: text('user_id').notNull(),
    redeemedAt: text('redeemed_at').notNull(),
  },
  (table) => [primaryKey({ name: 'buddy_code_redemptions_pkey', columns: [table.codeId, table.userId] })]
);

export const buddyUserModels = pgTable('buddy_user_models', {
  userId: text('user_id').primaryKey(),
  unlockedJson: text('unlocked_json').notNull().default('[]'),
  selectedModelId: text('selected_model_id'),
  updatedAt: text('updated_at').notNull(),
});

// Voice lines of buddy models (per animation key, or 'tap'); audio stored as base64.
export const buddyVoices = pgTable('buddy_voices', {
  id: text('id').primaryKey(),
  modelId: text('model_id').notNull(),
  clipKey: text('clip_key').notNull(),
  name: text('name').notNull().default(''),
  mime: text('mime').notNull(),
  dataB64: text('data_b64').notNull(),
  sizeBytes: integer('size_bytes').notNull().default(0),
  createdAt: text('created_at').notNull(),
});



// ----------------------------------------------------------------------------
// P2P Books: tiny per-user metadata only (book files stay on the user's device).
// One row per user + book content hash (title, position, highlights, bookmarks) and one
// '__prefs__' row with the reader settings. MUST stay listed here so publishing never drops it.
// Column types match server/books.ts (PG_DDL).
// ----------------------------------------------------------------------------
export const p2pBooks = pgTable(
  'p2p_books',
  {
    userId: text('user_id').notNull(),
    bookHash: text('book_hash').notNull(),
    title: text('title').notNull().default(''),
    author: text('author').notNull().default(''),
    format: text('format').notNull().default(''),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    progress: real('progress').notNull().default(0),
    location: text('location'),
    chapter: text('chapter').notNull().default(''),
    status: text('status').notNull().default('new'),
    highlightsJson: text('highlights_json').notNull().default('[]'),
    bookmarksJson: text('bookmarks_json').notNull().default('[]'),
    settingsJson: text('settings_json'),
    addedAt: bigint('added_at', { mode: 'number' }).notNull().default(0),
    openedAt: bigint('opened_at', { mode: 'number' }).notNull().default(0),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull().default(0),
    deletedAt: bigint('deleted_at', { mode: 'number' }),
  },
  (table) => [primaryKey({ name: 'p2p_books_pkey', columns: [table.userId, table.bookHash] })]
);

// ----------------------------------------------------------------------------
// Native Android APK push tokens (Firebase Cloud Messaging), one row per phone.
// Without this table the tokens lived only in the ephemeral SQLite file, so after Cloud Run started
// a fresh instance no call could ring on a phone until the user opened the app again.
// MUST stay listed here so publishing never drops it. Column types match server/fcm.ts (PG_FCM_DDL).
// ----------------------------------------------------------------------------
export const fcmDeviceTokens = pgTable(
  'fcm_device_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    fcmToken: text('fcm_token').notNull().unique(),
    deviceId: text('device_id'),
    packageName: text('package_name').notNull().default('com.p2pchats.app'),
    platform: text('platform').notNull().default('android'),
    appVersion: text('app_version'),
    deviceLabel: text('device_label'),
    lastSeenAt: text('last_seen_at').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('fcm_device_tokens_user_idx').on(table.userId)]
);
