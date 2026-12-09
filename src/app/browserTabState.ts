import { normalizeBrowserAddress } from './browserAddress';
import { WEB_TAB_ID } from './routeIds';
import { useSyncExternalStore } from 'react';

export interface BrowserTabState {
  readonly address: string;
  readonly title: string | null;
  readonly error: string | null;
  readonly restriction:
    | 'popupBlocked'
    | 'permissionDenied'
    | 'downloadBlocked'
    | 'downloadBlockedSession'
    | null;
  /** A restored address is shown in the toolbar but must wait for an explicit Go action. */
  readonly suspended: boolean;
}

interface StoredBrowserTabs {
  readonly version: 1;
  readonly tabs: Readonly<Record<string, string>>;
}

const STORAGE_KEY = 'morrow.browser-tabs.v1';
const MAX_ADDRESS_LENGTH = 8_192;
const emptyState: BrowserTabState = Object.freeze({
  address: '',
  title: null,
  error: null,
  restriction: null,
  suspended: false,
});
const states = new Map<string, BrowserTabState>();
const listeners = new Map<string, Set<() => void>>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function validStoredAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_ADDRESS_LENGTH) return null;
  const result = normalizeBrowserAddress(value);
  return result.ok ? result.url : null;
}

function restore(): void {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<StoredBrowserTabs> | null;
    if (!parsed || parsed.version !== 1 || !parsed.tabs || typeof parsed.tabs !== 'object') return;
    for (const [id, rawAddress] of Object.entries(parsed.tabs)) {
      if (!WEB_TAB_ID.test(id)) continue;
      const address = validStoredAddress(rawAddress);
      if (!address) continue;
      states.set(id, { address, title: null, error: null, restriction: null, suspended: true });
    }
  } catch {
    // A damaged session hint must not keep the workspace from opening.
  }
}

function persist(): void {
  const target = storage();
  if (!target) return;
  const tabs: Record<string, string> = {};
  for (const [id, state] of states) {
    if (!WEB_TAB_ID.test(id) || state.address.length > MAX_ADDRESS_LENGTH) continue;
    const address = validStoredAddress(state.address);
    if (address) tabs[id] = address;
  }
  try {
    if (Object.keys(tabs).length === 0) target.removeItem(STORAGE_KEY);
    else target.setItem(STORAGE_KEY, JSON.stringify({ version: 1, tabs } satisfies StoredBrowserTabs));
  } catch {
    // Session restore is best effort when storage is unavailable or full.
  }
}

restore();

export function getBrowserTabState(id: string): BrowserTabState {
  return states.get(id) ?? emptyState;
}

export function updateBrowserTabState(id: string, patch: Partial<BrowserTabState>): void {
  const current = getBrowserTabState(id);
  const next = { ...current, ...patch };
  states.set(id, next);
  persist();
  for (const listener of listeners.get(id) ?? []) listener();
}

export function forgetBrowserTabState(id: string): void {
  if (!states.delete(id)) return;
  persist();
  for (const listener of listeners.get(id) ?? []) listener();
}

/** Marks every known address paused while the active vault selection is being changed. */
export function suspendBrowserTabStates(): void {
  let changed = false;
  for (const [id, state] of states) {
    if (!state.address || state.suspended) continue;
    states.set(id, { ...state, suspended: true });
    changed = true;
    for (const listener of listeners.get(id) ?? []) listener();
  }
  if (changed) persist();
}

/** IDs with a validated saved address, including sessions restored without a live WebView entry. */
export function browserTabStateIds(): string[] {
  return [...states.entries()]
    .filter(([id, state]) => WEB_TAB_ID.test(id) && Boolean(validStoredAddress(state.address)))
    .map(([id]) => id);
}

/** Drops restored addresses whose opaque tab IDs are no longer present in the saved workspace. */
export function pruneBrowserTabStates(retainedIds: ReadonlySet<string>): void {
  for (const id of states.keys()) {
    if (retainedIds.has(id)) continue;
    states.delete(id);
    for (const listener of listeners.get(id) ?? []) listener();
  }
  // Re-write the validated snapshot too, dropping malformed or unsafe entries from storage.
  persist();
}

/** Clears browser addresses and titles when a vault switch ends the current browser session. */
export function clearBrowserTabStates(): void {
  const ids = [...states.keys()];
  states.clear();
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Clearing in-memory state still prevents the current UI from reusing an old address.
  }
  for (const id of ids) for (const listener of listeners.get(id) ?? []) listener();
}

export function useBrowserTabState(id: string): BrowserTabState {
  return useSyncExternalStore(
    (listener) => {
      const group = listeners.get(id) ?? new Set<() => void>();
      group.add(listener);
      listeners.set(id, group);
      return () => {
        group.delete(listener);
        if (group.size === 0) listeners.delete(id);
      };
    },
    () => getBrowserTabState(id),
  );
}
