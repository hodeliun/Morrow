// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import type { PageId } from '../../core/model';
import { PageView } from './PageView';
import { rememberPlace, setReadingVaultScope } from '../readingPlace';
import { PaneContext, closeSide, openSide, openTab, readingPlaceIdentityForPane } from '../tabs';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';

const PAGE_ID = 'reading-place-focus-test' as PageId;
const PAGE_PATH = 'Reading Place.md';
const PAGE_HASH = `#/page/${PAGE_ID}`;
let seq = 0;
const cleanups: Array<() => void> = [];

function readingPanes() {
  return createElement(
    'div',
    null,
    createElement(
      'section',
      { className: 'pane', 'data-pane': 'main' },
      createElement(
        PaneContext.Provider,
        { value: 'main' },
        createElement(PageView, { key: 'main', id: PAGE_ID, find: null, anchor: null }),
      ),
    ),
    createElement(
      'section',
      { className: 'pane', 'data-pane': 'side' },
      createElement(
        PaneContext.Provider,
        { value: 'side' },
        createElement(PageView, { key: 'side', id: PAGE_ID, find: null, anchor: null }),
      ),
    ),
  );
}

async function waitForEditors(container: HTMLElement): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (container.querySelectorAll('.ProseMirror').length >= 2) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  throw new Error('Expected both editors to mount.');
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  closeSide();
});

describe('PageView reading place focus', () => {
  it('restores both panes while startup focus moves to the active pane', async () => {
    window.location.hash = PAGE_HASH;
    const vaultPath = '/vault/reading-place-startup';
    const vault = new MemoryVault({
      [PAGE_PATH]: '# Reading Place\n\nA paragraph to select.\n\nA second paragraph.',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { [PAGE_PATH]: { id: PAGE_ID, created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => `reading-place-focus-${++seq}`), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setReadingVaultScope(vaultPath, session, [PAGE_ID]);
    openTab(PAGE_HASH);
    const mainIdentity = readingPlaceIdentityForPane('main');
    if (!mainIdentity) throw new Error('The primary tab has no reading identity.');
    openSide(PAGE_HASH);
    const sideIdentity = readingPlaceIdentityForPane('side');
    if (!sideIdentity) throw new Error('The split side has no reading identity.');
    const context = (identity: typeof mainIdentity) => ({
      side: identity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    rememberPlace(PAGE_ID, { scroll: 500, from: 4, to: 4 }, context(mainIdentity));
    rememberPlace(PAGE_ID, { scroll: 150, from: 10, to: 10 }, context(sideIdentity));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });
    await act(async () => root.render(readingPanes()));
    await waitForEditors(container);
    const [mainScroller, sideScroller] = [...container.querySelectorAll<HTMLElement>('.page-scroll')];
    if (!mainScroller || !sideScroller) throw new Error('Expected both page scrollers to mount.');
    for (const scroller of [mainScroller, sideScroller]) {
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    }
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    const mainEditor = mainScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    const sideEditor = sideScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    expect(mainScroller.scrollTop).toBe(500);
    expect(sideScroller.scrollTop).toBe(150);
    expect(mainEditor?.editor.state.selection.from).toBe(4);
    expect(sideEditor?.editor.state.selection.from).toBe(10);
    expect(document.activeElement).toBe(sideEditor);

    if (!sideEditor) throw new Error('Expected the startup focus to land in the side editor.');
    await act(async () => {
      sideEditor.blur();
      expect(document.activeElement).toBe(document.body);
      sideScroller.scrollTop = 60;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(sideScroller.scrollTop).toBe(60);
    expect(mainScroller.scrollTop).toBe(500);
  });
});
