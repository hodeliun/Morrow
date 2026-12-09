import { mergeAttributes, Node } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { decodeInlineFormulaAttrs, encodeInlineFormulaAttrs } from '../../core/inlineFormula';
import { CalculatedResultNode } from '../components/CalculatedResult';
import { newId } from '../platform/files';

export interface CalculatedResultOptions {
  hostPageId?: string;
}

export const CalculatedResult = Node.create<CalculatedResultOptions>({
  name: 'calculatedResult',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { hostPageId: '' };
  },

  addAttributes() {
    const parse = (field: 'resultId' | 'name' | 'formula', fallback: string) => ({
      default: fallback,
      parseHTML: (element: HTMLElement) =>
        decodeInlineFormulaAttrs(element.getAttribute('data-morrow-result'))?.[field] ?? fallback,
      renderHTML: () => ({}),
    });
    return {
      resultId: parse('resultId', ''),
      pageId: {
        default: this.options.hostPageId ?? '',
        parseHTML: (element: HTMLElement) =>
          decodeInlineFormulaAttrs(element.getAttribute('data-morrow-result'))?.pageId ??
          this.options.hostPageId ??
          '',
        renderHTML: () => ({}),
      },
      name: parse('name', ''),
      formula: parse('formula', ''),
      bindings: {
        default: [],
        parseHTML: (element: HTMLElement) =>
          decodeInlineFormulaAttrs(element.getAttribute('data-morrow-result'))?.bindings ?? [],
        renderHTML: () => ({}),
      },
      outputType: {
        default: 'auto',
        parseHTML: (element: HTMLElement) =>
          decodeInlineFormulaAttrs(element.getAttribute('data-morrow-result'))?.outputType ?? 'auto',
        renderHTML: () => ({}),
      },
      format: {
        default: {},
        parseHTML: (element: HTMLElement) =>
          decodeInlineFormulaAttrs(element.getAttribute('data-morrow-result'))?.format ?? {},
        renderHTML: () => ({}),
      },
      provisional: {
        default: false,
        rendered: false,
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (transactions, oldState, newState) => {
          if (!transactions.some((transaction) => transaction.docChanged)) return null;

          const mapping = new Mapping();
          for (const transaction of transactions) mapping.appendMapping(transaction.mapping);

          const originalPositions = new Map<string, Set<number>>();
          oldState.doc.descendants((node, position) => {
            if (node.type.name !== 'calculatedResult') return;
            const identity = resultIdentity(node.attrs);
            if (!identity) return;
            const mapped = mapping.mapResult(position, 1);
            if (mapped.deleted) return;
            const mappedNode = newState.doc.nodeAt(mapped.pos);
            if (mappedNode?.type.name !== 'calculatedResult' || resultIdentity(mappedNode.attrs) !== identity) return;
            const positions = originalPositions.get(identity) ?? new Set<number>();
            positions.add(mapped.pos);
            originalPositions.set(identity, positions);
          });

          const reservedIdentities = new Set<string>();
          newState.doc.descendants((node) => {
            if (node.type.name === 'calculatedResult') {
              const identity = resultIdentity(node.attrs);
              if (identity) reservedIdentities.add(identity);
            }
          });

          const assignedNew = new Set<string>();
          const updates: Array<{ position: number; node: ProseMirrorNode; resultId: string }> = [];
          newState.doc.descendants((node, position) => {
            if (node.type.name !== 'calculatedResult') return;
            const identity = resultIdentity(node.attrs);
            if (!identity) return;
            if (originalPositions.get(identity)?.has(position)) return;
            if (originalPositions.has(identity) || assignedNew.has(identity)) {
              let resultId = newId();
              let nextIdentity = resultIdentity({ ...node.attrs, resultId });
              while (!nextIdentity || reservedIdentities.has(nextIdentity)) {
                resultId = newId();
                nextIdentity = resultIdentity({ ...node.attrs, resultId });
              }
              reservedIdentities.add(nextIdentity);
              updates.push({ position, node, resultId });
              return;
            }
            assignedNew.add(identity);
          });
          if (!updates.length) return null;

          const transaction = newState.tr;
          for (const update of updates)
            transaction.setNodeMarkup(update.position, undefined, { ...update.node.attrs, resultId: update.resultId });
          return transaction.setMeta('addToHistory', false);
        },
      }),
    ];
  },

  parseHTML() {
    return [{ tag: 'span[data-morrow-result]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const encoded = encodeInlineFormulaAttrs({
      resultId: node.attrs.resultId,
      pageId: node.attrs.pageId,
      name: node.attrs.name,
      formula: node.attrs.formula,
      bindings: node.attrs.bindings,
      outputType: node.attrs.outputType,
      format: node.attrs.format,
    });
    return [
      'span',
      mergeAttributes(HTMLAttributes, encoded ? { 'data-morrow-result': encoded } : {}),
      String(node.attrs.name ?? ''),
    ];
  },

  renderText({ node }) {
    return String(node.attrs.name ?? '');
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalculatedResultNode, {
      as: 'span',
      className: 'calculated-result-node',
    });
  },
});

function resultIdentity(attrs: Record<string, unknown>): string | null {
  const pageId = attrs.pageId;
  const resultId = attrs.resultId;
  if (typeof pageId !== 'string' || !pageId || typeof resultId !== 'string' || !resultId) return null;
  return JSON.stringify([pageId, resultId]);
}
