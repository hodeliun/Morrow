import { Columns2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from './i18n';
import type { TranslationKey } from './i18n';
import { runAction } from './actions';
import { useGlobalShortcuts } from './globalShortcuts';
import { CommandPalette } from './components/CommandPalette';
import { Dialogs } from './components/Dialogs';
import { ReviewView } from './components/ReviewView';
import { TagsView, TagView } from './components/TagsView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PageView } from './components/PageView';
import { Toasts } from './components/primitives';
import { TabBar } from './components/TabBar';
import { BrowserTab } from './components/BrowserTab';
import { browserTabLifecycle } from './browserTabLifecycle';
import { SearchView } from './components/SearchView';
import { Sidebar } from './components/Sidebar';
import { HomeView } from './components/Home';
import { ArchiveView, TasksView, TrashView } from './components/Views';
import { TemplatesView } from './components/TemplatesView';
import { JournalView } from './components/JournalView';
import { FilesView } from './components/FilesView';
import { VaultCatalogView } from './components/VaultCatalogView';
import { VaultImageView } from './components/VaultImageView';
import { VaultMediaView } from './components/VaultMediaView';
import { VaultPdfView } from './components/VaultPdfView';
import { commitEditors, undoRedo } from './editor/commits';
import { captureFilesToToday, captureToToday, ensureToday, writeAutoBackup } from './operations';
import { dateKey, findDailyNote } from '../core/daily';
import { isEffectivelyTrashed } from '../core/tree';
import { validateVaultCatalogImagePath, validateVaultCatalogPdfPath } from '../core/vaultFiles';
import { startAutoSync, syncWith } from './sync';
import { startUpdateChecks } from './updates';
import { desktop, watchTitleBar } from './platform/desktop';
import {
  applySpellcheck,
  getPreferences,
  resolvedTheme,
  setPreferences,
  usePreferences,
} from './platform/preferences';
import type { Palette } from './platform/preferences';
import { openPage, parseRoute, routeHash, routeIdentity, useRoute } from './router';
import type { Route } from './router';
import {
  beginPaneResize,
  paneDropPositionFromPoint,
  paneSplitRatioAfterPointerDelta,
  paneSplitRatioForKey,
  previewPaneResize,
  MAX_VISIBLE_PANES,
  visiblePaneLeaves,
} from './paneLayout';
import type {
  PaneDropPosition,
  PaneLayout,
  PaneNode,
  PaneResizeSession,
  PaneSplit,
  PaneTabInstance,
} from './paneLayout';
import { paneLayoutGeometry } from './paneGeometry';
import { pageDropBelongsToEditor, paneDropEffect } from './paneDropPolicy';
import type { PaneDropKind } from './paneDropPolicy';
import { internalViewerForExtension } from './platform/fileOpening';
import { PAGE_DRAG_TYPE } from './editor/PageLink';
import {
  CATALOG_FILE_DRAG_TYPE,
  catalogFileForDragToken,
  catalogFileGenerationIsCurrent,
  catalogFileIsListedAtGeneration,
} from './catalogFileDrag';
import type { CatalogPaneFile } from './catalogFileDrag';
import { getUi, openDialog, setUi, toast, useUi } from './ui';
import { loadCustomCss } from './customCss';
import { loadTagColors } from './tagColors';
import {
  beginCurrentSplitResize,
  claimNavigation,
  commitPaneResize,
  getTabs,
  moveTabToPane,
  openImageResourceTab,
  openPdfResourceTab,
  openRouteInPane,
  PaneContext,
  PANE_TAB_DRAG_TYPE,
  readingPlaceIdentityForPane,
  routeHashForPane,
  runStartupNavigation,
  setActivePane,
  splitTabToPane,
  showInMain,
  startTabs,
  useTabs,
} from './tabs';
import type { PaneId } from './tabs';
import { flushPlaces } from './readingPlace';
import { forgetBrowserTabState, pruneBrowserTabStates } from './browserTabState';
import { clearPropertyHistory, getSession, getState, getWorkspaceSessionGeneration } from './workspace';

const AUTO_BACKUP_MS = 10 * 60 * 1000;

// the assistant is only loaded for people who turned it on
const AssistantPanel = lazy(() =>
  import('./assistant/AssistantPanel').then((module) => ({ default: module.AssistantPanel })),
);

const AgentClientView = lazy(() =>
  import('./assistant/AgentClientView').then((module) => ({ default: module.AgentClientView })),
);

const FloatingAgentChat = lazy(() =>
  import('./assistant/FloatingAgentChat').then((module) => ({ default: module.FloatingAgentChat })),
);

// the graph pulls in a physics library, it is only loaded when opened
const GraphView = lazy(() =>
  import('./components/GraphView').then((module) => ({ default: module.GraphView })),
);

function useTheme(theme: 'system' | 'light' | 'dark', palette: Palette) {
  useEffect(() => {
    const apply = () => {
      const resolved = resolvedTheme(theme);
      const root = document.documentElement;
      root.dataset.theme = resolved;
      root.dataset.palette = palette;
      root.style.colorScheme = resolved;
      // the window behind the page, and on a phone the strips around it, take the page's colour
      const page = getComputedStyle(root).getPropertyValue('--bg').trim();
      desktop?.setTheme(resolved, /^#[0-9a-f]{6}$/i.test(page) ? page : undefined);
    };
    watchTitleBar();
    apply();
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme, palette]);
}

// the mouse pointer hides while typing and comes back when the mouse moves, the way the electron app did
// and the system does in its own text fields. the web view on windows leaves it standing over the words
function useHidePointerWhileTyping() {
  useEffect(() => {
    const root = document.documentElement;
    let hidden = false;
    const onKey = (event: KeyboardEvent) => {
      if (hidden || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.length !== 1 && !['Enter', 'Backspace', 'Delete', 'Tab'].includes(event.key)) return;
      const target = event.target as HTMLElement | null;
      if (!target?.isContentEditable && !(target instanceof HTMLTextAreaElement)) return;
      hidden = true;
      root.dataset.typing = '';
    };
    const onMove = (event: PointerEvent) => {
      // a move of no distance comes with some keys and scrolling, only a real move shows it again
      if (!hidden || (event.type === 'pointermove' && event.movementX === 0 && event.movementY === 0)) return;
      hidden = false;
      delete root.dataset.typing;
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerdown', onMove, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerdown', onMove, true);
    };
  }, []);
}

// links and words shared from another app on a phone go into today's note, when morrow opens from the share
// sheet or comes back to the front. on a computer the quick capture box sends its notes here the same way
function useSharedText() {
  useEffect(
    () =>
      desktop?.onCaptureText?.((text) => {
        if (captureToToday(text)) toast(t('toasts.addedToToday'), { durationMs: 3000 });
      }),
    [],
  );
  useEffect(() => {
    if (!desktop?.takeShared) return;
    const take = () => {
      if (document.visibilityState !== 'visible') return;
      void desktop?.takeShared?.().then(async ({ text, files }) => {
        const words = text ? captureToToday(text) : false;
        const kept = files.length ? await captureFilesToToday(files) : 0;
        if (words || kept) toast(t('toasts.sharedSaved'), { durationMs: 3000 });
      });
    };
    take();
    document.addEventListener('visibilitychange', take);
    window.addEventListener('focus', take);
    return () => {
      document.removeEventListener('visibilitychange', take);
      window.removeEventListener('focus', take);
    };
  }, []);
}

// copying text says so at the bottom of the window, the way copying a picture does. a copy that put
// nothing on the clipboard says nothing
function useCopyToast() {
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      const field = document.activeElement;
      const copied = event.defaultPrevented
        ? Boolean(data && data.types.length > 0)
        : field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
          ? field.selectionStart !== field.selectionEnd
          : Boolean(document.getSelection()?.toString());
      if (!copied) return;
      // one toast however fast it is pressed again
      const message = t('toasts.textCopied');
      if (getUi().toasts.some((entry) => entry.message === message)) return;
      toast(message, { durationMs: 2000 });
    };
    document.addEventListener('copy', onCopy);
    return () => document.removeEventListener('copy', onCopy);
  }, []);
}

// pending edits are written before the window goes away
function useLifecycle() {
  useEffect(() => {
    const session = getSession();
    const flush = () => {
      commitEditors();
      void session.flush();
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      commitEditors();
      if (desktop || !session.queue.hasPending()) return;
      void session.flush();
      event.preventDefault();
    };
    const onVisibility = () => document.visibilityState === 'hidden' && flush();
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onVisibility);

    let closePreparations = 0;
    const releaseCloseFence = () => {
      closePreparations = Math.max(0, closePreparations - 1);
      if (closePreparations === 0 && !session.hasDefaultRowCreationInFlight) session.setMutationFenced(false);
    };
    const unsubscribe = desktop?.onCommand(async (id, closeAttempt) => {
      if (id === 'app.prepareToClose') {
        commitEditors();
        flushPlaces();
        closePreparations += 1;
        session.setMutationFenced(true);
        const hasDefaultCreationPending = session.pendingDefaultRowCreationIds.length > 0;
        if (hasDefaultCreationPending && closeAttempt !== undefined) {
          try {
            await desktop?.vetoClose?.(closeAttempt);
          } catch {
            releaseCloseFence();
            return false;
          }
        }
        if (hasDefaultCreationPending) {
          let saved = false;
          try {
            saved = await session.flush();
          } catch {
            // Keep the row retryable and let the native veto hold this close attempt.
          }
          releaseCloseFence();
          if (!saved || session.pendingDefaultRowCreationIds.length > 0) {
            toast(
              session.saveStatus.error ??
                'A row with relation defaults is still waiting to save. Retry the same create action before closing.',
              { tone: 'error' },
            );
          } else {
            toast('A row with relation defaults was being created. Review its result, then close again.', { tone: 'info' });
          }
          return false;
        }
        await session.flush();
        await writeAutoBackup();
        return true;
      }
      if (id.startsWith('page:')) {
        if (getState().pages[id.slice(5)]) openPage(id.slice(5));
        return;
      }
      if ((id === 'go.back' || id === 'go.forward') && !claimNavigation()) return;
      if (id === 'edit.undo' || id === 'edit.redo') {
        undoRedo(id === 'edit.undo' ? 'undo' : 'redo');
        return;
      }
      runAction(id);
    });

    void loadCustomCss();
    const stopSync = startAutoSync();
    const stopUpdates = startUpdateChecks();
    // a vault just copied from another computer fills up straight away
    const copyFrom = sessionStorage.getItem('morrow.syncAfterOpen');
    if (copyFrom) {
      sessionStorage.removeItem('morrow.syncAfterOpen');
      void syncWith(copyFrom).then((result) =>
        toast(
          result.ok
            ? result.received === 1
              ? t('toasts.syncCopiedFilesSingle')
              : t('toasts.syncCopiedFilesPlural', { count: result.received })
            : t('toasts.syncCopyFailed', { error: result.error ?? '' }),
          {
            tone: result.ok ? 'info' : 'error',
            durationMs: 10_000,
          },
        ),
      );
    }
    const first = desktop ? setTimeout(() => void writeAutoBackup(), 30_000) : null;
    const timer = desktop ? setInterval(() => void writeAutoBackup(), AUTO_BACKUP_MS) : null;
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe?.();
      stopSync();
      stopUpdates();
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, []);
}

function viewFor(route: Route, pane: PaneId) {
  switch (route.name) {
    case 'page': {
      const identity = readingPlaceIdentityForPane(pane);
      const pageKey = [route.id, getWorkspaceSessionGeneration(), identity?.instanceId ?? 'unassigned'].join(
        ':',
      );
      return <PageView key={pageKey} id={route.id} find={route.find} anchor={route.anchor ?? null} />;
    }
    case 'tasks':
      return <TasksView />;
    case 'templates':
      return <TemplatesView />;
    case 'journal':
      return <JournalView />;
    case 'trash':
      return <TrashView />;
    case 'archive':
      return <ArchiveView />;
    case 'files':
      return <FilesView />;
    case 'catalog':
      return <VaultCatalogView />;
    case 'image':
      return <VaultImageView key={`${route.vaultId}:${route.path}`} path={route.path} vaultId={route.vaultId} />;
    case 'pdf':
      return <VaultPdfView key={`${route.vaultId}:${route.path}`} path={route.path} vaultId={route.vaultId} />;
    case 'media':
      return <VaultMediaView key={`${route.vaultId}:${route.path}`} path={route.path} vaultId={route.vaultId} />;
    case 'tags':
      return <TagsView />;
    case 'tag':
      return <TagView tag={route.tag} />;
    case 'review':
      return <ReviewView key={route.deck ?? ''} deck={route.deck ?? null} />;
    case 'graph':
      return <GraphView key={route.focus ?? 'all'} focus={route.focus} />;
    case 'search':
      return <SearchView query={route.query} />;
    case 'agent':
      return (
        <AgentClientView
          sessionId={route.sessionId ?? undefined}
          origin="tab"
          onOpenSessionManager={() => openDialog({ kind: 'sessionManager' })}
          onOpenSettings={() => openDialog({ kind: 'settings', section: 'assistant' })}
        />
      );
    case 'web':
      return <BrowserTab key={route.id} id={route.id} />;
    default:
      return <HomeView />;
  }
}

// how much room a side has, so its bars and page fit it whether it fills the window or half of it
type PaneSize = 'narrow' | 'medium' | 'wide';
function usePaneSize(ref: React.RefObject<HTMLElement | null>): PaneSize {
  const [size, setSize] = useState<PaneSize>('wide');
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = (width: number) => setSize(width < 620 ? 'narrow' : width < 900 ? 'medium' : 'wide');
    measure(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => entry && measure(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

interface PaneDropFeedback {
  position: PaneDropPosition;
  kind: PaneDropKind;
  rejected: boolean;
  message: TranslationKey;
}

function paneDropKind(dataTransfer: DataTransfer): PaneDropKind | null {
  if (dataTransfer.types.includes(PANE_TAB_DRAG_TYPE)) return 'tab';
  if (dataTransfer.types.includes(PAGE_DRAG_TYPE)) return 'page';
  if (dataTransfer.types.includes(CATALOG_FILE_DRAG_TYPE)) return 'file';
  return null;
}

function isPageEditorDropTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.ProseMirror'));
}

function currentPaneLayoutFor(pane: PaneId): RestoredLayout | null {
  const tabs = getTabs();
  if (!tabs.layoutMode || !tabs.layoutTemplate) return null;
  return visiblePaneLeaves(tabs.layoutTemplate).some((leaf) => leaf.id === pane)
    ? tabs.layoutTemplate
    : null;
}

function existingRouteInstance(hash: string): string | null {
  const tabs = getTabs();
  const layout = tabs.layoutMode ? tabs.layoutTemplate : null;
  if (!layout) return null;
  const identity = routeIdentity(parseRoute(hash));
  const matches = layout.tabs.filter(
    (instance) =>
      tabs.tabs.some((tab) => tab.id === instance.id) &&
      routeIdentity(parseRoute(instance.target)) === identity,
  );
  return (
    matches.find((instance) => instance.id === tabs.active)?.id ??
    matches.find((instance) => visiblePaneLeaves(layout).some((leaf) => leaf.tabId === instance.id))?.id ??
    matches[0]?.id ??
    null
  );
}

function validatedCatalogFileRoute(file: CatalogPaneFile): string | null {
  if (file.viewer === 'image') {
    const checked = validateVaultCatalogImagePath(file.path);
    if (!checked.ok || internalViewerForExtension(checked.value) !== 'image') return null;
    return routeHash({ name: 'image', path: checked.value, vaultId: file.vaultId });
  }
  const checked = validateVaultCatalogPdfPath(file.path);
  if (!checked.ok || internalViewerForExtension(checked.value) !== 'pdf') return null;
  return routeHash({ name: 'pdf', path: checked.value, vaultId: file.vaultId });
}

// one side of the window's content, a split tab shows two of these
function Pane({
  pane,
  route,
  active,
  style,
  empty = false,
  paneIndex = 1,
  acceptWorkspaceDrop = false,
}: {
  pane: PaneId;
  route: Route;
  active: boolean;
  style?: React.CSSProperties;
  empty?: boolean;
  paneIndex?: number;
  acceptWorkspaceDrop?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const size = usePaneSize(ref);
  const [dropFeedback, setDropFeedback] = useState<PaneDropFeedback | null>(null);
  const lastDropAnnouncement = useRef<string | null>(null);
  const paneLabel = acceptWorkspaceDrop
    ? t('tabs.paneTarget', { index: paneIndex })
    : pane === 'side'
      ? t('tabs.secondPage')
      : undefined;
  const getDropPosition = (event: React.DragEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return 'center' as const;
    return paneDropPositionFromPoint(
      (event.clientX - rect.left) / rect.width,
      (event.clientY - rect.top) / rect.height,
    );
  };
  const setFeedback = (next: PaneDropFeedback | null) => {
    setDropFeedback((current) =>
      current?.position === next?.position &&
      current?.kind === next?.kind &&
      current?.rejected === next?.rejected &&
      current?.message === next?.message
        ? current
        : next,
    );
    if (!next?.rejected) {
      lastDropAnnouncement.current = null;
      return;
    }
    const signature = `${next.position}:${next.message}`;
    if (lastDropAnnouncement.current !== signature) toast(t(next.message), { tone: 'error' });
    lastDropAnnouncement.current = signature;
  };
  const placeExistingTab = (id: string, position: PaneDropPosition): boolean => {
    const layout = currentPaneLayoutFor(pane);
    if (!layout || !layout.tabs.some((instance) => instance.id === id)) return false;
    if (position === 'center') {
      if (visiblePaneLeaves(layout).some((leaf) => leaf.id === pane && leaf.tabId === id)) {
        setActivePane(pane);
        return true;
      }
      return moveTabToPane(id, pane);
    }
    return splitTabToPane(id, pane, position);
  };
  const placePage = (id: string, position: PaneDropPosition): boolean => {
    const workspace = getState();
    const page = workspace.pages[id];
    if (!page || isEffectivelyTrashed(workspace.pages, page.id)) return false;
    const hash = routeHash({ name: 'page', id: page.id, find: null });
    const existing = existingRouteInstance(hash);
    if (existing) return placeExistingTab(existing, position);
    return position === 'center'
      ? openRouteInPane(hash, pane)
      : openRouteInPane(hash, pane, position);
  };
  const placeCatalogFile = async (file: CatalogPaneFile, position: PaneDropPosition) => {
    const bridge = desktop?.vault;
    const expectedWorkspaceGeneration = getWorkspaceSessionGeneration();
    const initialGeneration = bridge?.currentGeneration?.() ?? null;
    const route = validatedCatalogFileRoute(file);
    if (
      !bridge?.currentGeneration ||
      !route ||
      !catalogFileGenerationIsCurrent(file, file.vaultId, initialGeneration)
    ) {
      toast(t('tabs.dropUnavailable'), { tone: 'error' });
      return;
    }
    try {
      const identity = await bridge.identity();
      const currentGeneration = bridge.currentGeneration();
      if (
        getWorkspaceSessionGeneration() !== expectedWorkspaceGeneration ||
        !catalogFileGenerationIsCurrent(file, identity.id, currentGeneration)
      ) {
        toast(t('vaultCatalog.actionStale'), { tone: 'error' });
        return;
      }
      const stillListed = await catalogFileIsListedAtGeneration(
        file,
        (directory, cursor, limit) => bridge.listFilesPage(directory, cursor, limit),
      );
      const latestIdentity = await bridge.identity();
      const latestGeneration = bridge.currentGeneration();
      if (
        getWorkspaceSessionGeneration() !== expectedWorkspaceGeneration ||
        latestIdentity.id !== identity.id ||
        !catalogFileGenerationIsCurrent(file, latestIdentity.id, latestGeneration)
      ) {
        toast(t('vaultCatalog.actionStale'), { tone: 'error' });
        return;
      }
      if (!stillListed) {
        toast(t('tabs.dropUnavailable'), { tone: 'error' });
        return;
      }
    } catch {
      toast(t('vaultCatalog.identityError'), { tone: 'error' });
      return;
    }

    const latestLayout = currentPaneLayoutFor(pane);
    if (
      !latestLayout ||
      (position !== 'center' && visiblePaneLeaves(latestLayout).length >= MAX_VISIBLE_PANES)
    ) {
      toast(
        t(
          position !== 'center' &&
            latestLayout &&
            visiblePaneLeaves(latestLayout).length >= MAX_VISIBLE_PANES
            ? 'tabs.dropTabLimit'
            : 'tabs.dropUnavailable',
        ),
        { tone: 'error' },
      );
      return;
    }

    const existing = existingRouteInstance(route);
    const opened = existing
      ? placeExistingTab(existing, position)
      : file.viewer === 'image'
        ? openImageResourceTab(route, pane, position === 'center' ? undefined : position) === 'opened'
        : openPdfResourceTab(route, pane, position === 'center' ? undefined : position) === 'opened';
    if (!opened) {
      const layout = currentPaneLayoutFor(pane);
      toast(
        t(
          position !== 'center' &&
            layout &&
            visiblePaneLeaves(layout).length >= MAX_VISIBLE_PANES
            ? 'tabs.dropTabLimit'
            : 'tabs.dropUnavailable',
        ),
        { tone: 'error' },
      );
    }
  };
  const handlePaneDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (!acceptWorkspaceDrop) return;
    const kind = paneDropKind(event.dataTransfer);
    if (!kind) return;
    const position = getDropPosition(event);
    if (kind === 'page' && pageDropBelongsToEditor(position, isPageEditorDropTarget(event.target))) {
      setFeedback(null);
      return;
    }
    const layout = currentPaneLayoutFor(pane);
    const atLimit = Boolean(
      position !== 'center' &&
        layout &&
        visiblePaneLeaves(layout).length >= MAX_VISIBLE_PANES,
    );
    let staleFile = false;
    if (kind === 'file') {
      const token = event.dataTransfer.getData(CATALOG_FILE_DRAG_TYPE);
      const file = catalogFileForDragToken(token);
      const generation = desktop?.vault?.currentGeneration?.() ?? null;
      staleFile = Boolean(file && !catalogFileGenerationIsCurrent(file, file.vaultId, generation));
    }
    const rejected = !layout || atLimit || staleFile;
    const message: TranslationKey = atLimit
      ? 'tabs.dropTabLimit'
      : rejected
        ? 'tabs.dropUnavailable'
        : kind === 'tab'
          ? position === 'center' ? 'tabs.dropTabHere' : 'tabs.dropTabToSplit'
          : kind === 'page'
            ? position === 'center' ? 'tabs.dropPageHere' : 'tabs.dropPageToSplit'
            : position === 'center' ? 'tabs.dropFileHere' : 'tabs.dropFileToSplit';
    event.preventDefault();
    event.dataTransfer.dropEffect = paneDropEffect(kind, rejected);
    setFeedback({ position, kind, rejected, message });
  };
  const handlePaneDrop = (event: React.DragEvent<HTMLElement>) => {
    if (!acceptWorkspaceDrop) return;
    const kind = paneDropKind(event.dataTransfer);
    if (!kind) return;
    const position = getDropPosition(event);
    if (kind === 'page' && pageDropBelongsToEditor(position, isPageEditorDropTarget(event.target))) {
      setFeedback(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setFeedback(null);
    const layout = currentPaneLayoutFor(pane);
    if (!layout) {
      toast(t('tabs.dropUnavailable'), { tone: 'error' });
      return;
    }
    if (position !== 'center' && visiblePaneLeaves(layout).length >= MAX_VISIBLE_PANES) {
      toast(t('tabs.dropTabLimit'), { tone: 'error' });
      return;
    }
    if (kind === 'tab') {
      const id = event.dataTransfer.getData(PANE_TAB_DRAG_TYPE);
      if (!id || !placeExistingTab(id, position)) {
        toast(t('tabs.dropUnavailable'), { tone: 'error' });
      }
      return;
    }
    if (kind === 'page') {
      const id = event.dataTransfer.getData(PAGE_DRAG_TYPE);
      if (!id || !placePage(id, position)) toast(t('tabs.dropUnavailable'), { tone: 'error' });
      return;
    }
    const token = event.dataTransfer.getData(CATALOG_FILE_DRAG_TYPE);
    const file = catalogFileForDragToken(token);
    if (!file) {
      toast(t('tabs.dropUnavailable'), { tone: 'error' });
      return;
    }
    void placeCatalogFile(file, position);
  };
  return (
    <PaneContext.Provider value={pane}>
      <section
        ref={ref}
        className={[
          'pane',
          active && 'is-active',
          empty && 'is-empty',
          dropFeedback && 'is-drop-target',
        ].filter(Boolean).join(' ')}
        data-pane={pane}
        data-size={size}
        data-drop-position={dropFeedback?.position}
        style={style}
        aria-label={paneLabel}
        onPointerDownCapture={() => setActivePane(pane)}
        onFocusCapture={() => setActivePane(pane)}
        onDragOver={handlePaneDragOver}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setFeedback(null);
        }}
        onDropCapture={handlePaneDrop}
      >
        {empty ? (
          <div className="pane-empty-state">
            <div className="pane-empty-target">
              <Columns2 size={15} strokeWidth={1.8} />
              <span>{t('tabs.paneTarget', { index: paneIndex })}</span>
            </div>
            <h2>{t('tabs.emptyPaneTitle')}</h2>
            <button
              type="button"
              className="button pane-empty-select"
              aria-label={t('tabs.chooseTabForPane', { index: paneIndex })}
              onClick={() => {
                setActivePane(pane);
                setUi({ palette: true, paletteForSide: false, paletteTargetPane: pane });
              }}
            >
              <Columns2 size={15} strokeWidth={1.8} />
              {t('tabs.selectOpenTab')}
            </button>
            <p>{t('tabs.emptyPaneHint')}</p>
          </div>
        ) : (
          <ErrorBoundary resetKey={routeHash(route)}>
            <Suspense fallback={<div className="view" aria-busy="true" />}>{viewFor(route, pane)}</Suspense>
          </ErrorBoundary>
        )}
        {dropFeedback && (
          <div
            className={`pane-drop-indicator${dropFeedback.rejected ? ' is-rejected' : ''}${dropFeedback.message === 'tabs.dropTabLimit' ? ' is-limited' : ''}`}
            role={dropFeedback.rejected ? 'status' : undefined}
            aria-live={dropFeedback.rejected ? 'polite' : undefined}
            aria-atomic={dropFeedback.rejected ? 'true' : undefined}
            aria-hidden={dropFeedback.rejected ? undefined : 'true'}
          >
            <Columns2 size={16} strokeWidth={1.8} />
            <span>{t(dropFeedback.message)}</span>
          </div>
        )}
      </section>
    </PaneContext.Provider>
  );
}

type RestoredLayout = PaneLayout<PaneTabInstance<string>>;

function RestoredPaneTree({
  layout,
  node,
  focusedPaneId,
  geometry,
}: {
  layout: RestoredLayout;
  node: PaneNode;
  focusedPaneId: string;
  geometry: ReturnType<typeof paneLayoutGeometry>;
}) {
  if (node.kind === 'leaf') {
    const hash = routeHashForPane(node.id);
    const paneIndex = visiblePaneLeaves(layout).findIndex((leaf) => leaf.id === node.id) + 1;
    return (
      <Pane
        pane={node.id}
        route={parseRoute(hash)}
        active={node.id === focusedPaneId}
        empty={node.tabId === null && hash === '#/'}
        paneIndex={paneIndex}
        acceptWorkspaceDrop
      />
    );
  }
  return (
    <PaneTreeSplit
      key={`${layout.id}:${layout.topologyRevision}:${node.id}`}
      layout={layout}
      split={node}
      focusedPaneId={focusedPaneId}
      geometry={geometry}
    />
  );
}

interface PaneTreeResizeDrag {
  readonly session: PaneResizeSession;
  readonly pointerId: number;
  readonly rect: DOMRect;
  readonly initialRatio: number;
  readonly startCoordinate: number;
  readonly handle: HTMLDivElement;
  readonly onWindowKeyDown: (event: KeyboardEvent) => void;
}

function PaneTreeSplit({
  layout,
  split,
  focusedPaneId,
  geometry,
}: {
  layout: RestoredLayout;
  split: PaneSplit;
  focusedPaneId: string;
  geometry: ReturnType<typeof paneLayoutGeometry>;
}) {
  const [preview, setPreview] = useState<{ session: PaneResizeSession; ratio: number } | null>(null);
  const drag = useRef<PaneTreeResizeDrag | null>(null);
  const ratio = preview?.ratio ?? split.ratio;
  const previewLayout = preview ? previewPaneResize(layout, preview.session, preview.ratio) : layout;
  const visibleGeometry =
    previewLayout === layout ? geometry : paneLayoutGeometry(previewLayout.root);
  const bounds = visibleGeometry.splits.find((item) => item.split.id === split.id)?.rect;
  const clearDrag = (nextRatio: number | null, releaseCapture = true) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    window.removeEventListener('keydown', active.onWindowKeyDown, true);
    setPreview(null);
    if (releaseCapture && active.handle.hasPointerCapture(active.pointerId)) {
      active.handle.releasePointerCapture(active.pointerId);
    }
    const extent = split.axis === 'columns' ? active.rect.width : active.rect.height;
    if (nextRatio !== null && Math.abs(nextRatio - active.initialRatio) * extent > 1) {
      commitPaneResize(active.session, nextRatio);
    }
  };
  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      window.removeEventListener('keydown', active.onWindowKeyDown, true);
      if (active.handle.hasPointerCapture(active.pointerId)) {
        active.handle.releasePointerCapture(active.pointerId);
      }
    },
    [],
  );
  const pointerCoordinate = (event: React.PointerEvent<HTMLDivElement> | PointerEvent) =>
    split.axis === 'columns' ? event.clientX : event.clientY;
  const ratioAt = (event: React.PointerEvent<HTMLDivElement> | PointerEvent, active: PaneTreeResizeDrag) => {
    const extent = split.axis === 'columns' ? active.rect.width : active.rect.height;
    return paneSplitRatioAfterPointerDelta(
      active.initialRatio,
      active.startCoordinate,
      pointerCoordinate(event),
      extent,
    );
  };
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    const rect = event.currentTarget.parentElement?.getBoundingClientRect();
    const extent = split.axis === 'columns' ? rect?.width : rect?.height;
    const session = beginPaneResize(layout, split.id);
    if (!rect || !extent || extent <= 0 || !session) return;

    event.preventDefault();
    const handle = event.currentTarget;
    const onWindowKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      clearDrag(null, false);
    };
    drag.current = {
      session,
      pointerId: event.pointerId,
      rect,
      initialRatio: split.ratio,
      startCoordinate: pointerCoordinate(event),
      handle,
      onWindowKeyDown,
    };
    handle.setPointerCapture(event.pointerId);
    window.addEventListener('keydown', onWindowKeyDown, true);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (active.session.layoutId !== layout.id || active.session.topologyRevision !== layout.topologyRevision) {
      clearDrag(null, false);
      return;
    }
    setPreview({ session: active.session, ratio: ratioAt(event, active) });
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    clearDrag(ratioAt(event, active), false);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (drag.current) return;
    const nextRatio = paneSplitRatioForKey(split.axis, split.ratio, event.key, event.shiftKey);
    if (nextRatio === null) return;
    event.preventDefault();
    const session = beginPaneResize(layout, split.id);
    if (session) commitPaneResize(session, nextRatio);
  };
  const rectLabel = bounds
    ? [bounds.left, bounds.top, bounds.width, bounds.height].map((part) => part.toFixed(2)).join(',')
    : undefined;
  return (
    <div
      className="pane-tree-split"
      data-axis={split.axis}
      data-split-id={split.id}
      data-split-ratio={ratio.toFixed(4)}
      data-split-bounds={rectLabel}
    >
      <div className="pane-tree-part" style={{ flex: `${ratio} 1 0` }}>
        <RestoredPaneTree
          layout={layout}
          node={split.first}
          focusedPaneId={focusedPaneId}
          geometry={visibleGeometry}
        />
      </div>
      <div
        className="pane-tree-resizer"
        role="separator"
        aria-orientation={split.axis === 'columns' ? 'vertical' : 'horizontal'}
        aria-label={t('tabs.resizeSplit')}
        aria-valuemin={20}
        aria-valuemax={80}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuetext={`${Math.round(ratio * 100)}%`}
        tabIndex={0}
        data-split-id={split.id}
        data-split-ratio={ratio.toFixed(4)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={(event) => {
          if (drag.current?.pointerId === event.pointerId) clearDrag(null, false);
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerId === event.pointerId) clearDrag(null, false);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="pane-tree-part" style={{ flex: `${1 - ratio} 1 0` }}>
        <RestoredPaneTree
          layout={layout}
          node={split.second}
          focusedPaneId={focusedPaneId}
          geometry={visibleGeometry}
        />
      </div>
    </div>
  );
}

interface SplitResizeGesture {
  readonly session: PaneResizeSession | null;
  readonly activeTabId: string;
  readonly sideHash: string;
  readonly initialRatio: number;
  readonly startCoordinate: number;
  readonly handle: HTMLDivElement;
  readonly pointerId: number;
  readonly rect: DOMRect;
  readonly onWindowKeyDown: (event: KeyboardEvent) => void;
}

// The official v0 split and the compatible v2 two-pane adapter both use this divider.
function SplitResizer({
  ratio,
  splitId,
  onPreview,
}: {
  ratio: number;
  splitId: string;
  onPreview: (ratio: number | null) => void;
}) {
  const drag = useRef<SplitResizeGesture | null>(null);
  const finish = (nextRatio: number | null, releaseCapture = true) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    window.removeEventListener('keydown', active.onWindowKeyDown, true);
    onPreview(null);
    if (releaseCapture && active.pointerId >= 0 && active.handle.hasPointerCapture(active.pointerId)) {
      active.handle.releasePointerCapture(active.pointerId);
    }
    if (nextRatio === null || Math.abs(nextRatio - active.initialRatio) * active.rect.width <= 1) return;
    if (active.session) {
      commitPaneResize(active.session, nextRatio);
      return;
    }
    const latest = getTabs();
    const currentTab = latest.tabs.find((tab) => tab.id === active.activeTabId);
    if (
      latest.persistenceMode === 'current' ||
      latest.active !== active.activeTabId ||
      currentTab?.side?.hash !== active.sideHash
    )
      return;
    setPreferences({ splitShare: nextRatio });
  };
  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      window.removeEventListener('keydown', active.onWindowKeyDown, true);
      onPreview(null);
      if (active.pointerId >= 0 && active.handle.hasPointerCapture(active.pointerId)) {
        active.handle.releasePointerCapture(active.pointerId);
      }
    },
    [onPreview],
  );
  const begin = (
    handle: HTMLDivElement,
    pointerId: number,
    rect: DOMRect,
    startCoordinate = rect.left + ratio * rect.width,
  ) => {
    const latest = getTabs();
    const tab = latest.tabs.find((item) => item.id === latest.active);
    if (!tab?.side) return null;
    let session: PaneResizeSession | null = null;
    if (latest.persistenceMode === 'current') {
      session = beginCurrentSplitResize();
      if (!session || session.splitId !== splitId) return null;
    }
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finish(null, false);
    };
    drag.current = {
      session,
      activeTabId: latest.active,
      sideHash: tab.side.hash,
      initialRatio: ratio,
      startCoordinate,
      handle,
      pointerId,
      rect,
      onWindowKeyDown,
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return drag.current;
  };
  const ratioAt = (event: React.PointerEvent<HTMLDivElement> | PointerEvent, active: SplitResizeGesture) =>
    paneSplitRatioAfterPointerDelta(
      active.initialRatio,
      active.startCoordinate,
      event.clientX,
      active.rect.width,
    );
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    const handle = event.currentTarget;
    const rect = handle.parentElement?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    event.preventDefault();
    const active = begin(handle, event.pointerId, rect, event.clientX);
    if (active) handle.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    onPreview(ratioAt(event, active));
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    finish(ratioAt(event, active), false);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (drag.current) return;
    const nextRatio = paneSplitRatioForKey('columns', ratio, event.key, event.shiftKey);
    if (nextRatio === null) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const rect = handle.parentElement?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    if (begin(handle, -1, rect)) finish(nextRatio);
  };
  return (
    <div
      className="split-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuetext={`${Math.round(ratio * 100)}%`}
      aria-label={t('tabs.resizeSplit')}
      tabIndex={0}
      data-split-id={splitId}
      data-split-ratio={ratio.toFixed(4)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(event) => {
        if (drag.current?.pointerId === event.pointerId) finish(null, false);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) finish(null, false);
      }}
      onKeyDown={onKeyDown}
      onDoubleClick={(event) => {
        const handle = event.currentTarget;
        const rect = handle.parentElement?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        if (begin(handle, -1, rect)) finish(0.5);
      }}
    />
  );
}

// the first view after opening, once per window
// the peeking sidebar goes once the pointer moves well clear of it, but not while one of its menus is open.
// it waits a moment first, so a pointer that slips past its edge or over the window's title bar on the way
// to search doesn't send it away
const PEEK_GRACE_MS = 400;
function useSidebarPeek(peeking: boolean) {
  useEffect(() => {
    if (!peeking) return;
    let timer = 0;
    let lastX = 0;
    const clear = () => {
      window.clearTimeout(timer);
      timer = 0;
    };
    const later = () => {
      if (!timer) timer = window.setTimeout(() => setUi({ sidebarPeek: false }), PEEK_GRACE_MS);
    };
    const away = (x: number) => {
      const sidebar = document.querySelector('.sidebar');
      return !!sidebar && x > sidebar.getBoundingClientRect().right + 24;
    };
    const onMove = (event: PointerEvent) => {
      lastX = event.clientX;
      if (document.querySelector('.floating-layer') || !away(event.clientX)) clear();
      else later();
    };
    // the title bar is a drag area the page gets no pointer events over, so leaving the page above the
    // sidebar is still being over it
    const onLeave = () => {
      if (!document.querySelector('.floating-layer') && away(lastX)) later();
    };
    window.addEventListener('pointermove', onMove);
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      clear();
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [peeking]);
}

// ctrl plus and minus show the size the window is zoomed to for a moment
function ZoomLevel() {
  const [percent, setPercent] = useState<number | null>(null);
  useEffect(() => {
    let timer = 0;
    const stop = desktop?.onZoom?.((next) => {
      setPercent(next);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setPercent(null), 1200);
    });
    return () => {
      stop?.();
      window.clearTimeout(timer);
    };
  }, []);
  if (percent === null) return null;
  return (
    <div className="zoom-level" role="status">
      {percent}%
    </div>
  );
}

// true for a moment after the sidebar is shown or hidden, while it slides
function useSidebarSlide(open: boolean): boolean {
  const [sliding, setSliding] = useState(false);
  const was = useRef(open);
  useEffect(() => {
    if (was.current === open) return;
    was.current = open;
    setSliding(true);
    const timer = setTimeout(() => setSliding(false), 240);
    return () => clearTimeout(timer);
  }, [open]);
  return sliding;
}

let started = false;
function useStartPage() {
  useEffect(() => {
    if (started) return;
    started = true;
    if (getTabs().hasExplicitLaunchRoute || getSession().firstRun) return;
    const { startPage: start, hiddenModules, autoDaily } = getPreferences();
    if (start === 'last') return;
    if (start === 'home') {
      runStartupNavigation(() => showInMain(routeHash({ name: 'home' }), true));
    } else if (start === 'today' && !hiddenModules.includes('daily')) {
      runStartupNavigation(() => {
        // with notes made by hand only, a day without one opens on home rather than making an empty note
        const id = autoDaily ? ensureToday() : (findDailyNote(getState(), dateKey(new Date()))?.id ?? null);
        const route = id ? { name: 'page' as const, id, find: null } : { name: 'home' as const };
        showInMain(routeHash(route), true);
      });
    }
  }, []);
}

export function App() {
  const route = useRoute();
  const ui = useUi();
  const prefs = usePreferences();
  const tabs = useTabs();
  const [legacySplitPreview, setLegacySplitPreview] = useState<number | null>(null);
  useTheme(prefs.theme, prefs.palette);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.accent = prefs.accent;
    root.dataset.colorful = prefs.colorful ? 'true' : 'false';
    root.style.setProperty('--text-scale', String(prefs.textScale));
    // a custom accent sets the colour, the softer shades are mixed from it in color.css
    if (prefs.accent === 'custom') root.style.setProperty('--custom-accent', prefs.accentColor);
    else root.style.removeProperty('--custom-accent');
  }, [prefs.accent, prefs.colorful, prefs.textScale, prefs.accentColor]);
  useGlobalShortcuts();
  useCopyToast();
  useEffect(() => applySpellcheck(prefs.spellcheck), [prefs.spellcheck]);
  useEffect(
    () => startTabs({ restoreMainHash: getPreferences().startPage === 'last' && !getSession().firstRun }),
    [],
  );
  useEffect(() => {
    if (!tabs.persistenceIssue) return;
    console.warn(
      'The saved tab layout is protected; changes will stay temporary.',
      tabs.persistenceIssue,
    );
    toast(t('tabs.restoreTemporary'), { tone: 'error', durationMs: 12000 });
  }, [tabs.persistenceIssue]);
  useStartPage();
  useLifecycle();
  useHidePointerWhileTyping();
  useSharedText();
  const retainedBrowserTabs = useMemo(() => {
    const ids = new Set<string>();
    const visit = (hash: string) => {
      const target = parseRoute(hash);
      if (target.name === 'web') ids.add(target.id);
    };
    for (const tab of tabs.tabs) {
      visit(tab.hash);
      tab.back.forEach(visit);
      tab.forward.forEach(visit);
      if (tab.side) {
        visit(tab.side.hash);
        tab.side.back.forEach(visit);
        tab.side.forward.forEach(visit);
      }
    }
    for (const tab of tabs.layoutTemplate?.tabs ?? []) {
      visit(tab.target);
      tab.back.forEach(visit);
      tab.forward.forEach(visit);
    }
    for (const tab of Object.values(tabs.runtimePaneTargets)) {
      visit(tab.hash);
      tab.back.forEach(visit);
      tab.forward.forEach(visit);
      if (tab.side) {
        visit(tab.side.hash);
        tab.side.back.forEach(visit);
        tab.side.forward.forEach(visit);
      }
    }
    return ids;
  }, [tabs.tabs, tabs.layoutTemplate, tabs.runtimePaneTargets]);
  const previousBrowserTabs = useRef(retainedBrowserTabs);
  const prunedRestoredBrowserTabs = useRef(false);
  useEffect(() => {
    if (!prunedRestoredBrowserTabs.current) {
      pruneBrowserTabStates(retainedBrowserTabs);
      prunedRestoredBrowserTabs.current = true;
    }
    for (const id of previousBrowserTabs.current) {
      if (!retainedBrowserTabs.has(id)) {
        const api = desktop?.browserTabs;
        if (!api) {
          forgetBrowserTabState(id);
          continue;
        }
        const close = browserTabLifecycle.close(api, id);
        void close.done.then(
          () => {
            if (close.isCurrent()) forgetBrowserTabState(id);
          },
          () => undefined,
        );
      }
    }
    previousBrowserTabs.current = retainedBrowserTabs;
  }, [retainedBrowserTabs]);
  // the first time morrow opens on this computer it says hello and asks how it should look
  useEffect(() => {
    if (!getPreferences().onboarded) openDialog({ kind: 'welcome' });
  }, []);
  // tags keep the colours picked for them from the first page drawn
  useEffect(() => void loadTagColors(), []);

  useEffect(() => {
    setUi({ mobileSidebar: false, sidebarPeek: false });
    // undoing a property change on a page no longer in view would happen out of sight
    clearPropertyHistory();
  }, [route]);
  useSidebarPeek(!prefs.sidebarOpen && prefs.sidebarPeek && ui.sidebarPeek);
  const sliding = useSidebarSlide(prefs.sidebarOpen);

  const side = tabs.tabs.find((tab) => tab.id === tabs.active)?.side ?? null;
  const splitShare = legacySplitPreview ?? tabs.splitShare ?? prefs.splitShare;
  const sideRoute = useMemo(() => (side ? parseRoute(side.hash) : null), [side]);
  const restoredLayout = tabs.layoutMode ? tabs.layoutTemplate : null;
  const restoredGeometry = useMemo(
    () => (restoredLayout ? paneLayoutGeometry(restoredLayout.root) : null),
    [restoredLayout],
  );
  const legacySplitId =
    tabs.layoutTemplate?.root.kind === 'split'
      ? tabs.layoutTemplate.root.id
      : tabs.layoutTemplate
        ? `${tabs.layoutTemplate.id}:split:root`
        : `legacy:${tabs.active}:root`;

  return (
    <div
      className={`app${prefs.sidebarOpen ? '' : ' sidebar-collapsed'}${sliding ? ' sidebar-sliding' : ''}${!prefs.sidebarOpen && prefs.sidebarPeek && ui.sidebarPeek ? ' sidebar-peeking' : ''}${prefs.assistant && prefs.assistantOpen ? ' has-assistant' : ''}${ui.mobileSidebar ? ' mobile-sidebar-open' : ''}${ui.focusMode ? ' focus-mode' : ''}`}
    >
      <Sidebar />
      {!prefs.sidebarOpen && prefs.sidebarPeek && (
        <div
          className="sidebar-edge"
          aria-hidden="true"
          onPointerEnter={() => setUi({ sidebarPeek: true })}
        />
      )}
      <div className="scrim" aria-hidden="true" onClick={() => setUi({ mobileSidebar: false })} />
      <main className="main">
        <TabBar />
        <div className={`panes${restoredLayout || sideRoute ? ' is-split' : ''}`}>
          {restoredLayout && restoredGeometry ? (
            <RestoredPaneTree
              key={`${restoredLayout.id}:${restoredLayout.topologyRevision}`}
              layout={restoredLayout}
              node={restoredLayout.root}
              focusedPaneId={tabs.pane}
              geometry={restoredGeometry}
            />
          ) : (
            <>
              <Pane
                pane="main"
                route={route}
                active={!sideRoute || tabs.pane === 'main'}
                style={sideRoute ? { flexGrow: splitShare } : undefined}
              />
              {sideRoute && (
                <>
                  <SplitResizer
                    key={`${tabs.active}:${side?.hash ?? ''}`}
                    ratio={splitShare}
                    splitId={legacySplitId}
                    onPreview={setLegacySplitPreview}
                  />
                  <Pane
                    pane="side"
                    route={sideRoute}
                    active={tabs.pane === 'side'}
                    style={{ flexGrow: 1 - splitShare }}
                  />
                </>
              )}
            </>
          )}
        </div>
      </main>
      {prefs.assistant && prefs.assistantOpen && (desktop?.assistant || desktop?.acp) && (
        <Suspense fallback={null}>
          <AssistantPanel />
        </Suspense>
      )}
      {prefs.assistant && prefs.acpFloatingEnabled && desktop?.acp && (
        <Suspense fallback={null}>
          <FloatingAgentChat />
        </Suspense>
      )}
      {ui.palette && (
        <CommandPalette key={ui.paletteTargetPane ?? (ui.paletteForSide ? 'side' : 'main')} />
      )}
      <Dialogs />
      <Toasts />
      <ZoomLevel />
    </div>
  );
}
