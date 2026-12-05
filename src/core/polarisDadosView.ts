import type { PropType } from './model';

export type PolarisDadosViewLayout = 'table' | 'list' | 'gallery';

export type PolarisDadosFilterCombinator = 'and' | 'or';

export type PolarisDadosFilterOperator =
  | 'contains'
  | 'not_contains'
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'before'
  | 'after'
  | 'is_true'
  | 'is_false'
  | 'is_empty'
  | 'is_not_empty';

export type PolarisDadosFilterValue = string | number | boolean | null;

export interface PolarisDadosFilterRule {
  readonly propertyId: string;
  readonly op: PolarisDadosFilterOperator;
  readonly value?: PolarisDadosFilterValue;
}

export interface PolarisDadosFilterGroup {
  readonly id: string;
  readonly combinator: PolarisDadosFilterCombinator;
  readonly rules: readonly PolarisDadosFilterRule[];
}

export interface PolarisDadosFilterGroupSet {
  readonly combinator: PolarisDadosFilterCombinator;
  readonly groups: readonly PolarisDadosFilterGroup[];
}

export type PolarisDadosColumnAlign = 'left' | 'center' | 'right';
export type PolarisDadosColumnWrap = 'wrap' | 'nowrap';
export type PolarisDadosFrozenCount = 0 | 1 | 2 | 3 | 4;
export type PolarisDadosRowHeight = 'compact' | 'normal' | 'tall';

export interface PolarisDadosViewFilter {
  propertyId: string;
  op: 'gte';
  value: number;
}

export interface PolarisDadosViewData extends Record<string, unknown> {
  version: 1;
  viewId: string;
  sourceDatabaseId: string;
  title: string;
  columnOrder: string[];
  filter: PolarisDadosViewFilter | null;
  hideTitle?: boolean;
  collapsed?: boolean;
  layout?: PolarisDadosViewLayout;
  search?: string;
  filterGroups?: PolarisDadosFilterGroupSet;
  columnWidths?: Record<string, number>;
  hiddenColumns?: string[];
  columnAlign?: Record<string, PolarisDadosColumnAlign>;
  columnWrap?: Record<string, PolarisDadosColumnWrap>;
  frozenColumns?: PolarisDadosFrozenCount;
  rowHeight?: PolarisDadosRowHeight;
}

export const POLARIS_DADOS_VIEW_NODE = 'polarisDadosView';
export const POLARIS_DADOS_VIEW_MAX_PAYLOAD_BYTES = 64 * 1024;
export const POLARIS_DADOS_ROW_TITLE_COLUMN = 'row-title';
export const POLARIS_DADOS_MIN_COLUMN_WIDTH = 80;
export const POLARIS_DADOS_MAX_COLUMN_WIDTH = 1200;
export const POLARIS_DADOS_DEFAULT_TITLE_WIDTH = 260;
export const POLARIS_DADOS_DEFAULT_COLUMN_WIDTH = 180;
export const POLARIS_DADOS_MAX_FROZEN_COLUMNS = 4;

const MAX_ID_LENGTH = 128;
const MAX_TITLE_LENGTH = 300;
const MAX_SEARCH_LENGTH = 500;
const MAX_FILTER_VALUE_LENGTH = 500;
const MAX_FILTER_GROUPS = 20;
const MAX_FILTER_RULES_PER_GROUP = 50;
const MAX_COLUMN_COUNT = 1000;
const REQUIRED_DATA_KEYS = ['version', 'viewId', 'sourceDatabaseId', 'title', 'columnOrder', 'filter'] as const;
const ALLOWED_DATA_KEYS = new Set<string>([
  ...REQUIRED_DATA_KEYS,
  'hideTitle',
  'collapsed',
  'layout',
  'search',
  'filterGroups',
  'columnWidths',
  'hiddenColumns',
  'columnAlign',
  'columnWrap',
  'frozenColumns',
  'rowHeight',
]);
const FILTER_KEYS = ['propertyId', 'op', 'value'];
const FILTER_GROUP_SET_KEYS = ['combinator', 'groups'];
const FILTER_GROUP_KEYS = ['id', 'combinator', 'rules'];
const FILTER_RULE_KEYS = ['propertyId', 'op', 'value'];
const FILTER_COMBINATORS = new Set<PolarisDadosFilterCombinator>(['and', 'or']);
const FILTER_OPERATORS = new Set<PolarisDadosFilterOperator>([
  'contains',
  'not_contains',
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'after',
  'is_true',
  'is_false',
  'is_empty',
  'is_not_empty',
]);
const UNARY_FILTER_OPERATORS = new Set<PolarisDadosFilterOperator>([
  'is_true',
  'is_false',
  'is_empty',
  'is_not_empty',
]);
const COLUMN_ALIGNMENTS = new Set<PolarisDadosColumnAlign>(['left', 'center', 'right']);
const COLUMN_WRAPS = new Set<PolarisDadosColumnWrap>(['wrap', 'nowrap']);
const ROW_HEIGHTS = new Set<PolarisDadosRowHeight>(['compact', 'normal', 'tall']);
const VIEW_LAYOUTS = new Set<PolarisDadosViewLayout>(['table', 'list', 'gallery']);
const VIEW_BLOCK_PARENTS = new Set([
  'doc',
  'blockquote',
  'listItem',
  'taskItem',
  'callout',
  'detailsContent',
  'column',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
}

function isValidFilterValue(value: unknown): value is PolarisDadosFilterValue | undefined {
  if (value === undefined || value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= MAX_FILTER_VALUE_LENGTH;
  return false;
}

function isValidFilterRule(value: unknown): value is PolarisDadosFilterRule {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.some((key) => !FILTER_RULE_KEYS.includes(key)) ||
    !Object.hasOwn(value, 'propertyId') ||
    !Object.hasOwn(value, 'op')
  ) {
    return false;
  }
  if (!isId(value.propertyId)) return false;
  if (typeof value.op !== 'string' || !FILTER_OPERATORS.has(value.op as PolarisDadosFilterOperator)) {
    return false;
  }
  if (!isValidFilterValue(value.value)) return false;
  return true;
}

function isValidFilterGroups(value: unknown): value is PolarisDadosFilterGroupSet {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== FILTER_GROUP_SET_KEYS.length ||
    !FILTER_GROUP_SET_KEYS.every((key) => Object.hasOwn(value, key))
  ) {
    return false;
  }
  if (
    typeof value.combinator !== 'string' ||
    !FILTER_COMBINATORS.has(value.combinator as PolarisDadosFilterCombinator)
  ) {
    return false;
  }
  if (!Array.isArray(value.groups) || value.groups.length > MAX_FILTER_GROUPS) return false;
  const groupIds = new Set<string>();
  for (const group of value.groups) {
    if (!isRecord(group)) return false;
    const groupKeys = Object.keys(group);
    if (
      groupKeys.length !== FILTER_GROUP_KEYS.length ||
      !FILTER_GROUP_KEYS.every((key) => Object.hasOwn(group, key))
    ) {
      return false;
    }
    if (!isId(group.id) || groupIds.has(group.id)) return false;
    groupIds.add(group.id);
    if (
      typeof group.combinator !== 'string' ||
      !FILTER_COMBINATORS.has(group.combinator as PolarisDadosFilterCombinator)
    ) {
      return false;
    }
    if (!Array.isArray(group.rules) || group.rules.length > MAX_FILTER_RULES_PER_GROUP) return false;
    if (!group.rules.every(isValidFilterRule)) return false;
  }
  return true;
}

function isValidColumnWidths(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_COLUMN_COUNT) return false;
  return entries.every(
    ([key, width]) =>
      isId(key) &&
      typeof width === 'number' &&
      Number.isFinite(width) &&
      width >= POLARIS_DADOS_MIN_COLUMN_WIDTH &&
      width <= POLARIS_DADOS_MAX_COLUMN_WIDTH,
  );
}

function isValidColumnRecord<T extends string>(value: unknown, allowed: Set<T>): value is Record<string, T> {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_COLUMN_COUNT) return false;
  return entries.every(([key, val]) => isId(key) && typeof val === 'string' && allowed.has(val as T));
}

function isValidHiddenColumns(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_COLUMN_COUNT) return false;
  const seen = new Set<string>();
  for (const id of value) {
    if (!isId(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function hasValidShape(value: unknown): value is PolarisDadosViewData {
  if (!isRecord(value)) return false;
  const actualKeys = Object.keys(value);
  if (
    actualKeys.some((key) => !ALLOWED_DATA_KEYS.has(key)) ||
    !REQUIRED_DATA_KEYS.every((key) => Object.hasOwn(value, key)) ||
    value.version !== 1
  ) {
    return false;
  }
  if (!isId(value.viewId) || !isId(value.sourceDatabaseId)) return false;
  if (typeof value.title !== 'string' || value.title.length > MAX_TITLE_LENGTH) return false;
  if (!Array.isArray(value.columnOrder) || value.columnOrder.length > MAX_COLUMN_COUNT) return false;
  const columns = new Set<string>();
  for (const id of value.columnOrder) {
    if (!isId(id) || columns.has(id)) return false;
    columns.add(id);
  }
  if (value.filter !== null) {
    if (!isRecord(value.filter) || !hasExactKeys(value.filter, FILTER_KEYS)) return false;
    if (
      !isId(value.filter.propertyId) ||
      value.filter.op !== 'gte' ||
      typeof value.filter.value !== 'number' ||
      !Number.isFinite(value.filter.value)
    ) {
      return false;
    }
  }
  if (value.hideTitle !== undefined && value.hideTitle !== null && typeof value.hideTitle !== 'boolean') {
    return false;
  }
  if (value.collapsed !== undefined && value.collapsed !== null && typeof value.collapsed !== 'boolean') {
    return false;
  }
  if (
    value.layout !== undefined &&
    value.layout !== null &&
    (typeof value.layout !== 'string' || !VIEW_LAYOUTS.has(value.layout as PolarisDadosViewLayout))
  ) {
    return false;
  }
  if (
    value.search !== undefined &&
    value.search !== null &&
    (typeof value.search !== 'string' || value.search.length > MAX_SEARCH_LENGTH)
  ) {
    return false;
  }
  if (value.filterGroups !== undefined && value.filterGroups !== null && !isValidFilterGroups(value.filterGroups)) {
    return false;
  }
  if (value.columnWidths !== undefined && value.columnWidths !== null && !isValidColumnWidths(value.columnWidths)) {
    return false;
  }
  if (value.hiddenColumns !== undefined && value.hiddenColumns !== null && !isValidHiddenColumns(value.hiddenColumns)) {
    return false;
  }
  if (
    value.columnAlign !== undefined &&
    value.columnAlign !== null &&
    !isValidColumnRecord(value.columnAlign, COLUMN_ALIGNMENTS)
  ) {
    return false;
  }
  if (
    value.columnWrap !== undefined &&
    value.columnWrap !== null &&
    !isValidColumnRecord(value.columnWrap, COLUMN_WRAPS)
  ) {
    return false;
  }
  if (
    value.frozenColumns !== undefined &&
    value.frozenColumns !== null &&
    (typeof value.frozenColumns !== 'number' ||
      !Number.isInteger(value.frozenColumns) ||
      value.frozenColumns < 0 ||
      value.frozenColumns > POLARIS_DADOS_MAX_FROZEN_COLUMNS)
  ) {
    return false;
  }
  if (
    value.rowHeight !== undefined &&
    value.rowHeight !== null &&
    (typeof value.rowHeight !== 'string' || !ROW_HEIGHTS.has(value.rowHeight as PolarisDadosRowHeight))
  ) {
    return false;
  }
  return true;
}

function normalizeFilterRule(rule: PolarisDadosFilterRule): PolarisDadosFilterRule {
  if (!UNARY_FILTER_OPERATORS.has(rule.op) && rule.value !== undefined && rule.value !== null) {
    return {
      propertyId: rule.propertyId,
      op: rule.op,
      value: rule.value,
    };
  }
  return {
    propertyId: rule.propertyId,
    op: rule.op,
  };
}

function orderedData(value: PolarisDadosViewData): PolarisDadosViewData {
  const result: PolarisDadosViewData = {
    version: 1,
    viewId: value.viewId,
    sourceDatabaseId: value.sourceDatabaseId,
    title: value.title,
    columnOrder: [...value.columnOrder],
    filter:
      value.filter === null
        ? null
        : { propertyId: value.filter.propertyId, op: 'gte', value: value.filter.value },
  };
  if (value.hideTitle === true) result.hideTitle = true;
  if (value.collapsed === true) result.collapsed = true;
  if (value.layout === 'list' || value.layout === 'gallery') result.layout = value.layout;
  if (typeof value.search === 'string' && value.search.length > 0) result.search = value.search;
  if (value.filterGroups && value.filterGroups.groups.length > 0) {
    result.filterGroups = {
      combinator: value.filterGroups.combinator,
      groups: value.filterGroups.groups.map((group) => ({
        id: group.id,
        combinator: group.combinator,
        rules: group.rules.map(normalizeFilterRule),
      })),
    };
  }
  if (value.columnWidths) {
    const entries = Object.entries(value.columnWidths)
      .map(([key, width]) => [
        key,
        Math.round(Math.min(POLARIS_DADOS_MAX_COLUMN_WIDTH, Math.max(POLARIS_DADOS_MIN_COLUMN_WIDTH, width))),
      ] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) {
      result.columnWidths = Object.fromEntries(entries);
    }
  }
  if (value.hiddenColumns && value.hiddenColumns.length > 0) {
    result.hiddenColumns = [...value.hiddenColumns];
  }
  if (value.columnAlign) {
    const entries = Object.entries(value.columnAlign)
      .filter(([, align]) => align === 'center' || align === 'right')
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) {
      result.columnAlign = Object.fromEntries(entries);
    }
  }
  if (value.columnWrap) {
    const entries = Object.entries(value.columnWrap)
      .filter(([, wrap]) => wrap === 'wrap')
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) {
      result.columnWrap = Object.fromEntries(entries);
    }
  }
  if (
    typeof value.frozenColumns === 'number' &&
    Number.isInteger(value.frozenColumns) &&
    value.frozenColumns >= 1 &&
    value.frozenColumns <= POLARIS_DADOS_MAX_FROZEN_COLUMNS
  ) {
    result.frozenColumns = value.frozenColumns as PolarisDadosFrozenCount;
  }
  if (value.rowHeight === 'compact' || value.rowHeight === 'tall') {
    result.rowHeight = value.rowHeight;
  }
  return result;
}

export function normalizePolarisDadosViewData(value: PolarisDadosViewData): PolarisDadosViewData {
  return orderedData(value);
}

function payloadBytes(value: PolarisDadosViewData): Uint8Array | null {
  try {
    return new TextEncoder().encode(JSON.stringify(orderedData(value)));
  } catch {
    return null;
  }
}

export function isPolarisDadosViewData(value: unknown): value is PolarisDadosViewData {
  if (!hasValidShape(value)) return false;
  const bytes = payloadBytes(value);
  return bytes !== null && bytes.length <= POLARIS_DADOS_VIEW_MAX_PAYLOAD_BYTES;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  const maxEncodedLength = Math.ceil((POLARIS_DADOS_VIEW_MAX_PAYLOAD_BYTES * 4) / 3);
  if (
    value.length === 0 ||
    value.length > maxEncodedLength ||
    !/^[A-Za-z0-9_-]+$/.test(value) ||
    value.length % 4 === 1
  ) {
    return null;
  }
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    if (bytes.length > POLARIS_DADOS_VIEW_MAX_PAYLOAD_BYTES || encodeBase64Url(bytes) !== value) return null;
    return bytes;
  } catch {
    return null;
  }
}

export function encodePolarisDadosViewMarker(value: unknown): string {
  if (!isPolarisDadosViewData(value)) throw new TypeError('Invalid Polaris Dados view payload.');
  const bytes = payloadBytes(value);
  if (!bytes) throw new TypeError('Invalid Polaris Dados view payload.');
  return `<!-- morrow:polaris-dados-view:v1:${encodeBase64Url(bytes)} -->`;
}

export function decodePolarisDadosViewMarker(marker: string): PolarisDadosViewData | null {
  const match = /^<!-- morrow:polaris-dados-view:v1:([A-Za-z0-9_-]+) -->$/.exec(marker);
  if (!match) return null;
  const bytes = decodeBase64Url(match[1]!);
  if (!bytes) return null;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(json);
    if (!isPolarisDadosViewData(parsed)) return null;
    const normalized = orderedData(parsed);
    if (encodePolarisDadosViewMarker(normalized) !== marker) return null;
    return normalized;
  } catch {
    return null;
  }
}

/** Returns a reason when a DocNode contains a malformed or duplicate linked-view atom. */
export function polarisDadosViewDocIssue(value: unknown): string | null {
  if (!isRecord(value) || value.type !== 'doc' || !Array.isArray(value.content)) return null;
  const seen = new Set<string>();
  const stack: Array<{ node: unknown; parentType: string; invalidListAncestor: boolean }> = [];
  for (const node of value.content) stack.push({ node, parentType: 'doc', invalidListAncestor: false });
  while (stack.length > 0) {
    const { node: candidate, parentType, invalidListAncestor } = stack.pop()!;
    if (!isRecord(candidate) || typeof candidate.type !== 'string') continue;
    if (candidate.type === POLARIS_DADOS_VIEW_NODE) {
      const keys = Object.keys(candidate);
      if (keys.length !== 2 || !keys.includes('type') || !keys.includes('attrs')) {
        return 'A Polaris Dados view node must be an atom without content, text, or marks.';
      }
      if (!VIEW_BLOCK_PARENTS.has(parentType)) {
        return 'A Polaris Dados view node is not supported in this document position.';
      }
      if (invalidListAncestor) {
        return 'A Polaris Dados view node in a list item requires a leading paragraph.';
      }
      if (!isPolarisDadosViewData(candidate.attrs)) {
        return 'A Polaris Dados view node has unsupported attributes or payload.';
      }
      if (seen.has(candidate.attrs.viewId)) return 'A document contains a duplicate Polaris Dados view ID.';
      seen.add(candidate.attrs.viewId);
    }
    const firstChild = Array.isArray(candidate.content) ? candidate.content[0] : null;
    const invalidChildListContext =
      invalidListAncestor ||
      ((candidate.type === 'listItem' || candidate.type === 'taskItem') &&
        (!isRecord(firstChild) || firstChild.type !== 'paragraph'));
    if (Array.isArray(candidate.content)) {
      for (const child of candidate.content)
        stack.push({ node: child, parentType: candidate.type, invalidListAncestor: invalidChildListContext });
    }
  }
  return null;
}

const TEXT_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'contains',
  'not_contains',
  'eq',
  'neq',
  'is_empty',
  'is_not_empty',
];

const NUMBER_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
];

const CHECKBOX_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'is_true',
  'is_false',
  'is_empty',
  'is_not_empty',
];

const SELECT_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'eq',
  'neq',
  'contains',
  'is_empty',
  'is_not_empty',
];

const DATE_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'eq',
  'before',
  'after',
  'is_empty',
  'is_not_empty',
];

const FORMULA_FILTER_OPERATORS: readonly PolarisDadosFilterOperator[] = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_true',
  'is_false',
  'is_empty',
  'is_not_empty',
];

/** Supported filterGroup operators per property type (and row-title column). */
export function polarisDadosFilterOperatorsForType(
  type: PropType | typeof POLARIS_DADOS_ROW_TITLE_COLUMN,
): readonly PolarisDadosFilterOperator[] {
  switch (type) {
    case 'number':
    case 'duration':
      return NUMBER_FILTER_OPERATORS;
    case 'checkbox':
      return CHECKBOX_FILTER_OPERATORS;
    case 'select':
    case 'multiSelect':
    case 'relation':
      return SELECT_FILTER_OPERATORS;
    case 'date':
    case 'datetime':
    case 'createdTime':
    case 'updatedTime':
      return DATE_FILTER_OPERATORS;
    case 'formula':
      return FORMULA_FILTER_OPERATORS;
    case 'text':
    case 'richText':
    case 'url':
    case 'email':
    case 'phone':
    case 'file':
    case 'image':
    case POLARIS_DADOS_ROW_TITLE_COLUMN:
    default:
      return TEXT_FILTER_OPERATORS;
  }
}
