import type { PropType } from './model';
import { basename, isHiddenPath, isImagePath, isInTrash } from './vault/paths';

export type VaultFilePropType = 'file' | 'image';

export const MAX_VAULT_FILE_PATH_LENGTH = 500;

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PREFIX = /^[a-z]:/i;

export function isVaultFilePropType(type: PropType | string): type is VaultFilePropType {
  return type === 'file' || type === 'image';
}

export type VaultFilePathCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: 'empty' | 'too-long' | 'unsafe' };

/**
 * Validate and normalize a cell path so only safe relative paths inside the current vault are accepted.
 * Rejects path traversal (`../`), absolute paths (`C:\...`, `/etc/...`), URL schemes (`file://`,
 * `javascript:`, `https:`), backslashes, control characters, and hidden `.morrow`/`.trash` paths.
 */
export function validateVaultFilePath(raw: string): VaultFilePathCheck {
  if (/[\0\r\n\t]/.test(raw)) return { ok: false, reason: 'unsafe' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length > MAX_VAULT_FILE_PATH_LENGTH) return { ok: false, reason: 'too-long' };
  if (
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    SCHEME_PREFIX.test(trimmed) ||
    WINDOWS_DRIVE_PREFIX.test(trimmed)
  ) {
    return { ok: false, reason: 'unsafe' };
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, reason: 'unsafe' };
  }
  if (isHiddenPath(trimmed) || isInTrash(trimmed)) return { ok: false, reason: 'unsafe' };

  try {
    const decoded = decodeURIComponent(trimmed);
    if (
      /[\0\r\n\t\\]/.test(decoded) ||
      decoded.startsWith('/') ||
      SCHEME_PREFIX.test(decoded) ||
      WINDOWS_DRIVE_PREFIX.test(decoded) ||
      decoded.split('/').some((segment) => segment === '.' || segment === '..') ||
      isHiddenPath(decoded) ||
      isInTrash(decoded)
    ) {
      return { ok: false, reason: 'unsafe' };
    }
  } catch {
    // Non-URI percent characters in literal file names stay valid as long as raw segments are safe.
  }

  return { ok: true, value: trimmed };
}

export function vaultFileLabel(path: string): string {
  const clean = path.trim();
  if (!clean) return '';
  return basename(clean) || clean;
}

export function isVaultImageFile(path: string, mimeType?: string): boolean {
  return isImagePath(path) || Boolean(mimeType?.toLowerCase().startsWith('image/'));
}
