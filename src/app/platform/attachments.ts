import type { FileId, FileMeta, PageId } from '../../core/model';
import { isVaultImageFile, validateVaultFilePath, vaultFileLabel } from '../../core/vaultFiles';
import type { StoredFile } from '../../storage/repository';
import type { AttachmentLayout } from '../../core/vault/paths';
import type { WorkspaceSession } from '../../storage/session';
import { t } from '../i18n';
import { openDialog, toast } from '../ui';
import { activeRoute } from '../router';
import {
  getSession,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
} from '../workspace';
import { desktop } from './desktop';
import { newId, saveFile } from './files';
import { getPreferences } from './preferences';
import { resolveFileOpenRoute } from './fileOpening';
import type { FileOpenPreference } from './fileOpening';

export const MAX_FILE_BYTES = 100 * 1024 * 1024;

export interface VaultFileResolution {
  readonly exists: boolean;
  readonly path: string;
  readonly label: string;
  readonly isImage: boolean;
  readonly url: string | null;
}

export type VaultFileOpener = (
  path: string,
  url: string | null,
  preference?: FileOpenPreference,
) => boolean | void | Promise<boolean | void>;

let vaultFileOpener: VaultFileOpener | null = null;

/** Registers a host/test callback invoked when opening a validated vault-scoped file or image cell. */
export function registerVaultFileOpener(opener: VaultFileOpener | null): () => void {
  vaultFileOpener = opener;
  return () => {
    if (vaultFileOpener === opener) vaultFileOpener = null;
  };
}

function tryGetSession(): WorkspaceSession | null {
  try {
    return getSession();
  } catch {
    return null;
  }
}

const urls = new WeakMap<WorkspaceSession, Map<FileId, Promise<string | null>>>();

// files in a vault load straight from disk, browser storage hands out object urls created once per file
export function fileUrl(id: FileId, targetSession?: WorkspaceSession): Promise<string | null> {
  const session = targetSession ?? getSession();
  const direct = session.fileUrl(id);
  if (direct) return Promise.resolve(direct);
  let sessionUrls = urls.get(session);
  if (!sessionUrls) {
    sessionUrls = new Map();
    urls.set(session, sessionUrls);
  }
  let url = sessionUrls.get(id);
  if (!url) {
    url = session
      .getFile(id)
      .then((file) => (file ? URL.createObjectURL(new Blob([file.data], { type: file.meta.type })) : null))
      .catch(() => null);
    sessionUrls.set(id, url);
  }
  return url;
}

/**
 * Resolves a cell's vault-relative file path strictly within the active vault.
 * Returns `null` for traversal, absolute paths, or URL schemes; returns `exists: false` when missing on disk.
 */
export async function resolveVaultFileInfo(
  path: string,
  targetSession?: WorkspaceSession,
): Promise<VaultFileResolution | null> {
  const checked = validateVaultFilePath(path);
  if (!checked.ok) return null;
  const session = targetSession ?? tryGetSession();
  if (!session) return null;
  const workspaceGeneration = getWorkspaceSessionGeneration();
  const isCurrent = () => isCurrentWorkspaceSession(session, workspaceGeneration);
  if (!isCurrent()) return null;
  const exists = await session.hasVaultFile(checked.value).catch(() => false);
  if (!isCurrent()) return null;
  const resolvedRaw = session.currentFileId(checked.value);
  const resolved = validateVaultFilePath(resolvedRaw);
  if (!resolved.ok) return null;
  const isImage = isVaultImageFile(resolved.value);
  const url = exists && isImage ? await fileUrl(resolved.value, session) : null;
  if (!isCurrent()) return null;
  return {
    exists,
    path: resolved.value,
    label: vaultFileLabel(resolved.value),
    isImage,
    url,
  };
}

/** Opens a validated file inside the current vault without leaving the vault boundary. */
export async function openVaultFile(
  path: string,
  targetSession?: WorkspaceSession,
): Promise<boolean> {
  const checked = validateVaultFilePath(path);
  if (!checked.ok) return false;
  const session = targetSession ?? tryGetSession();
  if (!session) return false;
  const workspaceGeneration = getWorkspaceSessionGeneration();
  const isCurrent = () => isCurrentWorkspaceSession(session, workspaceGeneration);
  if (!isCurrent()) return false;
  const nativeGeneration = desktop?.vault?.currentGeneration?.() ?? null;
  const resolvedRaw = session.currentFileId(checked.value);
  const resolved = validateVaultFilePath(resolvedRaw);
  if (!resolved.ok) return false;
  // Keep the profile choice from the click even if the user changes that extension while reads are pending.
  const route = resolveFileOpenRoute(resolved.value, getPreferences().fileOpenPreferences);
  const preference = route.preference;
  const exists = await session.hasVaultFile(checked.value).catch(() => false);
  if (!isCurrent()) return false;
  if (!exists) {
    toast(t('toasts.fileMissing'), { tone: 'error' });
    return false;
  }
  const url = await fileUrl(resolved.value, session);
  if (!isCurrent()) return false;
  if (vaultFileOpener) {
    const outcome = await vaultFileOpener(resolved.value, url, preference);
    return isCurrent() && outcome !== false;
  }

  if (route.preference.mode === 'internal') {
    const viewer = route.internalViewer;
    if (!viewer) {
      toast(t('settings.general.fileOpening.internalUnavailable'), { tone: 'error' });
      return false;
    }
    const stored = await session.getFile(resolved.value).catch(() => null);
    if (!isCurrent()) return false;
    if (!stored) {
      toast(t('toasts.fileMissing'), { tone: 'error' });
      return false;
    }
    const maxBytes = viewer === 'text' ? 5 * 1024 * 1024 : MAX_FILE_BYTES;
    if (stored.data.byteLength > maxBytes) {
      toast(t('settings.general.fileOpening.previewTooLarge'), { tone: 'error' });
      return false;
    }
    openDialog({ kind: 'filePreview', file: stored, session, workspaceGeneration, viewer });
    return true;
  }

  if (desktop?.vault?.openFile) {
    const applicationId = preference.mode === 'application' ? preference.applicationId : undefined;
    if (preference.mode === 'application' && !applicationId) {
      toast(t('settings.general.fileOpening.openUnavailable'), { tone: 'error' });
      return false;
    }
    const result = await desktop.vault.openFile(resolved.value, applicationId, nativeGeneration);
    if (!isCurrent()) return false;
    if (result.status === 'opened') return true;
    const message =
      result.status === 'invalidResource'
        ? t('settings.general.fileOpening.fileTypeUnavailable')
        : preference.mode === 'application'
          ? t('settings.general.fileOpening.openUnavailable')
          : result.status === 'noAssociation'
            ? t('settings.general.fileOpening.noSystemAssociation')
            : t('vaultCatalog.actionFailed');
    toast(
      message,
      { tone: 'error' },
    );
    return false;
  }
  if (preference.mode === 'application') {
    toast(t('settings.general.fileOpening.openUnavailable'), { tone: 'error' });
    return false;
  }
  const stored = await session.getFile(resolved.value).catch(() => null);
  if (!isCurrent()) return false;
  if (!stored) {
    toast(t('toasts.fileMissing'), { tone: 'error' });
    return false;
  }
  saveFile(stored.meta.name, stored.data, stored.meta.type);
  return true;
}

// the page files are being added to, the one open where the person is working
function activePageId(): PageId | null {
  const route = activeRoute();
  return route.name === 'page' ? route.id : null;
}

// reads and stores files, returns their metadata only once every file is safely saved. they go where the
// setting says for the page they belong to, the open page unless another is named
export interface StoreFilesOptions {
  /** Pins an asynchronous import to the workspace that started it. */
  session?: WorkspaceSession;
  /** Rechecked after reading file bytes and immediately before that workspace is mutated. */
  isCurrent?: () => boolean;
  /** Optional captured placement preference for the pinned target. */
  layout?: AttachmentLayout;
}

export async function storeFiles(
  files: File[],
  pageId: PageId | null = activePageId(),
  options: StoreFilesOptions = {},
): Promise<FileMeta[]> {
  const targetSession = options.session ?? getSession();
  const layout = options.layout ?? getPreferences().attachmentFolder;
  const accepted = files.filter((file) => file.size <= MAX_FILE_BYTES);
  if (accepted.length < files.length) toast(t('toasts.filesTooLarge'), { tone: 'error' });
  if (accepted.length === 0) return [];
  const stored: StoredFile[] = await Promise.all(
    accepted.map(async (file) => ({
      meta: {
        id: newId(),
        name: file.name || 'file',
        type: file.type || 'application/octet-stream',
        size: file.size,
        createdAt: Date.now(),
      },
      data: await file.arrayBuffer(),
    })),
  );
  if (options.isCurrent && !options.isCurrent()) return [];
  const result = await targetSession.addFiles(stored, { pageId, layout });
  if (!result.ok) {
    toast(result.error, { tone: 'error' });
    return [];
  }
  return result.value;
}

export async function downloadFile(id: FileId, targetSession?: WorkspaceSession): Promise<void> {
  const file = await (targetSession ?? getSession()).getFile(id);
  if (!file) {
    toast(t('toasts.fileMissing'), { tone: 'error' });
    return;
  }
  saveFile(file.meta.name, file.data, file.meta.type);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// puts a picture from the vault on the clipboard
export async function copyImageFile(id: FileId): Promise<void> {
  const copied = await (desktop?.vault?.copyImage(id) ?? Promise.resolve(false)).catch(() => false);
  if (copied) toast(t('toasts.imageCopied'));
  else toast(t('toasts.couldNotCopyTheImage'), { tone: 'error' });
}
