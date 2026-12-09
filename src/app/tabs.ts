// tabs remember a place each, like a browser: the open tab follows wherever you go.
// a tab can be split in two, each side with its own back and forward history
import { createContext, useContext, useSyncExternalStore } from 'react';
import {
  assignPaneTab,
  applyPanePresetPreservingAssignments,
  allocateSideInstanceId,
  beginPaneResize,
  isSideInstanceIdFor,
  MAX_VISIBLE_PANES,
  migrateLegacySplit,
  splitPaneWithTab,
  updatePaneSplitRatio,
  visiblePaneLeaves,
} from './paneLayout';
import type {
  PaneDropEdge,
  PaneLayout,
  PaneLeaf,
  PaneNode,
  PanePreset,
  PaneResizeSession,
  PaneTabInstance,
} from './paneLayout';
import {
  isLosslessPaneTabsSource,
  persistLegacyTabsSnapshot,
  persistPaneTabsSnapshot,
  persistPaneTabsSnapshotAfterLegacyEquivalence,
  readPaneTabsSnapshot,
} from './paneLayoutStorage';
import {
  MAX_LEGACY_GROUPS,
  MAX_PANE_TAB_INSTANCES,
} from './paneLayoutStorage';
import type { CurrentTabsSnapshot, LegacyTabsSnapshot, PaneTabsWriteResult } from './paneLayoutStorage';
import { clearReadingPlaceInstances, setReadingPlaceInstanceTargets } from './readingPlace';
import {
  validateVaultCatalogImagePath,
  validateVaultCatalogMediaPath,
  validateVaultCatalogPdfPath,
} from '../core/vaultFiles';
import { internalViewerForExtension } from './platform/fileOpening';
import { canonicalizeWebTabHash, parseWebTabHash, webTabIdFromHash } from './routeIds';

export type PaneId = string;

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
  legacyBaseline: LegacyTabsSnapshot | null;
  layoutTemplate: PaneLayout<PaneTabInstance<string>> | null;
  layoutMode: boolean;
  runtimePaneTargets: Record<string, Tab>;
  instanceIds: Record<string, { main: string; side?: string }>;
  // Volatile reading identities may follow histories across swaps; persistence IDs remain structural.
  readingInstanceIds: Record<string, { main: string; side?: string }>;
  restoredFromStorage: boolean;
  restoreMainHashOnStart: boolean;
  hasExplicitLaunchRoute: boolean;
  splitShare: number | null;
}

const KEY = 'morrow.tabs';
export const PANE_TAB_DRAG_TYPE = 'text/x-morrow-tab';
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
      | 'legacyBaseline'
      | 'layoutTemplate'
      | 'layoutMode'
      | 'runtimePaneTargets'
      | 'instanceIds'
      | 'readingInstanceIds'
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
  | 'legacyBaseline'
  | 'layoutTemplate'
  | 'layoutMode'
  | 'runtimePaneTargets'
  | 'instanceIds'
  | 'readingInstanceIds'
  | 'restoredFromStorage'
  | 'restoreMainHashOnStart'
  | 'hasExplicitLaunchRoute'
  | 'splitShare'
> {
  return {
    persistenceMode,
    persistenceIssue: extras.persistenceIssue ?? null,
    observedRaw,
    legacyBaseline: extras.legacyBaseline ?? null,
    layoutTemplate: extras.layoutTemplate ?? null,
    layoutMode: extras.layoutMode ?? false,
    runtimePaneTargets: extras.runtimePaneTargets ?? {},
    instanceIds: extras.instanceIds ?? {},
    readingInstanceIds: extras.readingInstanceIds ?? {},
    restoredFromStorage: extras.restoredFromStorage ?? false,
    restoreMainHashOnStart: extras.restoreMainHashOnStart ?? false,
    hasExplicitLaunchRoute: extras.hasExplicitLaunchRoute ?? false,
    splitShare: extras.splitShare ?? null,
  };
}

export function isLocalRouteHash(hash: string): boolean {
  if (!hash.startsWith('#/') || hash.includes('#', 1)) return false;

  const queryAt = hash.indexOf('?');
  const path = queryAt < 0 ? hash.slice(2) : hash.slice(2, queryAt);
  const query = queryAt < 0 ? '' : hash.slice(queryAt + 1);
  const rawSegments = path ? path.split('/') : [];
  if (rawSegments.some((segment) => !segment)) return false;
  let rawName: string;
  try {
    rawName = decodeURIComponent(rawSegments[0] ?? '');
  } catch {
    return false;
  }
  if (rawName === 'web') return parseWebTabHash(hash) !== null;
  try {
    decodeURIComponent(hash);
  } catch {
    return false;
  }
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
  if (name === 'image') {
    const checked = validateVaultCatalogImagePath(params.get('path') ?? '');
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    return (
      segments.length === 1 &&
      onlyQueryKeys(['path', 'vault', 'from']) &&
      checked.ok &&
      internalViewerForExtension(checked.value) === 'image' &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          ![...originTabId!].some((character) => {
            const code = character.charCodeAt(0);
            return code < 0x20 || code === 0x7f;
          }))) &&
      ![...vaultId].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    );
  }
  if (name === 'pdf') {
    const checked = validateVaultCatalogPdfPath(params.get('path') ?? '');
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    return (
      segments.length === 1 &&
      onlyQueryKeys(['path', 'vault', 'from']) &&
      checked.ok &&
      internalViewerForExtension(checked.value) === 'pdf' &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          ![...originTabId!].some((character) => {
            const code = character.charCodeAt(0);
            return code < 0x20 || code === 0x7f;
          }))) &&
      ![...vaultId].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    );
  }
  if (name === 'media') {
    const checked = validateVaultCatalogMediaPath(params.get('path') ?? '');
    const viewer = internalViewerForExtension(checked.ok ? checked.value : '');
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    return (
      segments.length === 1 &&
      onlyQueryKeys(['path', 'vault', 'from']) &&
      checked.ok &&
      (viewer === 'audio' || viewer === 'video') &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          ![...originTabId!].some((character) => {
            const code = character.charCodeAt(0);
            return code < 0x20 || code === 0x7f;
          }))) &&
      ![...vaultId].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    );
  }
  return ['tasks', 'templates', 'journal', 'trash', 'archive', 'files', 'catalog'].includes(name) &&
    segments.length === 1 &&
    onlyQueryKeys([]);
}

function readingPageIdForHash(hash: string): string | null {
  if (!isLocalRouteHash(hash)) return null;
  const queryAt = hash.indexOf('?');
  const path = queryAt < 0 ? hash : hash.slice(0, queryAt);
  const segments = path.slice(2).split('/');
  if (segments.length !== 2 || segments[0] !== 'page' || !segments[1]) return null;
  try {
    return decodeURIComponent(segments[1]);
  } catch {
    return null;
  }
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

function normalizeWebHistory(
  history: PaneHistory,
  usedIds: Set<string>,
): PaneHistory {
  const canonical: PaneHistory = {
    ...history,
    hash: canonicalizeWebTabHash(history.hash),
    back: history.back.map(canonicalizeWebTabHash),
    forward: history.forward.map(canonicalizeWebTabHash),
  };
  const ids = [...new Set([canonical.hash, ...canonical.back, ...canonical.forward]
    .map(webTabIdFromHash)
    .filter((id): id is string => id !== null))];
  const reservedIds = new Set(ids);
  const replacements = new Map<string, string>();
  for (const id of ids) {
    if (!usedIds.has(id)) {
      usedIds.add(id);
      continue;
    }
    let replacement = crypto.randomUUID().toLowerCase();
    while (usedIds.has(replacement) || reservedIds.has(replacement))
      replacement = crypto.randomUUID().toLowerCase();
    replacements.set(id, replacement);
    usedIds.add(replacement);
    reservedIds.add(replacement);
  }
  if (replacements.size === 0) return canonical;
  const remap = (hash: string) => {
    const value = canonicalizeWebTabHash(hash);
    const id = webTabIdFromHash(value);
    const replacement = id ? replacements.get(id) : undefined;
    return id && replacement ? value.replace(id, replacement) : value;
  };
  return {
    ...canonical,
    hash: remap(canonical.hash),
    back: canonical.back.map(remap),
    forward: canonical.forward.map(remap),
  };
}

function normalizeUniqueWebTabIds(value: TabState): TabState {
  const primaryId = value.layoutMode && value.layoutTemplate
    ? visiblePaneLeaves(value.layoutTemplate).find((leaf) => leaf.id === layoutPrimaryPane(value))?.tabId
    : value.active;
  const orderedTabs = [...value.tabs].sort((left, right) =>
    left.id === primaryId ? -1 : right.id === primaryId ? 1 : 0,
  );
  const usedIds = new Set<string>();
  const normalizedById = new Map<string, Tab>();
  for (const tab of orderedTabs) {
    const main = normalizeWebHistory(tab, usedIds);
    const side = tab.side ? normalizeWebHistory(tab.side, usedIds) : null;
    normalizedById.set(tab.id, { ...tab, ...main, side });
  }
  const tabs = value.tabs.map((tab) => normalizedById.get(tab.id) ?? tab);
  const normalizeLayoutTabs = (layout: PaneLayout<PaneTabInstance<string>>) => layout.tabs.map((instance) => {
    const tab = normalizedById.get(instance.id);
    if (tab)
      return {
        ...instance,
        target: tab.hash,
        back: [...tab.back],
        forward: [...tab.forward],
      };
    const history = normalizeWebHistory(instanceHistory(instance), usedIds);
    return {
      ...instance,
      target: history.hash,
      back: [...history.back],
      forward: [...history.forward],
    };
  });
  if (!value.layoutMode) {
    return {
      ...value,
      tabs,
      layoutTemplate: value.layoutTemplate
        ? { ...value.layoutTemplate, tabs: normalizeLayoutTabs(value.layoutTemplate) }
        : null,
    };
  }
  if (!value.layoutTemplate) return { ...value, tabs };

  const layoutTabs = normalizeLayoutTabs(value.layoutTemplate);
  const runtimePaneTargets = Object.fromEntries(
    Object.entries(value.runtimePaneTargets).map(([paneId, target]) => {
      const normalized = normalizedById.get(target.id) ?? {
        ...target,
        ...normalizeWebHistory(target, usedIds),
      };
      normalizedById.set(target.id, normalized);
      return [paneId, normalized];
    }),
  );
  const synchronizedTabs = tabs.map((tab) => normalizedById.get(tab.id) ?? tab);
  return {
    ...value,
    tabs: synchronizedTabs,
    runtimePaneTargets,
    layoutTemplate: { ...value.layoutTemplate, tabs: layoutTabs },
  };
}

function historyUsesWebTabId(history: PaneHistory, id: string): boolean {
  return [history.hash, ...history.back, ...history.forward].some(
    (hash) => webTabIdFromHash(hash) === id,
  );
}

function webTabIdUsedByAnotherTrack(
  value: TabState,
  id: string,
  owner: { readonly tabId: string; readonly side?: boolean } | null = null,
): boolean {
  for (const tab of value.tabs) {
    if (value.layoutMode) {
      if (tab.id !== owner?.tabId && historyUsesWebTabId(tab, id)) return true;
      continue;
    }
    if (!(tab.id === owner?.tabId && owner.side !== true) && historyUsesWebTabId(tab, id)) return true;
    if (tab.side && !(tab.id === owner?.tabId && owner.side === true) && historyUsesWebTabId(tab.side, id))
      return true;
  }
  return false;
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
      legacyBaseline: snapshot,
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

/** Runtime adapter for already saved v2 trees wider than the legacy main/side pair. */
function paneLayoutRuntimeFromCurrent(snapshot: CurrentTabsSnapshot, raw: string): TabState | null {
  const { layout } = snapshot;
  const leaves = visiblePaneLeaves(layout);
  if (leaves.length < 1 || leaves.length > 4) return null;
  const focused = leaves.find((leaf) => leaf.id === layout.focusedPaneId);
  const focusedInstance = focused?.tabId
    ? layout.tabs.find((instance) => instance.id === focused.tabId)
    : layout.tabs[0];
  if (!focusedInstance) return null;

  const primary = leaves[0]!;
  const launch = launchHash();
  const tabs = layout.tabs.map((instance): Tab => ({
    id: instance.id,
    hash: primary.tabId === instance.id && launch ? launch : instance.target,
    back: [...instance.back],
    forward: [...instance.forward],
    side: null,
    ...(instance.pinned ? { pinned: true } : {}),
  }));
  const unassignedPrimaryLaunch = primary.tabId === null && launch !== null;
  const usedTabIds = new Set(layout.tabs.map((instance) => instance.id));
  let launchInstanceId = `${layout.id}:launch`;
  let launchSuffix = 2;
  while (usedTabIds.has(launchInstanceId)) launchInstanceId = `${layout.id}:launch:${launchSuffix++}`;
  const runtimePaneTargets: Record<string, Tab> = unassignedPrimaryLaunch
    ? {
        [primary.id]: {
          id: launchInstanceId,
          hash: launch,
          back: [],
          forward: [],
          side: null,
        },
      }
    : {};
  if (unassignedPrimaryLaunch) tabs.push(...Object.values(runtimePaneTargets));
  return {
    tabs,
    active: focusedInstance.id,
    pane: layout.focusedPaneId,
    closed: [...snapshot.closed],
    ...stateMetadata(unassignedPrimaryLaunch ? 'temporary' : 'current', raw, {
      persistenceIssue: unassignedPrimaryLaunch ? 'unassigned-primary-launch' : null,
      layoutTemplate: layout,
      layoutMode: true,
      runtimePaneTargets,
      restoredFromStorage: true,
      restoreMainHashOnStart:
        !launch && window.location.hash !== (primary.tabId ? tabs.find((tab) => tab.id === primary.tabId)?.hash : '#/'),
      hasExplicitLaunchRoute: Boolean(launch),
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
    if (restored) return restored;
    const paneLayout = paneLayoutRuntimeFromCurrent(parsed.snapshot, raw);
    return paneLayout ?? freshState(here, 'unsupported-layout', 'temporary', raw);
  }
  return freshState(here, 'unsupported-snapshot', 'temporary', raw);
}

let state: TabState | null = null;
const current = (): TabState => {
  if (state) return state;
  state = normalizeUniqueWebTabIds(load());
  setReadingPlaceInstanceTargets(readingPlaceTargets(state));
  const primaryPane = layoutPrimaryPane(state);
  const launchOwner = state.layoutMode && primaryPane
    ? layoutTabForPane(primaryPane, state)?.id ?? state.active
    : state.active;
  startupPositionOverlay = startupPositionOverlayFor(window.location.hash, launchOwner);
  return state;
};

function set(
  next: TabState,
  persistOptions: {
    readonly paneLayoutSnapshot?: PaneLayout<PaneTabInstance<string>>;
    readonly closed?: readonly string[];
  } = {},
): void {
  next = normalizeUniqueWebTabIds(next);
  if (next.layoutMode && next.layoutTemplate && Object.keys(next.runtimePaneTargets).length > 0) {
    const leaves = visiblePaneLeaves(next.layoutTemplate);
    const runtimePaneTargets = Object.fromEntries(
      Object.entries(next.runtimePaneTargets).filter(([paneId]) =>
        leaves.some((leaf) => leaf.id === paneId && leaf.tabId === null),
      ),
    );
    const retainedIds = new Set(Object.values(runtimePaneTargets).map((tab) => tab.id));
    const droppedIds = new Set(Object.values(next.runtimePaneTargets).map((tab) => tab.id));
    for (const id of retainedIds) droppedIds.delete(id);
    if (droppedIds.size > 0) {
      const tabs = next.tabs.filter((tab) => !droppedIds.has(tab.id));
      const focusedLeaf = leaves.find((leaf) => leaf.id === next.pane);
      const focusedTab = focusedLeaf?.tabId ? tabs.find((tab) => tab.id === focusedLeaf.tabId) : null;
      next = {
        ...next,
        tabs,
        active: droppedIds.has(next.active) ? focusedTab?.id ?? tabs[0]?.id ?? next.active : next.active,
        runtimePaneTargets,
      };
    }
  }
  const overlay = startupPositionOverlay;
  if (overlay) {
    const owner = next.tabs.find((tab) => tab.id === overlay.tabId);
    const previousOwner = state?.tabs.find((tab) => tab.id === overlay.tabId);
    const ownerStillPresent = next.layoutMode ? Boolean(owner) : next.active === overlay.tabId;
    const legitimateCleanup =
      startupNavigationSuppressionDepth > 0 &&
      previousOwner?.hash === overlay.sourceHash &&
      owner?.hash === overlay.cleanHash;
    if (
      !ownerStillPresent ||
      !owner ||
      (owner.hash !== overlay.sourceHash && owner.hash !== overlay.cleanHash) ||
      (previousOwner?.hash !== owner.hash && !legitimateCleanup)
    )
      startupPositionOverlay = null;
  }
  setReadingPlaceInstanceTargets(readingPlaceTargets(next));
  if (state) {
    const before = readingPlaceInstanceIds(state);
    const after = readingPlaceInstanceIds(next);
    const removed = [...before].filter((id) => !after.has(id));
    clearReadingPlaceInstances(removed);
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
          ? state?.persistenceMode === 'legacy' && state.observedRaw !== null && next.layoutMode
            ? persistPaneTabsSnapshotAfterLegacyEquivalence(
                localStorage,
                currentSnapshot(next),
                next.closed,
                state.observedRaw,
                state.legacyBaseline ?? legacySnapshot(state),
              )
            : persistPaneTabsSnapshot(
                localStorage,
                persistOptions.paneLayoutSnapshot ?? currentSnapshot(next),
                persistOptions.closed ?? next.closed,
                next.observedRaw,
              )
          : persistLegacyTabsSnapshot(localStorage, legacySnapshot(next), next.observedRaw);
    } catch {
      result = { kind: 'storage-error', operation: 'write' };
    }
    if (result.kind === 'written' || result.kind === 'unchanged') {
      persisted = { ...next, observedRaw: result.raw, persistenceIssue: null, legacyBaseline: null };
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
    pane: value.pane === 'side' ? 'side' : 'main',
    closed: [...value.closed],
  };
}

function currentSnapshot(value: TabState): PaneLayout<PaneTabInstance<string>> {
  const template = value.layoutTemplate;
  if (!template) throw new Error('A v2 session needs its saved layout template.');
  if (value.layoutMode) {
    const byId = new Map(value.tabs.map((tab) => [tab.id, tab]));
    const tabs = template.tabs.map((instance) => {
      const tab = byId.get(instance.id);
      return tab
        ? {
            ...instance,
            target: tab.hash,
            back: [...tab.back],
            forward: [...tab.forward],
            ...(tab.pinned ? { pinned: true } : { pinned: undefined }),
          }
        : instance;
    });
    return { ...template, focusedPaneId: value.pane, tabs };
  }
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

function replaceLeafAssignments(node: PaneNode, assignments: ReadonlyMap<string, string | null>): PaneNode {
  if (node.kind === 'leaf') {
    const tabId = assignments.get(node.id);
    return tabId === undefined ? node : { ...node, tabId };
  }
  const first = replaceLeafAssignments(node.first, assignments);
  const second = replaceLeafAssignments(node.second, assignments);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function clearLeafAssignment(node: PaneNode, paneId: string): PaneNode {
  if (node.kind === 'leaf') return node.id === paneId ? { ...node, tabId: null } : node;
  const first = clearLeafAssignment(node.first, paneId);
  const second = clearLeafAssignment(node.second, paneId);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function preservePaneIds(
  previous: PaneLayout<PaneTabInstance<string>>,
  next: PaneLayout<PaneTabInstance<string>>,
): PaneLayout<PaneTabInstance<string>> {
  const previousLeaves = visiblePaneLeaves(previous);
  const previousByTab = new Map(
    previousLeaves.flatMap((leaf) => (leaf.tabId ? [[leaf.tabId, leaf.id] as const] : [])),
  );
  const emptyIds = previousLeaves.filter((leaf) => leaf.tabId === null).map((leaf) => leaf.id);
  const splitIds = new Set<string>();
  const collectSplits = (node: PaneNode) => {
    if (node.kind === 'leaf') return;
    splitIds.add(node.id);
    collectSplits(node.first);
    collectSplits(node.second);
  };
  collectSplits(next.root);

  const replacements = new Map<string, string>();
  const used = new Set(splitIds);
  for (const leaf of visiblePaneLeaves(next)) {
    const preferred = leaf.tabId ? previousByTab.get(leaf.tabId) : emptyIds.shift();
    if (preferred && !used.has(preferred)) {
      replacements.set(leaf.id, preferred);
      used.add(preferred);
    } else {
      let id = leaf.id;
      let suffix = 2;
      while (used.has(id)) id = `${next.id}:pane:${suffix++}`;
      if (id !== leaf.id) replacements.set(leaf.id, id);
      used.add(id);
    }
  }
  if (replacements.size === 0) return next;

  const replaceIds = (node: PaneNode): PaneNode => {
    if (node.kind === 'leaf') {
      const id = replacements.get(node.id);
      return id === undefined ? node : { ...node, id };
    }
    const first = replaceIds(node.first);
    const second = replaceIds(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  return {
    ...next,
    root: replaceIds(next.root),
    focusedPaneId: replacements.get(next.focusedPaneId) ?? next.focusedPaneId,
  };
}

const suspendedPaneTabs = new Map<string, string[]>();

function applyPresetWithSuspendedTabs(
  layout: PaneLayout<PaneTabInstance<string>>,
  preset: PanePreset,
): PaneLayout<PaneTabInstance<string>> {
  const resized = applyPanePresetPreservingAssignments(layout, preset);
  let next = resized === layout ? layout : preservePaneIds(layout, resized);
  const registered = new Set(next.tabs.map((tab) => tab.id));
  const leaves = visiblePaneLeaves(next);
  const assigned = new Set(leaves.flatMap((leaf) => (leaf.tabId ? [leaf.tabId] : [])));
  const previousVisible = new Set(
    visiblePaneLeaves(layout).flatMap((leaf) => (leaf.tabId ? [leaf.tabId] : [])),
  );
  const remembered = suspendedPaneTabs.get(layout.id) ?? [];
  const suspended = [
    ...remembered,
    ...layout.tabs.filter((tab) => !previousVisible.has(tab.id)).map((tab) => tab.id),
  ].filter((id, index, all) => all.indexOf(id) === index && registered.has(id) && !assigned.has(id));
  for (const leaf of visiblePaneLeaves(layout)) {
    if (
      leaf.tabId &&
      registered.has(leaf.tabId) &&
      !assigned.has(leaf.tabId) &&
      !suspended.includes(leaf.tabId)
    )
      suspended.push(leaf.tabId);
  }

  const updates = new Map<string, string>();
  for (const leaf of leaves) {
    if (leaf.tabId) continue;
    const tabId = suspended.shift();
    if (!tabId) break;
    updates.set(leaf.id, tabId);
    assigned.add(tabId);
  }
  if (updates.size > 0) {
    const root = replaceLeafAssignments(next.root, updates);
    next = { ...next, root };
  }
  if (suspended.length > 0) suspendedPaneTabs.set(layout.id, suspended);
  else suspendedPaneTabs.delete(layout.id);
  return next;
}

function runtimeTabsForLayout(layout: PaneLayout<PaneTabInstance<string>>): Tab[] {
  return layout.tabs.map((instance) => ({
    id: instance.id,
    hash: instance.target,
    back: [...instance.back],
    forward: [...instance.forward],
    side: null,
    ...(instance.pinned ? { pinned: true } : {}),
  }));
}

function layoutFromLegacyState(now: TabState): PaneLayout<PaneTabInstance<string>> {
  if (now.layoutTemplate) return currentSnapshot(now);
  return migrateLegacySplit(
    `layout:${now.active}`,
    { tabs: now.tabs, active: now.active, pane: now.pane === 'side' ? 'side' : 'main' },
    now.splitShare ?? 0.5,
  );
}

/** Changes the visible pane preset while keeping hidden tab instances and their histories in v2 storage. */
export function setPanePreset(preset: PanePreset): void {
  const now = current();
  const liveLayout = now.layoutMode ? currentSnapshot(now) : layoutFromLegacyState(now);
  let layout = liveLayout;
  layout = applyPresetWithSuspendedTabs(layout, preset);
  const runtimePaneTargets: Record<string, Tab> = {};
  for (const [previousPaneId, target] of Object.entries(now.runtimePaneTargets)) {
    let pane = visiblePaneLeaves(layout).find(
      (leaf) => leaf.id === previousPaneId && leaf.tabId === null,
    );
    if (!pane) {
      const primary = visiblePaneLeaves(layout)[0];
      if (!primary) continue;
      layout = { ...layout, root: clearLeafAssignment(layout.root, primary.id) };
      pane = { ...primary, tabId: null };
    }
    runtimePaneTargets[pane.id] = target;
  }
  const focused = visiblePaneLeaves(layout).find((leaf) => leaf.id === layout.focusedPaneId);
  const runtimeTabs = runtimeTabsForLayout(layout);
  for (const target of Object.values(runtimePaneTargets)) {
    if (!runtimeTabs.some((tab) => tab.id === target.id)) runtimeTabs.push(target);
  }
  const focusedId = focused?.tabId ?? runtimePaneTargets[focused?.id ?? '']?.id ?? now.active;

  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    tabs: runtimeTabs,
    active: runtimeTabs.some((tab) => tab.id === focusedId) ? focusedId : runtimeTabs[0]!.id,
    pane: layout.focusedPaneId,
    layoutTemplate: layout,
    layoutMode: true,
    runtimePaneTargets,
    instanceIds: {},
    persistenceMode: now.persistenceMode === 'temporary' ? 'temporary' : 'current',
  });
  const primary = layoutPrimaryPane();
  if (primary) go(routeHashForPane(primary));
}

/** Places a saved tab instance in a visible pane, swapping its former occupant when needed. */
export function moveTabToPane(id: string, pane: PaneId): boolean {
  const now = current();
  if (!now.layoutMode || !now.layoutTemplate) return false;
  const layout = currentSnapshot(now);
  if (!layout.tabs.some((tab) => tab.id === id)) return false;
  const paneId = paneIdInLayout(pane, layout);
  if (!paneId) return false;
  const moved = assignPaneTab(layout, paneId, id);
  if (!moved || moved === layout) return false;

  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    active: id,
    pane: paneId,
    layoutTemplate: moved,
  });
  const primary = layoutPrimaryPane();
  if (primary) go(routeHashForPane(primary));
  return true;
}

/** Places a registered tab in the exact pane only while that pane is still empty. */
export function moveTabToEmptyPane(id: string, pane: PaneId): boolean {
  const now = current();
  if (!now.layoutMode || !now.layoutTemplate) return false;
  const paneId = paneIdInLayout(pane, now.layoutTemplate);
  const leaf = paneId
    ? visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === paneId)
    : undefined;
  if (!paneId || !leaf || leaf.tabId !== null || now.runtimePaneTargets[paneId]) return false;
  return moveTabToPane(id, paneId);
}

/** Splits a visible pane at one edge and places the dragged saved tab in the new leaf. */
export function splitTabToPane(id: string, pane: PaneId, edge: PaneDropEdge): boolean {
  const now = current();
  if (!now.layoutMode || !now.layoutTemplate) return false;
  const layout = currentSnapshot(now);
  if (!layout.tabs.some((tab) => tab.id === id)) return false;
  const paneId = paneIdInLayout(pane, layout);
  if (!paneId) return false;
  const split = splitPaneWithTab(layout, paneId, id, edge);
  if (!split) return false;
  const newPaneId = visiblePaneLeaves(split).find((leaf) => leaf.tabId === id)?.id;
  if (!newPaneId) return false;

  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    active: id,
    pane: newPaneId,
    layoutTemplate: split,
  });
  const primary = layoutPrimaryPane();
  if (primary) go(routeHashForPane(primary));
  return true;
}

/** Opens a local route as a new instance in the pane or at one edge of it. */
export function openRouteInPane(hash: string, pane: PaneId, edge?: PaneDropEdge): boolean {
  const now = current();
  if (!isLocalRouteHash(hash) || !now.layoutMode || !now.layoutTemplate) return false;
  const layout = currentSnapshot(now);
  const paneId = paneIdInLayout(pane, layout);
  if (!paneId) return false;
  if (edge && visiblePaneLeaves(layout).length >= MAX_VISIBLE_PANES) return false;

  const source = layoutTabForPane(paneId, now);
  const promoteSource = !edge && source && !layout.tabs.some((instance) => instance.id === source.id);
  const requiredInstances = 1 + (promoteSource ? 1 : 0);
  const groupIds = new Set(layout.tabs.map((tab) => tab.groupId));
  let sourceGroupId = source?.id ?? '';
  if (promoteSource) {
    let suffix = 2;
    while (groupIds.has(sourceGroupId)) sourceGroupId = `${source!.id}:route-origin:${suffix++}`;
    groupIds.add(sourceGroupId);
  }
  if (
    layout.tabs.length + requiredInstances > MAX_PANE_TAB_INSTANCES ||
    groupIds.size + 1 > MAX_LEGACY_GROUPS
  ) return false;

  const usedIds = new Set(layout.tabs.flatMap((tab) => [tab.id, tab.groupId]));
  for (const tab of now.tabs) usedIds.add(tab.id);
  let id = newTabId();
  while (usedIds.has(id)) id = newTabId();
  const promoted = promoteSource
    ? [{
        id: source!.id,
        groupId: sourceGroupId,
        target: source!.hash,
        back: [...source!.back],
        forward: [...source!.forward],
        ...(source!.pinned ? { pinned: true } : {}),
      }]
    : [];
  const routeInstance: PaneTabInstance<string> = {
    id,
    groupId: id,
    target: hash,
    back: [],
    forward: [],
  };
  const layoutWithRoute: PaneLayout<PaneTabInstance<string>> = {
    ...layout,
    tabs: [...layout.tabs, ...promoted, routeInstance],
  };
  const nextLayout = edge
    ? splitPaneWithTab(layoutWithRoute, paneId, id, edge)
    : {
        ...layoutWithRoute,
        root: replaceLeafAssignments(layout.root, new Map([[paneId, id]])),
        focusedPaneId: paneId,
      };
  if (!nextLayout) return false;

  const routePaneId = edge ? nextLayout.focusedPaneId : paneId;
  const runtimePaneTargets = { ...now.runtimePaneTargets };
  if (!edge) delete runtimePaneTargets[paneId];
  const tabs = runtimeTabsForLayout(nextLayout);
  for (const [, runtimeTab] of Object.entries(runtimePaneTargets)) {
    if (!tabs.some((tab) => tab.id === runtimeTab.id)) tabs.push(runtimeTab);
  }
  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    tabs,
    active: id,
    pane: routePaneId,
    layoutTemplate: nextLayout,
    runtimePaneTargets,
  });
  const primary = layoutPrimaryPane();
  if (primary) go(routeHashForPane(primary));
  return true;
}

const activeTab = (now = current()): Tab => now.tabs.find((tab) => tab.id === now.active) ?? now.tabs[0]!;

function paneIdInLayout(pane: PaneId, layout: PaneLayout<PaneTabInstance<string>>): string | null {
  const leaves = visiblePaneLeaves(layout);
  if (leaves.some((leaf) => leaf.id === pane)) return pane;
  const index = pane === 'main' ? 0 : pane === 'side' ? 1 : pane === 'third' ? 2 : pane === 'fourth' ? 3 : -1;
  return index >= 0 ? leaves[index]?.id ?? null : null;
}

function layoutTabForPane(pane: PaneId, now = current()): Tab | null {
  const layout = now.layoutTemplate;
  if (!now.layoutMode || !layout) return null;
  const paneId = paneIdInLayout(pane, layout);
  const leaf = paneId ? visiblePaneLeaves(layout).find((item) => item.id === paneId) : null;
  if (!paneId || !leaf) return null;
  return leaf.tabId
    ? now.tabs.find((tab) => tab.id === leaf.tabId) ?? null
    : now.runtimePaneTargets[paneId] ?? null;
}

function layoutPrimaryPane(now = current()): string | null {
  return now.layoutMode && now.layoutTemplate ? visiblePaneLeaves(now.layoutTemplate)[0]?.id ?? null : null;
}

function updateLayoutPane(
  pane: PaneId,
  change: (tab: Tab) => Tab,
  focus = true,
): { readonly tab: Tab; readonly paneId: string } | null {
  const now = current();
  if (!now.layoutMode || !now.layoutTemplate) return null;
  const paneId = paneIdInLayout(pane, now.layoutTemplate);
  const leaf = paneId ? visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === paneId) : null;
  const assigned = leaf?.tabId
    ? now.tabs.find((tab) => tab.id === leaf.tabId)
    : paneId
      ? now.runtimePaneTargets[paneId]
      : null;
  if (!paneId || !leaf || !assigned) return null;
  const updated = change(assigned);
  const tabs = updated === assigned ? now.tabs : now.tabs.map((tab) => (tab.id === assigned.id ? updated : tab));
  const nextLayout = focus ? { ...now.layoutTemplate, focusedPaneId: paneId } : now.layoutTemplate;
  const paneChanged = focus && now.pane !== paneId;
  if (tabs !== now.tabs || paneChanged) {
    set({
      ...now,
      tabs,
      runtimePaneTargets: now.runtimePaneTargets[paneId] === assigned
        ? { ...now.runtimePaneTargets, [paneId]: updated }
        : now.runtimePaneTargets,
      active: focus ? assigned.id : now.active,
      pane: focus ? paneId : now.pane,
      layoutTemplate: nextLayout,
    });
  }
  return { tab: updated, paneId };
}

/** Returns the saved/runtime target currently assigned to a visible pane. */
export function routeHashForPane(pane: PaneId): string {
  const now = current();
  if (now.layoutMode) return layoutTabForPane(pane, now)?.hash ?? '#/';
  if (pane === 'side') return activeTab(now).side?.hash ?? '#/';
  return activeTab(now).hash;
}

/** Indicates whether a pane owns the window hash and primary-window controls. */
export function isPrimaryPane(pane: PaneId): boolean {
  const now = current();
  return now.layoutMode && now.layoutTemplate
    ? paneIdInLayout(pane, now.layoutTemplate) === layoutPrimaryPane(now)
    : pane === 'main';
}

/** Returns the stable runtime tab identity assigned to a visible pane, when it has one. */
export function tabIdForPane(pane: PaneId): string | null {
  const now = current();
  if (now.layoutMode) return layoutTabForPane(pane, now)?.id ?? null;
  return now.active;
}

function legacyReadingInstanceIds(now: TabState): Map<string, { main: string; side?: string }> {
  const mainIds = now.tabs.map((tab) =>
    now.readingInstanceIds[tab.id]?.main ?? now.instanceIds[tab.id]?.main ?? tab.id,
  );
  const usedIds = new Set(mainIds);
  const result = new Map<string, { main: string; side?: string }>();
  for (const tab of now.tabs) {
    const saved = now.readingInstanceIds[tab.id] ?? now.instanceIds[tab.id] ?? { main: tab.id };
    if (!tab.side) {
      result.set(tab.id, { main: saved.main });
      continue;
    }
    let side = saved.side;
    if (!side) side = allocateSideInstanceId(tab.id, usedIds);
    else usedIds.add(side);
    result.set(tab.id, { main: saved.main, side });
  }
  return result;
}

function readingInstanceIdForLayout(
  now: TabState,
  instance: PaneTabInstance<string>,
): string {
  const aliases = now.readingInstanceIds[instance.groupId];
  if (!aliases) return instance.id;
  if (instance.id === instance.groupId) return aliases.main;
  if (isSideInstanceIdFor(instance.groupId, instance.id)) return aliases.side ?? instance.id;
  return instance.id;
}

function readingPlaceInstanceIds(value: TabState): Set<string> {
  if (value.layoutMode && value.layoutTemplate) {
    return new Set([
      ...value.layoutTemplate.tabs.map((tab) => readingInstanceIdForLayout(value, tab)),
      ...Object.values(value.runtimePaneTargets).map((tab) => tab.id),
    ]);
  }
  return new Set(
    [...legacyReadingInstanceIds(value).values()].flatMap((ids) =>
      ids.side ? [ids.main, ids.side] : [ids.main],
    ),
  );
}

function readingPlaceTargets(value: TabState): Array<{ instanceId: string; pageId: string | null }> {
  if (value.layoutMode && value.layoutTemplate) {
    const tabs = new Map(value.tabs.map((tab) => [tab.id, tab]));
    return [
      ...value.layoutTemplate.tabs.map((instance) => ({
        instanceId: readingInstanceIdForLayout(value, instance),
        pageId: readingPageIdForHash(tabs.get(instance.id)?.hash ?? instance.target),
      })),
      ...Object.values(value.runtimePaneTargets).map((tab) => ({
        instanceId: tab.id,
        pageId: readingPageIdForHash(tab.hash),
      })),
    ];
  }

  const ids = legacyReadingInstanceIds(value);
  return value.tabs.flatMap((tab) => {
    const instanceIds = ids.get(tab.id);
    if (!instanceIds) return [];
    return [
      { instanceId: instanceIds.main, pageId: readingPageIdForHash(tab.hash) },
      ...(tab.side && instanceIds.side
        ? [{ instanceId: instanceIds.side, pageId: readingPageIdForHash(tab.side.hash) }]
        : []),
    ];
  });
}

function uniqueReadingInstanceId(now: TabState): string {
  const usedIds = new Set(now.tabs.map((tab) => tab.id));
  for (const ids of [...Object.values(now.instanceIds), ...Object.values(now.readingInstanceIds)]) {
    usedIds.add(ids.main);
    if (ids.side) usedIds.add(ids.side);
  }
  for (const ids of legacyReadingInstanceIds(now).values()) {
    usedIds.add(ids.main);
    if (ids.side) usedIds.add(ids.side);
  }
  let id = `reading:${newTabId()}`;
  while (usedIds.has(id)) id = `reading:${newTabId()}`;
  return id;
}

export interface PaneReadingPlaceIdentity {
  readonly tabId: string;
  readonly instanceId: string;
  readonly paneId: string;
  readonly side: boolean;
}

/** Returns the live reading slot for a pane, including a unique legacy split-side identity. */
export function readingPlaceIdentityForPane(pane: PaneId): PaneReadingPlaceIdentity | null {
  const now = current();
  if (now.layoutMode && now.layoutTemplate) {
    const paneId = paneIdInLayout(pane, now.layoutTemplate);
    const leaf = paneId ? visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === paneId) : null;
    const instance = leaf?.tabId ? now.layoutTemplate.tabs.find((item) => item.id === leaf.tabId) : undefined;
    const tab = leaf?.tabId
      ? now.tabs.find((item) => item.id === leaf.tabId)
      : paneId
        ? now.runtimePaneTargets[paneId]
        : null;
    return paneId && tab
      ? {
          tabId: tab.id,
          instanceId: instance ? readingInstanceIdForLayout(now, instance) : tab.id,
          paneId,
          side: Boolean(instance && isSideInstanceIdFor(instance.groupId, instance.id)),
        }
      : null;
  }

  const tab = now.tabs.find((item) => item.id === now.active);
  if (!tab || (pane === 'side' && !tab.side)) return null;
  const ids = legacyReadingInstanceIds(now).get(tab.id);
  if (!ids) return null;
  return {
    tabId: tab.id,
    instanceId: pane === 'side' ? (ids.side ?? ids.main) : ids.main,
    paneId: pane === 'side' ? 'side' : 'main',
    side: pane === 'side',
  };
}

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
    if (!isLocalRouteHash(hash)) return;
    if (current().layoutMode) {
      const primaryPane = layoutPrimaryPane();
      const primaryTab = primaryPane ? layoutTabForPane(primaryPane) : null;
      if (!primaryPane || !primaryTab || primaryTab.hash === hash) return;
      startupWorkCancelled = true;
      updateLayoutPane(primaryPane, (item) =>
        expected ? { ...item, hash } : { ...item, ...visit(item, hash, false) },
        false,
      );
      return;
    }
    if (tab.hash === hash) return;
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
    const hash = initial.layoutMode
      ? routeHashForPane(layoutPrimaryPane(initial) ?? 'main')
      : activeTab(initial).hash;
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
  overlay.remaining.delete(parameter);

  if (current().layoutMode) {
    const primary = layoutPrimaryPane();
    if (primary && routeHashForPane(primary) !== overlay.cleanHash) {
      startupNavigationSuppressionDepth += 1;
      try {
        updateLayoutPane(primary, (item) => ({ ...item, hash: overlay.cleanHash }), false);
      } finally {
        startupNavigationSuppressionDepth -= 1;
      }
    }
  } else if (activeTab().hash !== overlay.cleanHash) {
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
  const isPrimary = current().layoutMode ? pane === layoutPrimaryPane() : pane === 'main';
  if (!overlay || !isPrimary || overlay.pageId !== pageId || !overlay.remaining.has(parameter)) return false;
  const now = current();
  const active = now.layoutMode
    ? now.tabs.find((tab) => tab.id === overlay.tabId) ?? activeTab(now)
    : activeTab(now);
  const currentHash = window.location.hash || '#/';
  if (
    (!now.layoutMode && now.active !== overlay.tabId) ||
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
  return element?.dataset.pane ?? current().pane;
}

// where navigation goes: the side of a split tab when that side was used last
export function targetPane(): PaneId {
  const now = current();
  if (now.layoutMode) return now.pane;
  return now.pane === 'side' && activeTab(now).side ? 'side' : 'main';
}

// the hash shown in the pane navigation goes to
export function activeHash(): string {
  const tab = activeTab();
  if (current().layoutMode) {
    const pane = targetPane();
    return pane === layoutPrimaryPane() && isLocalRouteHash(window.location.hash)
      ? window.location.hash
      : routeHashForPane(pane);
  }
  const focused = targetPane() === 'side' ? tab.side!.hash : window.location.hash || '#/';
  return isLocalRouteHash(focused) ? focused : tab.hash;
}

export function setActivePane(pane: PaneId): void {
  const now = current();
  if (now.layoutMode && now.layoutTemplate) {
    const paneId = paneIdInLayout(pane, now.layoutTemplate);
    if (!paneId || now.pane === paneId) return;
    const focused = visiblePaneLeaves(now.layoutTemplate).find((leaf) => leaf.id === paneId);
    const tab = focused?.tabId
      ? now.tabs.find((item) => item.id === focused.tabId)
      : now.runtimePaneTargets[paneId] ?? null;
    set({
      ...now,
      active: tab?.id ?? now.active,
      pane: paneId,
      layoutTemplate: { ...now.layoutTemplate, focusedPaneId: paneId },
    });
    return;
  }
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

/** Starts a resize against the tree the v2 adapter currently displays, including a generated side split. */
export function beginCurrentSplitResize(): PaneResizeSession | null {
  const now = current();
  if (now.persistenceMode !== 'current' || !now.layoutTemplate) return null;
  const layout = currentSnapshot(now);
  return layout.root.kind === 'split' ? beginPaneResize(layout, layout.root.id) : null;
}

/** Commits one current-layout resize after its pointer or keyboard gesture is confirmed. */
export function commitPaneResize(session: PaneResizeSession, ratio: number): boolean {
  const now = current();
  if (now.persistenceMode !== 'current' || !now.layoutTemplate || !Number.isFinite(ratio)) return false;
  const layout = currentSnapshot(now);
  if (
    layout.id !== session.layoutId ||
    layout.topologyRevision !== session.topologyRevision
  )
    return false;

  const resized = updatePaneSplitRatio(layout, session.splitId, ratio);
  if (!resized || resized === layout) return false;
  const baseline = now.observedRaw ? readPaneTabsSnapshot(now.observedRaw) : null;
  if (baseline?.kind !== 'current' || baseline.snapshot.layout.id !== session.layoutId) return false;
  const persistedLayout = updatePaneSplitRatio(baseline.snapshot.layout, session.splitId, ratio);
  if (!persistedLayout || persistedLayout === baseline.snapshot.layout) return false;
  set({
    ...now,
    layoutTemplate: resized,
    splitShare: resized.root.kind === 'split' ? resized.root.ratio : now.splitShare,
  }, {
    paneLayoutSnapshot: persistedLayout,
    closed: baseline.snapshot.closed,
  });
  return true;
}

// shows a place in the main side, replacing keeps back and forward as they are. a pinned tab keeps its
// place, anywhere else it goes opens in a new tab beside it
export function showInMain(hash: string, replace = false): void {
  if (!isLocalRouteHash(hash)) return;
  if (current().layoutMode) {
    showInPane(hash, layoutPrimaryPane() ?? 'main', replace);
    return;
  }
  const now = current();
  const webId = webTabIdFromHash(hash);
  if (webId && webTabIdUsedByAnotherTrack(now, webId, { tabId: now.active })) return;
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
  if (current().layoutMode) {
    showInPane(hash, 'side', replace);
    return;
  }
  const tab = activeTab();
  if (!tab.side) return;
  const webId = webTabIdFromHash(hash);
  if (webId && webTabIdUsedByAnotherTrack(current(), webId, { tabId: tab.id, side: true })) return;
  updateActive((item) => ({ ...item, side: visit(item.side!, hash, replace) }));
}

/** Navigates one already assigned pane while keeping the window URL anchored to the first pane. */
export function showInPane(hash: string, pane: PaneId = targetPane(), replace = false): void {
  if (!isLocalRouteHash(hash)) return;
  const now = current();
  if (!now.layoutMode) {
    if (pane === 'side') showInSide(hash, replace);
    else showInMain(hash, replace);
    return;
  }
  if (!now.layoutTemplate) return;
  const webId = webTabIdFromHash(hash);
  const assignedTab = layoutTabForPane(pane, now);
  if (webId && webTabIdUsedByAnotherTrack(now, webId, assignedTab ? { tabId: assignedTab.id } : null))
    return;
  const shouldFocus = startupNavigationSuppressionDepth === 0;
  if (shouldFocus && routeHashForPane(pane) !== hash) startupWorkCancelled = true;
  const paneId = paneIdInLayout(pane, now.layoutTemplate);
  const leaf = paneId
    ? visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === paneId)
    : undefined;
  if (paneId && leaf?.tabId === null && !now.runtimePaneTargets[paneId]) {
    const liveLayout = currentSnapshot(now);
    const groupIds = new Set(liveLayout.tabs.map((tab) => tab.groupId));
    if (
      liveLayout.tabs.length >= MAX_PANE_TAB_INSTANCES ||
      groupIds.size >= MAX_LEGACY_GROUPS
    )
      return;
    let id = newTabId();
    const usedIds = new Set(liveLayout.tabs.flatMap((tab) => [tab.id, tab.groupId]));
    for (const tab of now.tabs) usedIds.add(tab.id);
    while (usedIds.has(id)) id = newTabId();
    const instance: PaneTabInstance<string> = {
      id,
      groupId: id,
      target: hash,
      back: [],
      forward: [],
    };
    const tab: Tab = { id, hash, back: [], forward: [], side: null };
    const layoutTemplate: PaneLayout<PaneTabInstance<string>> = {
      ...liveLayout,
      root: replaceLeafAssignments(liveLayout.root, new Map([[paneId, id]])),
      focusedPaneId: shouldFocus ? paneId : liveLayout.focusedPaneId,
      tabs: [...liveLayout.tabs, instance],
    };
    set({
      ...now,
      tabs: [...now.tabs, tab],
      active: shouldFocus ? id : now.active,
      pane: shouldFocus ? paneId : now.pane,
      layoutTemplate,
      runtimePaneTargets: now.runtimePaneTargets,
    });
    if (paneId === layoutPrimaryPane()) {
      if (replace) {
        if (window.location.hash !== hash) {
          history.replaceState(null, '', hash);
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        }
      } else {
        go(hash);
      }
    }
    return;
  }
  const updated = updateLayoutPane(
    pane,
    (item) => ({ ...item, ...visit(item, hash, replace) }),
    shouldFocus,
  );
  if (!updated) return;
  if (updated.paneId !== layoutPrimaryPane()) return;
  if (replace) {
    if (window.location.hash !== hash) {
      history.replaceState(null, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }
  } else {
    go(hash);
  }
}

// splits the tab, the new side shows the given place and becomes where navigation goes
export function openSide(hash = activeHash()): boolean {
  if (!isLocalRouteHash(hash) || webTabIdFromHash(hash)) return false;
  const now = current();
  if (now.layoutMode) return false;
  const tab = activeTab(now);
  let extra: Partial<TabState> = { pane: 'side' };
  if (!tab.side) {
    const ids = legacyReadingInstanceIds(now).get(tab.id);
    if (ids)
      extra = {
        ...extra,
        readingInstanceIds: {
          ...now.readingInstanceIds,
          [tab.id]: { main: ids.main, side: uniqueReadingInstanceId(now) },
        },
      };
  }
  updateActive((item) => ({ ...item, side: { hash, back: [], forward: [] } }), extra);
  return true;
}

export function closeSide(): void {
  const now = current();
  const tab = activeTab(now);
  if (!tab.side) return;
  const ids = legacyReadingInstanceIds(now).get(tab.id);
  const readingInstanceIds = { ...now.readingInstanceIds };
  if (ids) readingInstanceIds[tab.id] = { main: ids.main };
  updateActive((item) => ({ ...item, side: null }), { pane: 'main', readingInstanceIds });
}

export function swapSides(): void {
  const now = current();
  const tab = activeTab(now);
  if (!tab.side) return;
  const main: PaneHistory = { hash: tab.hash, back: tab.back, forward: tab.forward };
  const side = tab.side;
  const ids = legacyReadingInstanceIds(now).get(tab.id);
  updateActive(
    (item) => ({ ...item, ...side, side: main }),
    ids?.side
      ? { readingInstanceIds: { ...now.readingInstanceIds, [tab.id]: { main: ids.side, side: ids.main } } }
      : {},
  );
  go(side.hash);
}

function paneOf(tab: Tab, pane: PaneId): PaneHistory | null {
  if (current().layoutMode) return layoutTabForPane(pane);
  return pane === 'side' ? tab.side : tab;
}

export function canGo(tab: Tab, pane: PaneId, direction: 'back' | 'forward'): boolean {
  return (paneOf(tab, pane)?.[direction].length ?? 0) > 0;
}

function step(pane: PaneId, direction: 'back' | 'forward'): void {
  if (current().layoutMode) {
    const moved = updateLayoutPane(pane, (item) => {
      if (item[direction].length === 0) return item;
      const list = [...item[direction]];
      const hash = list.pop()!;
      const left = [...(direction === 'back' ? item.forward : item.back), item.hash].slice(-MAX_HISTORY);
      return direction === 'back'
        ? { ...item, hash, back: list, forward: left }
        : { ...item, hash, back: left, forward: list };
    });
    if (moved && moved.paneId === layoutPrimaryPane()) go(moved.tab.hash);
    return;
  }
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
export function openTab(hash = '#/', options: { background?: boolean } = {}): boolean {
  if (!isLocalRouteHash(hash)) return false;
  const now = current();
  const webId = webTabIdFromHash(hash);
  if (webId && webTabIdUsedByAnotherTrack(now, webId)) return false;
  if (now.layoutMode) return false;
  if (now.tabs.length >= MAX_TABS) {
    if (!options.background) go(hash);
    return !options.background;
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
    return true;
  }
  backgroundRun = null;
  set({ ...now, tabs, active: tab.id, pane: 'main' });
  go(hash);
  return true;
}

export type OpenResourceTabResult = 'opened' | 'invalid' | 'unavailable';
export type OpenImageResourceTabResult = OpenResourceTabResult;

/** Opens a resource as its own instance without changing the pane tree or replacing another tab. */
function openResourceTab(
  hash: string,
  resource: 'image' | 'pdf' | 'media',
  pane: PaneId = targetPane(),
  edge?: PaneDropEdge,
): OpenResourceTabResult {
  if (!hash.startsWith('#/' + resource + '?') || !isLocalRouteHash(hash)) return 'invalid';
  const now = current();
  const params = new URLSearchParams(hash.slice(hash.indexOf('?') + 1));
  if ((resource === 'pdf' || resource === 'media') && !now.layoutMode && !params.has('from')) {
    const source = now.tabs.find((tab) => tab.id === now.active);
    if (source) params.set('from', source.id);
  }
  const target = '#/' + resource + '?' + params.toString();
  if (!isLocalRouteHash(target)) return 'invalid';
  if (!now.layoutMode) {
    if (now.tabs.length >= MAX_TABS) return 'unavailable';
    openTab(target);
    return 'opened';
  }
  if (!now.layoutTemplate) return 'unavailable';

  const paneId = paneIdInLayout(pane, now.layoutTemplate);
  const leaf = paneId ? visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === paneId) : undefined;
  if (!paneId || !leaf) return 'unavailable';
  const source = layoutTabForPane(paneId, now);
  if (source && !params.has('from')) params.set('from', source.id);
  const paneTarget = '#/' + resource + '?' + params.toString();
  if (!isLocalRouteHash(paneTarget)) return 'invalid';

  const layout = currentSnapshot(now);
  const promoteSource = !edge && source && !layout.tabs.some((instance) => instance.id === source.id);
  const requiredInstances = 1 + (promoteSource ? 1 : 0);
  const groupIds = new Set(layout.tabs.map((instance) => instance.groupId));
  let sourceGroupId = source?.id ?? '';
  if (promoteSource) {
    let suffix = 2;
    while (groupIds.has(sourceGroupId)) sourceGroupId = `${source!.id}:resource-origin:${suffix++}`;
    groupIds.add(sourceGroupId);
  }
  const usedIds = new Set(layout.tabs.flatMap((instance) => [instance.id, instance.groupId]));
  for (const tab of now.tabs) usedIds.add(tab.id);
  let id = newTabId();
  while (usedIds.has(id)) id = newTabId();
  if (
    layout.tabs.length + requiredInstances > MAX_PANE_TAB_INSTANCES ||
    groupIds.size + 1 > MAX_LEGACY_GROUPS
  )
    return 'unavailable';

  const promoted = promoteSource
    ? [{
        id: source!.id,
        groupId: sourceGroupId,
        target: source!.hash,
        back: [...source!.back],
        forward: [...source!.forward],
        ...(source!.pinned ? { pinned: true } : {}),
      }]
    : [];
  const resourceInstance: PaneTabInstance<string> = {
    id,
    groupId: id,
    target: paneTarget,
    back: [],
    forward: [],
  };
  const layoutWithResource: PaneLayout<PaneTabInstance<string>> = {
    ...layout,
    tabs: [...layout.tabs, ...promoted, resourceInstance],
  };
  const nextLayout = edge
    ? splitPaneWithTab(layoutWithResource, paneId, id, edge)
    : {
        ...layoutWithResource,
        root: replaceLeafAssignments(layout.root, new Map([[paneId, id]])),
        focusedPaneId: paneId,
      };
  if (!nextLayout) return 'unavailable';
  const resourcePaneId = edge ? nextLayout.focusedPaneId : paneId;
  const runtimePaneTargets = { ...now.runtimePaneTargets };
  if (!edge) delete runtimePaneTargets[paneId];
  const tabs = runtimeTabsForLayout(nextLayout);
  for (const [, runtimeTab] of Object.entries(runtimePaneTargets)) {
    if (!tabs.some((tab) => tab.id === runtimeTab.id)) tabs.push(runtimeTab);
  }
  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    tabs,
    active: id,
    pane: resourcePaneId,
    layoutTemplate: nextLayout,
    runtimePaneTargets,
  });
  if (resourcePaneId === layoutPrimaryPane()) go(routeHashForPane(resourcePaneId));
  return 'opened';
}

/** Opens an image resource in a pane or at one edge of that pane. */
export function openImageResourceTab(
  hash: string,
  pane: PaneId = targetPane(),
  edge?: PaneDropEdge,
): OpenImageResourceTabResult {
  return openResourceTab(hash, 'image', pane, edge);
}

/** Opens a PDF resource in a pane or at one edge of that pane. */
export function openPdfResourceTab(
  hash: string,
  pane: PaneId = targetPane(),
  edge?: PaneDropEdge,
): OpenResourceTabResult {
  return openResourceTab(hash, 'pdf', pane, edge);
}

/** Opens audio or video as a generation-bound resource instance in the selected pane. */
export function openMediaResourceTab(hash: string, pane: PaneId = targetPane()): OpenResourceTabResult {
  return openResourceTab(hash, 'media', pane);
}

export function activateTab(id: string): void {
  const now = current();
  const tab = now.tabs.find((item) => item.id === id);
  if (!tab) return;
  if (now.layoutMode && now.layoutTemplate) {
    const leaf = visiblePaneLeaves(now.layoutTemplate).find((item) => item.tabId === id);
    const runtimePane = Object.entries(now.runtimePaneTargets).find(([, target]) => target.id === id)?.[0];
    const paneId = leaf?.id ?? runtimePane;
    if (!paneId) {
      const focusedLeaf =
        visiblePaneLeaves(now.layoutTemplate).find((item) => item.id === now.pane) ??
        visiblePaneLeaves(now.layoutTemplate)[0];
      if (!focusedLeaf) return;
      const root = replaceLeafAssignments(now.layoutTemplate.root, new Map([[focusedLeaf.id, id]]));
      set({
        ...now,
        active: id,
        pane: focusedLeaf.id,
        layoutTemplate: { ...now.layoutTemplate, root, focusedPaneId: focusedLeaf.id },
      });
      startupWorkCancelled = true;
      startupPositionOverlay = null;
      if (focusedLeaf.id === layoutPrimaryPane()) go(tab.hash);
      return;
    }
    if (id === now.active && paneId === now.pane) return;
    set({
      ...now,
      active: id,
      pane: paneId,
      layoutTemplate: { ...now.layoutTemplate, focusedPaneId: paneId },
    });
    return;
  }
  if (id === now.active) return;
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

function closeLayoutResourceTab(id: string, now: TabState): void {
  if (!now.layoutMode || !now.layoutTemplate) return;
  const resource = now.tabs.find((tab) => tab.id === id);
  if (
    !resource ||
    (!resource.hash.startsWith('#/image?') &&
      !resource.hash.startsWith('#/pdf?') &&
      !resource.hash.startsWith('#/media?'))
  ) return;

  const layout = currentSnapshot(now);
  if (!layout.tabs.some((instance) => instance.id === id)) return;
  const leaves = visiblePaneLeaves(layout);
  const owningLeaf = leaves.find((leaf) => leaf.tabId === id) ?? null;
  const originTabId = new URLSearchParams(resource.hash.slice(resource.hash.indexOf('?') + 1)).get('from');
  const occupiedElsewhere = new Set(
    leaves.filter((leaf) => leaf.id !== owningLeaf?.id && leaf.tabId).map((leaf) => leaf.tabId!),
  );
  const unassignedInstance = (candidateId: string | null) =>
    candidateId &&
    layout.tabs.some((instance) => instance.id === candidateId && candidateId !== id) &&
    !occupiedElsewhere.has(candidateId)
      ? candidateId
      : null;
  let replacementId = owningLeaf ? unassignedInstance(originTabId) : null;
  if (owningLeaf && !replacementId) {
    replacementId = layout.tabs.find(
      (instance) => instance.id !== id && !occupiedElsewhere.has(instance.id),
    )?.id ?? null;
  }

  const remaining = layout.tabs.filter((instance) => instance.id !== id);
  if (owningLeaf && !replacementId && remaining.length === 0) {
    let fallbackId = newTabId();
    const usedIds = new Set(layout.tabs.flatMap((instance) => [instance.id, instance.groupId]));
    while (usedIds.has(fallbackId)) fallbackId = newTabId();
    replacementId = fallbackId;
    remaining.push({ id: fallbackId, groupId: fallbackId, target: '#/', back: [], forward: [] });
  }

  const root = owningLeaf
    ? replaceLeafAssignments(layout.root, new Map([[owningLeaf.id, replacementId]]))
    : layout.root;
  const fallbackFocusedPane = owningLeaf && !replacementId
    ? leaves.find((leaf) => leaf.id !== owningLeaf.id && leaf.tabId)?.id
    : null;
  const focusedPaneId = now.active === id && owningLeaf
    ? fallbackFocusedPane ?? owningLeaf.id
    : layout.focusedPaneId;
  const nextLayout: PaneLayout<PaneTabInstance<string>> = {
    ...layout,
    root,
    focusedPaneId,
    tabs: remaining,
  };
  const tabs = runtimeTabsForLayout(nextLayout);
  for (const [runtimePane, runtimeTab] of Object.entries(now.runtimePaneTargets)) {
    if (runtimePane !== owningLeaf?.id && !tabs.some((tab) => tab.id === runtimeTab.id)) tabs.push(runtimeTab);
  }
  const focusedLeaf = visiblePaneLeaves(nextLayout).find((leaf) => leaf.id === focusedPaneId);
  const focusedRuntime = now.runtimePaneTargets[focusedPaneId];
  const focusedId = focusedLeaf?.tabId ?? focusedRuntime?.id ?? null;
  const active = now.active === id ? focusedId ?? tabs[0]?.id ?? id : now.active;
  const pane = now.active === id && owningLeaf ? focusedPaneId : now.pane;
  const closed = [...now.closed, resource.hash].slice(-MAX_CLOSED);
  startupWorkCancelled = true;
  startupPositionOverlay = null;
  set({
    ...now,
    tabs,
    active,
    pane,
    closed,
    layoutTemplate: nextLayout,
  });
  if (owningLeaf?.id === layoutPrimaryPane() && now.layoutMode) go(routeHashForPane(owningLeaf.id));
}

export function closeTab(id = current().active): void {
  const now = current();
  if (now.layoutMode) {
    const tab = now.tabs.find((item) => item.id === id);
    if (tab?.pinned && (tab.hash.startsWith('#/pdf?') || tab.hash.startsWith('#/media?'))) return;
    closeLayoutResourceTab(id, now);
    return;
  }
  if (now.tabs.length <= 1) return;
  const index = now.tabs.findIndex((tab) => tab.id === id);
  if (index === -1 || now.tabs[index]!.pinned) return;
  const tabs = now.tabs.filter((tab) => tab.id !== id);
  const closed = [...now.closed, now.tabs[index]!.hash].slice(-MAX_CLOSED);
  if (id !== now.active) {
    set({ ...now, tabs, closed });
    return;
  }
  const originId = now.tabs[index]!.hash.startsWith('#/pdf?') || now.tabs[index]!.hash.startsWith('#/media?')
    ? new URLSearchParams(now.tabs[index]!.hash.slice(now.tabs[index]!.hash.indexOf('?') + 1)).get('from')
    : null;
  const next = tabs.find((tab) => tab.id === originId) ?? tabs[Math.min(index, tabs.length - 1)]!;
  set({ ...now, tabs, active: next.id, pane: 'main', closed });
  go(next.hash);
}

function replaceStaleResourceWithHome(id: string, resourceHash: string, now: TabState): void {
  const tabs = now.tabs.map((tab) =>
    tab.id === id ? { ...tab, hash: '#/', back: [], forward: [] } : tab,
  );
  let layoutTemplate = now.layoutTemplate;
  if (now.layoutMode && layoutTemplate) {
    layoutTemplate = {
      ...layoutTemplate,
      tabs: layoutTemplate.tabs.map((instance) =>
        instance.id === id ? { ...instance, target: '#/', back: [], forward: [] } : instance,
      ),
    };
  }
  const closed = now.closed.filter((hash) => hash !== resourceHash);
  set({ ...now, tabs, closed, layoutTemplate });
  const primaryHash = now.layoutMode
    ? routeHashForPane(layoutPrimaryPane() ?? 'main')
    : tabs.find((tab) => tab.id === now.active)?.hash ?? '#/';
  if (primaryHash !== window.location.hash) {
    arriving = primaryHash;
    history.replaceState(null, '', primaryHash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }
}

function discardResourceTabForPane(resourceName: 'pdf' | 'media', pane: PaneId): boolean {
  const now = current();
  const id = tabIdForPane(pane);
  const resource = id ? now.tabs.find((tab) => tab.id === id) : null;
  if (
    !id ||
    !resource ||
    !resource.hash.startsWith(`#/${resourceName}?`) ||
    !isLocalRouteHash(resource.hash)
  ) return false;

  if (resource.pinned || (!now.layoutMode && now.tabs.length <= 1)) {
    replaceStaleResourceWithHome(id, resource.hash, now);
    return true;
  }

  closeTab(id);
  const after = current();
  if (after.closed.includes(resource.hash)) {
    set({ ...after, closed: after.closed.filter((hash) => hash !== resource.hash) });
  }
  const primaryHash = after.layoutMode
    ? routeHashForPane(layoutPrimaryPane() ?? 'main')
    : after.tabs.find((tab) => tab.id === after.active)?.hash ?? '#/';
  if (primaryHash !== window.location.hash) {
    arriving = primaryHash;
    history.replaceState(null, '', primaryHash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }
  return true;
}

/** Discards a PDF resource route when its vault identity no longer matches the open native vault. */
export function discardPdfResourceTabForPane(pane: PaneId = targetPane()): boolean {
  return discardResourceTabForPane('pdf', pane);
}

/** Discards a media resource route when its vault identity no longer matches the open native vault. */
export function discardMediaResourceTabForPane(pane: PaneId = targetPane()): boolean {
  return discardResourceTabForPane('media', pane);
}

export function closeOtherTabs(id = current().active): void {
  const now = current();
  if (now.layoutMode) return;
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
  if (now.layoutMode) return;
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
  if (now.layoutMode) return;
  let hash = now.closed[now.closed.length - 1];
  if (!hash) return;
  const webId = webTabIdFromHash(hash);
  if (webId && webTabIdUsedByAnotherTrack(now, webId)) hash = `#/web/${crypto.randomUUID().toLowerCase()}`;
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
  if (now.layoutMode) return;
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
