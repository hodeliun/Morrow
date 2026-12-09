// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { Editor } from '@tiptap/core';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExtensions } from '../editor/extensions';
import { closeDialog, openDialog } from '../ui';
import { Dialogs } from './Dialogs';

const cleanups: Array<() => void> = [];

afterEach(() => {
  closeDialog();
  while (cleanups.length > 0) cleanups.pop()?.();
  document.body.replaceChildren();
});

describe('HEX color dialog', () => {
  it('focuses the HEX field first and restores the editor on cancel without saving', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: createExtensions({
        onBlockMenu: () => {},
        resolvePage: () => null,
        openTag: () => {},
        createChild: () => null,
        openDate: () => {},
        pages: () => [],
        findPages: () => [],
        createPage: () => null,
        renderEmbed: () => {},
      } as never),
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Colored' }] }] },
    });
    editor.commands.setTextSelection({ from: 2, to: 5 });
    const originalSelection = editor.state.selection;
    const menuButton = document.createElement('button');
    host.appendChild(menuButton);
    menuButton.focus();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      editor.destroy();
      host.remove();
      container.remove();
    });
    await act(async () => root.render(createElement(Dialogs)));

    const onSave = vi.fn();
    const onCancel = vi.fn(() => {
      requestAnimationFrame(() => {
        if (!editor.isDestroyed && editor.view.dom.isConnected && !document.querySelector('[role="dialog"]'))
          editor.view.focus();
      });
    });
    openDialog({
      kind: 'hexColor',
      title: 'Custom background',
      value: '#124abc',
      onSave,
      onCancel,
    });
    await act(async () => root.render(createElement(Dialogs)));

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const hexField = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(document.activeElement).toBe(hexField);

    // The block menu is removed when the dialog opens, so the dialog's captured focus target is stale.
    menuButton.remove();
    const selectionBeforeCancel = editor.state.selection;
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('.button:not(.primary)')!.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.eq(originalSelection)).toBe(true);
    expect(editor.state.selection.eq(selectionBeforeCancel)).toBe(true);
  });
});
