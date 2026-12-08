// Detect Markdown data the 2.3.0 model cannot represent before pageFile normalizes it.
import MarkdownIt, { type Token } from 'markdown-it';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import { isTimeZoneEligiblePropType } from '../dateTimeDuration';
import { isRecord, validateDoc, walk } from '../doc';
import { validPageIcon } from '../icons';
import { markdownHrefPath, markdownToDoc, parseToggleSummaryInline } from '../markdown/parse';
import { imageMarkerFromMetadata, isRepresentableLegacyImageMarker } from '../markdown/imageMarker';
import { parseBlockBackgroundMarker } from '../markdown/blockBackground';
import { inspectEmptyPlaceholderShape, parseEmptyPlaceholderInline } from '../markdown/emptyParagraphMarkers';
import {
  formatToggleBoundaryMarker,
  parseToggleBoundaryMarker,
} from '../markdown/toggleBoundary';
import {
  classifyDetailsHtmlBlock,
  inspectToggleMarkup,
  isSupportedDetailsTag,
  isSupportedSummaryTag,
  readToggleSummaryHeader,
  toggleExtensionAttributeNames,
} from '../markdown/toggleSummary';
import type { ToggleHtmlTag } from '../markdown/toggleSummary';
import {
  COLORS,
  DURATION_UNITS,
  FOOTER_CALCULATIONS,
  FORMULA_RESULT_TYPES,
  isValidCurrencyCode,
  isValidLocaleTag,
  isValidTimeZone,
  MAX_DOC_DEPTH,
  MAX_ICON_LENGTH,
  MAX_PROP_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  PROP_TYPES,
  SUMMARY_OPERATIONS,
  canStoreFormulaForProperty,
  validEditorColor,
  validCover,
  VIEW_TYPES,
  WIDGET_KINDS,
} from '../model';
import type { DocNode, DurationUnit, PropDef, PropType } from '../model';
import { decodePolarisDadosViewMarker } from '../polarisDadosView';
import { normalizeNamedControls } from '../controls';
import { parseColumnLayoutTag, parseLegacyColumnWidths } from '../columnWidths';
import { tableActionsIssue } from '../tableActionSchema';
import { dirname, isImagePath, resolveRelative } from './paths';
import { validateVaultFilePath } from '../vaultFiles';
import {
  isUnambiguousFrontmatter,
  MANAGED_KEYS,
  normalizeExtra,
  readTags,
  splitFrontmatter,
} from './frontmatter';
import { reservedPropertyName } from './pageFile';
import {
  decodeInlineFormulaAttrs,
  inlineFormulaMarkerFromHtml,
  preserveInlineFormulaSourceFromTokens,
} from '../inlineFormula';
import type { ActiveInlineFormulaMarker } from '../inlineFormula';

const markerMarkdown = new MarkdownIt('commonmark', { html: true }).enable(['table', 'strikethrough']);

interface FormulaMarkerEvent {
  kind: 'active' | 'literal' | 'textCandidate';
  tag: string;
  marker?: { attrs: ActiveInlineFormulaMarker['attrs']; closeTag?: string };
}

/** Scans only active Markdown HTML tokens, retaining source ranges for accepted scalar spans. */
export function scanInlineFormulaMarkers(source: string): {
  spans: ActiveInlineFormulaMarker[];
  count: number;
} {
  const lines = source.split('\n');
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  const spans: ActiveInlineFormulaMarker[] = [];
  let count = 0;
  for (const block of markerMarkdown.parse(source, {})) {
    if (block.type !== 'inline' || !block.map) continue;
    const segmentStart = lineOffsets[block.map[0]];
    const segmentEnd = lineOffsets[block.map[1]] ?? source.length;
    if (segmentStart === undefined) continue;
    const segment = source.slice(segmentStart, segmentEnd);
    const events: FormulaMarkerEvent[] = [];
    let pending: FormulaMarkerEvent['marker'] | null = null;

    for (const child of block.children ?? []) {
      if (child.type === 'html_inline') {
        const isComment = child.content.trimStart().startsWith('<!--');
        if (isComment) {
          for (const tag of formulaMarkerTagsInComments(child.content)) events.push({ kind: 'literal', tag });
          continue;
        }

        const attrs = inlineFormulaMarkerFromHtml(child.content);
        if (attrs) {
          count++;
          pending = { attrs };
          events.push({ kind: 'active', tag: child.content, marker: pending });
        } else if (pending && /^<\s*\/span\s*>$/i.test(child.content.trim())) {
          pending.closeTag = child.content;
          pending = null;
        } else {
          for (const tag of formulaMarkerTags(child.content)) events.push({ kind: 'literal', tag });
        }
      } else if (child.type === 'text' && child.content) {
        for (const tag of formulaMarkerTags(child.content)) events.push({ kind: 'textCandidate', tag });
      } else if (child.type === 'code_inline' && child.content) {
        for (const tag of formulaMarkerTags(child.content)) events.push({ kind: 'literal', tag });
      }
    }

    const literalBudget = new Map<string, number>();
    for (const tag of formulaMarkerTags(segment)) literalBudget.set(tag, (literalBudget.get(tag) ?? 0) + 1);
    for (const event of events) {
      if (event.kind === 'textCandidate') continue;
      literalBudget.set(event.tag, (literalBudget.get(event.tag) ?? 0) - 1);
    }
    const mappedEvents = events.filter((event) => {
      if (event.kind !== 'textCandidate') return true;
      const remaining = literalBudget.get(event.tag) ?? 0;
      if (remaining <= 0) return false;
      literalBudget.set(event.tag, remaining - 1);
      return true;
    });

    let cursor = 0;
    for (const event of mappedEvents) {
      const start = findNextUnescapedTag(segment, event.tag, cursor);
      if (start === -1) continue;
      cursor = start + event.tag.length;
      if (event.kind !== 'active' || !event.marker?.closeTag) continue;
      const closeStart = segment.indexOf(event.marker.closeTag, cursor);
      if (closeStart === -1) continue;
      const end = closeStart + event.marker.closeTag.length;
      const openTag = segment.slice(start, cursor);
      const closeTag = segment.slice(closeStart, end);
      const raw = segment.slice(start, end);
      spans.push({
        start: segmentStart + start,
        end: segmentStart + end,
        raw,
        openTag,
        fallback: segment.slice(cursor, closeStart),
        closeTag,
        attrs: event.marker.attrs,
      });
      cursor = end;
    }
  }
  return { spans, count };
}

function findNextUnescapedTag(source: string, tag: string, from: number): number {
  let cursor = from;
  while (cursor < source.length) {
    const start = source.indexOf(tag, cursor);
    if (start === -1) return -1;
    let backslashes = 0;
    for (let index = start - 1; index >= 0 && source[index] === '\\'; index--) backslashes++;
    if (backslashes % 2 === 0) return start;
    cursor = start + tag.length;
  }
  return -1;
}

function formulaMarkerTags(markup: string): string[] {
  const tags: string[] = [];
  let cursor = 0;
  while (cursor < markup.length) {
    const start = markup.indexOf('<', cursor);
    if (start === -1) break;
    const end = markup.indexOf('>', start + 1);
    if (end === -1) break;
    const tag = markup.slice(start, end + 1);
    if (inlineFormulaMarkerFromHtml(tag)) tags.push(tag);
    cursor = end + 1;
  }
  return tags;
}

function formulaMarkerTagsInComments(markup: string): string[] {
  const tags: string[] = [];
  let cursor = 0;
  while (cursor < markup.length) {
    const start = markup.indexOf('<!--', cursor);
    if (start === -1) break;
    const end = markup.indexOf('-->', start + 4);
    if (end === -1) break;
    tags.push(...formulaMarkerTags(markup.slice(start + 4, end)));
    cursor = end + 3;
  }
  return tags;
}

/** Keeps raw spelling/fallback for scalar markers while the editor updates representable attrs. */
export function preserveInlineFormulaSource(sourceBody: string, serializedBody: string): string {
  return preserveInlineFormulaSourceFromTokens(sourceBody, serializedBody, scanInlineFormulaMarkers);
}

const PAGE_KINDS = new Set(['page', 'journal', 'templates', 'database']);
const FILTER_OPS = new Set([
  'contains',
  'notContains',
  'is',
  'isNot',
  'empty',
  'notEmpty',
  'gt',
  'lt',
  'checked',
  'unchecked',
]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATABASE_KEYS = new Set(['properties', 'views', 'automations', 'actions', 'titleLabel', 'displayPropertyId']);
const PROPERTY_KEYS = new Set([
  'id',
  'name',
  'type',
  'icon',
  'description',
  'options',
  'fillMode',
  'defaultValue',
  'defaultRelationRowIds',
  'defaultSequence',
  'sequenceNext',
  'defaultFormula',
  'defaultFormulaBindings',
  'formula',
  'formulaBindings',
  'formulaResultType',
  'format',
  'display',
  'min',
  'max',
  'step',
  'currency',
  'precision',
  'locale',
  'negativeStyle',
  'timezone',
  'durationUnit',
  'wrap',
  'relation',
  'relationLimit',
  'inversePropertyId',
  'notify',
  'notifyWhen',
]);
const OPTION_KEYS = new Set(['id', 'name', 'color']);
const VIEW_KEYS = new Set([
  'id',
  'name',
  'type',
  'filters',
  'sorts',
  'groupBy',
  'dateProp',
  'endProp',
  'hidden',
  'widths',
  'columns',
  'order',
  'groupOrder',
  'hiddenGroups',
  'collapsedGroups',
  'hideEmptyGroups',
  'limit',
  'frozen',
  'frozenThrough',
  'rowHeight',
  'search',
  'footerCalculations',
  'summaries',
  'widgets',
  'conditionalFormats',
]);
const WIDGET_KEYS = new Set(['id', 'kind', 'prop', 'title', 'wide']);
const FILTER_KEYS = new Set(['id', 'prop', 'op', 'value']);
const SORT_KEYS = new Set(['prop', 'dir']);
const AUTOMATION_KEYS = new Set(['id', 'when', 'then']);
const AUTOMATION_CLAUSE_KEYS = new Set(['prop', 'value']);
const REGISTRY_ENTRY_KEYS = new Set([
  'id',
  'created',
  'order',
  'favorite',
  'archived',
  'hideTasks',
  'trashed',
  'parent',
  'icon',
]);
const REGISTRY_KEYS = new Set(['version', 'pages']);
const RECENT_KEYS = new Set(['version', 'opened', 'activity']);
const MAX_RECENT = 300;
const MAX_ACTIVITY_DAYS = 400;
const MAX_COLUMNS_IN_GROUP = 7;

export interface PageContentSafetyOptions {
  /** Confirms that a Markdown image href resolves to an existing safe vault image. */
  resolveAttachmentHref?: (href: string) => boolean;
}

/** Resolves only existing image files inside the vault, using the Markdown href's path semantics. */
export function localImageAttachmentResolver(
  pagePath: string,
  availablePaths: Iterable<string>,
): (href: string) => boolean {
  const available = new Set([...availablePaths].map((path) => path.toLowerCase()));
  const pageDirectory = dirname(pagePath);
  return (href) => {
    const parsed = markdownHrefPath(href);
    if (!parsed || parsed.path.startsWith('/')) return false;
    const resolved = resolveRelative(pageDirectory, parsed.path);
    if (resolved === null) return false;
    const validated = validateVaultFilePath(resolved);
    return validated.ok && isImagePath(validated.value) && available.has(validated.value.toLowerCase());
  };
}

/**
 * Returns a readable reason when saving this Markdown through the 2.3.0 model
 * could drop or change data. This must run on the file text before readPageText.
 */
export function findUnrepresentablePageContent(
  text: string,
  options: PageContentSafetyOptions = {},
): string | null {
  const split = splitFrontmatter(text);
  if (split.error) return null; // The normal loader already protects malformed YAML.

  const data = split.data;
  if (data) {
    const metadataIssue = pageMetadataIssue(data, split.yaml);
    if (metadataIssue) return metadataIssue;
    const extraIssue = unknownFrontmatterIssue(data);
    if (extraIssue) return extraIssue;
  }

  const controls = normalizeNamedControls(data?.morrowControls);
  return unsupportedMarkerIssue(split.body, options, new Set((controls ?? []).map((control) => control.id)));
}

/** Protects active markers that the parsed page model could not keep as inline result nodes. */
export function findUnrepresentableInlineFormulaContext(body: string, doc: DocNode): string | null {
  const inlineMarkers = scanInlineFormulaMarkers(body);
  const activeMarkers = inlineMarkers.count + activeHtmlBlockFormulaMarkerCount(body);
  const identities = new Set<string>();
  let duplicateIdentity = false;
  for (const marker of inlineMarkers.spans) {
    const identity = JSON.stringify([marker.attrs.pageId, marker.attrs.resultId]);
    if (identities.has(identity)) duplicateIdentity = true;
    identities.add(identity);
  }
  let parsedMarkers = 0;
  walk(doc, (node) => {
    if (node.type === 'calculatedResult') parsedMarkers++;
  });
  return !duplicateIdentity &&
    !activeFormulaInsideMarkdownTableCell(body) &&
    activeMarkers === parsedMarkers &&
    inlineMarkers.spans.length === inlineMarkers.count
    ? null
    : 'A calculated result appears in a Markdown context this version cannot safely preserve.';
}

function activeFormulaInsideMarkdownTableCell(body: string): boolean {
  let cellDepth = 0;
  for (const token of markerMarkdown.parse(body, {})) {
    if (token.type === 'th_open' || token.type === 'td_open') cellDepth++;
    if (
      cellDepth > 0 &&
      token.type === 'inline' &&
      (token.children ?? []).some(
        (child) => child.type === 'html_inline' && inlineFormulaMarkerFromHtml(child.content),
      )
    )
      return true;
    if (token.type === 'th_close' || token.type === 'td_close') cellDepth--;
  }
  return false;
}

function activeHtmlBlockFormulaMarkerCount(body: string): number {
  let count = 0;
  for (const token of markerMarkdown.parse(body, {})) {
    if (token.type !== 'html_block') continue;
    count += formulaMarkerOpenTagsOutsideComments(token.content);
  }
  return count;
}

function formulaMarkerOpenTagsOutsideComments(markup: string): number {
  let cursor = 0;
  let count = 0;
  let rawTextTag: string | null = null;
  while (cursor < markup.length) {
    if (rawTextTag) {
      const closing = markup.toLowerCase().indexOf(`</${rawTextTag}`, cursor);
      if (closing === -1) break;
      const closeEnd = markup.indexOf('>', closing + rawTextTag.length + 2);
      if (closeEnd === -1) break;
      cursor = closeEnd + 1;
      rawTextTag = null;
      continue;
    }
    const start = markup.indexOf('<', cursor);
    if (start === -1) break;
    if (markup.startsWith('<!--', start)) {
      const commentEnd = markup.indexOf('-->', start + 4);
      if (commentEnd === -1) break;
      cursor = commentEnd + 3;
      continue;
    }
    const end = markup.indexOf('>', start + 1);
    if (end === -1) break;
    const tag = markup.slice(start, end + 1).trim();
    if (inlineFormulaMarkerFromHtml(tag)) count++;
    const rawText = /^<\s*(script|style|textarea|title)\b/i.exec(tag);
    if (rawText && !/^<\s*\//.test(tag)) rawTextTag = rawText[1]!.toLowerCase();
    cursor = end + 1;
  }
  return count;
}

export function hasUnrepresentableDatabaseSchema(text: string): boolean {
  const split = splitFrontmatter(text);
  const data = split.data;
  if (!data || data.kind !== 'database') return false;
  return databaseMetadataIssue(data, split.yaml) !== null;
}

/** The readers for these files keep only the fields listed below. */
export function findUnrepresentableVaultMetadata(raw: unknown, kind: 'workspace' | 'recent'): string | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return `The Morrow ${kind} metadata is not a supported object.`;

  if (kind === 'workspace') {
    if (
      unknownKey(raw, REGISTRY_KEYS) ||
      (raw.version !== undefined && raw.version !== 1) ||
      !isRecord(raw.pages)
    ) {
      return 'The Morrow workspace registry has fields this version cannot preserve.';
    }
    const seen = new Set<string>();
    for (const entry of Object.values(raw.pages)) {
      if (!isRecord(entry) || unknownKey(entry, REGISTRY_ENTRY_KEYS)) {
        return 'The Morrow workspace registry contains an unsupported page record.';
      }
      if (typeof entry.id !== 'string' || !ID.test(entry.id) || seen.has(entry.id)) {
        return 'The Morrow workspace registry contains an unsupported or duplicate page ID.';
      }
      seen.add(entry.id);
      for (const field of ['created', 'order', 'archived', 'trashed'] as const) {
        if (
          entry[field] !== undefined &&
          (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]))
        ) {
          return 'The Morrow workspace registry contains a number this version cannot preserve.';
        }
      }
      for (const field of ['favorite', 'hideTasks'] as const) {
        if (entry[field] !== undefined && typeof entry[field] !== 'boolean') {
          return 'The Morrow workspace registry contains a flag this version cannot preserve.';
        }
      }
      if (
        entry.parent !== undefined &&
        entry.parent !== null &&
        (typeof entry.parent !== 'string' || !ID.test(entry.parent))
      ) {
        return 'The Morrow workspace registry contains a parent ID this version cannot preserve.';
      }
      if (
        entry.icon !== undefined &&
        (typeof entry.icon !== 'string' || !validPageIcon(entry.icon))
      ) {
        return 'The Morrow workspace registry contains an icon this version cannot preserve.';
      }
    }
    return null;
  }

  if (unknownKey(raw, RECENT_KEYS) || (raw.version !== undefined && raw.version !== 1)) {
    return 'The Morrow recent-items file has fields this version cannot preserve.';
  }
  if (raw.opened !== undefined) {
    if (!isRecord(raw.opened) || Object.keys(raw.opened).length > MAX_RECENT) {
      return 'The Morrow recent-items list is not supported.';
    }
    for (const [id, time] of Object.entries(raw.opened)) {
      if (!ID.test(id) || typeof time !== 'number' || !Number.isFinite(time)) {
        return 'The Morrow recent-items list contains a value this version cannot preserve.';
      }
    }
  }
  if (raw.activity !== undefined) {
    if (!isRecord(raw.activity) || Object.keys(raw.activity).length > MAX_ACTIVITY_DAYS) {
      return 'The Morrow activity history is not supported.';
    }
    for (const [day, count] of Object.entries(raw.activity)) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        typeof count !== 'number' ||
        !Number.isFinite(count) ||
        count <= 0
      ) {
        return 'The Morrow activity history contains a value this version cannot preserve.';
      }
    }
  }
  return null;
}

function pageMetadataIssue(data: Record<string, unknown>, yaml: string): string | null {
  if (Object.hasOwn(data, 'morrowCalculatedResultBackground')) {
    if (typeof data.morrowCalculatedResultBackground !== 'boolean') {
      return 'Calculated result background metadata is not supported by this version.';
    }
    if (!isUnambiguousFrontmatter(yaml, data)) {
      return 'Calculated result background metadata has ambiguous YAML frontmatter.';
    }
  }

  if (Object.hasOwn(data, 'title')) {
    const title = data.title;
    if (
      title !== null &&
      title !== '' &&
      (typeof title !== 'string' || title !== title.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_TITLE_LENGTH))
    ) {
      return 'The title uses a value this version cannot preserve.';
    }
  }

  if (Object.hasOwn(data, 'icon')) {
    const icon = data.icon;
    if (icon !== null && icon !== '' && (typeof icon !== 'string' || !validPageIcon(icon))) {
      return 'The page icon uses a format this version cannot preserve.';
    }
  }

  if (Object.hasOwn(data, 'cover')) {
    const cover = data.cover;
    if (cover !== null && cover !== '' && (typeof cover !== 'string' || validCover(cover) !== cover)) {
      return 'The page cover uses a format this version cannot preserve.';
    }
  }

  if (Object.hasOwn(data, 'kind')) {
    const kind = data.kind;
    if (kind !== null && kind !== 'page' && (typeof kind !== 'string' || !PAGE_KINDS.has(kind))) {
      return 'The page kind is not supported by this version.';
    }
  }

  const tagsKey = Object.hasOwn(data, 'tags') ? 'tags' : Object.hasOwn(data, 'tag') ? 'tag' : null;
  if (tagsKey) {
    const tags = data[tagsKey];
    if (!representableTags(tags)) return 'The page tags contain values this version cannot preserve.';
    if (Object.hasOwn(data, 'tags') && Object.hasOwn(data, 'tag')) {
      const primary = readTags(data.tags).join('\n');
      const legacy = readTags(data.tag).join('\n');
      if (primary !== legacy) return 'The page has two different tag fields.';
    }
  }

  const databaseReason = databaseMetadataIssue(data, yaml);
  if (databaseReason) return databaseReason;

  if (Object.hasOwn(data, 'morrowControls')) {
    if (!normalizeNamedControls(data.morrowControls))
      return 'The named control metadata is not supported by this version.';
    if (!isUnambiguousFrontmatter(yaml, data))
      return 'The named control metadata has ambiguous YAML frontmatter.';
  }

  return null;
}

function databaseMetadataIssue(data: Record<string, unknown>, yaml: string): string | null {
  const hasDatabase = Object.hasOwn(data, 'database');
  const hasMarker = Object.hasOwn(data, 'polarisDados');
  const kind = data.kind;
  const formulaMetadata = hasPolarisFormulaMetadata(data.database);
  const hasFormulaProperty = hasFormulaPropertySchema(data.database);
  const conditionalFormatMetadata = hasConditionalFormatMetadata(data.database);
  const markerValid =
    isRecord(data.polarisDados) &&
    !unknownKey(data.polarisDados, new Set(['version', 'provider'])) &&
    data.polarisDados.version === 1 &&
    data.polarisDados.provider === 'polaris-dados';

  if (hasMarker && (!hasDatabase || kind !== 'database' || !markerValid)) {
    return 'The Polaris Dados database metadata is not supported by this version.';
  }
  if (formulaMetadata && !markerValid) {
    return 'Typed formula metadata requires the unambiguous Polaris Dados version 1 database marker.';
  }
  if (hasDatabase && kind !== 'database') {
    return 'Database metadata is attached to a page that is not a database.';
  }
  if (kind === 'database' && hasDatabase) {
    if (!isUnambiguousFrontmatter(yaml, data)) {
      return 'The database schema has ambiguous YAML frontmatter.';
    }
    if ((formulaMetadata || hasMarker || conditionalFormatMetadata) && hasUnsafePolarisFormulaYaml(yaml)) {
      return 'Database metadata uses aliases, anchors, or merges, or YAML tags this version cannot safely preserve.';
    }
    if (hasMarker && markerValid && !hasFormulaProperty) {
      return 'The Polaris Dados database metadata is not supported by this version.';
    }
    const reason = databaseIssue(data.database, markerValid);
    if (reason) return reason;
  }
  return null;
}

function hasPolarisFormulaMetadata(raw: unknown): boolean {
  if (!isRecord(raw) || !Array.isArray(raw.properties)) return false;
  return raw.properties.some(
    (property) =>
      isRecord(property) &&
      (Object.hasOwn(property, 'formulaResultType') || Object.hasOwn(property, 'format')),
  );
}

function hasFormulaPropertySchema(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    Array.isArray(raw.properties) &&
    raw.properties.some(
      (property) =>
        isRecord(property) &&
        (property.type === 'formula' ||
          (canStoreFormulaForProperty({ type: property.type as PropType }) &&
            typeof property.formula === 'string')),
    )
  );
}

function hasConditionalFormatMetadata(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    Array.isArray(raw.views) &&
    raw.views.some((view) => isRecord(view) && Object.hasOwn(view, 'conditionalFormats'))
  );
}

function hasUnsafePolarisFormulaYaml(yaml: string): boolean {
  try {
    const document = parseDocument(yaml, { uniqueKeys: false });
    if (
      document.errors.length ||
      document.warnings.length ||
      document.directives.yaml.explicit ||
      Object.keys(document.directives.tags).some((handle) => handle !== '!!') ||
      !isMap(document.contents)
    ) {
      return true;
    }
    const relevant = document.contents.items
      .filter(isPair)
      .filter(
        (pair) => isScalar(pair.key) && (pair.key.value === 'database' || pair.key.value === 'polarisDados'),
      )
      .map((pair) => pair.value);
    return relevant.some(containsYamlFeatureNotPreserved);
  } catch {
    return true;
  }
}

function containsYamlFeatureNotPreserved(node: unknown): boolean {
  if (isAlias(node)) return true;
  if (!node || typeof node !== 'object') return false;
  if ('anchor' in node && typeof node.anchor === 'string' && node.anchor.length > 0) return true;
  if ('tag' in node && typeof node.tag === 'string' && node.tag.length > 0) return true;
  if (isMap(node)) {
    return node.items.some(
      (pair) =>
        isPair(pair) &&
        ((isScalar(pair.key) && pair.key.value === '<<') ||
          containsYamlFeatureNotPreserved(pair.key) ||
          containsYamlFeatureNotPreserved(pair.value)),
    );
  }
  if (isSeq(node)) return node.items.some(containsYamlFeatureNotPreserved);
  return false;
}

function representableTags(raw: unknown): boolean {
  if (typeof raw === 'string') return true;
  if (!Array.isArray(raw)) return false;
  return raw.every((tag) => {
    if (typeof tag !== 'string' && typeof tag !== 'number') return false;
    const normalized = readTags([tag]);
    return normalized.length === 1;
  });
}

function unknownFrontmatterIssue(data: Record<string, unknown>): string | null {
  const extras = Object.fromEntries(Object.entries(data).filter(([key]) => !MANAGED_KEYS.has(key)));
  const normalized = normalizeExtra(extras);
  try {
    if (JSON.stringify(extras) !== JSON.stringify(normalized)) {
      return 'The page has frontmatter values this version cannot safely preserve when editing.';
    }
  } catch {
    return 'The page has frontmatter values this version cannot safely preserve when editing.';
  }
  const managedNames = new Set([...MANAGED_KEYS].map((key) => key.toLowerCase()));
  if (Object.keys(extras).some((key) => managedNames.has(key.toLowerCase()))) {
    return 'The page has frontmatter fields that conflict with Morrow-managed properties.';
  }
  return null;
}

function databaseIssue(raw: unknown, polarisDadosFormulaMetadata = false): string | null {
  if (!isRecord(raw)) return 'The database schema is not a supported object.';
  if (unknownKey(raw, DATABASE_KEYS)) return 'The database schema has unsupported fields.';
  if (raw.properties !== undefined && !Array.isArray(raw.properties)) {
    return 'The database properties are not in a supported format.';
  }
  if (raw.views !== undefined && !Array.isArray(raw.views)) {
    return 'The database views are not in a supported format.';
  }
  if (raw.automations !== undefined && !Array.isArray(raw.automations)) {
    return 'The database automations are not in a supported format.';
  }
  if (raw.actions !== undefined && !Array.isArray(raw.actions)) {
    return 'The database actions are not in a supported format.';
  }

  for (const property of raw.properties ?? []) {
    const reason = propertyIssue(property, polarisDadosFormulaMetadata);
    if (reason) return reason;
  }
  if (polarisDadosFormulaMetadata) {
    const propertyIds = new Set<string>();
    const propertyNames = new Set<string>();
    for (const property of raw.properties ?? []) {
      if (!isRecord(property) || typeof property.id !== 'string' || typeof property.name !== 'string') {
        continue;
      }
      const name = property.name.trim().toLowerCase();
      if (
        !name ||
        reservedPropertyName(name) ||
        name === 'polarisdados' ||
        propertyIds.has(property.id) ||
        propertyNames.has(name)
      ) {
        return 'The Polaris Dados database schema has ambiguous property names or identifiers.';
      }
      propertyIds.add(property.id);
      propertyNames.add(name);
    }
  }
  if (Object.hasOwn(raw, 'titleLabel')) {
    if (
      typeof raw.titleLabel !== 'string' ||
      /[\r\n\t]/.test(raw.titleLabel) ||
      !raw.titleLabel.trim() ||
      raw.titleLabel.length > 200
    ) {
      return 'The database title label uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'displayPropertyId')) {
    const propertyIds = new Set(
      (raw.properties ?? []).flatMap((property) =>
        isRecord(property) && typeof property.id === 'string' ? [property.id] : [],
      ),
    );
    if (
      typeof raw.displayPropertyId !== 'string' ||
      !ID.test(raw.displayPropertyId) ||
      !propertyIds.has(raw.displayPropertyId)
    ) {
      return 'The database display property uses a format this version cannot preserve.';
    }
  }
  for (const view of raw.views ?? []) {
    const reason = viewIssue(view, raw.properties ?? []);
    if (reason) return reason;
  }
  if (raw.automations !== undefined) {
    if (raw.automations.length > 50) {
      return 'The database has more automations than this version can preserve.';
    }
    for (const automation of raw.automations) {
      const reason = automationIssue(automation);
      if (reason) return reason;
    }
  }
  if (raw.actions !== undefined) {
    const properties = (Array.isArray(raw.properties) ? raw.properties.filter(isRecord) : []) as unknown as PropDef[];
    const actionIssue = tableActionsIssue(raw.actions, properties);
    if (actionIssue) return actionIssue;
  }
  return null;
}

function automationIssue(raw: unknown): string | null {
  if (!isRecord(raw) || unknownKey(raw, AUTOMATION_KEYS)) {
    return 'A database automation has fields this version cannot preserve.';
  }
  if (typeof raw.id !== 'string' || !isRecord(raw.when) || !isRecord(raw.then)) {
    return 'A database automation uses a shape this version cannot preserve.';
  }
  for (const clause of [raw.when, raw.then]) {
    if (unknownKey(clause, AUTOMATION_CLAUSE_KEYS) || typeof clause.prop !== 'string') {
      return 'A database automation rule uses a shape this version cannot preserve.';
    }
    if (!representableScalarValue(clause.value)) {
      return 'A database automation value is not supported by this version.';
    }
  }
  return null;
}

function propertyIssue(raw: unknown, polarisDadosFormulaMetadata = false): string | null {
  if (!isRecord(raw)) return 'A database property is not a supported object.';
  if (unknownKey(raw, PROPERTY_KEYS)) return 'A database property has fields this version cannot preserve.';
  if (typeof raw.id !== 'string' || !ID.test(raw.id) || typeof raw.name !== 'string') {
    return 'A database property has an unsupported identifier or name.';
  }
  if (!PROP_TYPES.includes(raw.type as never))
    return 'A database property type is not supported by this version.';
  if (raw.name.length > 200) return 'A database property name is too long to preserve.';

  if (Object.hasOwn(raw, 'fillMode')) {
    if (
      raw.type === 'button' ||
      (raw.fillMode !== 'manual' && raw.fillMode !== 'default' && raw.fillMode !== 'calculated')
    ) {
      return 'A database property fill mode uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'defaultValue')) {
    if (raw.type === 'button' || !representablePropertyValue(raw.defaultValue)) {
      return 'A database property default value uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'defaultRelationRowIds')) {
    const ids = raw.defaultRelationRowIds;
    if (
      raw.type !== 'relation' || raw.fillMode !== 'default' || !Array.isArray(ids) || ids.length > 200 ||
      ids.some((id) => typeof id !== 'string' || !ID.test(id)) ||
      new Set(ids).size !== ids.length || (raw.relationLimit === 'single' && ids.length > 1) ||
      Object.hasOwn(raw, 'defaultValue') || Object.hasOwn(raw, 'defaultFormula')
    ) {
      return 'A relation default row selection uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'defaultFormula')) {
    if (raw.type === 'button' || typeof raw.defaultFormula !== 'string' || raw.defaultFormula.length > 2000) {
      return 'A database property default formula uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'defaultFormulaBindings')) {
    if (
      raw.type === 'button' ||
      typeof raw.defaultFormula !== 'string' ||
      !Array.isArray(raw.defaultFormulaBindings) ||
      raw.defaultFormulaBindings.length > 500
    ) {
      return 'A database default formula binding list uses a format this version cannot preserve.';
    }
    const spans = new Set<string>();
    for (const binding of raw.defaultFormulaBindings) {
      if (!isRecord(binding))
        return 'A database default formula binding uses a format this version cannot preserve.';
      const { start, end, source, kind } = binding;
      if (
        typeof start !== 'number' ||
        !Number.isInteger(start) ||
        typeof end !== 'number' ||
        !Number.isInteger(end) ||
        start < 0 ||
        end <= start ||
        end > raw.defaultFormula.length ||
        typeof source !== 'string' ||
        source.length === 0 ||
        source.length > 256 ||
        raw.defaultFormula.slice(start, end) !== source
      )
        return 'A database default formula binding span uses a format this version cannot preserve.';
      const span = `${start}:${end}`;
      if (spans.has(span)) return 'A database default formula binding list contains duplicate spans.';
      spans.add(span);
      const bindingFields = new Set(['start', 'end', 'source', 'kind']);
      if (kind === 'database' && typeof binding.databaseId === 'string' && ID.test(binding.databaseId)) {
        bindingFields.add('databaseId');
      } else if (
        kind === 'property' &&
        typeof binding.databaseId === 'string' &&
        ID.test(binding.databaseId) &&
        typeof binding.propertyId === 'string' &&
        ID.test(binding.propertyId)
      ) {
        bindingFields.add('databaseId');
        bindingFields.add('propertyId');
      } else {
        return 'A database default formula binding target uses a format this version cannot preserve.';
      }
      if (unknownKey(binding, bindingFields)) {
        return 'A database default formula binding contains fields this version cannot preserve.';
      }
    }
  }

  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) return 'A database property option list is not supported.';
    for (const option of raw.options) {
      if (!isRecord(option) || unknownKey(option, OPTION_KEYS)) {
        return 'A database property option has fields this version cannot preserve.';
      }
      if (
        typeof option.id !== 'string' ||
        !ID.test(option.id) ||
        typeof option.name !== 'string' ||
        option.name.length > 200 ||
        (option.color !== undefined && !COLORS.includes(option.color as never))
      ) {
        return 'A database property option contains values this version cannot preserve.';
      }
    }
  }

  if (Object.hasOwn(raw, 'icon')) {
    if (
      typeof raw.icon !== 'string' ||
      !raw.icon.trim() ||
      /[\r\n\t]/.test(raw.icon) ||
      [...raw.icon.trim()].length > MAX_ICON_LENGTH
    ) {
      return 'A database property icon uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'description')) {
    if (
      typeof raw.description !== 'string' ||
      !raw.description.trim() ||
      raw.description.length > MAX_PROP_DESCRIPTION_LENGTH
    ) {
      return 'A database property description uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'formula')) {
    if (!canStoreFormulaForProperty({ type: raw.type as PropType }) ||
        typeof raw.formula !== 'string' || raw.formula.length > 2000) {
      return 'A database property formula uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'formulaBindings')) {
    if (
      !canStoreFormulaForProperty({ type: raw.type as PropType }) ||
      typeof raw.formula !== 'string' ||
      !Array.isArray(raw.formulaBindings) ||
      raw.formulaBindings.length > 500
    ) {
      return 'A database formula binding list uses a format this version cannot preserve.';
    }
    const spans = new Set<string>();
    for (const binding of raw.formulaBindings) {
      if (!isRecord(binding)) return 'A database formula binding uses a format this version cannot preserve.';
      const { start, end, source, kind } = binding;
      if (
        typeof start !== 'number' ||
        !Number.isInteger(start) ||
        typeof end !== 'number' ||
        !Number.isInteger(end) ||
        start < 0 ||
        end <= start ||
        end > raw.formula.length ||
        typeof source !== 'string' ||
        source.length === 0 ||
        source.length > 256 ||
        raw.formula.slice(start, end) !== source
      )
        return 'A database formula binding span uses a format this version cannot preserve.';
      const span = `${start}:${end}`;
      if (spans.has(span)) return 'A database formula binding list contains duplicate spans.';
      spans.add(span);
      const bindingFields = new Set(['start', 'end', 'source', 'kind']);
      if (kind === 'database' && typeof binding.databaseId === 'string' && ID.test(binding.databaseId)) {
        bindingFields.add('databaseId');
      } else if (
        kind === 'property' &&
        typeof binding.databaseId === 'string' &&
        ID.test(binding.databaseId) &&
        typeof binding.propertyId === 'string' &&
        ID.test(binding.propertyId)
      ) {
        bindingFields.add('databaseId');
        bindingFields.add('propertyId');
      } else if (
        kind === 'control' &&
        typeof binding.pageId === 'string' &&
        ID.test(binding.pageId) &&
        typeof binding.controlId === 'string' &&
        ID.test(binding.controlId)
      ) {
        bindingFields.add('pageId');
        bindingFields.add('controlId');
      } else if (
        kind === 'result' &&
        typeof binding.pageId === 'string' &&
        ID.test(binding.pageId) &&
        typeof binding.resultId === 'string' &&
        ID.test(binding.resultId)
      ) {
        bindingFields.add('pageId');
        bindingFields.add('resultId');
      } else if (kind === 'ambiguous' && typeof binding.pageId === 'string' && ID.test(binding.pageId)) {
        bindingFields.add('pageId');
      } else {
        return 'A database formula binding target uses a format this version cannot preserve.';
      }
      if (unknownKey(binding, bindingFields)) {
        return 'A database formula binding contains fields this version cannot preserve.';
      }
    }
  }
  if (Object.hasOwn(raw, 'formulaResultType')) {
    if (
      !polarisDadosFormulaMetadata ||
      raw.type !== 'formula' ||
      !FORMULA_RESULT_TYPES.includes(raw.formulaResultType as never)
    ) {
      return 'A formula result type is not supported without a valid Polaris Dados version 1 declaration.';
    }
  }
  if (
    raw.formulaResultType === 'date' &&
    ['display', 'currency', 'precision', 'locale', 'negativeStyle', 'min', 'max', 'step'].some((key) =>
      Object.hasOwn(raw, key),
    )
  ) {
    return 'Date formula results support only formula date formatting metadata.';
  }
  if (Object.hasOwn(raw, 'format')) {
    if (!polarisDadosFormulaMetadata || raw.type !== 'formula' || !isRecord(raw.format)) {
      return 'A formula result format is not supported without a valid Polaris Dados version 1 declaration.';
    }
    if (
      unknownKey(
        raw.format,
        new Set(['currency', 'locale', 'dateStyle', 'precision', 'negativeFormat', 'min', 'max', 'step']),
      )
    ) {
      return 'A formula result format contains fields this version cannot preserve.';
    }
    const resultType = raw.formulaResultType;
    const format = raw.format;
    if (resultType === 'date' && Object.keys(format).some((key) => key !== 'locale' && key !== 'dateStyle')) {
      return 'Date formula results support only locale and dateStyle formatting.';
    }
    if (
      Object.hasOwn(format, 'dateStyle') &&
      (resultType !== 'date' ||
        (format.dateStyle !== 'full' &&
          format.dateStyle !== 'long' &&
          format.dateStyle !== 'medium' &&
          format.dateStyle !== 'short'))
    ) {
      return 'A formula result date style uses a format this version cannot preserve.';
    }
    if ((resultType === 'text' || resultType === 'checkbox') && Object.keys(format).length > 0) {
      return 'Text and checkbox formula results do not support a numeric format.';
    }
    if (Object.hasOwn(format, 'currency')) {
      if (
        (resultType !== undefined && resultType !== 'currency') ||
        typeof format.currency !== 'string' ||
        !isValidCurrencyCode(format.currency)
      ) {
        return 'A formula result currency uses a format this version cannot preserve.';
      }
    }
    if (
      Object.hasOwn(format, 'locale') &&
      (typeof format.locale !== 'string' || !isValidLocaleTag(format.locale))
    ) {
      return 'A formula result locale uses a format this version cannot preserve.';
    }
    if (
      Object.hasOwn(format, 'precision') &&
      (typeof format.precision !== 'number' ||
        !Number.isFinite(format.precision) ||
        format.precision < 0 ||
        format.precision > 8)
    ) {
      return 'A formula result precision uses a format this version cannot preserve.';
    }
    if (
      Object.hasOwn(format, 'negativeFormat') &&
      format.negativeFormat !== 'minus' &&
      format.negativeFormat !== 'parentheses'
    ) {
      return 'A formula result negative format uses a format this version cannot preserve.';
    }
    if (
      (Object.hasOwn(format, 'min') || Object.hasOwn(format, 'max') || Object.hasOwn(format, 'step')) &&
      !['number', 'percent', 'currency'].includes(String(resultType))
    ) {
      return 'Formula result limits require an explicitly numeric formula result type.';
    }
    const formatMin = format.min;
    const formatMax = format.max;
    const formatStep = format.step;
    if (
      (Object.hasOwn(format, 'min') && (typeof formatMin !== 'number' || !Number.isFinite(formatMin))) ||
      (Object.hasOwn(format, 'max') && (typeof formatMax !== 'number' || !Number.isFinite(formatMax))) ||
      (Object.hasOwn(format, 'step') &&
        (typeof formatStep !== 'number' || !Number.isFinite(formatStep) || formatStep <= 0)) ||
      (typeof formatMin === 'number' && typeof formatMax === 'number' && formatMin > formatMax)
    ) {
      return 'A formula result limit or step uses a format this version cannot preserve.';
    }
  }
  const numericEligible = raw.type === 'number' || raw.type === 'formula';
  if (Object.hasOwn(raw, 'display')) {
    const validDisplay =
      numericEligible &&
      (raw.display === 'bar' ||
        raw.display === 'currency' ||
        raw.display === 'percent' ||
        raw.display === 'scale');
    if (!validDisplay) {
      return 'A database property display mode is not supported by this version.';
    }
  }
  if (Object.hasOwn(raw, 'currency')) {
    if (
      !numericEligible ||
      raw.display === 'bar' ||
      raw.display === 'percent' ||
      raw.display === 'scale' ||
      typeof raw.currency !== 'string' ||
      !isValidCurrencyCode(raw.currency)
    ) {
      return 'A database property currency uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'precision')) {
    if (
      !numericEligible ||
      typeof raw.precision !== 'number' ||
      !Number.isInteger(raw.precision) ||
      raw.precision < 0 ||
      raw.precision > 20
    ) {
      return 'A database property precision uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'locale')) {
    if (!numericEligible || typeof raw.locale !== 'string' || !isValidLocaleTag(raw.locale)) {
      return 'A database property locale uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'negativeStyle')) {
    if (!numericEligible || (raw.negativeStyle !== 'minus' && raw.negativeStyle !== 'parentheses')) {
      return 'A database property negative style uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'timezone')) {
    if (
      !isTimeZoneEligiblePropType(raw.type as PropType) ||
      typeof raw.timezone !== 'string' ||
      !isValidTimeZone(raw.timezone)
    ) {
      return 'A database property timezone uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'durationUnit')) {
    if (
      raw.type !== 'duration' ||
      typeof raw.durationUnit !== 'string' ||
      !DURATION_UNITS.includes(raw.durationUnit as DurationUnit)
    ) {
      return 'A database property duration unit uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'min')) {
    if (
      !numericEligible ||
      typeof raw.min !== 'number' ||
      !Number.isFinite(raw.min) ||
      (Object.hasOwn(raw, 'max') &&
        typeof raw.max === 'number' &&
        Number.isFinite(raw.max) &&
        raw.min > raw.max)
    ) {
      return 'A database property minimum uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'max')) {
    if (
      !numericEligible ||
      typeof raw.max !== 'number' ||
      !Number.isFinite(raw.max) ||
      (raw.display === 'bar' && !Object.hasOwn(raw, 'min') && raw.max <= 0)
    ) {
      return 'A database property maximum uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'step')) {
    if (!numericEligible || typeof raw.step !== 'number' || !Number.isFinite(raw.step) || raw.step <= 0) {
      return 'A database property step uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'defaultSequence')) {
    const sequence = raw.defaultSequence;
    if (
      raw.type !== 'number' ||
      (raw.fillMode !== undefined && raw.fillMode !== 'default') ||
      Object.hasOwn(raw, 'defaultValue') ||
      Object.hasOwn(raw, 'defaultFormula') ||
      !isRecord(sequence) ||
      Object.keys(sequence).some((key) => key !== 'start' && key !== 'increment') ||
      typeof sequence.start !== 'number' ||
      !Number.isFinite(sequence.start) ||
      typeof sequence.increment !== 'number' ||
      !Number.isFinite(sequence.increment) ||
      sequence.increment <= 0 ||
      !Number.isFinite(sequence.start + sequence.increment) ||
      sequence.start + sequence.increment <= sequence.start
    ) {
      return 'A database numeric sequence uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'sequenceNext')) {
    if (raw.type !== 'number' || typeof raw.sequenceNext !== 'number' || !Number.isFinite(raw.sequenceNext)) {
      return 'A database numeric sequence counter uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'wrap') && (raw.type !== 'text' || typeof raw.wrap !== 'boolean')) {
    return 'A database text wrapping setting uses a format this version cannot preserve.';
  }
  if (Object.hasOwn(raw, 'relation')) {
    if (raw.type !== 'relation' || typeof raw.relation !== 'string' || !ID.test(raw.relation)) {
      return 'A database relation setting uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'relationLimit')) {
    if (raw.type !== 'relation' || (raw.relationLimit !== 'single' && raw.relationLimit !== 'multiple')) {
      return 'A database relation cardinality setting uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'inversePropertyId')) {
    if (
      raw.type !== 'relation' ||
      typeof raw.relation !== 'string' ||
      !ID.test(raw.relation) ||
      typeof raw.inversePropertyId !== 'string' ||
      !ID.test(raw.inversePropertyId)
    ) {
      return 'A database inverse relation link uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'notify')) {
    if (raw.type !== 'formula' || raw.notify !== true) {
      return 'A database formula notification setting uses a format this version cannot preserve.';
    }
  }
  if (Object.hasOwn(raw, 'notifyWhen')) {
    if (
      raw.type !== 'formula' ||
      raw.notify !== true ||
      typeof raw.notifyWhen !== 'string' ||
      !raw.notifyWhen.trim() ||
      raw.notifyWhen.length > 100
    ) {
      return 'A database formula notification condition uses a format this version cannot preserve.';
    }
  }
  return null;
}

function viewIssue(raw: unknown, properties: readonly unknown[] = []): string | null {
  if (!isRecord(raw)) return 'A database view is not a supported object.';
  if (unknownKey(raw, VIEW_KEYS)) return 'A database view has fields this version cannot preserve.';
  if (
    typeof raw.id !== 'string' ||
    !ID.test(raw.id) ||
    typeof raw.name !== 'string' ||
    raw.name.length > 200 ||
    !VIEW_TYPES.includes(raw.type as never)
  ) {
    return 'A database view identifier, name, or type is not supported by this version.';
  }

  for (const field of ['filters', 'sorts'] as const) {
    if (raw[field] !== undefined && !Array.isArray(raw[field])) {
      return `A database view ${field} list is not supported.`;
    }
  }
  const filters = Array.isArray(raw.filters) ? raw.filters : [];
  for (const filter of filters) {
    if (!isRecord(filter) || unknownKey(filter, FILTER_KEYS)) {
      return 'A database filter has fields this version cannot preserve.';
    }
    if (
      typeof filter.id !== 'string' ||
      !ID.test(filter.id) ||
      typeof filter.prop !== 'string' ||
      !filter.prop ||
      filter.prop.length > 64 ||
      !FILTER_OPS.has(String(filter.op)) ||
      !representablePropertyValue(filter.value)
    ) {
      return 'A database filter uses values this version cannot preserve.';
    }
  }
  const sorts = Array.isArray(raw.sorts) ? raw.sorts : [];
  for (const sort of sorts) {
    if (!isRecord(sort) || unknownKey(sort, SORT_KEYS)) {
      return 'A database sort has fields this version cannot preserve.';
    }
    if (
      typeof sort.prop !== 'string' ||
      !sort.prop ||
      sort.prop.length > 64 ||
      (sort.dir !== 'asc' && sort.dir !== 'desc')
    ) {
      return 'A database sort uses values this version cannot preserve.';
    }
  }

  for (const field of ['groupBy', 'dateProp', 'endProp'] as const) {
    if (Object.hasOwn(raw, field) && raw[field] !== null && raw[field] !== undefined) {
      if (typeof raw[field] !== 'string' || raw[field].length > 64) {
        return `A database view ${field} is not supported.`;
      }
    }
  }
  if (Object.hasOwn(raw, 'hidden')) {
    if (!Array.isArray(raw.hidden) || raw.hidden.some((id) => typeof id !== 'string' || id.length > 64)) {
      return 'A database view column list is not supported.';
    }
  }
  if (Object.hasOwn(raw, 'columns')) {
    if (!Array.isArray(raw.columns) || raw.columns.length === 0 || raw.columns.length > 200) {
      return 'A database view column order is not supported.';
    }
    const seen = new Set<string>();
    for (const id of raw.columns) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || seen.has(id)) {
        return 'A database view column order contains values this version cannot preserve.';
      }
      seen.add(id);
    }
  }
  if (Object.hasOwn(raw, 'order')) {
    if (!Array.isArray(raw.order) || raw.order.length > 200) {
      return 'A published database view column order is not supported.';
    }
    const seen = new Set<string>();
    for (const id of raw.order) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || seen.has(id)) {
        return 'A published database view column order contains values this version cannot preserve.';
      }
      seen.add(id);
    }
  }
  if (Object.hasOwn(raw, 'order') && Object.hasOwn(raw, 'columns')) {
    const publishedOrder = raw.order;
    const currentOrder = raw.columns;
    const sameOrder = Array.isArray(publishedOrder) && Array.isArray(currentOrder) &&
      publishedOrder.length === currentOrder.length &&
      publishedOrder.every((id, index) => id === currentOrder[index]);
    if (!sameOrder) {
      return 'A database view has conflicting published and current column orders.';
    }
  }
  if (Object.hasOwn(raw, 'widths')) {
    if (!isRecord(raw.widths) || Object.keys(raw.widths).length > 200) {
      return 'A database view width map is not supported.';
    }
    for (const [id, width] of Object.entries(raw.widths)) {
      if (
        id.length > 64 ||
        typeof width !== 'number' ||
        !Number.isFinite(width) ||
        !Number.isInteger(width) ||
        width < 80 ||
        width > 1200
      ) {
        return 'A database view width uses values this version cannot preserve.';
      }
    }
  }

  for (const field of ['groupOrder', 'hiddenGroups', 'collapsedGroups'] as const) {
    const value = raw[field];
    if (
      Object.hasOwn(raw, field) &&
      (!Array.isArray(value) ||
        value.length > 200 ||
        value.some((key) => typeof key !== 'string' || key.length === 0 || key.length > 64))
    ) {
      return `A database view ${field} list contains values this version cannot preserve.`;
    }
  }
  if (Object.hasOwn(raw, 'hideEmptyGroups') && typeof raw.hideEmptyGroups !== 'boolean') {
    return 'A database view empty-group setting is not supported.';
  }
  if (
    Object.hasOwn(raw, 'limit') &&
    (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 0 || raw.limit > 10_000)
  ) {
    return 'A database view row limit is not supported.';
  }
  if (
    Object.hasOwn(raw, 'frozen') &&
    (typeof raw.frozen !== 'number' || !Number.isInteger(raw.frozen) || raw.frozen <= 0 || raw.frozen > 20)
  ) {
    return 'A database view frozen-column count is not supported.';
  }
  if (
    Object.hasOwn(raw, 'frozenThrough') &&
    (typeof raw.frozenThrough !== 'string' || !ID.test(raw.frozenThrough))
  ) {
    return 'A published database view frozen-column anchor is not supported.';
  }
  if (Object.hasOwn(raw, 'frozenThrough') && Object.hasOwn(raw, 'frozen')) {
    const propertyIds = properties.flatMap((property) =>
      isRecord(property) && typeof property.id === 'string' ? [property.id] : [],
    );
    const allColumnIds = ['title', ...propertyIds];
    const order = Array.isArray(raw.order)
      ? raw.order as string[]
      : Array.isArray(raw.columns)
        ? raw.columns as string[]
        : [];
    const explicitlyOrdered = order.filter((id) => allColumnIds.includes(id));
    const fullOrder = [
      ...explicitlyOrdered,
      ...allColumnIds.filter((id) => !explicitlyOrdered.includes(id)),
    ];
    const hidden = new Set(Array.isArray(raw.hidden) ? raw.hidden.filter((id): id is string => typeof id === 'string') : []);
    const visibleOrder = fullOrder.filter((id) => id === 'title' || !hidden.has(id));
    const anchorIndex = visibleOrder.indexOf(String(raw.frozenThrough));
    if (anchorIndex < 0 || anchorIndex + 1 !== raw.frozen) {
      return 'A database view has conflicting published and current frozen-column settings.';
    }
  }
  if (
    Object.hasOwn(raw, 'rowHeight') &&
    raw.rowHeight !== 'compact' &&
    raw.rowHeight !== 'normal' &&
    raw.rowHeight !== 'tall'
  ) {
    return 'A database view row height setting is not supported.';
  }
  if (Object.hasOwn(raw, 'search') && (typeof raw.search !== 'string' || raw.search.length > 500)) {
    return 'A database view quick-search value is not supported.';
  }
  if (Object.hasOwn(raw, 'footerCalculations')) {
    if (!isRecord(raw.footerCalculations) || Object.keys(raw.footerCalculations).length > 200) {
      return 'A database view footer calculation map is not supported.';
    }
    for (const [propId, calculation] of Object.entries(raw.footerCalculations)) {
      if (!ID.test(propId) || !FOOTER_CALCULATIONS.includes(calculation as (typeof FOOTER_CALCULATIONS)[number])) {
        return 'A database view footer calculation uses values this version cannot preserve.';
      }
    }
  }
  if (Object.hasOwn(raw, 'summaries')) {
    if (!isRecord(raw.summaries) || Object.keys(raw.summaries).length > 200) {
      return 'A database view summary map is not supported.';
    }
    for (const [propId, operation] of Object.entries(raw.summaries)) {
      if (!ID.test(propId) || !SUMMARY_OPERATIONS.includes(operation as (typeof SUMMARY_OPERATIONS)[number])) {
        return 'A database view summary uses values this version cannot preserve.';
      }
    }
  }
  if (Object.hasOwn(raw, 'widgets')) {
    if (!Array.isArray(raw.widgets) || raw.widgets.length > 40) {
      return 'A database view widget list is not supported.';
    }
    const ids = new Set<string>();
    for (const widget of raw.widgets) {
      if (!isRecord(widget) || unknownKey(widget, WIDGET_KEYS)) {
        return 'A dashboard widget has fields this version cannot preserve.';
      }
      if (
        typeof widget.id !== 'string' ||
        !ID.test(widget.id) ||
        ids.has(widget.id) ||
        !WIDGET_KINDS.includes(widget.kind as never) ||
        (widget.prop !== undefined &&
          widget.prop !== null &&
          (typeof widget.prop !== 'string' || widget.prop.length > 64))
      ) {
        return 'A dashboard widget uses a shape this version cannot preserve.';
      }
      ids.add(widget.id);
      if (
        Object.hasOwn(widget, 'title') &&
        (typeof widget.title !== 'string' || widget.title.trim().length === 0 || widget.title.length > 80)
      ) {
        return 'A dashboard widget title uses a format this version cannot preserve.';
      }
      if (Object.hasOwn(widget, 'wide') && typeof widget.wide !== 'boolean') {
        return 'A dashboard widget width setting is not supported.';
      }
    }
  }
  return null;
}

function representableScalarValue(raw: unknown): boolean {
  return (
    raw === null ||
    typeof raw === 'string' ||
    typeof raw === 'boolean' ||
    (typeof raw === 'number' && Number.isFinite(raw))
  );
}

function representablePropertyValue(raw: unknown): boolean {
  return (
    representableScalarValue(raw) || (Array.isArray(raw) && raw.every((item) => typeof item === 'string'))
  );
}

function unknownKey(raw: Record<string, unknown>, accepted: ReadonlySet<string>): boolean {
  return Object.keys(raw).some((key) => !accepted.has(key));
}

function unsupportedMarkerIssue(body: string, options: PageContentSafetyOptions, controlIds: ReadonlySet<string>): string | null {
  if (hasOverdeepPolarisDadosView(body)) {
    return 'The page contains a Morrow block marker beyond the supported wrapper depth.';
  }
  const viewIds = new Set<string>();
  const allowedViewMarkers = new Map<string, number>();
  const allowedImageMarkers = new Map<string, number>();
  const allowedBlockBackgroundMarkers = new Map<string, number>();
  const expectedBlockBackgrounds = new Map<string, number>();
  const seenBlockBackgroundOwners = new Set<string>();
  const allowedToggleBoundaryMarkers = new Map<string, number>();
  const expectedToggleBoundaries = new Map<string, number>();
  for (const token of markerTokens(body)) {
    if (token.unrepresentableEmptyPlaceholder) {
      return 'The page contains an empty paragraph placeholder with multiple line breaks this version cannot safely edit.';
    }
    const standaloneComments = token.type === 'html_block' ? standaloneHtmlComments(token.content) : null;
    const markers = /<!--[ \t\r\n]*morrow:([a-z][\w-]*)/gi;
    let match: RegExpExecArray | null;
    while ((match = markers.exec(token.content))) {
      const markerName = match[1]!.toLowerCase();
      const commentStart = match.index;
      const commentEnd = token.content.indexOf('-->', commentStart);
      if (commentEnd === -1) {
        return 'The page contains a Morrow block marker this version cannot safely edit.';
      }
      const comment = token.content.slice(commentStart, commentEnd + 3).trim();
      const standaloneMorrowMarker =
        token.type === 'html_block' &&
        standaloneComments !== null &&
        standaloneComments.includes(comment) &&
        !token.invalidListPosition;
      if (markerName === 'image') {
        if (
          !standaloneMorrowMarker ||
          standaloneComments!.some((candidate) => !/<!--[ \t\r\n]*morrow:/i.test(candidate)) ||
          !token.standaloneImage ||
          !isRepresentableLegacyImageMarker(comment)
        ) {
          return 'The page contains a Morrow block marker this version cannot safely edit.';
        }
        allowedImageMarkers.set(comment, (allowedImageMarkers.get(comment) ?? 0) + 1);
        continue;
      }
      if (markerName === 'block-background') {
        const color = parseBlockBackgroundMarker(comment);
        const standaloneStackAllowed =
          standaloneMorrowMarker &&
          standaloneComments!.every(
            (candidate) =>
              /<!--[ \t\r\n]*morrow:(?:block-background|toggle-boundary)\b/i.test(candidate) ||
              /^<!--[ \t\r\n]*align:\s*(?:left|right|center|justify)\s*-->$/.test(candidate),
          );
        const owner =
          token.type === 'html_inline'
            ? (token.inlineListParagraph || token.inlineEmptyPlaceholder) && !token.invalidListPosition
              ? 'paragraph'
              : null
            : standaloneStackAllowed
              ? token.followingOwner
              : null;
        const ownerKey =
          token.type === 'html_inline'
            ? (token.inlineListParagraph || token.inlineEmptyPlaceholder) && !token.invalidListPosition
              ? token.followingOwnerKey
              : null
            : standaloneStackAllowed
              ? token.followingOwnerKey
              : null;
        if (
          !color ||
          !owner ||
          !ownerKey ||
          seenBlockBackgroundOwners.has(ownerKey) ||
          !['heading', 'paragraph', 'blockquote', 'list'].includes(owner)
        ) {
          return 'The page contains a Morrow block marker this version cannot safely edit.';
        }
        seenBlockBackgroundOwners.add(ownerKey);
        allowedBlockBackgroundMarkers.set(
          comment,
          (allowedBlockBackgroundMarkers.get(comment) ?? 0) + 1,
        );
        const key = `${owner}\u0000${color}`;
        expectedBlockBackgrounds.set(key, (expectedBlockBackgrounds.get(key) ?? 0) + 1);
        continue;
      }
      if (
        !standaloneMorrowMarker ||
        standaloneComments!.some((candidate) => !/<!--[ \t\r\n]*morrow:/i.test(candidate))
      ) {
        return 'The page contains a Morrow block marker this version cannot safely edit.';
      }
      if (markerName === 'toggle-boundary') {
        const boundary = parseToggleBoundaryMarker(comment);
        const stackAllowed = standaloneComments!.every(
          (candidate) =>
            /<!--[ \t\r\n]*morrow:(?:block-background|toggle-boundary)\b/i.test(candidate) ||
            /^<!--[ \t\r\n]*align:\s*(?:left|right|center|justify)\s*-->$/.test(candidate),
        );
        if (!boundary || !stackAllowed || token.followingOwner !== 'heading') {
          return 'The page contains a Morrow block marker this version cannot safely edit.';
        }
        allowedToggleBoundaryMarkers.set(comment, (allowedToggleBoundaryMarkers.get(comment) ?? 0) + 1);
        expectedToggleBoundaries.set(comment, (expectedToggleBoundaries.get(comment) ?? 0) + 1);
        continue;
      }
      if (markerName !== 'polaris-dados-view') {
        return 'The page contains a Morrow block marker this version cannot safely edit.';
      }
      const view = decodePolarisDadosViewMarker(comment);
      if (!view || viewIds.has(view.viewId)) {
        return 'The page contains a Morrow block marker this version cannot safely edit.';
      }
      viewIds.add(view.viewId);
      allowedViewMarkers.set(comment, (allowedViewMarkers.get(comment) ?? 0) + 1);
    }
  }
  const expectedImageMarkers = new Map(allowedImageMarkers);
  for (const marker of rawMorrowComments(body)) {
    if (!marker.closed) {
      return 'The page contains a Morrow block marker this version cannot safely edit.';
    }
    const allowedMarkers =
      marker.name === 'image'
        ? allowedImageMarkers
        : marker.name === 'block-background'
          ? allowedBlockBackgroundMarkers
          : marker.name === 'toggle-boundary'
            ? allowedToggleBoundaryMarkers
          : allowedViewMarkers;
    if (
      marker.name !== 'image' &&
      marker.name !== 'polaris-dados-view' &&
      marker.name !== 'block-background' &&
      marker.name !== 'toggle-boundary'
    ) {
      return 'The page contains a Morrow block marker this version cannot safely edit.';
    }
    const remaining = allowedMarkers.get(marker.comment) ?? 0;
    if (remaining === 0) return 'The page contains a Morrow block marker this version cannot safely edit.';
    allowedMarkers.set(marker.comment, remaining - 1);
  }
  if (
    viewIds.size > 0 ||
    allowedImageMarkers.size > 0 ||
    allowedBlockBackgroundMarkers.size > 0 ||
    allowedToggleBoundaryMarkers.size > 0
  ) {
    let parsed: DocNode;
    try {
      parsed = markdownToDoc(body);
    } catch {
      return 'The page contains a Morrow block marker this version cannot safely edit.';
    }
    if (!validateDoc(parsed).ok) {
      return 'The page contains a Morrow block marker this version cannot safely edit.';
    }
    const parsedViewIds: string[] = [];
    const remainingImageMarkers = new Map(expectedImageMarkers);
    const parsedBlockBackgrounds = new Map<string, number>();
    const parsedToggleBoundaries = new Map<string, number>();
    let invalidImageMarker = false;
    walk(parsed, (node) => {
      if (node.type === 'polarisDadosView' && typeof node.attrs?.viewId === 'string') {
        parsedViewIds.push(node.attrs.viewId);
      }
      const backgroundOwner =
        node.type === 'heading'
          ? 'heading'
          : node.type === 'paragraph'
            ? 'paragraph'
            : node.type === 'blockquote'
              ? 'blockquote'
              : ['bulletList', 'orderedList', 'taskList'].includes(node.type)
                ? 'list'
                : null;
      const blockColor = validEditorColor(node.attrs?.backgroundColor);
      if (
        backgroundOwner &&
        blockColor &&
        (blockColor.startsWith('#') || expectedBlockBackgrounds.has(`${backgroundOwner}\u0000${blockColor}`))
      ) {
        const key = `${backgroundOwner}\u0000${blockColor}`;
        parsedBlockBackgrounds.set(key, (parsedBlockBackgrounds.get(key) ?? 0) + 1);
      }
      if (node.type === 'heading' && node.attrs?.toggleBoundary !== undefined && node.attrs.toggleBoundary !== null) {
        const marker = formatToggleBoundaryMarker(node.attrs.toggleBoundary);
        if (!marker) {
          invalidImageMarker = true;
          return;
        }
        parsedToggleBoundaries.set(marker, (parsedToggleBoundaries.get(marker) ?? 0) + 1);
      }
      if (node.type !== 'image' || !isRecord(node.attrs?.markerMetadata)) return;
      const metadata = node.attrs.markerMetadata;
      const raw = metadata.raw;
      if (
        typeof raw !== 'string' ||
        !remainingImageMarkers.has(raw) ||
        !isRepresentableLegacyImageMarker(raw) ||
        imageMarkerFromMetadata(metadata, node.attrs ?? {}) !== raw
      ) {
        invalidImageMarker = true;
        return;
      }
      const count = remainingImageMarkers.get(raw)!;
      if (count <= 0) {
        invalidImageMarker = true;
        return;
      }
      const href = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      if (!href || !markdownHrefPath(href) || !options.resolveAttachmentHref?.(href)) {
        invalidImageMarker = true;
        return;
      }
      remainingImageMarkers.set(raw, count - 1);
    });
    if (
      parsedViewIds.length !== viewIds.size ||
      parsedViewIds.some((viewId) => !viewIds.has(viewId)) ||
      invalidImageMarker ||
      [...remainingImageMarkers.values()].some((count) => count !== 0) ||
      [...expectedBlockBackgrounds].some(([ownerColor, count]) => {
        const parsedCount = parsedBlockBackgrounds.get(ownerColor) ?? 0;
        const color = ownerColor.slice(ownerColor.indexOf('\u0000') + 1);
        const paletteColor = (COLORS as readonly string[]).includes(color);
        return ownerColor.startsWith('list\u0000') || paletteColor
          ? parsedCount < count
          : parsedCount !== count;
      }) ||
      [...parsedBlockBackgrounds].some(([ownerColor, parsedCount]) => {
        const expectedCount = expectedBlockBackgrounds.get(ownerColor) ?? 0;
        const color = ownerColor.slice(ownerColor.indexOf('\u0000') + 1);
        const paletteColor = (COLORS as readonly string[]).includes(color);
        return ownerColor.startsWith('list\u0000') || paletteColor
          ? expectedCount === 0
          : expectedCount !== parsedCount;
      }) ||
      [...expectedToggleBoundaries].some(([marker, count]) => parsedToggleBoundaries.get(marker) !== count) ||
      [...parsedToggleBoundaries].some(([marker, count]) => expectedToggleBoundaries.get(marker) !== count)
    ) {
      return 'The page contains a Morrow block marker this version cannot safely edit.';
    }
  }

  const columnLayout = columnLayoutIssue(body);
  if (columnLayout.issue) return columnLayout.issue;

  let supportedToggleSummaryBackgrounds = 0;
  let supportedToggleSummaryFormats = 0;
  const toggleIssue = toggleMarkupIssue(body, (name) => {
    if (name === 'data-block-background') supportedToggleSummaryBackgrounds++;
    if (name === 'data-morrow-summary-format') supportedToggleSummaryFormats++;
  });
  if (toggleIssue) return toggleIssue;

  const activeMarkup = htmlMarkupFromMarkdown(body);
  const withoutKnownInlineMarkers = activeMarkup.replace(
    /<span\s+data-morrow-control=["']([A-Za-z0-9_-]{1,64})["']\s*>[^<>]*<\/span\s*>/gi,
    (markup, id: string) => (controlIds.has(id) ? ' '.repeat(markup.length) : markup),
  ).replace(
    /<span\s+data-morrow-result=["']([^"']*)["']\s*>[^<>]*<\/span\s*>/gi,
    (markup, encoded: string) => (decodeInlineFormulaAttrs(encoded) ? ' '.repeat(markup.length) : markup),
  );
  const widthAttributeCount = countHtmlAttributes(withoutKnownInlineMarkers, /\sdata-widths\b/i);
  const blockBackgroundAttributeCount = countHtmlAttributes(
    withoutKnownInlineMarkers,
    /\sdata-block-background\b/i,
  );
  const summaryFormatAttributeCount = countHtmlAttributes(
    withoutKnownInlineMarkers,
    /\sdata-morrow-summary-format\b/i,
  );
  const withoutSupportedSummaryFormats = withoutKnownInlineMarkers.replace(
    /\sdata-morrow-summary-format\s*=\s*(?:(["'])markdown\1|markdown(?=[\s/>]))/gi,
    (markup) => ' '.repeat(markup.length),
  );
  if (
    hasHtmlAttribute(withoutSupportedSummaryFormats, /\sdata-morrow-[\w-]+\b/i) ||
    blockBackgroundAttributeCount !== supportedToggleSummaryBackgrounds ||
    summaryFormatAttributeCount !== supportedToggleSummaryFormats ||
    widthAttributeCount !== columnLayout.widthsAttributeCount ||
    hasHtmlAttribute(withoutKnownInlineMarkers, /\sdata-block-id\b/i)
  ) {
    return 'The page contains a layout, formula, or block attribute this version cannot safely edit.';
  }

  return null;
}

function standaloneHtmlComments(source: string): string[] | null {
  const comments = [...source.matchAll(/<!--[\s\S]*?-->/g)].map((match) => match[0]);
  if (comments.length === 0) return null;
  const remainder = source.replace(/<!--[\s\S]*?-->/g, '').trim();
  return remainder ? null : comments;
}

function toggleMarkupIssue(body: string, onSupportedSummaryAttribute?: (name: string) => void): string | null {
  const tokens = markerMarkdown.parse(body, {});
  let openToggles = 0;

  for (const token of tokens) {
    if (token.type === 'inline') {
      for (const child of token.children ?? []) {
        if (child.type !== 'html_inline') continue;
        if (/^<(?:details|summary)\b[^>]*\s+[^>]*>/i.test(child.content.trim())) {
          return 'Toggle attributes are supported only on a direct summary or details HTML block.';
        }
      }
      continue;
    }
    if (token.type !== 'html_block') continue;

    const html = token.content.trim();
    const inspected = inspectToggleMarkup(html);
    if (
      openToggles === 0 &&
      inspected.detailsTags.length === 0 &&
      inspected.summaryTags.length === 0 &&
      isSelfContainedOrdinaryDivTree(html)
    ) {
      continue;
    }

    const directStructure = classifyDetailsHtmlBlock(html, false);
    const structure =
      directStructure.kind !== 'raw'
        ? directStructure
        : openToggles > 0 && inspected.detailsTags.length === 0
          ? classifyDetailsHtmlBlock(html, true)
          : directStructure;

    if (structure.kind === 'raw') {
      if (inspected.detailsTags.length > 0 || inspected.summaryTags.length > 0) {
        return 'Toggle HTML must be a direct details block this version can safely preserve.';
      }
      continue;
    }

    if (structure.kind === 'close') {
      if (openToggles === 0) continue;
      if (html.slice(structure.close.end).trim()) {
        return 'A toggle close tag has trailing HTML this version cannot safely preserve.';
      }
      openToggles--;
      continue;
    }

    const header = readToggleSummaryHeader(html);
    if (inspected.summaryTags.length > 0 && !header) {
      return 'A toggle summary is not in a structure this version can safely preserve.';
    }
    if (structure.close && html.slice(structure.close.end).trim()) {
      return 'A toggle close tag has trailing HTML this version cannot safely preserve.';
    }
    for (const details of inspected.detailsTags) {
      if (!isSupportedDetailsTag(details)) {
        return 'A details block uses attributes this version cannot safely preserve.';
      }
    }
    const representedSummaries = new Set<number>();
    for (const candidate of inspected.headers) {
      representedSummaries.add(candidate.summary.start);
      if (!candidate.supported || !isSupportedSummaryTag(candidate.summary)) {
        return 'A toggle summary uses attributes this version cannot safely preserve.';
      }
      for (const name of toggleExtensionAttributeNames(candidate.summary)) {
        onSupportedSummaryAttribute?.(name);
      }
      const title = html.slice(candidate.titleStart, candidate.titleEnd);
      if (!parseToggleSummaryInline(title)) {
        return 'A toggle summary uses inline HTML or content this version cannot safely preserve.';
      }
    }
    for (const summary of inspected.summaryTags) {
      if (!representedSummaries.has(summary.start)) {
        return 'A toggle summary is not in a structure this version can safely preserve.';
      }
    }
    if (!structure.close) openToggles++;
  }

  if (openToggles !== 0) {
    return 'A details block is incomplete and cannot be safely preserved.';
  }

  const sourceMarkup = htmlMarkupFromMarkdown(body);
  const inspection = inspectToggleMarkup(sourceMarkup);
  const structureTags = [...inspection.detailsTags, ...inspection.detailsCloseTags].sort(
    (left, right) => left.start - right.start,
  );
  const detailsStack: ToggleHtmlTag[] = [];
  for (const tag of structureTags) {
    if (tag.selfClosing || tag.malformed) {
      return 'A details block uses markup this version cannot safely preserve.';
    }
    if (tag.closing) {
      if (detailsStack.length === 0) return 'A details close tag has no matching opening tag.';
      detailsStack.pop();
    } else {
      detailsStack.push(tag);
    }
  }
  if (detailsStack.length > 0) return 'A details block is incomplete and cannot be safely preserved.';

  if (inspection.detailsTags.length > 0 || inspection.summaryTags.length > 0) {
    let parsed: DocNode;
    try {
      parsed = markdownToDoc(body);
    } catch {
      return 'Toggle HTML could not be represented by this version.';
    }
    let parsedDetails = 0;
    let parsedSummaries = 0;
    let invalidParsedDetails = false;
    walk(parsed, (node) => {
      if (node.type !== 'details') return;
      parsedDetails++;
      const summary = node.content?.[0];
      const content = node.content?.[1];
      if (summary?.type !== 'detailsSummary' || content?.type !== 'detailsContent' || node.content?.length !== 2) {
        invalidParsedDetails = true;
        return;
      }
      parsedSummaries++;
    });
    if (
      invalidParsedDetails ||
      parsedDetails !== inspection.detailsTags.length ||
      parsedSummaries !== inspection.summaryTags.length
    ) {
      return 'Toggle HTML is not fully consumed by a representable details structure.';
    }
  }
  return null;
}

function isSelfContainedOrdinaryDivTree(fragment: string): boolean {
  const scanFragment = fragment.replace(/<!--[\s\S]*?-->/g, '');
  if (/<!--|-->/.test(scanFragment)) return false;

  const divTags = [...scanFragment.matchAll(/<\/?div\b[^>]*>/gi)];
  if (divTags.length < 2) return false;

  const attributePattern = /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g;
  let depth = 0;
  let previousEnd = 0;

  for (const match of divTags) {
    const start = match.index!;
    const tag = match[0]!.trim();
    if (/^<\//.test(tag)) {
      if (!/^<\/div\s*>$/i.test(tag) || depth === 0) return false;
      depth--;
    } else {
      if (/\/\s*>$/.test(tag)) return false;
      const attributeSource = /^<div\b([\s\S]*?)\s*>$/i.exec(tag)?.[1];
      if (attributeSource === undefined) return false;
      const attributes = [...attributeSource.matchAll(attributePattern)];
      if (
        attributeSource.replace(attributePattern, '').trim() !== '' ||
        new Set(attributes.map((attribute) => attribute[1]!.toLowerCase())).size !== attributes.length ||
        attributes.some((attribute) => ['data-columns', 'data-column'].includes(attribute[1]!.toLowerCase()))
      ) {
        return false;
      }
      depth++;
    }

    previousEnd = start + match[0]!.length;
  }

  return (
    depth === 0 &&
    scanFragment.slice(0, divTags[0]!.index!).trim() === '' &&
    scanFragment.slice(previousEnd).trim() === ''
  );
}

interface ColumnLayoutValidation {
  issue: string | null;
  widthsAttributeCount: number;
}

function columnLayoutIssue(body: string): ColumnLayoutValidation {
  const invalid = (issue: string): ColumnLayoutValidation => ({ issue, widthsAttributeCount: 0 });
  if (!/<div\b[^>]*\bdata-columns?\b/i.test(body)) return { issue: null, widthsAttributeCount: 0 };

  type ColumnFrame = { kind: 'columns'; count: number; widths: string | null };
  type Frame = ColumnFrame | { kind: 'column' | 'other' };
  const frames: Frame[] = [];
  let groupCount = 0;
  let columnCount = 0;
  let widthsAttributeCount = 0;
  const expectedWidths: string[] = [];
  const opaqueColumnFragments: string[] = [];
  const tokens = markerMarkdown.parse(body, {});

  for (const token of tokens) {
    if (token.type === 'inline') {
      const inlineTags = token.children?.filter((child) => child.type === 'html_inline') ?? [];
      if (inlineTags.some((child) => /<div\b[^>]*\bdata-columns?\b/i.test(child.content))) {
        return invalid('A column layout is embedded in inline HTML this version cannot preserve.');
      }
      continue;
    }
    if (token.type !== 'html_block') continue;

    const fragment = token.content;
    if (
      frames.some((frame) => frame.kind === 'columns' || frame.kind === 'column') &&
      isSelfContainedOrdinaryDivTree(fragment)
    ) {
      opaqueColumnFragments.push(fragment.replace(/\n+$/, ''));
      continue;
    }

    const html = fragment.replace(/<!--[\s\S]*?-->/g, '');
    const divTags = [...html.matchAll(/<\/?div\b[^>]*>/gi)];
    const consumedDivTags = [...fragment.matchAll(/<\/?div\b[^>]*>/gi)];
    const parsedLayoutTags = consumedDivTags.map((match) => parseColumnLayoutTag(match[0]!.trim()));
    const codecConsumesLayoutTags =
      consumedDivTags.length > 0 &&
      parsedLayoutTags.every((tag) => tag !== null) &&
      fragment.replace(/<\/?div\b[^>]*>/gi, '').trim() === '';
    let closedLayoutGroupInToken = false;

    for (const match of divTags) {
      const tag = match[0]!.trim();
      if (/^<\//.test(tag)) {
        const frame = frames.pop();
        if (frame?.kind === 'columns') closedLayoutGroupInToken = true;
        if (!frame && closedLayoutGroupInToken && codecConsumesLayoutTags) {
          return invalid('A column group has an extra closing wrapper this version cannot preserve.');
        }
        if (frame?.kind === 'columns') {
          if (frame.count < 2 || frame.count > MAX_COLUMNS_IN_GROUP) {
            return invalid('A column group must contain between two and seven columns.');
          }
          if (frame.widths !== null && parseLegacyColumnWidths(frame.widths, frame.count) === null) {
            return invalid('A column group has a number of widths that does not match its columns.');
          }
        }
        continue;
      }

      const hasLayoutAttribute = /\bdata-columns?\b/i.test(tag);
      if (hasLayoutAttribute) {
        const layoutTag = parseColumnLayoutTag(tag);
        if (!layoutTag || layoutTag.kind === 'close') {
          return invalid('A column layout uses wrapper attributes or markup this version cannot preserve.');
        }
        if (layoutTag.kind === 'columns') {
          const parent = frames.at(-1);
          if (parent && parent.kind !== 'column') {
            return invalid('A column group is nested in an unsupported HTML wrapper.');
          }
          groupCount++;
          if (layoutTag.widths !== null) {
            expectedWidths.push(layoutTag.widths);
            widthsAttributeCount++;
          }
          frames.push({ kind: 'columns', count: 0, widths: layoutTag.widths });
        } else {
          const parent = frames.at(-1);
          if (!parent || parent.kind !== 'columns') {
            return invalid('A column wrapper is not a direct child of a column group.');
          }
          parent.count++;
          columnCount++;
          frames.push({ kind: 'column' });
        }
        continue;
      }

      if (frames.some((frame) => frame.kind === 'columns' || frame.kind === 'column')) {
        return invalid('A column layout contains a nested div this version cannot preserve.');
      }
      frames.push({ kind: 'other' });
    }
  }

  if (frames.some((frame) => frame.kind === 'columns' || frame.kind === 'column')) {
    return invalid('A column layout has unmatched wrappers this version cannot preserve.');
  }

  if (groupCount > 0) {
    let parsed: DocNode;
    try {
      parsed = markdownToDoc(body);
    } catch {
      return invalid('A column layout could not be represented by this version.');
    }
    let parsedGroups = 0;
    let parsedColumns = 0;
    let invalidParsedGroup = false;
    const parsedWidths: string[] = [];
    const columnDescendants = new WeakSet<DocNode>();
    const rawBlockCountsInColumns = new Map<string, number>();
    walk(parsed, (node, parent) => {
      const insideColumn = node.type === 'column' || (parent !== null && columnDescendants.has(parent));
      if (insideColumn) columnDescendants.add(node);

      if (node.type === 'columns') {
        parsedGroups++;
        const children = node.content ?? [];
        if (
          children.length < 2 ||
          children.length > MAX_COLUMNS_IN_GROUP ||
          children.some((child) => child.type !== 'column')
        ) {
          invalidParsedGroup = true;
        }
        const widths = node.attrs?.widths;
        if (widths !== undefined && widths !== null) {
          if (typeof widths !== 'string' || parseLegacyColumnWidths(widths, children.length) === null) {
            invalidParsedGroup = true;
          } else {
            parsedWidths.push(widths);
          }
        }
      }
      if (node.type === 'column') parsedColumns++;
      if (node.type === 'rawBlock' && insideColumn) {
        const text = String(node.attrs?.text ?? '');
        rawBlockCountsInColumns.set(text, (rawBlockCountsInColumns.get(text) ?? 0) + 1);
      }
    });
    let preservesOpaqueFragments = true;
    for (const fragment of opaqueColumnFragments) {
      const count = rawBlockCountsInColumns.get(fragment) ?? 0;
      if (count === 0) {
        preservesOpaqueFragments = false;
        break;
      }
      if (count === 1) rawBlockCountsInColumns.delete(fragment);
      else rawBlockCountsInColumns.set(fragment, count - 1);
    }
    if (
      invalidParsedGroup ||
      parsedGroups !== groupCount ||
      parsedColumns !== columnCount ||
      JSON.stringify(parsedWidths) !== JSON.stringify(expectedWidths) ||
      !preservesOpaqueFragments ||
      !validateDoc(parsed).ok
    ) {
      return invalid('A column layout could not be represented by this version.');
    }
  }

  return { issue: null, widthsAttributeCount };
}

function rawMorrowComments(body: string): Array<{ name: string; comment: string; closed: boolean }> {
  const visible = markdownOutsideFences(body);
  const comments: Array<{ name: string; comment: string; closed: boolean }> = [];
  const openings = /<!--[ \t\r\n]*morrow:([a-z][\w-]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = openings.exec(visible))) {
    const end = visible.indexOf('-->', match.index);
    comments.push({
      name: match[1]!.toLowerCase(),
      comment: (end === -1 ? visible.slice(match.index) : visible.slice(match.index, end + 3)).trim(),
      closed: end !== -1,
    });
  }
  return comments;
}

function markdownOutsideFences(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: { character: '`' | '~'; length: number } | null = null;
  for (const line of lines) {
    const content = stripContainerMarkers(line);
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (fence) {
      if (run && run[1]![0] === fence.character && run[1]!.length >= fence.length && run[2]!.trim() === '') {
        fence = null;
      }
      output.push('');
      continue;
    }
    if (run && !(run[1]![0] === '`' && run[2]!.includes('`'))) {
      fence = { character: run[1]![0] as '`' | '~', length: run[1]!.length };
      output.push('');
      continue;
    }
    if (/^(?: {4,}|\t)/.test(content)) {
      output.push('');
      continue;
    }
    output.push(withoutInlineCode(content));
  }
  return output.join('\n');
}

function htmlMarkupFromMarkdown(source: string): string {
  const markup: string[] = [];
  for (const token of markerMarkdown.parse(source, {})) {
    if (token.type === 'html_block') markup.push(withoutHtmlComments(token.content));
    if (token.type === 'inline') {
      for (const child of token.children ?? []) {
        if (child.type === 'html_inline' && !child.content.trimStart().startsWith('<!--'))
          markup.push(child.content);
      }
    }
  }
  return markup.join('\n');
}

function withoutHtmlComments(markup: string): string {
  let output = '';
  let cursor = 0;
  while (cursor < markup.length) {
    const start = markup.indexOf('<!--', cursor);
    if (start === -1) return output + markup.slice(cursor);
    output += markup.slice(cursor, start);
    const end = markup.indexOf('-->', start + 4);
    if (end === -1) return output;
    cursor = end + 3;
  }
  return output;
}

function hasHtmlAttribute(markup: string, attribute: RegExp): boolean {
  return countHtmlAttributes(markup, attribute) > 0;
}

function countHtmlAttributes(markup: string, attribute: RegExp): number {
  const source = markup.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const tags = /<\/?[A-Za-z][\w:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?>/g;
  let count = 0;
  for (const match of source.matchAll(tags)) {
    let markup = match[0].replace(/^<\/?[A-Za-z][\w:-]*/, '').replace(/>$/, '');
    while (markup) {
      markup = markup.replace(/^\s+/, '');
      if (!markup) break;
      if (markup.startsWith('/')) break;
      const name = /^[^\s=/>]+/.exec(markup)?.[0];
      if (!name) break;
      if (attribute.test(` ${name} `)) count++;
      markup = markup.slice(name.length).replace(/^\s+/, '');
      if (!markup.startsWith('=')) continue;
      markup = markup.slice(1).replace(/^\s+/, '');
      const quote = markup[0];
      if (quote === '"' || quote === "'") {
        const end = markup.indexOf(quote, 1);
        if (end < 0) break;
        markup = markup.slice(end + 1);
      } else {
        markup = markup.replace(/^[^\s>]*/, '');
      }
    }
  }
  return count;
}

function stripContainerMarkers(line: string): string {
  let content = line;
  for (let depth = 0; depth < MAX_DOC_DEPTH; depth++) {
    const quote = /^ {0,3}>[ \t]?/.exec(content);
    if (quote) {
      content = content.slice(quote[0].length);
      continue;
    }
    const list = /^ {0,3}(?:[-+*]|\d+[.)])(?:[ \t]+|$)/.exec(content);
    if (list) {
      content = content.slice(list[0].length);
      continue;
    }
    break;
  }
  return content;
}

function withoutInlineCode(line: string): string {
  let output = '';
  for (let index = 0; index < line.length;) {
    if (line[index] !== '`') {
      output += line[index]!;
      index++;
      continue;
    }
    let end = index + 1;
    while (line[end] === '`') end++;
    const delimiterLength = end - index;
    let close = end;
    let matched = false;
    while (close < line.length) {
      if (line[close] !== '`') {
        close++;
        continue;
      }
      let runEnd = close + 1;
      while (line[runEnd] === '`') runEnd++;
      if (runEnd - close === delimiterLength) {
        index = runEnd;
        matched = true;
        break;
      }
      close = runEnd;
    }
    if (!matched) {
      output += line.slice(index, end);
      index = end;
    }
  }
  return output;
}

function hasOverdeepPolarisDadosView(body: string): boolean {
  const source = markdownOutsideFences(body);
  const structure =
    /<\/?(?:details|aside)\b[^>]*>|<div\b[^>]*data-(?:columns|column)\b[^>]*>|<\/div\s*>|<!--[ \t\r\n]*morrow:polaris-dados-view\s*:/gi;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = structure.exec(source))) {
    const token = match[0];
    if (/^<!--[ \t\r\n]*morrow:/i.test(token)) {
      if (depth > MAX_DOC_DEPTH) return true;
    } else if (/^<\/(?:details|aside|div)\b/i.test(token)) {
      depth = Math.max(0, depth - 1);
    } else {
      depth++;
    }
  }
  return false;
}

interface MarkerToken {
  type: string;
  content: string;
  invalidListPosition: boolean;
  standaloneImage: boolean;
  followingOwner: 'heading' | 'paragraph' | 'blockquote' | 'list' | null;
  followingOwnerKey: string | null;
  inlineListParagraph: boolean;
  inlineEmptyPlaceholder: boolean;
  unrepresentableEmptyPlaceholder?: boolean;
}

function markerTokens(body: string, depth = 0, invalidListAncestor = false): MarkerToken[] {
  const found: MarkerToken[] = [];
  const listItems: Array<{ level: number; hasBlock: boolean; leadingParagraph: boolean }> = [];
  let tableDepth = 0;
  const tokens = markerMarkdown.parse(body, {});
  const blockTokens = new Set([
    'blockquote_open',
    'bullet_list_open',
    'ordered_list_open',
    'heading_open',
    'fence',
    'code_block',
    'hr',
    'table_open',
    'html_block',
  ]);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.type === 'table_open') tableDepth++;
    if (token.type === 'table_close') tableDepth = Math.max(0, tableDepth - 1);
    if (token.type === 'list_item_open') {
      listItems.push({ level: token.level, hasBlock: false, leadingParagraph: false });
      continue;
    }
    if (token.type === 'list_item_close') {
      while (listItems.length > 0 && listItems[listItems.length - 1]!.level >= token.level) listItems.pop();
      continue;
    }
    const listItem = listItems[listItems.length - 1];
    const directListBlock = listItem !== undefined && token.level === listItem.level + 1;
    if (token.type === 'paragraph_open' && directListBlock && !listItem!.hasBlock) {
      listItem!.leadingParagraph = true;
    }
    if (token.type === 'html_block') {
      const invalidListPosition = invalidListAncestor || listItems.some((item) => !item.leadingParagraph);
      if (directListBlock && !listItem!.hasBlock && /^<br\s*\/?>$/i.test(token.content.trim())) {
        listItem!.leadingParagraph = true;
      }
      if (directListBlock) listItem!.hasBlock = true;
      const nested = depth < MAX_DOC_DEPTH ? nestedHtmlMarkdown(token.content) : null;
      const following = tokens.slice(index + 1, index + 4);
      const standaloneImage =
        following.length === 3 &&
        following[0]!.type === 'paragraph_open' &&
        following[1]!.type === 'inline' &&
        following[1]!.children?.length === 1 &&
        following[1]!.children[0]!.type === 'image' &&
        following[2]!.type === 'paragraph_close';
      if (nested) {
        if (/<!--[ \t\r\n]*morrow:/i.test(nested.outside)) {
          found.push({
            type: token.type,
            content: token.content,
            invalidListPosition,
            standaloneImage: false,
            followingOwner: null,
            followingOwnerKey: null,
            inlineListParagraph: false,
            inlineEmptyPlaceholder: false,
          });
        } else {
          found.push(...markerTokens(nested.body, depth + 1, invalidListPosition));
        }
      } else {
        const following = followingTokenOwner(tokens, index + 1, token.level);
        found.push({
          type: token.type,
          content: token.content,
          invalidListPosition,
          standaloneImage,
          followingOwner: following?.owner ?? null,
          followingOwnerKey: following?.key ?? null,
          inlineListParagraph: false,
          inlineEmptyPlaceholder: false,
        });
      }
    }
    if (
      directListBlock &&
      blockTokens.has(token.type) &&
      token.type !== 'html_block' &&
      token.type !== 'paragraph_open'
    ) {
      listItem!.hasBlock = true;
    }
    if (token.type === 'inline') {
      const children = token.children ?? [];
      const emptyShape = inspectEmptyPlaceholderShape(children, { allowTaskPrefix: listItem !== undefined });
      if (emptyShape && emptyShape.breakCount > 1) {
        found.push({
          type: 'html_inline',
          content: '',
          invalidListPosition: false,
          standaloneImage: false,
          followingOwner: null,
          followingOwnerKey: null,
          inlineListParagraph: false,
          inlineEmptyPlaceholder: false,
          unrepresentableEmptyPlaceholder: true,
        });
      }
      for (const child of children) {
        if (child.type === 'html_inline') {
          const emptyPlaceholderMarkerSupported =
            emptyShape === null ||
            (emptyShape.breakCount === 1 &&
              (emptyShape.taskPrefix
                ? taskEmptyPlaceholderBackgroundMarker(children, child)
                : emptyPlaceholderBackgroundMarker(children, child, true)));
          const inlineListParagraph =
            tableDepth === 0 &&
            listItem !== undefined &&
            listItem.leadingParagraph &&
            token.level === listItem.level + 2 &&
            trailingInlineBackgroundMarker(token.children ?? [], child) &&
            emptyPlaceholderMarkerSupported;
          const inlineEmptyPlaceholder =
            tableDepth === 0 &&
            emptyPlaceholderBackgroundMarker(
              token.children ?? [],
              child,
              listItem !== undefined && listItem.leadingParagraph && token.level === listItem.level + 2,
            );
          const inlineOwner = inlineListParagraph || inlineEmptyPlaceholder;
          found.push({
            type: child.type,
            content: child.content,
            invalidListPosition: invalidListAncestor || listItems.some((item) => !item.leadingParagraph),
            standaloneImage: false,
            followingOwnerKey: inlineOwner ? `inline:${index}` : null,
            followingOwner: inlineEmptyPlaceholder ? 'paragraph' : null,
            inlineListParagraph,
            inlineEmptyPlaceholder,
          });
        }
      }
    }
  }
  return found;
}

function emptyPlaceholderBackgroundMarker(children: Token[], marker: Token, allowItemBackground: boolean): boolean {
  const metadata = parseEmptyPlaceholderInline(children, { allowOfficialBackground: allowItemBackground });
  return Boolean(
    metadata &&
      metadata.paragraphBackgroundIndex === children.indexOf(marker) &&
      metadata.paragraphBackground === parseBlockBackgroundMarker(marker.content),
  );
}

function taskEmptyPlaceholderBackgroundMarker(children: Token[], marker: Token): boolean {
  const shape = inspectEmptyPlaceholderShape(children, { allowTaskPrefix: true });
  if (!parseBlockBackgroundMarker(marker.content) || shape?.taskPrefix !== true || shape.breakCount !== 1) return false;
  let taskPrefix = false;
  let markerIndex = -1;
  let officialBackgroundIndex = -1;
  for (const [index, child] of children.entries()) {
    if (child.type === 'text') {
      if (!child.content.trim()) continue;
      if (!taskPrefix && /^\[([ \u00a0xX]?)\](?:\s+|$)$/.test(child.content)) {
        taskPrefix = true;
        continue;
      }
      return false;
    }
    if (child.type !== 'html_inline') return false;
    const comment = child.content.trim();
    if (/^<br\s*\/?>$/i.test(comment)) continue;
    if (child === marker) {
      if (markerIndex !== -1) return false;
      markerIndex = index;
      continue;
    }
    if (parseBlockBackgroundMarker(comment)) return false;
    if (isSupportedTrailingItemBackground(comment)) {
      if (officialBackgroundIndex !== -1) return false;
      officialBackgroundIndex = index;
      continue;
    }
    return false;
  }
  return markerIndex >= 0 && (officialBackgroundIndex === -1 || markerIndex < officialBackgroundIndex);
}

function followingTokenOwner(
  tokens: Array<{ type: string; content: string; level?: number; map?: [number, number] | null }>,
  start: number,
  ownerLevel: number,
): { owner: NonNullable<MarkerToken['followingOwner']>; key: string } | null {
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.level !== ownerLevel) return null;
    const owner =
      token.type === 'heading_open'
        ? 'heading'
        : token.type === 'paragraph_open'
          ? 'paragraph'
          : token.type === 'blockquote_open'
            ? 'blockquote'
            : token.type === 'bullet_list_open' || token.type === 'ordered_list_open'
              ? 'list'
              : null;
    if (owner) {
      return {
        owner,
        key: `${token.type}:${token.level ?? 0}:${token.map?.join(':') ?? index}`,
      };
    }
    if (
      token.type === 'html_block' &&
      standaloneHtmlComments(token.content)?.every(
        (comment) =>
          /<!--[ \t\r\n]*morrow:(?:block-background|toggle-boundary)\b/i.test(comment) ||
          /^<!--[ \t\r\n]*align:\s*(?:left|right|center|justify)\s*-->$/.test(comment),
      )
    ) {
      continue;
    }
    return null;
  }
  return null;
}

function trailingInlineBackgroundMarker(children: Token[], marker: Token): boolean {
  const index = children.indexOf(marker);
  if (index < 0 || !parseBlockBackgroundMarker(marker.content)) return false;
  let itemBackgroundMarker = false;
  const trailingHardBreakIndex = children.at(-1)?.type === 'hardbreak' ? children.length - 1 : -1;
  return children.slice(index + 1).every((child, offset) => {
    if (child.type === 'text' && !child.content.trim()) return true;
    if (child.type === 'hardbreak') return index + 1 + offset === trailingHardBreakIndex;
    if (
      !itemBackgroundMarker &&
      child.type === 'html_inline' &&
      isSupportedTrailingItemBackground(child.content)
    ) {
      itemBackgroundMarker = true;
      return true;
    }
    return false;
  });
}

function isSupportedTrailingItemBackground(source: string): boolean {
  const comment = source.trim();
  if (/^<!--[ \t\r\n]*background:\s*#[\da-f]{6}\s*-->$/i.test(comment)) return true;
  const palette = /^<!--[ \t\r\n]*background:\s*([a-z]+)\s*-->$/i.exec(comment)?.[1];
  return Boolean(palette && (COLORS as readonly string[]).includes(palette));
}

function nestedHtmlMarkdown(source: string): { body: string; outside: string } | null {
  const html = source.trim();
  const details = /^<details[^>]*>/i.exec(html);
  const aside = /^<aside[^>]*>/i.exec(html);
  if (!details && !aside) return null;

  let bodyStart = details?.[0].length ?? aside![0].length;
  const summary = details ? /<summary[^>]*>[\s\S]*?<\/summary>/i.exec(html) : null;
  if (summary) bodyStart = summary.index + summary[0].length;
  const after = html.slice(bodyStart);
  const inner = details ? after.replace(/<\/details>\s*$/i, '') : after.replace(/<\/aside>\s*$/i, '');
  const body = inner.trim();
  if (!body || !/<!--[ \t\r\n]*morrow:/i.test(body)) return null;

  const innerStart = html.indexOf(inner, bodyStart);
  if (innerStart < 0) return null;
  const outside = html.slice(0, innerStart) + html.slice(innerStart + inner.length);
  return { body, outside };
}
