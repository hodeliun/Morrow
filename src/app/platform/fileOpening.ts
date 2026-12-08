export const FILE_OPEN_MODES = ['internal', 'system', 'application'] as const;
export type FileOpenMode = (typeof FILE_OPEN_MODES)[number];
export type InternalFileViewer = 'image' | 'audio' | 'video' | 'pdf' | 'text';

export interface FileOpenPreference {
  mode: FileOpenMode;
  // An identifier returned by the native association picker. The native opener verifies it again.
  applicationId?: string;
}

export interface OpenApplication {
  id: string;
  name: string;
}

export interface FileOpenRoute {
  preference: FileOpenPreference;
  internalViewer: InternalFileViewer | null;
}

const EXTENSION_KEY = /^[a-z0-9][a-z0-9_-]{0,15}$/;
const MAX_PREFERENCES = 100;
const MAX_APPLICATION_ID_LENGTH = 2048;

export function normalizeFileExtension(pathOrExtension: string): string {
  const value = pathOrExtension.trim();
  const leaf = value.split(/[\\/]/).at(-1) ?? '';
  const dot = leaf.lastIndexOf('.');
  if (dot < 0 && /[\\/]/.test(value)) return '';
  // A lone leading dot names a hidden file, not an extension.
  if (dot === 0 && !leaf.slice(1).includes('.') && /[\\/]/.test(value)) return '';
  return normalizeExtensionKey(dot >= 0 ? leaf.slice(dot + 1) : leaf);
}

export function normalizeExtensionKey(value: string): string {
  const key = value.trim().replace(/^\./, '').toLowerCase();
  return EXTENSION_KEY.test(key) ? key : '';
}

export function normalizeFileOpenPreferences(raw: unknown): Record<string, FileOpenPreference> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, FileOpenPreference> = {};
  for (const [rawExtension, value] of Object.entries(raw).slice(0, MAX_PREFERENCES)) {
    const extension = normalizeExtensionKey(rawExtension);
    if (!extension || result[extension] || !value || typeof value !== 'object') continue;
    const candidate = value as Partial<FileOpenPreference>;
    if (!FILE_OPEN_MODES.includes(candidate.mode as FileOpenMode)) continue;
    const mode = candidate.mode as FileOpenMode;
    if (mode !== 'application') {
      result[extension] = { mode };
      continue;
    }
    const applicationId = candidate.applicationId;
    if (
      typeof applicationId === 'string' &&
      applicationId.trim().length > 0 &&
      applicationId.length <= MAX_APPLICATION_ID_LENGTH &&
      !applicationId
        .split('')
        .some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f)
    ) {
      result[extension] = { mode, applicationId: applicationId.trim() };
    } else {
      result[extension] = { mode };
    }
  }
  return result;
}

export function fileOpenPreferenceFor(
  pathOrExtension: string,
  preferences: Record<string, FileOpenPreference>,
): FileOpenPreference {
  const extension = normalizeFileExtension(pathOrExtension);
  return preferences[extension] ?? { mode: 'system' };
}

export function resolveFileOpenRoute(
  pathOrExtension: string,
  preferences: Record<string, FileOpenPreference>,
): FileOpenRoute {
  const preference = fileOpenPreferenceFor(pathOrExtension, preferences);
  return {
    preference,
    internalViewer: preference.mode === 'internal' ? internalViewerForExtension(pathOrExtension) : null,
  };
}

export function internalViewerForExtension(pathOrExtension: string): InternalFileViewer | null {
  const extension = normalizeFileExtension(pathOrExtension);
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'heic'].includes(extension))
    return 'image';
  if (['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac', 'aac', 'opus', 'weba'].includes(extension)) return 'audio';
  if (['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv'].includes(extension)) return 'video';
  if (extension === 'pdf') return 'pdf';
  if (['txt', 'md', 'markdown', 'csv', 'json', 'xml'].includes(extension)) return 'text';
  return null;
}
