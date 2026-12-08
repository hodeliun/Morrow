import { GripVertical } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  validateVaultCatalogImagePath,
  validateVaultCatalogMediaPath,
  validateVaultCatalogPdfPath,
} from '../../core/vaultFiles';
import { t } from '../i18n';
import { desktop } from '../platform/desktop';
import type {
  DesktopVaultApi,
  VaultFileAction,
  VaultFileActionStatus,
  VaultFileMetadata,
} from '../platform/desktop';
import { getPreferences } from '../platform/preferences';
import { internalViewerForExtension, resolveFileOpenRoute } from '../platform/fileOpening';
import { createVaultCatalogModel } from '../platform/vaultCatalogModel';
import { routeHash } from '../router';
import { openImageResourceTab, openMediaResourceTab, openPdfResourceTab, usePane } from '../tabs';
import { beginCatalogFileDrag, CATALOG_FILE_DRAG_TYPE, endCatalogFileDrag } from '../catalogFileDrag';
import { TopBar } from './TopBar';

// The catalog acts on listed files only through the generation-bound host capability.
export type VaultCatalogBridge = Pick<DesktopVaultApi, 'identity' | 'listFilesPage'> &
  Partial<Pick<DesktopVaultApi, 'actOnFile'>>;

export interface VaultCatalogViewProps {
  // Tests and embedded callers can provide listing operations without a native file-action command.
  vault?: VaultCatalogBridge | null;
}

type IdentityState = {
  bridge: VaultCatalogBridge | null;
  attempt: number;
  status: 'loading' | 'ready' | 'error';
  id: string | null;
  error: string | null;
};

type FileActionState = {
  path: string;
  action: VaultFileAction;
  status: VaultFileActionStatus | 'running';
  applicationUnavailable?: boolean;
  invalidImagePath?: boolean;
  invalidMediaPath?: boolean;
  identity: string;
  generation: number;
};

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function parentFolder(folder: string): string {
  const slash = folder.lastIndexOf('/');
  return slash === -1 ? '' : folder.slice(0, slash);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('vaultCatalog.identityError');
}

function supportsFileActions(entry: VaultFileMetadata): boolean {
  return entry.kind === 'file' && ['docx', 'psd'].includes(extensionOf(entry.path));
}

function supportsOpenAction(entry: VaultFileMetadata): boolean {
  return (
    supportsFileActions(entry) ||
    (entry.kind === 'file' && ['image', 'pdf', 'audio', 'video'].includes(internalViewerForExtension(entry.path) ?? ''))
  );
}

function paneViewerForEntry(entry: VaultFileMetadata): 'image' | 'pdf' | null {
  if (entry.kind !== 'file') return null;
  const viewer = internalViewerForExtension(entry.path);
  return viewer === 'image' || viewer === 'pdf' ? viewer : null;
}

function actionStatusText(
  status: FileActionState['status'],
  applicationUnavailable = false,
  invalidImagePath = false,
  invalidMediaPath = false,
): string {
  switch (status) {
    case 'running':
      return t('vaultCatalog.actionRunning');
    case 'notFound':
      return t('vaultCatalog.fileMissing');
    case 'blocked':
      return t('vaultCatalog.actionBlocked');
    case 'invalidResource':
      return invalidImagePath
        ? t('vaultCatalog.invalidImagePath')
        : invalidMediaPath
          ? t('vaultCatalog.invalidMediaPath')
          : t('vaultCatalog.invalidResource');
    case 'stale':
      return t('vaultCatalog.actionStale');
    case 'noAssociation':
      return t('vaultCatalog.noAssociation');
    case 'unavailable':
      return applicationUnavailable
        ? t('settings.general.fileOpening.openUnavailable')
        : t('vaultCatalog.actionUnavailable');
    case 'failed':
      return t('vaultCatalog.actionFailed');
    case 'opened':
    case 'revealed':
      return '';
  }
}

export function VaultCatalogView({ vault }: VaultCatalogViewProps) {
  const pane = usePane();
  const bridge = vault === undefined ? (desktop?.vault ?? null) : vault;
  const model = useMemo(
    () =>
      createVaultCatalogModel({
        listFilesPage: (directory, cursor, limit) => {
          if (!bridge) throw new Error(t('vaultCatalog.unavailable'));
          return bridge.listFilesPage(directory, cursor, limit);
        },
      }),
    [bridge],
  );
  const catalog = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const [identityAttempt, setIdentityAttempt] = useState(0);
  const [identity, setIdentity] = useState<IdentityState>({
    bridge: null,
    attempt: 0,
    status: 'loading',
    id: null,
    error: null,
  });
  const [fileAction, setFileAction] = useState<FileActionState | null>(null);
  const fileActionToken = useRef(0);

  useEffect(() => {
    let current = true;
    model.activateVault(null);
    if (!bridge)
      return () => {
        current = false;
      };
    void bridge
      .identity()
      .then(({ id }) => {
        if (!current) return;
        const activated = model.activateVault(id);
        if (!activated.vaultIdentity) throw new Error(t('vaultCatalog.identityError'));
        setIdentity({
          bridge,
          attempt: identityAttempt,
          status: 'ready',
          id: activated.vaultIdentity,
          error: null,
        });
        void model.loadNextPage();
      })
      .catch((error: unknown) => {
        if (!current) return;
        model.activateVault(null);
        setIdentity({
          bridge,
          attempt: identityAttempt,
          status: 'error',
          id: null,
          error: errorMessage(error),
        });
      });

    return () => {
      current = false;
    };
  }, [bridge, identityAttempt, model]);

  const identityStatus = !bridge
    ? 'unavailable'
    : identity.bridge === bridge && identity.attempt === identityAttempt
      ? identity.status
      : 'loading';
  const hasCurrentIdentity = identityStatus === 'ready';
  const activeIdentity = hasCurrentIdentity ? identity : null;
  const visibleCatalog = hasCurrentIdentity ? catalog : null;
  const status = visibleCatalog?.status ?? identityStatus;
  const busy = identityStatus === 'loading' || visibleCatalog?.status === 'loading';

  useEffect(() => {
    fileActionToken.current += 1;
    return () => {
      fileActionToken.current += 1;
    };
  }, [bridge, activeIdentity?.id, visibleCatalog?.generation]);
  const currentFileAction =
    fileAction &&
    fileAction.identity === activeIdentity?.id &&
    fileAction.generation === visibleCatalog?.generation
      ? fileAction
      : null;

  const extensions = useMemo(() => {
    if (!visibleCatalog) return [];
    const values = new Set(
      visibleCatalog.availableEntries
        .filter((entry) => entry.kind === 'file')
        .map((entry) => extensionOf(entry.path))
        .filter(Boolean),
    );
    if (visibleCatalog.filters.type) values.add(visibleCatalog.filters.type);
    return [...values].sort((a, b) => a.localeCompare(b));
  }, [visibleCatalog]);

  const folders = useMemo(() => {
    if (!visibleCatalog) return [];
    const values = new Set(
      visibleCatalog.availableEntries.filter((entry) => entry.kind === 'folder').map((entry) => entry.path),
    );
    if (visibleCatalog.filters.folder) values.add(visibleCatalog.filters.folder);
    return [...values].sort((a, b) => a.localeCompare(b));
  }, [visibleCatalog]);

  const statusText = !bridge
    ? t('vaultCatalog.unavailable')
    : identityStatus === 'loading'
      ? t('vaultCatalog.identityLoading')
      : identityStatus === 'error'
        ? t('vaultCatalog.identityError')
        : visibleCatalog?.status === 'loading'
          ? t('vaultCatalog.loading')
          : visibleCatalog?.status === 'ready'
            ? t('vaultCatalog.loadedCount', { count: visibleCatalog.availableEntries.length })
            : visibleCatalog?.status === 'empty'
              ? t('vaultCatalog.empty')
              : visibleCatalog?.status === 'stale'
                ? t('vaultCatalog.stale')
                : visibleCatalog?.status === 'error'
                  ? t('vaultCatalog.loadError')
                  : t('vaultCatalog.identityLoading');

  const changeFolder = (folder: string) => {
    const next = model.setFilters({ folder });
    if (next.status === 'idle') void model.loadNextPage();
  };

  const retryIdentity = () => setIdentityAttempt((attempt) => attempt + 1);
  const retryPage = () => void model.retry();
  const refreshCatalog = () => {
    fileActionToken.current += 1;
    setFileAction(null);
    retryIdentity();
  };

  const runFileAction = async (path: string, action: VaultFileAction) => {
    const generation = visibleCatalog?.generation;
    const entry = visibleCatalog?.availableEntries.find((candidate) => candidate.path === path);
    const identityId = activeIdentity?.id;
    const act = bridge?.actOnFile;
    const route = action === 'open'
      ? resolveFileOpenRoute(path, getPreferences().fileOpenPreferences)
      : null;
    const opensInternalImage = route?.preference.mode === 'internal' && route.internalViewer === 'image';
    const opensInternalPdf = route?.preference.mode === 'internal' && route.internalViewer === 'pdf';
    const opensInternalMedia =
      route?.preference.mode === 'internal' && (route.internalViewer === 'audio' || route.internalViewer === 'video');
    if (
      !identityId ||
      generation === null ||
      generation === undefined ||
      !entry ||
      (action === 'open' ? !supportsOpenAction(entry) : !supportsFileActions(entry)) ||
      (!act && !opensInternalImage && !opensInternalPdf && !opensInternalMedia)
    ) {
      setFileAction({
        path,
        action,
        status: 'unavailable',
        identity: identityId ?? '',
        generation: generation ?? -1,
      });
      return;
    }

    if (opensInternalImage) {
      const checkedPath = validateVaultCatalogImagePath(path);
      if (!checkedPath.ok) {
        setFileAction({
          path,
          action,
          status: 'invalidResource',
          invalidImagePath: true,
          identity: identityId,
          generation,
        });
        return;
      }
      const hash = routeHash({ name: 'image', path: checkedPath.value, vaultId: identityId });
      const result = openImageResourceTab(hash, pane);
      if (result !== 'opened') {
        setFileAction({
          path,
          action,
          status: result === 'invalid' ? 'invalidResource' : 'unavailable',
          ...(result === 'invalid' ? { invalidImagePath: true } : {}),
          identity: identityId,
          generation,
        });
        return;
      }
      setFileAction(null);
      return;
    }

    if (opensInternalPdf) {
      const checkedPath = validateVaultCatalogPdfPath(path);
      if (!checkedPath.ok) {
        setFileAction({
          path,
          action,
          status: 'invalidResource',
          identity: identityId,
          generation,
        });
        return;
      }
      const hash = routeHash({ name: 'pdf', path: checkedPath.value, vaultId: identityId });
      const result = openPdfResourceTab(hash, pane);
      if (result !== 'opened') {
        setFileAction({
          path,
          action,
          status: result === 'invalid' ? 'invalidResource' : 'unavailable',
          identity: identityId,
          generation,
        });
        return;
      }
      setFileAction(null);
      return;
    }

    if (opensInternalMedia) {
      const checkedPath = validateVaultCatalogMediaPath(path);
      if (!checkedPath.ok) {
        setFileAction({
          path,
          action,
          status: 'invalidResource',
          invalidMediaPath: true,
          identity: identityId,
          generation,
        });
        return;
      }
      const hash = routeHash({ name: 'media', path: checkedPath.value, vaultId: identityId });
      const result = openMediaResourceTab(hash, pane);
      if (result !== 'opened') {
        setFileAction({
          path,
          action,
          status: result === 'invalid' ? 'invalidResource' : 'unavailable',
          ...(result === 'invalid' ? { invalidMediaPath: true } : {}),
          identity: identityId,
          generation,
        });
        return;
      }
      setFileAction(null);
      return;
    }

    const token = ++fileActionToken.current;
    setFileAction({ path, action, status: 'running', identity: identityId, generation });
    const preference = route?.preference ?? null;
    let result: Awaited<ReturnType<NonNullable<VaultCatalogBridge['actOnFile']>>>;
    if (route?.preference.mode === 'internal') {
      // The integrated catalog only owns native DOCX/PSD files; internal viewers are opened by the
      // attachment or resource router, which can bind reads to the active workspace session.
      result = { generation, status: 'unavailable' };
    } else if (preference?.mode === 'application' && !preference.applicationId) {
      result = { generation, status: 'unavailable' };
    } else if (!act) {
      result = { generation, status: 'unavailable' };
    } else {
      try {
        result = await act(path, generation, action, preference?.mode === 'application' ? preference.applicationId : undefined);
      } catch {
        result = { generation, status: 'failed' };
      }
    }
    if (token !== fileActionToken.current) return;
    if (result.generation !== generation) result = { generation: result.generation, status: 'stale' };
    if (result.status === 'opened' || result.status === 'revealed') {
      setFileAction(null);
      return;
    }
    setFileAction({
      path,
      action,
      status: result.status,
      ...(result.status === 'unavailable' && preference?.mode === 'application'
        ? { applicationUnavailable: true }
        : {}),
      identity: identityId,
      generation,
    });
  };

  return (
    <div
      className="view vault-catalog-view"
      role="region"
      aria-label={t('vaultCatalog.title')}
      aria-busy={busy}
      data-testid="vault-catalog-view"
      data-status={status}
    >
      <TopBar>
        <span className="topbar-title">{t('vaultCatalog.title')}</span>
      </TopBar>
      <div className="page-scroll">
        <div className="collection">
          <header className="collection-header">
            <h1>{t('vaultCatalog.title')}</h1>
            <p className="muted">{t('vaultCatalog.subtitle')}</p>
          </header>

          <p
            className="vault-catalog-status"
            role="status"
            aria-live="polite"
            data-testid="vault-catalog-status"
            data-status={status}
          >
            {statusText}
          </p>

          {identityStatus === 'ready' && visibleCatalog && (
            <>
              <section
                className="vault-catalog-controls"
                aria-label={t('vaultCatalog.filters')}
                data-testid="vault-catalog-filters"
              >
                <label className="vault-catalog-control">
                  <span>{t('vaultCatalog.search')}</span>
                  <input
                    type="search"
                    className="text-input small"
                    autoComplete="off"
                    aria-label={t('vaultCatalog.search')}
                    data-testid="vault-catalog-search"
                    value={visibleCatalog.filters.search}
                    onChange={(event) => model.setFilters({ search: event.currentTarget.value })}
                  />
                </label>
                <label className="vault-catalog-control">
                  <span>{t('vaultCatalog.type')}</span>
                  <select
                    className="text-input small"
                    aria-label={t('vaultCatalog.type')}
                    data-testid="vault-catalog-type-filter"
                    value={visibleCatalog.filters.type ?? ''}
                    onChange={(event) => model.setFilters({ type: event.currentTarget.value || null })}
                  >
                    <option value="">{t('vaultCatalog.allTypes')}</option>
                    {extensions.map((extension) => (
                      <option key={extension} value={extension}>
                        .{extension}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="vault-catalog-control">
                  <span>{t('vaultCatalog.folder')}</span>
                  <select
                    className="text-input small"
                    aria-label={t('vaultCatalog.folder')}
                    data-testid="vault-catalog-folder-filter"
                    value={visibleCatalog.filters.folder}
                    onChange={(event) => changeFolder(event.currentTarget.value)}
                  >
                    <option value="">{t('vaultCatalog.vaultRoot')}</option>
                    {folders.map((folder) => (
                      <option key={folder} value={folder}>
                        {folder}
                      </option>
                    ))}
                  </select>
                </label>
                {visibleCatalog.filters.folder && (
                  <button
                    type="button"
                    className="button small vault-catalog-up"
                    data-testid="vault-catalog-up-folder"
                    onClick={() => changeFolder(parentFolder(visibleCatalog.filters.folder))}
                  >
                    {t('vaultCatalog.upFolder')}
                  </button>
                )}
              </section>

              {visibleCatalog.status === 'error' && (
                <div className="vault-catalog-error" role="alert" data-testid="vault-catalog-error">
                  <p>{visibleCatalog.error ?? t('vaultCatalog.loadError')}</p>
                  <button
                    type="button"
                    className="button small"
                    data-testid="vault-catalog-retry"
                    onClick={retryPage}
                  >
                    {t('vaultCatalog.retry')}
                  </button>
                </div>
              )}

              {visibleCatalog.status === 'stale' && (
                <div className="vault-catalog-error" role="alert" data-testid="vault-catalog-error">
                  <p>{t('vaultCatalog.stale')}</p>
                  <button
                    type="button"
                    className="button small"
                    data-testid="vault-catalog-retry"
                    onClick={refreshCatalog}
                  >
                    {t('vaultCatalog.refreshing')}
                  </button>
                </div>
              )}

              {visibleCatalog.status === 'empty' && (
                <div className="empty-state compact" data-testid="vault-catalog-empty">
                  <p>{t('vaultCatalog.empty')}</p>
                </div>
              )}
              {currentFileAction && (
                <div
                  className="vault-catalog-error"
                  role={currentFileAction.status === 'running' ? 'status' : 'alert'}
                  data-testid="vault-catalog-file-action-status"
                  data-action-status={currentFileAction.status}
                >
                  <p>
                    {currentFileAction.path.slice(currentFileAction.path.lastIndexOf('/') + 1)}:{' '}
                    {actionStatusText(
                      currentFileAction.status,
                      currentFileAction.applicationUnavailable,
                      currentFileAction.invalidImagePath,
                      currentFileAction.invalidMediaPath,
                    )}
                  </p>
                  {(currentFileAction.status === 'notFound' ||
                    (currentFileAction.status === 'invalidResource' && !currentFileAction.invalidImagePath) ||
                    currentFileAction.status === 'stale') && (
                    <button
                      type="button"
                      className="button small"
                      data-testid="vault-catalog-refresh-file-action"
                      onClick={refreshCatalog}
                    >
                      {t('vaultCatalog.refreshing')}
                    </button>
                  )}
                </div>
              )}
              {visibleCatalog.status === 'ready' && visibleCatalog.entries.length === 0 && (
                <div className="empty-state compact" data-testid="vault-catalog-no-matches">
                  <p>{t('vaultCatalog.noMatches')}</p>
                </div>
              )}

              {visibleCatalog.entries.length > 0 && (
                <ul
                  className="vault-catalog-entries"
                  aria-label={t('vaultCatalog.entries')}
                  aria-busy={visibleCatalog.status === 'loading'}
                  data-testid="vault-catalog-entries"
                >
                  {visibleCatalog.entries.map((entry: VaultFileMetadata) => {
                    const viewer = paneViewerForEntry(entry);
                    const generation = visibleCatalog.generation;
                    const canDragToPane = Boolean(viewer && activeIdentity?.id && generation !== null);
                    return (
                      <li
                        key={entry.path}
                        className={`vault-catalog-entry${canDragToPane ? ' has-pane-drag-handle' : ''}`}
                        data-testid="vault-catalog-entry"
                        data-file-path={entry.path}
                        data-kind={entry.kind}
                      >
                        {canDragToPane && (
                          <button
                            type="button"
                            className="vault-catalog-drag-handle"
                            data-testid="vault-catalog-drag-handle"
                            aria-label={`${t('vaultCatalog.dragFileToPane')}: ${entry.name}`}
                            title={t('vaultCatalog.dragFileToPane')}
                            draggable
                            onDragStart={(event) => {
                              if (!viewer || !activeIdentity?.id || generation === null) {
                                event.preventDefault();
                                return;
                              }
                              const token = beginCatalogFileDrag({
                                vaultId: activeIdentity.id,
                                generation,
                                path: entry.path,
                                viewer,
                                size: entry.size,
                                modified: entry.modified,
                              });
                              event.currentTarget.dataset.catalogDragToken = token;
                              // GTK/WebKit may negotiate a move-style native gesture even when the
                              // pane consumes it as a copy. Keep the target's dropEffect as `copy`.
                              event.dataTransfer.effectAllowed = 'copyMove';
                              event.dataTransfer.setData(CATALOG_FILE_DRAG_TYPE, token);
                              event.dataTransfer.setData('text/plain', entry.name);
                            }}
                            onDragEnd={(event) => {
                              const token = event.currentTarget.dataset.catalogDragToken;
                              if (token) endCatalogFileDrag(token);
                              delete event.currentTarget.dataset.catalogDragToken;
                            }}
                          >
                            <GripVertical size={16} aria-hidden="true" />
                          </button>
                        )}
                        <span className="vault-catalog-entry-name">{entry.name}</span>
                        <span className="muted small vault-catalog-entry-path">{entry.path}</span>
                        {entry.kind === 'folder' && (
                          <span className="vault-catalog-entry-kind">{t('vaultCatalog.folder')}</span>
                        )}
                        {supportsOpenAction(entry) && (
                          <span className="vault-catalog-entry-actions">
                            <button
                              type="button"
                              className="button small"
                              data-testid="vault-catalog-open-file"
                              aria-label={`${t('vaultCatalog.openFile')}: ${entry.name}`}
                              disabled={currentFileAction?.status === 'running'}
                              onClick={() => void runFileAction(entry.path, 'open')}
                            >
                              {t('vaultCatalog.openFile')}
                            </button>
                            {supportsFileActions(entry) && (
                              <button
                                type="button"
                                className="button small"
                                data-testid="vault-catalog-reveal-file"
                                aria-label={`${t('vaultCatalog.revealFile')}: ${entry.name}`}
                                disabled={currentFileAction?.status === 'running'}
                                onClick={() => void runFileAction(entry.path, 'reveal')}
                              >
                                {t('vaultCatalog.revealFile')}
                              </button>
                            )}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {visibleCatalog.hasMore &&
                visibleCatalog.status !== 'error' &&
                visibleCatalog.status !== 'stale' && (
                  <button
                    type="button"
                    className="button small"
                    data-testid="vault-catalog-load-more"
                    disabled={visibleCatalog.status === 'loading'}
                    onClick={() => void model.loadNextPage()}
                  >
                    {t('vaultCatalog.loadMore')}
                  </button>
                )}
            </>
          )}

          {identityStatus === 'error' && (
            <div className="vault-catalog-error" role="alert" data-testid="vault-catalog-error">
              <p>{identity.error ?? t('vaultCatalog.identityError')}</p>
              <button
                type="button"
                className="button small"
                data-testid="vault-catalog-retry"
                onClick={retryIdentity}
              >
                {t('vaultCatalog.retry')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
