import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'morrow.tabs';

class MemoryStorage {
  readonly values = new Map<string, string>();
  readonly getItem = vi.fn((key: string) => this.values.get(key) ?? null);
  readonly setItem = vi.fn((key: string, value: string) => this.values.set(key, value));
  readonly removeItem = vi.fn((key: string) => this.values.delete(key));
  readonly clear = vi.fn(() => this.values.clear());
}

let storage: MemoryStorage;
let hashValue: string;
let eventTarget: EventTarget;
let dispatchHashChangesOnAssignment: boolean;
let replacedUrls: string[];

function setHash(value: string, dispatch = true): void {
  const next = value.startsWith('#') ? value : '';
  if (next === hashValue) return;
  hashValue = next;
  if (dispatch) eventTarget.dispatchEvent(new Event('hashchange'));
}

function setupBrowser(hash = ''): void {
  storage = new MemoryStorage();
  hashValue = hash;
  dispatchHashChangesOnAssignment = true;
  replacedUrls = [];
  eventTarget = new EventTarget();
  const location = {} as Location;
  Object.defineProperty(location, 'hash', {
    get: () => hashValue,
    set: (value: string) => setHash(value, dispatchHashChangesOnAssignment),
    configurable: true,
  });
  const windowLike = {
    location,
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
  } as unknown as Window;
  vi.stubGlobal('window', windowLike);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('history', {
    replaceState: (_state: unknown, _unused: string, url: string) => {
      replacedUrls.push(url);
      const hashIndex = url.indexOf('#');
      setHash(hashIndex >= 0 ? url.slice(hashIndex) : '', false);
    },
  });
  vi.stubGlobal(
    'HashChangeEvent',
    class extends Event {
      constructor(type: string) {
        super(type);
      }
    },
  );
}

function legacyFixture() {
  return {
    tabs: [
      {
        id: 'tab-one',
        hash: '#/page/pane-test-alpha',
        back: ['#/page/alpha-before'],
        forward: ['#/page/alpha-after'],
        side: {
          hash: '#/page/pane-test-beta',
          back: ['#/page/beta-before'],
          forward: ['#/page/beta-after'],
        },
      },
      { id: 'tab-two', hash: '#/page/other', back: [], forward: [], side: null },
    ],
    active: 'tab-one',
    pane: 'side',
    closed: ['#/page/closed'],
  };
}

function currentFixture(): string {
  return JSON.stringify({
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'saved-layout',
      root: {
        kind: 'split',
        id: 'saved-split',
        axis: 'columns',
        ratio: 0.5,
        first: { kind: 'leaf', id: 'first', tabId: 'legacy-one' },
        second: { kind: 'leaf', id: 'second', tabId: 'legacy-one:side' },
      },
      focusedPaneId: 'second',
    },
    tabs: [
      {
        id: 'legacy-one',
        groupId: 'legacy-one',
        target: '#/page/pane-test-alpha',
        back: ['#/page/alpha-before'],
        forward: ['#/page/alpha-after'],
      },
      {
        id: 'legacy-one:side',
        groupId: 'legacy-one',
        target: '#/page/pane-test-beta',
        back: ['#/page/beta-before'],
        forward: ['#/page/beta-after'],
      },
    ],
    closed: ['#/page/closed'],
  });
}

function fourPaneFixture(): string {
  return JSON.stringify({
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'four-layout',
      root: {
        kind: 'split',
        id: 'root',
        axis: 'columns',
        ratio: 0.5,
        first: {
          kind: 'split',
          id: 'left',
          axis: 'rows',
          ratio: 0.5,
          first: { kind: 'leaf', id: 'one', tabId: 'group-one' },
          second: { kind: 'leaf', id: 'two', tabId: 'group-one:side' },
        },
        second: {
          kind: 'split',
          id: 'right',
          axis: 'rows',
          ratio: 0.5,
          first: { kind: 'leaf', id: 'three', tabId: 'group-two' },
          second: { kind: 'leaf', id: 'four', tabId: 'group-two:side' },
        },
      },
      focusedPaneId: 'four',
    },
    tabs: [
      ...['group-one', 'group-one:side', 'group-two', 'group-two:side'].map((id) => ({
        id,
        groupId: id.replace(/:side$/, ''),
        target: `#/page/${id}`,
        back: [],
        forward: [],
      })),
    ],
    closed: [],
  });
}

function ambiguousTwoPaneFixture(): string {
  const snapshot = JSON.parse(currentFixture()) as {
    paneLayout: { root: { second: { tabId: string } } };
    tabs: Array<{ id: string; groupId: string }>;
  };
  snapshot.paneLayout.root.second.tabId = 'legacy-two';
  snapshot.tabs[1]!.id = 'legacy-two';
  snapshot.tabs[1]!.groupId = 'legacy-two';
  return JSON.stringify(snapshot);
}

async function loadTabs() {
  vi.resetModules();
  return import('./tabs');
}

beforeEach(() => {
  vi.resetModules();
  setupBrowser();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saved two-pane session restore', () => {
  it('restores v0 main hash, side route, histories, focus and closed tabs without startup writes', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    const state = tabs.getTabs();
    expect(state).toMatchObject({
      active: 'tab-one',
      pane: 'side',
      closed: ['#/page/closed'],
    });
    expect(state.tabs[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: {
        hash: '#/page/pane-test-beta',
        back: ['#/page/beta-before'],
        forward: ['#/page/beta-after'],
      },
    });

    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    stop();
  });

  it('keeps an explicit main deep link over the stored side focus without rewriting startup state', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/page/deep-link');
    const tabs = await loadTabs();

    const state = tabs.getTabs();
    expect(state.pane).toBe('side');
    expect(state.tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });
    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/deep-link');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    tabs.showInSide('#/page/beta-next');
    const saved = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(saved.tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/beta-next', back: ['#/page/beta-before', '#/page/pane-test-beta'] },
    });
    stop();
  });

  it('keeps v0 storage in v0 format when a user changes a side route', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    const tabs = await loadTabs();

    tabs.showInSide('#/page/beta-next');

    const written = JSON.parse(storage.values.get(KEY)!) as Record<string, unknown>;
    expect(written).not.toHaveProperty('schemaVersion');
    expect(written).toMatchObject({ active: 'tab-one', pane: 'side' });
    expect((written.tabs as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      side: { hash: '#/page/beta-next' },
    });

    const writesBeforeReload = storage.setItem.mock.calls.length;
    const reloaded = await loadTabs();
    expect(reloaded.getTabs()).toMatchObject({ active: 'tab-one', pane: 'side' });
    expect(reloaded.getTabs().tabs[0]).toMatchObject({
      id: 'tab-one',
      hash: '#/page/pane-test-alpha',
      side: { hash: '#/page/beta-next', back: ['#/page/beta-before', '#/page/pane-test-beta'] },
    });
    reloaded.startTabs();
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(storage.setItem).toHaveBeenCalledTimes(writesBeforeReload);
  });

  it('restores and writes a representable v2 main/side pair without changing its IDs or schema', async () => {
    const raw = currentFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/pane-test-alpha');
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({
      active: 'legacy-one',
      pane: 'side',
      tabs: [
        {
          id: 'legacy-one',
          hash: '#/page/pane-test-alpha',
          back: ['#/page/alpha-before'],
          side: {
            hash: '#/page/pane-test-beta',
            back: ['#/page/beta-before'],
          },
        },
      ],
    });
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-next');

    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const written = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(written.kind).toBe('current');
    if (written.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(written.snapshot.layout).toMatchObject({
      id: 'saved-layout',
      focusedPaneId: 'second',
      root: {
        kind: 'split',
        id: 'saved-split',
        axis: 'columns',
        ratio: 0.5,
        first: { id: 'first', tabId: 'legacy-one' },
        second: { id: 'second', tabId: 'legacy-one:side' },
      },
    });
    expect(written.snapshot.layout.tabs.map((tab) => tab.id)).toEqual(['legacy-one', 'legacy-one:side']);
    expect(written.snapshot.layout.tabs[1]).toMatchObject({
      target: '#/page/beta-next',
      back: ['#/page/beta-before', '#/page/pane-test-beta'],
    });
  });

  it('keeps a v2 side focus while an explicit deep link replaces only the main route in memory', async () => {
    const raw = currentFixture();
    storage.values.set(KEY, raw);
    setHash('#/page/deep-link');
    const tabs = await loadTabs();

    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });
    const stop = tabs.startTabs();
    expect(window.location.hash).toBe('#/page/deep-link');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.values.get(KEY)).toBe(raw);
    tabs.showInSide('#/page/beta-next');
    const { readPaneTabsSnapshot } = await import('./paneLayoutStorage');
    const written = readPaneTabsSnapshot(storage.values.get(KEY)!);
    expect(written.kind).toBe('current');
    if (written.kind !== 'current') throw new Error('Expected a v2 snapshot');
    expect(written.snapshot.layout.tabs.find((tab) => tab.id === 'legacy-one')).toMatchObject({
      target: '#/page/deep-link',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
    });
    stop();
  });

  it('cleans launch find and anchor once in memory while preserving the saved pane and histories', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/page/pane-test-alpha?find=Block+10&anchor=Synthetic+beta');
    const tabs = await loadTabs();

    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(true);
    expect(window.location.hash).toBe('#/page/pane-test-alpha');
    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'] },
    });

    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'anchor')).toBe(true);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(tabs.getTabs().pane).toBe('side');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-next');
    const persisted = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(persisted.tabs[0]).toMatchObject({
      hash: '#/page/pane-test-alpha',
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
    });
  });

  it('does not treat a later find route as startup cleanup', async () => {
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash('#/page/pane-test-alpha');
    const tabs = await loadTabs();
    tabs.startTabs();

    tabs.showInMain('#/page/pane-test-alpha?find=Later');
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(window.location.hash).toBe('#/page/pane-test-alpha?find=Later');
    expect(storage.setItem).toHaveBeenCalled();
  });

  it('revokes a launch-position cleanup after leaving and returning to its original route', async () => {
    const source = '#/page/pane-test-alpha?find=Block+10';
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash(source);
    const tabs = await loadTabs();
    tabs.startTabs();

    tabs.showInMain('#/page/pane-test-beta');
    tabs.showInMain(source);

    expect(window.location.hash).toBe(source);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    expect(storage.setItem).toHaveBeenCalled();
  });

  it('revokes launch cleanup synchronously when A→B→A happens before hashchange delivery', async () => {
    const source = '#/page/pane-test-alpha?find=Block+10';
    storage.values.set(KEY, JSON.stringify(legacyFixture()));
    setHash(source);
    const tabs = await loadTabs();
    tabs.startTabs();
    dispatchHashChangesOnAssignment = false;

    tabs.showInMain('#/page/pane-test-beta');
    tabs.showInMain(source);
    dispatchHashChangesOnAssignment = true;

    expect(window.location.hash).toBe(source);
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
    window.dispatchEvent(new Event('hashchange'));
    expect(tabs.consumeStartupLaunchPosition('main', 'pane-test-alpha', 'find')).toBe(false);
  });

  it.each([
    ['home', '#/'],
    ['today', '#/page/today'],
  ])('applies the neutral-URL %s start route in main without consuming saved history', async (_name, route) => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    setHash('#/');
    const tabs = await loadTabs();
    const stop = tabs.startTabs({ restoreMainHash: false });

    expect(tabs.runStartupNavigation(() => tabs.showInMain(route, true))).toBe(true);
    expect(window.location.hash).toBe(route);
    expect(tabs.getTabs().pane).toBe('side');
    expect(tabs.getTabs().tabs[0]).toMatchObject({
      hash: route,
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/pane-test-beta', back: ['#/page/beta-before'], forward: ['#/page/beta-after'] },
    });
    expect(storage.setItem).not.toHaveBeenCalled();

    tabs.showInSide('#/page/beta-after-startup');
    const saved = JSON.parse(storage.values.get(KEY)!) as { tabs: Array<Record<string, unknown>> };
    expect(saved.tabs[0]).toMatchObject({
      hash: route,
      back: ['#/page/alpha-before'],
      forward: ['#/page/alpha-after'],
      side: { hash: '#/page/beta-after-startup' },
    });
    stop();
  });

  it('cancels a pending startup route after a user interaction', async () => {
    const raw = JSON.stringify(legacyFixture());
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();
    const stop = tabs.startTabs({ restoreMainHash: false });
    window.dispatchEvent(new Event('pointerdown'));

    let applied = false;
    expect(tabs.runStartupNavigation(() => (applied = true))).toBe(false);
    expect(applied).toBe(false);
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
    stop();
  });

  it.each([
    ['main target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.hash = invalid)],
    ['main back', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.back[0] = invalid)],
    ['main forward', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.forward[0] = invalid)],
    ['side target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.tabs[0]!.side!.hash = invalid)],
    ['closed target', (snapshot: ReturnType<typeof legacyFixture>, invalid: string) => (snapshot.closed[0] = invalid)],
  ])('protects v0 storage with an invalid %s instead of restoring or rewriting it', async (_name, mutate) => {
    const snapshot = legacyFixture();
    mutate(snapshot, '#/page/%ZZ');
    const raw = JSON.stringify(snapshot);
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'unsupported-route' });
    const stop = tabs.startTabs({ restoreMainHash: true });
    tabs.openTab('#/page/progress');
    expect(replacedUrls).not.toContain('#/page/%ZZ');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
    stop();
  });

  it('protects a structurally valid v2 snapshot when a closed route cannot be decoded', async () => {
    const snapshot = JSON.parse(currentFixture()) as { closed: string[] };
    snapshot.closed[0] = '#/page/%ZZ';
    const raw = JSON.stringify(snapshot);
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs()).toMatchObject({ persistenceMode: 'temporary', persistenceIssue: 'unsupported-route' });
    tabs.openTab('#/agent/session%20id');
    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('accepts official local routes including agent deep links', async () => {
    const tabs = await loadTabs();
    for (const route of ['#/page/a%20b', '#/tags/one/two', '#/search?q=hello', '#/agent/session%20id'])
      tabs.openTab(route);

    expect(tabs.getTabs().tabs.map((tab) => tab.hash)).toEqual([
      '#/',
      '#/page/a%20b',
      '#/tags/one/two',
      '#/search?q=hello',
      '#/agent/session%20id',
    ]);
  });

  it.each([
    ['four panes', fourPaneFixture()],
    ['ambiguous panes', ambiguousTwoPaneFixture()],
    ['future schema', '{"schemaVersion":3,"tabs":[]}'],
    ['invalid schema', '{"schemaVersion":2,"paneLayout":{"version":1},"tabs":[],"closed":[]}'],
    ['malformed data', '{not-json'],
  ])('keeps %s navigable in a temporary session without overwriting its bytes', async (_name, raw) => {
    storage.values.set(KEY, raw);
    const tabs = await loadTabs();

    expect(tabs.getTabs().persistenceIssue).toBeTruthy();
    expect(storage.setItem).not.toHaveBeenCalled();
    tabs.openTab('#/page/progress');
    tabs.closeSide();

    expect(storage.values.get(KEY)).toBe(raw);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
