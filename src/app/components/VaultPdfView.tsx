import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, ChevronRight, RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import { validateVaultCatalogPdfPath } from '../../core/vaultFiles';
import { desktop } from '../platform/desktop';
import type { DesktopVaultApi, VaultPdfReadStatus } from '../platform/desktop';
import { internalViewerForExtension } from '../platform/fileOpening';
import { t } from '../i18n';
import { getWorkspaceSessionGeneration, subscribeWorkspaceSession } from '../workspace';
import { discardPdfResourceTabForPane, usePane } from '../tabs';
import type { PdfReaderHandle, PdfReaderMount, PdfReaderState } from '../editor/PdfView';
import { TopBar } from './TopBar';

export type VaultPdfViewBridge = Pick<DesktopVaultApi, 'identity'> &
  Partial<Pick<DesktopVaultApi, 'currentGeneration' | 'readCatalogPdf' | 'subscribeGeneration'>>;

type PdfStatus =
  | 'loading'
  | 'ready'
  | 'notFound'
  | 'blocked'
  | 'stale'
  | 'invalidResource'
  | 'unavailable'
  | 'tooLarge'
  | 'invalidPdf'
  | 'failed';

const EMPTY_READER_STATE: PdfReaderState = {
  pageNumber: 1,
  pageCount: 0,
  scale: 1,
  rotation: 0,
  matches: { current: 0, total: 0, state: null },
};

function fileName(path: string): string {
  return path.split('/').at(-1) || path;
}

function readStatus(status: VaultPdfReadStatus): Exclude<PdfStatus, 'loading'> {
  return status === 'ready' ? 'ready' : status;
}

function statusText(status: PdfStatus): string {
  switch (status) {
    case 'loading':
      return t('settings.general.fileOpening.loadingPreview');
    case 'notFound':
      return t('vaultCatalog.fileMissing');
    case 'blocked':
      return t('vaultCatalog.actionBlocked');
    case 'stale':
      return t('vaultCatalog.actionStale');
    case 'invalidResource':
      return t('vaultCatalog.invalidResource');
    case 'unavailable':
      return t('vaultCatalog.actionUnavailable');
    case 'tooLarge':
      return t('editor.pdfReader.tooLarge');
    case 'invalidPdf':
      return t('editor.pdfReader.invalidPdf');
    case 'failed':
      return t('settings.general.fileOpening.previewFailed');
    case 'ready':
      return '';
  }
}

export function VaultPdfView({
  path,
  vaultId,
  vault,
}: {
  path: string;
  vaultId: string;
  vault?: VaultPdfViewBridge | null;
}) {
  const pane = usePane();
  const fieldId = useId().replaceAll(':', '');
  const pageFieldId = `vault-pdf-page-${fieldId}`;
  const passwordFieldId = `vault-pdf-password-${fieldId}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const pdfShell = useRef<HTMLDivElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const readerRef = useRef<PdfReaderHandle | null>(null);
  const bridge = vault === undefined ? (desktop?.vault ?? null) : vault;
  const subscribeGeneration = useCallback(
    (listener: () => void) => bridge?.subscribeGeneration?.(listener) ?? (() => {}),
    [bridge],
  );
  const readGeneration = useCallback(() => bridge?.currentGeneration?.() ?? null, [bridge]);
  const generation = useSyncExternalStore(subscribeGeneration, readGeneration, readGeneration);
  const workspaceGeneration = useSyncExternalStore(
    subscribeWorkspaceSession,
    getWorkspaceSessionGeneration,
    getWorkspaceSessionGeneration,
  );
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<{ key: string; status: Exclude<PdfStatus, 'loading'> }>({
    key: '',
    status: 'failed',
  });
  const [readerState, setReaderState] = useState<PdfReaderState>(EMPTY_READER_STATE);
  const [pageInput, setPageInput] = useState('1');
  const [searchQuery, setSearchQuery] = useState('');
  const [password, setPassword] = useState('');
  const [passwordRequestState, setPasswordRequestState] = useState<{
    key: string;
    request: { incorrect: boolean; submit(password: string): void };
  } | null>(null);
  const checkedPath = useMemo(() => validateVaultCatalogPdfPath(path), [path]);
  const resourcePath =
    checkedPath.ok && internalViewerForExtension(checkedPath.value) === 'pdf' ? checkedPath.value : null;
  const loadKey = JSON.stringify([resourcePath, vaultId, generation, workspaceGeneration, attempt]);
  const passwordRequest = passwordRequestState?.key === loadKey ? passwordRequestState.request : null;
  const status: PdfStatus = !resourcePath
    ? 'invalidResource'
    : !bridge || !bridge.readCatalogPdf || generation === null
      ? 'unavailable'
      : load.key === loadKey
        ? load.status
        : 'loading';

  useEffect(() => {
    let live = true;
    let pdfMount: PdfReaderMount | null = null;
    readerRef.current = null;
    if (!resourcePath || !bridge || !bridge.readCatalogPdf || generation === null || !pdfShell.current) {
      return () => {
        live = false;
      };
    }
    const current = () =>
      live &&
      bridge.currentGeneration?.() === generation &&
      getWorkspaceSessionGeneration() === workspaceGeneration;

    void (async () => {
      const identity = await bridge.identity();
      if (!current()) return;
      if (identity.id !== vaultId) {
        setLoad({ key: loadKey, status: 'stale' });
        discardPdfResourceTabForPane(pane);
        return;
      }
      const result = await bridge.readCatalogPdf!(resourcePath, generation);
      if (!current()) return;
      if (result.generation !== generation || result.status === 'stale') {
        setLoad({ key: loadKey, status: 'stale' });
        discardPdfResourceTabForPane(pane);
        return;
      }
      if (result.status !== 'ready' || !result.data) {
        setLoad({ key: loadKey, status: readStatus(result.status) });
        return;
      }
      const { mountPdfBytes } = await import('../editor/PdfView');
      if (!current() || !pdfShell.current) return;
      pdfMount = mountPdfBytes(pdfShell.current!, result.data, {
        onPasswordRequest: (request) => {
          if (!current()) return;
          setPasswordRequestState({ key: loadKey, request });
          setPassword('');
        },
        onStateChange: (state) => {
          if (current()) {
            setReaderState(state);
            setPageInput(String(state.pageNumber));
          }
        },
      });
      const reader = await pdfMount.ready;
      if (!current()) return;
      readerRef.current = reader;
      setPasswordRequestState(null);
      setPassword('');
      setLoad({ key: loadKey, status: 'ready' });
    })().catch((error: unknown) => {
      if (pdfMount) void pdfMount.destroy();
      if (!current()) return;
      if (pdfShell.current) pdfShell.current.replaceChildren();
      const name = error instanceof Error ? error.name : '';
      const message = error instanceof Error ? error.message : '';
      const nextStatus: Exclude<PdfStatus, 'loading'> =
        message === 'missing'
          ? 'notFound'
          : message === 'stale'
            ? 'stale'
            : name === 'InvalidPDFException'
              ? 'invalidPdf'
              : 'failed';
      setPasswordRequestState(null);
      setLoad({ key: loadKey, status: nextStatus });
    });

    return () => {
      live = false;
      readerRef.current = null;
      if (pdfMount) void pdfMount.destroy();
    };
  }, [bridge, generation, loadKey, pane, resourcePath, vaultId, workspaceGeneration]);

  useEffect(() => {
    if (passwordRequest) {
      passwordInput.current?.focus({ preventScroll: true });
    } else if (status === 'ready') {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [passwordRequest, status]);

  const focusViewer = (event: React.PointerEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(
        'button, a, input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"]',
      )
    )
      return;
    rootRef.current?.focus({ preventScroll: true });
  };

  const submitPage = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const page = Number(pageInput);
    readerRef.current?.setPage(page);
  };

  const submitSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    readerRef.current?.search(searchQuery, 'next');
  };

  const submitPassword = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const request = passwordRequest;
    setPassword('');
    setPasswordRequestState(null);
    request?.submit(password);
  };

  const matchFeedback =
    readerState.matches.state === 'pending'
      ? t('editor.pdfReader.searchPending')
      : readerState.matches.total > 0
        ? t('editor.pdfReader.matchCount', {
            current: readerState.matches.current,
            total: readerState.matches.total,
          })
        : searchQuery
          ? t('editor.pdfReader.noMatches')
          : '';

  return (
    <div
      ref={rootRef}
      className="view media-pdf vault-pdf-view"
      role="region"
      tabIndex={0}
      aria-label={t('editor.pdfReader.title')}
      data-pane={pane}
      data-testid="vault-pdf-view"
      data-status={status}
      onPointerDown={focusViewer}
    >
      <TopBar>
        <span className="topbar-title" title={status === 'ready' ? path : undefined}>
          {status === 'ready' ? fileName(path) : t('editor.pdfReader.title')}
        </span>
      </TopBar>
      {status === 'ready' && (
        <div className="vault-pdf-toolbar" aria-label={t('editor.pdfReader.title')}>
          <form className="vault-pdf-page-control" onSubmit={submitPage}>
            <label htmlFor={pageFieldId}>{t('editor.pdfReader.page')}</label>
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.previousPage')}
              title={t('editor.pdfReader.previousPage')}
              disabled={readerState.pageNumber <= 1}
              onClick={() => readerRef.current?.setPage(readerState.pageNumber - 1)}
            >
              <ChevronLeft size={15} />
            </button>
            <input
              id={pageFieldId}
              type="number"
              min={1}
              max={Math.max(1, readerState.pageCount)}
              value={pageInput}
              onChange={(event) => setPageInput(event.currentTarget.value)}
              aria-label={t('editor.pdfReader.page')}
              data-testid="vault-pdf-page-number"
            />
            <span aria-live="polite">/ {readerState.pageCount}</span>
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.nextPage')}
              title={t('editor.pdfReader.nextPage')}
              disabled={readerState.pageCount === 0 || readerState.pageNumber >= readerState.pageCount}
              onClick={() => readerRef.current?.setPage(readerState.pageNumber + 1)}
            >
              <ChevronRight size={15} />
            </button>
          </form>
          <div className="vault-pdf-zoom-control">
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.zoomOut')}
              title={t('editor.pdfReader.zoomOut')}
              onClick={() => readerRef.current?.zoomOut()}
            >
              <ZoomOut size={15} />
            </button>
            <span aria-live="polite" data-testid="vault-pdf-zoom">
              {Math.round(readerState.scale * 100)}%
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.zoomIn')}
              title={t('editor.pdfReader.zoomIn')}
              onClick={() => readerRef.current?.zoomIn()}
            >
              <ZoomIn size={15} />
            </button>
            <button
              type="button"
              className="button small"
              aria-label={t('editor.pdfReader.fitWidth')}
              title={t('editor.pdfReader.fitWidth')}
              onClick={() => readerRef.current?.fitWidth()}
            >
              {t('editor.pdfReader.fitWidth')}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.rotateClockwise')}
              title={t('editor.pdfReader.rotateClockwise')}
              onClick={() => readerRef.current?.rotateClockwise()}
            >
              <RotateCw size={15} />
            </button>
          </div>
          <form className="vault-pdf-search-control" role="search" onSubmit={(event) => submitSearch(event)}>
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => {
                const query = event.currentTarget.value;
                setSearchQuery(query);
                readerRef.current?.search(query);
              }}
              placeholder={t('editor.pdfReader.searchPlaceholder')}
              aria-label={t('editor.pdfReader.searchPlaceholder')}
              data-testid="vault-pdf-search"
            />
            <button
              type="button"
              className="icon-button"
              aria-label={t('editor.pdfReader.previousMatch')}
              title={t('editor.pdfReader.previousMatch')}
              disabled={!searchQuery}
              onClick={() => readerRef.current?.search(searchQuery, 'previous')}
            >
              <ChevronLeft size={15} />
            </button>
            <button
              type="submit"
              className="icon-button"
              aria-label={t('editor.pdfReader.nextMatch')}
              title={t('editor.pdfReader.nextMatch')}
              disabled={!searchQuery}
            >
              <ChevronRight size={15} />
            </button>
            <span aria-live="polite" className="vault-pdf-search-count">
              {matchFeedback}
            </span>
          </form>
        </div>
      )}
      {status !== 'ready' && (
        <div
          className="vault-pdf-status"
          role={status === 'loading' ? 'status' : 'alert'}
          data-testid="vault-pdf-status"
        >
          <p>{statusText(status)}</p>
          {(status === 'notFound' || status === 'failed' || status === 'invalidPdf') && (
            <button type="button" className="button small" onClick={() => setAttempt((value) => value + 1)}>
              {t('vaultImage.retry')}
            </button>
          )}
        </div>
      )}
      <div
        ref={pdfShell}
        className="file-preview-pdf"
        aria-label={t('editor.pdfReader.title')}
        data-testid="vault-pdf-shell"
      />
      {passwordRequest && (
        <div className="vault-pdf-password-overlay">
          <section
            className="vault-pdf-password-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${passwordFieldId}-title`}
            data-testid="vault-pdf-password-dialog"
            onKeyDown={(event) => {
              if (event.key !== 'Tab') return;
              const focusable = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>(
                  'input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
                ),
              );
              const first = focusable[0];
              const last = focusable.at(-1);
              if (!first || !last) {
                event.preventDefault();
              } else if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            }}
          >
            <h2 id={`${passwordFieldId}-title`}>{t('editor.pdfReader.passwordTitle')}</h2>
            <p>
              {passwordRequest.incorrect
                ? t('editor.pdfReader.passwordIncorrect')
                : t('editor.pdfReader.passwordNeeded')}
            </p>
            <form onSubmit={submitPassword}>
              <label htmlFor={passwordFieldId}>{t('editor.pdfReader.passwordInput')}</label>
              <input
                ref={passwordInput}
                id={passwordFieldId}
                type="password"
                value={password}
                onChange={(event) => setPassword(event.currentTarget.value)}
                autoComplete="current-password"
                data-testid="vault-pdf-password-input"
              />
              <button type="submit" className="button primary">
                {t('editor.pdfReader.unlock')}
              </button>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
