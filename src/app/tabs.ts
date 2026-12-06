// tabs remember a place each, like a browser: the open tab follows wherever you go.
// a tab can be split in two, each side with its own back and forward history
import { createContext, useContext, useSyncExternalStore } from 'react';
import { allocateSideInstanceId, isSideInstanceIdFor, visiblePaneLeaves } from './paneLayout';
import type { PaneLayout, PaneLeaf, PaneNode, PaneTabInstance } from './paneLayout';
import {
  isLosslessPaneTabsSource,
  persistLegacyTabsSnapshot,
  persistPaneTabsSnapshot,
  readPaneTabsSnapshot,
} from './paneLayoutStorage';
import type { CurrentTabsSnapshot, LegacyTabsSnapshot, PaneTabsWriteResult } from './paneLayoutStorage';

export type PaneId = 'main' | 'side';

export interface PaneHistory {
  hash: string;
  back: string[];
  forward: string[];
}

export interface Tab extends PaneHistory {
  id: string;
  // the second page shown beside the first, null when the tab is not split
  side: PaneHistory | null;
  // a pinned tab sits at the start, shows only its icon and is never closed by accident
  pinned?: boolean;
}

interface TabState {
  tabs: Tab[];
  active: string;
  // the side of a split tab that navigation goes to, the one last clicked or typed in
  pane: PaneId;
  // recently closed tabs, newest last, so they can be opened again
  closed: string[];
  persistenceMode: 'legacy' | 'current' | 'temporary';
  persistenceIssue: string | null;
  observedRaw: string | null;
  layoutTemplate: PaneLayout<PaneTabInstance<string>> | null;
  instanceIds: Record<string, { main: string; side?: string }>;
  restoredFromStorage: boolean;
  restoreMainHashOnStart: boolean;
  hasExplicitLaunchRoute: boolean;
  splitShare: number | null;
}

const KEY = 'morrow.tabs';
const MAX_TABS = 20;
const MAX_HISTORY = 50;
const MAX_CLOSED = 10;
const listeners = new Set<() => void>();
let startupWorkCancelled = false;
let startupNavigationSuppressionDepth = 0;
let counter = 0;
const newTabId = () => `t${Date.now().toString(36)}${(counter++).toString(36)}`;

function stateMetadata(
  persistenceMode: TabState['persistenceMode'],
  observedRaw: string | null,
  extras: Partial<
    Pick<
      TabState,
      | 'persistenceIssue'
      | 'layoutTemplate'
      | 'instanceIds'
      | 'restoredFromStorage'
      | 'restoreMainHashOnStart'
      | 'hasExplicitLaunchRoute'
      | 'splitShare'
    >
  > = {},
): Pick<
  TabState,
  | 'persistenceMode'
  | 'persistenceIssue'
  | 'observedRaw'
  | 'layoutTemplate'
  | 'instanceIds'
  | 'restoredFromStorage'
  | 'restoreMainHashOnStart'
  | 'hasExplicitLaunchRoute'
  | 'splitShare'
> {
  return {
    persistenceMode,
    persistenceIssue: extras.persistenceIssue ?? null,
    observedRaw,
    layoutTemplate: extras.layoutTemplate ?? null,
    instanceIds: extras.instanceIds ?? {},
    restoredFromStorage: extras.restoredFromStorage ?? false,
    restoreMainHashOnStart: extras.restoreMainHashOnStart ?? false,
    hasExplicitLaunchRoute: extras.hasExplicitLaunchRoute ?? false,
    splitShare: extras.splitShare ?? null,
  };
}

function isLocalRouteHash(hash: string): boolean {
  if (!hash.startsWith('#/') || hash.includes('#', 1)) return false;
  try {
    decodeURIComponent(hash);
  } catch {
    return false;
  }

  const queryAt = hash.indexOf('?');
  const path = queryAt < 0 ? hash.slice(2) : hash.slice(2, queryAt);
  const query = queryAt < 0 ? '' : hash.slice(queryAt + 1);
  const rawSegments = path ? path.split('/') : [];
  if (rawSegments.some((segment) => !segment)) return false;
  const segments = rawSegments.map((segment) => decodeURIComponent(segment));
  const name = segments[0];
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return false;
  const onlyQueryKeys = (allowed: readonly string[]) => keys.every((key) => allowed.includes(key));

  if (!name) return segments.length === 0 && !query;
  if (name === 'page') return segments.length === 2 && Boolean(segments[1]) && onlyQueryKeys(['find', 'anchor']);
  if (name === 'tags') return segments.length >= 1 && onlyQueryKeys([]);
  if (name === 'review') return segments.length <= 2 && onlyQueryKeys([]);
  if (name === 'search') return segments.length === 1 && onlyQueryKeys(['q']);
  if (name === 'graph' || name === 'agent') return segments.length <= 2 && onlyQueryKeys([]);
  return ['tasks', 'templates', 'journal', 'trash', 'archive', 'files'].includes(name) &&
    segments.length === 1 &&
    onlyQueryKeys([]);
}

function validHistoryTargets(history: {
  readonly hash: string;
  readonly back: readonly string[];
  readonly forward: readonly string[];
}): boolean {
  return (
    isLocalRouteHash(history.hash) &&
    history.back.every(isLocalRouteHash) &&
    history.forward.every(isLocalRouteHash)
  );
}

function validLegacyTargets(snapshot: LegacyTabsSnapshot): boolean {
  return (
    snapshot.tabs.every(
      (tab) =>
        validHistoryTargets(tab) &&
        (!tab.side || validHistoryTargets({ ...tab.side, hash: tab.side.hash })),
    ) &&
    snapshot.closed.every(isLocalRouteHash)
  );
}

function validCurrentTargets(snapshot: CurrentTabsSnapshot): boolean {
  return (
    snapshot.layout.tabs.every((tab) =>
      validHistoryTargets({ hash: tab.target, back: [...tab.back], forward: [...tab.forward] }),
    ) && snapshot.closed.every(isLocalRouteHash)
  );
}

function freshState(
  hash: string,
  persistenceIssue: string | null,
  persistenceMode: 'legacy' | 'temporary',
  observedRaw: string | null,
): TabState {
  const id = newTabId();
  return {
    tabs: [{ id, hash, back: [], forward: [], side: null }],
    active: id,
    pane: 'main',
    closed: [],
    ...stateMetadata(persistenceMode, observedRaw, {
      persistenceIssue,
      hasExplicitLaunchRoute: Boolean(launchHash()),
    }),
  };
}

function launchHash(): string | null {
  const hash = window.location.hash;
  return hash && hash !== '#/' && isLocalRouteHash(hash) ? hash : null;
}

type StartupPositionParameter = 'find' | 'anchor';

interface StartupPositionOverlay {
  readonly tabId: string;
  readonly sourceHash: string;
  readonly pageId: string;
  readonly cleanHash: string;
  readonly remaining: Set<StartupPositionParameter>;
}

let startupPositionOverlay: StartupPositionOverlay | null = null;

function startupPositionOverlayFor(hash: string, tabId: string): StartupPositionOverlay | null {
  if (!launchHash() || hash !== window.location.hash) return null;
  const queryAt = hash.indexOf('?');
  if (queryAt < 0) return null;
  const path = hash.slice(2, queryAt).split('/');
  if (path.length !== 2 || path[0] !== 'page' || !path[1]) return null;
  const pageId = decodeURIComponent(path[1]);
  const params = new URLSearchParams(hash.slice(queryAt + 1));
  const remaining = new Set<StartupPositionParameter>();
  if (params.get('find')) remaining.add('find');
  if (params.get('anchor')) remaining.add('anchor');
  if (remaining.size === 0) return null;
  return {
    tabId,
    sourceHash: hash,
    pageId,
    cleanHash: `#/page/${encodeURIComponent(pageId)}`,
    remaining,
  };
}

function overlayLaunchHash(tabs: Tab[], active: string): Tab[] {
  const target = launchHash();
  if (!target) return tabs;
  return tabs.map((tab) =>
    tab.id !== active || tab.hash === target
      ? tab
      : { ...tab, hash: target },
  );
}

function legacyRuntime(snapshot: LegacyTabsSnapshot, raw: string): TabState {
  const tabs = snapshot.tabs.map((tab): Tab => ({
    id: tab.id,
    hash: tab.hash,
    back: [...tab.back],
    forward: [...tab.forward],
    side: tab.side ? { hash: tab.side.hash, back: [...tab.side.back], forward: [...tab.side.forward] } : null,
    ...(tab.pinned ? { pinned: true } : {}),
  }));
  const active = snapshot.active;
  const activeTab = tabs.find((tab) => tab.id === active)!;
  const restoredTabs = overlayLaunchHash(tabs, active);
  return {
    tabs: restoredTabs,
    active,
    pane: snapshot.pane === 'side' && activeTab.side ? 'side' : 'main',
    closed: [...snapshot.closed],
    ...stateMetadata('legacy', raw, {
      restoredFromStorage: true,
      restoreMainHashOnStart: !launchHash() && window.location.hash !== activeTab.hash,
      hasExplicitLaunchRoute: Boolean(launchHash()),
    }),
  };
}

function instanceHistory(instance: PaneTabInstance<string>): PaneHistory {
  return { hash: instance.target, back: [...instance.back], forward: [...instance.forward] };
}

function legacyRuntimeFromCurrent(snapshot: CurrentTabsSnapshot, raw: string): TabState | null {
  const { layout } = snapshot;
  const leaves = visiblePaneLeaves(layout);
  if (leaves.length < 1 || leaves.length > 2 || leaves.some((leaf) => leaf.tabId === null)) return null;

  const instancesById = new Map(layout.tabs.map((instance) => [instance.id, instance]));
  const groups = new Map<string, PaneTabInstance<string>[]>();
  for (const instance of layout.tabs) {
    const group = groups.get(instance.groupId) ?? [];
    group.push(instance);
    groups.set(instance.groupId, group);
  }

  const instanceIds: Record<string, { main: string; side?: string }> = {};
  const tabs: Tab[] = [];
  for (const [groupId, group] of groups) {
    if (group.length < 1 || group.length > 2) return null;
    let main: PaneTabInstance<string> | undefined;
    let side: PaneTabInstance<string> | undefined;
    if (group.length === 1) main = group[0];
    else {
      main = group.find((item) => item.id === groupId);
      side = group.find((item) => isSideInstanceIdFor(groupId, item.id));
      if (!main || !side || main.id === side.id) return null;
      if (Boolean(main.pinned) !== Boolean(side.pinned)) return null;
    }
    if (!main) return null;
    instanceIds[groupId] = side ? { main: main.id, side: side.id } : { main: main.id };
    tabs.push({
      id: groupId,
      ...instanceHistory(main),
      side: side ? instanceHistory(side) : null,
      ...(main.pinned ? { pinned: true } : {}),
    });
  }

  const root = layout.root;
  let firstLeaf: PaneLeaf;
  if (root.kind === 'leaf') firstLeaf = root;
  else {
    if (root.first.kind !== 'leaf' || root.second.kind !== 'leaf') return null;
    firstLeaf = root.first;
  }
  const activeInstanceId = firstLeaf.tabId;
  const activeInstance = activeInstanceId ? instancesById.get(activeInstanceId) : undefined;
  if (!activeInstance) return null;
  const active = activeInstance.groupId;
  const activeTab = tabs.find((tab) => tab.id === active);
  const activeIds = instanceIds[active];
  if (!activeTab || !activeIds || activeIds.main !== activeInstance.id) return null;

  let pane: PaneId = 'main';
  if (layout.root.kind === 'split') {
    if (
      layout.root.axis !== 'columns' ||
      layout.root.first.kind !== 'leaf' ||
      layout.root.second.kind !== 'leaf' ||
      layout.root.first.tabId !== activeIds.main ||
      !activeIds.side ||
      layout.root.second.tabId !== activeIds.side
    )
      return null;
    if (layout.focusedPaneId === layout.root.second.id) pane = 'side';
    else if (layout.focusedPaneId !== layout.root.first.id) return null;
  } else if (layout.root.tabId !== activeIds.main || activeTab.side) return null;

  if (!tabs.every((tab) => tab.id !== active || Boolean(tab.side) === (leaves.length === 2))) return null;
  const restoredTabs = overlayLaunchHash(tabs, active);
  const splitShare = layout.root.kind === 'split' ? layout.root.ratio : null;
  return {
    tabs: restoredTabs,
    active,
    pane,
    closed: [...snapshot.closed],
    ...stateMetadata('current', raw, {
      layoutTemplate: layout,
      instanceIds,
      restoredFromStorage: true,
      restoreMainHashOnStart: !launchHash() && window.location.hash !== activeTab.hash,
      hasExplicitLaunchRoute: Boolean(launchHash()),
      splitShare,
    }),
  };
}

function load(): TabState {
  const here = isLocalRouteHash(window.location.hash) ? window.location.hash : '#/';
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return freshState(here, 'storage-unavailable', 'temporary', null);
  }
  if (raw === null) return freshState(here, null, 'legacy', null);

  const parsed = readPaneTabsSnapshot(raw);
  if (!isLosslessPaneTabsSource(raw)) return freshState(here, 'unsupported-snapshot', 'temporary', raw);
  if (parsed.kind === 'legacy') {
    if (!validLegacyTargets(parsed.snapshot)) return freshState(here, 'unsupported-route', 'temporary', raw);
    return legacyRuntime(parsed.snapshot, raw);
  }
  if (parsed.kind === 'current') {
    if (!validCurrentTargets(parsed.snapshot)) return freshState(here, 'unsupported-route', 'temporary', raw);
    const restored = legacyRuntimeFromCurrent(parsed.snapshot, raw);
    return restored ?? freshState(here, 'unsupported-layout', 'temporary', raw);
  }
  return freshState(here, 'unsupported-snapshot', 'temporary', raw);
}

let state: TabState | null = null;
const current = (): TabState => {
  if (state) return state;
  state = load();
  startupPositionOverlay = startupPositionOverlayFor(window.location.hash, state.active);
  return state;
};

function set(next: TabState): void {
  const overlay = startupPositionOverlay;
  if (overlay) {
    const owner = next.tabs.find((tab) => tab.id === overlay.tabId);
    const previousOwner = state?.tabs.find((tab) => tab.id === overlay.tabId);
    const legitimateCleanup =
      startupNavigationSuppressionDepth > 0 &&
      previousOwner?.hash === overlay.sourceHash &&
      owner?.hash === overlay.cleanHash;
    if (
      next.active !== overlay.tabId ||
      !owner ||
      (owner.hash !== overlay.sourceHash && owner.hash !== overlay.cleanHash) ||
      (previousOwner?.hash !== owner.hash && !legitimateCleanup)
    )
      startupPositionOverlay = null;
  }
  if (startupNavigationSuppressionDepth > 0) {
    state = next;
    for (const listener of listeners) listener();
    return;
  }
  let persisted = next;
  if (next.persistenceMode !== 'temporary') {
    let result: PaneTabsWriteResult;
    try {
      result =
        next.persistenceMode === 'current'
          ? persistPaneTabsSnapshot(localStorage, currentSnapshot(next), next.closed, next.observedRaw)
          : persistLegacyTabsSnapshot(localStorage, legacySnapshot(next), next.observedRaw);
    } catch {
      result = { kind: 'storage-error', operation: 'write' };
    }
    if (result.kind === 'written' || result.kind === 'unchanged') {
      persisted = { ...next, observedRaw: result.raw, persistenceIssue: null };
    } else {
      persisted = {
        ...next,
        persistenceMode: 'temporary',
        persistenceIssue: result.kind === 'conflict' ? 'storage-conflict' : 'storage-unavailable',
      };
    }
  }
  state = persisted;
  for (const listener of listeners) listener();
}

function legacySnapshot(value: TabState): LegacyTabsSnapshot {
  return {
    tabs: value.tabs.map((tab) => ({
      id: tab.id,
      hash: tab.hash,
      back: [...tab.back],
      forward: [...tab.forward],
      side: tab.side
        ? { hash: tab.side.hash, back: [...tab.side.back], forward: [...tab.side.forward] }
        : null,
      ...(tab.pinned ? { pinned: true } : {}),
    })),
    active: value.active,
    pane: value.pane,
    closed: [...value.closed],
  };
}

function currentSnapshot(value: TabState): PaneLayout<PaneTabInstance<string>> {
  const template = value.layoutTemplate;
  if (!template) throw new Error('A v2 session needs its saved layout template.');
  const mainIds = value.tabs.map((tab) => value.instanceIds[tab.id]?.main ?? tab.id);
  const usedIds = new Set(mainIds);
  if (usedIds.size !== mainIds.length) throw new Error('Duplicate main pane instance id.');
  const tabs: PaneTabInstance<string>[] = [];
  for (const tab of value.tabs) {
    const ids = value.instanceIds[tab.id] ?? { main: tab.id };
    tabs.push({
      id: ids.main,
      groupId: tab.id,
      target: tab.hash,
      back: [...tab.back],
      forward: [...tab.forward],
      ...(tab.pinned ? { pinned: true } : {}),
    });
    if (tab.side) {
      let sideId = ids.side;
      if (!sideId) sideId = allocateSideInstanceId(tab.id, usedIds);
      else {
        if (usedIds.has(sideId)) throw new Error('Duplicate side pane instance id.');
        usedIds.add(sideId);
      }
      value.instanceIds[tab.id] = { main: ids.main, side: sideId };
      tabs.push({
        id: sideId,
        groupId: tab.id,
        target: tab.side.hash,
        back: [...tab.side.back],
        forward: [...tab.side.forward],
        ...(tab.pinned ? { pinned: true } : {}),
      });
    } else if (ids.side) {
      value.instanceIds[tab.id] = { main: ids.main };
    }
  }

  const active = value.tabs.find((tab) => tab.id === value.active);
  if (!active) throw new Error('The active tab is missing.');
  const ids = value.instanceIds[active.id] ?? { main: active.id };
  const sourceRoot = template.root;
  const first = sourceRoot.kind === 'split' ? sourceRoot.first : sourceRoot;
  const second = sourceRoot.kind === 'split' ? sourceRoot.second : null;
  const firstLeaf: PaneLeaf = { kind: 'leaf', id: first.id, tabId: ids.main };
  let root: PaneNode = firstLeaf;
  let focusedPaneId = firstLeaf.id;
  if (active.side) {
    let sideId = ids.side;
    if (!sideId) sideId = allocateSideInstanceId(active.id, usedIds);
    value.instanceIds[active.id] = { main: ids.main, side: sideId };
    const secondLeaf: PaneLeaf = {
      kind: 'leaf',
      id: second?.kind === 'leaf' ? second.id : `${template.id}:pane:2`,
      tabId: sideId,
    };
    const split = sourceRoot.kind === 'split' ? sourceRoot : null;
    root = {
      kind: 'split',
      id: split?.id ?? `${template.id}:split:root`,
      axis: 'columns',
      ratio: value.splitShare ?? split?.ratio ?? 0.5,
      first: firstLeaf,
      second: secondLeaf,
    };
    if (value.pane === 'side') focusedPaneId = secondLeaf.id;
  }
  return { ...template, root, focusedPaneId, tabs };
}

const activeTab = (now = current()): Tab => now.tabs.find((tab) => tab.id === now.active) ?? now.tabs[0]!;

function updateActive(change: (tab: Tab) => Tab, extra: Partial<TabState> = {}): void {
  const now = current();
  set({ ...now, ...extra, tabs: now.tabs.map((tab) => (tab.id === now.active ? change(tab) : tab)) });
}

// a hash the main side is about to show because of a tab switch or back and forward, not a new visit
let arriving: string | null = null;

function go(hash: string): void {
  if (!isLocalRouteHash(hash)) return;
  if (window.location.hash === hash || (hash === '#/' && !window.location.hash)) return;
  arriving = hash;
  window.location.hash = hash;
}

function visit(pane: PaneHistory, hash: string, replace: boolean): PaneHistory {
  if (pane.hash === hash) return pane;
  if (replace) return { ...pane, hash };
  return { hash, back: [...pane.back, pane.hash].slice(-MAX_HISTORY), forward: [] };
}

// a mouse's back button can reach the app both as a button press and as a window app command. whichever
// comes first moves, the other one for the same press is let go
let lastNavigation = 0;
export function claimNavigation(): boolean {
  if (Date.now() - lastNavigation < 400) return false;
  lastNavigation = Date.now();
  return true;
}

export interface StartTabsOptions {
  readonly restoreMainHash?: boolean;
}

export function startTabs(options: StartTabsOptions = {}): () => void {
  const initial = current();
  const onHash = () => {
    const hash = window.location.hash || '#/';
    const tab = activeTab();
    const expected = arriving === hash;
    arriving = null;
    if (tab.hash === hash) return;
    if (!isLocalRouteHash(hash)) return;
    startupWorkCancelled = true;
    updateActive((item) => (expected ? { ...item, hash } : { ...item, ...visit(item, hash, false) }));
  };
  const cancelStartupWork = () => {
    startupWorkCancelled = true;
  };
  // ctrl or cmd click, or a middle click, on anything that points at a page opens it in a new tab behind
  // the one you are on, with shift as well it comes to the front. alt click opens it beside the page
  const onClick = (event: MouseEvent) => {
    const newTab =
      event.type === 'auxclick' ? event.button === 1 : event.button === 0 && (event.ctrlKey || event.metaKey);
    const toSide =
      event.type === 'click' && event.button === 0 && event.altKey && !event.ctrlKey && !event.metaKey;
    if (!newTab && !toSide) return;
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-page-id]');
    const id = target?.dataset.pageId;
    if (!id || target.closest('.tab-bar')) return;
    event.preventDefault();
    event.stopPropagation();
    const hash = `#/page/${encodeURIComponent(id)}`;
    if (newTab) openTab(hash, { background: !event.shiftKey });
    else openSide(hash);
  };
  // a mouse's back and forward buttons. chromium only reports their press and release, never a click, and
  // windows may also send them to the window as app commands, which arrive as the go back action
  const onMouseButton = (event: MouseEvent) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    if (event.type !== 'mouseup' || !claimNavigation()) return;
    const pane = paneAt(event.target);
    if (event.button === 3) goBack(pane);
    else goForward(pane);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Tab' && event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      stepTab(event.shiftKey ? -1 : 1);
    }
  };
  window.addEventListener('hashchange', onHash);
  window.addEventListener('click', onClick, true);
  window.addEventListener('auxclick', onClick, true);
  window.addEventListener('mousedown', onMouseButton, true);
  window.addEventListener('mouseup', onMouseButton, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('pointerdown', cancelStartupWork, true);
  window.addEventListener('keydown', cancelStartupWork, true);
  window.addEventListener('wheel', cancelStartupWork, true);
  window.addEventListener('touchstart', cancelStartupWork, true);
  const shouldRestoreMainHash = initial.restoreMainHashOnStart;
  initial.restoreMainHashOnStart = false;
  if (shouldRestoreMainHash && options.restoreMainHash !== false) {
    const hash = activeTab(initial).hash;
    if (isLocalRouteHash(hash) && hash !== window.location.hash) {
      arriving = hash;
      history.replaceState(null, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  }
  return () => {
    window.removeEventListener('hashchange', onHash);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('auxclick', onClick, true);
    window.removeEventListener('mousedown', onMouseButton, true);
    window.removeEventListener('mouseup', onMouseButton, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pointerdown', cancelStartupWork, true);
    window.removeEventListener('keydown', cancelStartupWork, true);
    window.removeEventListener('wheel', cancelStartupWork, true);
    window.removeEventListener('touchstart', cancelStartupWork, true);
  };
}

/** Applies the chosen start page without writing a startup-only route overlay to tab storage. */
export function runStartupNavigation(action: () => void): boolean {
  if (startupWorkCancelled) return false;
  startupNavigationSuppressionDepth += 1;
  try {
    action();
  } finally {
    startupNavigationSuppressionDepth -= 1;
  }
  return true;
}

/** Cleans only a reading position carried by the explicit launch hash, without persisting that startup overlay. */
export function consumeStartupLaunchPosition(
  pane: PaneId,
  pageId: string,
  parameter: StartupPositionParameter,
): boolean {
  if (!isStartupLaunchPosition(pane, pageId, parameter)) return false;
  const overlay = startupPositionOverlay!;
  const tab = activeTab();
  overlay.remaining.delete(parameter);

  if (tab.hash !== overlay.cleanHash) {
    startupNavigationSuppressionDepth += 1;
    try {
      updateActive((item) => ({ ...item, hash: overlay.cleanHash }));
    } finally {
      startupNavigationSuppressionDepth -= 1;
    }
  }
  if (window.location.hash !== overlay.cleanHash) {
    history.replaceState(null, '', overlay.cleanHash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }
  if (overlay.remaining.size === 0) startupPositionOverlay = null;
  return true;
}

function isStartupLaunchPosition(
  pane: PaneId,
  pageId: string,
  parameter: StartupPositionParameter,
): boolean {
  const overlay = startupPositionOverlay;
  if (!overlay || pane !== 'main' || overlay.pageId !== pageId || !overlay.remaining.has(parameter)) return false;
  const now = current();
  const active = activeTab(now);
  const currentHash = window.location.hash || '#/';
  if (
    now.active !== overlay.tabId ||
    active.hash !== overlay.sourceHash && active.hash !== overlay.cleanHash ||
    currentHash !== overlay.sourceHash && currentHash !== overlay.cleanHash
  ) {
    startupPositionOverlay = null;
    return false;
  }
  return true;
}

export function startupReadingFocusAllowed(): boolean {
  return !startupWorkCancelled;
}

function paneAt(target: EventTarget | null): PaneId {
  const element = target instanceof Element ? target.closest<HTMLElement>('[data-pane]') : null;
  return element?.dataset.pane === 'side' ? 'side' : element ? 'main' : current().pane;
}

// where navigation goes: the side of a split tab when that side was used last
export function targetPane(): PaneId {
  const now = current();
  return now.pane === 'side' && activeTab(now).side ? 'side' : 'main';
}

// the hash shown in the pane navigation goes to
export function activeHash(): string {
  const tab = activeTab();
  const focused = targetPane() === 'side' ? tab.side!.hash : window.location.hash || '#/';
  return isLocalRouteHash(focused) ? focused : tab.hash;
}

export function setActivePane(pane: PaneId): void {
  const now = current();
  const next = pane === 'side' && activeTab(now).side ? 'side' : 'main';
  if (now.pane !== next) set({ ...now, pane: next });
}

export function setRestoredSplitShare(ratio: number): void {
  const now = current();
  if (now.persistenceMode !== 'current' || !Number.isFinite(ratio)) return;
  const nextRatio = Math.min(0.8, Math.max(0.2, ratio));
  if (now.splitShare === nextRatio) return;
  const layoutTemplate = now.layoutTemplate;
  const root = layoutTemplate?.root;
  set({
    ...now,
    splitShare: nextRatio,
    layoutTemplate:
      layoutTemplate && root?.kind === 'split'
        ? { ...layoutTemplate, root: { ...root, ratio: nextRatio } }
        : layoutTemplate,
  });
}

// shows a place in the main side, replacing keeps back and forward as they are. a pinned tab keeps its
// place, anywhere else it goes opens in a new tab beside it
export function showInMain(hash: string, replace = false): void {
  if (!isLocalRouteHash(hash)) return;
  if (window.location.hash === hash) {
    if (replace && activeTab().hash !== hash) updateActive((item) => ({ ...item, hash }));
    return;
  }
  const place = (value: string) => (value || '#/').split('?')[0];
  if (!replace && activeTab().pinned && place(hash) !== place(activeTab().hash)) {
    openTab(hash);
    return;
  }
  if (!replace) {
    if (startupPositionOverlay && hash !== window.location.hash) startupPositionOverlay = null;
    window.location.hash = hash;
    return;
  }
  updateActive((item) => ({ ...item, hash }));
  history.replaceState(null, '', hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// shows a place in the side of the split, used by navigation while that side is active
export function showInSide(hash: string, replace = false): void {
  if (!isLocalRouteHash(hash)) return;
  const tab = activeTab();
  if (!tab.side) return;
  updateActive((item) => ({ ...item, side: visit(item.side!, hash, replace) }));
}

// splits the tab, the new side shows the given place and becomes where navigation goes
export function openSide(hash = activeHash()): void {
  if (!isLocalRouteHash(hash)) return;
  updateActive((item) => ({ ...item, side: { hash, back: [], forward: [] } }), { pane: 'side' });
}

export function closeSide(): void {
  if (!activeTab().side) return;
  updateActive((item) => ({ ...item, side: null }), { pane: 'main' });
}

export function swapSides(): void {
  const tab = activeTab();
  if (!tab.side) return;
  const main: PaneHistory = { hash: tab.hash, back: tab.back, forward: tab.forward };
  const side = tab.side;
  updateActive((item) => ({ ...item, ...side, side: main }));
  go(side.hash);
}

function paneOf(tab: Tab, pane: PaneId): PaneHistory | null {
  return pane === 'side' ? tab.side : tab;
}

export function canGo(tab: Tab, pane: PaneId, direction: 'back' | 'forward'): boolean {
  return (paneOf(tab, pane)?.[direction].length ?? 0) > 0;
}

function step(pane: PaneId, direction: 'back' | 'forward'): void {
  const tab = activeTab();
  const history = paneOf(tab, pane);
  if (!history || history[direction].length === 0) return;
  const list = [...history[direction]];
  const hash = list.pop()!;
  const left = [...(direction === 'back' ? history.forward : history.back), history.hash].slice(-MAX_HISTORY);
  const moved: PaneHistory =
    direction === 'back' ? { hash, back: list, forward: left } : { hash, back: left, forward: list };
  if (pane === 'side') {
    updateActive((item) => ({ ...item, side: moved }), { pane: 'side' });
    return;
  }
  updateActive((item) => ({ ...item, ...moved }), { pane: 'main' });
  go(hash);
}

export function goBack(pane: PaneId = targetPane()): void {
  step(pane, 'back');
}

export function goForward(pane: PaneId = targetPane()): void {
  step(pane, 'forward');
}

// a tab opened in the background waits beside the one you are on, which stays in front. tabs opened that
// way one after another line up in the order they were opened
let backgroundRun: { from: string; last: string } | null = null;
export function openTab(hash = '#/', options: { background?: boolean } = {}): void {
  if (!isLocalRouteHash(hash)) return;
  const now = current();
  if (now.tabs.length >= MAX_TABS) {
    if (!options.background) go(hash);
    return;
  }
  const tab: Tab = { id: newTabId(), hash, back: [], forward: [], side: null };
  const after = backgroundRun?.from === now.active ? backgroundRun.last : now.active;
  const index = Math.max(
    now.tabs.findIndex((item) => item.id === after),
    now.tabs.findIndex((item) => item.id === now.active),
  );
  const tabs = [...now.tabs];
  tabs.splice(index + 1, 0, tab);
  if (options.background) {
    backgroundRun = { from: now.active, last: tab.id };
    set({ ...now, tabs });
    return;
  }
  backgroundRun = null;
  set({ ...now, tabs, active: tab.id, pane: 'main' });
  go(hash);
}

export function activateTab(id: string): void {
  const now = current();
  const tab = now.tabs.find((item) => item.id === id);
  if (!tab || id === now.active) return;
  set({ ...now, active: id, pane: 'main' });
  go(tab.hash);
}

// pinned tabs come first, in the order they were pinned
function pinnedFirst(tabs: Tab[]): Tab[] {
  return [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
}

export function setTabPinned(id: string, pinned: boolean): void {
  const now = current();
  if (!now.tabs.some((tab) => tab.id === id)) return;
  const tabs = now.tabs.map((tab): Tab => {
    if (tab.id !== id) return tab;
    const { pinned: _was, ...rest } = tab;
    return pinned ? { ...rest, pinned: true } : rest;
  });
  // a newly pinned tab goes after the others, an unpinned one right after the last pinned
  const moved = tabs.find((tab) => tab.id === id)!;
  const others = tabs.filter((tab) => tab.id !== id);
  const at = others.filter((tab) => tab.pinned).length;
  others.splice(at, 0, moved);
  set({ ...now, tabs: pinnedFirst(others) });
}

export function closeTab(id = current().active): void {
  const now = current();
  if (now.tabs.length <= 1) return;
  const index = now.tabs.findIndex((tab) => tab.id === id);
  if (index === -1 || now.tabs[index]!.pinned) return;
  const tabs = now.tabs.filter((tab) => tab.id !== id);
  const closed = [...now.closed, now.tabs[index]!.hash].slice(-MAX_CLOSED);
  if (id !== now.active) {
    set({ ...now, tabs, closed });
    return;
  }
  const next = tabs[Math.min(index, tabs.length - 1)]!;
  set({ ...now, tabs, active: next.id, pane: 'main', closed });
  go(next.hash);
}

export function closeOtherTabs(id = current().active): void {
  const now = current();
  const keep = now.tabs.find((tab) => tab.id === id);
  if (!keep) return;
  // pinned tabs stay open
  const gone = now.tabs.filter((tab) => tab.id !== id && !tab.pinned);
  const tabs = now.tabs.filter((tab) => tab.id === id || tab.pinned);
  const closed = [...now.closed, ...gone.map((tab) => tab.hash)];
  set({ ...now, tabs, active: id, pane: 'main', closed: closed.slice(-MAX_CLOSED) });
  go(keep.hash);
}

export function closeTabsToRight(id = current().active): void {
  const now = current();
  const index = now.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return;
  const gone = now.tabs.slice(index + 1).filter((tab) => !tab.pinned);
  if (gone.length === 0) return;
  const tabs = now.tabs.filter((tab) => !gone.includes(tab));
  const closed = [...now.closed, ...gone.map((tab) => tab.hash)].slice(-MAX_CLOSED);
  const stays = tabs.some((tab) => tab.id === now.active);
  set({ ...now, tabs, closed, active: stays ? now.active : id, pane: stays ? now.pane : 'main' });
  if (!stays) go(tabs.find((tab) => tab.id === id)!.hash);
}

export function reopenClosedTab(): void {
  const now = current();
  const hash = now.closed[now.closed.length - 1];
  if (!hash) return;
  set({ ...now, closed: now.closed.slice(0, -1) });
  openTab(hash);
}

export function stepTab(direction: 1 | -1): void {
  const now = current();
  if (now.tabs.length <= 1) return;
  const index = now.tabs.findIndex((tab) => tab.id === now.active);
  activateTab(now.tabs[(index + direction + now.tabs.length) % now.tabs.length]!.id);
}

// the ninth asks for the last tab, like a browser
export function activateTabAt(position: number): void {
  const tabs = current().tabs;
  const tab = position >= 9 ? tabs[tabs.length - 1] : tabs[position - 1];
  if (tab) activateTab(tab.id);
}

export function moveTab(id: string, to: number): void {
  const now = current();
  const tab = now.tabs.find((item) => item.id === id);
  if (!tab) return;
  const tabs = now.tabs.filter((item) => item.id !== id);
  tabs.splice(Math.max(0, Math.min(tabs.length, to)), 0, tab);
  // a tab can be dragged among its own kind, pinned ones stay ahead of the rest
  set({ ...now, tabs: pinnedFirst(tabs) });
}

export function useTabs(): TabState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, current);
}

export function subscribeTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getTabs(): TabState {
  return current();
}

// which side of the split a view is drawn in
export const PaneContext = createContext<PaneId>('main');

export function usePane(): PaneId {
  return useContext(PaneContext);
}
