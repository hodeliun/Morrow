// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { DocNode } from '../../core/model';
import { docToMarkdown } from '../../core/markdown/serialize';
import { BLOCK_ITEMS, slashItems } from './SlashCommand';
import { listenForNamedControlConfiguration } from './namedControlRequests';

const TestControl = Node.create({
  name: 'namedControl',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({
    controlId: { default: null },
    pageId: { default: null },
    label: { default: 'Control' },
    provisional: { default: false },
  }),
  renderHTML: ({ node }) => ['span', { 'data-morrow-control': node.attrs.controlId }, String(node.attrs.label)],
});

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = '';
});

describe('named text control insertion', () => {
  it('offers the control in the slash menu and requests configuration for a provisional marker', () => {
    const item = BLOCK_ITEMS.find((candidate) => candidate.id === 'namedControl');
    expect(item).toMatchObject({ title: 'Text control' });
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl],
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    });
    item!.run(editor, { from: 1, to: 1 }, {
      createChild: () => null,
      hostPageId: 'note-1',
      canCreateNamedControl: () => true,
    });

    const marker = editor.getJSON().content?.[0]?.content?.[0] as { attrs?: Record<string, unknown>; type?: string } | undefined;
    expect(marker).toMatchObject({
      type: 'namedControl',
      attrs: { pageId: 'note-1', provisional: true },
    });
    const label = String(marker?.attrs?.label);
    const received: string[] = [];
    const dispose = listenForNamedControlConfiguration(editor, 'note-1', String(marker?.attrs?.controlId), (request) => {
      received.push(request.type);
    });
    expect(received).toEqual(['text']);
    dispose();

    const pendingMarkdown = docToMarkdown(editor.getJSON() as DocNode);
    expect(pendingMarkdown).toContain(label);
    expect(pendingMarkdown).not.toContain('data-morrow-control');
    editor.commands.deleteRange({ from: 1, to: 2 });
    expect(docToMarkdown(editor.getJSON() as DocNode)).not.toContain('data-morrow-control');
  });

  it('hides the control from an ineligible slash menu and refuses stale creation requests', () => {
    expect(slashItems('text control', false).some((candidate) => candidate.id === 'namedControl')).toBe(false);
    expect(slashItems('text control', true).some((candidate) => candidate.id === 'namedControl')).toBe(true);

    const item = BLOCK_ITEMS.find((candidate) => candidate.id === 'namedControl');
    if (!item) throw new Error('The text control slash item was not registered.');
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, TestControl],
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    });
    item.run(editor, { from: 1, to: 1 }, {
      createChild: () => null,
      hostPageId: 'note-1',
      canCreateNamedControl: () => false,
    });

    expect(editor.getJSON().content?.[0]?.content ?? []).toEqual([]);
  });
});
