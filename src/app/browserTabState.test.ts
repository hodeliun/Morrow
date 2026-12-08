import { afterEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'morrow.browser-tabs.v1';
const validId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1';
const otherValidId = '0f6e37d9-8a5b-4f32-9b1e-74f53735c1a2';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  readonly length = 0;

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('browser tab session state', () => {
  it('restores only safe addresses as suspended metadata and prunes removed tab IDs', async () => {
    const saved = new MemoryStorage();
    saved.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tabs: {
          [validId]: 'http://fixture.test/restored',
          malformed: 'http://fixture.test/malformed',
          [otherValidId]: 'file:///private/notes.txt',
        },
      }),
    );
    vi.stubGlobal('localStorage', saved);

    const browserState = await import('./browserTabState');
    expect(browserState.getBrowserTabState(validId)).toEqual({
      address: 'http://fixture.test/restored',
      title: null,
      error: null,
      restriction: null,
      suspended: true,
    });
    expect(browserState.getBrowserTabState(otherValidId).address).toBe('');

    browserState.pruneBrowserTabStates(new Set([validId]));
    expect(JSON.parse(saved.getItem(STORAGE_KEY)!)).toEqual({
      version: 1,
      tabs: { [validId]: 'http://fixture.test/restored' },
    });
  });

  it('persists submitted addresses without titles, then removes them on close or vault switch', async () => {
    const saved = new MemoryStorage();
    vi.stubGlobal('localStorage', saved);
    const browserState = await import('./browserTabState');

    browserState.updateBrowserTabState(validId, {
      address: 'http://fixture.test/page?fixture=1',
      title: 'Synthetic page',
      error: null,
    });
    expect(JSON.parse(saved.getItem(STORAGE_KEY)!)).toEqual({
      version: 1,
      tabs: { [validId]: 'http://fixture.test/page?fixture=1' },
    });

    vi.resetModules();
    const restored = await import('./browserTabState');
    expect(restored.getBrowserTabState(validId)).toMatchObject({
      address: 'http://fixture.test/page?fixture=1',
      title: null,
      suspended: true,
    });

    restored.forgetBrowserTabState(validId);
    expect(saved.getItem(STORAGE_KEY)).toBeNull();
    restored.updateBrowserTabState(validId, { address: 'http://fixture.test/again' });
    restored.clearBrowserTabStates();
    expect(saved.getItem(STORAGE_KEY)).toBeNull();
  });

  it('suspends addresses before a vault transition without erasing the resumable state', async () => {
    const saved = new MemoryStorage();
    vi.stubGlobal('localStorage', saved);
    const browserState = await import('./browserTabState');

    browserState.updateBrowserTabState(validId, { address: 'http://fixture.test/paused' });
    browserState.suspendBrowserTabStates();

    expect(browserState.getBrowserTabState(validId)).toMatchObject({
      address: 'http://fixture.test/paused',
      suspended: true,
    });
    expect(browserState.browserTabStateIds()).toEqual([validId]);
    expect(JSON.parse(saved.getItem(STORAGE_KEY)!)).toEqual({
      version: 1,
      tabs: { [validId]: 'http://fixture.test/paused' },
    });
  });

  it('preserves suspension across native address patches until explicit activation', async () => {
    const saved = new MemoryStorage();
    vi.stubGlobal('localStorage', saved);
    const browserState = await import('./browserTabState');

    browserState.updateBrowserTabState(validId, {
      address: 'http://fixture.test/saved',
      suspended: true,
    });
    browserState.updateBrowserTabState(validId, { address: 'http://fixture.test/late-redirect' });
    browserState.updateBrowserTabState(validId, { title: 'Late native event' });

    expect(browserState.getBrowserTabState(validId)).toMatchObject({
      address: 'http://fixture.test/late-redirect',
      title: 'Late native event',
      suspended: true,
    });

    browserState.updateBrowserTabState(validId, {
      address: 'http://fixture.test/explicit-resume',
      suspended: false,
    });
    expect(browserState.getBrowserTabState(validId).suspended).toBe(false);
  });

  it('ignores a damaged browser session record instead of blocking startup', async () => {
    const saved = new MemoryStorage();
    saved.setItem(STORAGE_KEY, '{not-json');
    vi.stubGlobal('localStorage', saved);

    const browserState = await import('./browserTabState');
    expect(browserState.getBrowserTabState(validId).address).toBe('');
  });
});
