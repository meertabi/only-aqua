import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.cwd(), '.data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const AVATARS_DIR = path.resolve(DATA_DIR, 'avatars');
const EXCLUSIVES_DIR = path.resolve(DATA_DIR, 'exclusives');
const DB_PATH = path.resolve(DATA_DIR, 'p2p_chats.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(AVATARS_DIR, { recursive: true });
fs.mkdirSync(EXCLUSIVES_DIR, { recursive: true });

export { DATA_DIR, UPLOADS_DIR, AVATARS_DIR, EXCLUSIVES_DIR };

function openHealthySqliteDb(): DatabaseSync {
  const tryOpenAndCheck = (): DatabaseSync => {
    const candidate = new DatabaseSync(DB_PATH);
    try {
      const checkRow = candidate.prepare('PRAGMA quick_check(1)').get() as
        | { quick_check?: string }
        | undefined;
      if (checkRow?.quick_check && checkRow.quick_check !== 'ok') {
        throw new Error(`SQLite integrity check failed: ${checkRow.quick_check}`);
      }
      // Verify schema parses cleanly (catches malformed sqlite_master entries)
      candidate.prepare("SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'table'").get();
      return candidate;
    } catch (err) {
      try {
        candidate.close();
      } catch {
        // Ignore close failure
      }
      throw err;
    }
  };

  try {
    return tryOpenAndCheck();
  } catch (err) {
    console.warn(
      '[sqlite] Corrupt local SQLite cache detected; resetting local cache for Cloud SQL re-hydration:',
      err instanceof Error ? err.message : err
    );
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const target = `${DB_PATH}${suffix}`;
      if (fs.existsSync(target)) {
        try {
          fs.rmSync(target, { force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
    return new DatabaseSync(DB_PATH);
  }
}

export const db = openHealthySqliteDb();

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  -- 1. profiles
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_lower TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    user_code TEXT NOT NULL UNIQUE,
    bio TEXT NOT NULL DEFAULT 'Hey there! I am using p2p chats.',
    avatar_url TEXT,
    contact_email TEXT,
    password_hash TEXT NOT NULL,
    account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended', 'banned')),
    is_private INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_profiles_username_lower ON profiles(username_lower);
  CREATE INDEX IF NOT EXISTS idx_profiles_user_code ON profiles(user_code);

  -- 2. conversations (Strictly 1-to-1 only)
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    participant_pair_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 3. conversation_members
  CREATE TABLE IF NOT EXISTS conversation_members (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL,
    last_read_at TEXT,
    UNIQUE(conversation_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id);
  CREATE INDEX IF NOT EXISTS idx_conv_members_conv ON conversation_members(conversation_id);

  -- 4. messages (E2EE ciphertext only)
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    sender_public_key TEXT NOT NULL,
    encryption_version TEXT NOT NULL DEFAULT 'ECDH-P256-AES-256-GCM-v1',
    message_type TEXT NOT NULL DEFAULT 'text' CHECK (message_type IN ('text', 'file')),
    reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    edited_at TEXT,
    deleted_for_everyone INTEGER NOT NULL DEFAULT 0,
    deleted_by_users_json TEXT NOT NULL DEFAULT '[]',
    delivered_at TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);

  -- 5. attachments
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    uploader_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    encrypted_meta TEXT NOT NULL,
    encrypted_meta_iv TEXT NOT NULL,
    mime_category TEXT NOT NULL CHECK (mime_category IN ('image', 'document')),
    file_size_bytes INTEGER NOT NULL,
    sha256_ciphertext TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_conv ON attachments(conversation_id);

  -- 6. user_settings
  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    theme TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
    photo_visibility TEXT NOT NULL DEFAULT 'everyone' CHECK (photo_visibility IN ('everyone', 'nobody')),
    show_last_seen INTEGER NOT NULL DEFAULT 1,
    show_online_status INTEGER NOT NULL DEFAULT 1,
    show_read_receipts INTEGER NOT NULL DEFAULT 1,
    private_account INTEGER NOT NULL DEFAULT 0,
    encrypted_key_backup TEXT,
    key_backup_salt TEXT,
    key_backup_iv TEXT,
    updated_at TEXT NOT NULL
  );

  -- 7. blocked_users
  CREATE TABLE IF NOT EXISTS blocked_users (
    id TEXT PRIMARY KEY,
    blocker_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    blocked_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    UNIQUE(blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
  );
  CREATE INDEX IF NOT EXISTS idx_blocked_pair ON blocked_users(blocker_id, blocked_id);

  -- 8. pinned_chats
  CREATE TABLE IF NOT EXISTS pinned_chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    pinned_at TEXT NOT NULL,
    UNIQUE(user_id, conversation_id)
  );

  -- 9. user_reports
  CREATE TABLE IF NOT EXISTS user_reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    reported_user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    reason TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    voluntary_evidence_text TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
    admin_notes TEXT NOT NULL DEFAULT '',
    reviewed_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 10. user_invites
  CREATE TABLE IF NOT EXISTS user_invites (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    invite_token TEXT NOT NULL UNIQUE,
    uses_count INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  -- 11. encryption_public_keys
  CREATE TABLE IF NOT EXISTS encryption_public_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
    public_key_jwk TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    rotated_at TEXT
  );

  -- 12. user_devices
  CREATE TABLE IF NOT EXISTS user_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    device_label TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- 13. admin_roles
  CREATE TABLE IF NOT EXISTS admin_roles (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'super_admin')),
    granted_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );

  -- Platform settings & admin bootstrap lock
  CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_bootstrap (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    passcode_hash TEXT NOT NULL,
    claimed_by_user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_credentials (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    admin_email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Safe non-destructive migrations for existing databases
function ensureColumn(table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('user_devices', 'session_token_hash', 'TEXT');
ensureColumn('user_devices', 'expires_at', 'TEXT');
ensureColumn('messages', 'client_message_id', 'TEXT');
ensureColumn('messages', 'expires_at', 'TEXT');
ensureColumn('messages', 'recovery_ciphertext', 'TEXT');
ensureColumn('conversations', 'disappearing_seconds', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('user_settings', 'chat_lock_pin_hash', 'TEXT');
ensureColumn('user_settings', 'vault_key_bundle', 'TEXT');
ensureColumn('profiles', 'is_premium', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('profiles', 'premium_updated_at', 'TEXT');
ensureColumn('profiles', 'verification_badge', "TEXT NOT NULL DEFAULT 'none'");
ensureColumn('profiles', 'badge_updated_at', 'TEXT');
ensureColumn('profiles', 'firebase_uid', 'TEXT');
ensureColumn('attachments', 'b2_file_id', 'TEXT');
ensureColumn('attachments', 'b2_file_name', 'TEXT');
ensureColumn('attachments', 'b2_bucket_id', 'TEXT');
ensureColumn('attachments', 'b2_download_url', 'TEXT');
ensureColumn('attachments', 'b2_expires_at', 'TEXT');
ensureColumn('attachments', 'retention_days', 'INTEGER');
ensureColumn('attachments', 'storage_provider', "TEXT NOT NULL DEFAULT 'local'");

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_profiles_firebase_uid ON profiles(firebase_uid);
  CREATE INDEX IF NOT EXISTS idx_messages_conv_created_desc ON messages(conversation_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_client_id ON messages(conversation_id, sender_id, client_message_id);
  CREATE INDEX IF NOT EXISTS idx_messages_expires_at ON messages(expires_at);
  CREATE INDEX IF NOT EXISTS idx_attachments_uploader ON attachments(uploader_id);
  CREATE INDEX IF NOT EXISTS idx_attachments_b2_expiry ON attachments(b2_expires_at);

  -- Additive table: per-user conversation customization, archive, mute, lock, favorites, custom lists, clear/delete timestamps
  CREATE TABLE IF NOT EXISTS user_conversation_prefs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    is_archived INTEGER NOT NULL DEFAULT 0,
    is_muted INTEGER NOT NULL DEFAULT 0,
    is_locked INTEGER NOT NULL DEFAULT 0,
    is_favorite INTEGER NOT NULL DEFAULT 0,
    lists_json TEXT NOT NULL DEFAULT '[]',
    chat_theme TEXT NOT NULL DEFAULT 'default',
    cleared_before_at TEXT,
    deleted_before_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, conversation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_conv_prefs_user ON user_conversation_prefs(user_id);

  -- Additive table: 1-to-1 voice call history & missed calls (audio-only)
  CREATE TABLE IF NOT EXISTS call_logs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    caller_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    callee_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    call_type TEXT NOT NULL DEFAULT 'audio' CHECK (call_type IN ('audio')),
    status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing', 'accepted', 'rejected', 'missed', 'ended', 'busy', 'failed')),
    signaling_mode TEXT NOT NULL DEFAULT 'firestore',
    firestore_call_id TEXT,
    started_at TEXT NOT NULL,
    answered_at TEXT,
    ended_at TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_call_logs_conv_started ON call_logs(conversation_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_call_logs_caller ON call_logs(caller_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_call_logs_callee ON call_logs(callee_id, started_at DESC);

  -- Additive table: per-message emoji reactions (toggleable/replaceable per user)
  CREATE TABLE IF NOT EXISTS message_reactions (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(message_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_reactions_conv_msg ON message_reactions(conversation_id, message_id);

  -- Additive table: resumable chunked uploads (no whole-file RAM buffering)
  CREATE TABLE IF NOT EXISTS resumable_uploads (
    id TEXT PRIMARY KEY,
    uploader_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    original_ext TEXT NOT NULL,
    mime_category TEXT NOT NULL CHECK (mime_category IN ('image', 'document')),
    expected_encrypted_size INTEGER NOT NULL,
    uploaded_bytes INTEGER NOT NULL DEFAULT 0,
    chunk_size INTEGER NOT NULL,
    total_chunks INTEGER NOT NULL,
    next_chunk_index INTEGER NOT NULL DEFAULT 0,
    temp_filename TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    sender_public_key TEXT NOT NULL,
    encrypted_meta TEXT NOT NULL,
    encrypted_meta_iv TEXT NOT NULL,
    reply_to_id TEXT,
    client_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'completed', 'cancelled', 'failed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_resumable_uploads_user ON resumable_uploads(uploader_id, status);

  -- Additive table: storage errors & failed upload audit logs (metadata-safe)
  CREATE TABLE IF NOT EXISTS storage_errors (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
    username TEXT,
    conversation_id TEXT,
    error_code TEXT NOT NULL,
    error_message TEXT NOT NULL,
    file_name TEXT,
    attempted_bytes INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_storage_errors_created ON storage_errors(created_at DESC);

  -- Additive table: Web Push notification subscriptions per user device
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    device_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
`);

ensureColumn('call_logs', 'offer_sdp', 'TEXT');
ensureColumn('call_logs', 'answer_sdp', 'TEXT');
ensureColumn('call_logs', 'caller_ice_json', 'TEXT');
ensureColumn('call_logs', 'callee_ice_json', 'TEXT');
ensureColumn('call_logs', 'caller_cleared', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('call_logs', 'callee_cleared', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('resumable_uploads', 'recovery_ciphertext', 'TEXT');
ensureColumn('user_conversation_prefs', 'is_marked_unread', 'INTEGER NOT NULL DEFAULT 0');

// Initialize default platform settings non-destructively (existing settings untouched)
const now = new Date().toISOString();
const initSetting = db.prepare(
  'INSERT OR IGNORE INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)'
);

const defaultSettings: [string, string][] = [
  ['registration_enabled', 'true'],
  ['messaging_enabled', 'true'],
  ['voice_calls_enabled', 'true'],
  ['turn_relay_enabled', 'true'],
  ['turn_quota_gb', '20'],
  ['turn_safety_buffer_gb', '1'],
  ['turn_warn_80_enabled', 'true'],
  ['turn_warn_90_enabled', 'true'],
  ['turn_auto_disabled_by_quota', 'false'],
  ['turn_last_usage_gb', ''],
  ['turn_last_cycle_reset_at', ''],
  ['turn_last_cycle_key', ''],
  ['turn_last_checked_at', ''],
  ['metered_realtime_enabled', 'true'],
  ['meter_rt_force_websocket', 'false'],
  ['meter_rt_quota_msgs', '100000'],
  ['meter_rt_buffer_msgs', '5000'],
  ['meter_rt_warn_80_enabled', 'true'],
  ['meter_rt_warn_90_enabled', 'true'],
  ['meter_rt_auto_disabled_by_quota', 'false'],
  ['meter_rt_last_usage_msgs', ''],
  ['meter_rt_last_period_start', ''],
  ['meter_rt_last_period_end', ''],
  ['meter_rt_last_cycle_reset_at', ''],
  ['meter_rt_last_checked_at', ''],
  ['attachments_enabled', 'true'],
  ['image_uploads_enabled', 'true'],
  ['document_uploads_enabled', 'true'],
  ['premium_storage_enabled', 'true'],
  ['premium_privileges_enabled', 'true'],
  ['read_receipts_enabled', 'true'],
  ['typing_indicators_enabled', 'true'],
  ['online_status_enabled', 'true'],
  ['last_seen_enabled', 'true'],
  ['profile_photo_uploads_enabled', 'true'],
  ['user_search_enabled', 'true'],
  ['invite_links_enabled', 'true'],
  ['message_editing_enabled', 'true'],
  ['message_deletion_enabled', 'true'],
  ['delete_for_everyone_enabled', 'true'],
  ['user_reports_enabled', 'true'],
  ['user_blocking_enabled', 'true'],
  ['maintenance_mode', 'false'],
  ['pwa_install_enabled', 'true'],
  ['p2p_buddy_enabled', 'true'],
  ['miko_voice_enabled', 'true'],
  ['miko_voice_daily_minutes', '10'],
  ['miko_voice_max_call_minutes', '10'],
  ['miko_voice_silence_seconds', '30'],
  ['miko_voice_pitch_en', '1.06'],
  ['miko_voice_pitch_other', '1.06'],
  ['free_storage_quota_mb', '900'],
  ['free_max_file_size_mb', '10'],
  ['premium_max_file_size_mb', '5120'],
  ['max_avatar_size_mb', '2'],
  ['platform_storage_cap_mb', '0'],
  ['max_file_size_mb', '10'],
  ['total_storage_quota_mb', '900'],
  ['maintenance_banner', ''],
];

for (const [k, v] of defaultSettings) {
  initSetting.run(k, v, now);
}

// Seed default /khuljasimsim admin credentials once if not present in DB
db.prepare(
  `INSERT OR IGNORE INTO admin_credentials (id, admin_email, password_hash, created_at, updated_at)
   VALUES (1, ?, ?, ?, ?)`
).run(
  'meerweb@gmail.com',
  'ff5cbf62bca9d49991624e499f47235f:d4e2cb01b211c71162e1ab0b6a757779d8da06e2a58ee4d8af92f742667cca7bb49f5f9cf5614d4d79dfa97a020b263e55420b6cfe64ecf863ba5eb7ef77c8ae',
  now,
  now
);

// AI Translate (Immersion Translate EPUB Studio): timed single-use access codes & per-device isolated jobs
db.exec(`
  CREATE TABLE IF NOT EXISTS translate_access_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    tier TEXT NOT NULL CHECK (tier IN ('pro', 'lite_pro', 'lite_max', 'spitze', 'bunny', 'poop', 'nova') OR tier GLOB 'custom_[a-z0-9_]*'),
    duration_minutes INTEGER NOT NULL DEFAULT 10,
    label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('draft', 'live', 'revoked')),
    redeemed_by_device_hash TEXT,
    redeemed_at TEXT,
    expires_at TEXT,
    assigned_user_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_translate_codes_device ON translate_access_codes(redeemed_by_device_hash);
  CREATE INDEX IF NOT EXISTS idx_translate_codes_code ON translate_access_codes(code);

  CREATE TABLE IF NOT EXISTS translate_jobs (
    id TEXT PRIMARY KEY,
    owner_device_hash TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    is_sample INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT 'Unknown Author',
    detected_language TEXT NOT NULL DEFAULT 'English',
    source_language TEXT NOT NULL DEFAULT 'auto',
    target_language TEXT NOT NULL DEFAULT 'German',
    mode TEXT CHECK (mode IN ('bilingual', 'only')),
    engine_tier TEXT CHECK (engine_tier IS NULL OR engine_tier IN ('pro', 'lite_pro', 'lite_max', 'spitze', 'bunny', 'poop', 'nova') OR engine_tier GLOB 'custom_[a-z0-9_]*'),
    status TEXT NOT NULL DEFAULT 'parsed' CHECK (status IN ('parsed', 'running', 'paused', 'completed', 'failed', 'cancelled')),
    phase TEXT NOT NULL DEFAULT 'ready',
    total_chapters INTEGER NOT NULL DEFAULT 0,
    completed_chapters INTEGER NOT NULL DEFAULT 0,
    total_paragraphs INTEGER NOT NULL DEFAULT 0,
    completed_paragraphs INTEGER NOT NULL DEFAULT 0,
    asset_counts_json TEXT NOT NULL DEFAULT '{}',
    cover_href TEXT,
    book_context_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    owner_user_id TEXT,
    b2_file_id TEXT,
    b2_file_name TEXT,
    b2_bucket_id TEXT,
    b2_cloud_status TEXT NOT NULL DEFAULT 'none',
    b2_uploaded_at TEXT,
    b2_expires_at TEXT,
    retention_days INTEGER,
    account_tier_at_export TEXT,
    b2_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_translate_jobs_owner ON translate_jobs(owner_device_hash, updated_at DESC);

  -- Strictly 1 free daily "Poop💩 (beta)" key per user per UTC day (1h Basic, 2h Premium)
  CREATE TABLE IF NOT EXISTS translate_poop_daily_claims (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    claim_day TEXT NOT NULL,
    code_id TEXT NOT NULL,
    code TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    is_premium_at_claim INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, claim_day)
  );
  CREATE INDEX IF NOT EXISTS idx_poop_daily_user_day ON translate_poop_daily_claims(user_id, claim_day);
`);

// Safely migrate existing SQLite translate tables when adding new engine tiers (e.g. 'spitze', 'bunny', 'poop', 'nova')
{
  ensureColumn('translate_access_codes', 'assigned_user_id', 'TEXT');

  const codeTbl = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'translate_access_codes'")
    .get() as { sql?: string } | undefined;
  if (
    codeTbl?.sql &&
    (!codeTbl.sql.includes("'spitze'") ||
      !codeTbl.sql.includes("'bunny'") ||
      !codeTbl.sql.includes("'poop'") ||
      !codeTbl.sql.includes("'nova'") ||
      !codeTbl.sql.includes('custom_'))
  ) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE translate_access_codes_new (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        tier TEXT NOT NULL CHECK (tier IN ('pro', 'lite_pro', 'lite_max', 'spitze', 'bunny', 'poop', 'nova') OR tier GLOB 'custom_[a-z0-9_]*'),
        duration_minutes INTEGER NOT NULL DEFAULT 10,
        label TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('draft', 'live', 'revoked')),
        redeemed_by_device_hash TEXT,
        redeemed_at TEXT,
        expires_at TEXT,
        assigned_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO translate_access_codes_new (
        id, code, tier, duration_minutes, label, status, redeemed_by_device_hash,
        redeemed_at, expires_at, assigned_user_id, created_at, updated_at
      )
      SELECT id, code, tier, duration_minutes, label, status, redeemed_by_device_hash,
             redeemed_at, expires_at, assigned_user_id, created_at, updated_at
      FROM translate_access_codes;
      DROP TABLE translate_access_codes;
      ALTER TABLE translate_access_codes_new RENAME TO translate_access_codes;
      CREATE INDEX IF NOT EXISTS idx_translate_codes_device ON translate_access_codes(redeemed_by_device_hash);
      CREATE INDEX IF NOT EXISTS idx_translate_codes_code ON translate_access_codes(code);
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
  }

  // Ensure additive cloud columns exist before any translate_jobs migration copy
  ensureColumn('translate_jobs', 'owner_user_id', 'TEXT');
  ensureColumn('translate_jobs', 'b2_file_id', 'TEXT');
  ensureColumn('translate_jobs', 'b2_file_name', 'TEXT');
  ensureColumn('translate_jobs', 'b2_bucket_id', 'TEXT');
  ensureColumn('translate_jobs', 'b2_cloud_status', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn('translate_jobs', 'b2_uploaded_at', 'TEXT');
  ensureColumn('translate_jobs', 'b2_expires_at', 'TEXT');
  ensureColumn('translate_jobs', 'retention_days', 'INTEGER');
  ensureColumn('translate_jobs', 'account_tier_at_export', 'TEXT');
  ensureColumn('translate_jobs', 'b2_error', 'TEXT');

  const jobsTbl = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'translate_jobs'")
    .get() as { sql?: string } | undefined;
  if (
    jobsTbl?.sql &&
    (!jobsTbl.sql.includes("'spitze'") ||
      !jobsTbl.sql.includes("'bunny'") ||
      !jobsTbl.sql.includes("'poop'") ||
      !jobsTbl.sql.includes("'nova'") ||
      !jobsTbl.sql.includes('custom_') ||
      jobsTbl.sql.includes("DEFAULT 'Urdu'"))
  ) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE translate_jobs_new (
        id TEXT PRIMARY KEY,
        owner_device_hash TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        is_sample INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT 'Unknown Author',
        detected_language TEXT NOT NULL DEFAULT 'English',
        source_language TEXT NOT NULL DEFAULT 'auto',
        target_language TEXT NOT NULL DEFAULT 'German',
        mode TEXT CHECK (mode IN ('bilingual', 'only')),
        engine_tier TEXT CHECK (engine_tier IS NULL OR engine_tier IN ('pro', 'lite_pro', 'lite_max', 'spitze', 'bunny', 'poop', 'nova') OR engine_tier GLOB 'custom_[a-z0-9_]*'),
        status TEXT NOT NULL DEFAULT 'parsed' CHECK (status IN ('parsed', 'running', 'paused', 'completed', 'failed', 'cancelled')),
        phase TEXT NOT NULL DEFAULT 'ready',
        total_chapters INTEGER NOT NULL DEFAULT 0,
        completed_chapters INTEGER NOT NULL DEFAULT 0,
        total_paragraphs INTEGER NOT NULL DEFAULT 0,
        completed_paragraphs INTEGER NOT NULL DEFAULT 0,
        asset_counts_json TEXT NOT NULL DEFAULT '{}',
        cover_href TEXT,
        book_context_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT,
        owner_user_id TEXT,
        b2_file_id TEXT,
        b2_file_name TEXT,
        b2_bucket_id TEXT,
        b2_cloud_status TEXT NOT NULL DEFAULT 'none',
        b2_uploaded_at TEXT,
        b2_expires_at TEXT,
        retention_days INTEGER,
        account_tier_at_export TEXT,
        b2_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO translate_jobs_new (
        id, owner_device_hash, file_name, file_size_bytes, is_sample, title, author,
        detected_language, source_language, target_language, mode, engine_tier,
        status, phase, total_chapters, completed_chapters, total_paragraphs, completed_paragraphs,
        asset_counts_json, cover_href, book_context_json, error_message,
        owner_user_id, b2_file_id, b2_file_name, b2_bucket_id, b2_cloud_status,
        b2_uploaded_at, b2_expires_at, retention_days, account_tier_at_export, b2_error,
        created_at, updated_at
      )
      SELECT id, owner_device_hash, file_name, file_size_bytes, is_sample, title, author,
             detected_language, source_language, target_language, mode, engine_tier,
             status, phase, total_chapters, completed_chapters, total_paragraphs, completed_paragraphs,
             asset_counts_json, cover_href, book_context_json, error_message,
             owner_user_id, b2_file_id, b2_file_name, b2_bucket_id, b2_cloud_status,
             b2_uploaded_at, b2_expires_at, retention_days, account_tier_at_export, b2_error,
             created_at, updated_at
      FROM translate_jobs;
      DROP TABLE translate_jobs;
      ALTER TABLE translate_jobs_new RENAME TO translate_jobs;
      CREATE INDEX IF NOT EXISTS idx_translate_jobs_owner ON translate_jobs(owner_device_hash, updated_at DESC);
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_translate_jobs_owner_user ON translate_jobs(owner_user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_translate_jobs_b2_expiry ON translate_jobs(b2_expires_at);

  -- Additive table: native Android APK FCM tokens per user & device (separate from Web Push)
  CREATE TABLE IF NOT EXISTS fcm_device_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    fcm_token TEXT NOT NULL UNIQUE,
    device_id TEXT,
    package_name TEXT NOT NULL DEFAULT 'com.p2pchats.app',
    platform TEXT NOT NULL DEFAULT 'android',
    app_version TEXT,
    device_label TEXT,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fcm_tokens_user ON fcm_device_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_fcm_tokens_device ON fcm_device_tokens(device_id);
  CREATE INDEX IF NOT EXISTS idx_fcm_tokens_last_seen ON fcm_device_tokens(last_seen_at);

  -- Additive table: p2p Exclusives custom inline emoji catalog & cached assets
  CREATE TABLE IF NOT EXISTS p2p_exclusive_emojis (
    id TEXT PRIMARY KEY,
    shortcode TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Brands',
    keywords TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT 'image/webp',
    image_filename TEXT NOT NULL,
    image_data_base64 TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_beta INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_exclusives_sort ON p2p_exclusive_emojis(sort_order ASC, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_exclusives_active ON p2p_exclusive_emojis(is_active, sort_order ASC);

  -- Additive table: strict 24-hour rolling cooldown & anti-laundering ledger for free Poop keys
  CREATE TABLE IF NOT EXISTS translate_free_cooldowns (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    device_hash TEXT,
    ip_hash TEXT,
    code_id TEXT NOT NULL,
    action_type TEXT NOT NULL CHECK (action_type IN ('claimed', 'redeemed')),
    cooldown_until TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_free_cooldown_user ON translate_free_cooldowns(user_id, cooldown_until DESC);
  CREATE INDEX IF NOT EXISTS idx_free_cooldown_device ON translate_free_cooldowns(device_hash, cooldown_until DESC);
  CREATE INDEX IF NOT EXISTS idx_free_cooldown_ip ON translate_free_cooldowns(ip_hash, cooldown_until DESC);
`);

ensureColumn('profiles', 'signup_ip_hash', 'TEXT');
ensureColumn('profiles', 'signup_device_hash', 'TEXT');
ensureColumn('translate_access_codes', 'redeemed_by_user_id', 'TEXT');
ensureColumn('translate_access_codes', 'redeemed_ip_hash', 'TEXT');
ensureColumn('translate_poop_daily_claims', 'device_hash', 'TEXT');
ensureColumn('translate_poop_daily_claims', 'ip_hash', 'TEXT');
ensureColumn('translate_poop_daily_claims', 'redeemed_at', 'TEXT');
ensureColumn('translate_poop_daily_claims', 'cooldown_until', 'TEXT');

db.exec(`
  CREATE TABLE IF NOT EXISTS miko_voice_usage (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    seconds INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, day)
  );
  CREATE INDEX IF NOT EXISTS idx_miko_voice_usage_day ON miko_voice_usage(day);
`);

