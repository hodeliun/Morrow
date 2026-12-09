// @vitest-environment happy-dom
import { DOMParser as ProseMirrorDOMParser, DOMSerializer } from '@tiptap/pm/model';
import { Editor, Node } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import StarterKit from '@tiptap/starter-kit';
import { MarkdownPaste, markdownPastePluginKey } from './MarkdownPaste';
import { NamedControl } from './NamedControl';

const ImageFixture = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  addAttributes: () => ({ src: { default: null } }),
  renderHTML: ({ HTMLAttributes }) => ['img', HTMLAttributes],
  parseHTML: () => [{ tag: 'img[src]' }],
});

const NamedControlWithoutNodeView = NamedControl.extend({
  addNodeView() {
    return null;
  },
});

describe('named control clipboard safety', () => {
  it('literalizes an unlabeled native marker without losing marks, nearby text, or an image', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, ImageFixture, NamedControlWithoutNodeView],
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'before ' },
              {
                type: 'namedControl',
                attrs: { pageId: 'note', controlId: 'owner', label: '' },
                marks: [{ type: 'bold' }],
              },
              { type: 'text', text: ' after', marks: [{ type: 'bold' }] },
            ],
          },
          { type: 'image', attrs: { src: 'fixture.png' } },
        ],
      },
    });
    try {
      const source = editor.state.doc.slice(0);
      const html = document.createElement('div');
      DOMSerializer.fromSchema(editor.schema).serializeFragment(source.content, { document }, html);
      const read = ProseMirrorDOMParser.fromSchema(editor.schema).parseSlice(html);
      let pasted = read;
      editor.view.someProp('transformPasted', (transform) => {
        pasted = transform(pasted, editor.view, false);
      });

      const paragraph = pasted.content.firstChild!;
      expect(paragraph.textContent).toBe('before Control after');
      expect(paragraph.child(1).toJSON()).toMatchObject({
        type: 'text', text: 'Control after', marks: [{ type: 'bold' }],
      });
      expect(pasted.content.child(1).type.name).toBe('image');
      expect(pasted.content.child(1).attrs.src).toBe('fixture.png');
    } finally {
      editor.destroy();
    }
  });

  it('pastes a Markdown control from plain text as its literal label', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, MarkdownPaste.configure({ resolvePage: () => null })],
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    });
    try {
      const pastePlugin = markdownPastePluginKey.get(editor.state);
      const handler = pastePlugin?.spec.props?.handlePaste;
      expect(handler).toBeTypeOf('function');
      if (!pastePlugin || !handler) throw new Error('Markdown paste handler is missing.');
      const text = '## Note\n\n- <span data-morrow-control="foreign">Project owner</span>';
      const event = {
        clipboardData: { types: ['text/plain'], getData: () => text },
      } as unknown as ClipboardEvent;
      expect(handler.call(pastePlugin, editor.view, event, null as never)).toBe(true);
      const pasted = editor.getJSON();
      expect(JSON.stringify(pasted)).not.toContain('namedControl');
      expect(JSON.stringify(pasted)).not.toContain('data-morrow-control');
      expect(JSON.stringify(pasted)).toContain('Project owner');
    } finally {
      editor.destroy();
    }
  });
});
