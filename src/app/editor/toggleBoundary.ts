import { findUnknownTypes } from '../../core/doc';
import { markdownToDoc } from '../../core/markdown/parse';
import { docToMarkdown } from '../../core/markdown/serialize';
import type { DocNode } from '../../core/model';
import { isToggleBoundary, matchesToggleBoundary, toggleBoundaryContentHash } from '../../core/markdown/toggleBoundary';
import type { ToggleBoundary } from '../../core/markdown/toggleBoundary';

export function createToggleBoundary(open: boolean, blocks: DocNode[]): ToggleBoundary | null {
  const content = withoutEmptyTogglePlaceholder(blocks);
  const markdown = reversibleBlocksMarkdown(content);
  if (markdown === null) return null;
  const boundary: ToggleBoundary = {
    open,
    blockCount: content.length,
    contentHash: toggleBoundaryContentHash(markdown),
  };
  return isToggleBoundary(boundary) ? boundary : null;
}

export function matchesToggleBoundaryBlocks(boundary: unknown, blocks: DocNode[]): boundary is ToggleBoundary {
  if (!isToggleBoundary(boundary)) return false;
  const content = withoutEmptyTogglePlaceholder(blocks);
  const markdown = reversibleBlocksMarkdown(content);
  return markdown !== null && matchesToggleBoundary(boundary, content.length, markdown);
}

function reversibleBlocksMarkdown(blocks: DocNode[]): string | null {
  const doc: DocNode = { type: 'doc', content: blocks };
  if (findUnknownTypes(doc).length > 0) return null;
  try {
    // Fingerprint page links by identity rather than the display title, which may change on rename.
    const identityTarget = (id: string) => `morrow-page-${encodeURIComponent(id)}`;
    const markdown = docToMarkdown(doc, {
      linkTarget: identityTarget,
      titleOf: identityTarget,
      markdownLinkTarget: (id) => `morrow-page/${encodeURIComponent(id)}`,
    });
    const parsed = markdownToDoc(markdown);
    const parsedBlocks = parsed.content ?? [];
    const parsedCount =
      markdown === '' &&
      parsedBlocks.length === 1 &&
      parsedBlocks[0]?.type === 'paragraph' &&
      !(parsedBlocks[0].content ?? []).length
        ? 0
        : parsedBlocks.length;
    if (
      parsedCount !== blocks.length ||
      findUnknownTypes(parsed).length > 0 ||
      docToMarkdown(parsed) !== markdown
    ) {
      return null;
    }
    return markdown;
  } catch {
    return null;
  }
}

function withoutEmptyTogglePlaceholder(blocks: DocNode[]): DocNode[] {
  // The editor supplies this empty paragraph for an otherwise empty detailsContent node.
  if (blocks.length !== 1) return blocks;
  const [block] = blocks;
  if (
    block?.type !== 'paragraph' ||
    (block.content ?? []).length !== 0 ||
    (block.marks ?? []).length !== 0 ||
    Object.values(block.attrs ?? {}).some((value) => value !== null && value !== undefined)
  ) {
    return blocks;
  }
  return [];
}
