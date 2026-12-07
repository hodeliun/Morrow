import { useSyncExternalStore } from 'react';

export interface BrowserTabState {
  readonly address: string;
  readonly title: string | null;
  readonly error: string | null;
}

const emptyState: BrowserTabState = Object.freeze({ address: '', title: null, error: null });
const states = new Map<string, BrowserTabState>();
const listeners = new Map<string, Set<() => void>>();

export function getBrowserTabState(id: string): BrowserTabState {
  return states.get(id) ?? emptyState;
}

export function updateBrowserTabState(id: string, patch: Partial<BrowserTabState>): void {
  const next = { ...getBrowserTabState(id), ...patch };
  states.set(id, next);
  for (const listener of listeners.get(id) ?? []) listener();
}

export function forgetBrowserTabState(id: string): void {
  states.delete(id);
  for (const listener of listeners.get(id) ?? []) listener();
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
