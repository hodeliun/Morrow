import type { BrowserTabBounds, BrowserTabEvent, DesktopBrowserTabsApi } from './platform/desktop';
import { browserTabStateIds, updateBrowserTabState } from './browserTabState';

type BrowserAction = 'back' | 'forward' | 'reload';
// Synthetic event identity shared with the Linux Wry download callback.
const BROWSER_SESSION_SCOPE_ID = '__morrow_web_session_scope__';

type Intent =
  | { readonly kind: 'visible'; readonly owner: object; readonly bounds: BrowserTabBounds; readonly generation: number }
  | { readonly kind: 'hidden'; readonly generation: number }
  | { readonly kind: 'closed'; readonly generation: number };

interface Entry {
  readonly api: DesktopBrowserTabsApi;
  intent: Intent;
  generation: number;
  closeEpoch: number;
  sessionCloseEpoch: number;
  native: 'absent' | 'opening' | 'open';
  nativeVisible: boolean;
  nativeAddress: string | null;
  nativeBounds: BrowserTabBounds | null;
  targetAddress: string | null;
  targetRevision: number;
  addressRevision: number;
  tail: Promise<void>;
}

export interface BrowserTabCloseTicket {
  readonly done: Promise<void>;
  /** Clears state only when no newer host has reopened this identity. */
  isCurrent(): boolean;
}

function validBounds(bounds: BrowserTabBounds): boolean {
  return [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.x >= 0 && bounds.y >= 0 && bounds.width > 0 && bounds.height > 0;
}

function sameBounds(left: BrowserTabBounds | null, right: BrowserTabBounds): boolean {
  return Boolean(
    left &&
      left.x === right.x &&
      left.y === right.y &&
      left.width === right.width &&
      left.height === right.height,
  );
}

export class BrowserTabLifecycle {
  private readonly entries = new Map<string, Entry>();
  private subscribedApi: DesktopBrowserTabsApi | null = null;
  private stopEvents: (() => void) | null = null;
  private vaultSwitchFenceCount = 0;

  /** Blocks new WebView work until a vault switch reloads or recovers its source. */
  acquireVaultSwitchFence(): () => void {
    this.vaultSwitchFenceCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.vaultSwitchFenceCount = Math.max(0, this.vaultSwitchFenceCount - 1);
    };
  }

  isVaultSwitchFenced(): boolean {
    return this.vaultSwitchFenceCount > 0;
  }

  private entry(api: DesktopBrowserTabsApi, id: string): Entry {
    let entry = this.entries.get(id);
    if (entry) return entry;
    entry = {
      api,
      intent: { kind: 'hidden', generation: 0 },
      generation: 0,
      closeEpoch: 0,
      sessionCloseEpoch: 0,
      native: 'absent',
      nativeVisible: false,
      nativeAddress: null,
      nativeBounds: null,
      targetAddress: null,
      targetRevision: 0,
      addressRevision: 0,
      tail: Promise.resolve(),
    };
    this.entries.set(id, entry);
    this.ensureEvents(api);
    return entry;
  }

  private ensureEvents(api: DesktopBrowserTabsApi): void {
    if (this.subscribedApi === api) return;
    this.stopEvents?.();
    this.subscribedApi = api;
    this.stopEvents = api.onEvent((event) => this.observe(event));
  }

  private observe(event: BrowserTabEvent): void {
    if (event.tabId === BROWSER_SESSION_SCOPE_ID && event.restriction === 'downloadBlockedSession') {
      for (const id of browserTabStateIds())
        updateBrowserTabState(id, { restriction: 'downloadBlockedSession' });
      return;
    }
    const entry = this.entries.get(event.tabId);
    if (!entry || entry.intent.kind === 'closed' || entry.native === 'absent') return;
    if (event.url) {
      entry.addressRevision += 1;
      entry.nativeAddress = event.url;
      if (entry.targetAddress === null)
        updateBrowserTabState(event.tabId, { address: event.url, error: null });
    }
    if (event.title !== null) updateBrowserTabState(event.tabId, { title: event.title });
    if (event.restriction) updateBrowserTabState(event.tabId, { restriction: event.restriction });
  }

  private enqueue<T>(entry: Entry, operation: () => Promise<T>): Promise<T> {
    const result = entry.tail.then(operation, operation);
    entry.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private setVisibleIntent(
    entry: Entry,
    owner: object,
    bounds: BrowserTabBounds,
    initialAddress: string | null,
  ): void {
    const previous = entry.intent;
    const generation = previous.kind === 'visible' && previous.owner === owner
      ? previous.generation
      : ++entry.generation;
    entry.intent = { kind: 'visible', owner, bounds: { ...bounds }, generation };
    if (
      initialAddress &&
      entry.targetAddress === null &&
      (entry.native === 'absent' || entry.closeEpoch > entry.sessionCloseEpoch)
    ) {
      entry.targetAddress = initialAddress;
      entry.targetRevision += 1;
    }
  }

  show(
    api: DesktopBrowserTabsApi,
    id: string,
    owner: object,
    address: string | null,
    bounds: BrowserTabBounds,
    options: { readonly suspended?: boolean; readonly blocked?: boolean } = {},
  ): Promise<string | null> {
    // Restored addresses are metadata until the user presses Go. In particular, do not create a
    // native child WebView merely because a saved pane became visible during workspace restore.
    if (this.isVaultSwitchFenced() || options.suspended || options.blocked)
      return this.hide(api, id, owner).then(() => null);
    const entry = this.entry(api, id);
    if (!validBounds(bounds)) return this.hide(api, id, owner).then(() => null);
    this.setVisibleIntent(entry, owner, bounds, address);
    return this.enqueue(entry, async () => {
      await this.reconcile(id, entry);
      return entry.intent.kind === 'visible' && entry.intent.owner === owner
        ? entry.nativeAddress
        : null;
    });
  }

  navigate(
    api: DesktopBrowserTabsApi,
    id: string,
    owner: object,
    address: string,
    bounds: BrowserTabBounds,
  ): Promise<string | null> {
    if (this.isVaultSwitchFenced()) return Promise.resolve(null);
    const entry = this.entry(api, id);
    if (!validBounds(bounds)) return Promise.resolve(null);
    this.setVisibleIntent(entry, owner, bounds, address);
    entry.targetAddress = address;
    entry.targetRevision += 1;
    return this.enqueue(entry, async () => {
      await this.reconcile(id, entry);
      return entry.intent.kind === 'visible' && entry.intent.owner === owner
        ? entry.nativeAddress
        : null;
    });
  }

  hide(api: DesktopBrowserTabsApi, id: string, owner: object): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.api !== api) return Promise.resolve();
    if (entry.intent.kind === 'visible' && entry.intent.owner === owner) {
      entry.intent = { kind: 'hidden', generation: ++entry.generation };
    }
    return this.enqueue(entry, () => this.reconcile(id, entry));
  }

  command(
    api: DesktopBrowserTabsApi,
    id: string,
    owner: object,
    action: BrowserAction,
  ): Promise<void> {
    if (this.isVaultSwitchFenced()) return Promise.resolve();
    const entry = this.entries.get(id);
    if (!entry || entry.api !== api) return Promise.resolve();
    return this.enqueue(entry, async () => {
      await this.reconcile(id, entry);
      if (
        entry.intent.kind === 'visible' &&
        entry.intent.owner === owner &&
        entry.native === 'open'
      ) {
        await entry.api[action](id);
      }
    });
  }

  close(api: DesktopBrowserTabsApi, id: string): BrowserTabCloseTicket {
    const entry = this.entry(api, id);
    const generation = ++entry.generation;
    entry.closeEpoch += 1;
    entry.targetAddress = null;
    entry.intent = { kind: 'closed', generation };
    const done = this.enqueue(entry, () => this.reconcile(id, entry));
    return {
      done,
      isCurrent: () => {
        const current = this.entries.get(id);
        const matches = current === entry &&
          entry.generation === generation &&
          entry.intent.kind === 'closed' &&
          entry.native === 'absent';
        if (matches) this.entries.delete(id);
        return matches;
      },
    };
  }

  async suspendAll(api: DesktopBrowserTabsApi): Promise<void> {
    const entries = [...this.entries.entries()].filter(([, entry]) => entry.api === api);
    const trackedIds = new Set(entries.map(([id]) => id));
    const pending = entries.map(([id, entry]) => {
      if (entry.intent.kind === 'visible')
        entry.intent = { kind: 'hidden', generation: ++entry.generation };
      return this.enqueue(entry, () => this.reconcile(id, entry));
    });
    const orphanedIds = browserTabStateIds().filter((id) => !trackedIds.has(id));
    pending.push(...orphanedIds.map((id) => api.hide(id)));
    const results = await Promise.allSettled(pending);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async closeAll(api: DesktopBrowserTabsApi): Promise<void> {
    const ids = [...this.entries.entries()].filter(([, entry]) => entry.api === api).map(([id]) => id);
    const trackedIds = new Set(ids);
    const tickets = ids.map((id) => ({ id, ticket: this.close(api, id) }));
    const orphanedIds = browserTabStateIds().filter((id) => !trackedIds.has(id));
    const results = await Promise.allSettled(
      [
        ...tickets.map(async ({ id, ticket }) => {
          await ticket.done;
          if (!ticket.isCurrent()) throw new Error(`Could not close browser tab ${id}`);
        }),
        ...orphanedIds.map((id) => api.close(id)),
      ],
    );
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  isCurrentOwner(id: string, owner: object): boolean {
    const entry = this.entries.get(id);
    return entry?.intent.kind === 'visible' && entry.intent.owner === owner;
  }

  private async reconcile(id: string, entry: Entry): Promise<void> {
    for (;;) {
      if (entry.native === 'open' && entry.closeEpoch > entry.sessionCloseEpoch) {
        await entry.api.close(id);
        entry.native = 'absent';
        entry.nativeVisible = false;
        entry.nativeAddress = null;
        entry.nativeBounds = null;
        continue;
      }

      const intent = entry.intent;
      if (intent.kind === 'closed') {
        if (entry.native === 'open') {
          await entry.api.close(id);
          entry.native = 'absent';
          entry.nativeVisible = false;
          entry.nativeAddress = null;
          entry.nativeBounds = null;
          continue;
        }
        return;
      }
      if (intent.kind === 'hidden') {
        if (entry.native === 'open' && entry.nativeVisible) {
          await entry.api.hide(id);
          entry.nativeVisible = false;
          entry.nativeBounds = null;
          continue;
        }
        return;
      }

      if (entry.native === 'absent') {
        const address = entry.targetAddress;
        if (!address) return;
        const sessionCloseEpoch = entry.closeEpoch;
        const targetRevision = entry.targetRevision;
        const addressRevision = entry.addressRevision;
        entry.native = 'opening';
        try {
          const opened = await entry.api.open(id, address, intent.bounds);
          entry.native = 'open';
          entry.sessionCloseEpoch = sessionCloseEpoch;
          if (entry.addressRevision === addressRevision) entry.nativeAddress = opened.url;
          if (entry.targetRevision === targetRevision && entry.targetAddress === address)
            entry.targetAddress = null;
          if (entry.closeEpoch === sessionCloseEpoch && entry.intent.kind !== 'closed') {
            updateBrowserTabState(id, {
              address: entry.nativeAddress ?? opened.url,
              error: null,
            });
          }
        } catch (error) {
          entry.native = 'absent';
          entry.nativeVisible = false;
          entry.nativeAddress = null;
          entry.nativeBounds = null;
          throw error;
        }
        continue;
      }

      if (entry.targetAddress !== null) {
        const address = entry.targetAddress;
        const targetRevision = entry.targetRevision;
        const addressRevision = entry.addressRevision;
        if (address === entry.nativeAddress) {
          if (entry.targetRevision === targetRevision) entry.targetAddress = null;
        } else {
          const navigated = await entry.api.navigate(id, address);
          if (entry.targetRevision === targetRevision && entry.targetAddress === address) {
            if (entry.addressRevision === addressRevision) entry.nativeAddress = navigated.url;
            entry.targetAddress = null;
            updateBrowserTabState(id, {
              address: entry.nativeAddress ?? navigated.url,
              title: null,
              error: null,
            });
          }
          continue;
        }
      }

      const current = entry.intent;
      if (current.kind !== 'visible') continue;
      if (!validBounds(current.bounds)) {
        if (entry.nativeVisible) {
          await entry.api.hide(id);
          entry.nativeVisible = false;
          entry.nativeBounds = null;
          continue;
        }
        return;
      }
      if (!entry.nativeVisible || !sameBounds(entry.nativeBounds, current.bounds)) {
        await entry.api.show(id, current.bounds);
        entry.nativeVisible = true;
        entry.nativeBounds = { ...current.bounds };
        continue;
      }
      return;
    }
  }
}

export const browserTabLifecycle = new BrowserTabLifecycle();
