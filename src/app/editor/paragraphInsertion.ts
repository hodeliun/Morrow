import { closeHistory } from '@tiptap/pm/history';
import { Fragment } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';

export type ParagraphInsertionSide = 'before' | 'after';

export interface ParagraphInsertionTarget {
  readonly position: number;
  readonly at: number;
  readonly side: ParagraphInsertionSide;
  readonly node: ProseMirrorNode;
  readonly parent: ProseMirrorNode;
  readonly index: number;
}

/** A menu target that can take a paragraph beside it in the same container. */
export function paragraphInsertionTargetAt(
  state: EditorState,
  position: number,
  side: ParagraphInsertionSide,
): ParagraphInsertionTarget | null {
  if (!Number.isInteger(position) || position < 0 || position >= state.doc.content.size) return null;
  const node = state.doc.nodeAt(position);
  if (!node || (node.type.name !== 'image' && node.type.name !== 'columns')) return null;

  const $target = state.doc.resolve(position);
  if ($target.nodeAfter !== node) return null;
  const parent = $target.parent;
  const index = $target.index();
  if (parent.child(index) !== node) return null;

  const paragraph = state.schema.nodes.paragraph?.create();
  const insertIndex = index + (side === 'after' ? 1 : 0);
  if (!paragraph || !parent.canReplace(insertIndex, insertIndex, Fragment.from(paragraph))) return null;

  return {
    position,
    at: side === 'before' ? position : position + node.nodeSize,
    side,
    node,
    parent,
    index,
  };
}

/** Recheck the exact target and build one history event with the caret in the new paragraph. */
export function createParagraphInsertionTransaction(
  state: EditorState,
  target: ParagraphInsertionTarget,
): Transaction | null {
  const current = paragraphInsertionTargetAt(state, target.position, target.side);
  if (
    !current ||
    current.node !== target.node ||
    current.parent !== target.parent ||
    current.index !== target.index ||
    current.at !== target.at
  ) {
    return null;
  }

  const paragraph = state.schema.nodes.paragraph?.create();
  if (!paragraph) return null;
  const tr = closeHistory(state.tr).insert(target.at, paragraph);
  tr.setSelection(TextSelection.create(tr.doc, target.at + 1));
  return tr.scrollIntoView();
}
