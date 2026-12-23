export const USERNAME_REGEX = /^[a-zA-Z0-9_]{4,32}$/;

export function validateUsernameInput(username: string): string | null {
  const trimmed = username.trim();
  if (trimmed.length < 4) return 'Username must be at least 4 characters.';
  if (trimmed.length > 32) return 'Username must be 32 characters or fewer.';
  if (!USERNAME_REGEX.test(trimmed)) {
    return 'Only letters, numbers, and underscores (_) are allowed.';
  }
  return null;
}

export interface PasswordCheckResult {
  minLength: boolean;
  hasUpper: boolean;
  hasLower: boolean;
  hasNumber: boolean;
  hasSpecial: boolean;
  isValid: boolean;
}

export function evaluatePasswordStrength(password: string): PasswordCheckResult {
  const minLength = password.length >= 8;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSpecial = /[^A-Za-z0-9]/.test(password);
  return {
    minLength,
    hasUpper,
    hasLower,
    hasNumber,
    hasSpecial,
    isValid: minLength && hasUpper && hasLower && hasNumber && hasSpecial,
  };
}

const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
]);

export function validateUploadFile(
  file: File,
  maxMb = 10,
  tierLabel: 'Free' | 'Premium' = 'Free'
): { valid: boolean; error?: string; ext: string; category: 'image' | 'document' } {
  const name = file.name || '';
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';

  if (file.size <= 0) {
    return { valid: false, error: 'Selected file is empty.', ext, category: 'document' };
  }
  if (file.size > maxMb * 1024 * 1024) {
    const limitDisplay = maxMb >= 1024 ? `${(maxMb / 1024).toFixed(2)} GB` : `${maxMb} MB`;
    return {
      valid: false,
      error: `File size exceeds your ${tierLabel} single-file limit of ${limitDisplay}.`,
      ext,
      category: 'document',
    };
  }

  const category = IMAGE_EXTENSIONS.has(ext) ? 'image' : 'document';
  return { valid: true, ext, category };
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.3gp']);
const DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.csv',
  '.md',
  '.epub',
  '.json',
  '.xml',
  '.rtf',
]);

export function classifyMediaCategory(
  mimeType?: string | null,
  ext?: string | null,
  serverCategory?: 'image' | 'document'
): 'image' | 'video' | 'document' | 'other' {
  const mime = (mimeType || '').toLowerCase();
  const cleanExt = (ext || '').toLowerCase();
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(cleanExt) || serverCategory === 'image') {
    return 'image';
  }
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(cleanExt)) {
    return 'video';
  }
  if (
    mime.startsWith('text/') ||
    mime.includes('pdf') ||
    mime.includes('word') ||
    mime.includes('sheet') ||
    mime.includes('presentation') ||
    mime.includes('epub') ||
    DOCUMENT_EXTENSIONS.has(cleanExt)
  ) {
    return 'document';
  }
  return serverCategory === 'document' && !cleanExt ? 'document' : 'other';
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatChatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatRelativeLastSeen(iso: string | null): string {
  if (!iso) return 'Last seen hidden';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Offline';
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'Last seen just now';
  if (diffSec < 3600) return `Last seen ${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `Last seen today at ${formatChatTimestamp(iso)}`;
  return `Last seen ${d.toLocaleDateString()} at ${formatChatTimestamp(iso)}`;
}
