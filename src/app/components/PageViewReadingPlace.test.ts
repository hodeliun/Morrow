// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import type { PageId } from '../../core/model';
import { PageView } from './PageView';
import { opensAtPlace } from '../editor/PageEditor';
import { flushPlaces, readingPlace, rememberPlace, setReadingVaultScope } from '../readingPlace';
import {
  PaneContext,
  closeSide,
  closeTab,
  openSide,
  openTab,
  readingPlaceIdentityForPane,
  routeHashForPane,
  setActivePane,
  showInMain,
  targetPane,
} from '../tabs';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';

const STORE_KEY = 'morrow.readingPlaces.v2';
const PAGE_ID = 'reading-place-test' as PageId;
const BETA_PAGE_ID = 'reading-place-test-beta' as PageId;
const PAGE_PATH = 'Reading Place.md';
const BETA_PAGE_PATH = 'Beta.md';
const PAGE_HASH = `#/page/${PAGE_ID}`;
const BETA_PAGE_HASH = `#/page/${BETA_PAGE_ID}`;

let seq = 0;
const newId = () => `reading-place-ui-${++seq}`;
const cleanups: Array<() => void> = [];

function readingPanes(
  mainKey = 'main',
  mainId = PAGE_ID,
  sideId = PAGE_ID,
  mainFind: string | null = null,
  mainAnchor: string | null = null,
) {
  return createElement(
    'div',
    null,
    createElement(
      'section',
      { className: 'pane', 'data-pane': 'main' },
      createElement(
        PaneContext.Provider,
        { value: 'main' },
        createElement(PageView, { key: mainKey, id: mainId, find: mainFind, anchor: mainAnchor }),
      ),
    ),
    createElement(
      'section',
      { className: 'pane', 'data-pane': 'side' },
      createElement(
        PaneContext.Provider,
        { value: 'side' },
        createElement(PageView, { key: 'side', id: sideId, find: null, anchor: null }),
      ),
    ),
  );
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  closeSide();
  flushPlaces();
  window.localStorage.clear();
});

function trustedWheel(deltaY: number, timeStamp?: number): WheelEvent {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY });
  // happy-dom cannot create browser-trusted input; the browser harness covers the physical wheel path.
  Object.defineProperty(event, 'isTrusted', { configurable: true, value: true });
  if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { configurable: true, value: timeStamp });
  return event;
}

function scrollAt(scroller: HTMLElement, position: number, timeStamp: number): void {
  scroller.scrollTop = position;
  const event = new Event('scroll');
  Object.defineProperty(event, 'timeStamp', { configurable: true, value: timeStamp });
  scroller.dispatchEvent(event);
}

function trustedKey(key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key });
  Object.defineProperty(event, 'isTrusted', { configurable: true, value: true });
  return event;
}

async function waitForEditors(container: HTMLElement, count: number): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (container.querySelectorAll('.ProseMirror').length >= count) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  throw new Error(`Expected ${count} editors to mount.`);
}

async function waitForCaptureFrames(): Promise<void> {
  for (let frame = 0; frame < 3; frame++)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function mountMainCapturePage() {
  window.location.hash = PAGE_HASH;
  showInMain(PAGE_HASH, true);
  const vault = new MemoryVault({
    [PAGE_PATH]: '# Reading Place\n\nA paragraph to select.',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: { [PAGE_PATH]: { id: PAGE_ID, created: 1, order: 0 } },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  const location = `/vault/${newId()}`;
  setReadingVaultScope(location, session, [PAGE_ID]);

  const identity = readingPlaceIdentityForPane('main');
  if (!identity) throw new Error('The primary tab has no reading identity.');
  const context = {
    side: identity.side,
    instance: {
      sessionGeneration: getWorkspaceSessionGeneration(),
      instanceId: identity.instanceId,
      paneId: identity.paneId,
    },
  };

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    void session.close();
  });
  await act(async () => {
    root.render(
      createElement(
        'section',
        { className: 'pane', 'data-pane': 'main' },
        createElement(
          PaneContext.Provider,
          { value: 'main' },
          createElement(PageView, { key: 'main', id: PAGE_ID, find: null, anchor: null }),
        ),
      ),
    );
  });
  await waitForEditors(container, 1);
  const scroller = container.querySelector<HTMLElement>('.page-scroll');
  if (!scroller) throw new Error('Expected the main page scroller to mount.');
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
  return { scroller, context, location };
}

describe('PageView reading place capture', () => {
  it('saves only current, uncanceled gestures for the matching pane instance', async () => {
    window.location.hash = PAGE_HASH;
    window.localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        version: 2,
        entries: [[JSON.stringify(['/vault/reading-place-test', PAGE_ID]), { scroll: 35, from: 2, to: 2 }]],
      }),
    );
    const vault = new MemoryVault({
      [PAGE_PATH]: '# Reading Place\n\nA paragraph to select.\n\nA second paragraph.',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { [PAGE_PATH]: { id: PAGE_ID, created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setReadingVaultScope('/vault/reading-place-test', session, [PAGE_ID]);

    const main = readingPlaceIdentityForPane('main');
    if (!main) throw new Error('The primary tab has no reading identity.');
    openSide(PAGE_HASH);
    const side = readingPlaceIdentityForPane('side');
    if (!side) throw new Error('The split side has no reading identity.');
    const context = (identity: typeof main) => ({
      side: identity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    });
    const mainContext = context(main);
    const sideContext = context(side);
    expect(main.instanceId).not.toBe(side.instanceId);
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(35);
    expect(readingPlace(PAGE_ID, sideContext)).toBeNull();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });
    await act(async () => {
      root.render(readingPanes());
    });
    await waitForEditors(container, 2);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null').entries).toEqual([
      [JSON.stringify(['/vault/reading-place-test', PAGE_ID]), { scroll: 35, from: 2, to: 2 }],
    ]);

    const [mainScroller, sideScroller] = [...container.querySelectorAll<HTMLElement>('.page-scroll')];
    if (!mainScroller || !sideScroller) throw new Error('Expected both page scrollers to mount.');
    for (const scroller of [mainScroller, sideScroller]) {
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    }

    await act(async () => {
      mainScroller.scrollTop = 77;
      mainScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(35);

    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      mainScroller.scrollTop = 125;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    // WebKitGTK can emit more scroll frames for the same wheel after the first frame.
    await act(async () => {
      mainScroller.scrollTop = 160;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(160);
    expect(readingPlace(PAGE_ID, sideContext)).toBeNull();
    flushPlaces();
    expect(JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null').entries).toEqual([
      [JSON.stringify(['/vault/reading-place-test', PAGE_ID]), { scroll: 160, from: 2, to: 2 }],
    ]);

    // An opposite-direction frame breaks continuity; later script scrolls cannot reuse the wheel.
    await act(async () => {
      mainScroller.scrollTop = 150;
      mainScroller.dispatchEvent(new Event('scroll'));
      mainScroller.scrollTop = 170;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(160);

    // The quiet window is short even when the original 250 ms first-frame deadline has not elapsed.
    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      mainScroller.scrollTop = 190;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(190);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 140)));
    await act(async () => {
      mainScroller.scrollTop = 210;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(190);

    // Start a new, opposite-direction gesture so the remaining guards keep their original baseline.
    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(-10));
      mainScroller.scrollTop = 125;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    await act(async () => {
      sideScroller.dispatchEvent(trustedWheel(10));
      sideScroller.scrollTop = 215;
      sideScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, sideContext)?.scroll).toBe(215);
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    await act(async () => {
      mainScroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 10 }));
      mainScroller.scrollTop = 160;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    const cancelWheel = (event: WheelEvent) => event.preventDefault();
    document.body.addEventListener('wheel', cancelWheel, { once: true });
    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      mainScroller.scrollTop = 181;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    const nestedScroller = document.createElement('div');
    nestedScroller.style.overflowY = 'auto';
    nestedScroller.style.overscrollBehaviorY = 'contain';
    const nestedContent = document.createElement('div');
    nestedContent.textContent = 'Nested scroll target';
    nestedScroller.append(nestedContent);
    mainScroller.append(nestedScroller);
    Object.defineProperty(nestedScroller, 'scrollHeight', { configurable: true, value: 600 });
    Object.defineProperty(nestedScroller, 'clientHeight', { configurable: true, value: 100 });
    await act(async () => {
      nestedContent.dispatchEvent(trustedWheel(10));
      nestedScroller.scrollTop = 60;
      nestedScroller.dispatchEvent(new Event('scroll'));
      mainScroller.scrollTop = 205;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);
    nestedScroller.remove();

    sideScroller.setAttribute('inert', '');
    await act(async () => {
      sideScroller.dispatchEvent(trustedWheel(10));
      sideScroller.scrollTop = 240;
      sideScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, sideContext)?.scroll).toBe(215);
    sideScroller.removeAttribute('inert');

    const editor = mainScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    if (!editor?.editor) throw new Error('Expected the main editor to be mounted.');
    showInMain(`#/page/${PAGE_ID}?find=needle`, true);
    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      mainScroller.scrollTop = 260;
      mainScroller.dispatchEvent(new Event('scroll'));
      editor.editor.commands.setTextSelection(5);
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)).toMatchObject({ scroll: 125, from: 2, to: 2 });

    showInMain(`#/page/${PAGE_ID}?anchor=section`, true);
    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      mainScroller.scrollTop = 275;
      editor.editor.commands.setTextSelection(6);
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)).toMatchObject({ scroll: 125, from: 2, to: 2 });

    showInMain(PAGE_HASH, true);
    await act(async () => {
      editor.dispatchEvent(trustedKey('Shift'));
      editor.editor.commands.setTextSelection(7);
    });
    expect(readingPlace(PAGE_ID, mainContext)).toMatchObject({ scroll: 125, from: 2, to: 2 });

    await act(async () => {
      mainScroller.dispatchEvent(trustedWheel(10));
      showInMain('#/page/another-page', true);
      mainScroller.scrollTop = 280;
      mainScroller.dispatchEvent(new Event('scroll'));
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, mainContext)?.scroll).toBe(125);

    flushPlaces();
    const saved = JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null') as {
      entries: Array<[string, { scroll: number; from: number; to: number }]>;
    };
    expect(saved.entries).toEqual([
      [JSON.stringify(['/vault/reading-place-test', PAGE_ID]), { scroll: 125, from: 2, to: 2 }],
    ]);
  });

  it('continues from the newest genuine wheel through its final frame', async () => {
    const { scroller, context, location } = await mountMainCapturePage();
    await act(async () => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(trustedWheel(10, 0));
      scrollAt(scroller, 10, 16);
      scroller.dispatchEvent(trustedWheel(10, 100));
      scrollAt(scroller, 12, 90);
      scrollAt(scroller, 20, 110);
      scrollAt(scroller, 30, 220);
      scrollAt(scroller, 40, 260);
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, context)?.scroll).toBe(40);
    flushPlaces();
    expect(JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null').entries).toContainEqual([
      JSON.stringify([location, PAGE_ID]),
      { scroll: 40, from: 0, to: 0 },
    ]);
  });

  it('does not reuse an earlier wheel after a newer wheel is canceled', async () => {
    const { scroller, context } = await mountMainCapturePage();
    await act(async () => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(trustedWheel(10, 0));
      scrollAt(scroller, 10, 16);
      document.body.addEventListener('wheel', (event) => event.preventDefault(), { once: true });
      scroller.dispatchEvent(trustedWheel(10, 30));
      scrollAt(scroller, 50, 46);
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, context)?.scroll).toBe(10);
  });

  it('allows a new wheel first frame after residual motion in the prior direction', async () => {
    const { scroller, context } = await mountMainCapturePage();
    await act(async () => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(trustedWheel(10, 0));
      scrollAt(scroller, 10, 16);
      scroller.dispatchEvent(trustedWheel(-10, 30));
      scrollAt(scroller, 12, 34);
      expect(readingPlace(PAGE_ID, context)?.scroll).toBe(10);
      scrollAt(scroller, 8, 170);
      await waitForCaptureFrames();
    });
    expect(readingPlace(PAGE_ID, context)?.scroll).toBe(8);
  });

  it('stops delayed scroll restoration when the route becomes an explicit anchor', async () => {
    window.location.hash = PAGE_HASH;
    const vaultPath = '/vault/reading-place-async';
    const vault = new MemoryVault({
      [PAGE_PATH]: '# Reading Place\n\nA paragraph to select.\n\n## Section\n\nMore text.',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { [PAGE_PATH]: { id: PAGE_ID, created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setReadingVaultScope(vaultPath, session, [PAGE_ID]);
    openTab(PAGE_HASH);
    const identity = readingPlaceIdentityForPane('main');
    if (!identity) throw new Error('The primary tab has no reading identity.');
    openSide(PAGE_HASH);
    const sideIdentity = readingPlaceIdentityForPane('side');
    if (!sideIdentity) throw new Error('The split side has no reading identity.');
    const context = {
      side: identity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    };
    const sideContext = {
      side: sideIdentity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: sideIdentity.instanceId,
        paneId: sideIdentity.paneId,
      },
    };
    rememberPlace(PAGE_ID, { scroll: 500, from: 4, to: 4 }, context);
    rememberPlace(PAGE_ID, { scroll: 150, from: 10, to: 10 }, sideContext);
    expect(readingPlace(PAGE_ID, context)?.scroll).toBe(500);
    expect(readingPlace(PAGE_ID, sideContext)?.scroll).toBe(150);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      closeTab(identity.tabId);
      void session.close();
    });
    await act(async () => {
      root.render(
        createElement(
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
        ),
      );
    });
    const [mainScroller, sideScroller] = [...container.querySelectorAll<HTMLElement>('.page-scroll')];
    if (!mainScroller || !sideScroller) throw new Error('Expected both page scrollers to mount.');
    for (const scroller of [mainScroller, sideScroller]) {
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    }
    await waitForEditors(container, 2);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(mainScroller.scrollTop).toBe(500);
    expect(sideScroller.scrollTop).toBe(150);
    const mainEditor = mainScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    const sideEditor = sideScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    expect(mainEditor?.editor.state.selection.from).toBe(4);
    expect(sideEditor?.editor.state.selection.from).toBe(10);

    showInMain(`#/page/${PAGE_ID}?anchor=section`, true);
    mainScroller.scrollTop = 45;
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(mainScroller.scrollTop).toBe(45);
    expect(sideScroller.scrollTop).toBe(150);

    showInMain(PAGE_HASH, true);
    setActivePane('main');
    await act(async () => root.render(readingPanes('main-focus-before-frame')));
    const firstFrameMainScroller = container.querySelector<HTMLElement>('.page-scroll');
    const firstFrameMainEditor = firstFrameMainScroller?.querySelector<HTMLElement>('.ProseMirror');
    const firstFrameSideEditor = container.querySelectorAll<HTMLElement>('.ProseMirror')[1];
    if (!firstFrameMainScroller || !firstFrameMainEditor || !firstFrameSideEditor)
      throw new Error('Expected both editors before the first restore frame.');
    (firstFrameMainEditor as HTMLElement & { editor: Editor }).editor.commands.setTextSelection(2);
    firstFrameSideEditor.focus({ preventScroll: true });
    expect(document.activeElement).toBe(firstFrameSideEditor);
    expect(targetPane()).toBe('main');
    firstFrameMainScroller.scrollTop = 60;
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(firstFrameMainScroller.scrollTop).toBe(60);
    expect((firstFrameMainEditor as HTMLElement & { editor: Editor }).editor.state.selection.from).toBe(2);

    showInMain(PAGE_HASH, true);
    setActivePane('main');
    await act(async () => root.render(readingPanes('main-focus-during-hold')));
    await waitForEditors(container, 2);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const heldMainScroller = container.querySelector<HTMLElement>('.page-scroll');
    const heldMainEditor = heldMainScroller?.querySelector<HTMLElement>('.ProseMirror');
    const heldSideEditor = container.querySelectorAll<HTMLElement>('.ProseMirror')[1];
    if (!heldMainScroller || !heldMainEditor || !heldSideEditor)
      throw new Error('Expected both editors during the restore hold.');
    expect(heldMainScroller.scrollTop).toBe(500);
    heldMainEditor.focus({ preventScroll: true });
    expect(document.activeElement).toBe(heldMainEditor);
    heldMainScroller.scrollTop = 60;
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(heldMainScroller.scrollTop).toBe(60);

    showInMain(PAGE_HASH, true);
    setActivePane('main');
    await act(async () => root.render(readingPanes('main-pane-during-hold')));
    await waitForEditors(container, 2);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const paneHeldMainScroller = container.querySelector<HTMLElement>('.page-scroll');
    if (!paneHeldMainScroller) throw new Error('Expected the main page to reopen.');
    expect(paneHeldMainScroller.scrollTop).toBe(500);
    setActivePane('side');
    paneHeldMainScroller.scrollTop = 60;
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(paneHeldMainScroller.scrollTop).toBe(60);
  });

  it('waits for the primary tab route to catch up after sidebar navigation', async () => {
    window.location.hash = PAGE_HASH;
    const vaultPath = '/vault/reading-place-route-convergence';
    const vault = new MemoryVault({
      [PAGE_PATH]: '# Reading Place\n\nAlpha content.',
      [BETA_PAGE_PATH]: '# Beta\n\nBeta content to restore.',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          [PAGE_PATH]: { id: PAGE_ID, created: 1, order: 0 },
          [BETA_PAGE_PATH]: { id: BETA_PAGE_ID, created: 2, order: 1 },
        },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setReadingVaultScope(vaultPath, session, [PAGE_ID, BETA_PAGE_ID]);
    act(() => openTab(PAGE_HASH));
    const identity = readingPlaceIdentityForPane('main');
    if (!identity) throw new Error('The primary tab has no reading identity.');
    act(() => openSide(PAGE_HASH));
    const context = {
      side: identity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    };
    rememberPlace(BETA_PAGE_ID, { scroll: 540, from: 7, to: 7 }, context);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      closeTab(identity.tabId);
      void session.close();
    });
    await act(async () => root.render(readingPanes('main-alpha', PAGE_ID, PAGE_ID)));
    await waitForEditors(container, 2);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(routeHashForPane('main')).toBe(PAGE_HASH);

    // A real primary hashchange can render PageView for the new route before the tabs listener
    // publishes that route to routeHashForPane. Keep the mismatch across the first RAF.
    window.history.replaceState(null, '', BETA_PAGE_HASH);
    await act(async () => root.render(readingPanes('main-beta-route-lag', BETA_PAGE_ID, PAGE_ID)));
    await waitForEditors(container, 2);
    const mainScroller = container.querySelector<HTMLElement>('[data-pane="main"] .page-scroll');
    if (!mainScroller) throw new Error('Expected the primary page scroller to mount.');
    Object.defineProperty(mainScroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(mainScroller, 'clientHeight', { configurable: true, value: 100 });

    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(routeHashForPane('main')).toBe(PAGE_HASH);
    expect(mainScroller.scrollTop).toBe(0);

    act(() => showInMain(BETA_PAGE_HASH, true));
    expect(routeHashForPane('main')).toBe(BETA_PAGE_HASH);
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(mainScroller.scrollTop).toBe(540);
    const mainEditor = mainScroller.querySelector('.ProseMirror') as (HTMLElement & { editor: Editor }) | null;
    expect(mainEditor?.editor.state.selection.from).toBe(7);

    rememberPlace(PAGE_ID, { scroll: 500, from: 7, to: 7 }, context);
    window.history.replaceState(null, '', PAGE_HASH);
    await act(async () => root.render(readingPanes('main-alpha-focus-lag', PAGE_ID, PAGE_ID)));
    await waitForEditors(container, 2);
    const alphaScroller = container.querySelector<HTMLElement>('[data-pane="main"] .page-scroll');
    const sideEditor = container.querySelector<HTMLElement>('[data-pane="side"] .ProseMirror');
    if (!alphaScroller || !sideEditor) throw new Error('Expected both panes after returning to Alpha.');
    Object.defineProperty(alphaScroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(alphaScroller, 'clientHeight', { configurable: true, value: 100 });
    sideEditor.focus({ preventScroll: true });
    act(() => showInMain(PAGE_HASH, true));
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(routeHashForPane('main')).toBe(PAGE_HASH);
    expect(alphaScroller.scrollTop).toBe(0);
  });

  it.each([
    { kind: 'anchor', query: `${BETA_PAGE_HASH}?anchor=section`, find: null, anchor: 'section' },
    { kind: 'find', query: `${BETA_PAGE_HASH}?find=missing`, find: 'missing', anchor: null },
  ])('stops a pending restore when $kind props are consumed before the route settles', async ({
    query,
    find,
    anchor,
  }) => {
    window.location.hash = BETA_PAGE_HASH;
    const vaultPath = '/vault/reading-place-anchor-during-hold';
    const vault = new MemoryVault({
      [BETA_PAGE_PATH]: '# Beta\n\nFirst paragraph.\n\n## Section\n\nSection content.',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { [BETA_PAGE_PATH]: { id: BETA_PAGE_ID, created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setReadingVaultScope(vaultPath, session, [BETA_PAGE_ID]);
    openTab(BETA_PAGE_HASH);
    const identity = readingPlaceIdentityForPane('main');
    if (!identity) throw new Error('The primary tab has no reading identity.');
    openSide(BETA_PAGE_HASH);
    const context = {
      side: identity.side,
      instance: {
        sessionGeneration: getWorkspaceSessionGeneration(),
        instanceId: identity.instanceId,
        paneId: identity.paneId,
      },
    };
    rememberPlace(BETA_PAGE_ID, { scroll: 540, from: 7, to: 7 }, context);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      closeTab(identity.tabId);
      void session.close();
    });
    await act(async () => root.render(readingPanes('same-beta-page', BETA_PAGE_ID, BETA_PAGE_ID)));
    await waitForEditors(container, 2);
    const mainScroller = container.querySelector<HTMLElement>('[data-pane="main"] .page-scroll');
    if (!mainScroller) throw new Error('Expected the primary page scroller to mount.');
    const mainEditorBefore = mainScroller.querySelector('.ProseMirror') as
      | (HTMLElement & { editor: Editor })
      | null;
    if (!mainEditorBefore?.editor) throw new Error('Expected the primary editor to mount.');
    Object.defineProperty(mainScroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(mainScroller, 'clientHeight', { configurable: true, value: 100 });
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(mainScroller.scrollTop).toBe(540);

    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.scrollIntoView = () => undefined;
    HTMLElement.prototype.animate = (() => ({ cancel() {} }) as unknown as Animation);
    cleanups.unshift(() => {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      HTMLElement.prototype.animate = originalAnimate;
    });

    window.history.replaceState(null, '', query);
    act(() =>
      flushSync(() =>
        root.render(readingPanes('same-beta-page', BETA_PAGE_ID, BETA_PAGE_ID, find, anchor)),
      ),
    );
    expect(routeHashForPane('main')).toBe(BETA_PAGE_HASH);
    const mainEditorAfter = mainScroller.querySelector('.ProseMirror') as
      | (HTMLElement & { editor: Editor })
      | null;
    expect(mainEditorAfter?.editor).toBe(mainEditorBefore.editor);
    expect(opensAtPlace(mainEditorBefore.editor)).toBe(true);
    act(() =>
      flushSync(() =>
        root.render(readingPanes('same-beta-page', BETA_PAGE_ID, BETA_PAGE_ID, null, null)),
      ),
    );
    expect(routeHashForPane('main')).toBe(BETA_PAGE_HASH);
    expect(opensAtPlace(mainEditorBefore.editor)).toBe(true);
    window.history.replaceState(null, '', BETA_PAGE_HASH);
    mainScroller.scrollTop = 45;
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(mainScroller.scrollTop).toBe(45);
    expect(opensAtPlace(mainEditorBefore.editor)).toBe(false);
  });
});
