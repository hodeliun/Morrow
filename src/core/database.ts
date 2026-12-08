// databases are pages whose subpages are rows, each row keeps its values in its frontmatter
import type { Command } from './commands';
import {
  contactDisplayText,
  contactHref,
  contactSearchableText,
  isContactPropType,
  parseContactValue,
} from './contacts';
import {
  dateTimeCalendarDay,
  formatCivilDate,
  formatDuration,
  formatTimestampDisplay,
  isReadOnlyTimestampPropType,
  isValidCivilDate,
  isValidFormulaDateKey,
  isValidIsoDateTime,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from './dateTimeDuration';
import { COLORS, displayTitle, isCalculatedProperty, isCalculatedScalarType } from './model';
import type {
  ColorName,
  ConditionalFormatRule,
  DatabaseDef,
  FormulaReferenceBinding,
  FilterOp,
  FilterRule,
  PageId,
  PageMeta,
  PropDef,
  PropType,
  PropValue,
  SelectOption,
  SortRule,
  ViewDef,
  ViewType,
  Widget,
  WorkspaceState,
} from './model';
import { computeFormulaWithRelationReference } from './formula';
import { bindPageFormulaReferences } from './namedReferenceNetwork';
import type { FormulaRelationReference, FormulaValue } from './formula';
import {
  computeRuntimeFormula,
  formulaOutputValidationError,
  shouldUseLegacyFormula,
  type FormulaOutputValue,
  type FormulaEvaluationContext,
  type FormulaRuntimeValue,
  type FormulaRowRef,
} from './legacyFormula';
import {
  formatFormulaPropNumber,
  formatFormulaPropDate,
  formatPropNumber,
  resolveDisplayLocale,
  validateNumericConstraint,
} from './numberFormatting';
import { childrenOf, isEffectivelyTrashed } from './tree';
import { documentResults } from './namedReferenceNetwork';
import {
  isVaultFilePropType,
  isVaultImageFile,
  validateVaultFilePath,
  vaultFileLabel,
} from './vaultFiles';
import {
  formatRichLinkMarkdown,
  isRichTextPropType,
  richCellPlainText,
  richCellSearchableText,
  validateRichCellMarkdown,
  validateSafeRichLinkHref,
} from './richCell';

// pseudo properties every row has
export const TITLE_PROP = 'title';
export const CREATED_PROP = 'created';
export const UPDATED_PROP = 'updated';

export const VIEW_LABELS: Record<ViewType, string> = {
  table: 'Table',
  board: 'Board',
  calendar: 'Calendar',
  list: 'List',
  gallery: 'Gallery',
  dashboard: 'Dashboard',
  timeline: 'Timeline',
  form: 'Form',
};

export function filterOpsFor(type: PropType | 'title'): FilterOp[] {
  switch (type) {
    case 'number':
    case 'duration':
    case 'date':
    case 'datetime':
    case 'createdTime':
    case 'updatedTime':
      return ['is', 'isNot', 'gt', 'lt', 'empty', 'notEmpty'];
    case 'checkbox':
      return ['checked', 'unchecked', 'empty', 'notEmpty'];
    case 'select':
    case 'multiSelect':
      return ['is', 'isNot', 'empty', 'notEmpty'];
    default:
      return ['contains', 'notContains', 'is', 'isNot', 'empty', 'notEmpty'];
  }
}

export function newOption(name: string, index: number, newId: () => string): SelectOption {
  return { id: newId(), name, color: COLORS[index % COLORS.length]! };
}

export function newView(type: ViewType, database: DatabaseDef, newId: () => string): ViewDef {
  const select = database.properties.find((prop) => prop.type === 'select');
  const dateProps = database.properties.filter((prop) => prop.type === 'date' || prop.type === 'datetime');
  const date = database.properties.find((prop) => prop.type === 'date') ?? dateProps[0];
  return {
    id: newId(),
    name: VIEW_LABELS[type],
    type,
    filters: [],
    sorts: [],
    groupBy: type === 'board' ? (select?.id ?? null) : null,
    dateProp: type === 'calendar' || type === 'timeline' ? (date?.id ?? null) : null,
    // a timeline ends its bars at a second date when the database has one
    ...(type === 'timeline'
      ? { endProp: dateProps.filter((prop) => prop.id !== date?.id)[0]?.id ?? null }
      : {}),
    hidden: [],
    // a dashboard starts with the number of rows and charts of what the database already has
    ...(type === 'dashboard' ? { widgets: defaultWidgets(database, newId) } : {}),
  };
}

function defaultWidgets(database: DatabaseDef, newId: () => string): Widget[] {
  const select = database.properties.find((prop) => prop.type === 'select');
  const number = database.properties.find((prop) => prop.type === 'number' || prop.type === 'duration');
  const date =
    database.properties.find((prop) => prop.type === 'date') ??
    database.properties.find((prop) => prop.type === 'datetime');
  return [
    { id: newId(), kind: 'count', prop: null },
    ...(number ? [{ id: newId(), kind: 'sum' as const, prop: number.id }] : []),
    ...(select ? [{ id: newId(), kind: 'donut' as const, prop: select.id }] : []),
    ...(select ? [{ id: newId(), kind: 'bar' as const, prop: select.id, wide: true }] : []),
    { id: newId(), kind: 'line', prop: date?.id ?? null, wide: true },
  ];
}

// what a number tile shows for the rows, null when there is nothing to work it out from
export function widgetNumber(widget: Widget, rows: PageMeta[], database?: DatabaseDef): number | null {
  if (widget.kind === 'count') return rows.length;
  const values = rows
    .map((row) => (widget.prop ? valueOf(row, widget.prop, database) : null))
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (values.length === 0) return widget.kind === 'sum' ? 0 : null;
  switch (widget.kind) {
    case 'sum':
      return values.reduce((sum, value) => sum + value, 0);
    case 'average':
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
    default:
      return null;
  }
}

// rows counted by month of a date, the created date when none is given, for the last twelve months
export function rowsByMonth(
  rows: PageMeta[],
  prop: string | null,
  today = new Date(),
  database?: DatabaseDef,
): Array<{ month: string; count: number }> {
  const months: Array<{ month: string; count: number }> = [];
  for (let back = 11; back >= 0; back--) {
    const at = new Date(today.getFullYear(), today.getMonth() - back, 1);
    months.push({ month: `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`, count: 0 });
  }
  for (const row of rows) {
    const value = prop ? valueOf(row, prop, database) : null;
    const key =
      typeof value === 'string' && /^\d{4}-\d{2}/.test(value)
        ? value.slice(0, 7)
        : prop
          ? null
          : (() => {
              const made = new Date(row.createdAt);
              return `${made.getFullYear()}-${String(made.getMonth() + 1).padStart(2, '0')}`;
            })();
    const month = months.find((item) => item.month === key);
    if (month) month.count++;
  }
  return months;
}

export function defaultDatabase(newId: () => string): DatabaseDef {
  const status: PropDef = {
    id: newId(),
    name: 'Status',
    type: 'select',
    options: ['To do', 'Doing', 'Done'].map((name, index) => ({
      id: newId(),
      name,
      color: (['gray', 'blue', 'green'] as ColorName[])[index]!,
    })),
  };
  const date: PropDef = { id: newId(), name: 'Date', type: 'date', options: [] };
  const database: DatabaseDef = { properties: [status, date], views: [] };
  database.views = [
    newView('table', database, newId),
    newView('board', database, newId),
    newView('calendar', database, newId),
  ];
  return database;
}

export function rowsOf(state: WorkspaceState, databaseId: PageId): PageMeta[] {
  return childrenOf(state.pages, databaseId);
}

export function findDatabaseOf(state: WorkspaceState, page: PageMeta): PageMeta | null {
  const parent = page.parentId ? state.pages[page.parentId] : undefined;
  return parent?.kind === 'database' && parent.database ? parent : null;
}

export function valueOf(page: PageMeta, propId: string, database?: DatabaseDef): PropValue {
  if (propId === TITLE_PROP) return displayTitle(page);
  if (propId === CREATED_PROP) return page.createdAt;
  if (propId === UPDATED_PROP) return page.updatedAt;
  const prop = database?.properties.find((candidate) => candidate.id === propId);
  if (prop && isCalculatedProperty(prop)) {
    const value = formulaResult(page, prop, database!).value;
    return Array.isArray(value) ? value.map((item) => String(item)) : value;
  }
  if (prop?.type === 'createdTime') return page.createdAt;
  if (prop?.type === 'updatedTime') return page.updatedAt;
  return page.properties[propId] ?? null;
}

// the pages titles in a relation stand for, and the database each is a row of. the app gives this the
// workspace it has open, core has no workspace of its own
export type RelatedLookup = (
  titles: string[],
  database: string | undefined,
) => Array<{
  page: PageMeta;
  database: DatabaseDef | null;
}>;
let relatedLookup: RelatedLookup | null = null;
export function setRelatedLookup(lookup: RelatedLookup | null): void {
  relatedLookup = lookup;
}

const MAX_LEGACY_FORMULA_REFERENCES = 64;
const MAX_DOCUMENT_FORMULA_EVALUATIONS = MAX_LEGACY_FORMULA_REFERENCES;
const MAX_DOCUMENT_FORMULA_NESTING = MAX_LEGACY_FORMULA_REFERENCES;

export interface DocumentFormulaEvaluationContext {
  /** A single immutable workspace snapshot; contexts are never shared across snapshots. */
  workspace: WorkspaceState | null;
  /** One invocation timestamp shared by every referenced result in this evaluation. */
  readonly now: Date;
  readonly completed: Map<string, { value: FormulaOutputValue; error: string | null }>;
  /** Active formula stack is deliberately separate from the completed-result memo. */
  readonly active: Map<string, string>;
  evaluatedResults: number;
}

export function createDocumentFormulaEvaluationContext(now = new Date()): DocumentFormulaEvaluationContext {
  return { workspace: null, now, completed: new Map(), active: new Map(), evaluatedResults: 0 };
}

export interface FormulaResultOptions {
  /** Use the command timestamp when a formula is materialized as a row default. */
  now?: Date;
  /** Override workspace lookup; null disables it for snapshot-only evaluation. */
  relatedLookup?: RelatedLookup | null;
  /** Evaluate this formula with the bounded legacy interpreter so ID bindings are honored. */
  forceLegacy?: boolean;
  /** Share named-result work only within this top-level formula invocation. */
  documentFormulaEvaluationContext?: DocumentFormulaEvaluationContext;
}

/** Evaluate one persisted or in-progress inline result through the integrated formula runtime. */
export function documentFormulaResult(
  pageId: PageId,
  resultId: string,
  workspace: WorkspaceState,
  sourceOverride?: string,
  bindingsOverride?: FormulaReferenceBinding[],
  nameOverride?: string,
  evaluationContext?: DocumentFormulaEvaluationContext,
): { value: FormulaOutputValue; error: string | null } {
  const context =
    !evaluationContext || evaluationContext.workspace === null || evaluationContext.workspace === workspace
      ? (evaluationContext ?? createDocumentFormulaEvaluationContext())
      : createDocumentFormulaEvaluationContext(evaluationContext.now);
  context.workspace = workspace;
  const storedResult =
    sourceOverride === undefined && bindingsOverride === undefined && nameOverride === undefined;
  const key = storedResult
    ? JSON.stringify([pageId, resultId, 'stored'])
    : JSON.stringify([pageId, resultId, 'override', nameOverride, sourceOverride, bindingsOverride]);
  const activeKey = JSON.stringify([pageId, resultId]);
  if (context.active.has(activeKey))
    return { value: null, error: `Formula cycle detected at “${context.active.get(activeKey) ?? resultId}”` };
  const cached = context.completed.get(key);
  if (cached) return cached;

  const page = workspace.pages[pageId];
  const unavailable = `Bound calculated result “${nameOverride || resultId}” is unavailable.`;
  if (!page || isEffectivelyTrashed(workspace.pages, pageId)) return { value: null, error: unavailable };
  const matches = documentResults(workspace.docs[pageId]).filter(
    (candidate) => candidate.attrs?.resultId === resultId,
  );
  if (matches.length > 1) return { value: null, error: `Calculated result ID “${resultId}” is ambiguous.` };
  const node = matches[0];
  const source = sourceOverride ?? (typeof node?.attrs?.formula === 'string' ? node.attrs.formula : undefined);
  if (source === undefined) return { value: null, error: unavailable };
  const storedBindings =
    bindingsOverride ??
    (Array.isArray(node?.attrs?.bindings) ? (node.attrs.bindings as FormulaReferenceBinding[]) : []);
  const bindings = bindPageFormulaReferences(source, pageId, workspace, storedBindings);
  const name = nameOverride ?? (typeof node?.attrs?.name === 'string' ? node.attrs.name : resultId);
  if (context.active.size >= MAX_DOCUMENT_FORMULA_NESTING)
    return { value: null, error: `Formula nesting is limited to ${MAX_DOCUMENT_FORMULA_NESTING} levels` };
  if (context.evaluatedResults >= MAX_DOCUMENT_FORMULA_EVALUATIONS)
    return { value: null, error: 'This formula references too many calculated results.' };

  context.evaluatedResults += 1;
  context.active.set(activeKey, name);
  try {
    const parent = page.parentId ? workspace.pages[page.parentId] : undefined;
    const database = parent?.kind === 'database' && parent.database
      ? parent.database
      : { properties: [], views: [] };
    const property: PropDef = {
      id: `document-result:${pageId}:${resultId}`,
      name,
      type: 'formula',
      options: [],
      formula: source,
      formulaBindings: bindings,
    };
    const result = formulaResult(page, property, database, undefined, {
      forceLegacy: true,
      now: context.now,
      documentFormulaEvaluationContext: context,
    });
    context.completed.set(key, result);
    return result;
  } finally {
    context.active.delete(activeKey);
  }
}

// one number from the rows a relation points at: how many, or the sum, average, smallest or largest of a
// property of theirs, or how many or what share of a checkbox is ticked
export function rollupOf(values: FormulaValue[], how: string): FormulaValue {
  const kind = how.trim().toLowerCase();
  const numbers = values.filter((value): value is number => typeof value === 'number');
  switch (kind) {
    case 'count':
      return values.length;
    case 'countvalues':
    case 'filled':
      return values.filter((value) => value !== null && value !== '' && value !== false).length;
    case 'checked':
      return values.filter((value) => value === true).length;
    case 'percentchecked':
      return values.length
        ? Math.round((values.filter((value) => value === true).length / values.length) * 100)
        : 0;
    case 'sum':
      return numbers.reduce((total, value) => total + value, 0);
    case 'average':
      return numbers.length ? numbers.reduce((total, value) => total + value, 0) / numbers.length : null;
    case 'min':
      return numbers.length ? Math.min(...numbers) : null;
    case 'max':
      return numbers.length ? Math.max(...numbers) : null;
    case 'list':
      return values
        .filter((value) => value !== null && value !== '')
        .map(String)
        .join(', ');
    default:
      throw new Error(
        `rollup() can count, sum, average, min, max, checked, percentChecked or list, not ${how}`,
      );
  }
}

// a formula's value for one row, other properties are found by name with prop("Name")
export function formulaResult(
  page: PageMeta,
  prop: PropDef,
  database: DatabaseDef,
  legacyContextForProperty?: LegacyFormulaContextFactory,
  options?: FormulaResultOptions,
): { value: FormulaOutputValue; error: string | null } {
  const contextFactory = legacyContextForProperty ?? activeLegacyFormulaContextFactory ?? undefined;
  return formulaResultWithState(
    page,
    prop,
    database,
    0,
    {
      cache: new Map(),
      visiting: new Set(),
      evaluatedLegacy: new Set(),
      now: options?.documentFormulaEvaluationContext?.now ?? options?.now ?? new Date(),
      forceLegacyPropertyIds: options?.forceLegacy ? new Set([prop.id]) : new Set(),
      documentFormulaEvaluationContext: options?.documentFormulaEvaluationContext,
      relatedLookup:
        options && Object.hasOwn(options, 'relatedLookup') ? (options.relatedLookup ?? null) : relatedLookup,
    },
    contextFactory,
  );
}

interface FormulaResultEvaluationState {
  readonly cache: Map<string, { value: FormulaOutputValue; error: string | null }>;
  readonly visiting: Set<string>;
  readonly evaluatedLegacy: Set<string>;
  readonly now: Date;
  readonly forceLegacyPropertyIds: ReadonlySet<string>;
  documentFormulaEvaluationContext?: DocumentFormulaEvaluationContext;
  readonly relatedLookup: RelatedLookup | null;
}

export type FormulaDependencyEvaluator = (
  page: PageMeta,
  property: PropDef,
  database: DatabaseDef,
) => { value: FormulaOutputValue; error: string | null };

export type LegacyFormulaContextFactory = (
  page: PageMeta,
  property: PropDef,
  database: DatabaseDef,
  evaluateDependency: FormulaDependencyEvaluator,
  documentFormulaEvaluationContext: DocumentFormulaEvaluationContext,
) => FormulaEvaluationContext | undefined;

function documentFormulaEvaluationContextFor(state: FormulaResultEvaluationState): DocumentFormulaEvaluationContext {
  return (state.documentFormulaEvaluationContext ??= createDocumentFormulaEvaluationContext(state.now));
}

let activeLegacyFormulaContextFactory: LegacyFormulaContextFactory | null = null;

/** Install a workspace-owned, lazy projection provider for formulas evaluated outside a plugin view. */
export function setLegacyFormulaContextFactory(factory: LegacyFormulaContextFactory | null): void {
  activeLegacyFormulaContextFactory = factory;
}

function formulaResultWithState(
  page: PageMeta,
  prop: PropDef,
  database: DatabaseDef,
  depth: number,
  state: FormulaResultEvaluationState,
  legacyContextForProperty?: LegacyFormulaContextFactory,
): { value: FormulaOutputValue; error: string | null } {
  if (depth > 8) return { value: null, error: 'Formulas refer to each other in a loop' };
  const source = prop.formula ?? '';
  const hasNamedReferenceBinding = (prop.formulaBindings ?? []).some(
    (binding) => binding.kind === 'control' || binding.kind === 'result' || binding.kind === 'ambiguous',
  );
  const legacy =
    state.forceLegacyPropertyIds.has(prop.id) ||
    hasNamedReferenceBinding ||
    shouldUseLegacyFormula(source, {
      hasResultMetadata: prop.formulaResultType !== undefined || prop.format !== undefined,
      optedIn: database.legacyFormulaDialect === 'polaris-dados-v1',
    });
  const useProjectionRuntime = legacy;
  const key = `${page.id}\u0000${prop.id}`;
  const cacheKey = `${key}\u0000${depth}`;
  const cached = state.cache.get(cacheKey);
  if (cached) return cached;
  if (state.visiting.has(key)) return { value: null, error: `Formula cycle at “${prop.name}”.` };
  if (useProjectionRuntime && !state.evaluatedLegacy.has(key)) {
    if (state.evaluatedLegacy.size >= MAX_LEGACY_FORMULA_REFERENCES) {
      return { value: null, error: 'This formula references too many calculated properties.' };
    }
    state.evaluatedLegacy.add(key);
  }
  state.visiting.add(key);
  const evaluateDependency: FormulaDependencyEvaluator = (dependencyPage, dependencyProperty, dependencyDatabase) =>
    formulaResultWithState(
      dependencyPage,
      dependencyProperty,
      dependencyDatabase,
      0,
      state,
      legacyContextForProperty,
    );
  let result: { value: FormulaOutputValue; error: string | null };
  try {
    result = useProjectionRuntime
      ? evaluateLegacyFormula(page, prop, database, depth, state, legacyContextForProperty, evaluateDependency)
      : evaluateNativeFormula(page, prop, database, depth, state, legacyContextForProperty);
  } finally {
    state.visiting.delete(key);
  }
  state.cache.set(cacheKey, result);
  return result;
}

function evaluateNativeFormula(
  page: PageMeta,
  prop: PropDef,
  database: DatabaseDef,
  depth: number,
  state: FormulaResultEvaluationState,
  legacyContextForProperty?: LegacyFormulaContextFactory,
): { value: FormulaOutputValue; error: string | null } {
  const isCalculatedRelation = prop.type === 'relation' && prop.fillMode === 'calculated';
  const evaluateDependency: FormulaDependencyEvaluator = (dependencyPage, dependencyProperty, dependencyDatabase) =>
    formulaResultWithState(dependencyPage, dependencyProperty, dependencyDatabase, 0, state, legacyContextForProperty);
  const extensions = isCalculatedRelation
    ? legacyContextForProperty?.(
        page,
        prop,
        database,
        evaluateDependency,
        documentFormulaEvaluationContextFor(state),
      )
    : undefined;
  const relationAwareValue = (
    property: PropDef,
    value: FormulaValue,
  ): FormulaValue | FormulaRelationReference<() => FormulaRuntimeValue | undefined> => {
    const resolveRelationProperty = extensions?.resolveRelationProperty;
    return isCalculatedRelation && property.type === 'relation' && resolveRelationProperty
      ? {
          kind: 'relation-reference',
          value,
          reference: () => resolveRelationProperty(property.name),
        }
      : value;
  };
  const rollup = (relationName: string, targetName: string, how: string): FormulaValue => {
    const relation = database.properties.find(
      (candidate) =>
        candidate.type === 'relation' && candidate.name.toLowerCase() === relationName.trim().toLowerCase(),
    );
    if (!relation) throw new Error(`There is no relation called ${relationName}`);
    const raw = page.properties[relation.id];
    const titles = (Array.isArray(raw) ? raw : raw ? [String(raw)] : []).map(String);
    const related = state.relatedLookup ? state.relatedLookup(titles, relation.relation) : [];
    const wanted = targetName.trim().toLowerCase();
    const values = related.map(({ page: other, database: otherDatabase }): FormulaValue => {
      if (!wanted || ['title', 'name'].includes(wanted)) return displayTitle(other);
      const target = otherDatabase?.properties.find((candidate) => candidate.name.toLowerCase() === wanted);
      if (!target) return null;
      if (isCalculatedProperty(target)) {
        // A rollup target belongs to a different database. It must not inherit the
        // mounted source table's projection context.
        const sameDatabase =
          Boolean(page.parentId) &&
          Boolean(other.parentId) &&
          page.parentId === other.parentId;
        const result = formulaResultWithState(
          other,
          target,
          otherDatabase!,
          depth + 1,
          state,
          sameDatabase ? legacyContextForProperty : undefined,
        );
        if (
          result.error &&
          isLegacyOrTypedFormulaProperty(target, otherDatabase!)
        )
          throw new Error(result.error);
        return requireScalarFormulaResult(result.value, 'rollup()');
      }
      if (target.type === 'createdTime') return other.createdAt;
      if (target.type === 'updatedTime') return other.updatedAt;
      const value = other.properties[target.id] ?? null;
      if (target.type === 'checkbox') return value === true;
      if (
        target.type === 'number' ||
        target.type === 'duration' ||
        target.type === 'datetime' ||
        typeof value === 'boolean'
      )
        return value as FormulaValue;
      const text = formatValue(target, value);
      return text === '' ? null : text;
    });
    return rollupOf(values, how);
  };
  const result = computeFormulaWithRelationReference<() => FormulaRuntimeValue | undefined>(
    prop.formula ?? '',
    (name): FormulaValue | FormulaRelationReference<() => FormulaRuntimeValue | undefined> => {
      const wanted = name.trim().toLowerCase();
      const other = database.properties.find((candidate) => candidate.name.toLowerCase() === wanted);
      if (!other) {
        if (['title', 'name'].includes(wanted)) return displayTitle(page);
        if (wanted === 'created') return page.createdAt;
        if (wanted === 'updated' || wanted === 'edited') return page.updatedAt;
        return null;
      }
      if (isCalculatedProperty(other)) {
        const result = formulaResultWithState(
          page,
          other,
          database,
          depth + 1,
          state,
          legacyContextForProperty,
        );
        if (result.error && isLegacyOrTypedFormulaProperty(other, database))
          throw new Error(result.error);
        if (
          isCalculatedRelation &&
          other.type === 'relation' &&
          other.fillMode === 'calculated' &&
          Array.isArray(result.value)
        ) {
          return relationAwareValue(other, formatValue(other, result.value as PropValue));
        }
        return relationAwareValue(other, requireScalarFormulaResult(result.value, 'prop()'));
      }
      if (other.type === 'createdTime') return relationAwareValue(other, page.createdAt);
      if (other.type === 'updatedTime') return relationAwareValue(other, page.updatedAt);
      const value = page.properties[other.id] ?? null;
      if (other.type === 'checkbox') return relationAwareValue(other, value === true);
      if (
        other.type === 'number' ||
        other.type === 'duration' ||
        other.type === 'datetime' ||
        typeof value === 'boolean'
      )
        return relationAwareValue(other, value as FormulaValue);
      const text = formatValue(other, value);
      return relationAwareValue(other, text === '' ? null : text);
    },
    state.now,
    rollup,
  );
  if (result.error || prop.type !== 'relation' || prop.fillMode !== 'calculated') {
    return validateFormulaResult(prop, result.value, result.error);
  }
  if (!extensions?.resolveRelationResult) {
    return validateFormulaResult(
      prop,
      null,
      `Calculated relation “${prop.name}” requires an available relation target context.`,
    );
  }
  try {
    const relationReference = result.relationReference?.();
    const resolved = extensions.resolveRelationResult(
      relationReference !== undefined ? relationReference : result.value,
      {
        name: prop.name,
        targetDatabaseId: prop.relation,
        relationLimit: prop.relationLimit,
      },
    );
    if (resolved === undefined) {
      return validateFormulaResult(
        prop,
        null,
        `Calculated relation “${prop.name}” requires an available relation target context.`,
      );
    }
    return validateFormulaResult(prop, resolved, null);
  } catch (error) {
    return validateFormulaResult(prop, null, error instanceof Error ? error.message : String(error));
  }
}

function isLegacyOrTypedFormulaProperty(property: PropDef, database: DatabaseDef): boolean {
  if (
    property.formulaResultType !== undefined ||
    property.format !== undefined ||
    property.type === 'relation' && property.fillMode === 'calculated' ||
    isCalculatedScalarType(property.type) && property.fillMode === 'calculated'
  ) return true;
  return shouldUseLegacyFormula(property.formula ?? '', {
    hasResultMetadata: property.formulaResultType !== undefined || property.format !== undefined,
    optedIn: database.legacyFormulaDialect === 'polaris-dados-v1',
  });
}

function requireScalarFormulaResult(
  value: FormulaOutputValue,
  functionName: 'prop()' | 'rollup()',
): FormulaValue {
  if (Array.isArray(value)) throw new Error(`${functionName} does not support list-valued formula results.`);
  return value;
}

function evaluateLegacyFormula(
  page: PageMeta,
  property: PropDef,
  database: DatabaseDef,
  depth: number,
  state: FormulaResultEvaluationState,
  legacyContextForProperty: LegacyFormulaContextFactory | undefined,
  evaluateDependency: FormulaDependencyEvaluator,
): { value: FormulaOutputValue; error: string | null } {
  const currentRow: FormulaRowRef = {
    formulaKind: 'row',
    id: page.id,
    databaseId: page.parentId ?? '',
  };
  const resolveProperty = (name: string): FormulaRuntimeValue => {
    const wanted = name.trim().toLowerCase();
    const referenced = database.properties.find(
      (candidate) => candidate.name.trim().toLowerCase() === wanted,
    );
    if (!referenced) {
      if (['title', 'name'].includes(wanted)) return displayTitle(page);
      if (wanted === 'created') return page.createdAt;
      if (['updated', 'edited'].includes(wanted)) return page.updatedAt;
      throw new Error(`There is no property called “${name}”.`);
    }
    if (isCalculatedProperty(referenced)) {
      const result = formulaResultWithState(
        page,
        referenced,
        database,
        depth + 1,
        state,
        legacyContextForProperty,
      );
      if (result.error) throw new Error(result.error);
      return result.value;
    }
    if (referenced.type === 'createdTime') return page.createdAt;
    if (referenced.type === 'updatedTime') return page.updatedAt;
    if (!Object.hasOwn(page.properties, referenced.id)) return null;
    return toFormulaRuntimeValue(page.properties[referenced.id] ?? null);
  };

  const extensions = legacyContextForProperty?.(
    page,
    property,
    database,
    evaluateDependency,
    documentFormulaEvaluationContextFor(state),
  );
  const result = computeRuntimeFormula(property.formula ?? '', {
    resolveIdentifier(name, span) {
      if (name.trim().toLowerCase() === 'thisrow') return currentRow;
      const resolved = extensions?.resolveIdentifier?.(name, span, () => resolveProperty(name));
      return resolved !== undefined ? resolved : resolveProperty(name);
    },
    resolveProperty(name, span) {
      const resolved = extensions?.resolveProperty?.(name, span);
      return resolved !== undefined ? resolved : resolveProperty(name);
    },
    resolveMember(receiver, name, span, receiverExpression) {
      const resolved = extensions?.resolveMember?.(receiver, name, span, receiverExpression);
      if (resolved !== undefined) return resolved;
      if (receiver !== currentRow) {
        throw new Error('Only the current row supports property access in a database formula.');
      }
      return resolveProperty(name);
    },
    invokeMethod(receiver, name, arguments_, evaluateArgument, span) {
      return extensions?.invokeMethod?.(receiver, name, arguments_, evaluateArgument, span);
    },
  }, state.now);
  if (result.error || property.type !== 'relation' || property.fillMode !== 'calculated') {
    return validateFormulaResult(property, result.value, result.error);
  }
  if (!extensions?.resolveRelationResult) {
    return validateFormulaResult(
      property,
      null,
      `Calculated relation “${property.name}” requires an available relation target context.`,
    );
  }
  try {
    const resolved = extensions.resolveRelationResult(result.value, {
      name: property.name,
      targetDatabaseId: property.relation,
      relationLimit: property.relationLimit,
    });
    if (resolved === undefined) {
      return validateFormulaResult(
        property,
        null,
        `Calculated relation “${property.name}” requires an available relation target context.`,
      );
    }
    return validateFormulaResult(property, resolved, null);
  } catch (error) {
    return validateFormulaResult(property, null, error instanceof Error ? error.message : String(error));
  }
}

function validateFormulaResult(
  property: PropDef,
  value: unknown,
  error: string | null,
): { value: FormulaOutputValue; error: string | null } {
  if (error) return { value: null, error };
  if (property.type === 'relation' && property.fillMode === 'calculated') {
    if (!property.relation?.trim()) {
      return { value: null, error: `Relation “${property.name}” has no target table.` };
    }
    if (value === null) {
      return { value: property.relationLimit === 'single' ? null : [], error: null };
    }
    const values = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
    if (!values || values.some((item) => typeof item !== 'string' || !item.trim())) {
      return {
        value: null,
        error: `Calculated relation “${property.name}” must return valid rows or an empty value.`,
      };
    }
    if (property.relationLimit === 'single') {
      if (values.length > 1) {
        return { value: null, error: `Relation “${property.name}” allows one related row.` };
      }
      return { value: values[0] ?? null, error: null };
    }
    return { value: values as string[], error: null };
  }
  if (property.type !== 'formula' && property.fillMode === 'calculated' && isCalculatedScalarType(property.type)) {
    if (value === null) return { value: null, error: null };
    switch (property.type) {
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value))
          return { value: null, error: `Calculated “${property.name}” must return a finite number or null.` };
        {
          const constraint = validateNumericConstraint(property, value);
          return constraint ? { value: null, error: constraint.message } : { value, error: null };
        }
      case 'duration':
        if (typeof value !== 'number' || !validateDurationValue(value).ok)
          return { value: null, error: `Calculated “${property.name}” must return a valid duration or null.` };
        return { value, error: null };
      case 'checkbox':
        return typeof value === 'boolean'
          ? { value, error: null }
          : { value: null, error: `Calculated “${property.name}” must return true, false, or null.` };
      case 'date':
        return typeof value === 'string' && isValidFormulaDateKey(value)
          ? { value, error: null }
          : { value: null, error: `Calculated “${property.name}” must return a valid ISO date or null.` };
      case 'datetime':
        return typeof value === 'string' && isValidIsoDateTime(value)
          ? { value, error: null }
          : { value: null, error: `Calculated “${property.name}” must return a valid date and time or null.` };
      case 'text':
      case 'richText':
      case 'url':
      case 'email':
      case 'phone':
        return typeof value === 'string' && value.length <= 10_000
          ? { value, error: null }
          : { value: null, error: `Calculated “${property.name}” must return text of at most 10000 UTF-16 code units or null.` };
      case 'select': {
        if (typeof value !== 'string' || value.length > 10_000) {
          return {
            value: null,
            error: `Calculated “${property.name}” must return a select option ID or unique label, or null.`,
          };
        }
        const resolved = resolveCalculatedSelectLabel(property, value);
        return resolved.error
          ? { value: null, error: resolved.error }
          : { value: resolved.optionId ?? null, error: null };
      }
      default:
        return { value: null, error: `Calculated “${property.name}” has an unsupported scalar type.` };
    }
  }
  const resultType = property.formulaResultType;
  if (resultType === 'number' || resultType === 'percent' || resultType === 'currency') {
    if (value === null) return { value: null, error: null };
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return {
        value: null,
        error: `Formula “${property.name}” declared as ${resultType} must return a finite number or null.`,
      };
    }
    const constraint = validateNumericConstraint(
      {
        name: property.name,
        min: property.format?.min ?? property.min,
        max: property.format?.max ?? property.max,
        step: property.format?.step ?? property.step,
      },
      value,
    );
    return constraint ? { value: null, error: constraint.message } : { value, error: null };
  }
  if (resultType === 'text') {
    if (value === null) return { value: null, error: null };
    if (typeof value !== 'string' || value.length > 10_000) {
      return {
        value: null,
        error: `Formula “${property.name}” declared as text must return a string of at most 10000 UTF-16 code units or null.`,
      };
    }
    return { value, error: null };
  }
  if (resultType === 'date') {
    if (value === null) return { value: null, error: null };
    if (typeof value !== 'string' || !isValidFormulaDateKey(value)) {
      return {
        value: null,
        error: `Formula “${property.name}” declared as date must return a valid ISO date (YYYY-MM-DD) or null.`,
      };
    }
    return { value, error: null };
  }
  if (resultType === 'checkbox') {
    if (value === null || typeof value === 'boolean') return { value, error: null };
    return {
      value: null,
      error: `Formula “${property.name}” declared as checkbox must return true, false, or null.`,
    };
  }
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (typeof value === 'number' && !Number.isFinite(value)) return { value: null, error: 'Invalid number.' };
    return { value, error: null };
  }
  if (Array.isArray(value)) {
    const validationError = formulaOutputValidationError(value);
    if (validationError) {
      const message =
        validationError === 'too-many-values'
          ? 'Formula lists are limited to 10000 expanded values.'
          : validationError === 'too-deep'
            ? 'Formula lists are nested too deeply.'
            : validationError === 'non-finite-number'
              ? 'Formula lists can contain only finite numbers.'
              : 'Formula results cannot contain row or table references.';
      return { value: null, error: message };
    }
    return { value, error: null };
  }
  return { value: null, error: 'Formula dependencies must return a scalar value.' };
}

/** Select formulas use IDs when a value matches an ID; otherwise a unique option label is accepted. */
export function resolveCalculatedSelectLabel(
  property: {
    readonly name: string;
    readonly options: readonly { readonly id: string; readonly name: string }[];
  },
  value: unknown,
): { readonly label: string; readonly optionId?: string; readonly error: string | null } {
  if (typeof value !== 'string') {
    return {
      label: '',
      error: `Calculated “${property.name}” must return a select option ID or unique label, or null.`,
    };
  }
  if (value === '') return { label: '', error: null };

  const byId = property.options.find((option) => option.id === value);
  if (byId) return { label: byId.name, optionId: byId.id, error: null };

  const byLabel = property.options.filter((option) => option.name === value);
  if (byLabel.length === 1) return { label: byLabel[0]!.name, optionId: byLabel[0]!.id, error: null };
  return {
    label: '',
    error:
      byLabel.length > 1
        ? `Calculated “${property.name}” must return an option ID or an unambiguous option label.`
        : `Calculated “${property.name}” must return a valid select option ID or unique label.`,
  };
}

function toFormulaRuntimeValue(value: PropValue): FormulaRuntimeValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid number.');
    return value;
  }
  return value.map((item) => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    throw new Error('Unsupported cell value.');
  });
}

export function propType(database: DatabaseDef, propId: string): PropType | 'title' | null {
  if (propId === TITLE_PROP) return 'title';
  if (propId === CREATED_PROP || propId === UPDATED_PROP) return 'number';
  return database.properties.find((prop) => prop.id === propId)?.type ?? null;
}

const NUMERIC_FILTER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function finiteNumericFilterValue(value: PropValue): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed !== '' && NUMERIC_FILTER_PATTERN.test(trimmed) && Number.isFinite(Number(trimmed));
}

function emptyFilterValue(value: PropValue): boolean {
  return value === null || value === '';
}

/** Validates declarative conditions before writes and before evaluating negative matches. */
export function conditionalFormatRuleConfigurationProblem(
  rule: ConditionalFormatRule,
  database: DatabaseDef,
  state?: WorkspaceState,
): string | null {
  const mode = rule.mode ?? (rule.formula?.trim() ? 'formula' : 'simple');
  if (mode === 'formula') return null;

  const rawType = propType(database, rule.prop);
  if (!rawType) return `Property “${rule.prop}” is unavailable for this rule.`;
  const property = database.properties.find((candidate) => candidate.id === rule.prop);
  const formulaResultType = property?.formulaResultType;
  const effectiveType: PropType | 'title' = rawType === 'formula'
    ? formulaResultType === 'date'
      ? 'date'
      : formulaResultType === 'checkbox'
        ? 'checkbox'
        : formulaResultType === 'number' || formulaResultType === 'percent' || formulaResultType === 'currency'
          ? 'number'
          : 'text'
    : rawType;
  const label = property?.name ?? (rule.prop === TITLE_PROP ? 'Title' : rule.prop);
  if (!filterOpsFor(effectiveType).includes(rule.op))
    return `Operator “${rule.op}” is not supported for property “${label}”.`;

  let target = rule.value;
  if (rule.controlRef) {
    if (!state) return 'The referenced control cannot be resolved without workspace state.';
    const control = state.pages[rule.controlRef.pageId]?.controls?.find(
      (candidate) => candidate.id === rule.controlRef!.controlId,
    );
    if (!control) return 'The referenced control is unavailable.';
    target = control.value;
  }

  if (rule.op === 'empty' || rule.op === 'notEmpty' || rule.op === 'checked' || rule.op === 'unchecked')
    return null;
  if (rule.op === 'gt' || rule.op === 'lt') {
    if (effectiveType === 'number' || effectiveType === 'duration' ||
      effectiveType === 'createdTime' || effectiveType === 'updatedTime')
      return finiteNumericFilterValue(target)
        ? null
        : `Comparison value for “${label}” must be a finite number.`;
    if (effectiveType === 'date')
      return typeof target === 'string' && isValidCivilDate(target)
        ? null
        : `Comparison value for “${label}” must be a valid date.`;
    if (effectiveType === 'datetime')
      return typeof target === 'string' && isValidIsoDateTime(target)
        ? null
        : `Comparison value for “${label}” must be a valid date and time.`;
  }
  if (effectiveType === 'number' || effectiveType === 'duration' ||
    effectiveType === 'createdTime' || effectiveType === 'updatedTime')
    return emptyFilterValue(target) || finiteNumericFilterValue(target)
      ? null
      : `Comparison value for “${label}” must be a finite number or empty.`;
  if (effectiveType === 'date' || effectiveType === 'datetime') {
    if (emptyFilterValue(target)) return null;
    return (effectiveType === 'date'
      ? typeof target === 'string' && isValidCivilDate(target)
      : typeof target === 'string' && isValidIsoDateTime(target))
      ? null
      : `Comparison value for “${label}” is invalid for its property type.`;
  }
  if (rule.op === 'contains' || rule.op === 'notContains')
    return typeof target === 'string' ? null : `Comparison value for “${label}” must be text.`;
  if (effectiveType === 'select')
    return emptyFilterValue(target) ||
      (typeof target === 'string' && property?.options.some((option) => option.id === target))
      ? null
      : `Comparison value for “${label}” must be a configured option.`;
  if (effectiveType === 'multiSelect') {
    const validOption = (id: string) => property?.options.some((option) => option.id === id) === true;
    return emptyFilterValue(target) ||
      (typeof target === 'string' && validOption(target)) ||
      (Array.isArray(target) && target.every((id) => typeof id === 'string' && validOption(id)))
      ? null
      : `Comparison value for “${label}” must be a configured option or option list.`;
  }
  if (effectiveType === 'relation')
    return emptyFilterValue(target) || typeof target === 'string' ||
      (Array.isArray(target) && target.every((id) => typeof id === 'string'))
      ? null
      : `Comparison value for “${label}” must be a relation ID or ID list.`;
  return emptyFilterValue(target) || typeof target === 'string'
    ? null
    : `Comparison value for “${label}” must be text or empty.`;
}

// plain text for searching, sorting and exporting
export function formatValue(prop: PropDef | undefined, value: PropValue): string {
  if (value === null || value === undefined) return '';
  if (!prop) return Array.isArray(value) ? value.join(', ') : String(value);
  switch (prop.type) {
    case 'select':
      return prop.options.find((option) => option.id === value)?.name ?? '';
    case 'multiSelect':
      return (Array.isArray(value) ? value : [])
        .map((id) => prop.options.find((option) => option.id === id)?.name)
        .filter(Boolean)
        .join(', ');
    case 'checkbox':
      return value === true ? 'Yes' : 'No';
    case 'datetime':
      return typeof value === 'string' ? formatTimestampDisplay(value, 'en', prop.timezone) : String(value);
    case 'duration':
      return typeof value === 'number' ? formatDuration(value, prop.durationUnit) : String(value);
    case 'createdTime':
    case 'updatedTime':
      return typeof value === 'number' && Number.isFinite(value)
        ? formatTimestampDisplay(value, 'en', prop.timezone)
        : '';
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' ? contactDisplayText(prop.type, value) : String(value);
    case 'file':
    case 'image':
      return typeof value === 'string' ? vaultFileLabel(value) : String(value);
    case 'richText':
      return typeof value === 'string' ? richCellPlainText(value) : String(value);
    case 'relation':
      return (Array.isArray(value) ? value : [value]).join(', ');
    case 'formula':
      if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
      if (typeof value === 'number') return String(Math.round(value * 1e6) / 1e6);
      if (typeof value === 'boolean') return value ? 'Yes' : 'No';
      return String(value);
    default:
      return String(value);
  }
}

/** Formats a derived formula value without widening the persisted PropValue model. */
export function formatFormulaResultValue(
  prop: Pick<PropDef, 'type' | 'formulaResultType' | 'format'> | undefined,
  value: FormulaOutputValue,
  fallbackLocale = 'en',
): string {
  if (prop?.type === 'formula' && prop.formulaResultType === 'date' && typeof value === 'string') {
    return formatFormulaPropDate(value, prop, fallbackLocale) ?? value;
  }
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
  if (value === null) return '';
  if (typeof value === 'number') return String(Math.round(value * 1e6) / 1e6);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

function isEmpty(value: PropValue): boolean {
  return value === null || value === '' || value === false || (Array.isArray(value) && value.length === 0);
}

function compareValues(a: PropValue, b: PropValue, prop: PropDef | undefined): number {
  if (isEmpty(a) && isEmpty(b)) return 0;
  // empty values sort last whichever way the column is sorted
  if (isEmpty(a)) return 1;
  if (isEmpty(b)) return -1;
  if (prop?.type === 'datetime' && typeof a === 'string' && typeof b === 'string') {
    const pa = Date.parse(a);
    const pb = Date.parse(b);
    if (Number.isFinite(pa) && Number.isFinite(pb)) return pa - pb;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(b) - Number(a);
  if (prop?.type === 'select') {
    return (
      prop.options.findIndex((option) => option.id === a) -
      prop.options.findIndex((option) => option.id === b)
    );
  }
  return formatValue(prop, a).localeCompare(formatValue(prop, b), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function comparableTimestamp(
  prop: PropDef | undefined,
  value: PropValue,
  wanted: PropValue,
): { rowMs: number; wantedMs: number } | null {
  const rowMs =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && isValidIsoDateTime(value)
        ? Date.parse(value)
        : NaN;
  if (!Number.isFinite(rowMs)) return null;
  if (typeof wanted === 'number' && Number.isFinite(wanted)) {
    return { rowMs, wantedMs: wanted };
  }
  if (typeof wanted !== 'string') return null;
  const trimmed = wanted.trim();
  if (isValidCivilDate(trimmed)) {
    const rowDay = dateTimeCalendarDay(new Date(rowMs).toISOString(), prop?.timezone);
    if (!rowDay) return null;
    return { rowMs: Date.parse(`${rowDay}T00:00:00Z`), wantedMs: Date.parse(`${trimmed}T00:00:00Z`) };
  }
  const parsed = parseDateTimeInput(trimmed, prop?.timezone);
  if (!parsed.ok || parsed.value === null) return null;
  return { rowMs, wantedMs: Date.parse(parsed.value) };
}

function relationSearchTerms(prop: PropDef | undefined, value: PropValue): string[] {
  const rawTargets = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : typeof value === 'string' && value.trim()
      ? [value]
      : [];
  if (rawTargets.length === 0) return [];
  const terms = new Set<string>(rawTargets.map((target) => target.trim().toLowerCase()));
  if (relatedLookup) {
    for (const { page: other, database: otherDatabase } of relatedLookup(rawTargets, prop?.relation)) {
      terms.add(displayTitle(other).trim().toLowerCase());
      const displayId = otherDatabase?.displayPropertyId;
      const displayProp = displayId
        ? otherDatabase?.properties.find((candidate) => candidate.id === displayId)
        : undefined;
      if (displayProp && otherDatabase) {
        const rawLabel = valueOf(other, displayProp.id, otherDatabase);
        const label =
          typeof rawLabel === 'number' &&
          (displayProp.type === 'number' || displayProp.type === 'formula') &&
          (displayProp.display ||
            displayProp.currency ||
            displayProp.precision !== undefined ||
            displayProp.locale ||
            displayProp.negativeStyle)
            ? formatPropNumber(rawLabel, displayProp, resolveDisplayLocale('en'))
            : formatValue(displayProp, rawLabel);
        if (label.trim()) terms.add(label.trim().toLowerCase());
      }
    }
  }
  return [...terms];
}

export function matchesFilter(page: PageMeta, rule: FilterRule, database: DatabaseDef): boolean {
  const prop = database.properties.find((candidate) => candidate.id === rule.prop);
  const value = valueOf(page, rule.prop, database);
  const text = formatValue(prop, value).toLowerCase();
  const searchable =
    prop && isContactPropType(prop.type) && typeof value === 'string'
      ? contactSearchableText(prop.type, value).toLowerCase()
      : prop && isVaultFilePropType(prop.type) && typeof value === 'string'
        ? `${vaultFileLabel(value)} ${value}`.toLowerCase()
        : prop && isRichTextPropType(prop.type) && typeof value === 'string'
          ? richCellSearchableText(value).toLowerCase()
          : text;
  const wanted = rule.value;
  switch (rule.op) {
    case 'empty':
      return prop?.type === 'checkbox' ? value === null || value === undefined : isEmpty(value);
    case 'notEmpty':
      return prop?.type === 'checkbox' ? typeof value === 'boolean' : !isEmpty(value);
    case 'checked':
      return value === true;
    case 'unchecked':
      return value !== true;
    case 'contains': {
      const needle = String(wanted ?? '').trim().toLowerCase();
      if (prop?.type === 'relation') {
        if (!needle) return true;
        return relationSearchTerms(prop, value).some((term) => term.includes(needle));
      }
      return searchable.includes(String(wanted ?? '').toLowerCase());
    }
    case 'notContains': {
      const needle = String(wanted ?? '').trim().toLowerCase();
      if (prop?.type === 'relation') {
        if (!needle) return false;
        return !relationSearchTerms(prop, value).some((term) => term.includes(needle));
      }
      return !searchable.includes(String(wanted ?? '').toLowerCase());
    }
    case 'gt':
    case 'lt': {
      if (isEmpty(value) || wanted === null || wanted === '') return false;
      if (prop?.type === 'datetime' || prop?.type === 'createdTime' || prop?.type === 'updatedTime') {
        const cmp = comparableTimestamp(prop, value, wanted);
        if (!cmp) return false;
        return rule.op === 'gt' ? cmp.rowMs > cmp.wantedMs : cmp.rowMs < cmp.wantedMs;
      }
      if (prop?.type === 'duration' && typeof value === 'number') {
        const target =
          typeof wanted === 'number'
            ? wanted
            : typeof wanted === 'string'
              ? (() => {
                  const parsed = parseDurationInput(wanted, prop.durationUnit);
                  return parsed.ok ? parsed.value : null;
                })()
              : null;
        if (target === null || !Number.isFinite(target)) return false;
        return rule.op === 'gt' ? value > target : value < target;
      }
      const order =
        typeof value === 'number' ? value - Number(wanted) : String(value).localeCompare(String(wanted));
      return rule.op === 'gt' ? order > 0 : order < 0;
    }
    case 'is':
    case 'isNot': {
      let same: boolean;
      if (wanted === null || wanted === '') same = isEmpty(value);
      else if (prop?.type === 'relation') {
        const needle = String(wanted).trim().toLowerCase();
        same = needle !== '' && relationSearchTerms(prop, value).some((term) => term === needle);
      } else if (Array.isArray(value)) same = value.includes(String(wanted));
      else if (prop?.type === 'datetime' || prop?.type === 'createdTime' || prop?.type === 'updatedTime') {
        const cmp = comparableTimestamp(prop, value, wanted);
        same = cmp !== null && cmp.rowMs === cmp.wantedMs;
      } else if (prop?.type === 'duration' && typeof value === 'number') {
        const target =
          typeof wanted === 'number'
            ? wanted
            : typeof wanted === 'string'
              ? (() => {
                  const parsed = parseDurationInput(wanted, prop.durationUnit);
                  return parsed.ok ? parsed.value : null;
                })()
              : null;
        same = target !== null && value === target;
      } else if (typeof value === 'number') same = value === Number(wanted);
      else if (prop?.type === 'select' || rule.prop === TITLE_PROP || prop?.type === 'date')
        same = String(value ?? '').toLowerCase() === String(wanted).toLowerCase();
      else if (prop && isContactPropType(prop.type) && typeof value === 'string') {
        const needle = String(wanted).toLowerCase();
        const parsed = parseContactValue(prop.type, value);
        same =
          text === needle ||
          parsed.target.trim().toLowerCase() === needle ||
          value.trim().toLowerCase() === needle;
      } else if (prop && isVaultFilePropType(prop.type) && typeof value === 'string') {
        const needle = String(wanted).trim().toLowerCase();
        same = text === needle || value.trim().toLowerCase() === needle;
      } else if (prop && isRichTextPropType(prop.type) && typeof value === 'string') {
        const needle = String(wanted).trim().toLowerCase();
        same = text.toLowerCase() === needle || value.trim().toLowerCase() === needle;
      } else same = text === String(wanted).toLowerCase();
      return rule.op === 'is' ? same : !same;
    }
    default:
      return true;
  }
}

export function sortRows(rows: PageMeta[], sorts: SortRule[], database: DatabaseDef): PageMeta[] {
  if (sorts.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const sort of sorts) {
      const prop = database.properties.find((candidate) => candidate.id === sort.prop);
      const va = valueOf(a, sort.prop, database);
      const vb = valueOf(b, sort.prop, database);
      let order = compareValues(va, vb, prop);
      if (sort.dir === 'desc' && !isEmpty(va) && !isEmpty(vb)) order = -order;
      if (order !== 0) return order;
    }
    return a.order - b.order;
  });
}

export function matchesSearch(page: PageMeta, query: string, database: DatabaseDef): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (displayTitle(page).toLowerCase().includes(needle)) return true;
  return database.properties.some((prop) => {
    const raw = valueOf(page, prop.id, database);
    const formatted = formatValue(prop, raw).toLowerCase();
    if (formatted.includes(needle)) return true;
    if (typeof raw === 'number' && (prop.type === 'number' || prop.type === 'formula')) {
      const displayText =
        (prop.type === 'formula'
          ? formatFormulaPropNumber(raw, prop, resolveDisplayLocale('en'))
          : undefined) ?? formatPropNumber(raw, prop, resolveDisplayLocale('en'));
      if (displayText.toLowerCase().includes(needle)) return true;
    }
    if (prop.type === 'date' && typeof raw === 'string') {
      if (formatCivilDate(raw, 'en').toLowerCase().includes(needle)) return true;
    }
    if (isContactPropType(prop.type) && typeof raw === 'string') {
      return contactSearchableText(prop.type, raw).toLowerCase().includes(needle);
    }
    if (isVaultFilePropType(prop.type) && typeof raw === 'string') {
      return raw.toLowerCase().includes(needle);
    }
    if (isRichTextPropType(prop.type) && typeof raw === 'string') {
      return richCellSearchableText(raw).toLowerCase().includes(needle);
    }
    if (prop.type === 'relation') {
      return relationSearchTerms(prop, raw).some((term) => term.includes(needle));
    }
    return false;
  });
}

export function visibleRows(rows: PageMeta[], view: ViewDef, database: DatabaseDef): PageMeta[] {
  const query = view.search?.trim() ?? '';
  const filtered = rows.filter(
    (row) =>
      view.filters.every((rule) => matchesFilter(row, rule, database)) &&
      (!query || matchesSearch(row, query, database)),
  );
  return sortRows(filtered, view.sorts, database);
}

export interface RowGroup {
  // the option id, or null for rows without a value
  key: string | null;
  label: string;
  color: ColorName;
  rows: PageMeta[];
}

// board columns: one per option in order, rows without a value come first
// the key a group goes by in a view's order, hidden and folded lists. rows without a value have one too
export const NO_VALUE_GROUP = '__none';
export const groupKey = (group: RowGroup): string => group.key ?? NO_VALUE_GROUP;

// the groups as the view sets them out: in its order, the rest after them as they come, without the ones it
// leaves out, and without empty ones when it hides those
export function arrangeGroups(groups: RowGroup[], view: ViewDef): RowGroup[] {
  const order = view.groupOrder ?? [];
  const place = (group: RowGroup) => {
    const index = order.indexOf(groupKey(group));
    return index === -1 ? order.length : index;
  };
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => place(a.group) - place(b.group) || a.index - b.index)
    .map(({ group }) => group)
    .filter((group) => !(view.hiddenGroups ?? []).includes(groupKey(group)))
    .filter((group) => !view.hideEmptyGroups || group.rows.length > 0);
}

// the groups' keys with one moved up or down a place, for the view's order
export function moveGroup(groups: RowGroup[], view: ViewDef, key: string, by: -1 | 1): string[] {
  const keys = arrangeGroups(groups, { ...view, hiddenGroups: [], hideEmptyGroups: false }).map(groupKey);
  const index = keys.indexOf(key);
  const to = index + by;
  if (index < 0 || to < 0 || to >= keys.length) return keys;
  [keys[index], keys[to]] = [keys[to]!, keys[index]!];
  return keys;
}

export function groupRows(rows: PageMeta[], propId: string | null, database: DatabaseDef): RowGroup[] {
  const prop = database.properties.find((candidate) => candidate.id === propId);
  if (!prop) return [{ key: null, label: 'All', color: 'gray', rows }];
  if (prop.type === 'checkbox') {
    const checkedValue = (row: PageMeta) => valueOf(row, prop.id, database);
    return [
      {
        key: 'false',
        label: 'Not checked',
        color: 'gray',
        rows: rows.filter((row) => checkedValue(row) !== true),
      },
      {
        key: 'true',
        label: 'Checked',
        color: 'green',
        rows: rows.filter((row) => checkedValue(row) === true),
      },
    ];
  }
  const groups: RowGroup[] = [
    { key: null, label: `No ${prop.name.toLowerCase() || 'value'}`, color: 'gray', rows: [] },
    ...prop.options.map((option) => ({
      key: option.id,
      label: option.name,
      color: option.color,
      rows: [] as PageMeta[],
    })),
  ];
  for (const row of rows) {
    const value = valueOf(row, prop.id, database);
    const keys = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    const matched = groups.filter((group) => group.key !== null && keys.includes(group.key));
    if (matched.length === 0) groups[0]!.rows.push(row);
    else for (const group of matched) group.rows.push(row);
  }
  return groups;
}

// keeps what still makes sense when a property changes type
export function convertValue(from: PropDef, to: PropDef, value: PropValue): PropValue {
  if (value === null || value === undefined) return null;
  const text = formatValue(from, value);
  switch (to.type) {
    case 'number': {
      const match = /-?\d+(?:\.\d+)?/.exec(text.replace(/,/g, ''));
      const number = typeof value === 'number' ? value : match ? Number(match[0]) : NaN;
      return Number.isFinite(number) ? number : null;
    }
    case 'checkbox':
      return value === true || /^(yes|true|x|1)$/i.test(text.trim());
    case 'date': {
      if (from.type === 'datetime' && typeof value === 'string' && isValidIsoDateTime(value)) {
        return dateTimeCalendarDay(value, from.timezone);
      }
      if ((from.type === 'createdTime' || from.type === 'updatedTime') && typeof value === 'number') {
        return dateTimeCalendarDay(new Date(value).toISOString(), from.timezone);
      }
      const prefix = /^\d{4}-\d{2}-\d{2}/.exec(text)?.[0];
      return prefix && isValidCivilDate(prefix) ? prefix : null;
    }
    case 'datetime': {
      if (from.type === 'date' && typeof value === 'string' && isValidCivilDate(value)) {
        const parsed = parseDateTimeInput(`${value}T00:00`, to.timezone);
        return parsed.ok ? parsed.value : null;
      }
      if ((from.type === 'createdTime' || from.type === 'updatedTime') && typeof value === 'number') {
        return Number.isFinite(value) ? new Date(value).toISOString() : null;
      }
      const parsed = parseDateTimeInput(typeof value === 'string' ? value : text, to.timezone);
      return parsed.ok ? parsed.value : null;
    }
    case 'duration': {
      if (typeof value === 'number') {
        return validateDurationValue(value, to).ok ? value : null;
      }
      const parsed = parseDurationInput(text, to.durationUnit);
      return parsed.ok ? parsed.value : null;
    }
    case 'select': {
      const first = text.split(',')[0]!.trim().toLowerCase();
      return to.options.find((option) => option.name.toLowerCase() === first)?.id ?? null;
    }
    case 'multiSelect': {
      const names = text.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
      const ids = [
        ...new Set(
          names
            .map((name) => to.options.find((option) => option.name.toLowerCase() === name)?.id)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      return ids.length ? ids : null;
    }
    case 'relation':
      return text
        ? text
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean)
        : null;
    case 'file':
    case 'image': {
      const candidate = typeof value === 'string' ? value : text;
      const checked = validateVaultFilePath(candidate);
      if (!checked.ok) return null;
      if (to.type === 'image' && !isVaultImageFile(checked.value)) return null;
      return checked.value;
    }
    case 'richText': {
      if (from.type === 'image' && typeof value === 'string') {
        const checked = validateVaultFilePath(value);
        if (!checked.ok) return null;
        return `![${vaultFileLabel(checked.value)}](${checked.value})`;
      }
      if (isContactPropType(from.type) && typeof value === 'string') {
        const href = contactHref(from.type, value);
        if (!href || !validateSafeRichLinkHref(href).ok) return null;
        const formatted = formatRichLinkMarkdown(contactDisplayText(from.type, value), href);
        return formatted.ok ? formatted.markdown : null;
      }
      const candidate = from.type === 'text' && typeof value === 'string' ? value : text;
      if (!candidate.trim()) return null;
      const checked = validateRichCellMarkdown(candidate);
      return checked.ok ? checked.value : null;
    }
    case 'createdTime':
    case 'updatedTime':
    case 'formula':
      return null;
    default:
      if (
        to.type === 'text' &&
        (isContactPropType(from.type) || isVaultFilePropType(from.type)) &&
        typeof value === 'string'
      ) {
        return value || null;
      }
      return text || null;
  }
}

// options a converted select needs, made from the values the rows already have
export function optionsFromValues(from: PropDef, values: PropValue[], newId: () => string): SelectOption[] {
  const names = new Map<string, string>();
  for (const value of values) {
    for (const part of formatValue(from, value).split(',')) {
      const name = part.trim();
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  }
  return [...names.values()].slice(0, 200).map((name, index) => newOption(name, index, newId));
}

// picks the most fitting type for a column of text values, used when importing csv files
export function inferType(values: string[]): PropType {
  const filled = values.map((value) => value.trim()).filter(Boolean);
  if (filled.length === 0) return 'text';
  if (filled.every((value) => /^(yes|no|true|false)$/i.test(value))) return 'checkbox';
  if (filled.every((value) => /^-?\d+(\.\d+)?$/.test(value.replace(/,/g, '')))) return 'number';
  if (
    filled.every(
      (value) =>
        !Number.isNaN(Date.parse(value)) && /\d{4}|\d{1,2} \w+ \d{2,4}|\w+ \d{1,2}, \d{4}/.test(value),
    )
  )
    return 'date';
  if (filled.every((value) => /^https?:\/\/\S+$/i.test(value))) return 'url';
  const distinct = new Set(filled.map((value) => value.toLowerCase()));
  if (filled.some((value) => value.includes(', ')) && distinct.size < Math.max(4, filled.length)) {
    const parts = new Set(
      filled.flatMap((value) => value.split(',').map((part) => part.trim().toLowerCase())),
    );
    if (parts.size <= 30) return 'multiSelect';
  }
  // a few short values that repeat look like a status or a category
  if (
    distinct.size <= 12 &&
    distinct.size <= Math.max(2, filled.length * 0.75) &&
    filled.every((value) => value.length <= 40 && value.split(/\s+/).length <= 3)
  )
    return 'select';
  return 'text';
}

export function parseCellValue(prop: PropDef, raw: string): PropValue {
  const value = raw.trim();
  if (!value) return null;
  switch (prop.type) {
    case 'number': {
      const number = Number(value.replace(/,/g, ''));
      return Number.isFinite(number) ? number : null;
    }
    case 'checkbox':
      return /^(yes|true)$/i.test(value);
    case 'date': {
      if (isValidCivilDate(value)) return value;
      const time = Date.parse(value);
      if (Number.isNaN(time)) return null;
      const date = new Date(time);
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }
    case 'datetime': {
      const parsed = parseDateTimeInput(value, prop.timezone);
      return parsed.ok ? parsed.value : null;
    }
    case 'duration': {
      const parsed = parseDurationInput(value, prop.durationUnit);
      return parsed.ok ? parsed.value : null;
    }
    case 'select':
      return prop.options.find((option) => option.name.toLowerCase() === value.toLowerCase())?.id ?? null;
    case 'multiSelect': {
      const names = value.split(',').map((part) => part.trim().toLowerCase());
      const ids = prop.options
        .filter((option) => names.includes(option.name.toLowerCase()))
        .map((option) => option.id);
      return ids.length ? ids : null;
    }
    case 'file':
    case 'image': {
      const checked = validateVaultFilePath(value);
      return checked.ok ? checked.value : null;
    }
    case 'richText': {
      const checked = validateRichCellMarkdown(value);
      return checked.ok ? checked.value : null;
    }
    default:
      return value;
  }
}

// builds a database schema for csv columns, the first column is the row title
export function databaseFromTable(header: string[], rows: string[][], newId: () => string): DatabaseDef {
  // frontmatter keys are case sensitive, so Tags is a property while tags stays morrow's own
  const reserved = new Set(['title', 'icon', 'kind', 'tags', 'tag', 'database', 'aliases']);
  const used = new Set<string>();
  const properties: PropDef[] = [];
  header.slice(1).forEach((rawName, offset) => {
    const column = offset + 1;
    let name = rawName.trim() || `Column ${column + 1}`;
    for (let n = 2; used.has(name.toLowerCase()) || reserved.has(name); n++)
      name = `${rawName.trim() || 'Column'} ${n}`;
    used.add(name.toLowerCase());
    const values = rows.map((row) => row[column] ?? '');
    const type = inferType(values);
    const prop: PropDef = { id: newId(), name, type, options: [] };
    if (type === 'select' || type === 'multiSelect') {
      const names = new Map<string, string>();
      for (const value of values) {
        for (const part of type === 'multiSelect' ? value.split(',') : [value]) {
          const cleaned = part.trim();
          if (cleaned && !names.has(cleaned.toLowerCase())) names.set(cleaned.toLowerCase(), cleaned);
        }
      }
      prop.options = [...names.values()].map((optionName, index) => newOption(optionName, index, newId));
    }
    properties.push(prop);
  });
  const database: DatabaseDef = { properties, views: [] };
  database.views = [newView('table', database, newId)];
  if (properties.some((prop) => prop.type === 'select'))
    database.views.push(newView('board', database, newId));
  if (properties.some((prop) => prop.type === 'date'))
    database.views.push(newView('calendar', database, newId));
  return database;
}

// the columns of a view in the order they were dragged into: the title and the properties shown. any not
// in the saved order keep the database's order after the ones that are
export function viewColumns(view: ViewDef, props: PropDef[]): Array<typeof TITLE_PROP | PropDef> {
  const all: Array<typeof TITLE_PROP | PropDef> = [TITLE_PROP, ...props];
  const keyOf = (column: typeof TITLE_PROP | PropDef) => (column === TITLE_PROP ? TITLE_PROP : column.id);
  const order = view.order ?? view.columns ?? [];
  const placed = order.flatMap((key) => all.filter((column) => keyOf(column) === key));
  return [...placed, ...all.filter((column) => !order.includes(keyOf(column)))];
}

/** The number of currently visible columns kept sticky by either published wire format. */
export function viewFrozenColumnCount(
  view: ViewDef,
  columns: Array<typeof TITLE_PROP | PropDef>,
): number {
  if (view.frozenThrough !== undefined) {
    const index = columns.findIndex((column) => (column === TITLE_PROP ? TITLE_PROP : column.id) === view.frozenThrough);
    return index < 0 ? 0 : index + 1;
  }
  return view.frozen ?? 0;
}

/** Change column order while retaining whichever persisted wire keys the view already uses. */
export function withViewColumnOrder(view: ViewDef, order: string[]): ViewDef {
  const savedOrder = view.order ?? view.columns ?? [];
  const requested = new Set(order);
  let knownBefore = 0;
  const futureColumns: Array<{ key: string; knownBefore: number }> = [];
  for (const key of savedOrder) {
    if (requested.has(key)) knownBefore += 1;
    else futureColumns.push({ key, knownBefore });
  }
  const nextOrder = [...order];
  let insertedFutureColumns = 0;
  for (const { key, knownBefore: index } of futureColumns) {
    nextOrder.splice(Math.min(index + insertedFutureColumns, nextOrder.length), 0, key);
    insertedFutureColumns += 1;
  }
  const visibleOrder = order.filter((key) => key === TITLE_PROP || !view.hidden.includes(key));
  const updated = {
    ...view,
    ...(view.order !== undefined ? { order: [...nextOrder] } : {}),
    ...(view.columns !== undefined || view.order === undefined ? { columns: [...nextOrder] } : {}),
  };
  return withEquivalentFrozenFields(updated, visibleOrder);
}

/** Change hidden columns and keep a coexisting count equivalent to its published anchor. */
export function withViewHiddenColumns(view: ViewDef, hidden: string[], props: PropDef[]): ViewDef {
  const updated = { ...view, hidden: [...hidden] };
  const visibleColumns = viewColumns(updated, props).filter(
    (column) => column === TITLE_PROP || !updated.hidden.includes(column.id),
  );
  return withEquivalentFrozenFields(
    updated,
    visibleColumns.map((column) => (column === TITLE_PROP ? TITLE_PROP : column.id)),
  );
}

function withEquivalentFrozenFields(view: ViewDef, visibleColumnIds: string[]): ViewDef {
  if (view.frozenThrough === undefined || view.frozen === undefined) return view;
  const anchorIndex = visibleColumnIds.indexOf(view.frozenThrough);
  if (anchorIndex < 0) {
    const { frozen: _frozen, ...rest } = view;
    return rest;
  }
  return { ...view, frozen: anchorIndex + 1 };
}

/** Change the frozen prefix while retaining the view's published wire spelling. */
export function withViewFrozenColumnCount(
  view: ViewDef,
  count: number,
  columns: Array<typeof TITLE_PROP | PropDef>,
): ViewDef {
  const hadLegacy = view.frozenThrough !== undefined;
  const hadModern = view.frozen !== undefined;
  const { frozen: _frozen, frozenThrough: _frozenThrough, ...rest } = view;
  if (count <= 0) return rest;
  const effectiveCount = hadLegacy ? Math.min(count, columns.length) : count;
  const column = columns[Math.min(effectiveCount, columns.length) - 1];
  if (!column) return rest;
  const frozenThrough = column === TITLE_PROP ? TITLE_PROP : column.id;
  return {
    ...rest,
    ...(hadLegacy ? { frozenThrough } : {}),
    ...(hadModern || !hadLegacy ? { frozen: effectiveCount } : {}),
  };
}

// moves one key before another in a list of keys, for dragging columns and views
export function moveKey(keys: string[], key: string, before: string): string[] {
  if (key === before) return keys;
  const rest = keys.filter((item) => item !== key);
  const at = rest.indexOf(before);
  rest.splice(at < 0 ? rest.length : at, 0, key);
  return rest;
}

/** Resolve the table header label for the virtual row-title column without altering row page titles. */
export function titleColumnLabel(
  database: Pick<DatabaseDef, 'titleLabel'> | null | undefined,
  fallback: string,
): string {
  return database?.titleLabel?.trim() || fallback;
}

/** Check whether a candidate label collides case-insensitively with any custom database property name. */
export function titleLabelMatchesProperty(database: DatabaseDef, label: string): boolean {
  const normalized = label.trim().toLowerCase();
  if (!normalized) return false;
  return database.properties.some((prop) => prop.name.trim().toLowerCase() === normalized);
}

/** Resolve the row display label from database.displayPropertyId, falling back to the page title. */
export function databaseRowLabel(
  state: WorkspaceState,
  row: PageMeta,
  propertyId?: string | null,
): string {
  const database = findDatabaseOf(state, row)?.database;
  const selected = propertyId ?? database?.displayPropertyId;
  const property = selected ? database?.properties.find((candidate) => candidate.id === selected) : undefined;
  if (!property || !database) return displayTitle(row);
  const raw = valueOf(row, property.id, database);
  const formatted =
    typeof raw === 'number' &&
    (property.type === 'number' || property.type === 'formula') &&
    (property.display ||
      property.currency ||
      property.precision !== undefined ||
      property.locale ||
      property.negativeStyle)
      ? formatPropNumber(raw, property, resolveDisplayLocale('en'))
      : formatValue(property, raw);
  return formatted.trim() || displayTitle(row);
}

function insertColumnOrder(
  view: ViewDef,
  beforeProps: PropDef[],
  anchorKey: string,
  position: 'before' | 'after',
  newPropertyId: string,
  forceOrder: boolean,
): ViewDef {
  if (!view.columns && !view.order && !forceOrder) return view;
  const baseOrder = viewColumns(view, beforeProps).map((column) =>
    column === TITLE_PROP ? TITLE_PROP : column.id,
  );
  const anchorIndex = baseOrder.indexOf(anchorKey);
  if (anchorIndex < 0) return view;
  const nextOrder = [...baseOrder];
  nextOrder.splice(position === 'before' ? anchorIndex : anchorIndex + 1, 0, newPropertyId);
  return withViewColumnOrder(view, nextOrder);
}

/** Insert a new property left or right of an existing column in the database and matching views. */
export function insertPropertyInDatabase(
  database: DatabaseDef,
  anchorKey: string,
  position: 'before' | 'after',
  property: PropDef,
  activeViewId?: string,
): DatabaseDef {
  const properties = [...database.properties];
  if (anchorKey === TITLE_PROP) {
    properties.unshift(property);
  } else {
    const anchorIndex = properties.findIndex((item) => item.id === anchorKey);
    if (anchorIndex < 0) properties.push(property);
    else properties.splice(position === 'before' ? anchorIndex : anchorIndex + 1, 0, property);
  }
  const views = database.views.map((view) =>
    insertColumnOrder(
      view,
      database.properties,
      anchorKey,
      position,
      property.id,
      anchorKey === TITLE_PROP && position === 'before' && (!activeViewId || view.id === activeViewId),
    ),
  );
  return { ...database, properties, views };
}

function duplicatePropertyName(database: DatabaseDef, sourceName: string, suffix: string): string {
  const taken = new Set(database.properties.map((prop) => prop.name.trim().toLowerCase()));
  if (database.titleLabel?.trim()) taken.add(database.titleLabel.trim().toLowerCase());
  const base = `${sourceName} ${suffix}`.trim();
  let candidate = base;
  let index = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${base} ${index++}`;
  }
  return candidate;
}

/** Plan an atomic property duplication (structure only or with all row values copied). */
export function planDuplicateProperty(
  state: WorkspaceState,
  databaseId: PageId,
  propertyId: string,
  newPropertyId: string,
  includeValues: boolean,
  now: number,
  copySuffix = '(copy)',
): { property: PropDef; commands: Command[] } | null {
  const page = state.pages[databaseId];
  const database = page?.database;
  if (!page || page.kind !== 'database' || !database) return null;
  const source = database.properties.find((prop) => prop.id === propertyId);
  if (!source || database.properties.some((prop) => prop.id === newPropertyId)) return null;

  const cloned = structuredClone(source);
  delete cloned.inversePropertyId;
  const property: PropDef = {
    ...cloned,
    id: newPropertyId,
    name: duplicatePropertyName(database, source.name, copySuffix),
  };
  const nextDatabase = insertPropertyInDatabase(database, propertyId, 'after', property);
  const commands: Command[] = [
    { type: 'database.set', id: databaseId, database: nextDatabase, now },
  ];
  if (includeValues && !isCalculatedProperty(source) && !isReadOnlyTimestampPropType(source.type)) {
    for (const row of rowsOf(state, databaseId)) {
      if (!Object.hasOwn(row.properties, propertyId)) continue;
      const value = row.properties[propertyId];
      if (value === null || value === undefined) continue;
      commands.push({
        type: 'page.setProperties',
        id: row.id,
        values: { [newPropertyId]: structuredClone(value) },
        now,
      });
    }
  }
  return { property, commands };
}
