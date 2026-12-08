import { REPEAT_MARK } from '../repeat';
import { BACKGROUND_HEX, TEXT_HEX, validEditorColor } from '../model';
import type { ColorName, DocMark, DocNode, EditorColorValue, PageId } from '../model';
import { encodePolarisDadosViewMarker, polarisDadosViewDocIssue } from '../polarisDadosView';
import { scanMarkdownDestination } from './markdownLinkDestination';
import { parseLegacyColumnWidths } from '../columnWidths';
import { imageWidthPercent } from '../imageSizing';
import { imageMarkerComment, imageMarkerFromMetadata, legacyImageMarkerHasWidth } from './imageMarker';
import { encodeInlineFormulaAttrs } from '../inlineFormula';
import { validPageIcon } from '../icons';
import { formatBlockBackgroundMarker, formatHexHeadingBackgroundMarker } from './blockBackground';
import { formatToggleBoundaryMarker } from './toggleBoundary';
import { hasUnrepresentableEmptyParagraph } from './emptyParagraphRepresentability';

export interface SerializeOptions {
  // current title for a linked page, null keeps the stored label
  titleOf?: (id: PageId) => string | null;
  // how a wiki link names its page, a file name or a vault path, defaults to the title
  linkTarget?: (id: PageId) => string | null;
  // current path for a Markdown page link, relative to the source note unless root-relative
  markdownLinkTarget?: (id: PageId, originalHref: string) => string | null;
  // relative path an exported file is written to, null when it is not exported
  filePath?: (fileId: string) => string | null;
}

export class UnrepresentableMarkdownError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'UnrepresentableMarkdownError';
  }
}

const MARK_ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'highlight', 'textColor'];
const hexOf = (palette: Record<ColorName, string>, mark: DocMark): string | null => {
  const color = validEditorColor(mark.attrs?.color);
  return color ? (color.startsWith('#') ? color : palette[color as ColorName]) : null;
};
const MARK_OPEN: Record<string, (mark: DocMark) => string> = {
  link: () => '[',
  bold: () => '**',
  italic: () => '*',
  strike: () => '~~',
  underline: () => '<u>',
  highlight: (mark) => {
    const hex = hexOf(BACKGROUND_HEX, mark);
    return hex ? `<mark style="background: ${hex}">` : '==';
  },
  textColor: (mark) => `<span style="color: ${hexOf(TEXT_HEX, mark) ?? TEXT_HEX.gray}">`,
};
const MARK_CLOSE: Record<string, (mark: DocMark) => string> = {
  link: (mark) => `](${formatHref(String(mark.attrs?.href ?? ''))})`,
  bold: () => '**',
  italic: () => '*',
  strike: () => '~~',
  underline: () => '</u>',
  highlight: (mark) => (hexOf(BACKGROUND_HEX, mark) ? '</mark>' : '=='),
  textColor: () => '</span>',
};

export function docToMarkdown(doc: DocNode, options: SerializeOptions = {}): string {
  const viewIssue = polarisDadosViewDocIssue(doc);
  if (viewIssue) throw new TypeError(viewIssue);
  const out = blocks(doc.content ?? [], options).trim();
  return out.length > 0 ? `${out}\n` : '';
}

// title becomes a leading heading so the file is readable on its own
export function pageToMarkdown(title: string, doc: DocNode, options: SerializeOptions = {}): string {
  const body = docToMarkdown(doc, options);
  const heading = `# ${escapeText(title.trim() || 'Untitled')}\n`;
  return body ? `${heading}\n${body}` : heading;
}

const isEmptyParagraph = (node: DocNode | undefined) =>
  node?.type === 'paragraph' &&
  ((node.content ?? []).length === 0 ||
    ((node.content ?? []).length === 1 &&
      (node.content![0]!.type === 'hardBreak' ||
        (node.content![0]!.type === 'text' && !(node.content![0]!.text ?? '')))));

function isBareEmptyParagraph(node: DocNode | undefined): boolean {
  if (!isEmptyParagraph(node)) return false;
  return !Object.entries(node?.attrs ?? {}).some(([key, value]) => {
    if (value === undefined || value === null) return false;
    if (key === 'align' && value === 'left') return false;
    if (key === 'embedTitle' && value === true) return false;
    return true;
  });
}

function emptyParagraphComments(node: DocNode): string[] {
  if (!isEmptyParagraph(node)) return [];
  const attrs = node.attrs ?? {};
  const background = attrs.backgroundColor == null ? null : blockBackground(node);
  if (attrs.backgroundColor != null && !background) {
    throw new TypeError('Paragraph backgrounds require a palette color or six-digit HEX value.');
  }
  if (attrs.align != null && !['left', 'center', 'right', 'justify'].includes(String(attrs.align))) {
    throw new TypeError('Paragraph alignment is invalid.');
  }
  if (attrs.embedTitle != null && typeof attrs.embedTitle !== 'boolean') {
    throw new TypeError('Paragraph embed title state is invalid.');
  }
  if (
    attrs.blockId != null &&
    (typeof attrs.blockId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(attrs.blockId))
  ) {
    throw new TypeError('Paragraph anchors require a valid block id.');
  }
  for (const [key, value] of Object.entries(attrs)) {
    if (
      !['backgroundColor', 'align', 'blockId', 'embedTitle'].includes(key) &&
      value !== undefined &&
      value !== null
    ) {
      throw new TypeError(`Empty paragraphs cannot preserve the ${key} attribute.`);
    }
  }
  return [
    ...(attrs.embedTitle === false ? [EMBED_TITLE_COMMENT] : []),
    ...(attrs.align === 'center' || attrs.align === 'right' || attrs.align === 'justify'
      ? [ALIGN_COMMENT(String(attrs.align))]
      : []),
    ...(background ? [formatBlockBackgroundMarker(background)!] : []),
  ];
}

const isEmptyListParagraph = (node: DocNode | undefined) =>
  node?.type === 'paragraph' &&
  (node.content ?? []).every(
    (child) => child.type === 'hardBreak' || (child.type === 'text' && !(child.text ?? '')),
  );

// an empty line someone left between paragraphs is written as <br>, which markdown keeps, where plain
// blank lines would all fold into one. empty lines at the very end are left out
function blocks(nodes: DocNode[], options: SerializeOptions): string {
  let last = nodes.length - 1;
  while (last >= 0 && isBareEmptyParagraph(nodes[last])) last--;
  const parts: string[] = [];
  for (const node of nodes.slice(0, last + 1)) {
    const text = block(node, options);
    if (text === null) continue;
    if (node.type === 'paragraph' && isEmptyParagraph(node)) {
      parts.push(appendTrailingInlineComments(text, emptyParagraphComments(node)));
      continue;
    }
    const background = blockBackground(node);
    const headingBackgroundMarker =
      node.type === 'heading' ? formatHexHeadingBackgroundMarker(node.attrs?.backgroundColor) : null;
    const blockBackgroundMarker =
      node.type !== 'heading' && background?.startsWith('#')
        ? formatHexHeadingBackgroundMarker(background)
        : null;
    const toggleBoundaryMarker =
      node.type === 'heading' ? formatToggleBoundaryMarker(node.attrs?.toggleBoundary) : null;
    if (node.type === 'heading' && node.attrs?.backgroundColor != null && !background && !headingBackgroundMarker) {
      throw new TypeError('Heading backgrounds require a palette color or six-digit HEX value.');
    }
    if (node.type === 'heading' && node.attrs?.toggleBoundary != null && !toggleBoundaryMarker) {
      throw new TypeError('Toggle restoration boundaries require valid state, block count, and fingerprint data.');
    }
    const imageMarker =
      node.type === 'image'
        ? imageMarkerFromMetadata(node.attrs?.markerMetadata, node.attrs ?? {})
        : undefined;
    const caption = typeof node.attrs?.caption === 'string' ? node.attrs.caption.trim() : '';
    const notes = [
      ...(background && !background.startsWith('#') ? [BACKGROUND_COMMENT(background as ColorName)] : []),
      ...(headingBackgroundMarker ? [headingBackgroundMarker] : []),
      ...(blockBackgroundMarker ? [blockBackgroundMarker] : []),
      ...(toggleBoundaryMarker ? [toggleBoundaryMarker] : []),
      ...(node.type === 'orderedList' && node.attrs?.type === 'a' ? [LETTERS_COMMENT] : []),
      ...(node.type === 'paragraph' && node.attrs?.embedTitle === false ? [EMBED_TITLE_COMMENT] : []),
      ...(node.type === 'codeBlock' && node.attrs?.preview === true ? [PREVIEW_COMMENT] : []),
      ...(node.type === 'image' &&
      imageMarker === undefined &&
      !caption &&
      (node.attrs?.align === 'left' || node.attrs?.align === 'right')
        ? [ALIGN_COMMENT(String(node.attrs.align))]
        : []),
      ...(node.type === 'image' &&
      imageWidthPercent(node.attrs?.widthPercent) !== null &&
      !(imageMarker !== undefined && imageMarker !== null && legacyImageMarkerHasWidth({ raw: imageMarker }))
        ? [IMAGE_WIDTH_COMMENT(imageWidthPercent(node.attrs?.widthPercent)!)]
        : []),
      ...(node.type === 'image' && imageMarker === undefined && caption
        ? [imageMarkerComment({ align: node.attrs?.align, caption })!]
        : []),
      // words put in the middle, to the right or spread across the line, which markdown has no way to say
      ...((node.type === 'paragraph' || node.type === 'heading') &&
      (node.attrs?.align === 'center' || node.attrs?.align === 'right' || node.attrs?.align === 'justify')
        ? [ALIGN_COMMENT(String(node.attrs.align))]
        : []),
    ];
    parts.push([...notes, text].join('\n'));
  }
  return parts.join('\n\n');
}

function block(node: DocNode, options: SerializeOptions): string | null {
  switch (node.type) {
    case 'paragraph': {
      if (hasUnrepresentableEmptyParagraph(node)) {
        throw new UnrepresentableMarkdownError(
          'Empty paragraphs with multiple line breaks or whitespace cannot be safely serialized.',
        );
      }
      if (isEmptyParagraph(node)) emptyParagraphComments(node);
      const text = isEmptyParagraph(node) ? '<br>' : escapeLineStart(inline(node.content ?? [], options));
      const id = node.attrs?.blockId;
      return typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id) && text ? `${text} ^${id}` : text;
    }
    case 'heading': {
      const level = clampLevel(node.attrs?.level);
      return `${'#'.repeat(level)} ${inline(node.content ?? [], options)}`;
    }
    case 'blockquote':
      return prefixLines(blocks(node.content ?? [], options), '> ', '>');
    case 'bulletList':
      return listItems(node, () => '- ', options);
    case 'orderedList': {
      const start = typeof node.attrs?.start === 'number' ? Math.max(0, Math.floor(node.attrs.start)) : 1;
      return listItems(node, (index) => `${start + index}. `, options);
    }
    case 'taskList':
      return listItems(node, (_index, item) => (item.attrs?.checked === true ? '- [x] ' : '- [ ] '), options);
    case 'codeBlock': {
      const code = (node.content ?? []).map((child) => child.text ?? '').join('');
      const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1));
      const language = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      return `${fence}${language}\n${code}\n${fence}`;
    }
    case 'blockMath':
      return `$$\n${String(node.attrs?.latex ?? '').trim()}\n$$`;
    case 'rawBlock':
      return String(node.attrs?.text ?? '');
    case 'horizontalRule':
      return '---';
    case 'webEmbed': {
      // the way obsidian shows a website in a note
      const src = String(node.attrs?.src ?? '').replace(/"/g, '%22');
      const height = Number(node.attrs?.height);
      return `<iframe src="${src}"${Number.isFinite(height) && height > 0 ? ` height="${Math.round(height)}"` : ''}></iframe>`;
    }
    case 'bookmark': {
      // a link on a line of its own, its description kept in the comment above so it shows without going
      // online. a comment can't hold --, so dashes in it are written single
      const description = String(node.attrs?.description ?? '')
        .replace(/\s+/g, ' ')
        .replace(/-{2,}/g, '-')
        .trim();
      const title =
        escapeText(String(node.attrs?.title ?? '').replace(/[[\]]/g, '')) || String(node.attrs?.href ?? '');
      return `${BOOKMARK_COMMENT(description)}\n[${title}](${formatHref(String(node.attrs?.href ?? ''))})`;
    }
    case 'table':
      return table(node, options);
    case 'image': {
      const alt = String(node.attrs?.alt ?? '').replace(/[[\]]/g, '');
      const target =
        typeof node.attrs?.fileId === 'string' ? options.filePath?.(node.attrs.fileId) : undefined;
      const src = target ?? (typeof node.attrs?.src === 'string' ? node.attrs.src : null);
      // keep the official pixel syntax as the fallback; the comment above carries Morrow's percentage
      const width = imageWidth(node.attrs?.width);
      const label = width ? `${alt}|${width}` : alt;
      const markdown = src ? `![${label}](${formatHref(src)})` : `*[image${alt ? `: ${alt}` : ''}]*`;
      const marker = imageMarkerFromMetadata(node.attrs?.markerMetadata, node.attrs ?? {});
      return marker === undefined ? markdown : marker === null ? markdown : `${marker}\n${markdown}`;
    }
    case 'fileAttachment': {
      const name = escapeText(String(node.attrs?.name ?? 'file'));
      const target = options.filePath?.(String(node.attrs?.fileId ?? ''));
      return target ? `[${name}](${formatHref(target)})` : `*[attachment: ${name}]*`;
    }
    case 'callout': {
      const kind =
        typeof node.attrs?.kind === 'string' && node.attrs.kind
          ? node.attrs.kind
          : String(node.attrs?.tone ?? 'note');
      const fold = node.attrs?.fold === '+' || node.attrs?.fold === '-' ? node.attrs.fold : '';
      // a picked icon, or none, goes in obsidian's metadata after the type, [!note|icon:🔥]
      const icon = calloutIcon(node.attrs?.icon);
      const meta = [
        ...(typeof node.attrs?.meta === 'string' && node.attrs.meta ? [node.attrs.meta] : []),
        ...(icon ? [calloutIconMetadata(icon)] : []),
      ];
      const metadata = meta.length ? `|${meta.join('|')}` : '';
      const title = typeof node.attrs?.title === 'string' && node.attrs.title ? ` ${node.attrs.title}` : '';
      const body = blocks(node.content ?? [], options);
      return prefixLines(`[!${kind}${metadata}]${fold}${title}\n${body}`, '> ', '>');
    }
    case 'tableOfContents':
      return '<!-- toc -->';
    case 'polarisDadosView': {
      if (Object.keys(node).length !== 2 || !Object.hasOwn(node, 'attrs')) {
        throw new TypeError('Invalid Polaris Dados view atom.');
      }
      return encodePolarisDadosViewMarker(node.attrs);
    }
    case 'columns': {
      // plain html wrappers, other markdown apps show the columns one after another
      const sourceWidths = node.attrs?.widths;
      const hasSourceWidths = sourceWidths !== undefined && sourceWidths !== null;
      const widths = hasSourceWidths
        ? parseLegacyColumnWidths(sourceWidths, node.content?.length ?? 0)
        : null;
      if (hasSourceWidths && (!widths || typeof sourceWidths !== 'string')) {
        throw new TypeError('Invalid legacy column widths.');
      }
      const widthAttribute = widths ? ` data-widths="${sourceWidths as string}"` : '';
      const columns = (node.content ?? []).map(
        (column) => `<div data-column>\n\n${blocks(column.content ?? [], options)}\n\n</div>`,
      );
      return `<div data-columns${widthAttribute}>\n${columns.join('\n')}\n</div>`;
    }
    case 'details': {
      const [summary, content] = node.content ?? [];
      const text = summary ? inline(summary.content ?? [], options) : '';
      // a toggle heading wraps its title in a heading tag, which browsers and other apps show as one
      const level = toggleLevel(summary?.attrs?.level);
      const title = level ? `<h${level}>${text}</h${level}>` : text;
      if (
        summary?.content?.some(
          (child) =>
            (child.type !== 'text' && child.type !== 'pageLink') ||
            (child.type === 'pageLink' && child.attrs?.embed === true),
        )
      ) {
        throw new TypeError('Toggle summaries can contain only text and non-embedded page links.');
      }
      const summaryBackground = toggleSummaryHexBackground(summary?.attrs?.backgroundColor);
      if (summary?.attrs?.backgroundColor != null && !summaryBackground) {
        throw new TypeError('Toggle summary backgrounds require a six-digit HEX color.');
      }
      const summaryBackgroundAttribute = summaryBackground
        ? ` data-block-background="${summaryBackground}"`
        : '';
      const summaryFormatAttribute =
        summary && (!level || summary.content?.some((child) => child.type !== 'text'))
          ? ' data-morrow-summary-format="markdown"'
          : '';
      const body = content ? blocks(content.content ?? [], options) : '';
      // an open toggle is written open, so it is still open when the page comes back
      return `<details${node.attrs?.open === true ? ' open' : ''}>
<summary${summaryBackgroundAttribute}${summaryFormatAttribute}>${title}</summary>

${body}

</details>`;
    }
    default: {
      // unknown blocks keep their text so nothing silently disappears from an export
      if (node.content?.some((child) => child.type === 'text')) return inline(node.content, options);
      return node.content ? blocks(node.content, options) : null;
    }
  }
}

function listItems(
  list: DocNode,
  marker: (index: number, item: DocNode) => string,
  options: SerializeOptions,
): string {
  const listHasBackground = list.attrs?.backgroundColor != null;
  return (list.content ?? [])
    .map((item, index) => {
      const bullet = marker(index, item);
      let children = item.content ?? [];
      const parts: string[] = [];
      const background = blockBackground(item);
      if (hasUnrepresentableEmptyParagraph(item, listHasBackground)) {
        throw new UnrepresentableMarkdownError(
          'List backgrounds cannot be saved with empty paragraphs containing multiple line breaks or whitespace.',
        );
      }
      let firstItemBackgroundOwned = false;
      const itemBackgroundMarker = background
        ? background.startsWith('#')
          ? BACKGROUND_HEX_COMMENT(background)
          : BACKGROUND_COMMENT(background as ColorName)
        : null;
      if (children[0]?.type === 'polarisDadosView') {
        throw new TypeError('A Polaris Dados view cannot be the first block in a list item.');
      }
      if (
        isEmptyListParagraph(children[0]) &&
        isBareEmptyParagraph(children[0]) &&
        children[1]?.type === 'polarisDadosView'
      ) {
        parts.push(appendTrailingInlineComments('<br>', itemBackgroundMarker ? [itemBackgroundMarker] : []));
        firstItemBackgroundOwned = true;
        children = children.slice(1);
      }
      // an item that starts empty never leaves a bare - on its line, under text that reads as a heading
      // underline. a picture moves up onto the line, anything else waits under a <br>
      if (isBareEmptyParagraph(children[0]) && bullet.trim() === '-') {
        if (children[1]?.type === 'image') children = children.slice(1);
        else {
          parts.push(appendTrailingInlineComments('<br>', itemBackgroundMarker ? [itemBackgroundMarker] : []));
          firstItemBackgroundOwned = true;
          children = children.slice(1);
        }
      }
      // an item's own background comment follows its first paragraph, separate from paragraph color
      if (children.length === 0 && parts.length === 0) {
        parts.push(appendTrailingInlineComments('<br>', itemBackgroundMarker ? [itemBackgroundMarker] : []));
        firstItemBackgroundOwned = true;
      }
      children.forEach((child, childIndex) => {
        let text = block(child, options) ?? '';
        const childBackground = child.type === 'paragraph' ? blockBackground(child) : null;
        const childBackgroundMarker = childBackground ? formatBlockBackgroundMarker(childBackground) : null;
        const paragraphComments =
          child.type === 'paragraph'
            ? isEmptyParagraph(child)
              ? emptyParagraphComments(child)
              : childBackgroundMarker
                ? [childBackgroundMarker]
                : []
            : [];
        const childItemBackgroundMarker = childIndex === 0 && !firstItemBackgroundOwned ? itemBackgroundMarker : null;
        if (child.type === 'paragraph') {
          if (childBackgroundMarker && !isEmptyParagraph(child) && childIndex > 0 && text.includes('\n')) {
            text = `${childBackgroundMarker}\n\n${text}`;
          } else {
            const markers = [...paragraphComments, childItemBackgroundMarker].filter(
              (value): value is string => value !== null,
            );
            text = appendTrailingInlineComments(text, markers);
          }
        } else if (childItemBackgroundMarker && !text.includes('\n')) {
          text = appendTrailingInlineComments(text, [childItemBackgroundMarker]);
        }
        if (childIndex === 0 && parts.length === 0) parts.push(text);
        else parts.push((isList(child) ? '\n' : '\n\n') + text);
      });
      const body = parts.join('');
      const indent = ' '.repeat(bullet.startsWith('- [') ? 2 : bullet.length);
      return (
        bullet +
        body
          .split('\n')
          .map((line, i) => (i === 0 || line === '' ? line : indent + line))
          .join('\n')
      );
    })
    .join('\n');
}

function appendTrailingInlineComments(text: string, comments: string[]): string {
  if (comments.length === 0) return text;
  const hardBreak = text.endsWith('\\\n');
  const content = hardBreak ? text.slice(0, -2) : text;
  const separator = content && !/\s$/.test(content) ? ' ' : '';
  return `${content}${separator}${comments.join(' ')}${hardBreak ? '\\\n' : ''}`;
}

function isList(node: DocNode): boolean {
  return node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList';
}

// a callout's own icon: an emoji, 'none' for no icon, or null for the one its type comes with
export function calloutIcon(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const icon = value.trim();
  return icon && !/[\r\n\t]/.test(icon) && validPageIcon(icon) ? icon : null;
}

const CALLOUT_ICON_ENCODING = 'morrow-icon64:';

export function calloutIconMetadata(value: string): string {
  if (
    value.startsWith('morrow-icon:') ||
    value.includes('|') ||
    value.includes('[') ||
    value.includes(']')
  ) {
    const bytes = new TextEncoder().encode(value);
    const binary = String.fromCharCode(...bytes);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    return `${CALLOUT_ICON_ENCODING}${encoded}`;
  }
  return `icon:${value}`;
}

export function parseCalloutIconMetadata(value: string): string | null {
  if (value.startsWith(CALLOUT_ICON_ENCODING)) {
    const encoded = value.slice(CALLOUT_ICON_ENCODING.length);
    if (!/^[A-Za-z0-9_-]{2,700}$/.test(encoded) || encoded.length % 4 === 1) return null;
    try {
      const base64 = encoded.replaceAll('-', '+').replaceAll('_', '/');
      const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const icon = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return calloutIcon(icon);
    } catch {
      return null;
    }
  }
  if (!value.startsWith('icon:')) return null;
  return calloutIcon(value.slice(5));
}

export function imageWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 40 && value <= 4000
    ? Math.round(value)
    : null;
}

export function toggleLevel(value: unknown): 1 | 2 | 3 | 4 | 5 | 6 | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 6
    ? (value as 1 | 2 | 3 | 4 | 5 | 6)
    : null;
}

function toggleSummaryHexBackground(value: unknown): string | null {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

export const HEADER_COLUMN = '<!-- header-column -->';
// a table's column widths in pixels, a comment above it like the header column, other apps leave it out
export const COLUMN_WIDTHS = (widths: number[]) => `<!-- column-widths: ${widths.join(' ')} -->`;
export const COLUMN_WIDTHS_PATTERN = /^<!--\s*column-widths:\s*([\d ]+?)\s*-->$/;

// a block's background colour is a comment on the line above it, other apps hide it and show the block as is
export const BACKGROUND_COMMENT = (color: ColorName) => `<!-- background: ${color} -->`;
export const BACKGROUND_PATTERN = /^<!--\s*background:\s*([a-z]+)\s*-->$/;
export const BACKGROUND_HEX_COMMENT = (color: string) => `<!-- background: ${color.toLowerCase()} -->`;
export const BACKGROUND_HEX_PATTERN = /^<!--\s*background:\s*(#[\da-f]{6})\s*-->$/i;
// a picture set to one side of the page, a comment above it like the background
export const ALIGN_COMMENT = (side: string) => `<!-- align: ${side} -->`;
export const ALIGN_PATTERN = /^<!--\s*align:\s*(left|right|center|justify)\s*-->$/;
// a percentage alongside the official pixel width preserves rendering in older/shared Markdown readers
export const IMAGE_WIDTH_COMMENT = (percent: number) => `<!-- image-width: ${percent}% -->`;
export const IMAGE_WIDTH_PATTERN = /^<!--\s*image-width:\s*(\d{1,3})%\s*-->$/;
// a link on a line of its own shown as a card with its title and description
export const BOOKMARK_COMMENT = (description: string) =>
  description ? `<!-- bookmark: ${description} -->` : '<!-- bookmark -->';
export const BOOKMARK_PATTERN = /^<!--\s*bookmark(?::\s*([\s\S]*?))?\s*-->$/;
// a link written with this title is shown as a mention, a chip with the linked page's title
export const MENTION_TITLE = 'mention';
// a line showing another page without that page's title
export const EMBED_TITLE_COMMENT = '<!-- embed: no title -->';
// an html code block drawn as a page under its code
export const PREVIEW_COMMENT = '<!-- preview -->';
// a numbered list counted a, b, c. markdown only has numbers, so other apps show it numbered
export const LETTERS_COMMENT = '<!-- letters -->';

export function blockBackground(node: DocNode): EditorColorValue | null {
  return validEditorColor(node.attrs?.backgroundColor);
}

// a table row is one line of markdown, so what sits in a cell is written on that line: text, pictures as
// ![](path), and lists as the html obsidian also reads inside a cell
function cellBlocks(nodes: DocNode[], options: SerializeOptions): string {
  let out = '';
  let previous: DocNode | null = null;
  for (const node of nodes) {
    const text = cellBlock(node, options);
    // lines between paragraphs are <br>, a list's own tags already start and end a line
    if (previous && !isList(previous) && !isList(node)) out += '<br>';
    out += text;
    previous = node;
  }
  return out;
}

function cellBlock(node: DocNode, options: SerializeOptions): string {
  if (isList(node)) return listHtml(node, options);
  if (node.type === 'image' || node.type === 'fileAttachment') return block(node, options) ?? '';
  if (node.content?.some((child) => !isList(child) && child.type !== 'text' && child.content))
    return cellBlocks(node.content, options);
  return inline(node.content ?? [], options, true);
}

function listHtml(list: DocNode, options: SerializeOptions): string {
  const ordered = list.type === 'orderedList';
  const task = list.type === 'taskList';
  const start = typeof list.attrs?.start === 'number' ? Math.max(0, Math.floor(list.attrs.start)) : 1;
  const open = ordered
    ? `<ol${start !== 1 ? ` start="${start}"` : ''}>`
    : `<ul${task ? ' data-type="taskList"' : ''}>`;
  const items = (list.content ?? []).map((item) => {
    const checked = task ? ` data-checked="${item.attrs?.checked === true}"` : '';
    return `<li${checked}>${cellBlocks(item.content ?? [], options)}</li>`;
  });
  return `${open}${items.join('')}</${ordered ? 'ol' : 'ul'}>`;
}

function table(node: DocNode, options: SerializeOptions): string {
  const rows = (node.content ?? []).map((row) =>
    (row.content ?? []).map((cell) =>
      cellBlocks(cell.content ?? [], options)
        .replace(/(?<!\\)\|/g, '\\|')
        .trim(),
    ),
  );
  if (rows.length === 0) return '';
  const width = Math.max(1, ...rows.map((row) => row.length));
  const pad = (row: string[]) => Array.from({ length: width }, (_, i) => row[i] ?? '');
  const line = (row: string[]) => `| ${pad(row).join(' | ')} |`;
  const [header, ...body] = rows;
  const lines = [line(header!), line(Array.from({ length: width }, () => '---')), ...body.map(line)];
  // markdown has no header column, a comment above the table keeps it. every row past the first starts
  // with a header cell when it is on
  const later = (node.content ?? []).slice(1);
  const headerColumn = later.length > 0 && later.every((row) => row.content?.[0]?.type === 'tableHeader');
  // the widths columns were dragged to, by the first row's cells, 0 for one left to fit
  const widths = (node.content?.[0]?.content ?? []).map((cell) => {
    const width = Array.isArray(cell.attrs?.colwidth) ? Number(cell.attrs.colwidth[0]) : 0;
    return Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  });
  const sized = widths.some((width) => width > 0) ? [COLUMN_WIDTHS(widths)] : [];
  return [...(headerColumn ? [HEADER_COLUMN] : []), ...sized, ...lines].join('\n');
}

export function wikiLink(node: DocNode, options: SerializeOptions, inTable = false): string {
  const id = typeof node.attrs?.id === 'string' ? node.attrs.id : null;
  const stored = typeof node.attrs?.target === 'string' ? node.attrs.target : null;
  const target =
    (id ? (options.linkTarget?.(id) ?? options.titleOf?.(id)) : null) ??
    stored ??
    String(node.attrs?.label ?? '');
  const anchor = typeof node.attrs?.anchor === 'string' ? `#${node.attrs.anchor}` : '';
  const alias = typeof node.attrs?.alias === 'string' ? `${inTable ? '\\|' : '|'}${node.attrs.alias}` : '';
  const embed = node.attrs?.embed === true ? '!' : '';
  return `${embed}[[${target.replace(/[[\]|]/g, '')}${anchor}${alias.replace(/[[\]]/g, '')}]]`;
}

function inline(nodes: DocNode[], options: SerializeOptions, inTable = false): string {
  let out = '';
  const open: DocMark[] = [];
  let pendingSpace = '';

  const closeTo = (keep: number) => {
    while (open.length > keep) {
      const mark = open.pop()!;
      out += MARK_CLOSE[mark.type]!(mark);
    }
  };

  for (const node of nodes) {
    if (node.type === 'polarisDadosView') {
      throw new TypeError('A Polaris Dados view block cannot be serialized as inline content.');
    }
    if (node.type === 'hardBreak') {
      closeTo(0);
      out += pendingSpace + (inTable ? '<br>' : '\\\n');
      pendingSpace = '';
      continue;
    }
    if (node.type === 'pageLink') {
      closeTo(0);
      const markdownHref = node.attrs?.markdownHref;
      if (typeof markdownHref === 'string') {
        const label = String(node.attrs?.alias ?? node.attrs?.label ?? '');
        const id = typeof node.attrs?.id === 'string' ? node.attrs.id : null;
        const target = id ? options.markdownLinkTarget?.(id, markdownHref) : null;
        const href = target ? retargetMarkdownHref(markdownHref, target) : markdownHref;
        out += `${pendingSpace}[${formatLinkLabel(label, inTable)}](${formatMarkdownHref(href)})`;
      } else out += pendingSpace + wikiLink(node, options, inTable);
      pendingSpace = '';
      continue;
    }
    if (node.type === 'linkMention') {
      // a link shown as a small chip with the page's title, an ordinary link with "mention" as its title
      closeTo(0);
      const title = escapeText(String(node.attrs?.title ?? '').replace(/[[\]]/g, '')) || 'link';
      out += `${pendingSpace}[${title}](${formatHref(String(node.attrs?.href ?? ''))} "${MENTION_TITLE}")`;
      pendingSpace = '';
      continue;
    }
    if (node.type === 'dateMention') {
      // dates are written as links to that day's note, the way obsidian names daily notes
      closeTo(0);
      const time = String(node.attrs?.time ?? '');
      const end = String(node.attrs?.end ?? '');
      const endTime = String(node.attrs?.endTime ?? '');
      const repeat = String(node.attrs?.repeat ?? '');
      out += `${pendingSpace}[[${String(node.attrs?.date ?? '')}]]${/^\d{2}:\d{2}$/.test(time) ? ` ${time}` : ''}`;
      // runs until another day, and repeats, written the way obsidian's tasks plugin reads them
      if (/^\d{4}-\d{2}-\d{2}$/.test(end))
        out += ` → [[${end}]]${/^\d{2}:\d{2}$/.test(endTime) ? ` ${endTime}` : ''}`;
      if (repeat) out += ` ${REPEAT_MARK} ${repeat}`;
      pendingSpace = '';
      continue;
    }
    if (node.type === 'inlineMath') {
      closeTo(0);
      out += `${pendingSpace}$${String(node.attrs?.latex ?? '').trim()}$`;
      pendingSpace = '';
      continue;
    }
    if (node.type === 'namedControl') {
      closeTo(0);
      const id = String(node.attrs?.controlId ?? '');
      const label = String(node.attrs?.label ?? 'Control');
      if (node.attrs?.provisional === true) out += `${pendingSpace}${escapeText(label)}`;
      else if (/^[A-Za-z0-9_-]{1,64}$/.test(id))
        out += `${pendingSpace}<span data-morrow-control="${id}">${escapeHtmlText(label)}</span>`;
      else out += `${pendingSpace}${escapeText(label)}`;
      pendingSpace = '';
      continue;
    }
    if (node.type === 'calculatedResult') {
      const marks = sortMarks(node.marks ?? []);
      if (marks.some((mark) => mark.type === 'code'))
        throw new TypeError('An inline formula cannot be serialized inside a code mark.');
      const wrapping = marks.filter((mark) => mark.type !== 'code');
      let keep = 0;
      while (keep < open.length && keep < wrapping.length && sameMark(open[keep]!, wrapping[keep]!)) keep++;
      closeTo(keep);
      out += pendingSpace;
      pendingSpace = '';
      for (const mark of wrapping.slice(keep)) {
        out += MARK_OPEN[mark.type]!(mark);
        open.push(mark);
      }
      const attrs = {
        resultId: node.attrs?.resultId,
        pageId: node.attrs?.pageId,
        name: node.attrs?.name,
        formula: node.attrs?.formula,
        bindings: node.attrs?.bindings,
        outputType: node.attrs?.outputType,
        format: node.attrs?.format,
      };
      const encoded = node.attrs?.provisional === true ? null : encodeInlineFormulaAttrs(attrs);
      const label = String(node.attrs?.name ?? '');
      out += encoded
        ? `<span data-morrow-result="${encoded}">${escapeHtmlText(label)}</span>`
        : escapeText(label);
      continue;
    }
    if (node.type !== 'text' || !node.text) continue;

    const marks = sortMarks(node.marks ?? []);
    const isCode = marks.some((mark) => mark.type === 'code');
    const wrapping = marks.filter((mark) => mark.type !== 'code');
    const [, lead = '', core = '', trail = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.text) ?? [];

    let keep = 0;
    while (keep < open.length && keep < wrapping.length && sameMark(open[keep]!, wrapping[keep]!)) keep++;
    closeTo(keep);
    out += pendingSpace + lead;
    if (core.length === 0) {
      pendingSpace = trail;
      continue;
    }
    for (const mark of wrapping.slice(keep)) {
      out += MARK_OPEN[mark.type]!(mark);
      open.push(mark);
    }
    out += isCode ? codeSpan(core) : escapeText(core);
    pendingSpace = trail;
  }
  closeTo(0);
  return out + pendingSpace;
}

function sortMarks(marks: DocMark[]): DocMark[] {
  return marks
    .filter((mark) => mark.type === 'code' || MARK_ORDER.includes(mark.type))
    .sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
}

function sameMark(a: DocMark, b: DocMark): boolean {
  return (
    a.type === b.type &&
    a.attrs?.href === b.attrs?.href &&
    (a.attrs?.color ?? null) === (b.attrs?.color ?? null)
  );
}

function codeSpan(text: string): string {
  const fence = '`'.repeat(longestRun(text, '`') + 1);
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// escapes only what would turn into formatting, so files stay pleasant to read in other editors
export function escapeText(text: string): string {
  return escapeMath(
    text
      .replace(/[\\`*<]/g, (char) => `\\${char}`)
      // intraword underscores like snake_case never start emphasis
      .replace(/_/g, (char, index: number, all: string) =>
        /[\p{L}\p{N}]/u.test(all[index - 1] ?? '') && /[\p{L}\p{N}]/u.test(all[index + 1] ?? '')
          ? char
          : `\\${char}`,
      )
      .replace(/~~/g, '\\~\\~')
      .replace(/==/g, '\\=\\=')
      .replace(/\[(?=\[)/g, '\\[')
      .replace(/\](?=[([])/g, '\\]')
      .replace(/&(?=#?\w+;)/g, '\\&'),
  );
}

// escapes only the dollar signs the parser would read as the start of a formula
function escapeMath(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '\\') {
      out += char + (text[i + 1] ?? '');
      i++;
      continue;
    }
    out += char === '$' && opensMath(text, i) ? '\\$' : char;
  }
  return out;
}

function opensMath(text: string, start: number): boolean {
  const display = text[start + 1] === '$';
  const open = display ? 2 : 1;
  const next = text[start + open];
  if (!next || /\s/.test(next) || next === '$') return false;
  const closer = display ? '$$' : '$';
  let end = text.indexOf(closer, start + open);
  while (end !== -1 && text[end - 1] === '\\') end = text.indexOf(closer, end + 1);
  if (end === -1) return false;
  if (/\s$/.test(text.slice(start + open, end))) return false;
  return display || !/\d/.test(text[end + 1] ?? '');
}

function escapeLineStart(text: string): string {
  return text
    .replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s)|={3,}|-{3,}|\$\$)/, '$1\\$2')
    .replace(/^(\s*)\[([^\]]*)\]:/, '$1\\[$2]:')
    .replace(/^(\s*\d+)([.)])(?=\s)/, '$1\\$2');
}

function formatHref(href: string): string {
  return /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href;
}

function formatMarkdownHref(href: string): string {
  const source = `[link](${href})`;
  const openingParen = '[link]'.length;
  const destination = scanMarkdownDestination(source, openingParen, 16_384);
  if (
    destination &&
    destination.start === openingParen + 1 &&
    destination.end === openingParen + 1 + href.length &&
    destination.close === source.length - 1
  )
    return href;
  return `<${escapeAngleDestination(href)}>`;
}

/** Replaces only the path of a stored Markdown href, preserving its query and fragment verbatim. */
export function retargetMarkdownHref(originalHref: string, targetPath: string): string {
  const suffixStart = originalHref.search(/[?#]/);
  const originalPath = suffixStart === -1 ? originalHref : originalHref.slice(0, suffixStart);
  const suffix = suffixStart === -1 ? '' : originalHref.slice(suffixStart);
  const rootRelative =
    targetPath.startsWith('/') || (originalPath.startsWith('/') && !originalPath.startsWith('//'));
  const explicitRelative = originalPath.startsWith('./') || targetPath.startsWith('./');
  const cleanTarget = targetPath.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  const prefix = rootRelative ? '/' : explicitRelative && !cleanTarget.startsWith('../') ? './' : '';
  return `${prefix}${encodeMarkdownPath(cleanTarget)}${suffix}`;
}

function encodeMarkdownPath(path: string): string {
  return path
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');
}

function escapeAngleDestination(href: string): string {
  let out = '';
  for (let index = 0; index < href.length; index++) {
    const char = href[index]!;
    if (char === '\\' && index + 1 < href.length) out += char + href[++index]!;
    else out += char === '<' || char === '>' ? `\\${char}` : char;
  }
  return out;
}

function formatLinkLabel(label: string, inTable = false): string {
  let out = '';
  for (let index = 0; index < label.length; index++) {
    const entity = /^&(?:#?\w+;)/.exec(label.slice(index));
    if (entity) {
      out += escapeText(entity[0]);
      index += entity[0].length - 1;
      continue;
    }
    const char = label[index]!;
    if (char === '\n' || char === '\r') {
      out += ' ';
      continue;
    }
    if ('\\[]`*_~=$<'.includes(char) || (inTable && char === '|')) out += '\\';
    out += char;
  }
  return out;
}

function prefixLines(text: string, prefix: string, emptyPrefix: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? emptyPrefix : prefix + line))
    .join('\n');
}

function longestRun(text: string, char: string): number {
  let longest = 0;
  let current = 0;
  for (const c of text) {
    current = c === char ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

function clampLevel(level: unknown): number {
  return typeof level === 'number' ? Math.min(6, Math.max(1, Math.floor(level))) : 1;
}
