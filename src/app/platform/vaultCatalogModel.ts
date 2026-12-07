import { foldText } from '../../core/search';
import type { VaultFileMetadata, VaultFilePage } from './desktop';

export interface VaultCatalogFilters {
  search: string;
  type: string | null;
  folder: string;
}

export type VaultCatalogStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error' | 'stale';

export interface VaultCatalogState {
  vaultIdentity: string | null;
  filters: VaultCatalogFilters;
  entries: VaultFileMetadata[];
  status: VaultCatalogStatus;
  cursor: string | null;
  generation: number | null;
  error: string | null;
  hasMore: boolean;
}

export interface VaultCatalogPageSource {
  listFilesPage(directory: string, cursor: string | null, limit: number): Promise<VaultFilePage>;
}

export interface VaultCatalogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface VaultCatalogModelOptions {
  storage?: () => VaultCatalogStorage | null;
  pageSize?: number;
}

type FilterStorageStatus = 'available' | 'unavailable' | 'corrupt';

interface StoredFilters {
  filters: VaultCatalogFilters;
  storageStatus: FilterStorageStatus;
}

export const VAULT_CATALOG_PAGE_SIZE = 200;
export const VAULT_CATALOG_FILTERS_KEY = 'morrow.vaultCatalog.filters';

const DEFAULT_FILTERS: VaultCatalogFilters = { search: '', type: null, folder: '' };
const MAX_SEARCH_LENGTH = 500;
const MAX_FOLDER_LENGTH = 4096;
const TYPE_PATTERN = /^[a-z0-9][a-z0-9+_-]{0,31}$/;
const ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function browserStorage(): VaultCatalogStorage | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

function normalizeIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const identity = value.trim();
  return ID_PATTERN.test(identity) ? identity : null;
}

function normalizeType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const type = value.trim().replace(/^\./, '').toLowerCase();
  return TYPE_PATTERN.test(type) ? type : null;
}

function normalizeFolder(value: unknown): string {
  if (typeof value !== 'string') return '';
  const folder = value;
  if (
    folder.length > MAX_FOLDER_LENGTH ||
    folder.startsWith('/') ||
    folder.includes('\\') ||
    folder.includes('\0')
  ) {
    return '';
  }
  if (folder && folder.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  return folder;
}

export function normalizeVaultCatalogFilters(value: unknown): VaultCatalogFilters {
  if (!isRecord(value)) return { ...DEFAULT_FILTERS };
  return {
    search: typeof value.search === 'string' ? value.search.slice(0, MAX_SEARCH_LENGTH) : '',
    type: normalizeType(value.type),
    folder: normalizeFolder(value.folder),
  };
}

function storageKey(identity: string): string {
  return `${VAULT_CATALOG_FILTERS_KEY}.${encodeURIComponent(identity)}`;
}

function isStoredFilters(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.search === 'string' &&
    value.search.length <= MAX_SEARCH_LENGTH &&
    (value.type === null || (typeof value.type === 'string' && normalizeType(value.type) !== null)) &&
    typeof value.folder === 'string' &&
    normalizeFolder(value.folder) === value.folder
  );
}

function readFilters(getStorage: () => VaultCatalogStorage | null, identity: string): StoredFilters {
  let storage: VaultCatalogStorage | null;
  try {
    storage = getStorage();
  } catch {
    return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'unavailable' };
  }
  if (!storage) return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'unavailable' };

  let raw: string | null;
  try {
    raw = storage.getItem(storageKey(identity));
  } catch {
    return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'unavailable' };
  }
  if (raw === null) return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'available' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'corrupt' };
  }
  if (!isStoredFilters(parsed)) return { filters: { ...DEFAULT_FILTERS }, storageStatus: 'corrupt' };
  return { filters: normalizeVaultCatalogFilters(parsed), storageStatus: 'available' };
}

function persistFilters(
  getStorage: () => VaultCatalogStorage | null,
  identity: string,
  filters: VaultCatalogFilters,
): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    storage.setItem(storageKey(identity), JSON.stringify(filters));
    return true;
  } catch {
    return false;
  }
}

function fileExtension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function matchesFilters(entry: VaultFileMetadata, filters: VaultCatalogFilters): boolean {
  const query = foldText(filters.search.trim());
  const searchable = foldText(`${entry.name} ${entry.path}`);
  if (query && !searchable.includes(query)) return false;
  // Keep folders visible while a file type is selected so the UI can still navigate into them.
  return entry.kind === 'folder' || filters.type === null || fileExtension(entry.path) === filters.type;
}

function errorForPage(page: VaultFilePage): string {
  if (page.error) return page.error;
  switch (page.status) {
    case 'notFound':
      return 'This folder no longer exists.';
    case 'blocked':
      return 'This folder cannot be listed from the open vault.';
    case 'ioError':
      return 'The folder could not be read.';
    case 'unavailable':
      return 'The media catalog is unavailable for this vault.';
    default:
      return 'The media catalog could not be loaded.';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'The media catalog could not be loaded.';
}

function isSafeGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function createVaultCatalogModel(
  source: VaultCatalogPageSource,
  options: VaultCatalogModelOptions = {},
) {
  const getStorage = options.storage ?? browserStorage;
  const pageSize = Math.max(
    1,
    Math.min(VAULT_CATALOG_PAGE_SIZE, Math.floor(options.pageSize ?? VAULT_CATALOG_PAGE_SIZE)),
  );
  let requestEpoch = 0;
  let rawEntries: VaultFileMetadata[] = [];
  let seenPaths = new Set<string>();
  const filtersByIdentity = new Map<string, StoredFilters>();
  const listeners = new Set<() => void>();
  let pending: { epoch: number; promise: Promise<VaultCatalogState> } | null = null;
  let state: VaultCatalogState = {
    vaultIdentity: null,
    filters: { ...DEFAULT_FILTERS },
    entries: [],
    status: 'idle',
    cursor: null,
    generation: null,
    error: null,
    hasMore: false,
  };

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function snapshot(): VaultCatalogState {
    return state;
  }

  function publish(patch: Partial<VaultCatalogState>): void {
    const next = { ...state, ...patch };
    next.entries = rawEntries.filter((entry) => matchesFilters(entry, next.filters));
    next.hasMore =
      next.vaultIdentity !== null &&
      (next.status === 'idle' ||
        next.status === 'error' ||
        next.cursor !== null ||
        (next.status === 'loading' && state.hasMore));
    state = next;
    notify();
  }

  function resetEntries(): void {
    rawEntries = [];
    seenPaths = new Set<string>();
  }

  function activateVault(identityValue: unknown): VaultCatalogState {
    requestEpoch += 1;
    resetEntries();
    const identity = normalizeIdentity(identityValue);
    const stored = identity
      ? (filtersByIdentity.get(identity) ?? readFilters(getStorage, identity))
      : { filters: { ...DEFAULT_FILTERS }, storageStatus: 'unavailable' as const };
    if (identity) filtersByIdentity.set(identity, stored);
    state = {
      vaultIdentity: identity,
      filters: stored.filters,
      entries: [],
      status: 'idle',
      cursor: null,
      generation: null,
      error: null,
      hasMore: identity !== null,
    };
    notify();
    return snapshot();
  }

  function setFilters(patch: Partial<VaultCatalogFilters>): VaultCatalogState {
    const identity = state.vaultIdentity;
    const filters = normalizeVaultCatalogFilters({ ...state.filters, ...patch });
    if (
      filters.search === state.filters.search &&
      filters.type === state.filters.type &&
      filters.folder === state.filters.folder
    ) {
      return snapshot();
    }

    if (identity) {
      const cached = filtersByIdentity.get(identity) ?? {
        filters: state.filters,
        storageStatus: 'unavailable' as const,
      };
      let storageStatus = cached.storageStatus;
      if (storageStatus === 'available' && !persistFilters(getStorage, identity, filters)) {
        storageStatus = 'unavailable';
      }
      filtersByIdentity.set(identity, { filters, storageStatus });
    }

    const folderChanged = filters.folder !== state.filters.folder;
    if (folderChanged) {
      requestEpoch += 1;
      resetEntries();
      publish({ filters, status: 'idle', cursor: null, generation: null, error: null });
      return snapshot();
    }

    let status = state.status;
    if (status === 'ready' || status === 'empty') {
      const hasVisibleEntries = rawEntries.some((entry) => matchesFilters(entry, filters));
      status = hasVisibleEntries || state.cursor !== null ? 'ready' : 'empty';
    }
    publish({ filters, status });
    return snapshot();
  }

  function loadNextPage(): Promise<VaultCatalogState> {
    if (!state.vaultIdentity || state.status === 'stale' || state.status === 'empty') {
      return Promise.resolve(snapshot());
    }
    if (state.status === 'ready' && state.cursor === null) return Promise.resolve(snapshot());

    const epoch = requestEpoch;
    if (pending?.epoch === epoch) return pending.promise;

    const identity = state.vaultIdentity;
    const cursor = state.cursor;
    const directory = state.filters.folder;
    const expectedGeneration = state.generation;
    publish({ status: 'loading', error: null });

    const promise = (async (): Promise<VaultCatalogState> => {
      try {
        const page = await source.listFilesPage(directory, cursor, pageSize);
        if (epoch !== requestEpoch || identity !== state.vaultIdentity) return snapshot();

        if (page.status === 'stale') {
          resetEntries();
          publish({ status: 'stale', cursor: null, generation: null, error: null });
          return snapshot();
        }
        if (
          !isSafeGeneration(page.generation) ||
          (expectedGeneration !== null && page.generation !== expectedGeneration)
        ) {
          resetEntries();
          publish({ status: 'stale', cursor: null, generation: null, error: null });
          return snapshot();
        }

        if (page.status !== 'ready' && page.status !== 'empty') {
          publish({ status: 'error', cursor, generation: expectedGeneration, error: errorForPage(page) });
          return snapshot();
        }

        for (const entry of page.entries) {
          if (!entry || typeof entry.path !== 'string' || seenPaths.has(entry.path)) continue;
          seenPaths.add(entry.path);
          rawEntries.push(entry);
        }
        const hasVisibleEntries = rawEntries.some((entry) => matchesFilters(entry, state.filters));
        const nextStatus = hasVisibleEntries || page.nextCursor !== null ? 'ready' : 'empty';
        publish({
          status: nextStatus,
          cursor: page.nextCursor,
          generation: page.generation,
          error: null,
        });
        return snapshot();
      } catch (error) {
        if (epoch !== requestEpoch || identity !== state.vaultIdentity) return snapshot();
        publish({ status: 'error', cursor, generation: expectedGeneration, error: errorMessage(error) });
        return snapshot();
      }
    })();

    const tracked = promise.finally(() => {
      if (pending?.promise === tracked) pending = null;
    });
    pending = { epoch, promise: tracked };
    return tracked;
  }

  return {
    activateVault,
    setFilters,
    loadNextPage,
    retry: loadNextPage,
    getState: snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
