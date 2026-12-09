// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { afterEach, expect, it, vi } from 'vitest';
import type { DocNode } from '../../core/model';
import { docToMarkdown } from '../../core/markdown/serialize';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { createExtensions } from './extensions';

vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onPagesChange: () => () => {},
}));

const dependencies = () =>
  ({
    onBlockMenu: () => {},
    resolvePage: () => null,
    openTag: () => {},
    createChild: () => null,
    openDate: () => {},
    pages: () => [],
    findPages: () => [],
    createPage: () => null,
    renderEmbed: () => {},
  }) as never;

const paragraph = (text: string): DocNode => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text }] : [],
});

function coloredList(
  kind: 'bullet' | 'ordered' | 'task',
  first = 'Colored',
  backgroundOwner: 'item' | 'list' = 'item',
): DocNode {
  const task = kind === 'task';
  const itemType = task ? 'taskItem' : 'listItem';
  const listType = task ? 'taskList' : kind === 'ordered' ? 'orderedList' : 'bulletList';
  return {
    type: 'doc',
    content: [
      {
        type: listType,
        ...(backgroundOwner === 'list' || kind === 'ordered'
          ? {
              attrs: {
                ...(kind === 'ordered' ? { start: 1 } : {}),
                ...(backgroundOwner === 'list' ? { backgroundColor: '#123456' } : {}),
              },
            }
          : {}),
        content: [
          {
            type: itemType,
            attrs: {
              ...(task ? { checked: false } : {}),
              ...(backgroundOwner === 'item' ? { backgroundColor: '#123456' } : {}),
            },
            content: [paragraph(first)],
          },
          {
            type: itemType,
            attrs: task ? { checked: true } : {},
            content: [paragraph('Keep')],
          },
        ],
      },
    ],
  };
}

const editors: Editor[] = [];

function makeEditor(content: unknown, onUpdate?: (editor: Editor) => void): Editor {
  const editor = new Editor({
    extensions: createExtensions(dependencies()),
    content: content as never,
    ...(onUpdate ? { onUpdate: ({ editor: current }) => onUpdate(current) } : {}),
  });
  editors.push(editor);
  return editor;
}

function textPosition(editor: Editor, text: string): number {
  let position: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) {
      position = pos;
      return false;
    }
    return true;
  });
  if (position === null) throw new Error(`Text not found: ${text}`);
  return position;
}

function countBreaks(editor: Editor): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'hardBreak') count++;
  });
  return count;
}

function replaceText(node: DocNode, before: string, after: string): DocNode {
  if (node.type === 'text' && node.text === before) return { ...node, text: after };
  return node.content ? { ...node, content: node.content.map((child) => replaceText(child, before, after)) } : node;
}

function textValues(node: DocNode, values: string[] = []): string[] {
  if (node.type === 'text' && typeof node.text === 'string') values.push(node.text);
  node.content?.forEach((child) => textValues(child, values));
  return values;
}

function replaceColoredParagraphWithBreaks(node: DocNode): DocNode {
  if (node.type === 'paragraph' && (node.content ?? []).some((child) => child.type === 'text' && child.text === 'Colored')) {
    return { ...node, content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] };
  }
  return node.content ? { ...node, content: node.content.map(replaceColoredParagraphWithBreaks) } : node;
}

function listBackground(node: DocNode): string | undefined {
  if ((node.type === 'listItem' || node.type === 'taskItem' || node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') && typeof node.attrs?.backgroundColor === 'string') {
    return node.attrs.backgroundColor;
  }
  for (const child of node.content ?? []) {
    const value = listBackground(child);
    if (value) return value;
  }
  return undefined;
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

it.each(['bullet', 'ordered', 'task'] as const)(
  'rejects the second hard break before commit for a colored %s item and keeps undo/redo valid',
  (kind) => {
    const editor = makeEditor(coloredList(kind));
    const start = textPosition(editor, 'Colored');
    editor.commands.setTextSelection({ from: start, to: start + 'Colored'.length });
    editor.view.dispatch(closeHistory(editor.state.tr));
    expect(editor.commands.deleteSelection()).toBe(true);
    expect(editor.commands.setHardBreak()).toBe(true);
    editor.view.dispatch(closeHistory(editor.state.tr));

    const acceptedState = editor.getJSON();
    expect(countBreaks(editor)).toBe(1);
    expect(editor.commands.setHardBreak()).toBe(true);
    expect(editor.getJSON()).toEqual(acceptedState);
    expect(countBreaks(editor)).toBe(1);
    expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();

    expect(editor.commands.undo()).toBe(true);
    expect(countBreaks(editor)).toBeLessThanOrEqual(1);
    expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();
    expect(editor.commands.redo()).toBe(true);
    expect(countBreaks(editor)).toBeLessThanOrEqual(1);
    expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();
  },
);

it('shares the rejection rule with paragraph-owned and list-container-owned backgrounds', () => {
  const listContainer = coloredList('bullet', 'Colored', 'list');
  const paragraphOwned: DocNode = {
    type: 'doc',
    content: [{ ...paragraph('Colored'), attrs: { backgroundColor: '#123456' } }, paragraph('Keep')],
  };
  for (const original of [listContainer, paragraphOwned]) {
    const editor = makeEditor(original);
    const start = textPosition(editor, 'Colored');
    const before = editor.getJSON();
    editor.view.dispatch(
      editor.state.tr.replaceWith(start, start + 'Colored'.length, [
        editor.schema.nodes.hardBreak!.create(),
        editor.schema.nodes.hardBreak!.create(),
      ]),
    );
    expect(editor.getJSON()).toEqual(before);
    expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();
    expect(() => docToMarkdown(replaceColoredParagraphWithBreaks(original))).toThrow();
  }
});

it('filters paste-like bulk replacements and whole-document transforms before they can introduce the unsafe state', () => {
  const editor = makeEditor(coloredList('bullet'));
  const start = textPosition(editor, 'Colored');
  const original = editor.getJSON();
  editor.view.dispatch(
    editor.state.tr.replaceWith(start, start + 'Colored'.length, [
      editor.schema.nodes.hardBreak!.create(),
      editor.schema.nodes.hardBreak!.create(),
    ]),
  );
  expect(editor.getJSON()).toEqual(original);

  const invalid = coloredList('bullet', 'First');
  invalid.content![0]!.content![0]!.content = [
    { type: 'paragraph', content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] },
  ];
  editor.commands.setContent(invalid as never);
  expect(editor.getJSON()).toEqual(original);
  expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();
});

it('allows a no-op, safe edits beside a legacy issue, and then a transaction that repairs it', () => {
  const invalid = coloredList('bullet');
  invalid.content![0]!.content![0]!.content = [
    { type: 'paragraph', content: [{ type: 'hardBreak' }, { type: 'hardBreak' }] },
  ];
  let updates = 0;
  const editor = makeEditor(invalid, () => updates++);
  const original = editor.getJSON();

  editor.view.dispatch(editor.state.tr.setMeta('representability-noop', true));
  expect(editor.getJSON()).toEqual(original);
  expect(updates).toBe(0);

  const keep = textPosition(editor, 'Keep');
  editor.view.dispatch(editor.state.tr.insertText(' edited', keep + 'Keep'.length));
  expect(updates).toBe(1);
  expect(textValues(editor.getJSON() as DocNode)).toContain('Keep edited');
  expect(() => docToMarkdown(editor.getJSON() as DocNode)).toThrow(/List backgrounds/);

  let badParagraphPosition: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'paragraph' && node.childCount === 2 && node.textContent === '') {
      badParagraphPosition = pos;
      return false;
    }
    return true;
  });
  if (badParagraphPosition === null) throw new Error('The legacy empty paragraph was not found.');
  editor.view.dispatch(editor.state.tr.delete(badParagraphPosition + 1, badParagraphPosition + 2));
  expect(updates).toBe(2);
  expect(countBreaks(editor)).toBe(1);
  expect(() => docToMarkdown(editor.getJSON() as DocNode)).not.toThrow();
});

it('keeps other notes writable when the colored item edit is refused in the real workspace session', async () => {
  const originals = {
    'A.md': '- Colored <!-- background: #123456 -->\n- Keep\n',
    'B.md': 'Before B.\n',
    'C.md': 'Before C.\n',
  };
  const ids = {
    'A.md': { id: 'item-background-a', created: 1, order: 0 },
    'B.md': { id: 'item-background-b', created: 2, order: 1 },
    'C.md': { id: 'item-background-c', created: 3, order: 2 },
  };
  const vault = new MemoryVault({
    ...originals,
    '.morrow/workspace.json': JSON.stringify({ version: 1, pages: ids }, null, 1),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }, null, 1),
  });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-background-item'), {
    delayMs: 60_000,
  });
  if (!opened.ok) throw new Error(opened.error);
  let session = opened.value;
  let editor: Editor | null = null;
  try {
    expect(await session.flush()).toBe(true);
    let now = 10;
    let pageEdits = 0;
    const activeEditor = makeEditor(session.getState().docs[ids['A.md'].id], (current) => {
      pageEdits++;
      const result = session.execute({
        type: 'page.setDoc',
        id: ids['A.md'].id,
        doc: current.getJSON() as DocNode,
        now: now++,
      });
      if (!result.ok) throw new Error(result.error);
    });
    editor = activeEditor;
    const start = textPosition(activeEditor, 'Colored');
    activeEditor.commands.setTextSelection({ from: start, to: start + 'Colored'.length });
    activeEditor.view.dispatch(closeHistory(activeEditor.state.tr));
    expect(activeEditor.commands.deleteSelection()).toBe(true);
    expect(activeEditor.commands.setHardBreak()).toBe(true);
    activeEditor.view.dispatch(closeHistory(activeEditor.state.tr));
    expect(activeEditor.commands.setHardBreak()).toBe(true);

    expect(countBreaks(activeEditor)).toBe(1);
    expect(pageEdits).toBe(2);
    expect(() => docToMarkdown(activeEditor.getJSON() as DocNode)).not.toThrow();

    for (const path of ['B.md', 'C.md']) {
      const id = ids[path as 'B.md' | 'C.md'].id;
      const doc = session.getState().docs[id]!;
      const text = path === 'B.md' ? 'After B.' : 'After C.';
      expect(session.execute({ type: 'page.setDoc', id, doc: replaceText(doc, `Before ${path[0]}.`, text), now: now++ }).ok).toBe(
        true,
      );
    }
    expect(await session.flush()).toBe(true);
    expect(vault.text('B.md')).toContain('After B.');
    expect(vault.text('C.md')).toContain('After C.');

    editor.destroy();
    editor = null;
    await session.close();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-background-reopen'), {
      delayMs: 60_000,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    expect(session.unreadable.has(ids['A.md'].id)).toBe(false);
    expect(listBackground(session.getState().docs[ids['A.md'].id]!)).toBe('#123456');
    expect(() => docToMarkdown(session.getState().docs[ids['A.md'].id]!)).not.toThrow();
    expect(textValues(session.getState().docs[ids['B.md'].id]!)).toContain('After B.');
    expect(textValues(session.getState().docs[ids['C.md'].id]!)).toContain('After C.');
  } finally {
    editor?.destroy();
    if (!session.isClosed) await session.close();
  }
});
