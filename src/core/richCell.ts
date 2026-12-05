import { docToPlainText, inlineText, walk, validateDoc } from './doc';
import { scanMarkdownDestination } from './markdown/markdownLinkDestination';
import { markdownToDoc } from './markdown/parse';
import { docToMarkdown } from './markdown/serialize';
import { emptyDoc } from './model';
import type { DocMark, DocNode, PropType } from './model';
import { isVaultImageFile, validateVaultFilePath, vaultFileLabel } from './vaultFiles';

export const MAX_RICH_CELL_LENGTH = 10_000;

export function isRichTextPropType(type: PropType | string): type is 'richText' {
  return type === 'richText';
}

export type RichLinkCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: 'empty' | 'unsafe' };

const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * Validates external/contact link URLs for rich cell content.
 * Allows http:, https:, mailto:, and tel:; blocks javascript:, data:, file:, vbscript:, blob:, and malformed URIs.
 */
export function validateSafeRichLinkHref(raw: string): RichLinkCheck {
  if (/[\0\r\n\t]/.test(raw)) return { ok: false, reason: 'unsafe' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (!ALLOWED_LINK_PROTOCOLS.has(protocol)) return { ok: false, reason: 'unsafe' };
    if (protocol === 'mailto:') {
      const addr = trimmed.slice(7).trim();
      if (!addr || /[\s<>()[\]\\,;:"'?&#/]/.test(addr) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
        return { ok: false, reason: 'unsafe' };
      }
      return { ok: true, value: `mailto:${addr}` };
    }
    if (protocol === 'tel:') {
      const stripped = trimmed.slice(4).trim();
      if (/[a-z]/i.test(stripped)) return { ok: false, reason: 'unsafe' };
      const dial = `${stripped.startsWith('+') ? '+' : ''}${stripped.replace(/\D/g, '')}`;
      if (!/^\+?\d{2,20}$/.test(dial)) return { ok: false, reason: 'unsafe' };
      return { ok: true, value: `tel:${dial}` };
    }
    return { ok: true, value: trimmed };
  } catch {
    return { ok: false, reason: 'unsafe' };
  }
}

export function parseRichCellDoc(markdown: string): DocNode {
  if (!markdown || !markdown.trim()) return emptyDoc();
  return markdownToDoc(markdown, {
    resolveFile: (href) => {
      const checked = validateVaultFilePath(href);
      if (!checked.ok || !isVaultImageFile(checked.value)) return null;
      return {
        fileId: checked.value,
        name: vaultFileLabel(checked.value),
        image: true,
      };
    },
  });
}

export type RichCellValidationReason = 'too-long' | 'unsafe-link' | 'unsafe-image' | 'unsupported';

export type RichCellValidationResult =
  | { readonly ok: true; readonly value: string; readonly doc: DocNode }
  | { readonly ok: false; readonly reason: RichCellValidationReason };

function imageNodeVaultPath(node: DocNode): string {
  if (typeof node.attrs?.fileId === 'string' && node.attrs.fileId) return node.attrs.fileId;
  if (typeof node.attrs?.src === 'string' && node.attrs.src) return node.attrs.src;
  return '';
}

function linkHrefFromMark(mark: DocMark): string {
  return typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
}

export function validateRichCellDoc(doc: DocNode): { readonly ok: true } | { readonly ok: false; readonly reason: RichCellValidationReason } {
  const structural = validateDoc(doc);
  if (!structural.ok) return { ok: false, reason: 'unsupported' };

  let issue: RichCellValidationReason | null = null;
  walk(doc, (node) => {
    if (issue) return false;
    if (node.type === 'webEmbed' || node.type === 'polarisDadosView') {
      issue = 'unsupported';
      return false;
    }
    if (node.type === 'image') {
      const rawPath = imageNodeVaultPath(node);
      const checked = validateVaultFilePath(rawPath);
      if (!checked.ok || !isVaultImageFile(checked.value)) {
        issue = 'unsafe-image';
        return false;
      }
    }
    if (node.type === 'linkMention' || node.type === 'bookmark') {
      const href = typeof node.attrs?.href === 'string' ? node.attrs.href : '';
      if (!validateSafeRichLinkHref(href).ok) {
        issue = 'unsafe-link';
        return false;
      }
    }
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') {
        const href = linkHrefFromMark(mark);
        if (!validateSafeRichLinkHref(href).ok) {
          issue = 'unsafe-link';
          return false;
        }
      }
    }
  });

  if (issue) return { ok: false, reason: issue };
  return { ok: true };
}

function scanMarkdownLinkAndImageSafety(markdown: string): RichCellValidationReason | null {
  for (let i = 0; i < markdown.length - 1; i++) {
    if (markdown[i] !== ']' || markdown[i + 1] !== '(') continue;
    // Skip escaped closing bracket `\]`
    let backslashes = 0;
    for (let b = i - 1; b >= 0 && markdown[b] === '\\'; b--) backslashes++;
    if (backslashes % 2 === 1) continue;

    // Locate matching `[` on the same block/line sequence
    let depth = 0;
    let openBracket = -1;
    for (let j = i - 1; j >= 0; j--) {
      const ch = markdown[j]!;
      if (ch === ']') depth++;
      else if (ch === '[') {
        if (depth === 0) {
          openBracket = j;
          break;
        }
        depth--;
      }
    }
    if (openBracket < 0) continue;

    const scan = scanMarkdownDestination(markdown, i + 1, 16_384);
    if (!scan) continue;
    const dest = markdown.slice(scan.start, scan.end).trim();
    const isImage = openBracket > 0 && markdown[openBracket - 1] === '!';
    if (isImage) {
      const checked = validateVaultFilePath(dest);
      if (!checked.ok || !isVaultImageFile(checked.value)) return 'unsafe-image';
    } else {
      if (!validateSafeRichLinkHref(dest).ok) return 'unsafe-link';
    }
  }
  return null;
}

export function validateRichCellMarkdown(markdown: string): RichCellValidationResult {
  if (markdown.length > MAX_RICH_CELL_LENGTH) {
    return { ok: false, reason: 'too-long' };
  }
  const syntaxIssue = scanMarkdownLinkAndImageSafety(markdown);
  if (syntaxIssue) {
    return { ok: false, reason: syntaxIssue };
  }
  const doc = parseRichCellDoc(markdown);
  const checked = validateRichCellDoc(doc);
  if (!checked.ok) return checked;
  return { ok: true, value: markdown, doc };
}

export function richCellImagePaths(markdown: string): string[] {
  if (!markdown || !markdown.trim()) return [];
  const doc = parseRichCellDoc(markdown);
  const paths = new Set<string>();
  walk(doc, (node) => {
    if (node.type !== 'image') return;
    const raw = imageNodeVaultPath(node);
    const checked = validateVaultFilePath(raw);
    if (checked.ok) paths.add(checked.value);
  });
  return [...paths];
}

export interface RichCellSummary {
  readonly hasContent: boolean;
  readonly preview: string;
  readonly paragraphCount: number;
  readonly listCount: number;
  readonly imageCount: number;
  readonly linkCount: number;
}

export function summarizeRichCell(markdown: string): RichCellSummary {
  if (!markdown || !markdown.trim()) {
    return {
      hasContent: false,
      preview: '',
      paragraphCount: 0,
      listCount: 0,
      imageCount: 0,
      linkCount: 0,
    };
  }
  const doc = parseRichCellDoc(markdown);
  let paragraphCount = 0;
  let listCount = 0;
  let imageCount = 0;
  let linkCount = 0;
  const parts: string[] = [];

  for (const node of doc.content ?? []) {
    if (node.type === 'paragraph') {
      const text = inlineText(node).trim();
      if (text) {
        paragraphCount += 1;
        parts.push(text);
      }
    } else if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
      listCount += 1;
      const items = (node.content ?? []).map((item, idx) => {
        const itemText = (item.content ?? []).map((child) => inlineText(child).trim()).filter(Boolean).join(' ');
        if (!itemText) return '';
        return node.type === 'orderedList' ? `${idx + 1}. ${itemText}` : `• ${itemText}`;
      }).filter(Boolean);
      if (items.length > 0) parts.push(items.join(' · '));
    } else if (node.type === 'image') {
      imageCount += 1;
      const rawPath = imageNodeVaultPath(node);
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
      const label = alt || (rawPath ? vaultFileLabel(rawPath) : 'image');
      parts.push(`[${label}]`);
    } else {
      const fallback = docToPlainText({ type: 'doc', content: [node] }).trim();
      if (fallback) parts.push(fallback);
    }
  }

  walk(doc, (node) => {
    if (node.type === 'linkMention' || node.type === 'bookmark') linkCount += 1;
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link') linkCount += 1;
    }
  });

  const preview = parts.join(' ').replace(/\s+/g, ' ').trim();
  return {
    hasContent: preview.length > 0 || imageCount > 0,
    preview,
    paragraphCount,
    listCount,
    imageCount,
    linkCount,
  };
}

export function richCellPlainText(markdown: string): string {
  if (!markdown || !markdown.trim()) return '';
  const doc = parseRichCellDoc(markdown);
  const lines: string[] = [];
  const visit = (node: DocNode) => {
    if (node.type === 'paragraph' || node.type === 'heading') {
      const text = inlineText(node).trim();
      if (text) lines.push(text);
      return;
    }
    if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
      for (const item of node.content ?? []) {
        const itemText = (item.content ?? []).map((child) => inlineText(child).trim()).filter(Boolean).join(' ');
        if (itemText) lines.push(itemText);
      }
      return;
    }
    if (node.type === 'image') {
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
      const rawPath = imageNodeVaultPath(node);
      const label = alt || (rawPath ? vaultFileLabel(rawPath) : '');
      if (label) lines.push(label);
      return;
    }
    for (const child of node.content ?? []) visit(child);
  };
  visit(doc);
  if (lines.length > 0) return lines.join('\n');
  return docToPlainText(doc).trim();
}

export function richCellSearchableText(markdown: string): string {
  if (!markdown || !markdown.trim()) return '';
  const doc = parseRichCellDoc(markdown);
  const tokens: string[] = [];
  const plain = richCellPlainText(markdown);
  if (plain) tokens.push(plain);
  walk(doc, (node) => {
    if (node.type === 'image') {
      const rawPath = imageNodeVaultPath(node);
      if (rawPath) tokens.push(rawPath, vaultFileLabel(rawPath));
    }
    if (node.type === 'linkMention' || node.type === 'bookmark') {
      if (typeof node.attrs?.href === 'string') tokens.push(node.attrs.href);
    }
    for (const mark of node.marks ?? []) {
      if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
        tokens.push(mark.attrs.href);
      }
    }
  });
  return [...new Set(tokens)].join(' ');
}

export type RichCellBlock =
  | { readonly id: string; readonly kind: 'paragraph'; readonly text: string }
  | { readonly id: string; readonly kind: 'bulletList'; readonly items: readonly string[] }
  | { readonly id: string; readonly kind: 'orderedList'; readonly items: readonly string[] }
  | { readonly id: string; readonly kind: 'image'; readonly path: string; readonly alt: string };

function serializeInlineBlocks(nodes: DocNode[]): string {
  return docToMarkdown({ type: 'doc', content: nodes }, { filePath: (id) => id }).trim();
}

export function richCellBlocksFromMarkdown(markdown: string, newId: () => string): RichCellBlock[] {
  if (!markdown || !markdown.trim()) return [];
  const doc = parseRichCellDoc(markdown);
  const blocks: RichCellBlock[] = [];

  for (const node of doc.content ?? []) {
    if (node.type === 'paragraph') {
      const text = serializeInlineBlocks([node]);
      if (text) blocks.push({ id: newId(), kind: 'paragraph', text });
    } else if (node.type === 'bulletList' || node.type === 'taskList') {
      const items = (node.content ?? [])
        .map((item) => serializeInlineBlocks(item.content ?? []))
        .filter(Boolean);
      blocks.push({ id: newId(), kind: 'bulletList', items: items.length > 0 ? items : [''] });
    } else if (node.type === 'orderedList') {
      const items = (node.content ?? [])
        .map((item) => serializeInlineBlocks(item.content ?? []))
        .filter(Boolean);
      blocks.push({ id: newId(), kind: 'orderedList', items: items.length > 0 ? items : [''] });
    } else if (node.type === 'image') {
      blocks.push({
        id: newId(),
        kind: 'image',
        path: imageNodeVaultPath(node),
        alt: typeof node.attrs?.alt === 'string' ? node.attrs.alt : '',
      });
    } else {
      const text = serializeInlineBlocks([node]);
      if (text) blocks.push({ id: newId(), kind: 'paragraph', text });
    }
  }

  return blocks;
}

function parseSingleParagraphContent(line: string): DocNode[] {
  const parsed = parseRichCellDoc(line);
  const first = parsed.content?.[0];
  if (first?.type === 'paragraph') return first.content ?? [];
  const text = docToPlainText(parsed).trim();
  return text ? [{ type: 'text', text }] : [];
}

export function richCellDocFromBlocks(blocks: readonly RichCellBlock[]): DocNode {
  const content: DocNode[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const trimmed = block.text.trim();
      if (!trimmed) continue;
      const parsed = parseRichCellDoc(trimmed);
      for (const node of parsed.content ?? []) content.push(node);
    } else if (block.kind === 'bulletList' || block.kind === 'orderedList') {
      const lines = block.items.map((item) => item.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      const items: DocNode[] = lines.map((line) => ({
        type: 'listItem',
        content: [{ type: 'paragraph', content: parseSingleParagraphContent(line) }],
      }));
      content.push(
        block.kind === 'orderedList'
          ? { type: 'orderedList', attrs: { start: 1 }, content: items }
          : { type: 'bulletList', content: items },
      );
    } else if (block.kind === 'image') {
      const rawPath = block.path.trim();
      if (!rawPath) continue;
      const checked = validateVaultFilePath(rawPath);
      const alt = block.alt.replace(/[[\]\r\n]/g, ' ').trim();
      if (checked.ok && isVaultImageFile(checked.value)) {
        content.push({ type: 'image', attrs: { fileId: checked.value, alt } });
      } else {
        content.push({ type: 'image', attrs: { fileId: null, src: rawPath, alt } });
      }
    }
  }
  return content.length > 0 ? { type: 'doc', content } : emptyDoc();
}

export type RichCellSerializeResult =
  | { readonly ok: true; readonly markdown: string; readonly doc: DocNode }
  | { readonly ok: false; readonly reason: RichCellValidationReason };

export function serializeRichCellBlocks(blocks: readonly RichCellBlock[]): RichCellSerializeResult {
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const issue = scanMarkdownLinkAndImageSafety(block.text);
      if (issue) return { ok: false, reason: issue };
    } else if (block.kind === 'bulletList' || block.kind === 'orderedList') {
      for (const item of block.items) {
        const issue = scanMarkdownLinkAndImageSafety(item);
        if (issue) return { ok: false, reason: issue };
      }
    }
  }
  const doc = richCellDocFromBlocks(blocks);
  const docValidation = validateRichCellDoc(doc);
  if (!docValidation.ok) return docValidation;
  const markdown = docToMarkdown(doc, { filePath: (id) => id }).trim();
  if (markdown.length > MAX_RICH_CELL_LENGTH) {
    return { ok: false, reason: 'too-long' };
  }
  return { ok: true, markdown, doc };
}

export function formatRichLinkMarkdown(label: string, href: string): { readonly ok: true; readonly markdown: string } | { readonly ok: false; readonly reason: 'empty' | 'unsafe' } {
  const checked = validateSafeRichLinkHref(href);
  if (!checked.ok) return checked;
  const cleanLabel = label.replace(/[\r\n]+/g, ' ').replaceAll('[', '(').replaceAll(']', ')').trim() || checked.value;
  return { ok: true, markdown: `[${cleanLabel}](${checked.value})` };
}
