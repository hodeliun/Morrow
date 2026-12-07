// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@tiptap/core';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { Dialogs } from '../components/Dialogs';
import { PageEditor } from './PageEditor';
import { t } from '../i18n';
import { setPreferences } from '../platform/preferences';
import { PaneContext, activateTabAt, getTabs, openTab } from '../tabs';
import { closeDialog, openDialog, setUi } from '../ui';
import { setSession } from '../workspace';

let sequence = 0;
const newId = () => `block-menu-owner-${++sequence}`;
const cleanups: Array<() => void> = [];

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  setUi({ dialog: null, confirm: null, palette: false });
  document.body.innerHTML = '';
  window.localStorage.clear();
});

async function flushTicks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

function menuAction(label: string): HTMLButtonElement {
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  const button = [...(menu?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing block menu action: ${label}`);
  return button;
}

describe('block menu origin ownership', () => {
  it('rejects an action after the real active tab changes while the originating editor stays mounted', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    window.localStorage.clear();
    window.location.hash = '#/page/menu-origin';
    const vault = new MemoryVault({
      'Origin.md': 'Before image\n\n![Picture](attachments/picture.png)\n\nAfter image',
      'Other.md': 'Other page',
      'attachments/picture.png': 'PNG-DATA',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Origin.md': { id: 'menu-origin', created: 1, order: 0 },
          'Other.md': { id: 'menu-other', created: 2, order: 1 },
        },
      }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const firstTab = getTabs().active;
    openTab('#/page/menu-other', { background: true });
    const secondTab = getTabs().tabs.find((tab) => tab.id !== firstTab);
    if (!secondTab) throw new Error('The second tab did not open.');

    const host = document.createElement('div');
    host.dataset.pane = 'main';
    document.body.append(host);
    const root: Root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));
    const mountedEditor: { current: Editor | null } = { current: null };
    await act(async () => {
      root.render(
        createElement('div', null,
          createElement(
            PaneContext.Provider,
            { value: 'main' },
            createElement(PageEditor, {
              pageId: 'menu-origin',
              doc: session.getState().docs['menu-origin']!,
              editable: true,
              find: null,
              onExitTop: () => {},
              onDirty: () => {},
              onReady: (ready) => (mountedEditor.current = ready),
            }),
          ),
          createElement(Dialogs),
        ),
      );
    });
    await flushTicks();
    const editor = mountedEditor.current;
    if (!editor) throw new Error('PageEditor did not create its editor.');
    const imagePosition = (() => {
      let found: number | null = null;
      editor!.state.doc.descendants((node, position) => {
        if (node.type.name === 'image') {
          found = position;
          return false;
        }
        return true;
      });
      if (found === null) throw new Error('The image was not parsed into the page.');
      return found;
    })();
    const imageDom = editor.view.dom.querySelector<HTMLElement>('.image-block');
    if (!imageDom) throw new Error('The image block did not render.');
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: imagePosition, inside: imagePosition } as never);
    const before = editor.getJSON();
    const openImageMenu = async () => act(async () => {
      imageDom.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
    await openImageMenu();
    const insert = menuAction(t('editor.insertParagraphAfter'));
    insert.focus();

    expect(getTabs().active).toBe(firstTab);
    await act(async () => {
      openDialog({ kind: 'settings' });
      // Settings opens while the menu item is still mounted; the modal owner blocks this action.
      insert.click();
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(editor.getJSON()).toEqual(before);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
    await act(async () => closeDialog());

    await openImageMenu();
    const staleTabInsert = menuAction(t('editor.insertParagraphAfter'));
    staleTabInsert.focus();
    await act(async () => {
      activateTabAt(2);
      // React has not unmounted the menu yet. This Enter-equivalent activation exercises its real closure.
      staleTabInsert.click();
    });

    expect(getTabs().active).toBe(secondTab.id);
    expect(editor.getJSON()).toEqual(before);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).not.toBe(editor.view.dom);

    await act(async () => activateTabAt(1));
    await openImageMenu();
    const escapeInsert = menuAction(t('editor.insertParagraphAfter'));
    escapeInsert.focus();
    const focusFrames: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
      focusFrames.push(callback);
      return focusFrames.length;
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focusFrames.length).toBeGreaterThan(0);

    editor.destroy();
    const viewDescriptor = Object.getOwnPropertyDescriptor(editor, 'view');
    Object.defineProperty(editor, 'view', {
      configurable: true,
      get: () => {
        throw new Error('A destroyed editor view must not be read during deferred focus restoration.');
      },
    });
    expect(() => focusFrames.at(-1)?.(0)).not.toThrow();
    if (viewDescriptor) Object.defineProperty(editor, 'view', viewDescriptor);
    requestFrame.mockRestore();
  });
});
