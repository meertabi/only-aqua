/**
 * Client-side validation helpers synchronized verbatim with
 * firebase-blueprint.json and firestore.rules constraints.
 */
export const ID_PATTERN = /^[a-zA-Z0-9_\-]+$/;
export const MAX_ID_LENGTH = 128;
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_TITLE_LENGTH = 300;
export const MAX_AUTHOR_LENGTH = 200;
export const MAX_LOCATION_LENGTH = 500;
export const MAX_CHAPTER_LENGTH = 200;
export const MAX_FONT_FAMILY_LENGTH = 80;

export const ALLOWED_FORMATS = ['epub', 'pdf', 'mobi', 'azw3', 'fb2', 'cbz', 'txt'] as const;
export const ALLOWED_STATUSES = ['new', 'reading', 'finished'] as const;
export const ALLOWED_THEMES = ['light', 'sepia', 'dark', 'black'] as const;

export type AllowedFormat = (typeof ALLOWED_FORMATS)[number];
export type AllowedStatus = (typeof ALLOWED_STATUSES)[number];
export type AllowedTheme = (typeof ALLOWED_THEMES)[number];

export function isValidFirestoreId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= MAX_ID_LENGTH && ID_PATTERN.test(id);
}

export function sanitizeString(value: string, maxLength: number): string {
  return String(value ?? '').slice(0, maxLength);
}

export function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return 18;
  return Math.max(10, Math.min(48, value));
}

export function validateBookPayload(input: {
  ownerId: string;
  bookHash: string;
  title: string;
  author: string;
  format: string;
  status: string;
  progress: number;
  location?: string;
  chapter?: string;
}): boolean {
  if (!isValidFirestoreId(input.ownerId)) return false;
  if (!isValidFirestoreId(input.bookHash)) return false;
  if (input.title.length > MAX_TITLE_LENGTH) return false;
  if (input.author.length > MAX_AUTHOR_LENGTH) return false;
  if (!ALLOWED_FORMATS.includes(input.format as AllowedFormat)) return false;
  if (!ALLOWED_STATUSES.includes(input.status as AllowedStatus)) return false;
  if (!Number.isFinite(input.progress) || input.progress < 0 || input.progress > 1) return false;
  if (input.location !== undefined && input.location.length > MAX_LOCATION_LENGTH) return false;
  if (input.chapter !== undefined && input.chapter.length > MAX_CHAPTER_LENGTH) return false;
  return true;
}
