// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { useGlobalShortcuts } from '../globalShortcuts';
import { setPreferences } from '../platform/preferences';
import { routeHash } from '../router';
import { getUi, setUi, useUi } from '../ui';
import { setSession } from '../workspace';
import { CommandPalette } from './CommandPalette';

let nextId = 0;

function shortcut(key: string): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    key,
  });
}

function snapshot(alpha: string, beta: string, mediaHash: string) {
  return {
    schemaVersion: 2,
    paneLayout: {
      version: 1,
      id: 'palette-layout',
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
          first: { kind: 'leaf', id: 'one', tabId: 'tab-alpha' },
          second: { kind: 'leaf', id: 'two', tabId: 'tab-beta' },
        },
        second: {
          kind: 'split',
          id: 'right',
          axis: 'rows',
          ratio: 0.5,
          first: { kind: 'leaf', id: 'three', tabId: 'tab-media' },
          second: { kind: 'leaf', id: 'four', tabId: null },
        },
      },
      focusedPaneId: 'one',
    },
    tabs: [
      { id: 'tab-alpha', groupId: 'tab-alpha', target: routeHash({ name: 'page', id: alpha, find: null }), back: [], forward: [] },
      { id: 'tab-beta', groupId: 'tab-beta', target: routeHash({ name: 'page', id: beta, find: null }), back: [], forward: [] },
      { id: 'tab-media', groupId: 'tab-media', target: mediaHash, back: [], forward: [] },
    ],
    closed: [],
  };
}

function PaletteHarness() {
  const ui = useUi();
  useGlobalShortcuts();
  return ui.palette ? createElement(CommandPalette) : null;
}

describe('global command palette', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let session: WorkspaceSession | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    await session?.close();
    session = null;
    setUi({ palette: false, paletteForSide: false, paletteTargetPane: null, dialog: null, confirm: null });
    vi.restoreAllMocks();
  });

  it('opens with Ctrl+K and Ctrl+P, renders result icons, and searches real root and nested paths', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: () => undefined,
    });
    window.localStorage.clear();
    setPreferences({ locale: 'en', onboarded: true, startPage: 'home' });
    const opened = await WorkspaceSession.open(
      new VaultRepository(
        new MemoryVault({
          'Alpha source.md': '---\ntitle: Alpha title\n---\n# Heading\n',
          'Folder/Beta source.md': '---\ntitle: Beta title\n---\n# Heading\n',
        }),
        () => `command-palette-test-${++nextId}`,
      ),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);
    const idAt = (path: string) =>
      Object.keys(session!.getState().pages).find((id) => session!.pathOf(id) === path) ??
      (() => { throw new Error(`Missing fixture page: ${path}`); })();
    const alpha = idAt('Alpha source.md');
    const beta = idAt('Folder/Beta source.md');
    const mediaPath = 'Audio/Voice Session.mp3';
    const mediaHash = routeHash({ name: 'media', path: mediaPath, vaultId: 'media-vault-a' });
    window.localStorage.setItem(
      'morrow.tabs',
      JSON.stringify(snapshot(alpha, beta, mediaHash)),
    );
    window.location.hash = routeHash({ name: 'page', id: alpha, find: null });
    setUi({ palette: false, paletteForSide: false, paletteTargetPane: null, dialog: null, confirm: null });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(PaletteHarness)));

    const openBy = async (key: string) => {
      await act(async () => window.dispatchEvent(shortcut(key)));
      expect(getUi().palette).toBe(true);
      const palette = container!.querySelector<HTMLElement>('.palette');
      expect(palette).not.toBeNull();
      expect(palette!.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
      expect(palette!.querySelector('.palette-item-icon svg')).not.toBeNull();
    };
    const closeByEscape = async () => {
      const input = container!.querySelector<HTMLInputElement>('.palette-input')!;
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      expect(getUi().palette).toBe(false);
    };

    await openBy('k');
    await closeByEscape();
    await openBy('p');
    await closeByEscape();

    await act(async () => {
      setUi({ palette: true, paletteTargetPane: 'four' });
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('.palette-input')!;
    const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const [query, expectedTitle, expectedPath] of [
      ['Alpha source.md', 'Alpha title', 'Alpha source.md'],
      ['Beta source.md', 'Beta title', 'Folder/Beta source.md'],
      [mediaPath, 'Voice Session.mp3', mediaPath],
    ] as const) {
      inputValue.call(input, query);
      await act(async () => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const results = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      expect(results).toHaveLength(1);
      expect(results[0]!.textContent).toContain(expectedTitle);
      expect(results[0]!.textContent).toContain(expectedPath);
    }
  });
});
