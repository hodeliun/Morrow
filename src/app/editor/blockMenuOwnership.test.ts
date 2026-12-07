// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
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
import { selectedTextBlocks } from './BlockHandle';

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

function findMenuAction(label: string): HTMLButtonElement | null {
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  return [...(menu?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (item) => item.textContent?.trim() === label,
  ) ?? null;
}

function menuAction(label: string): HTMLButtonElement {
  const button = findMenuAction(label);
  if (!button) throw new Error(`Missing block menu action: ${label}`);
  return button;
}

function paragraphPosition(editor: Editor, text: string): number {
  let result: number | null = null;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'paragraph' && node.textContent.includes(text)) {
      result = position;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error(`Paragraph not found: ${text}`);
  return result;
}

async function mountImagePageEditor() {
  setPreferences({ locale: 'en', readingMode: false });
  window.localStorage.clear();
  window.location.hash = '#/page/menu-origin';
  const vault = new MemoryVault({
    'Origin.md': 'Before image\n\n![Picture](attachments/picture.png)\n\nAfter image',
    'attachments/picture.png': 'PNG-DATA',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: { 'Origin.md': { id: 'menu-origin', created: 1, order: 0 } },
    }),
  });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  cleanups.push(() => void session.close());

  const host = document.createElement('div');
  host.dataset.pane = 'main';
  document.body.append(host);
  const root: Root = createRoot(host);
  cleanups.push(() => act(() => root.unmount()));
  const mountedEditor: { current: Editor | null } = { current: null };
  const renderEditor = (editable: boolean) =>
    createElement(
      PaneContext.Provider,
      { value: 'main' },
      createElement(PageEditor, {
        pageId: 'menu-origin',
        doc: session.getState().docs['menu-origin']!,
        editable,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
        onReady: (editor) => (mountedEditor.current = editor),
      }),
    );
  await act(async () => {
    root.render(renderEditor(true));
  });
  await flushTicks();
  const editor = mountedEditor.current;
  if (!editor) throw new Error('PageEditor did not create its editor.');

  let imagePosition: number | null = null;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === 'image') {
      imagePosition = position;
      return false;
    }
    return true;
  });
  if (imagePosition === null) throw new Error('The image was not parsed into the page.');
  const imageDom = editor.view.dom.querySelector<HTMLElement>('.image-block');
  if (!imageDom) throw new Error('The image block did not render.');
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: imagePosition, inside: imagePosition } as never);
  const openContextMenu = async () =>
    act(async () => {
      imageDom.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      );
    });
  const setEditable = async (editable: boolean) => {
    await act(async () => root.render(renderEditor(editable)));
    await flushTicks(2);
  };
  return { editor, imagePosition, openContextMenu, session, setEditable };
}

function deferredArrayBufferFile(name: string) {
  let resolve!: (buffer: ArrayBuffer) => void;
  let started = false;
  const buffer = new Uint8Array([17, 23, 31, 47]).buffer;
  const pending = new Promise<ArrayBuffer>((done) => (resolve = done));
  const file = new File([buffer.slice(0)], name, { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: () => {
      started = true;
      return pending;
    },
  });
  return { file, resolve: () => resolve(buffer), started: () => started };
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

  it('hides insertion for an active multiblock TextSelection opened directly from image contextmenu', async () => {
    const { editor, openContextMenu } = await mountImagePageEditor();
    const before = paragraphPosition(editor, 'Before image');
    const after = paragraphPosition(editor, 'After image');
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, before + 1, after + 2)),
      );
    });
    const selection = editor.state.selection;
    expect(selectedTextBlocks(editor.state)).not.toBeNull();

    await openContextMenu();

    expect(editor.state.selection).toBe(selection);
    expect(findMenuAction(t('editor.insertParagraphBefore'))).toBeNull();
    expect(findMenuAction(t('editor.insertParagraphAfter'))).toBeNull();
  });

  it('opens caption editing after the real menu closes while resource validation is pending', async () => {
    const { editor, imagePosition, openContextMenu, session } = await mountImagePageEditor();
    await openContextMenu();
    await flushTicks();
    const editCaption = menuAction(t('editor.editCaption'));
    let resolveExists!: (exists: boolean) => void;
    const pendingExists = new Promise<boolean>((resolve) => (resolveExists = resolve));
    vi.spyOn(session, 'hasVaultFile').mockImplementationOnce(() => pendingExists);

    await act(async () => editCaption.click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(editor.isDestroyed).toBe(false);
    const input = editor.view.dom.querySelector<HTMLInputElement>('.image-caption-input');
    expect(input?.style.display).toBe('none');

    await act(async () => resolveExists(true));
    await flushTicks();
    expect(input?.style.display).not.toBe('none');
    input!.value = 'Caption committed after menu close';
    await act(async () =>
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    );
    expect(editor.state.doc.nodeAt(imagePosition)?.attrs).toMatchObject({
      alt: 'Picture',
      caption: 'Caption committed after menu close',
    });
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.nodeAt(imagePosition)?.attrs.caption).toBe('');
  });

  it('rejects caption validation if the mutation fence was activated while it awaited the image', async () => {
    const { editor, imagePosition, openContextMenu, session } = await mountImagePageEditor();
    await openContextMenu();
    await flushTicks();
    const editCaption = menuAction(t('editor.editCaption'));
    let resolveExists!: (exists: boolean) => void;
    const pendingExists = new Promise<boolean>((resolve) => (resolveExists = resolve));
    vi.spyOn(session, 'hasVaultFile').mockImplementationOnce(() => pendingExists);

    await act(async () => editCaption.click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    session.setMutationFenced(true);
    session.setMutationFenced(false);
    await act(async () => resolveExists(true));
    await flushTicks();

    expect(editor.view.dom.querySelector<HTMLInputElement>('.image-caption-input')?.style.display).toBe('none');
    expect(editor.state.doc.nodeAt(imagePosition)?.attrs.caption).toBe('');
  });

  it('does not commit an open caption after the PageEditor becomes read-only', async () => {
    const { editor, imagePosition, openContextMenu, setEditable, session } = await mountImagePageEditor();
    await openContextMenu();
    await flushTicks();
    await act(async () => menuAction(t('editor.editCaption')).click());
    const input = editor.view.dom.querySelector<HTMLInputElement>('.image-caption-input');
    await vi.waitFor(() => expect(input?.style.display).not.toBe('none'));
    input!.value = 'Must not commit read-only';
    const dispatch = vi.spyOn(editor.view, 'dispatch');
    await setEditable(false);
    expect(editor.isEditable).toBe(false);

    await act(async () =>
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(input!.value).toBe('');
    expect(editor.state.doc.nodeAt(imagePosition)?.attrs.caption).toBe('');
    expect(await session.hasVaultFile('attachments/picture.png')).toBe(true);
  });

  it('replaces an image after the real menu closes and the picker returns', async () => {
    const { editor, imagePosition, openContextMenu, session } = await mountImagePageEditor();
    await openContextMenu();
    await flushTicks();
    await act(async () => menuAction(t('editor.replaceImage')).click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([new Uint8Array([3, 1, 4, 1])], 'picker-return.png', { type: 'image/png' })],
    });

    await act(async () => input!.dispatchEvent(new Event('change')));
    await flushTicks(12);
    expect(await session.hasVaultFile('attachments/picker-return.png')).toBe(true);
    const image = editor.state.doc.nodeAt(imagePosition);
    expect(image?.attrs.fileId).toBe('attachments/picker-return.png');
    expect(image?.attrs.alt).toBe('Picture');
    expect(await session.hasVaultFile('attachments/picture.png')).toBe(true);
  });

  it.each(['mutation fence', 'read-only'] as const)(
    'does not store a replacement if %s changes while arrayBuffer is pending',
    async (contextChange) => {
      const { editor, imagePosition, openContextMenu, session, setEditable } = await mountImagePageEditor();
      await openContextMenu();
      await flushTicks();
      await act(async () => menuAction(t('editor.replaceImage')).click());
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      expect(input).not.toBeNull();
      const pending = deferredArrayBufferFile(`pending-${contextChange}.png`);
      Object.defineProperty(input, 'files', { configurable: true, value: [pending.file] });
      await act(async () => input!.dispatchEvent(new Event('change')));
      expect(pending.started()).toBe(true);

      if (contextChange === 'mutation fence') {
        session.setMutationFenced(true);
        session.setMutationFenced(false);
      } else {
        await setEditable(false);
        expect(editor.isEditable).toBe(false);
      }

      pending.resolve();
      await flushTicks(12);
      expect(await session.hasVaultFile(`attachments/pending-${contextChange}.png`)).toBe(false);
      expect(editor.state.doc.nodeAt(imagePosition)?.attrs.fileId).toBe('attachments/picture.png');
      expect(await session.hasVaultFile('attachments/picture.png')).toBe(true);
    },
  );

  it.each(['tab', 'workspace session', 'image node'] as const)(
    'rejects a selected replacement if the originating %s changes before the picker returns',
    async (originChange) => {
      const { editor, imagePosition, openContextMenu, session } = await mountImagePageEditor();
      await openContextMenu();
      await flushTicks();
      await act(async () => menuAction(t('editor.replaceImage')).click());
      expect(document.querySelector('[role="menu"]')).toBeNull();
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      expect(input).not.toBeNull();

      if (originChange === 'tab') {
        const originalTab = getTabs().active;
        openTab('#/page/unrelated', { background: true });
        const otherIndex = getTabs().tabs.findIndex((tab) => tab.id !== originalTab) + 1;
        if (otherIndex < 1) throw new Error('The synthetic second tab did not open.');
        await act(async () => activateTabAt(otherIndex));
        expect(getTabs().active).not.toBe(originalTab);
      } else if (originChange === 'workspace session') {
        const nextVault = new MemoryVault({
          'Other.md': 'Synthetic other vault',
          '.morrow/workspace.json': JSON.stringify({
            version: 1,
            pages: { 'Other.md': { id: 'other-vault-page', created: 1, order: 0 } },
          }),
        });
        const opened = await WorkspaceSession.open(new VaultRepository(nextVault, newId), { delayMs: 0 });
        if (!opened.ok) throw new Error(opened.error);
        cleanups.push(() => void opened.value.close());
        setSession(opened.value);
      } else {
        const image = editor.state.doc.nodeAt(imagePosition);
        if (!image) throw new Error('The source image disappeared.');
        await act(async () =>
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(imagePosition, undefined, { ...image.attrs, alt: 'Changed while picker was open' }),
          ),
        );
      }

      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File([new Uint8Array([2, 7, 1, 8])], 'stale-picker.png', { type: 'image/png' })],
      });
      await act(async () => input!.dispatchEvent(new Event('change')));
      await flushTicks(12);

      expect(await session.hasVaultFile('attachments/stale-picker.png')).toBe(false);
      expect(editor.state.doc.nodeAt(imagePosition)?.attrs.fileId).toBe('attachments/picture.png');
      if (originChange === 'image node')
        expect(editor.state.doc.nodeAt(imagePosition)?.attrs.alt).toBe('Changed while picker was open');
      expect(await session.hasVaultFile('attachments/picture.png')).toBe(true);
    },
  );

  it('keeps insertion available for an image NodeSelection and a single-paragraph TextSelection', async () => {
    const { editor, imagePosition, openContextMenu } = await mountImagePageEditor();
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, imagePosition)),
      );
    });
    expect(selectedTextBlocks(editor.state)).toBeNull();
    await openContextMenu();
    expect(menuAction(t('editor.insertParagraphBefore'))).not.toBeNull();
    expect(menuAction(t('editor.insertParagraphAfter'))).not.toBeNull();

    const before = paragraphPosition(editor, 'Before image');
    const after = paragraphPosition(editor, 'After image');
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, before + 1, before + 4)),
      );
    });
    expect(selectedTextBlocks(editor.state)).toBeNull();
    await openContextMenu();
    expect(menuAction(t('editor.insertParagraphBefore'))).not.toBeNull();
    expect(menuAction(t('editor.insertParagraphAfter'))).not.toBeNull();

    const staleInsert = menuAction(t('editor.insertParagraphAfter'));
    const original = editor.getJSON();
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, before + 1, after + 2)),
      );
      staleInsert.click();
    });
    expect(selectedTextBlocks(editor.state)).not.toBeNull();
    expect(editor.getJSON()).toEqual(original);
  });
});
