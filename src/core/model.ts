import type { Automation } from './automations';
// workspace data model, plain json shared by storage, search, export and the editor

// bump when the persisted shape changes and add a migration in migrations.ts
export const SCHEMA_VERSION = 4;

export const MAX_TITLE_LENGTH = 500;
export const MAX_PROP_DESCRIPTION_LENGTH = 500;
// an emoji, or a longer name of an icon: emoji:name for a picture of your own, icon:name:fill:colour for a
// flat one
export const MAX_ICON_LENGTH = 64;

/** Return true when `code` is a canonical 3-letter ISO 4217 currency supported by Intl. */
export function isValidCurrencyCode(code: string): boolean {
  const clean = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(clean)) return false;
  try {
    new Intl.NumberFormat('en', { style: 'currency', currency: clean });
    return true;
  } catch {
    return false;
  }
}

/** Return true when `locale` is a canonical-looking BCP 47 tag supported by Intl. */
export function isValidLocaleTag(locale: string): boolean {
  const clean = locale.trim();
  if (!clean || clean.length > 35 || /[\r\n\t]/.test(clean)) return false;
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(clean)) return false;
  try {
    const [canonical] = Intl.getCanonicalLocales(clean);
    if (!canonical) return false;
    new Intl.NumberFormat(canonical);
    return true;
  } catch {
    return false;
  }
}

/** Return true when `zone` is a valid IANA time zone supported by Intl. */
export function isValidTimeZone(zone: string): boolean {
  const clean = zone.trim();
  if (!clean || clean.length > 100 || /[\r\n\t]/.test(clean)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}
// limits that keep hostile or corrupted documents from hanging the app
export const MAX_DOC_DEPTH = 64;
export const MAX_DOC_NODES = 200_000;
export const MAX_TREE_DEPTH = 256;

export type PageId = string;

// journal holds daily notes, templates holds reusable pages, databases and canvases have their own views
export type PageKind = 'page' | 'journal' | 'templates' | 'database' | 'canvas';
export const PAGE_KINDS: readonly PageKind[] = ['page', 'journal', 'templates', 'database', 'canvas'];

export type PropType =
  | 'text'
  | 'richText'
  | 'number'
  | 'select'
  | 'multiSelect'
  | 'date'
  | 'datetime'
  | 'duration'
  | 'createdTime'
  | 'updatedTime'
  | 'checkbox'
  | 'url'
  | 'email'
  | 'phone'
  | 'file'
  | 'image'
  | 'relation'
  | 'formula';
export const PROP_TYPES: readonly PropType[] = [
  'text',
  'richText',
  'number',
  'select',
  'multiSelect',
  'date',
  'datetime',
  'duration',
  'createdTime',
  'updatedTime',
  'checkbox',
  'url',
  'email',
  'phone',
  'file',
  'image',
  'relation',
  'formula',
];
export const COLORS = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type ColorName = (typeof COLORS)[number];

/** A six-digit HEX color accepted by the editor's inline and block color controls. */
export type HexColor = `#${string}`;
export type EditorColorValue = ColorName | HexColor;

export function validHexColor(value: unknown): HexColor | null {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? (value.toLowerCase() as HexColor) : null;
}

export function validEditorColor(value: unknown): EditorColorValue | null {
  if (COLORS.includes(value as ColorName)) return value as ColorName;
  return validHexColor(value);
}

/** A palette colour or an opaque six-digit colour used by conditional formatting. */
export type ColorValue = ColorName | string;

export interface SelectOption {
  id: string;
  name: string;
  color: ColorName;
}

export type NumberDisplayMode = 'bar' | 'currency' | 'percent' | 'scale';
export type NumberNegativeStyle = 'minus' | 'parentheses';
export type FormulaResultType = 'number' | 'percent' | 'currency' | 'text' | 'checkbox' | 'date';
export const FORMULA_RESULT_TYPES: readonly FormulaResultType[] = [
  'number',
  'percent',
  'currency',
  'text',
  'checkbox',
  'date',
];
export interface FormulaResultFormat {
  currency?: string;
  locale?: string;
  dateStyle?: 'full' | 'long' | 'medium' | 'short';
  precision?: number;
  negativeFormat?: NumberNegativeStyle;
  min?: number;
  max?: number;
  step?: number;
}
export type DurationUnit = 'seconds' | 'minutes' | 'hours' | 'days';
export type RelationLimit = 'multiple' | 'single';
export const DURATION_UNITS: readonly DurationUnit[] = ['seconds', 'minutes', 'hours', 'days'];

export interface PropDef {
  id: string;
  name: string;
  type: PropType;
  options: SelectOption[];
  // manual values are the default; defaults are materialized once when a row is created
  fillMode?: 'manual' | 'default' | 'calculated';
  defaultValue?: PropValue;
  /** Stable row identities for relation defaults; cells still store current unique display titles. */
  defaultRelationRowIds?: PageId[];
  /** A numeric default assigned monotonically as rows are created, independent of format.step. */
  defaultSequence?: { start: number; increment: number };
  /** Persisted high-water mark so deletes, undo and restores never reuse assigned values. */
  sequenceNext?: number;
  defaultFormula?: string;
  defaultFormulaBindings?: FormulaReferenceBinding[];
  // optional icon shown alongside the property name; omitted when default
  icon?: string;
  // optional description shown from column header info trigger; omitted when empty
  description?: string;
  // the expression a formula property computes, see core/formula
  formula?: string;
  // formula references stay attached to the referenced database/property IDs across renames
  formulaBindings?: FormulaReferenceBinding[];
  // optional legacy scalar result declaration, enabled by the Polaris Dados v1 marker
  formulaResultType?: FormulaResultType;
  // display formatting for legacy formula results; never changes the calculated value
  format?: FormulaResultFormat;
  // a number or formula shown as a progress bar, currency, percent, or scale; omitted for plain numbers
  display?: NumberDisplayMode;
  min?: number;
  max?: number;
  step?: number;
  // ISO 4217 currency code (e.g. 'USD', 'BRL') for number/formula currency display; omitted when default
  currency?: string;
  // decimal precision (0..20), BCP 47 locale tag, and negative display style; omitted when default
  precision?: number;
  locale?: string;
  negativeStyle?: NumberNegativeStyle;
  // IANA time zone identifier (e.g. 'UTC', 'America/Sao_Paulo') for date/time properties; omitted when default
  timezone?: string;
  // optional display/input unit for duration properties; omitted for automatic compound format
  durationUnit?: DurationUnit;
  // a text property shown in full over as many lines as it takes, rather than cut off at the cell's edge
  wrap?: boolean;
  // a relation to the rows of one database, by its id, rather than to any page
  relation?: string;
  // cardinality limit for relation properties; omitted when 'multiple' (the 2.3.0 default)
  relationLimit?: RelationLimit;
  // property id on the target database for a reciprocal/inverse relation; omitted when unidirectional
  inversePropertyId?: string;
  // a formula notifies when a row's value comes to say notifyWhen, or is true when that is empty
  notify?: boolean;
  notifyWhen?: string;
}

const CALCULATED_SCALAR_TYPES: ReadonlySet<PropType> = new Set([
  'text',
  'richText',
  'number',
  'select',
  'date',
  'datetime',
  'duration',
  'checkbox',
  'url',
  'email',
  'phone',
]);

/** Whether a scalar property type can keep its identity while its value is calculated. */
export function isCalculatedScalarType(type: PropType): boolean {
  return CALCULATED_SCALAR_TYPES.has(type);
}

/** Whether the property's schema can retain an inactive or active formula expression. */
export function canStoreFormulaForProperty(property: Pick<PropDef, 'type'>): boolean {
  return property.type === 'formula' || property.type === 'relation' || isCalculatedScalarType(property.type);
}

/** Whether a property computes a value rather than reading one from a row. */
export function isCalculatedProperty(property: Pick<PropDef, 'type' | 'fillMode'>): boolean {
  return (
    property.type === 'formula' ||
    (property.fillMode === 'calculated' &&
      (property.type === 'relation' || isCalculatedScalarType(property.type)))
  );
}

export type NamedControlType =
  | 'text'
  | 'number'
  | 'slider'
  | 'scale'
  | 'progress'
  | 'checkbox'
  | 'date'
  | 'dateRange'
  | 'select'
  | 'multiSelect'
  | 'relation';

export type NamedControlValue = string | number | boolean | string[] | null;

/** Numeric and display settings supported by named controls. */
export interface NamedControlFormat {
  min?: number;
  max?: number;
  step?: number;
  scaleIcon?: 'star' | 'number';
  color?: ColorName;
  showValue?: boolean;
}

/** A page-scoped input referenced by an inline Markdown marker. */
export interface NamedControlDef {
  id: string;
  name: string;
  type: NamedControlType;
  /** Choice identities for select controls; the empty T23 field stays valid for scalar controls. */
  options?: SelectOption[];
  textFormat?: 'plain' | 'email';
  format?: NamedControlFormat;
  /** Relation target and cardinality; values contain row page IDs, never display titles. */
  relation?: { targetDatabaseId: PageId | null; multiple: boolean };
  value: NamedControlValue;
  defaultValue: NamedControlValue;
}

export interface FormulaBindingSpan {
  start: number;
  end: number;
  source: string;
}

export type FormulaReferenceBinding =
  | (FormulaBindingSpan & { kind: 'database'; databaseId: PageId })
  | (FormulaBindingSpan & { kind: 'property'; databaseId: PageId; propertyId: string })
  | (FormulaBindingSpan & { kind: 'control'; pageId: PageId; controlId: string })
  | (FormulaBindingSpan & { kind: 'result'; pageId: PageId; resultId: string })
  | (FormulaBindingSpan & { kind: 'ambiguous'; pageId: PageId });

export type FilterOp =
  'contains' | 'notContains' | 'is' | 'isNot' | 'empty' | 'notEmpty' | 'gt' | 'lt' | 'checked' | 'unchecked';

export interface FilterRule {
  id: string;
  // a property id, or title
  prop: string;
  op: FilterOp;
  value: PropValue;
}

/** A view-local style applied when a simple filter or row formula matches. */
export interface ConditionalFormatRule extends FilterRule {
  scope: 'row' | 'cell';
  /** A named control can supply the comparison value for a simple rule. */
  controlRef?: { pageId: PageId; controlId: string };
  /** Legacy `color` is the background field. */
  color?: ColorValue;
  textColor?: ColorValue;
  bold?: boolean;
  italic?: boolean;
  mode?: 'simple' | 'formula';
  formula?: string;
  formulaBindings?: FormulaReferenceBinding[];
}

/** A future or malformed stored rule that must survive unrelated view edits. */
export interface UnsupportedConditionalFormat {
  index: number;
  raw: unknown;
  reason: string;
  wholeList?: boolean;
  beforeRuleId?: string;
  afterRuleId?: string;
}

/** Shared fields for a named, guarded table action. */
interface DatabaseActionBase {
  id: string;
  name: string;
  /** The button is disabled when this declarative row filter matches the selected source row. */
  disabledWhen?: { prop: string; op: 'checked' | 'unchecked'; value: null };
}

/** A table button that creates one empty row. */
export interface DatabaseCreateRowActionDef extends DatabaseActionBase {
  type: 'createRow';
}

/** A table button that distributes one currency value into bounded rows. */
export interface DatabaseDistributeCurrencyActionDef extends DatabaseActionBase {
  type: 'distributeCurrency';
  totalProp: string;
  countProp: string;
  amountProp: string;
}

export type DatabaseActionDef = DatabaseCreateRowActionDef | DatabaseDistributeCurrencyActionDef;

export interface SortRule {
  // a property id, or title, created or updated
  prop: string;
  dir: 'asc' | 'desc';
}

export type ViewType =
  'table' | 'board' | 'calendar' | 'list' | 'gallery' | 'dashboard' | 'timeline' | 'form';

// a tile of a dashboard view: a number worked out from the rows, or a chart of them by a property
export type WidgetKind = 'count' | 'sum' | 'average' | 'min' | 'max' | 'bar' | 'hbar' | 'donut' | 'line';
export interface Widget {
  id: string;
  kind: WidgetKind;
  // the number property summed or averaged, the select a chart counts by, the date a line follows
  prop: string | null;
  title?: string;
  // across two of the grid's columns rather than one
  wide?: boolean;
}
export const VIEW_TYPES: readonly ViewType[] = [
  'table',
  'board',
  'calendar',
  'list',
  'gallery',
  'dashboard',
  'timeline',
  'form',
];
export const WIDGET_KINDS: readonly WidgetKind[] = [
  'count',
  'sum',
  'average',
  'min',
  'max',
  'bar',
  'hbar',
  'donut',
  'line',
];

export type RowHeight = 'compact' | 'normal' | 'tall';

export const FOOTER_CALCULATIONS = [
  'countAll',
  'countValues',
  'countUnique',
  'countEmpty',
  'countNonEmpty',
  'percentEmpty',
  'percentNonEmpty',
  'sum',
  'average',
  'median',
  'min',
  'max',
  'range',
  'checked',
  'unchecked',
  'percentChecked',
  'percentUnchecked',
] as const;
export type FooterCalculation = (typeof FOOTER_CALCULATIONS)[number];

export const SUMMARY_OPERATIONS = [
  'sum',
  'average',
  'median',
  'min',
  'max',
  'range',
  'count',
  'countValues',
  'countUnique',
  'countEmpty',
  'countNotEmpty',
  'percentEmpty',
  'percentNotEmpty',
  'checked',
  'unchecked',
  'percentChecked',
] as const;
export type SummaryOperation = (typeof SUMMARY_OPERATIONS)[number];

export interface ViewDef {
  id: string;
  name: string;
  type: ViewType;
  filters: FilterRule[];
  sorts: SortRule[];
  groupBy: string | null;
  dateProp: string | null;
  // where a timeline's bars end, a second date, missing for bars one day long
  endProp?: string | null;
  hidden: string[];
  // table column widths in pixels, by property id or title, missing means the default width
  widths?: Record<string, number>;
  // the order of the table's columns by property id, title among them, missing keeps the database's order
  columns?: string[];
  // the published fork's view-local column order wire key; kept separately for lossless roundtrips
  order?: string[];
  // the groups rows are split into by groupBy: their order, the ones left out and the ones folded, by key,
  // and whether groups with no rows show
  groupOrder?: string[];
  hiddenGroups?: string[];
  collapsedGroups?: string[];
  hideEmptyGroups?: boolean;
  // how many rows the view shows before more are asked for, 0 for all, missing for the default
  limit?: number;
  // how many of a table's first columns stay in place while it scrolls sideways
  frozen?: number;
  // the published fork's frozen-column anchor wire key; kept separately for lossless roundtrips
  frozenThrough?: string;
  // row height density for table views, missing means 'normal'
  rowHeight?: RowHeight;
  // quick search query active for this view, missing when empty
  search?: string;
  // one footer calculation per visible column, scoped to this view
  footerCalculations?: Record<string, FooterCalculation>;
  // summary operations from the published fork wire format; kept separately for lossless roundtrips
  summaries?: Record<string, SummaryOperation>;
  // the tiles of a dashboard view, in order
  widgets?: Widget[];
  conditionalFormats?: ConditionalFormatRule[];
  unsupportedConditionalFormats?: UnsupportedConditionalFormat[];
}

export interface DatabaseDef {
  properties: PropDef[];
  views: ViewDef[];
  /** Explicit buttons that can run guarded table operations. */
  actions?: DatabaseActionDef[];
  // Inferred from the top-level Polaris Dados v1 opt-in marker; never emitted inside database YAML.
  legacyFormulaDialect?: 'polaris-dados-v1';
  // optional custom header label for the virtual title column, omitted when default
  titleLabel?: string;
  // optional property id used as row display label in references, chips, cards and views; omitted when default
  displayPropertyId?: string | null;
  // properties set by themselves when another comes to have a value, see core/automations
  automations?: Automation[];
}

// option ids for selects, yyyy mm dd for dates
export type PropValue = string | number | boolean | string[] | null;

export interface PageMeta {
  id: PageId;
  parentId: PageId | null;
  title: string;
  icon: string | null;
  kind: PageKind;
  order: number;
  createdAt: number;
  updatedAt: number;
  // set only on the page that was trashed, its subpages are hidden with it
  trashedAt: number | null;
  // archived pages leave the sidebar but stay searchable and linkable
  archivedAt: number | null;
  // its checklists, and those of the pages inside it, stay out of Tasks, like a recipe's ingredients
  hideTasks: boolean;
  favorite: boolean;
  dailyDate: string | null;
  lastOpenedAt: number | null;
  tags: string[];
  controls?: NamedControlDef[];
  // values for the properties of the database this page is a row of, keyed by property id
  properties: Record<string, PropValue>;
  // frontmatter keys morrow gives no meaning to, such as obsidian properties, shown and edited as they are
  extra: Record<string, unknown>;
  database: DatabaseDef | null;
  // a gradient such as gradient-3, or the path of an image in the vault
  cover: string | null;
  // vertical image focus from 0 (top) to 100 (bottom), stored as morrowCoverPosition
  coverPosition: number;
  // the page file is encrypted with a password, its content is only in memory while it is unlocked
  encrypted: boolean;
  /** Legacy T29 per-page choice. Missing/null means the published default: background on. */
  calculatedResultBackground?: boolean;
}

export const COVER_GRADIENTS = 12;
export const DEFAULT_COVER_POSITION = 50;

export function validCoverPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function normalizeCoverPosition(value: unknown): number {
  return validCoverPosition(value) ? Math.round(value) : DEFAULT_COVER_POSITION;
}

export function validCover(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cover = value.trim();
  if (/^gradient-([1-9]|1[0-2])$/.test(cover)) return cover;
  // images are vault paths, never web addresses, so a cover never loads anything from elsewhere
  if (cover.length <= 500 && !/^[a-z][a-z0-9+.-]*:/i.test(cover) && !cover.includes('..')) return cover;
  return null;
}

export interface DocMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  marks?: DocMark[];
  text?: string;
}

export interface WorkspaceState {
  pages: Readonly<Record<PageId, PageMeta>>;
  docs: Readonly<Record<PageId, DocNode>>;
}

// anything outside these sets is preserved but opened read only, so a type belongs here only
// once the editor registers it, otherwise the editor would drop it on load and the next save loses it
export const KNOWN_NODE_TYPES = new Set([
  'doc',
  'paragraph',
  'text',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'hardBreak',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
  'pageLink',
  'image',
  'fileAttachment',
  'callout',
  'details',
  'detailsSummary',
  'detailsContent',
  'inlineMath',
  'blockMath',
  'rawBlock',
  'columns',
  'column',
  'tableOfContents',
  'dateMention',
  'namedControl',
  'calculatedResult',
  'webEmbed',
  'bookmark',
  'linkMention',
  'polarisDadosView',
]);

export const KNOWN_MARK_TYPES = new Set([
  'bold',
  'italic',
  'underline',
  'strike',
  'code',
  'link',
  'highlight',
  'textColor',
]);

// the colours text and highlights are written with in files, readable by any markdown app that shows html
export const TEXT_HEX: Record<ColorName, string> = {
  gray: '#787774',
  brown: '#9f6b53',
  orange: '#d9730d',
  yellow: '#cb912f',
  green: '#448361',
  blue: '#337ea9',
  purple: '#9065b0',
  pink: '#c14c8a',
  red: '#d44c47',
};
export const BACKGROUND_HEX: Record<ColorName, string> = {
  gray: '#f1f1ef',
  brown: '#f4eeee',
  orange: '#fbecdd',
  yellow: '#fbf3db',
  green: '#edf3ec',
  blue: '#e7f3f8',
  purple: '#f6f3f9',
  pink: '#faf1f5',
  red: '#fdebec',
};

// the palette colour closest to any css colour written as #rgb or #rrggbb
export function nearestColor(hex: string, palette: Record<ColorName, string>): ColorName | null {
  const parse = (value: string) => {
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
    if (!match) return null;
    const digits = match[1]!.length === 3 ? [...match[1]!].map((d) => d + d).join('') : match[1]!;
    return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
  };
  const wanted = parse(hex);
  if (!wanted) return null;
  let best: ColorName | null = null;
  let distance = Infinity;
  for (const [name, value] of Object.entries(palette) as Array<[ColorName, string]>) {
    const rgb = parse(value)!;
    const d = rgb.reduce((sum, channel, i) => sum + (channel - wanted[i]!) ** 2, 0);
    if (d < distance) {
      distance = d;
      best = name;
    }
  }
  return best;
}

export type FileId = string;

// metadata of a stored image or attachment, the bytes live next to it in storage
export interface FileMeta {
  id: FileId;
  name: string;
  type: string;
  size: number;
  createdAt: number;
}

export interface Snapshot {
  id: string;
  pageId: PageId;
  title: string;
  doc: DocNode;
  createdAt: number;
  // a name given to the version in page history. named versions are kept however many come after
  name?: string;
  // the page's database values and other frontmatter, missing from versions kept before they were
  properties?: Record<string, PropValue>;
  extra?: Record<string, unknown>;
}

export const CALLOUT_TONES = ['note', 'tip', 'warning', 'danger'] as const;
export type CalloutTone = (typeof CALLOUT_TONES)[number];

// obsidian and github callout types, each drawn in one of the four tones
const CALLOUT_KIND_TONES: Record<string, CalloutTone> = {
  tip: 'tip',
  hint: 'tip',
  important: 'tip',
  success: 'tip',
  check: 'tip',
  done: 'tip',
  warning: 'warning',
  caution: 'warning',
  attention: 'warning',
  question: 'warning',
  help: 'warning',
  faq: 'warning',
  danger: 'danger',
  error: 'danger',
  failure: 'danger',
  fail: 'danger',
  missing: 'danger',
  bug: 'danger',
};

export function calloutTone(kind: string): CalloutTone {
  return CALLOUT_KIND_TONES[kind.toLowerCase()] ?? 'note';
}

export function emptyDoc(): DocNode {
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

export function emptyWorkspace(): WorkspaceState {
  return { pages: {}, docs: {} };
}

export const UNTITLED = 'Untitled';

export function displayTitle(page: Pick<PageMeta, 'title'> | undefined): string {
  const title = page?.title.trim();
  return title ? title : UNTITLED;
}

// every new page record goes through here so added fields always get safe defaults
export function newPageMeta(fields: Pick<PageMeta, 'id' | 'parentId'> & Partial<PageMeta>): PageMeta {
  const now = fields.createdAt ?? 0;
  return {
    title: '',
    icon: null,
    kind: 'page',
    order: 0,
    createdAt: now,
    updatedAt: fields.updatedAt ?? now,
    trashedAt: null,
    archivedAt: null,
    hideTasks: false,
    favorite: false,
    dailyDate: null,
    lastOpenedAt: null,
    tags: [],
    controls: [],
    properties: {},
    extra: {},
    database: null,
    cover: null,
    coverPosition: DEFAULT_COVER_POSITION,
    encrypted: false,
    ...fields,
  };
}
