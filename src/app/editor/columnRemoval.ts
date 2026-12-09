import { Fragment } from '@tiptap/pm/model';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { Selection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { parseLegacyColumnWidths } from '../../core/columnWidths';
import { COLORS } from '../../core/model';
import type { DocNode } from '../../core/model';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import { columnAt } from './ColumnGrip';

export interface ColumnRemovalTarget {
  readonly columnsPosition: number;
  readonly index: number;
  readonly columns: ProseMirrorNode;
  readonly column: ProseMirrorNode;
}

/** The block under a menu request, provided it belongs to a currently valid layout. */
export function columnRemovalTargetAt(state: EditorState, position: number): ColumnRemovalTarget | null {
  if (!Number.isInteger(position) || position < 0 || position >= state.doc.content.size) return null;
  const found = columnAt(state, position);
  if (
    !found ||
    found.columns.type.name !== 'columns' ||
    found.columns.childCount < 2 ||
    found.columns.childCount > 7 ||
    found.columns.child(found.index).type.name !== 'column'
  ) {
    return null;
  }
  const widths = found.columns.attrs.widths;
  if (widths !== null && widths !== undefined && !parseLegacyColumnWidths(widths, found.columns.childCount))
    return null;
  return {
    columnsPosition: found.at,
    index: found.index,
    columns: found.columns,
    column: found.columns.child(found.index),
  };
}

function hasOnlyDefaultAttributes(node: ProseMirrorNode): boolean {
  return Object.values(node.attrs).every((value) => value === null || value === undefined);
}

/** Only the plain empty paragraph created for a default column can disappear without a preview. */
export function isDefaultEmptyColumn(column: ProseMirrorNode): boolean {
  if (column.type.name !== 'column' || column.childCount !== 1 || !hasOnlyDefaultAttributes(column))
    return false;
  const paragraph = column.firstChild;
  return Boolean(
    paragraph &&
    paragraph.type.name === 'paragraph' &&
    paragraph.content.size === 0 &&
    hasOnlyDefaultAttributes(paragraph),
  );
}

/** Paragraph metadata needs a Markdown representation before its column content can be moved. */
export function hasUnrepresentableParagraphContent(column: ProseMirrorNode): boolean {
  let unrepresentable = false;
  column.descendants((node) => {
    if (node.type.name !== 'paragraph') return;
    let whitespaceOnlyText = node.childCount > 0;
    node.forEach((child) => {
      if (!child.isText || child.text?.trim()) whitespaceOnlyText = false;
    });
    const blockId = node.attrs.blockId;
    if (
      blockId !== null &&
      blockId !== undefined &&
      (typeof blockId !== 'string' ||
        !/^[A-Za-z0-9-]{1,64}$/.test(blockId) ||
        node.content.size === 0 ||
        whitespaceOnlyText)
    ) {
      unrepresentable = true;
      return false;
    }
    for (const [key, value] of Object.entries(node.attrs)) {
      if (value === null || value === undefined) continue;
      if (key === 'blockId') continue;
      const serializableBackground =
        key === 'backgroundColor' &&
        typeof value === 'string' &&
        (COLORS as readonly string[]).includes(value);
      const serializableAlignment =
        key === 'align' && (value === 'center' || value === 'right' || value === 'justify');
      const serializableEmbedTitle = key === 'embedTitle' && value === false && node.content.size > 0;
      if (serializableBackground || serializableAlignment || serializableEmbedTitle) {
        continue;
      }
      unrepresentable = true;
      return false;
    }
  });
  return unrepresentable;
}

type FileReference = { fileId: string; name: string; image: boolean };

function addUniqueMapping(map: Map<string, string | null>, key: string, id: string): void {
  if (!key) return;
  if (map.has(key) && map.get(key) !== id) map.set(key, null);
  else map.set(key, id);
}

function visitNodes(document: ProseMirrorNode, visit: (node: ProseMirrorNode) => void): void {
  visit(document);
  document.forEach((child) => visitNodes(child, visit));
}

function nodeAtPath(document: ProseMirrorNode, path: readonly number[]): ProseMirrorNode | null {
  let node = document;
  for (const index of path) {
    if (index < 0 || index >= node.childCount) return null;
    node = node.child(index);
  }
  return node;
}

function sequenceMatchesAt(
  document: ProseMirrorNode,
  parentPath: readonly number[],
  index: number,
  sequence: readonly ProseMirrorNode[],
): boolean {
  if (sequence.length === 0) return true;
  const parent = nodeAtPath(document, parentPath);
  if (!parent || index < 0 || index + sequence.length > parent.childCount) return false;
  return sequence.every((node, offset) => parent.child(index + offset).eq(node));
}

function documentRoundTrips(
  state: EditorState,
  document: ProseMirrorNode,
  affectedBlocks: readonly ProseMirrorNode[],
  parentPath: readonly number[],
  affectedIndex: number,
): boolean {
  const files = new Map<string, FileReference | null>();
  const pageTargets = new Map<string, string | null>();
  const markdownPageTargets = new Map<string, string | null>();
  const addFile = (key: string, file: FileReference) => {
    if (!key) return;
    const current = files.get(key);
    if (files.has(key) && JSON.stringify(current) !== JSON.stringify(file)) files.set(key, null);
    else files.set(key, file);
  };

  const addReferences = (node: ProseMirrorNode) => {
    const fileId = node.attrs.fileId;
    if (typeof fileId === 'string') {
      const image = node.type.name === 'image';
      const name = String(image ? (node.attrs.alt ?? 'image') : (node.attrs.name ?? 'file'));
      addFile(fileId, { fileId, name, image });
    }
    if (node.type.name === 'pageLink' && typeof node.attrs.id === 'string') {
      const target =
        typeof node.attrs.target === 'string'
          ? node.attrs.target
          : typeof node.attrs.label === 'string'
            ? node.attrs.label
            : '';
      addUniqueMapping(pageTargets, target, node.attrs.id);
      addUniqueMapping(pageTargets, target.split('#', 1)[0]!, node.attrs.id);
      if (typeof node.attrs.markdownHref === 'string') {
        addUniqueMapping(markdownPageTargets, node.attrs.markdownHref, node.attrs.id);
      }
    }
    for (const mark of node.marks) {
      if (mark.type.name !== 'link') continue;
      const fileRef = mark.attrs.fileRef;
      if (
        typeof mark.attrs.href === 'string' &&
        fileRef &&
        typeof fileRef.fileId === 'string' &&
        typeof fileRef.name === 'string' &&
        typeof fileRef.image === 'boolean'
      ) {
        addFile(mark.attrs.href, {
          fileId: fileRef.fileId,
          name: fileRef.name,
          image: fileRef.image,
        });
      }
    }
  };
  for (const block of affectedBlocks) visitNodes(block, addReferences);

  try {
    const markdown = docToMarkdown(document.toJSON() as DocNode, { filePath: (fileId) => fileId });
    const reopened = markdownToDoc(markdown, {
      resolveFile: (href) => files.get(href) ?? null,
      resolvePage: (target) => pageTargets.get(target) ?? null,
      resolveLink: (href) => pageTargets.get(href) ?? null,
      resolveMarkdownPageLink: (href) => markdownPageTargets.get(href) ?? null,
    });
    const roundTripped = state.schema.nodeFromJSON(reopened);
    return (
      sequenceMatchesAt(document, parentPath, affectedIndex, affectedBlocks) &&
      sequenceMatchesAt(roundTripped, parentPath, affectedIndex, affectedBlocks)
    );
  } catch {
    return false;
  }
}

/** Build a single history event after checking the target identity and resulting parent content. */
export function createPreservingColumnRemovalTransaction(
  state: EditorState,
  target: ColumnRemovalTarget,
): Transaction | null {
  if (
    !Number.isInteger(target.columnsPosition) ||
    target.columnsPosition < 0 ||
    !Number.isInteger(target.index) ||
    target.index < 0 ||
    target.index >= target.columns.childCount
  ) {
    return null;
  }
  const currentColumns = state.doc.nodeAt(target.columnsPosition);
  if (
    currentColumns !== target.columns ||
    currentColumns.type.name !== 'columns' ||
    currentColumns.childCount < 2 ||
    currentColumns.childCount > 7 ||
    currentColumns.child(target.index) !== target.column
  ) {
    return null;
  }
  const $group = state.doc.resolve(target.columnsPosition);
  if ($group.nodeAfter !== currentColumns) return null;

  const widths = currentColumns.attrs.widths;
  if (widths !== null && widths !== undefined && !parseLegacyColumnWidths(widths, currentColumns.childCount))
    return null;

  const remaining = Array.from({ length: currentColumns.childCount }, (_unused, index) => index)
    .filter((index) => index !== target.index)
    .map((index) => currentColumns.child(index));
  const movedColumns = remaining.length === 1 ? [target.column, remaining[0]!] : [target.column];
  if (movedColumns.some((column) => hasUnrepresentableParagraphContent(column))) return null;
  const removedBlocks: ProseMirrorNode[] = [];
  if (!isDefaultEmptyColumn(target.column)) target.column.forEach((child) => removedBlocks.push(child));

  let replacement: ProseMirrorNode[];
  let affectedBlocks: ProseMirrorNode[];
  if (remaining.length >= 2) {
    let nextWidths: string | null = null;
    if (typeof widths === 'string') {
      const tokens = widths.split(',');
      tokens.splice(target.index, 1);
      const candidate = tokens.join(',');
      if (!parseLegacyColumnWidths(candidate, remaining.length)) return null;
      nextWidths = candidate;
    }
    const nextColumns = currentColumns.type.createChecked(
      { ...currentColumns.attrs, widths: nextWidths },
      remaining,
    );
    affectedBlocks = removedBlocks;
    replacement = [nextColumns, ...removedBlocks];
  } else {
    const survivorBlocks: ProseMirrorNode[] = [];
    remaining[0]!.forEach((child) => survivorBlocks.push(child));
    replacement = [...survivorBlocks, ...removedBlocks];
    affectedBlocks = replacement;
  }

  const fragment = Fragment.fromArray(replacement);
  if (!$group.parent.canReplace($group.index(), $group.index() + 1, fragment)) return null;

  const tr = closeHistory(state.tr).replaceWith(
    target.columnsPosition,
    target.columnsPosition + currentColumns.nodeSize,
    fragment,
  );
  const parentPath = Array.from({ length: $group.depth }, (_unused, depth) => $group.index(depth));
  const affectedIndex = $group.index() + (remaining.length >= 2 ? 1 : 0);
  if (!documentRoundTrips(state, tr.doc, affectedBlocks, parentPath, affectedIndex)) return null;
  return tr
    .setSelection(Selection.near(tr.doc.resolve(Math.min(target.columnsPosition, tr.doc.content.size)), 1))
    .scrollIntoView();
}
