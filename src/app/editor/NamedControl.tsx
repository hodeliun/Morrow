import { mergeAttributes, Node } from '@tiptap/core';
import type { PageId } from '../../core/model';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { WorkspaceSession } from '../../storage/session';
import { NamedControlNode } from '../components/NamedControl';

interface NamedControlOptions {
  hostPageId: PageId | '';
  hostSession?: WorkspaceSession;
  hostSessionGeneration?: number;
}

export const NamedControl = Node.create<NamedControlOptions>({
  name: 'namedControl',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addOptions() {
    return { hostPageId: '', hostSession: undefined, hostSessionGeneration: undefined };
  },
  addAttributes() {
    return {
      controlId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-morrow-control'),
        renderHTML: (attributes) =>
          attributes.controlId ? { 'data-morrow-control': String(attributes.controlId) } : {},
      },
      pageId: {
        default: this.options.hostPageId || null,
        parseHTML: (element) => element.getAttribute('data-morrow-page-id') ?? '',
        renderHTML: (attributes) =>
          attributes.pageId ? { 'data-morrow-page-id': String(attributes.pageId) } : {},
      },
      label: {
        default: 'Control',
        parseHTML: (element) => element.textContent ?? 'Control',
        renderHTML: () => ({}),
      },
      provisional: {
        default: false,
        parseHTML: (element) => element.getAttribute('data-morrow-control-provisional') === 'true',
        renderHTML: (attributes) =>
          attributes.provisional === true ? { 'data-morrow-control-provisional': 'true' } : {},
      },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-morrow-control]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, { class: 'named-control' }),
      String(node.attrs.label ?? 'Control'),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.label ?? 'Control');
  },
  addNodeView() {
    return ReactNodeViewRenderer(NamedControlNode);
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          transformPasted(slice, view) {
            let hasControl = false;
            const containsControl = (node: ProseMirrorNode) => {
              if (node.type.name === 'namedControl') hasControl = true;
              node.content.forEach(containsControl);
            };
            slice.content.forEach(containsControl);
            return hasControl ? literalizeNamedControls(slice, view) : slice;
          },
        },
      }),
    ];
  },
});

function namedControlLabel(node: ProseMirrorNode): string {
  const label = String(node.attrs.label ?? '');
  return label.trim() ? label : 'Control';
}

function literalizeNamedControls(slice: Slice, view: EditorView): Slice {
  const transform = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isText) return node;
    if (node.type.name === 'namedControl')
      return view.state.schema.text(namedControlLabel(node), node.marks);
    const children: ProseMirrorNode[] = [];
    node.content.forEach((child) => children.push(transform(child)));
    const content = Fragment.fromArray(children);
    return content.eq(node.content) ? node : node.copy(content);
  };
  return new Slice(Fragment.fromArray(slice.content.content.map(transform)), slice.openStart, slice.openEnd);
}
