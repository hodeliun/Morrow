// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocNode } from '../../core/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { docToMarkdown } from '../../core/markdown/serialize';
import { markdownToDoc } from '../../core/markdown/parse';
import { closeConfirm, confirmAction, getUi, setUi } from '../ui';
import { t } from '../i18n';
import { BlockMenu } from './EditorMenus';
import { Dialogs } from '../components/Dialogs';
import { createExtensions } from './extensions';
import { closeColumnWidthResizeHistory } from './columnResize';
import {
  columnRemovalTargetAt,
  createPreservingColumnRemovalTransaction,
  hasUnrepresentableParagraphContent,
} from './columnRemoval';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onPagesChange: () => () => {},
}));

vi.mock('../platform/attachments', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fileUrl: async () => null,
}));

let editor: Editor | null = null;
let menuRoot: Root | null = null;
let menuHost: HTMLElement | null = null;
let dialogRoot: Root | null = null;
let dialogHost: HTMLElement | null = null;

function make(content: DocNode): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({
    element: host,
    extensions: createExtensions({
      onBlockMenu: () => {},
      resolvePage: () => null,
      resolveTarget: () => null,
      subscribe: () => () => {},
      openTag: () => {},
      createChild: () => null,
      openDate: () => {},
      pages: () => [],
      findPages: () => [],
    } as never),
    content: content as never,
  });
  return editor;
}

function paragraph(text: string, attrs?: Record<string, unknown>, marks?: DocNode['marks']): DocNode {
  return {
    type: 'paragraph',
    ...(attrs ? { attrs } : {}),
    ...(text ? { content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] } : {}),
  };
}

function column(...content: DocNode[]): DocNode {
  return { type: 'column', content };
}

function list(type: 'bulletList' | 'orderedList' | 'taskList', text: string): DocNode {
  return {
    type,
    ...(type === 'orderedList' ? { attrs: { start: 1 } } : {}),
    content: [{ type: 'listItem', content: [paragraph(text)] }],
  };
}

function paragraphPosition(target: Editor, text: string): number {
  let result: number | null = null;
  target.state.doc.descendants((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent.includes(text)) {
      result = pos;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error('Paragraph not found: ' + text);
  return result;
}

function paragraphPositionInColumn(target: Editor, text: string): number {
  let result: number | null = null;
  target.state.doc.descendants((node, pos) => {
    if (
      node.type.name === 'paragraph' &&
      node.textContent.includes(text) &&
      columnRemovalTargetAt(target.state, pos)
    ) {
      result = pos;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error('Column paragraph not found: ' + text);
  return result;
}

function emptyParagraphPosition(target: Editor): number {
  let result: number | null = null;
  target.state.doc.descendants((node, pos) => {
    if (node.type.name === 'paragraph' && node.content.size === 0) {
      result = pos;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error('No empty paragraph found.');
  return result;
}

function textEnd(target: Editor, text: string): number {
  let result: number | null = null;
  target.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(text)) {
      result = pos + node.text.indexOf(text) + text.length;
      return false;
    }
    return true;
  });
  if (result === null) throw new Error('Text not found: ' + text);
  return result;
}

function menu(label: string): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>('[role="menu"]')].find(
      (element) => element.getAttribute('aria-label') === label,
    ) ?? null
  );
}

function buttonWithin(container: ParentNode, label: string): HTMLButtonElement | null {
  return (
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === label,
    ) ?? null
  );
}

async function mountBlockMenu(target: Editor, position: number): Promise<void> {
  menuHost = document.createElement('div');
  document.body.append(menuHost);
  menuRoot = createRoot(menuHost);
  dialogHost = document.createElement('div');
  document.body.append(dialogHost);
  dialogRoot = createRoot(dialogHost);
  await act(async () => {
    menuRoot?.render(
      createElement(BlockMenu, {
        editor: target,
        request: { pos: position, rect: new DOMRect(0, 0, 0, 0) },
        pageTitle: 'Column removal test',
        onClose: () => menuRoot?.render(null),
      }),
    );
    dialogRoot?.render(createElement(Dialogs));
  });
}

async function renderBlockMenuAgain(target: Editor, position: number): Promise<void> {
  await act(async () => {
    menuRoot?.render(
      createElement(BlockMenu, {
        editor: target,
        request: { pos: position, rect: new DOMRect(0, 0, 0, 0) },
        pageTitle: 'Column removal test',
        onClose: () => menuRoot?.render(null),
      }),
    );
  });
}

async function clickRemoveColumn(): Promise<void> {
  const blockMenu = menu(t('editor.blockOptions'));
  const remove = blockMenu && buttonWithin(blockMenu, t('editor.removeColumn'));
  if (!remove) throw new Error('The remove-column action was not rendered.');
  await act(async () => remove.click());
}

async function clickConfirmColumnRemoval(): Promise<void> {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  const confirm = dialog && buttonWithin(dialog, t('editor.removeColumnConfirmButton'));
  if (!confirm) throw new Error('The remove-column confirmation was not rendered.');
  await act(async () => confirm.click());
}

async function clickCancel(): Promise<void> {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  const cancel = dialog && buttonWithin(dialog, t('common.cancel'));
  if (!cancel) throw new Error('The confirmation cancel button was not rendered.');
  await act(async () => cancel.click());
}

afterEach(async () => {
  await act(async () => setUi({ confirm: null, dialog: null }));
  if (menuRoot) await act(async () => menuRoot?.unmount());
  menuRoot = null;
  menuHost?.remove();
  menuHost = null;
  if (dialogRoot) await act(async () => dialogRoot?.unmount());
  dialogRoot = null;
  dialogHost?.remove();
  dialogHost = null;
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('preserve-only column removal', () => {
  it('previews moved content, preserves metadata and weights, round-trips, and is one undo event', async () => {
    const target = make({
      type: 'doc',
      content: [
        paragraph('Before'),
        {
          type: 'columns',
          attrs: { widths: ' 10.00 , 20\t, 70.0 ' },
          content: [
            column(paragraph('Left')),
            column(paragraph('Move this text', { blockId: 'kept-id' }, [{ type: 'bold' }]), {
              type: 'image',
              attrs: { fileId: 'asset-1', alt: 'Diagram' },
            }),
            column(paragraph('Right')),
          ],
        },
        paragraph('After'),
      ],
    });
    const original = target.getJSON();
    await mountBlockMenu(target, paragraphPosition(target, 'Move this text'));

    await clickRemoveColumn();
    const confirmation = getUi().confirm;
    expect(confirmation?.title).toBe(t('editor.removeColumnConfirmTitle'));
    expect(confirmation?.body).toContain('Move this text');
    expect(confirmation?.body).toContain('^kept-id');
    expect(target.getJSON()).toEqual(original);

    await clickConfirmColumnRemoval();
    const changed = target.getJSON() as DocNode;
    expect(changed.content?.map((node) => node.type)).toEqual([
      'paragraph',
      'columns',
      'paragraph',
      'image',
      'paragraph',
    ]);
    expect(changed.content?.[1]?.attrs?.widths).toBe(' 10.00 , 70.0 ');
    expect(changed.content?.[2]?.attrs?.blockId).toBe('kept-id');
    expect(changed.content?.[2]?.content?.[0]?.marks).toEqual([{ type: 'bold' }]);
    expect(changed.content?.[3]?.attrs).toMatchObject({ fileId: 'asset-1', alt: 'Diagram' });

    const reopened = markdownToDoc(docToMarkdown(changed, { filePath: (id) => id }), {
      resolveFile: (href) =>
        href === 'asset-1' ? { fileId: 'asset-1', name: 'Diagram', image: true } : null,
    });
    expect(reopened.content?.[1]?.attrs?.widths).toBe(' 10.00 , 70.0 ');
    expect(reopened.content?.[2]?.attrs?.blockId).toBe('kept-id');
    expect(reopened.content?.[2]?.content?.[0]?.marks).toEqual([{ type: 'bold' }]);
    expect(reopened.content?.[3]).toMatchObject({
      type: 'image',
      attrs: { fileId: 'asset-1', alt: 'Diagram' },
    });

    expect(target.commands.undo()).toBe(true);
    expect(target.getJSON()).toEqual(original);
    expect(target.commands.redo()).toBe(true);
    expect(target.getJSON()).toEqual(changed);
  });

  it('dissolves nested two-column groups with the survivor first and removed blocks second', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            column(
              paragraph('Parent before'),
              {
                type: 'columns',
                attrs: { widths: '40, 60' },
                content: [column(paragraph('Survivor')), column(paragraph('Removed'))],
              },
              paragraph('Parent after'),
            ),
            column(paragraph('Outer right')),
          ],
        },
      ],
    });
    const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Removed'));
    expect(targetInfo?.columns.childCount).toBe(2);
    const transaction = targetInfo && createPreservingColumnRemovalTransaction(target.state, targetInfo);
    expect(transaction).not.toBeNull();
    target.view.dispatch(transaction!);
    const firstColumn = (target.getJSON() as DocNode).content?.[0]?.content?.[0];
    expect(firstColumn?.content?.map((node) => node.content?.[0]?.text)).toEqual([
      'Parent before',
      'Survivor',
      'Removed',
      'Parent after',
    ]);
    expect(firstColumn?.content?.some((node) => node.type === 'columns')).toBe(false);
    expect(target.commands.undo()).toBe(true);
    expect(
      columnRemovalTargetAt(target.state, paragraphPosition(target, 'Removed'))?.columns.childCount,
    ).toBe(2);
  });

  it('removes from seven columns while retaining the other relative width tokens', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          attrs: { widths: ' 1.00, 2, 3.0, 4.00, 5, 6.00, 7 ' },
          content: Array.from({ length: 7 }, (_unused, index) => column(paragraph('Column ' + (index + 1)))),
        },
        paragraph('After'),
      ],
    });
    const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Column 4'));
    expect(targetInfo?.index).toBe(3);
    const transaction = targetInfo && createPreservingColumnRemovalTransaction(target.state, targetInfo);
    expect(transaction).not.toBeNull();
    target.view.dispatch(transaction!);
    const result = (target.getJSON() as DocNode).content;
    expect(result?.[0]?.type).toBe('columns');
    expect(result?.[0]?.content?.map((item) => item.content?.[0]?.content?.[0]?.text)).toEqual([
      'Column 1',
      'Column 2',
      'Column 3',
      'Column 5',
      'Column 6',
      'Column 7',
    ]);
    expect(result?.[0]?.attrs?.widths).toBe(' 1.00, 2, 3.0, 5, 6.00, 7 ');
    expect(result?.[1]?.content?.[0]?.text).toBe('Column 4');
    expect(result?.[2]?.content?.[0]?.text).toBe('After');
  });

  it('removes a default empty column immediately and refuses an empty anchored paragraph', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('')), column(paragraph('Right'))],
        },
      ],
    });
    await mountBlockMenu(target, emptyParagraphPosition(target));
    await clickRemoveColumn();
    expect(getUi().confirm).toBeNull();
    expect(target.state.doc.firstChild?.childCount).toBe(2);

    const schema = target.schema;
    const anchoredColumns = schema.nodes.columns!.create(null, [
      schema.nodes.column!.create(null, [schema.nodes.paragraph!.create(null, [schema.text('Left')])]),
      schema.nodes.column!.create(null, [schema.nodes.paragraph!.create({ blockId: 'empty-id' })]),
      schema.nodes.column!.create(null, [schema.nodes.paragraph!.create(null, [schema.text('Right')])]),
    ]);
    target.view.dispatch(target.state.tr.replaceWith(0, target.state.doc.content.size, anchoredColumns));
    const anchoredPosition = emptyParagraphPosition(target);
    const anchoredTarget = columnRemovalTargetAt(target.state, anchoredPosition)!;
    expect(hasUnrepresentableParagraphContent(anchoredTarget.column)).toBe(true);
    expect(createPreservingColumnRemovalTransaction(target.state, anchoredTarget)).toBeNull();
    const before = docToMarkdown(target.getJSON() as DocNode);
    await renderBlockMenuAgain(target, anchoredPosition);
    expect(buttonWithin(menu(t('editor.blockOptions'))!, t('editor.removeColumn'))).toBeNull();
    expect(getUi().confirm).toBeNull();
    expect(docToMarkdown(target.getJSON() as DocNode)).toBe(before);
  });

  it('keeps representable metadata on an empty paragraph when it moves out of a column', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            column(paragraph('Left')),
            column(paragraph('', { align: 'center', backgroundColor: 'yellow' })),
            column(paragraph('Right')),
          ],
        },
        paragraph('After'),
      ],
    });
    const info = columnRemovalTargetAt(target.state, emptyParagraphPosition(target))!;
    const transaction = createPreservingColumnRemovalTransaction(target.state, info);
    expect(transaction).not.toBeNull();
    target.view.dispatch(transaction!);
    const moved = (target.getJSON() as DocNode).content?.[1];
    expect(moved).toMatchObject({
      type: 'paragraph',
      attrs: { align: 'center', backgroundColor: 'yellow' },
    });
    const reopened = markdownToDoc(docToMarkdown(target.getJSON() as DocNode));
    expect(reopened.content?.[1]).toMatchObject({
      type: 'paragraph',
      attrs: { align: 'center', backgroundColor: 'yellow' },
    });
  });

  it('vetoes adjacent same-kind lists whose boundary the Markdown codec merges', async () => {
    for (const type of ['bulletList', 'orderedList', 'taskList'] as const) {
      const projection: DocNode = {
        type: 'doc',
        content: [list(type, 'Left'), list(type, 'Right')],
      };
      const reopened = markdownToDoc(docToMarkdown(projection));
      expect(reopened.content).toHaveLength(1);
      expect(reopened.content?.[0]?.type).toBe(type);
      expect(reopened.content?.[0]?.content).toHaveLength(2);

      const target = make({
        type: 'doc',
        content: [
          {
            type: 'columns',
            content: [column(list(type, 'Left')), column(list(type, 'Right'))],
          },
        ],
      });
      const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Left'))!;
      expect(createPreservingColumnRemovalTransaction(target.state, targetInfo)).toBeNull();
      target.destroy();
      editor = null;
    }

    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(list('bulletList', 'Left')), column(list('bulletList', 'Right'))],
        },
      ],
    });
    await mountBlockMenu(target, paragraphPosition(target, 'Left'));
    const blockMenu = menu(t('editor.blockOptions'))!;
    expect(buttonWithin(blockMenu, t('editor.removeColumn'))).toBeNull();
    expect(getUi().confirm).toBeNull();
    expect(target.state.doc.firstChild?.type.name).toBe('columns');
    target.destroy();
    editor = null;

    const adjacent = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            column(list('bulletList', 'Left')),
            column(list('bulletList', 'Selected')),
            column(list('bulletList', 'Right')),
          ],
        },
        list('bulletList', 'Outside'),
      ],
    });
    const adjacentTarget = columnRemovalTargetAt(adjacent.state, paragraphPosition(adjacent, 'Selected'))!;
    expect(createPreservingColumnRemovalTransaction(adjacent.state, adjacentTarget)).toBeNull();
  });

  it('allows a pre-existing empty paragraph after the affected column group', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Right'))],
        },
        paragraph('Outside'),
        paragraph(''),
      ],
    });
    const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Left'))!;
    const transaction = createPreservingColumnRemovalTransaction(target.state, targetInfo);
    expect(transaction).not.toBeNull();
    expect(transaction?.doc.lastChild?.type.name).toBe('paragraph');
    expect(transaction?.doc.lastChild?.content.size).toBe(0);
  });

  it('allows an unrelated attachment attribute the Markdown codec does not store', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Right'))],
        },
        { type: 'fileAttachment', attrs: { fileId: 'pdf-1', name: 'Manual.pdf', size: 951 } },
        paragraph('After'),
      ],
    });
    const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Left'))!;
    const transaction = createPreservingColumnRemovalTransaction(target.state, targetInfo);
    expect(transaction).not.toBeNull();
    let attachmentSize: number | null = null;
    transaction?.doc.descendants((node) => {
      if (node.type.name === 'fileAttachment') attachmentSize = node.attrs.size;
    });
    expect(attachmentSize).toBe(951);
  });

  it('vetoes a list merged at its destination even when an earlier list normalizes to match it', () => {
    const target = make({
      type: 'doc',
      content: [
        list('bulletList', 'Moved '),
        paragraph('Divider'),
        {
          type: 'columns',
          content: [
            column(paragraph('Left')),
            column(list('bulletList', 'Moved')),
            column(paragraph('Right')),
          ],
        },
        list('bulletList', 'Next'),
      ],
    });
    const position = paragraphPositionInColumn(target, 'Moved');
    const targetInfo = columnRemovalTargetAt(target.state, position)!;
    const transaction = createPreservingColumnRemovalTransaction(target.state, targetInfo);
    expect(transaction === null).toBe(true);
  });

  it('vetoes an attributed empty paragraph that would be trimmed at the document end', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            column(paragraph('Left')),
            column(paragraph('', { align: 'center', backgroundColor: 'yellow' })),
            column(paragraph('Right')),
          ],
        },
      ],
    });
    const targetInfo = columnRemovalTargetAt(target.state, emptyParagraphPosition(target))!;
    expect(createPreservingColumnRemovalTransaction(target.state, targetInfo)).toBeNull();
    await mountBlockMenu(target, emptyParagraphPosition(target));
    const blockMenu = menu(t('editor.blockOptions'))!;
    expect(buttonWithin(blockMenu, t('editor.removeColumn'))).toBeNull();
    expect(getUi().confirm).toBeNull();

    const projection: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Right'))],
        },
        paragraph('', { align: 'center', backgroundColor: 'yellow' }),
      ],
    };
    const reopened = markdownToDoc(docToMarkdown(projection));
    expect(reopened.content).toHaveLength(1);
    expect(reopened.content?.[0]?.type).toBe('columns');
  });

  it('revokes callbacks when a confirmation is closed or replaced programmatically', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Target')), column(paragraph('Right'))],
        },
      ],
    });
    await mountBlockMenu(target, paragraphPosition(target, 'Target'));
    await clickRemoveColumn();
    const closedConfirmation = getUi().confirm!;
    const unchanged = target.getJSON();
    closeConfirm();
    expect(closedConfirmation.onAccept?.()).toBe(false);
    closedConfirmation.onConfirm();
    expect(target.getJSON()).toEqual(unchanged);

    await renderBlockMenuAgain(target, paragraphPosition(target, 'Target'));
    await clickRemoveColumn();
    const staleConfirmation = getUi().confirm!;
    const replacement = {
      title: 'Replacement',
      body: 'Keep this confirmation open.',
      confirmLabel: 'Continue',
      onConfirm: vi.fn(),
    };
    confirmAction(replacement);
    expect(staleConfirmation.onAccept?.()).toBe(false);
    staleConfirmation.onConfirm();
    expect(getUi().confirm).toBe(replacement);
    expect(target.getJSON()).toEqual(unchanged);
  });

  it('closes stale confirmation without changing the edited note and supports cancel', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Target')), column(paragraph('Right'))],
        },
      ],
    });
    await mountBlockMenu(target, paragraphPosition(target, 'Target'));
    await clickRemoveColumn();
    const staleConfirmation = getUi().confirm;
    expect(staleConfirmation).not.toBeNull();
    target.view.dispatch(target.state.tr.insertText(' edited', textEnd(target, 'Target')));
    expect(getUi().confirm).toBeNull();
    const editedMarkdown = docToMarkdown(target.getJSON() as DocNode);
    staleConfirmation?.onConfirm();
    expect(docToMarkdown(target.getJSON() as DocNode)).toBe(editedMarkdown);

    await renderBlockMenuAgain(target, paragraphPosition(target, 'Target edited'));
    await clickRemoveColumn();
    const beforeCancel = target.getJSON();
    const canceledConfirmation = getUi().confirm;
    await clickCancel();
    expect(getUi().confirm).toBeNull();
    canceledConfirmation?.onConfirm();
    expect(target.getJSON()).toEqual(beforeCancel);

    await renderBlockMenuAgain(target, paragraphPosition(target, 'Target edited'));
    await clickRemoveColumn();
    const selectionStale = getUi().confirm;
    const targetPosition = paragraphPosition(target, 'Target edited');
    target.view.dispatch(
      target.state.tr.setSelection(TextSelection.create(target.state.doc, targetPosition + 2)),
    );
    expect(getUi().confirm).toBeNull();
    const afterSelectionChange = docToMarkdown(target.getJSON() as DocNode);
    selectionStale?.onConfirm();
    expect(docToMarkdown(target.getJSON() as DocNode)).toBe(afterSelectionChange);
  });

  it('invalidates confirmation when the target editor becomes read-only', async () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Target')), column(paragraph('Right'))],
        },
      ],
    });
    await mountBlockMenu(target, paragraphPosition(target, 'Target'));
    await clickRemoveColumn();
    const confirmation = getUi().confirm;
    expect(confirmation).not.toBeNull();
    await act(async () => {
      target.setEditable(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(getUi().confirm).toBeNull();
    const unchanged = docToMarkdown(target.getJSON() as DocNode);
    confirmation?.onConfirm();
    expect(docToMarkdown(target.getJSON() as DocNode)).toBe(unchanged);
  });

  it('rejects a replacement the parent schema cannot represent', () => {
    const target = make({ type: 'doc', content: [paragraph('Initial')] });
    const schema = target.schema;
    const columns = schema.nodes.columns!.create(null, [
      schema.nodes.column!.create(null, [schema.nodes.paragraph!.create(null, [schema.text('Left')])]),
      schema.nodes.column!.create(null, [schema.nodes.paragraph!.create(null, [schema.text('Right')])]),
    ]);
    const invalidHeading = schema.nodes.heading!.create({ level: 1 }, columns);
    const invalidDoc = schema.nodes.doc!.create(null, invalidHeading);
    const state = EditorState.create({ schema, doc: invalidDoc });
    let position: number | null = null;
    invalidDoc.descendants((node, pos) => {
      if (node.type.name === 'paragraph' && node.textContent.includes('Right')) {
        position = pos;
        return false;
      }
      return true;
    });
    if (position === null) throw new Error('The test target paragraph was not found.');
    const targetInfo = columnRemovalTargetAt(state, position);
    expect(targetInfo).not.toBeNull();
    expect(createPreservingColumnRemovalTransaction(state, targetInfo!)).toBeNull();
  });

  it('keeps immediate typing in a separate undo step', () => {
    const target = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [column(paragraph('Left')), column(paragraph('Remove me')), column(paragraph('Right'))],
        },
      ],
    });
    const original = target.getJSON();
    const targetInfo = columnRemovalTargetAt(target.state, paragraphPosition(target, 'Remove me'))!;
    const transaction = createPreservingColumnRemovalTransaction(target.state, targetInfo)!;
    target.view.dispatch(transaction);
    target.view.dispatch(closeColumnWidthResizeHistory(target.state.tr));
    const afterRemoval = target.getJSON();
    target.view.dispatch(target.state.tr.insertText('!', textEnd(target, 'Remove me')));
    const afterTyping = target.getJSON();

    expect(target.commands.undo()).toBe(true);
    expect(target.getJSON()).toEqual(afterRemoval);
    expect(target.commands.undo()).toBe(true);
    expect(target.getJSON()).toEqual(original);
    expect(target.commands.redo()).toBe(true);
    expect(target.getJSON()).toEqual(afterRemoval);
    expect(target.commands.redo()).toBe(true);
    expect(target.getJSON()).toEqual(afterTyping);
  });
});
