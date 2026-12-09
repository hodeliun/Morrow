import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import {
  ArchiveRestore,
  ArrowUpRight,
  Columns2,
  FileWarning,
  Image as ImageIcon,
  ListPlus,
  RotateCcw,
  Smile,
  Trash2,
  ChevronRight,
  FileText,
  LayoutTemplate,
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { docToPlainText, findUnknownTypes, isDocEmpty } from '../../core/doc';
import { backlinksTo, unlinkedMentions } from '../../core/links';
import { displayTitle, emptyDoc } from '../../core/model';
import { resolveFormulaResultBackground } from '../../core/noteStyle';
import type { DocNode, PageId, PageMeta } from '../../core/model';
import { childrenOf, isEffectivelyTrashed } from '../../core/tree';
import { findTemplatesPage, listTemplates } from '../../core/templates';
import { RepeatBar } from './RepeatBar';
import { findDatabaseOf } from '../../core/database';
import { basename, conflictOriginal, stripExtension } from '../../core/vault/paths';
import { consumeOpenedAtPlace, opensAtPlace, PageEditor } from '../editor/PageEditor';
import { SourceEditor } from './SourceEditor';
import { CoverBanner, CoverPicker } from './Cover';
import { DailyNav, MadeThisDay } from './DailyNav';
import { Emoji } from './Emoji';
import { LockedPage } from './EncryptDialog';
import { PageProperties } from './PageProperties';
import { PageTags } from './TagsView';
import { applyTemplateTo, deleteForever, restorePage, setArchived, trashPage } from '../operations';
import { outlineShown, usePreferences } from '../platform/preferences';
import type { FooterSection } from '../platform/preferences';
import { readingPlace, rememberPlace } from '../readingPlace';
import type { ReadingPlaceContext } from '../readingPlace';
import { navigate, openPage, parseRoute, routeHash } from '../router';
import {
  openSide,
  isPrimaryPane,
  readingPlaceIdentityForPane,
  routeHashForPane,
  startupReadingFocusAllowed,
  tabIdForPane,
  targetPane,
  usePane,
} from '../tabs';
import { getUi, openDialog, setUi, useUi } from '../ui';
import { getSession, getWorkspaceSessionGeneration, run, useWorkspace } from '../workspace';
import {
  canFocusRestoredReadingPlace,
  isCurrentReadingRestore,
  isStartupReadingFocusTarget,
  matchesReadingPageRoute,
  watchReadingRestoreInteraction,
} from '../readingFocus';
import type { ReadingFocusLease, ReadingFocusState } from '../readingFocus';
import { Menu } from './Menu';
import type { MenuEntry } from './Menu';
import { getLocale, t } from '../i18n';
import { pageMenuEntries } from './pageMenu';
import { exactTime, relativeTime, useShowMore } from './primitives';
import { PageIcon } from './Sidebar';
import { TopBar } from './TopBar';
import { readSavedNoteStyle } from './noteStyleProjection';
import { PendingRestoreCancels } from '../readingPlaceRestore';

const EMPTY_DOC = emptyDoc();
const MAX_PRIMARY_ROUTE_CONVERGENCE_FRAMES = 60;

function isAvailableForReadingInput(element: Element): boolean {
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    if (
      ancestor.hasAttribute('hidden') ||
      ancestor.hasAttribute('inert') ||
      ancestor.getAttribute('aria-hidden') === 'true'
    )
      return false;
    if (typeof window !== 'undefined') {
      const style = window.getComputedStyle(ancestor);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
  }
  return document.visibilityState !== 'hidden';
}

// canvases and database views load the first time one is opened
const CanvasView = lazy(() => import('./CanvasView').then((module) => ({ default: module.CanvasView })));
const DatabaseView = lazy(() =>
  import('./database/DatabaseView').then((module) => ({ default: module.DatabaseView })),
);

// focuses right away, tiptap's own focus waits a frame and fast typing would land in the title
function focusStart(editor: Editor) {
  if (editor.isDestroyed) return;
  const { state, view } = editor;
  view.dispatch(state.tr.setSelection(TextSelection.atStart(state.doc)));
  view.focus();
}

// enter in the title starts a new line at the top of the page, taking any title text after the cursor
function openFirstLine(editor: Editor, text: string) {
  if (editor.isDestroyed) return;
  const { state, view } = editor;
  const first = state.doc.firstChild;
  if (!text && first?.type.name === 'paragraph' && first.content.size === 0) return focusStart(editor);
  const paragraph = state.schema.nodes.paragraph!.create(null, text ? state.schema.text(text) : null);
  const tr = state.tr.insert(0, paragraph);
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 1)).scrollIntoView());
  view.focus();
}

const pendingScrollIntentInvalidators = new WeakMap<HTMLElement, () => void>();
const READING_WHEEL_INTENT_MS = 250;
const READING_WHEEL_FRAME_IDLE_MS = 120;

function invalidatePendingScrollIntents(scroller: HTMLElement | null): void {
  if (scroller) pendingScrollIntentInvalidators.get(scroller)?.();
}

function hasNestedScrollConsumer(target: Element, scroller: HTMLElement, direction: number): boolean {
  for (let ancestor: Element | null = target; ancestor && ancestor !== scroller; ancestor = ancestor.parentElement) {
    if (!(ancestor instanceof HTMLElement)) continue;
    const style = window.getComputedStyle(ancestor);
    if (!['auto', 'scroll', 'overlay'].includes(style.overflowY)) continue;
    const maximum = ancestor.scrollHeight - ancestor.clientHeight;
    if (maximum <= 0.5) continue;
    const canConsume = direction > 0 ? ancestor.scrollTop < maximum - 0.5 : ancestor.scrollTop > 0.5;
    if (canConsume || ['contain', 'none'].includes(style.overscrollBehaviorY)) return true;
  }
  return false;
}

function canScrollInDirection(scroller: HTMLElement, direction: number): boolean {
  const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return direction > 0 ? scroller.scrollTop < maximum - 0.5 : scroller.scrollTop > 0.5;
}

// the first page shown after morrow opens also gets its cursor back, the way a document reopens
let firstPage = true;

interface RestoredFocusOwner {
  readonly paneId: string;
  readonly sessionGeneration: number;
}

const restoredFocusOwners = new WeakMap<Element, RestoredFocusOwner>();
let focusStartedByRestore: Element | null = null;
let restoredFocusedEditor: Element | null = null;

function restoreEditorFocus(editor: Editor, owner: RestoredFocusOwner): void {
  const element = editor.view.dom;
  restoredFocusOwners.set(element, owner);
  const previousFocusedEditor = restoredFocusedEditor;
  const previous = focusStartedByRestore;
  focusStartedByRestore = element;
  try {
    element.focus({ preventScroll: true });
  } finally {
    focusStartedByRestore = previous;
    restoredFocusedEditor =
      document.activeElement === element
        ? element
        : previousFocusedEditor && document.activeElement === previousFocusedEditor
          ? previousFocusedEditor
          : null;
  }
}

function scheduledReadingFocusIsCurrent(
  activeElement: Element | null,
  paneId: string,
  sessionGeneration: number,
): boolean {
  if (targetPane() !== paneId) return false;
  const currentActiveElement = document.activeElement;
  if (currentActiveElement === activeElement) return true;
  if (!(currentActiveElement instanceof Element)) return false;
  const owner = restoredFocusOwners.get(currentActiveElement);
  return (
    owner?.paneId === paneId &&
    owner.sessionGeneration === sessionGeneration
  );
}

function watchPageRestoreInteraction(
  target: Element | null,
  onInteract?: () => void,
): { didInteract(): boolean; dispose(): void } {
  let interacted = false;
  let disposed = false;
  const markInteracted = () => {
    if (disposed || interacted) return;
    interacted = true;
    onInteract?.();
  };
  const base = watchReadingRestoreInteraction(target, markInteracted);
  const onFocusIn: EventListener = (rawEvent) => {
    const event = rawEvent as FocusEvent;
    const focused = event.target instanceof Element ? event.target : null;
    if (
      focused &&
      focusStartedByRestore &&
      (focused === focusStartedByRestore || focusStartedByRestore.contains(focused))
    )
      return;
    restoredFocusedEditor = null;
    markInteracted();
  };
  const onFocusOut: EventListener = (rawEvent) => {
    const event = rawEvent as FocusEvent;
    const blurred = event.target instanceof Element ? event.target : null;
    if (!blurred || blurred !== restoredFocusedEditor) return;
    const transferTarget = focusStartedByRestore;
    const currentOwner = restoredFocusOwners.get(blurred);
    const transferOwner = transferTarget ? restoredFocusOwners.get(transferTarget) : undefined;
    if (
      transferTarget &&
      transferTarget !== blurred &&
      currentOwner &&
      transferOwner?.paneId === currentOwner.paneId &&
      transferOwner.sessionGeneration === currentOwner.sessionGeneration
    ) {
      queueMicrotask(() => {
        const active = document.activeElement;
        if (
          active instanceof Element &&
          (active === transferTarget || transferTarget.contains(active)) &&
          restoredFocusedEditor === transferTarget
        )
          return;
        if (restoredFocusedEditor === blurred) restoredFocusedEditor = null;
        markInteracted();
      });
      return;
    }
    markInteracted();
    queueMicrotask(() => {
      if (restoredFocusedEditor === blurred) restoredFocusedEditor = null;
    });
  };
  target?.addEventListener('focusin', onFocusIn, true);
  target?.addEventListener('focusout', onFocusOut, true);
  target?.addEventListener('blur', onFocusOut, true);

  return {
    didInteract: () => interacted || base.didInteract(),
    dispose() {
      disposed = true;
      base.dispose();
      target?.removeEventListener('focusin', onFocusIn, true);
      target?.removeEventListener('focusout', onFocusOut, true);
      target?.removeEventListener('blur', onFocusOut, true);
    },
  };
}

// puts the page back where it was left: scrolled as far down, the cursor where it was. the page can still be
// growing as images load, so the scroll is set again for a moment until it holds
function restorePlace(
  editor: Editor,
  scroller: HTMLElement | null,
  id: PageId,
  context: ReadingPlaceContext,
  focus: boolean,
  focusOwner: RestoredFocusOwner,
  canContinue: () => boolean,
): void {
  // legacy side aliases are only a fallback; new side events use the page's canonical entry
  if (!canContinue()) return;
  const place = readingPlace(id, context);
  if (!place || editor.isDestroyed) return;
  invalidatePendingScrollIntents(scroller);
  const { doc, tr } = editor.state;
  const size = doc.content.size;
  editor.view.dispatch(
    tr.setSelection(
      TextSelection.between(doc.resolve(Math.min(place.from, size)), doc.resolve(Math.min(place.to, size))),
    ),
  );
  if (focus) restoreEditorFocus(editor, focusOwner);
  if (!scroller) return;
  // at start the page can be filled in again after it was put back, the same page open on both sides of a
  // split is, so the scroll is held until it has stayed put for a while. scrolling by hand lets go at once
  let frames = 0;
  let held = 0;
  const done = () => {
    if (pendingPlaceRestoreCancels.finish(scroller, done)) restoring.delete(scroller);
    for (const type of STOP_RESTORING) scroller.removeEventListener(type, done);
    interaction.dispose();
  };
  const interaction = watchPageRestoreInteraction(document.body, done);
  pendingPlaceRestoreCancels.replace(scroller, done);
  restoring.add(scroller);
  for (const type of STOP_RESTORING) scroller.addEventListener(type, done, { passive: true, once: true });
  const apply = () => {
    if (
      !scroller.isConnected ||
      !restoring.has(scroller) ||
      !pendingPlaceRestoreCancels.isCurrent(scroller, done) ||
      editor.isDestroyed ||
      !editor.view.dom.isConnected ||
      !canContinue()
    )
      return done();
    if (Math.abs(scroller.scrollTop - place.scroll) > 2) {
      scroller.scrollTop = place.scroll;
      held = 0;
    } else held++;
    if (held < 20 && ++frames < 180) requestAnimationFrame(apply);
    else done();
  };
  apply();
}

// pages being scrolled back to where they were left, their scrolling until then isn't a new place
const restoring = new WeakSet<HTMLElement>();
const pendingPlaceRestoreCancels = new PendingRestoreCancels<HTMLElement>();
const STOP_RESTORING = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;

interface ReadingWheelIntent {
  readonly event: WheelEvent;
  readonly target: Element;
  readonly direction: number;
  readonly context: ReadingPlaceContext;
  readonly expiresAt: number;
  lastPosition: number;
  lastScrollTime: number | null;
  hasCapturedFrame: boolean;
  timer: number | null;
}

export function PageView({ id, find, anchor }: { id: PageId; find: string | null; anchor?: string | null }) {
  const state = useWorkspace();
  const page = state.pages[id];
  const pageReady = page !== undefined;
  const [editing, setEditing] = useState(false);
  const [coverPicker, setCoverPicker] = useState<HTMLElement | null>(null);
  // the page whose header asked for a first property, so the request does not follow to another page
  const [addingFor, setAddingFor] = useState<PageId | null>(null);
  // a database with text of its own keeps showing it above its views, even once that text is cleared
  const [databaseTextFor, setDatabaseTextFor] = useState<PageId | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<Editor | null>(null);
  // enter in the title can arrive before the editor exists, focus it once it does
  const focusWhenReady = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pane = usePane();
  const placeIdentity = readingPlaceIdentityForPane(pane);
  const isSidePlace = placeIdentity?.side ?? pane === 'side';
  const sessionGeneration = getWorkspaceSessionGeneration();
  const placeContext: ReadingPlaceContext | null = placeIdentity
    ? {
        side: isSidePlace,
        instance: {
          sessionGeneration,
          instanceId: placeIdentity.instanceId,
          paneId: placeIdentity.paneId,
        },
      }
    : null;
  const activeReadingPointers = useRef(new Map<number, number>());
  const activeReadingTouches = useRef(new Map<number, number>());
  const wheelIntents = useRef<ReadingWheelIntent[]>([]);
  const selectionKeyEvent = useRef<KeyboardEvent | null>(null);
  const selectionChangeAfterKeyEvent = useRef<KeyboardEvent | null>(null);
  const selectionKeyTimer = useRef<number | null>(null);
  const prefs = usePreferences();
  const reading = prefs.readingMode;
  const ui = useUi();

  const currentReadingView = () => {
    if (find || anchor) return false;
    const scroller = scrollRef.current;
    const expected = placeIdentity;
    if (
      !scroller?.isConnected ||
      !expected ||
      !placeContext?.instance ||
      getWorkspaceSessionGeneration() !== placeContext.instance.sessionGeneration ||
      !isAvailableForReadingInput(scroller)
    )
      return false;
    const assigned = readingPlaceIdentityForPane(pane);
    const route = parseRoute(routeHashForPane(pane));
    return (
      scroller.closest<HTMLElement>('.pane')?.dataset.pane === expected.paneId &&
      assigned?.tabId === expected.tabId &&
      assigned.instanceId === expected.instanceId &&
      assigned.paneId === expected.paneId &&
      assigned.side === expected.side &&
      tabIdForPane(pane) === expected.tabId &&
      route.name === 'page' &&
      route.id === id &&
      !route.find &&
      !route.anchor
    );
  };
  const readingCaptureState = useRef({ currentReadingView, placeContext });
  useLayoutEffect(() => {
    readingCaptureState.current = { currentReadingView, placeContext };
  });

  const persistScrollFromEvent = (event: Event, expectedDirection?: number, rejectCanceled = false) => {
    const scroller = scrollRef.current;
    const target = event.target instanceof Element ? event.target : null;
    const current = currentReadingView();
    if (
      !event.isTrusted ||
      (rejectCanceled && event.defaultPrevented) ||
      !scroller?.isConnected ||
      !target ||
      !scroller.contains(target) ||
      !isAvailableForReadingInput(target) ||
      !current ||
      !placeContext ||
      (expectedDirection !== undefined &&
        (hasNestedScrollConsumer(target, scroller, expectedDirection) ||
          !canScrollInDirection(scroller, expectedDirection)))
    )
      return;

    const before = scroller.scrollTop;
    queueMicrotask(() => {
      const microtaskCurrent = currentReadingView();
      if ((rejectCanceled && event.defaultPrevented) || !microtaskCurrent) return;
      requestAnimationFrame(() => {
        const frameCurrent = currentReadingView();
        if (
          (rejectCanceled && event.defaultPrevented) ||
          !scroller.isConnected ||
          !scroller.contains(target) ||
          !isAvailableForReadingInput(target) ||
          !frameCurrent
        )
          return;
        // Some browser scroll updates land after the next frame; the second frame observes them without
        // keeping a long-lived intent.
        requestAnimationFrame(() => {
          const finalCurrent = currentReadingView();
          const delta = scroller.scrollTop - before;
          if (
            (rejectCanceled && event.defaultPrevented) ||
            !scroller.isConnected ||
            !scroller.contains(target) ||
            !isAvailableForReadingInput(target) ||
            !finalCurrent
          )
            return;
          if (delta === 0 || (expectedDirection !== undefined && Math.sign(delta) !== expectedDirection))
            return;
          rememberPlace(id, { scroll: scroller.scrollTop }, placeContext);
        });
      });
    });
  };
  const noteSelectionKey = (event: KeyboardEvent) => {
    if (
      !event.isTrusted ||
      ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Escape', 'Fn'].includes(event.key) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    selectionKeyEvent.current = event;
    selectionChangeAfterKeyEvent.current = null;
    if (selectionKeyTimer.current !== null) window.clearTimeout(selectionKeyTimer.current);
    selectionKeyTimer.current = window.setTimeout(() => clearSelectionKeyIntent(), 100);
  };

  const clearSelectionKeyIntent = () => {
    if (selectionKeyTimer.current !== null) window.clearTimeout(selectionKeyTimer.current);
    selectionKeyTimer.current = null;
    selectionKeyEvent.current = null;
    selectionChangeAfterKeyEvent.current = null;
  };

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const pendingIntents = wheelIntents.current;
    const activePointers = activeReadingPointers.current;
    const activeTouches = activeReadingTouches.current;
    const onSelectionChange = () => {
      const keyEvent = selectionKeyEvent.current;
      const active = document.activeElement;
      if (
        keyEvent &&
        performance.now() - keyEvent.timeStamp <= 100 &&
        active instanceof Element &&
        scroller.contains(active) &&
        active.closest('.ProseMirror')
      )
        selectionChangeAfterKeyEvent.current = keyEvent;
    };
    const removeIntent = (intent: ReadingWheelIntent) => {
      if (intent.timer !== null) window.clearTimeout(intent.timer);
      const index = pendingIntents.indexOf(intent);
      if (index >= 0) pendingIntents.splice(index, 1);
    };
    const armIntentExpiry = (intent: ReadingWheelIntent, delay: number) => {
      if (intent.timer !== null) window.clearTimeout(intent.timer);
      const remaining = Math.max(0, intent.expiresAt - performance.now());
      intent.timer = window.setTimeout(() => removeIntent(intent), Math.min(delay, remaining));
    };
    const clearPendingIntents = () => {
      for (const intent of [...pendingIntents]) removeIntent(intent);
    };
    const onWheelCapture = (event: WheelEvent) => {
      const direction = Math.sign(event.deltaY);
      const target = event.target instanceof Element ? event.target : null;
      const context = readingCaptureState.current.placeContext;
      if (!event.isTrusted) return;
      if (target && scroller.contains(target) && hasNestedScrollConsumer(target, scroller, direction)) {
        clearPendingIntents();
        return;
      }
      if (
        event.defaultPrevented ||
        !direction ||
        !target ||
        !scroller.contains(target) ||
        !isAvailableForReadingInput(target) ||
        !readingCaptureState.current.currentReadingView() ||
        !context ||
        !canScrollInDirection(scroller, direction)
      ) {
        clearPendingIntents();
        return;
      }

      // A newer eligible wheel is an observable input boundary, even if it is later canceled.
      clearPendingIntents();

      const intent: ReadingWheelIntent = {
        event,
        target,
        direction,
        context,
        expiresAt: performance.now() + READING_WHEEL_INTENT_MS,
        lastPosition: scroller.scrollTop,
        lastScrollTime: null,
        hasCapturedFrame: false,
        timer: null,
      };
      armIntentExpiry(intent, READING_WHEEL_INTENT_MS);
      pendingIntents.push(intent);
      if (pendingIntents.length > 8) removeIntent(pendingIntents[0]!);
      // Native capture runs before downstream handlers can cancel the wheel.
      requestAnimationFrame(() => {
        if (
          event.defaultPrevented ||
          !readingCaptureState.current.currentReadingView() ||
          !isAvailableForReadingInput(target)
        )
          removeIntent(intent);
      });
    };
    const onScroll = (event: Event) => {
      if (
        !readingCaptureState.current.currentReadingView() ||
        !isAvailableForReadingInput(scroller) ||
        restoring.has(scroller)
      ) {
        clearPendingIntents();
        return;
      }

      const position = scroller.scrollTop;
      const scrollTime = event.timeStamp;
      // Scroll events have no origin metadata. Keep follow-on positions only while directionally
      // continuous and within a short quiet window, still capped from the original wheel event.
      for (const candidate of [...pendingIntents]) {
        const sinceWheel = scrollTime - candidate.event.timeStamp;
        const sinceScroll =
          candidate.lastScrollTime === null ? null : scrollTime - candidate.lastScrollTime;
        const delta = position - candidate.lastPosition;
        if (
          candidate.event.defaultPrevented ||
          !candidate.target.isConnected ||
          !scroller.contains(candidate.target) ||
          !isAvailableForReadingInput(candidate.target) ||
          performance.now() >= candidate.expiresAt
        ) {
          removeIntent(candidate);
          continue;
        }
        // A delayed scroll event from before this wheel is unrelated and must not consume its intent.
        if (sinceWheel < 0 || (sinceScroll !== null && sinceScroll < 0)) continue;
        if (
          sinceWheel > READING_WHEEL_INTENT_MS ||
          (sinceScroll !== null && sinceScroll > READING_WHEEL_FRAME_IDLE_MS) ||
          (candidate.hasCapturedFrame && delta !== 0 && Math.sign(delta) !== candidate.direction)
        )
          removeIntent(candidate);
        else if (!candidate.hasCapturedFrame && delta !== 0 && Math.sign(delta) !== candidate.direction) {
          // A new wheel can arrive while the previous gesture still has a residual scroll frame.
          // Observe that position without consuming the new intent; its first compatible frame follows.
          candidate.lastPosition = position;
        }
      }
      const intent = pendingIntents.find((candidate) => {
        const sinceWheel = scrollTime - candidate.event.timeStamp;
        const sinceScroll =
          candidate.lastScrollTime === null ? sinceWheel : scrollTime - candidate.lastScrollTime;
        const delta = position - candidate.lastPosition;
        const maximumGap =
          candidate.lastScrollTime === null && !candidate.hasCapturedFrame
            ? READING_WHEEL_INTENT_MS
            : READING_WHEEL_FRAME_IDLE_MS;
        if (sinceWheel < 0 || sinceWheel > READING_WHEEL_INTENT_MS || sinceScroll < 0 || sinceScroll > maximumGap)
          return false;
        return delta !== 0 && Math.sign(delta) === candidate.direction;
      });
      if (!intent) return;

      rememberPlace(id, { scroll: position }, intent.context);
      intent.lastPosition = position;
      intent.lastScrollTime = scrollTime;
      intent.hasCapturedFrame = true;
      armIntentExpiry(intent, READING_WHEEL_FRAME_IDLE_MS);
      for (const candidate of [...pendingIntents]) {
        if (candidate !== intent && candidate.event.timeStamp <= scrollTime) removeIntent(candidate);
      }
    };
    const invalidateOnUserGesture = (event: Event) => {
      if (event.isTrusted) clearPendingIntents();
    };
    pendingScrollIntentInvalidators.set(scroller, clearPendingIntents);
    for (const type of ['pointerdown', 'touchstart', 'keydown', 'click'] as const)
      document.addEventListener(type, invalidateOnUserGesture, true);
    // Keep wheel delivery on the main thread so the intent is registered before Chromium applies
    // the compositor scroll. This handler never cancels the event; later listeners still can.
    scroller.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      scroller.removeEventListener('wheel', onWheelCapture, true);
      scroller.removeEventListener('scroll', onScroll);
      document.removeEventListener('selectionchange', onSelectionChange);
      for (const type of ['pointerdown', 'touchstart', 'keydown', 'click'] as const)
        document.removeEventListener(type, invalidateOnUserGesture, true);
      if (pendingScrollIntentInvalidators.get(scroller) === clearPendingIntents)
        pendingScrollIntentInvalidators.delete(scroller);
      clearPendingIntents();
      activePointers.clear();
      activeTouches.clear();
      if (selectionKeyTimer.current !== null) window.clearTimeout(selectionKeyTimer.current);
      selectionKeyTimer.current = null;
      selectionKeyEvent.current = null;
      selectionChangeAfterKeyEvent.current = null;
    };
  }, [
    id,
    pane,
    pageReady,
    find,
    anchor,
    placeIdentity?.instanceId,
    placeIdentity?.paneId,
    sessionGeneration,
  ]);

  useEffect(() => {
    if (state.pages[id]) run({ type: 'page.markOpened', id, now: Date.now() });
    // only when a different page opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!page) {
    return (
      <div className="view">
        <TopBar />
        <div className="empty-state">
          <FileWarning size={28} strokeWidth={1.5} />
          <h1>{t('page.pageNotFoundTitle')}</h1>
          <p>{t('page.pageNotFoundBody')}</p>
          <button type="button" className="button" onClick={() => navigate({ name: 'home' })}>
            {t('page.goHome')}
          </button>
        </div>
      </div>
    );
  }

  const trashed = isEffectivelyTrashed(state.pages, id);
  const unreadable = getSession().unreadable.has(id);
  const protectionReason = getSession().protectedReasons.get(id);
  const isTemplate = page.parentId !== null && page.parentId === findTemplatesPage(state)?.id;
  const doc = state.docs[id] ?? EMPTY_DOC;
  const savedNoteStyle = page.kind === 'page' ? readSavedNoteStyle(page.extra) : null;
  const formulaResultBackground = resolveFormulaResultBackground(
    savedNoteStyle?.formulaResultBackground,
    page.calculatedResultBackground,
  );

  const menu = (): MenuEntry[] => {
    const words = docToPlainText(doc).split(/\s+/).filter(Boolean).length;
    const info: MenuEntry = {
      heading: t('pageMenu.infoHeading', {
        words: words.toLocaleString(getLocale()),
        time: relativeTime(page.createdAt),
      }),
      title: [
        t('topBar.created', { time: exactTime(page.createdAt) }),
        t('topBar.edited', { time: exactTime(page.updatedAt) }),
      ].join('\n'),
    };
    if (trashed || unreadable) return [info];
    return [info, ...pageMenuEntries(id, () => titleRef.current?.focus())];
  };

  const hasText = page.kind === 'database' && !isDocEmpty(doc);
  if (hasText && databaseTextFor !== id) setDatabaseTextFor(id);
  const showText = page.kind !== 'database' || hasText || databaseTextFor === id;

  const database = findDatabaseOf(state, page);
  // rows and pages that already show properties add more from that list instead
  const canAddProperty =
    page.kind === 'page' &&
    !database &&
    !unreadable &&
    Object.keys(page.extra).length === 0 &&
    addingFor !== id;

  if (page.kind === 'canvas') {
    return (
      <div className="view">
        <TopBar page={page} editing={editing} menu={menu} />
        {trashed && (
          <div className="banner" role="note">
            <span>{t('page.canvasInTrash')}</span>
            <button
              type="button"
              className="button small"
              onClick={() => restorePage(findTrashedAncestor(state.pages, id) ?? id)}
            >
              <RotateCcw size={14} /> {t('page.restore')}
            </button>
          </div>
        )}
        {unreadable ? (
          <div className="banner is-error" role="alert">
            {t('page.canvasUnreadable')}
          </div>
        ) : (
          <Suspense fallback={<div className="canvas-view" aria-busy="true" />}>
            <CanvasView pageId={id} doc={state.docs[id]} editable={!trashed} />
          </Suspense>
        )}
      </div>
    );
  }

  return (
    <div className="view">
      <TopBar page={page} editing={editing} menu={menu} />
      <div
        className="page-scroll"
        ref={scrollRef}
        onTouchStartCapture={(event) => {
          for (const touch of Array.from(event.touches))
            activeReadingTouches.current.set(touch.identifier, touch.clientY);
        }}
        onTouchMoveCapture={(event) => {
          const touch = event.changedTouches[0];
          if (!touch) return;
          const before = activeReadingTouches.current.get(touch.identifier);
          activeReadingTouches.current.set(touch.identifier, touch.clientY);
          const direction = before === undefined ? 0 : Math.sign(before - touch.clientY);
          if (direction) persistScrollFromEvent(event.nativeEvent, direction, true);
        }}
        onTouchEndCapture={(event) => {
          for (const touch of Array.from(event.changedTouches))
            activeReadingTouches.current.delete(touch.identifier);
        }}
        onTouchCancelCapture={(event) => {
          for (const touch of Array.from(event.changedTouches))
            activeReadingTouches.current.delete(touch.identifier);
        }}
        onPointerDownCapture={(event) => {
          clearSelectionKeyIntent();
          if (event.button !== 0 || event.pointerType === 'touch') return;
          const target = event.target instanceof Element ? event.target : null;
          if (
            !target ||
            target !== event.currentTarget ||
            !isAvailableForReadingInput(target) ||
            !currentReadingView()
          )
            return;
          activeReadingPointers.current.set(event.pointerId, event.clientY);
          // Native scrollbar track clicks can move the thumb without a pointermove.
          persistScrollFromEvent(event.nativeEvent, undefined, true);
        }}
        onPointerMoveCapture={(event) => {
          if (event.buttons === 0) {
            activeReadingPointers.current.delete(event.pointerId);
            return;
          }
          const before = activeReadingPointers.current.get(event.pointerId);
          if (before === undefined) return;
          activeReadingPointers.current.set(event.pointerId, event.clientY);
          const direction = Math.sign(event.clientY - before);
          if (direction) persistScrollFromEvent(event.nativeEvent, direction, true);
        }}
        onPointerUpCapture={(event) => activeReadingPointers.current.delete(event.pointerId)}
        onPointerCancelCapture={(event) => activeReadingPointers.current.delete(event.pointerId)}
        onKeyDownCapture={(event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (
            !target ||
            !event.currentTarget.contains(target) ||
            !isAvailableForReadingInput(target) ||
            !currentReadingView()
          )
            return;
          if (target.closest('.ProseMirror')) noteSelectionKey(event.nativeEvent);
          if (
            ['ArrowDown', 'PageDown', 'End', ' ', 'ArrowUp', 'PageUp', 'Home'].includes(event.key) &&
            !target.closest('.ProseMirror, input, textarea, select, button, [role="button"]')
          ) {
            const down =
              ['ArrowDown', 'PageDown', 'End'].includes(event.key) || (event.key === ' ' && !event.shiftKey);
            const direction = down ? 1 : -1;
            persistScrollFromEvent(event.nativeEvent, direction, true);
          }
        }}
        onKeyPressCapture={(event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest('.ProseMirror') && isAvailableForReadingInput(target) && currentReadingView())
            noteSelectionKey(event.nativeEvent);
        }}
      >
        {trashed && (
          <div className="banner" role="note">
            <span>{t('page.pageInTrash')}</span>
            <button
              type="button"
              className="button small"
              onClick={() => restorePage(findTrashedAncestor(state.pages, id) ?? id)}
            >
              <RotateCcw size={14} /> {t('page.restore')}
            </button>
            <button
              type="button"
              className="button small danger"
              onClick={() => deleteForever(findTrashedAncestor(state.pages, id) ?? id)}
            >
              <Trash2 size={14} /> {t('page.deleteForever')}
            </button>
          </div>
        )}
        {!trashed && page.archivedAt !== null && (
          <div className="banner" role="note">
            <span>{t('page.pageArchived')}</span>
            <button type="button" className="button small" onClick={() => setArchived(id, false)}>
              <ArchiveRestore size={14} /> {t('page.unarchive')}
            </button>
          </div>
        )}
        {page.kind !== 'database' && !unreadable && outlineShown(prefs, page.id) && <Outline doc={doc} />}
        <CoverBanner page={page} editable={!trashed && !unreadable && !reading} />
        <article
          className={`page font-${savedNoteStyle?.font ?? prefs.font} width-${savedNoteStyle?.width ?? prefs.pageWidths[page.id] ?? prefs.width}${page.cover ? ' has-cover' : ''}`}
          data-note-style={savedNoteStyle ? 'saved' : undefined}
          data-formula-result-background={formulaResultBackground ? undefined : 'false'}
          style={
            savedNoteStyle
              ? ({
                  '--note-font-size': `${savedNoteStyle.fontSize}px`,
                  '--note-line-height': String(savedNoteStyle.lineHeight),
                  '--note-block-spacing': `${savedNoteStyle.blockSpacing}px`,
                } as React.CSSProperties)
              : undefined
          }
        >
          {!trashed && <ConflictBanner id={id} />}
          {page.icon && (
            <div className="page-icon-row">
              <button
                type="button"
                className="page-icon"
                aria-label={t('page.changeIcon')}
                disabled={trashed || unreadable}
                onClick={() => openDialog({ kind: 'icon', pageId: id })}
              >
                <Emoji emoji={page.icon} />
              </button>
            </div>
          )}
          {!trashed && !unreadable && (!page.icon || !page.cover || canAddProperty) && (
            <div className="page-header-actions">
              {!page.icon && (
                <button
                  type="button"
                  className="add-icon"
                  onClick={() => openDialog({ kind: 'icon', pageId: id })}
                >
                  <Smile size={14} /> {t('page.addIcon')}
                </button>
              )}
              {!page.cover && (
                <button
                  type="button"
                  className="add-icon"
                  onClick={(event) => setCoverPicker(event.currentTarget)}
                >
                  <ImageIcon size={14} /> {t('page.addCover')}
                </button>
              )}
              {canAddProperty && (
                <button type="button" className="add-icon" onClick={() => setAddingFor(id)}>
                  <ListPlus size={14} /> {t('page.addProperty')}
                </button>
              )}
            </div>
          )}
          {coverPicker && (
            <CoverPicker page={page} anchor={coverPicker} onClose={() => setCoverPicker(null)} />
          )}
          {page.dailyDate && <DailyNav page={page} />}
          <h1 className="page-title-heading">
            <TitleField
              page={page}
              readOnly={trashed || unreadable || reading}
              inputRef={titleRef}
              onEnter={(rest) => {
                const editor = editorRef.current;
                if (!editor) focusWhenReady.current = true;
                else if (rest === null || !editor.isEditable) focusStart(editor);
                else openFirstLine(editor, rest);
              }}
            />
          </h1>
          {page.kind !== 'database' && (
            <PageTags page={page} editable={!trashed && !unreadable && !reading} />
          )}
          {isTemplate && <RepeatBar page={page} editable={!trashed && !unreadable && !reading} />}
          {!unreadable && (
            <PageProperties
              page={page}
              database={database?.database ? { id: database.id, database: database.database } : null}
              editable={!trashed && !reading}
              adding={addingFor === id}
              onAdded={() => setAddingFor(null)}
            />
          )}
          {unreadable && protectionReason ? (
            <>
              <div className="banner is-error" role="alert">
                {t('page.contentUnreadable')} {protectionReason}
              </div>
              <pre className="readonly-text">{docToPlainText(doc)}</pre>
            </>
          ) : unreadable && page.encrypted ? (
            <LockedPage page={page} />
          ) : unreadable ? (
            <div className="banner is-error" role="alert">
              {t('page.contentUnreadable')}
            </div>
          ) : ui.sourceMode === id && page.kind === 'page' ? (
            <>
              <div className="banner source-banner" role="note">
                <span>{t('page.editingAsMarkdown')}</span>
                <button type="button" className="button small" onClick={() => setUi({ sourceMode: null })}>
                  {t('page.backToEditor')}
                </button>
              </div>
              <SourceEditor pageId={id} doc={doc} editable={!trashed && !reading} />
            </>
          ) : (
            showText && (
              <>
                {!trashed && !reading && <TemplateStart pageId={id} doc={doc} />}
                <PageBody
                  id={id}
                  doc={doc}
                  editable={!trashed && !reading}
                  find={find}
                  anchor={anchor ?? null}
                  onDirty={setEditing}
                  onExitTop={(text) => {
                    const title = titleRef.current;
                    if (!title) return;
                    const end = title.value.length;
                    if (text && !trashed) {
                      const joined = title.value + text;
                      run({ type: 'page.rename', id, title: joined, now: Date.now() });
                      // the textarea is controlled, set it now so the cursor lands between the two parts
                      title.value = joined;
                    }
                    title.focus();
                    title.setSelectionRange(end, end);
                  }}
                  onReady={(editor) => {
                    editorRef.current = editor;
                    editor.on('selectionUpdate', ({ editor: current, transaction }) => {
                      const pointerSelection = transaction.getMeta('pointer') === true;
                      const keyEvent = selectionKeyEvent.current;
                      const keyboardSelection =
                        keyEvent !== null &&
                        selectionChangeAfterKeyEvent.current === keyEvent &&
                        performance.now() - keyEvent.timeStamp <= 100;
                      if (
                        current.isDestroyed ||
                        !currentReadingView() ||
                        !placeContext ||
                        (!pointerSelection && !keyboardSelection)
                      )
                        return;
                      if (keyboardSelection) clearSelectionKeyIntent();
                      const { from, to } = current.state.selection;
                      rememberPlace(id, { from, to }, placeContext);
                    });
                    if (focusWhenReady.current) {
                      firstPage = false;
                      focusWhenReady.current = false;
                      requestAnimationFrame(() => focusStart(editor));
                      return;
                    }

                    const routeHashAtReady = routeHashForPane(pane);
                    const routeTarget = { id, find, anchor: anchor ?? null };
                    const activeElementAtReady = document.activeElement;
                    const focusedPaneAtReady = targetPane();
                    const routeMatchesAtReady =
                      routeHashAtReady !== null &&
                      matchesReadingPageRoute(parseRoute(routeHashAtReady), routeTarget);
                    const assignedTabId = routeHashAtReady === null ? null : tabIdForPane(pane);
                    const expectedWindowHash = window.location.hash;
                    const waitingForPrimaryRoute =
                      !routeMatchesAtReady &&
                      assignedTabId !== null &&
                      isPrimaryPane(pane) &&
                      matchesReadingPageRoute(parseRoute(expectedWindowHash), routeTarget);
                    const startupFocusTarget =
                      !find &&
                      !anchor &&
                      !opensAtPlace(editor) &&
                      routeMatchesAtReady &&
                      isStartupReadingFocusTarget(
                        firstPage,
                        pane,
                        assignedTabId,
                        focusedPaneAtReady,
                        assignedTabId,
                      );
                    if (startupFocusTarget) firstPage = false;

                    const focusLease: ReadingFocusLease = {
                      pageId: id,
                      paneId: pane,
                      tabId: assignedTabId,
                      routeHash: routeHashAtReady,
                      sessionGeneration: getWorkspaceSessionGeneration(),
                      editor,
                      activeElement: activeElementAtReady,
                    };
                    const restoreInteraction = watchPageRestoreInteraction(document.body);
                    let restoreAttemptActive = true;
                    let convergenceFrames = 0;
                    const disposeRestoreAttempt = () => {
                      if (!restoreAttemptActive) return;
                      restoreAttemptActive = false;
                      restoreInteraction.dispose();
                      window.removeEventListener('hashchange', cancelIfPrimaryRouteChanged);
                    };
                    const cancelIfPrimaryRouteChanged = () => {
                      if (window.location.hash !== expectedWindowHash) disposeRestoreAttempt();
                    };
                    if (waitingForPrimaryRoute)
                      window.addEventListener('hashchange', cancelIfPrimaryRouteChanged);

                    const attemptRestore = () => {
                      requestAnimationFrame(() => {
                        if (!restoreAttemptActive) return;
                        const openedAtPlaceForRestore = consumeOpenedAtPlace(editor);
                        const locallyInteracted = restoreInteraction.didInteract();
                        const scheduledFocusIsCurrent = scheduledReadingFocusIsCurrent(
                          activeElementAtReady,
                          focusedPaneAtReady,
                          focusLease.sessionGeneration,
                        );
                        const currentRouteHash = routeHashForPane(pane);
                        const currentTabId = tabIdForPane(pane);
                        const currentIdentity = readingPlaceIdentityForPane(pane);
                        const currentCapture = readingCaptureState.current;
                        const currentInstance = currentCapture.placeContext?.instance;
                        const expectedInstance = placeContext?.instance;
                        const readingInstanceIsCurrent =
                          !placeContext ||
                          (currentCapture.placeContext?.side === placeContext.side &&
                            currentInstance?.sessionGeneration === expectedInstance?.sessionGeneration &&
                            currentInstance?.instanceId === expectedInstance?.instanceId &&
                            currentInstance?.paneId === expectedInstance?.paneId &&
                            currentIdentity?.tabId === placeIdentity?.tabId &&
                            currentIdentity?.instanceId === placeIdentity?.instanceId &&
                            currentIdentity?.paneId === placeIdentity?.paneId &&
                            currentIdentity?.side === placeIdentity?.side);
                        const waitingRouteIsCurrent =
                          !waitingForPrimaryRoute || window.location.hash === expectedWindowHash;
                        const routeMatchesNow =
                          currentRouteHash !== null &&
                          matchesReadingPageRoute(parseRoute(currentRouteHash), routeTarget);
                        const routeWasStableWhenScheduled =
                          waitingForPrimaryRoute || currentRouteHash === routeHashAtReady;
                        if (
                          locallyInteracted ||
                          !scheduledFocusIsCurrent ||
                          editorRef.current !== editor ||
                          editor.isDestroyed ||
                          !editor.view.dom.isConnected ||
                          getWorkspaceSessionGeneration() !== focusLease.sessionGeneration ||
                          currentTabId !== assignedTabId ||
                          !readingInstanceIsCurrent ||
                          !waitingRouteIsCurrent ||
                          !routeWasStableWhenScheduled
                        ) {
                          disposeRestoreAttempt();
                          return;
                        }
                        if (!routeMatchesNow) {
                          if (
                            waitingForPrimaryRoute &&
                            convergenceFrames < MAX_PRIMARY_ROUTE_CONVERGENCE_FRAMES
                          ) {
                            convergenceFrames++;
                            attemptRestore();
                          } else disposeRestoreAttempt();
                          return;
                        }

                        disposeRestoreAttempt();
                        const restoreLease: ReadingFocusLease = {
                          ...focusLease,
                          tabId: currentTabId,
                          routeHash: currentRouteHash,
                        };
                        const restoreState: ReadingFocusState = {
                          ...restoreLease,
                          pageId: id,
                          paneId: pane,
                          tabId: currentTabId,
                          routeHash: currentRouteHash,
                          sessionGeneration: getWorkspaceSessionGeneration(),
                          editor: editorRef.current ?? editor,
                          activeElement: document.activeElement,
                          focusedPaneId: targetPane(),
                          assignedTabId: currentRouteHash === null ? null : currentTabId,
                          startupAllowed: startupReadingFocusAllowed() && !locallyInteracted,
                          editorDestroyed: editor.isDestroyed,
                          editorConnected: editor.view.dom.isConnected,
                        };
                        const stillShowsPage =
                          currentRouteHash !== null &&
                          matchesReadingPageRoute(parseRoute(currentRouteHash), routeTarget);
                        if (
                          isCurrentReadingRestore(restoreLease, restoreState) &&
                          !locallyInteracted &&
                          scheduledFocusIsCurrent &&
                          stillShowsPage &&
                          !find &&
                          !anchor &&
                          !openedAtPlaceForRestore
                        ) {
                          const shouldFocus =
                            startupFocusTarget && canFocusRestoredReadingPlace(restoreLease, restoreState);
                          if (placeContext) {
                            const canContinue = () => {
                              const current = readingCaptureState.current;
                              const currentInstance = current.placeContext?.instance;
                              return (
                                editorRef.current === editor &&
                                !editor.isDestroyed &&
                                editor.view.dom.isConnected &&
                                scheduledReadingFocusIsCurrent(
                                  activeElementAtReady,
                                  focusedPaneAtReady,
                                  restoreLease.sessionGeneration,
                                ) &&
                                getWorkspaceSessionGeneration() === restoreLease.sessionGeneration &&
                                routeHashForPane(pane) === restoreLease.routeHash &&
                                current.placeContext?.side === placeContext.side &&
                                currentInstance?.sessionGeneration === expectedInstance?.sessionGeneration &&
                                currentInstance?.instanceId === expectedInstance?.instanceId &&
                                currentInstance?.paneId === expectedInstance?.paneId &&
                                !consumeOpenedAtPlace(editor) &&
                                current.currentReadingView()
                              );
                            };
                            restorePlace(
                              editor,
                              scrollRef.current,
                              id,
                              placeContext,
                              shouldFocus,
                              { paneId: focusedPaneAtReady, sessionGeneration: restoreLease.sessionGeneration },
                              canContinue,
                            );
                          }
                        }
                      });
                    };
                    attemptRestore();
                  }}
                />
              </>
            )
          )}
          {page.kind === 'database' && !unreadable && (
            <Suspense fallback={<div className="database" aria-busy="true" />}>
              <DatabaseView page={page} editable={!trashed && !unreadable} />
            </Suspense>
          )}
          {page.kind !== 'database' && prefs.subpagesSection !== 'hidden' && (
            <Subpages parentId={id} folded={prefs.subpagesSection === 'folded'} />
          )}
          {page.dailyDate && <MadeThisDay dailyDate={page.dailyDate} />}
          <Backlinks id={id} mode={prefs.backlinksSection} mentions={prefs.mentionsButton} />
        </article>
      </div>
    </div>
  );
}

// a copy a sync app kept because this page changed on two computers at once, next to the page it copies
// the app that kept a conflicted copy, named in the reader's language when it is a description, not a name
function syncAppName(app: string): string {
  if (app === 'your sync app') return t('page.yourSyncApp');
  if (app === 'Morrow sync') return t('page.morrowSync');
  return app;
}

function ConflictBanner({ id }: { id: PageId }) {
  const state = useWorkspace();
  const session = getSession();
  const path = session.pathOf(id);
  const conflict = path ? conflictOriginal(path) : null;
  if (!conflict) return null;
  const wanted = conflict.original.toLowerCase();
  const original = Object.keys(state.pages).find(
    (other) => other !== id && session.pathOf(other)?.toLowerCase() === wanted,
  );
  const title = original ? displayTitle(state.pages[original]) : basename(stripExtension(conflict.original));
  return (
    <div className="banner conflict-banner" role="note">
      <span>{t('page.conflictCopy', { app: syncAppName(conflict.app), title })}</span>
      {original && (
        <button
          type="button"
          className="button small"
          onClick={() => openSide(routeHash({ name: 'page', id: original, find: null }))}
        >
          <Columns2 size={14} /> {t('page.compareSideBySide')}
        </button>
      )}
      <button type="button" className="button small" onClick={() => trashPage(id)}>
        <Trash2 size={14} /> {t('page.moveCopyToTrash')}
      </button>
    </div>
  );
}

function findTrashedAncestor(pages: Record<PageId, PageMeta>, id: PageId): PageId | null {
  let current = pages[id];
  for (let guard = 0; current && guard < 256; guard++) {
    if (current.trashedAt !== null) return current.id;
    current = current.parentId ? pages[current.parentId] : undefined;
  }
  return null;
}

function PageBody(props: {
  id: PageId;
  doc: typeof EMPTY_DOC;
  editable: boolean;
  find: string | null;
  anchor: string | null;
  onDirty: (dirty: boolean) => void;
  onExitTop: (text?: string) => void;
  onReady: (editor: Editor) => void;
}) {
  const unknown = useMemo(() => findUnknownTypes(props.doc), [props.doc]);
  if (unknown.length > 0) {
    return (
      <>
        <div className="banner" role="note">
          {t('page.newerVersion', { types: unknown.join(', ') })}
        </div>
        <pre className="readonly-text">{docToPlainText(props.doc)}</pre>
      </>
    );
  }
  return (
    <PageEditor
      pageId={props.id}
      doc={props.doc}
      editable={props.editable}
      find={props.find}
      anchor={props.anchor}
      onDirty={props.onDirty}
      onExitTop={props.onExitTop}
      onReady={props.onReady}
    />
  );
}

function TitleField({
  page,
  readOnly,
  inputRef,
  onEnter,
}: {
  page: PageMeta;
  readOnly: boolean;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  // the title text after the cursor when enter was pressed, null when the cursor only moves down
  onEnter: (rest: string | null) => void;
}) {
  const ui = useUi();

  // measured only when the title changes. measuring lays out the whole page again, which on every save
  // while typing made webkit stall for a frame or two
  useLayoutEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${element.scrollHeight}px`;
  }, [page.title, inputRef]);

  // a narrower side of a split wraps the title onto more lines, so it is measured again
  useEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      element.style.height = '0px';
      element.style.height = `${element.scrollHeight}px`;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [inputRef]);

  useEffect(() => {
    if (ui.focusTitle !== page.id) return;
    inputRef.current?.focus();
    if (getUi().focusTitle === page.id) setUi({ focusTitle: null });
  }, [ui.focusTitle, page.id, inputRef]);

  return (
    <textarea
      ref={inputRef}
      className="page-title"
      // a title in arabic or hebrew reads from the right, like the page under it
      dir="auto"
      rows={1}
      placeholder={t('page.untitled')}
      aria-label={t('page.titleAria')}
      value={page.title}
      readOnly={readOnly}
      spellCheck
      onChange={(event) =>
        run({ type: 'page.rename', id: page.id, title: event.target.value, now: Date.now() })
      }
      onKeyDown={(event) => {
        const target = event.currentTarget;
        const atEnd =
          target.selectionStart === target.value.length && target.selectionEnd === target.value.length;
        if (event.key === 'ArrowDown' && atEnd) {
          event.preventDefault();
          onEnter(null);
        } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (readOnly) return onEnter(null);
          const rest = target.value.slice(target.selectionEnd).trim();
          if (rest)
            run({
              type: 'page.rename',
              id: page.id,
              title: target.value.slice(0, target.selectionStart).trimEnd(),
              now: Date.now(),
            });
          onEnter(rest);
        }
      }}
    />
  );
}

// a list at the bottom of a page folds under its heading. whether it starts folded comes from settings,
// a click on the heading is remembered for that page while morrow is open
const foldedSections = new Map<string, boolean>();
function useFold(key: string, start: boolean): [boolean, () => void] {
  const [, redraw] = useState(0);
  const folded = foldedSections.get(key) ?? start;
  return [
    folded,
    () => {
      foldedSections.set(key, !folded);
      redraw((n) => n + 1);
    },
  ];
}

function FoldHeading({
  folded,
  onToggle,
  children,
}: {
  folded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <h2 className="section-label">
      <button type="button" className="section-fold" aria-expanded={!folded} onClick={onToggle}>
        <ChevronRight size={13} className={`section-fold-chevron${folded ? '' : ' is-open'}`} />
        {children}
      </button>
    </h2>
  );
}

function Subpages({ parentId, folded: startFolded }: { parentId: PageId; folded: boolean }) {
  const state = useDeferredValue(useWorkspace());
  const children = useMemo(() => childrenOf(state.pages, parentId), [state.pages, parentId]);
  const [folded, toggle] = useFold(`subpages:${parentId}`, startFolded);
  if (children.length === 0) return null;
  return (
    <section className="page-section" aria-label={t('page.subpages')}>
      <FoldHeading folded={folded} onToggle={toggle}>
        {t('page.subpages')} <span className="section-count">{children.length}</span>
      </FoldHeading>
      {!folded && (
        <ul className="link-list">
          {children.map((child) => {
            return (
              <li key={child.id}>
                <button type="button" className="link-row" onClick={() => openPage(child.id)}>
                  <span className="tree-icon">
                    <PageIcon page={child} />
                  </span>
                  <span className="link-row-title">{displayTitle(child)}</span>
                  <span className="link-row-meta">{relativeTime(child.updatedAt)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Backlinks({
  id,
  mode,
  mentions: findMentions,
}: {
  id: PageId;
  mode: FooterSection;
  mentions: boolean;
}) {
  // links from other pages are worked out after typing, never in its way
  const state = useDeferredValue(useWorkspace());
  const backlinks = useMemo(() => backlinksTo(state, id), [state, id]);
  const linked = useShowMore(backlinks, 30);
  const [showMentions, setShowMentions] = useState(false);
  const mentions = useMemo(
    () => (showMentions ? unlinkedMentions(state, id) : []),
    [state, id, showMentions],
  );
  const title = displayTitle(state.pages[id]);
  const [folded, toggle] = useFold(`backlinks:${id}`, mode === 'folded');
  const mentionsSection = !findMentions ? null : (
    <section className="page-section" aria-label={t('page.unlinkedMentionsAria')}>
      <button
        type="button"
        className="section-label link-button mentions-toggle"
        aria-expanded={showMentions}
        onClick={() => setShowMentions((open) => !open)}
      >
        {showMentions ? t('page.hideMentions', { title }) : t('page.findMentions', { title })}
      </button>
      {showMentions &&
        (mentions.length === 0 ? (
          <p className="muted small">{t('page.noMentions')}</p>
        ) : (
          <ul className="link-list">
            {mentions.map(({ source, context }) => (
              <li key={source.id}>
                <button
                  type="button"
                  className="link-row backlink"
                  onClick={() => openPage(source.id, title)}
                >
                  <span className="link-row-title">
                    {displayTitle(source)} <ArrowUpRight size={13} />
                  </span>
                  <span className="backlink-context">{context}</span>
                </button>
              </li>
            ))}
          </ul>
        ))}
    </section>
  );
  if (backlinks.length === 0 || mode === 'hidden') return mentionsSection;
  return (
    <>
      <section className="page-section" aria-label={t('page.backlinksAria')}>
        <FoldHeading folded={folded} onToggle={toggle}>
          {backlinks.length === 1
            ? t('page.linkedFromSingular')
            : t('page.linkedFromPlural', { count: backlinks.length })}
        </FoldHeading>
        {!folded && (
          <ul className="link-list">
            {linked.shown.map(({ source, contexts }) => (
              <li key={source.id}>
                <button type="button" className="link-row backlink" onClick={() => openPage(source.id)}>
                  <span className="link-row-title">
                    {displayTitle(source)} <ArrowUpRight size={13} />
                  </span>
                  {contexts[0] && <span className="backlink-context">{contexts[0]}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {!folded && linked.more}
      </section>
      {mentionsSection}
    </>
  );
}

interface Heading {
  level: number;
  text: string;
}

// a heading the outline lists: one on the page itself, in a column, or a toggle heading and what is open
// inside a toggle. headings inside lists, quotes, callouts and tables are left out, as notion does
const HEADING = ':is(h1, h2, h3, h4, h5, h6, summary[data-level])';
export function outlined(element: HTMLElement, prose: Element): boolean {
  if (!element.textContent?.trim() || element.getClientRects().length === 0) return false;
  for (let parent = element.parentElement; parent && parent !== prose; parent = parent.parentElement) {
    const kept =
      parent.matches(
        '.columns-editor, [data-columns], [data-column], [data-type="details"], [data-type="detailsContent"]',
      ) ||
      parent.parentElement?.matches('[data-type="details"]');
    if (!kept) return false;
  }
  return true;
}

function headingLevel(element: HTMLElement): number {
  return Number(element.dataset.level ?? element.tagName.slice(1)) || 1;
}

// the room a view needs before the outline fits beside the page
const OUTLINE_ROOM = 1090;

// a list of the page's headings beside long pages, click one to jump to it. it starts below the cover,
// marks the section being read, and a heading with smaller ones under it can fold them away
function Outline({ doc }: { doc: DocNode }) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const ref = useRef<HTMLElement>(null);
  const [roomy, setRoomy] = useState(false);
  const [active, setActive] = useState(-1);
  const [top, setTop] = useState<number | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set());
  const enough = headings.length >= 3;
  const elements = (): HTMLElement[] => {
    const prose = ref.current?.closest('.view')?.querySelector('.editor-surface .prose');
    if (!prose) return [];
    return Array.from(prose.querySelectorAll<HTMLElement>(HEADING)).filter((element) =>
      outlined(element, prose),
    );
  };
  // read from the page as it is drawn, so the list follows columns left to right and only shows what an
  // open toggle shows
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const next = elements().map((element) => ({
        level: headingLevel(element),
        text: element.textContent!.trim(),
      }));
      setHeadings((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    });
    return () => cancelAnimationFrame(frame);
  }, [doc]);
  // measured on the view it sits in, so a narrow side of a split hides it
  useEffect(() => {
    const view = ref.current?.closest('.view');
    if (!view) return;
    const observer = new ResizeObserver(([entry]) =>
      setRoomy((entry?.contentRect.width ?? 0) >= OUTLINE_ROOM),
    );
    observer.observe(view);
    return () => observer.disconnect();
  }, [enough]);
  useEffect(() => {
    const view = ref.current?.closest('.view');
    const scroller = view?.querySelector('.page-scroll');
    if (!view || !scroller || !enough) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const viewTop = view.getBoundingClientRect().top;
      const cover = view.querySelector('.page-cover');
      const below = cover ? cover.getBoundingClientRect().bottom - viewTop + 24 : 0;
      setTop(below > 64 ? below : null);
      let current = -1;
      elements().forEach((element, index) => {
        if (element.getBoundingClientRect().top - viewTop < 120) current = index;
      });
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener('scroll', schedule, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [enough, doc]);
  // kept in the page while there are too few headings, so it can find them as they are written
  if (!enough) return <nav ref={ref} hidden />;
  const jump = (index: number) => {
    const target = elements()[index];
    if (!target) return;
    invalidatePendingScrollIntents(
      ref.current?.closest('.view')?.querySelector<HTMLElement>('.page-scroll') ?? null,
    );
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  // a heading owns the smaller headings after it, up to the next one of its size or bigger
  const hasChildren = (index: number) => (headings[index + 1]?.level ?? 0) > headings[index]!.level;
  const hidden = new Set<number>();
  for (const index of folded) {
    for (
      let next = index + 1;
      next < headings.length && headings[next]!.level > headings[index]!.level;
      next++
    )
      hidden.add(next);
  }
  // a section folded away shows as reading the heading it is folded under
  let marked = active;
  while (marked > 0 && hidden.has(marked)) marked--;
  const toggle = (index: number) =>
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  return (
    <nav
      ref={ref}
      className={`page-outline${roomy ? ' is-roomy' : ''}`}
      style={top === null ? undefined : { top, maxHeight: `calc(100% - ${top + 46}px)` }}
      aria-label={t('page.outlineAria')}
    >
      <p className="page-outline-title">{t('page.onThisPage')}</p>
      <ul>
        {headings.map((heading, index) =>
          hidden.has(index) ? null : (
            <li
              key={index}
              className={index === marked ? 'is-active' : undefined}
              style={{ '--level': heading.level } as React.CSSProperties}
            >
              {hasChildren(index) && (
                <button
                  type="button"
                  className="outline-fold"
                  aria-expanded={!folded.has(index)}
                  aria-label={folded.has(index) ? t('common.expand') : t('common.collapse')}
                  onClick={() => toggle(index)}
                >
                  <ChevronRight size={12} />
                </button>
              )}
              <button type="button" className="outline-link" onClick={() => jump(index)}>
                {heading.text}
              </button>
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}

// an empty page offers the templates there are, one click fills it in
function TemplateStart({ pageId, doc }: { pageId: PageId; doc: typeof EMPTY_DOC }) {
  const state = useWorkspace();
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const templates = useMemo(() => listTemplates(state), [state]);
  const page = state.pages[pageId];
  const empty = isDocEmpty(doc);
  if (!empty || templates.length === 0 || !page || page.kind !== 'page') return null;
  if (templates.some((template) => template.id === pageId)) return null;
  return (
    <div className="template-start">
      <button type="button" className="link-button" onClick={(event) => setMenu(event.currentTarget)}>
        <LayoutTemplate size={14} /> {t('page.startFromTemplate')}
      </button>
      {menu && (
        <Menu
          anchor={menu}
          label={t('dialogs.templates')}
          onClose={() => setMenu(null)}
          entries={templates.map((template) => ({
            label: displayTitle(template),
            icon: FileText,
            onSelect: () => applyTemplateTo(pageId, template.id),
          }))}
        />
      )}
    </div>
  );
}
