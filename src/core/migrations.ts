import { normalizeAutomations } from './automations';
import { normalizeNamedControls } from './controls';
import { isTimeZoneEligiblePropType } from './dateTimeDuration';
import { isRecord, validateDoc } from './doc';
import { normalizeExtra } from './vault/frontmatter';
import {
  COLORS,
  DURATION_UNITS,
  FORMULA_RESULT_TYPES,
  isValidCurrencyCode,
  isValidLocaleTag,
  isValidTimeZone,
  canStoreFormulaForProperty,
  MAX_ICON_LENGTH,
  MAX_PROP_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  PAGE_KINDS,
  PROP_TYPES,
  SCHEMA_VERSION,
  validCover,
  VIEW_TYPES,
  WIDGET_KINDS,
} from './model';
import type {
  ColorName,
  DatabaseDef,
  DocNode,
  DurationUnit,
  FormulaResultFormat,
  FormulaReferenceBinding,
  FormulaResultType,
  FilterOp,
  PageId,
  PageKind,
  PageMeta,
  PropDef,
  PropType,
  PropValue,
  ViewDef,
  ViewType,
  Widget,
  WidgetKind,
} from './model';
import { fail, ok } from './result';
import type { Result } from './result';

export interface RawWorkspace {
  pages: unknown[];
  docs: Record<string, unknown>;
}

export interface LoadedWorkspace {
  pages: PageMeta[];
  docs: Record<PageId, DocNode>;
  // records that could not be read, reported to the user and left untouched in storage
  problems: string[];
  // pages whose stored content failed validation, opened read only so nothing overwrites it
  unreadable: PageId[];
  // readable files with Markdown/frontmatter this version cannot safely represent
  protectedPages?: Record<PageId, string>;
}

// each entry upgrades data from version n to n + 1
const MIGRATIONS: Record<number, (data: RawWorkspace) => RawWorkspace> = {
  // version 2 added stored files and page history, pages and documents kept their shape
  1: (data) => data,
  // version 3 added tags, database properties and new page kinds, normalizePage fills their defaults
  2: (data) => data,
  // version 4 adds persisted numeric row-sequence defaults; older pages already have a valid shape
  3: (data) => data,
};

export function migrate(version: number, data: RawWorkspace): Result<RawWorkspace> {
  if (!Number.isInteger(version) || version < 1) return fail('The data has an unknown format version.');
  if (version > SCHEMA_VERSION) {
    return fail(
      `This data was written by a newer version of Morrow (format ${version}). Please update Morrow.`,
    );
  }
  let current = data;
  for (let v = version; v < SCHEMA_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (!step) return fail(`No migration from format ${v}.`);
    current = step(current);
  }
  return ok(current);
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// fills safe defaults for missing optional fields, rejects records without a usable id
export function normalizePage(raw: unknown): PageMeta | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return null;
  const controls = normalizeNamedControls(raw.controls);
  if (!controls) return null;
  const num = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const updatedAt = num(raw.updatedAt, num(raw.createdAt, 0));
  const icon =
    typeof raw.icon === 'string' && raw.icon && [...raw.icon].length <= MAX_ICON_LENGTH ? raw.icon : null;
  return {
    id: raw.id,
    parentId:
      typeof raw.parentId === 'string' && ID_PATTERN.test(raw.parentId) && raw.parentId !== raw.id
        ? raw.parentId
        : null,
    title:
      typeof raw.title === 'string' ? raw.title.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_TITLE_LENGTH) : '',
    icon,
    kind: PAGE_KINDS.includes(raw.kind as PageKind) ? (raw.kind as PageKind) : 'page',
    order: num(raw.order, 0),
    createdAt: num(raw.createdAt, updatedAt),
    updatedAt,
    trashedAt: typeof raw.trashedAt === 'number' && Number.isFinite(raw.trashedAt) ? raw.trashedAt : null,
    archivedAt: typeof raw.archivedAt === 'number' && Number.isFinite(raw.archivedAt) ? raw.archivedAt : null,
    hideTasks: raw.hideTasks === true,
    favorite: raw.favorite === true,
    dailyDate:
      typeof raw.dailyDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.dailyDate) ? raw.dailyDate : null,
    lastOpenedAt:
      typeof raw.lastOpenedAt === 'number' && Number.isFinite(raw.lastOpenedAt) ? raw.lastOpenedAt : null,
    tags: Array.isArray(raw.tags)
      ? [...new Set(raw.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0))]
      : [],
    controls,
    properties: normalizeProperties(raw.properties),
    extra: normalizeExtra(raw.extra),
    database: normalizeDatabase(raw.database),
    cover: validCover(raw.cover),
    encrypted: raw.encrypted === true,
  };
}

const MAX_NAME_LENGTH = 200;
const FILTER_OPS = new Set<FilterOp>([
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

const nameOf = (value: unknown, fallback: string) =>
  typeof value === 'string' ? value.slice(0, MAX_NAME_LENGTH) : fallback;
const validId = (value: unknown): value is string => typeof value === 'string' && ID_PATTERN.test(value);
const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

function normalizeValue(value: unknown): PropValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value as string[];
  return undefined;
}

function normalizeFormulaBindings(source: string, raw: unknown): FormulaReferenceBinding[] {
  if (!Array.isArray(raw)) return [];
  const bindings: FormulaReferenceBinding[] = [];
  const spans = new Set<string>();
  for (const candidate of raw.slice(0, 500)) {
    if (!isRecord(candidate)) continue;
    const { start, end, kind, source: boundSource } = candidate;
    if (
      typeof start !== 'number' ||
      !Number.isInteger(start) ||
      typeof end !== 'number' ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > source.length ||
      typeof boundSource !== 'string' ||
      boundSource.length === 0 ||
      boundSource.length > 256 ||
      source.slice(start, end) !== boundSource
    ) continue;
    const span = `${start}:${end}`;
    if (spans.has(span)) continue;
    spans.add(span);
    if (kind === 'database' && validId(candidate.databaseId)) {
      bindings.push({ start, end, source: boundSource, kind, databaseId: candidate.databaseId });
    } else if (
      kind === 'property' &&
      validId(candidate.databaseId) &&
      validId(candidate.propertyId)
    ) {
      bindings.push({
        start,
        end,
        source: boundSource,
        kind,
        databaseId: candidate.databaseId,
        propertyId: candidate.propertyId,
      });
    } else if (kind === 'control' && validId(candidate.pageId) && validId(candidate.controlId)) {
      bindings.push({ start, end, source: boundSource, kind, pageId: candidate.pageId, controlId: candidate.controlId });
    } else if (kind === 'result' && validId(candidate.pageId) && validId(candidate.resultId)) {
      bindings.push({ start, end, source: boundSource, kind, pageId: candidate.pageId, resultId: candidate.resultId });
    } else if (kind === 'ambiguous' && validId(candidate.pageId)) {
      bindings.push({ start, end, source: boundSource, kind, pageId: candidate.pageId });
    }
  }
  return bindings;
}

function normalizeProperties(raw: unknown): Record<string, PropValue> {
  if (!isRecord(raw)) return {};
  const result: Record<string, PropValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeValue(value);
    if (ID_PATTERN.test(key) && normalized !== undefined) result[key] = normalized;
  }
  return result;
}

function normalizeProp(raw: Record<string, unknown>): PropDef | null {
  if (!validId(raw.id) || !PROP_TYPES.includes(raw.type as PropType)) return null;
  const defaultSequence = normalizeDefaultSequence(raw.defaultSequence);
  const sequenceNext = raw.sequenceNext;
  if (
    (raw.defaultSequence !== undefined &&
      (!defaultSequence || raw.type !== 'number' || raw.defaultFormula !== undefined || raw.defaultValue !== undefined ||
        (raw.fillMode !== undefined && raw.fillMode !== 'default'))) ||
    (sequenceNext !== undefined && (raw.type !== 'number' || typeof sequenceNext !== 'number' || !Number.isFinite(sequenceNext)))
  ) return null;
  const icon =
    typeof raw.icon === 'string' &&
    raw.icon.trim() &&
    !/[\r\n\t]/.test(raw.icon) &&
    [...raw.icon.trim()].length <= MAX_ICON_LENGTH
      ? raw.icon.trim()
      : undefined;
  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, MAX_PROP_DESCRIPTION_LENGTH)
      : undefined;
  const formulaResultType =
    raw.type === 'formula' && FORMULA_RESULT_TYPES.includes(raw.formulaResultType as FormulaResultType)
      ? (raw.formulaResultType as FormulaResultType)
      : undefined;
  const fillMode = ['manual', 'default', 'calculated'].includes(raw.fillMode as string)
    ? (raw.fillMode as PropDef['fillMode'])
    : defaultSequence || raw.defaultRelationRowIds !== undefined
      ? 'default'
      : undefined;
  const formulaBindings =
    canStoreFormulaForProperty({ type: raw.type as PropType }) && typeof raw.formula === 'string'
      ? normalizeFormulaBindings(raw.formula.slice(0, 2000), raw.formulaBindings)
      : [];
  const defaultValue = Object.hasOwn(raw, 'defaultValue') ? normalizeValue(raw.defaultValue) : undefined;
  const rawDefaultRelationRowIds = raw.defaultRelationRowIds;
  const defaultRelationRowIds = Array.isArray(rawDefaultRelationRowIds)
    ? rawDefaultRelationRowIds.filter((id): id is string => validId(id))
    : undefined;
  if (
    Object.hasOwn(raw, 'defaultRelationRowIds') &&
    (raw.type !== 'relation' || !Array.isArray(rawDefaultRelationRowIds) ||
      rawDefaultRelationRowIds.length > 200 ||
      defaultRelationRowIds?.length !== rawDefaultRelationRowIds.length ||
      new Set(defaultRelationRowIds ?? []).size !== defaultRelationRowIds?.length ||
      (raw.relationLimit === 'single' && (defaultRelationRowIds?.length ?? 0) > 1) ||
      raw.defaultValue !== undefined || raw.defaultFormula !== undefined ||
      (raw.fillMode !== undefined && raw.fillMode !== 'default'))
  ) return null;
  const defaultFormula =
    raw.type !== 'button' && typeof raw.defaultFormula === 'string'
      ? raw.defaultFormula.slice(0, 2000)
      : undefined;
  const defaultFormulaBindings =
    defaultFormula !== undefined
      ? normalizeFormulaBindings(defaultFormula, raw.defaultFormulaBindings)
      : [];
  const rawFormulaFormat = raw.type === 'formula' && isRecord(raw.format) ? raw.format : null;
  const formulaFormat: FormulaResultFormat | undefined = rawFormulaFormat
    ? {
        ...(typeof rawFormulaFormat.currency === 'string' &&
        isValidCurrencyCode(rawFormulaFormat.currency) &&
        (formulaResultType === undefined || formulaResultType === 'currency')
          ? { currency: rawFormulaFormat.currency.trim().toUpperCase() }
          : {}),
        ...(typeof rawFormulaFormat.locale === 'string' && isValidLocaleTag(rawFormulaFormat.locale)
          ? {
              locale:
                Intl.getCanonicalLocales(rawFormulaFormat.locale.trim())[0] ?? rawFormulaFormat.locale.trim(),
            }
          : {}),
        ...(formulaResultType === 'date' &&
        (rawFormulaFormat.dateStyle === 'full' ||
          rawFormulaFormat.dateStyle === 'long' ||
          rawFormulaFormat.dateStyle === 'medium' ||
          rawFormulaFormat.dateStyle === 'short')
          ? { dateStyle: rawFormulaFormat.dateStyle }
          : {}),
        ...(typeof rawFormulaFormat.precision === 'number' &&
        formulaResultType !== 'date' &&
        Number.isFinite(rawFormulaFormat.precision) &&
        rawFormulaFormat.precision >= 0 &&
        rawFormulaFormat.precision <= 8
          ? { precision: rawFormulaFormat.precision }
          : {}),
        ...(rawFormulaFormat.negativeFormat === 'minus' || rawFormulaFormat.negativeFormat === 'parentheses'
          ? formulaResultType !== 'date'
            ? { negativeFormat: rawFormulaFormat.negativeFormat }
            : {}
          : {}),
        ...(formulaResultType !== 'date' && typeof rawFormulaFormat.min === 'number' && Number.isFinite(rawFormulaFormat.min)
          ? { min: rawFormulaFormat.min }
          : {}),
        ...(formulaResultType !== 'date' && typeof rawFormulaFormat.max === 'number' && Number.isFinite(rawFormulaFormat.max)
          ? { max: rawFormulaFormat.max }
          : {}),
        ...(formulaResultType !== 'date' && typeof rawFormulaFormat.step === 'number' &&
        Number.isFinite(rawFormulaFormat.step) &&
        rawFormulaFormat.step > 0
          ? { step: rawFormulaFormat.step }
          : {}),
      }
    : undefined;
  const numericEligible = raw.type === 'number' || raw.type === 'formula';
  const currency =
    numericEligible &&
    raw.display !== 'bar' &&
    raw.display !== 'percent' &&
    raw.display !== 'scale' &&
    typeof raw.currency === 'string' &&
    isValidCurrencyCode(raw.currency)
      ? raw.currency.trim().toUpperCase()
      : undefined;
  const display =
    numericEligible && (raw.display === 'bar' || raw.display === 'percent' || raw.display === 'scale')
      ? (raw.display as 'bar' | 'percent' | 'scale')
      : numericEligible && (raw.display === 'currency' || currency !== undefined)
        ? ('currency' as const)
        : undefined;
  const precision =
    numericEligible &&
    typeof raw.precision === 'number' &&
    Number.isInteger(raw.precision) &&
    raw.precision >= 0 &&
    raw.precision <= 20
      ? raw.precision
      : undefined;
  const locale =
    numericEligible && typeof raw.locale === 'string' && isValidLocaleTag(raw.locale)
      ? (Intl.getCanonicalLocales(raw.locale.trim())[0] ?? raw.locale.trim())
      : undefined;
  const negativeStyle =
    numericEligible && raw.negativeStyle === 'parentheses' ? ('parentheses' as const) : undefined;
  const min =
    numericEligible && typeof raw.min === 'number' && Number.isFinite(raw.min) ? raw.min : undefined;
  const rawMax =
    numericEligible && typeof raw.max === 'number' && Number.isFinite(raw.max) ? raw.max : undefined;
  const max =
    rawMax !== undefined &&
    (min === undefined || rawMax >= min) &&
    !(display === 'bar' && min === undefined && rawMax <= 0)
      ? rawMax
      : undefined;
  const step =
    numericEligible && typeof raw.step === 'number' && Number.isFinite(raw.step) && raw.step > 0
      ? raw.step
      : undefined;
  const timezone =
    isTimeZoneEligiblePropType(raw.type as PropType) &&
    typeof raw.timezone === 'string' &&
    isValidTimeZone(raw.timezone)
      ? raw.timezone.trim()
      : undefined;
  const durationUnit =
    raw.type === 'duration' &&
    typeof raw.durationUnit === 'string' &&
    DURATION_UNITS.includes(raw.durationUnit as DurationUnit)
      ? (raw.durationUnit as DurationUnit)
      : undefined;
  const relationTarget =
    raw.type === 'relation' && validId(raw.relation) ? (raw.relation as string) : undefined;
  const relationLimit =
    raw.type === 'relation' && raw.relationLimit === 'single' ? ('single' as const) : undefined;
  const inversePropertyId =
    relationTarget && validId(raw.inversePropertyId) ? (raw.inversePropertyId as string) : undefined;
  return {
    id: raw.id,
    name: nameOf(raw.name, ''),
    type: raw.type as PropType,
    options: records(raw.options)
      .filter((option) => validId(option.id))
      .map((option) => ({
        id: option.id as string,
        name: nameOf(option.name, ''),
        color: COLORS.includes(option.color as ColorName) ? (option.color as ColorName) : 'gray',
      })),
    ...(icon ? { icon } : {}),
    ...(description ? { description } : {}),
    ...(raw.type !== 'button' && fillMode ? { fillMode } : {}),
    ...(raw.type !== 'button' && defaultValue !== undefined ? { defaultValue } : {}),
    ...(defaultRelationRowIds !== undefined ? { defaultRelationRowIds } : {}),
    ...(defaultSequence ? { defaultSequence } : {}),
    ...(sequenceNext !== undefined ? { sequenceNext: sequenceNext as number } : {}),
    ...(defaultFormula !== undefined ? { defaultFormula } : {}),
    ...(defaultFormulaBindings.length ? { defaultFormulaBindings } : {}),
    ...(canStoreFormulaForProperty({ type: raw.type as PropType }) && typeof raw.formula === 'string'
      ? { formula: raw.formula.slice(0, 2000) }
      : {}),
    ...(formulaBindings.length ? { formulaBindings } : {}),
    ...(formulaResultType ? { formulaResultType } : {}),
    ...(formulaFormat && Object.keys(formulaFormat).length ? { format: formulaFormat } : {}),
    ...(display ? { display } : {}),
    ...(currency ? { currency } : {}),
    ...(precision !== undefined ? { precision } : {}),
    ...(locale ? { locale } : {}),
    ...(negativeStyle ? { negativeStyle } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(timezone ? { timezone } : {}),
    ...(durationUnit ? { durationUnit } : {}),
    ...(raw.wrap === true && raw.type === 'text' ? { wrap: true } : {}),
    ...(relationTarget ? { relation: relationTarget } : {}),
    ...(relationLimit ? { relationLimit } : {}),
    ...(inversePropertyId ? { inversePropertyId } : {}),
    ...(raw.type === 'formula' && raw.notify === true ? { notify: true } : {}),
    ...(raw.type === 'formula' && typeof raw.notifyWhen === 'string' && raw.notifyWhen.trim()
      ? { notifyWhen: raw.notifyWhen.slice(0, 100) }
      : {}),
  };
}

function normalizeDefaultSequence(raw: unknown): PropDef['defaultSequence'] | null {
  if (!isRecord(raw)) return null;
  const { start, increment } = raw;
  if (
    Object.keys(raw).some((key) => key !== 'start' && key !== 'increment') ||
    typeof start !== 'number' || !Number.isFinite(start) ||
    typeof increment !== 'number' || !Number.isFinite(increment) || increment <= 0 ||
    !Number.isFinite(start + increment) || start + increment <= start
  ) return null;
  return { start, increment };
}

function normalizeView(raw: Record<string, unknown>): ViewDef | null {
  if (!validId(raw.id) || !VIEW_TYPES.includes(raw.type as ViewType)) return null;
  const propRef = (value: unknown) => (typeof value === 'string' && value.length <= 64 ? value : null);
  return {
    id: raw.id,
    name: nameOf(raw.name, ''),
    type: raw.type as ViewType,
    filters: records(raw.filters).flatMap((filter) => {
      const prop = propRef(filter.prop);
      const value = normalizeValue(filter.value);
      if (!validId(filter.id) || !prop || !FILTER_OPS.has(filter.op as FilterOp) || value === undefined)
        return [];
      return [{ id: filter.id, prop, op: filter.op as FilterOp, value }];
    }),
    sorts: records(raw.sorts).flatMap((sort) => {
      const prop = propRef(sort.prop);
      return prop ? [{ prop, dir: sort.dir === 'desc' ? ('desc' as const) : ('asc' as const) }] : [];
    }),
    groupBy: propRef(raw.groupBy),
    dateProp: propRef(raw.dateProp),
    ...(propRef(raw.endProp) ? { endProp: propRef(raw.endProp) } : {}),
    hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((id): id is string => propRef(id) !== null) : [],
    ...(isRecord(raw.widths) ? { widths: normalizeWidths(raw.widths) } : {}),
    ...groupSettings(raw),
    ...(Array.isArray(raw.widgets) ? { widgets: normalizeWidgets(raw.widgets) } : {}),
    ...(typeof raw.limit === 'number' && Number.isInteger(raw.limit) && raw.limit >= 0 && raw.limit <= 10_000
      ? { limit: raw.limit }
      : {}),
    ...(typeof raw.frozen === 'number' && Number.isInteger(raw.frozen) && raw.frozen > 0 && raw.frozen <= 20
      ? { frozen: raw.frozen }
      : {}),
    ...(raw.rowHeight === 'compact' || raw.rowHeight === 'tall' ? { rowHeight: raw.rowHeight } : {}),
    ...(typeof raw.search === 'string' && raw.search.trim().length > 0
      ? { search: raw.search.slice(0, 500) }
      : {}),
    ...(Array.isArray(raw.columns)
      ? {
          columns: raw.columns
            .filter((key): key is string => typeof key === 'string' && key.length > 0 && key.length <= 64)
            .slice(0, 200),
        }
      : {}),
  };
}

function normalizeWidgets(raw: unknown[]): Widget[] {
  return raw.slice(0, 40).flatMap((item) => {
    if (!isRecord(item) || !validId(item.id) || !WIDGET_KINDS.includes(item.kind as WidgetKind)) return [];
    return [
      {
        id: item.id,
        kind: item.kind as WidgetKind,
        prop: typeof item.prop === 'string' && item.prop.length <= 64 ? item.prop : null,
        ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.slice(0, 80) } : {}),
        ...(item.wide === true ? { wide: true } : {}),
      },
    ];
  });
}

function groupSettings(raw: Record<string, unknown>): Partial<ViewDef> {
  const keys = (value: unknown) =>
    Array.isArray(value)
      ? value
          .filter((key): key is string => typeof key === 'string' && key.length > 0 && key.length <= 64)
          .slice(0, 200)
      : [];
  const out: Partial<ViewDef> = {};
  if (keys(raw.groupOrder).length) out.groupOrder = keys(raw.groupOrder);
  if (keys(raw.hiddenGroups).length) out.hiddenGroups = keys(raw.hiddenGroups);
  if (keys(raw.collapsedGroups).length) out.collapsedGroups = keys(raw.collapsedGroups);
  if (raw.hideEmptyGroups === true) out.hideEmptyGroups = true;
  return out;
}

export const MIN_COLUMN_WIDTH = 80;
export const MAX_COLUMN_WIDTH = 1200;

function normalizeWidths(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw).slice(0, 200)) {
    if (key.length > 64 || typeof value !== 'number' || !Number.isFinite(value)) continue;
    out[key] = Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, value)));
  }
  return out;
}

export function normalizeDatabase(raw: unknown): DatabaseDef | null {
  if (!isRecord(raw)) return null;
  const rawProperties = records(raw.properties);
  if (
    rawProperties.some((property) =>
      (Object.hasOwn(property, 'defaultSequence') || Object.hasOwn(property, 'sequenceNext')) &&
      normalizeProp(property) === null,
    )
  ) return null;
  const properties = rawProperties.flatMap((prop) => normalizeProp(prop) ?? []);
  const views = records(raw.views).flatMap((view) => normalizeView(view) ?? []);
  const titleLabel =
    typeof raw.titleLabel === 'string'
      ? raw.titleLabel.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
      : '';
  const displayPropertyId =
    typeof raw.displayPropertyId === 'string' &&
    validId(raw.displayPropertyId) &&
    properties.some((prop) => prop.id === raw.displayPropertyId)
      ? raw.displayPropertyId
      : undefined;
  return {
    properties,
    views,
    ...(Array.isArray(raw.actions) && raw.actions.length
      ? {
          actions: raw.actions.flatMap((candidate) => {
            if (!isRecord(candidate) || !validId(candidate.id) || typeof candidate.name !== 'string') return [];
            const name = candidate.name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
            if (!name || candidate.type !== 'createRow') return [];
            const disabledWhen = isRecord(candidate.disabledWhen) ? candidate.disabledWhen : null;
            const property = disabledWhen
              ? properties.find((item) => item.id === disabledWhen.prop && item.type === 'checkbox')
              : undefined;
            const op = disabledWhen?.op === 'checked' || disabledWhen?.op === 'unchecked'
              ? disabledWhen.op
              : undefined;
            return [{
              id: candidate.id,
              name,
              type: 'createRow' as const,
              ...(property && op
                ? { disabledWhen: { prop: property.id, op, value: null } }
                : {}),
            }];
          }),
        }
      : {}),
    ...(raw.legacyFormulaDialect === 'polaris-dados-v1'
      ? { legacyFormulaDialect: 'polaris-dados-v1' as const }
      : {}),
    ...(titleLabel ? { titleLabel } : {}),
    ...(displayPropertyId ? { displayPropertyId } : {}),
    ...(Array.isArray(raw.automations) && raw.automations.length
      ? { automations: normalizeAutomations(raw.automations) }
      : {}),
  };
}

// validates every record independently so one bad record never blocks the rest
export function readWorkspace(version: number, raw: RawWorkspace): Result<LoadedWorkspace> {
  const migrated = migrate(version, raw);
  if (!migrated.ok) return migrated;
  const problems: string[] = [];
  const pages: PageMeta[] = [];
  const docs: Record<PageId, DocNode> = {};
  const unreadable: PageId[] = [];
  const seen = new Set<PageId>();
  for (const record of migrated.value.pages) {
    const page = normalizePage(record);
    if (!page) {
      problems.push('A page record could not be read and was skipped.');
      continue;
    }
    if (seen.has(page.id)) continue;
    seen.add(page.id);
    pages.push(page);
    const doc = migrated.value.docs[page.id];
    if (doc === undefined) continue;
    const valid = validateDoc(doc);
    if (valid.ok) docs[page.id] = valid.value;
    else {
      unreadable.push(page.id);
      problems.push(`The content of "${page.title || 'Untitled'}" could not be read: ${valid.error}`);
    }
  }
  return ok({ pages, docs, problems, unreadable });
}
