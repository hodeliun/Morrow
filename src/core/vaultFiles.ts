import type { PropType } from './model';
import { basename, isHiddenPath, isImagePath, isInTrash } from './vault/paths';

export type VaultFilePropType = 'file' | 'image';

export const MAX_VAULT_FILE_PATH_LENGTH = 500;
export const MAX_VAULT_CATALOG_RESOURCE_PATH_BYTES = 4096;
export const MAX_VAULT_CATALOG_IMAGE_PATH_BYTES = MAX_VAULT_CATALOG_RESOURCE_PATH_BYTES;
export const MAX_VAULT_CATALOG_PDF_PATH_BYTES = MAX_VAULT_CATALOG_RESOURCE_PATH_BYTES;
export const MAX_VAULT_CATALOG_MEDIA_PATH_BYTES = MAX_VAULT_CATALOG_RESOURCE_PATH_BYTES;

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
function validateRelativeVaultFilePath(
  raw: string,
  options: { readonly trim: boolean; readonly maxLength: number; readonly measureBytes?: boolean },
): VaultFilePathCheck {
  if (/[\0\r\n\t]/.test(raw)) return { ok: false, reason: 'unsafe' };
  const value = options.trim ? raw.trim() : raw;
  if (!value) return { ok: false, reason: 'empty' };
  const length = options.measureBytes ? new TextEncoder().encode(value).byteLength : value.length;
  if (length > options.maxLength) return { ok: false, reason: 'too-long' };
  if (
    value.includes('\\') ||
    value.startsWith('/') ||
    SCHEME_PREFIX.test(value) ||
    WINDOWS_DRIVE_PREFIX.test(value)
  ) {
    return { ok: false, reason: 'unsafe' };
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, reason: 'unsafe' };
  }
  if (isHiddenPath(value) || isInTrash(value)) return { ok: false, reason: 'unsafe' };

  try {
    const decoded = decodeURIComponent(value);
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

  return { ok: true, value };
}

export function validateVaultFilePath(raw: string): VaultFilePathCheck {
  return validateRelativeVaultFilePath(raw, { trim: true, maxLength: MAX_VAULT_FILE_PATH_LENGTH });
}

/** Validate an exact catalog image path against the native bridge's UTF-8 byte limit. */
export function validateVaultCatalogImagePath(raw: string): VaultFilePathCheck {
  return validateRelativeVaultFilePath(raw, {
    trim: false,
    maxLength: MAX_VAULT_CATALOG_IMAGE_PATH_BYTES,
    measureBytes: true,
  });
}

/** Validate an exact catalog PDF path against the native bridge's UTF-8 byte limit. */
export function validateVaultCatalogPdfPath(raw: string): VaultFilePathCheck {
  return validateRelativeVaultFilePath(raw, {
    trim: false,
    maxLength: MAX_VAULT_CATALOG_PDF_PATH_BYTES,
    measureBytes: true,
  });
}

/** Validate an exact catalog audio/video path against the native bridge's UTF-8 byte limit. */
export function validateVaultCatalogMediaPath(raw: string): VaultFilePathCheck {
  return validateRelativeVaultFilePath(raw, {
    trim: false,
    maxLength: MAX_VAULT_CATALOG_MEDIA_PATH_BYTES,
    measureBytes: true,
  });
}

export function vaultFileLabel(path: string): string {
  const clean = path.trim();
  if (!clean) return '';
  return basename(clean) || clean;
}

export function isVaultImageFile(path: string, mimeType?: string): boolean {
  return isImagePath(path) || Boolean(mimeType?.toLowerCase().startsWith('image/'));
}
