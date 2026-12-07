import { parseFormula } from './formula';
import { displayTitle, isCalculatedProperty } from './model';
import type { DocNode, PageId, PageMeta, PropDef, WorkspaceState } from './model';
import {
  isPolarisDadosViewData,
  POLARIS_DADOS_ROW_TITLE_COLUMN,
  POLARIS_DADOS_VIEW_NODE,
  polarisDadosFilterOperatorsForType,
} from './polarisDadosView';
import type {
  PolarisDadosColumnAlign,
  PolarisDadosColumnWrap,
  PolarisDadosFilterGroupSet,
  PolarisDadosFilterOperator,
  PolarisDadosViewData,
  PolarisDadosViewLayout,
} from './polarisDadosView';
import { childrenOf, isEffectivelyTrashed } from './tree';

export interface LinkedViewInstanceDependency {
  readonly pageId: PageId;
  readonly pageTitle: string;
  readonly viewId: string;
  readonly title: string;
  readonly hideTitle: boolean;
  readonly sourceDatabaseId: PageId;
  readonly layout: PolarisDadosViewLayout;
  readonly columnOrder: readonly string[];
  readonly filterPropertyId: string | null;
  readonly referencedPropertyIds: readonly string[];
}

export interface OfficialEmbedDependency {
  readonly pageId: PageId;
  readonly pageTitle: string;
  readonly targetId: PageId;
  readonly label: string;
  readonly anchor: string | null;
  readonly alias: string | null;
}

export interface RelationPropertyDependency {
  readonly databaseId: PageId;
  readonly databaseTitle: string;
  readonly propertyId: string;
  readonly propertyName: string;
  readonly targetDatabaseId: PageId;
}

export interface RollupFormulaReference {
  readonly relationName: string;
  readonly targetPropertyName: string | null;
}

export interface FormulaPropertyDependency {
  readonly scope: 'local' | 'cross-database';
  readonly databaseId: PageId;
  readonly databaseTitle: string;
  readonly propertyId: string;
  readonly propertyName: string;
  readonly formula: string;
  readonly referencedNames: readonly string[];
  readonly rollupRelations: readonly RollupFormulaReference[];
  readonly resolvedPropertyIds: readonly string[];
}

export interface DatabaseDependencyMap {
  readonly databaseId: PageId;
  readonly databaseTitle: string;
  readonly exists: boolean;
  readonly trashed: boolean;
  readonly rowCount: number;
  readonly propertyCount: number;
  readonly linkedViews: readonly LinkedViewInstanceDependency[];
  readonly officialEmbeds: readonly OfficialEmbedDependency[];
  readonly incomingRelations: readonly RelationPropertyDependency[];
  readonly outgoingRelations: readonly RelationPropertyDependency[];
  readonly formulas: readonly FormulaPropertyDependency[];
  readonly hasExternalImpact: boolean;
  readonly hasDependencies: boolean;
  readonly totalImpactCount: number;
}

export interface ReferencedPropertyDetail {
  readonly propertyId: string;
  readonly propertyName: string | null;
  readonly type: string | null;
  readonly missing: boolean;
  readonly usedInColumnOrder: boolean;
  readonly usedInFilter: boolean;
  readonly dependentFormulaNames: readonly string[];
}

export interface LinkedViewDependencyInspection {
  readonly pageId: PageId;
  readonly pageTitle: string;
  readonly viewId: string;
  readonly currentView: LinkedViewInstanceDependency | null;
  readonly siblingLinkedViews: readonly LinkedViewInstanceDependency[];
  readonly officialEmbeds: readonly OfficialEmbedDependency[];
  readonly sourceMap: DatabaseDependencyMap;
  readonly referencedProperties: readonly ReferencedPropertyDetail[];
}

export type SourceChangeBlockerCode =
  | 'host-protected'
  | 'target-missing'
  | 'target-trashed'
  | 'target-not-database'
  | 'target-protected'
  | 'target-unsupported'
  | 'incompatible-schema';

export interface SourceChangeAssessment {
  readonly allowed: boolean;
  readonly compatible: boolean;
  readonly sameSource: boolean;
  readonly blocker: SourceChangeBlockerCode | null;
  readonly targetDatabaseId: PageId;
  readonly targetTitle: string | null;
  readonly targetPropertyCount: number;
  readonly missingColumns: readonly { readonly propertyId: string; readonly propertyName: string | null }[];
  readonly filterIssue: {
    readonly kind: 'missing-property' | 'not-numeric' | 'incompatible-operator';
    readonly propertyId: string;
    readonly propertyName: string | null;
    readonly actualType?: string;
    readonly operator?: PolarisDadosFilterOperator;
  } | null;
  readonly reasons: readonly string[];
}

export type SourceViewPropertyRole =
  | 'filter'
  | 'sort'
  | 'groupBy'
  | 'dateProp'
  | 'endProp'
  | 'columns'
  | 'widgets';

export interface PropertyDependencyImpact {
  readonly databaseId: PageId;
  readonly propertyId: string;
  readonly propertyName: string | null;
  readonly linkedViews: readonly LinkedViewInstanceDependency[];
  readonly sourceViews: readonly {
    readonly viewId: string;
    readonly viewName: string;
    readonly roles: readonly SourceViewPropertyRole[];
  }[];
  readonly formulas: readonly FormulaPropertyDependency[];
  readonly hasDependencies: boolean;
  readonly totalImpactCount: number;
}

export interface InspectDatabaseDependenciesOptions {
  readonly includeTrashed?: boolean;
}

export interface InspectSourceChangeInput {
  readonly state: WorkspaceState;
  readonly viewConfig: {
    readonly title: string;
    readonly columnOrder: readonly string[];
    readonly filter: { readonly propertyId: string; readonly op: 'gte'; readonly value: number } | null;
    readonly filterGroups?: PolarisDadosFilterGroupSet | null;
    readonly hiddenColumns?: readonly string[];
    readonly columnWidths?: Readonly<Record<string, number>>;
    readonly columnAlign?: Readonly<Record<string, PolarisDadosColumnAlign>>;
    readonly columnWrap?: Readonly<Record<string, PolarisDadosColumnWrap>>;
  };
  readonly currentSourceDatabaseId: PageId;
  readonly targetSourceDatabaseId: PageId;
  readonly hostPageId?: PageId;
  readonly protectedIds?: ReadonlySet<PageId>;
  readonly unreadableIds?: ReadonlySet<PageId>;
}

type FormulaExpr = ReturnType<typeof parseFormula>;

function walkFormulaExpr(
  expr: FormulaExpr,
  propNames: string[],
  rollupRefs: RollupFormulaReference[],
): void {
  switch (expr.kind) {
    case 'literal':
      return;
    case 'unary':
      walkFormulaExpr(expr.arg, propNames, rollupRefs);
      return;
    case 'binary':
      walkFormulaExpr(expr.left, propNames, rollupRefs);
      walkFormulaExpr(expr.right, propNames, rollupRefs);
      return;
    case 'call': {
      if (expr.name === 'prop' && expr.args[0]?.kind === 'literal' && typeof expr.args[0].value === 'string') {
        propNames.push(expr.args[0].value);
      } else if (
        expr.name === 'rollup' &&
        expr.args[0]?.kind === 'literal' &&
        typeof expr.args[0].value === 'string'
      ) {
        const targetPropertyName =
          expr.args[1]?.kind === 'literal' && typeof expr.args[1].value === 'string'
            ? expr.args[1].value
            : null;
        rollupRefs.push({ relationName: expr.args[0].value, targetPropertyName });
      }
      for (const arg of expr.args) walkFormulaExpr(arg, propNames, rollupRefs);
    }
  }
}

/** Extracts `prop(...)` and `rollup(...)` references from a formula expression safely. */
export function extractFormulaReferences(formula: string): {
  readonly propNames: readonly string[];
  readonly rollupRefs: readonly RollupFormulaReference[];
} {
  const propNames: string[] = [];
  const rollupRefs: RollupFormulaReference[] = [];
  if (!formula.trim()) return { propNames, rollupRefs };

  try {
    const ast = parseFormula(formula);
    walkFormulaExpr(ast, propNames, rollupRefs);
  } catch {
    const propRegex = /\bprop\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*\)/gi;
    let propMatch: RegExpExecArray | null;
    while ((propMatch = propRegex.exec(formula))) {
      propNames.push(propMatch[2] ?? '');
    }
    const rollupRegex =
      /\brollup\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1(?:\s*,\s*(['"])((?:\\.|(?!\3).)*)\3)?/gi;
    let rollupMatch: RegExpExecArray | null;
    while ((rollupMatch = rollupRegex.exec(formula))) {
      rollupRefs.push({
        relationName: rollupMatch[2] ?? '',
        targetPropertyName: rollupMatch[4] ?? null,
      });
    }
  }

  return {
    propNames: [...new Set(propNames)],
    rollupRefs,
  };
}

function extractLinkedViewAttrs(node: DocNode): PolarisDadosViewData | null {
  if (node.type !== POLARIS_DADOS_VIEW_NODE || !node.attrs) return null;
  if (isPolarisDadosViewData(node.attrs)) return node.attrs;
  const attrs = node.attrs;
  if (
    typeof attrs.viewId !== 'string' ||
    typeof attrs.sourceDatabaseId !== 'string' ||
    typeof attrs.title !== 'string'
  ) {
    return null;
  }
  const columnOrder = Array.isArray(attrs.columnOrder)
    ? attrs.columnOrder.filter((item): item is string => typeof item === 'string')
    : [];
  const filterRecord =
    typeof attrs.filter === 'object' && attrs.filter !== null && !Array.isArray(attrs.filter)
      ? (attrs.filter as Record<string, unknown>)
      : null;
  const filter =
    filterRecord &&
    typeof filterRecord.propertyId === 'string' &&
    filterRecord.op === 'gte' &&
    typeof filterRecord.value === 'number'
      ? { propertyId: filterRecord.propertyId, op: 'gte' as const, value: filterRecord.value }
      : null;
  const layout =
    attrs.layout === 'list' || attrs.layout === 'gallery' ? attrs.layout : ('table' as const);
  return {
    version: 1,
    viewId: attrs.viewId,
    sourceDatabaseId: attrs.sourceDatabaseId,
    title: attrs.title,
    columnOrder,
    filter,
    hideTitle: attrs.hideTitle === true,
    collapsed: attrs.collapsed === true,
    layout,
    search: typeof attrs.search === 'string' ? attrs.search : undefined,
  };
}

function filterGroupPropertyIds(filterGroups: PolarisDadosFilterGroupSet | null | undefined): string[] {
  if (!filterGroups) return [];
  return filterGroups.groups.flatMap((group) =>
    group.rules
      .map((rule) => rule.propertyId)
      .filter((id) => id !== POLARIS_DADOS_ROW_TITLE_COLUMN),
  );
}

function collectReferencedColumnIds(config: {
  readonly columnOrder: readonly string[];
  readonly hiddenColumns?: readonly string[];
  readonly columnWidths?: Readonly<Record<string, number>>;
  readonly columnAlign?: Readonly<Record<string, PolarisDadosColumnAlign>>;
  readonly columnWrap?: Readonly<Record<string, PolarisDadosColumnWrap>>;
}): string[] {
  return [
    ...new Set([
      ...config.columnOrder,
      ...(config.hiddenColumns ?? []),
      ...Object.keys(config.columnWidths ?? {}),
      ...Object.keys(config.columnAlign ?? {}),
      ...Object.keys(config.columnWrap ?? {}),
    ]),
  ].filter((id) => id !== POLARIS_DADOS_ROW_TITLE_COLUMN);
}

function toLinkedViewInstance(page: PageMeta, data: PolarisDadosViewData): LinkedViewInstanceDependency {
  const filterPropertyId = data.filter?.propertyId ?? null;
  const referenced = [
    ...new Set([
      ...collectReferencedColumnIds(data),
      ...(filterPropertyId && filterPropertyId !== POLARIS_DADOS_ROW_TITLE_COLUMN ? [filterPropertyId] : []),
      ...filterGroupPropertyIds(data.filterGroups),
    ]),
  ];
  return {
    pageId: page.id,
    pageTitle: displayTitle(page),
    viewId: data.viewId,
    title: data.title,
    hideTitle: data.hideTitle === true,
    sourceDatabaseId: data.sourceDatabaseId,
    layout: data.layout ?? 'table',
    columnOrder: [...data.columnOrder],
    filterPropertyId,
    referencedPropertyIds: referenced,
  };
}

function walkDocNodes(doc: DocNode | undefined, visitor: (node: DocNode) => void): void {
  if (!doc) return;
  const stack: DocNode[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    visitor(node);
    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        stack.push(node.content[i]!);
      }
    }
  }
}

function resolvePropIdsByName(
  properties: readonly PropDef[],
  names: readonly string[],
): string[] {
  const byFoldedName = new Map(properties.map((prop) => [prop.name.trim().toLowerCase(), prop.id]));
  const ids: string[] = [];
  for (const name of names) {
    const id = byFoldedName.get(name.trim().toLowerCase());
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Builds a complete dependency map for a database across all pages, embeds, relations, and formulas. */
export function inspectDatabaseDependencies(
  state: WorkspaceState,
  databaseId: PageId,
  options: InspectDatabaseDependenciesOptions = {},
): DatabaseDependencyMap {
  const includeTrashed = options.includeTrashed === true;
  const dbPage = state.pages[databaseId];
  const exists = Boolean(dbPage);
  const trashed = dbPage ? isEffectivelyTrashed(state.pages, databaseId) : false;
  const databaseTitle = dbPage ? displayTitle(dbPage) : databaseId;
  const targetProperties = dbPage?.kind === 'database' && dbPage.database ? dbPage.database.properties : [];
  const rowCount = dbPage ? childrenOf(state.pages, databaseId, includeTrashed).length : 0;

  const linkedViews: LinkedViewInstanceDependency[] = [];
  const officialEmbeds: OfficialEmbedDependency[] = [];
  const incomingRelations: RelationPropertyDependency[] = [];
  const outgoingRelations: RelationPropertyDependency[] = [];
  const formulas: FormulaPropertyDependency[] = [];

  for (const page of Object.values(state.pages)) {
    if (!includeTrashed && isEffectivelyTrashed(state.pages, page.id)) continue;

    const doc = state.docs[page.id];
    walkDocNodes(doc, (node) => {
      if (node.type === POLARIS_DADOS_VIEW_NODE) {
        const data = extractLinkedViewAttrs(node);
        if (data && data.sourceDatabaseId === databaseId) {
          linkedViews.push(toLinkedViewInstance(page, data));
        }
        return;
      }
      if (
        node.type === 'pageLink' &&
        node.attrs?.embed === true &&
        node.attrs?.id === databaseId
      ) {
        officialEmbeds.push({
          pageId: page.id,
          pageTitle: displayTitle(page),
          targetId: databaseId,
          label: typeof node.attrs.label === 'string' ? node.attrs.label : databaseTitle,
          anchor: typeof node.attrs.anchor === 'string' && node.attrs.anchor ? node.attrs.anchor : null,
          alias: typeof node.attrs.alias === 'string' && node.attrs.alias ? node.attrs.alias : null,
        });
      }
    });

    if (page.kind === 'database' && page.database) {
      const dbTitle = displayTitle(page);
      const dbProps = page.database.properties;
      const relationsToTarget = new Set<string>();

      for (const prop of dbProps) {
        if (prop.type === 'relation' && prop.relation === databaseId) {
          relationsToTarget.add(prop.name.trim().toLowerCase());
          incomingRelations.push({
            databaseId: page.id,
            databaseTitle: dbTitle,
            propertyId: prop.id,
            propertyName: prop.name,
            targetDatabaseId: databaseId,
          });
        }
        if (page.id === databaseId && prop.type === 'relation' && prop.relation) {
          outgoingRelations.push({
            databaseId: page.id,
            databaseTitle: dbTitle,
            propertyId: prop.id,
            propertyName: prop.name,
            targetDatabaseId: prop.relation,
          });
        }
      }

      for (const prop of dbProps) {
        if (!isCalculatedProperty(prop) || !prop.formula) continue;
        const { propNames, rollupRefs } = extractFormulaReferences(prop.formula);
        if (page.id === databaseId) {
          formulas.push({
            scope: 'local',
            databaseId: page.id,
            databaseTitle: dbTitle,
            propertyId: prop.id,
            propertyName: prop.name,
            formula: prop.formula,
            referencedNames: propNames,
            rollupRelations: rollupRefs,
            resolvedPropertyIds: resolvePropIdsByName(targetProperties, propNames),
          });
        } else if (relationsToTarget.size > 0) {
          const matchingRollups = rollupRefs.filter((ref) =>
            relationsToTarget.has(ref.relationName.trim().toLowerCase()),
          );
          if (matchingRollups.length > 0) {
            const targetNames = matchingRollups
              .map((ref) => ref.targetPropertyName)
              .filter((name): name is string => Boolean(name));
            formulas.push({
              scope: 'cross-database',
              databaseId: page.id,
              databaseTitle: dbTitle,
              propertyId: prop.id,
              propertyName: prop.name,
              formula: prop.formula,
              referencedNames: targetNames,
              rollupRelations: matchingRollups,
              resolvedPropertyIds: resolvePropIdsByName(targetProperties, targetNames),
            });
          }
        }
      }
    }
  }

  linkedViews.sort((a, b) => a.pageTitle.localeCompare(b.pageTitle) || a.viewId.localeCompare(b.viewId));
  officialEmbeds.sort(
    (a, b) => a.pageTitle.localeCompare(b.pageTitle) || (a.anchor ?? '').localeCompare(b.anchor ?? ''),
  );
  incomingRelations.sort(
    (a, b) => a.databaseTitle.localeCompare(b.databaseTitle) || a.propertyName.localeCompare(b.propertyName),
  );
  outgoingRelations.sort((a, b) => a.propertyName.localeCompare(b.propertyName));
  formulas.sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.databaseTitle.localeCompare(b.databaseTitle) ||
      a.propertyName.localeCompare(b.propertyName),
  );

  const crossDbFormulaCount = formulas.filter((item) => item.scope === 'cross-database').length;
  const totalImpactCount =
    linkedViews.length + officialEmbeds.length + incomingRelations.length + crossDbFormulaCount;
  const hasExternalImpact = totalImpactCount > 0;
  const hasDependencies = hasExternalImpact || formulas.length > 0 || outgoingRelations.length > 0;

  return {
    databaseId,
    databaseTitle,
    exists,
    trashed,
    rowCount,
    propertyCount: targetProperties.length,
    linkedViews,
    officialEmbeds,
    incomingRelations,
    outgoingRelations,
    formulas,
    hasExternalImpact,
    hasDependencies,
    totalImpactCount,
  };
}

/** Inspects dependencies for a specific linked view (`polarisDadosView`) on a host page. */
export function inspectLinkedViewDependencies(
  state: WorkspaceState,
  pageId: PageId,
  viewId: string,
): LinkedViewDependencyInspection | null {
  const hostPage = state.pages[pageId];
  const doc = state.docs[pageId];
  if (!hostPage || !doc) return null;

  let currentData: PolarisDadosViewData | null = null;
  walkDocNodes(doc, (node) => {
    if (currentData || node.type !== POLARIS_DADOS_VIEW_NODE) return;
    const data = extractLinkedViewAttrs(node);
    if (data && data.viewId === viewId) currentData = data;
  });
  if (!currentData) return null;

  const found: PolarisDadosViewData = currentData;
  const sourceMap = inspectDatabaseDependencies(state, found.sourceDatabaseId);
  const currentView =
    sourceMap.linkedViews.find((item) => item.pageId === pageId && item.viewId === viewId) ??
    toLinkedViewInstance(hostPage, found);
  const siblingLinkedViews = sourceMap.linkedViews.filter(
    (item) => !(item.pageId === pageId && item.viewId === viewId),
  );

  const sourcePage = state.pages[found.sourceDatabaseId];
  const sourceProps =
    sourcePage?.kind === 'database' && sourcePage.database ? sourcePage.database.properties : [];
  const propsById = new Map(sourceProps.map((prop) => [prop.id, prop]));

  const groupFilterIds = filterGroupPropertyIds(found.filterGroups);
  const referencedProperties: ReferencedPropertyDetail[] = currentView.referencedPropertyIds.map(
    (propertyId) => {
      const prop = propsById.get(propertyId);
      const dependentFormulaNames = sourceMap.formulas
        .filter((formula) => formula.resolvedPropertyIds.includes(propertyId))
        .map((formula) =>
          formula.scope === 'cross-database'
            ? `${formula.databaseTitle}.${formula.propertyName}`
            : formula.propertyName,
        );
      return {
        propertyId,
        propertyName: prop?.name ?? null,
        type: prop?.type ?? null,
        missing: !prop,
        usedInColumnOrder: found.columnOrder.includes(propertyId),
        usedInFilter: found.filter?.propertyId === propertyId || groupFilterIds.includes(propertyId),
        dependentFormulaNames,
      };
    },
  );

  return {
    pageId,
    pageTitle: displayTitle(hostPage),
    viewId,
    currentView,
    siblingLinkedViews,
    officialEmbeds: sourceMap.officialEmbeds,
    sourceMap,
    referencedProperties,
  };
}

/** Validates whether a linked view can safely switch its source database without breaking schema or protection. */
export function inspectSourceChangeCompatibility(
  input: InspectSourceChangeInput,
): SourceChangeAssessment {
  const {
    state,
    viewConfig,
    currentSourceDatabaseId,
    targetSourceDatabaseId,
    hostPageId,
    protectedIds,
    unreadableIds,
  } = input;

  const currentSource = state.pages[currentSourceDatabaseId];
  const currentProps =
    currentSource?.kind === 'database' && currentSource.database ? currentSource.database.properties : [];
  const currentPropNames = new Map(currentProps.map((prop) => [prop.id, prop.name]));

  if (hostPageId) {
    const hostPage = state.pages[hostPageId];
    const hostBlocked =
      !hostPage ||
      isEffectivelyTrashed(state.pages, hostPageId) ||
      hostPage.encrypted ||
      Boolean(protectedIds?.has(hostPageId)) ||
      Boolean(unreadableIds?.has(hostPageId));
    if (hostBlocked) {
      return {
        allowed: false,
        compatible: false,
        sameSource: targetSourceDatabaseId === currentSourceDatabaseId,
        blocker: 'host-protected',
        targetDatabaseId: targetSourceDatabaseId,
        targetTitle: null,
        targetPropertyCount: 0,
        missingColumns: [],
        filterIssue: null,
        reasons: ['The host page is protected or read-only.'],
      };
    }
  }

  const target = state.pages[targetSourceDatabaseId];
  if (!target) {
    return {
      allowed: false,
      compatible: false,
      sameSource: false,
      blocker: 'target-missing',
      targetDatabaseId: targetSourceDatabaseId,
      targetTitle: null,
      targetPropertyCount: 0,
      missingColumns: [],
      filterIssue: null,
      reasons: ['The target database does not exist.'],
    };
  }

  const targetTitle = displayTitle(target);
  if (isEffectivelyTrashed(state.pages, targetSourceDatabaseId)) {
    return {
      allowed: false,
      compatible: false,
      sameSource: false,
      blocker: 'target-trashed',
      targetDatabaseId: targetSourceDatabaseId,
      targetTitle,
      targetPropertyCount: 0,
      missingColumns: [],
      filterIssue: null,
      reasons: [`Target “${targetTitle}” is in the trash.`],
    };
  }

  if (target.kind !== 'database') {
    return {
      allowed: false,
      compatible: false,
      sameSource: false,
      blocker: 'target-not-database',
      targetDatabaseId: targetSourceDatabaseId,
      targetTitle,
      targetPropertyCount: 0,
      missingColumns: [],
      filterIssue: null,
      reasons: [`Target “${targetTitle}” is not a database.`],
    };
  }

  const hasProtectedRow = childrenOf(state.pages, targetSourceDatabaseId, true).some(
    (row) => row.trashedAt === null && (row.encrypted || protectedIds?.has(row.id) || unreadableIds?.has(row.id)),
  );
  if (
    target.encrypted ||
    protectedIds?.has(targetSourceDatabaseId) ||
    unreadableIds?.has(targetSourceDatabaseId) ||
    hasProtectedRow
  ) {
    return {
      allowed: false,
      compatible: false,
      sameSource: targetSourceDatabaseId === currentSourceDatabaseId,
      blocker: 'target-protected',
      targetDatabaseId: targetSourceDatabaseId,
      targetTitle,
      targetPropertyCount: 0,
      missingColumns: [],
      filterIssue: null,
      reasons: [`Target database “${targetTitle}” is protected or read-only.`],
    };
  }

  if (!target.database) {
    return {
      allowed: false,
      compatible: false,
      sameSource: targetSourceDatabaseId === currentSourceDatabaseId,
      blocker: 'target-unsupported',
      targetDatabaseId: targetSourceDatabaseId,
      targetTitle,
      targetPropertyCount: 0,
      missingColumns: [],
      filterIssue: null,
      reasons: [`Target database “${targetTitle}” has no readable schema.`],
    };
  }

  const targetProps = target.database.properties;
  const targetPropsById = new Map(targetProps.map((prop) => [prop.id, prop]));
  const missingColumns = collectReferencedColumnIds(viewConfig)
    .filter((id) => !targetPropsById.has(id))
    .map((propertyId) => ({
      propertyId,
      propertyName: currentPropNames.get(propertyId) ?? null,
    }));

  let filterIssue: SourceChangeAssessment['filterIssue'] = null;
  if (viewConfig.filter) {
    const targetFilterProp = targetPropsById.get(viewConfig.filter.propertyId);
    if (!targetFilterProp) {
      filterIssue = {
        kind: 'missing-property',
        propertyId: viewConfig.filter.propertyId,
        propertyName: currentPropNames.get(viewConfig.filter.propertyId) ?? null,
      };
    } else if (targetFilterProp.type !== 'number') {
      filterIssue = {
        kind: 'not-numeric',
        propertyId: viewConfig.filter.propertyId,
        propertyName: targetFilterProp.name,
        actualType: targetFilterProp.type,
        operator: 'gte',
      };
    }
  }
  if (!filterIssue && viewConfig.filterGroups) {
    const numericOperators = new Set<PolarisDadosFilterOperator>(['gt', 'gte', 'lt', 'lte']);
    for (const group of viewConfig.filterGroups.groups) {
      for (const rule of group.rules) {
        if (rule.propertyId === POLARIS_DADOS_ROW_TITLE_COLUMN) {
          const supported = polarisDadosFilterOperatorsForType(POLARIS_DADOS_ROW_TITLE_COLUMN);
          if (!supported.includes(rule.op)) {
            filterIssue = {
              kind: 'incompatible-operator',
              propertyId: rule.propertyId,
              propertyName: null,
              actualType: POLARIS_DADOS_ROW_TITLE_COLUMN,
              operator: rule.op,
            };
            break;
          }
          continue;
        }
        const targetProp = targetPropsById.get(rule.propertyId);
        if (!targetProp) {
          filterIssue = {
            kind: 'missing-property',
            propertyId: rule.propertyId,
            propertyName: currentPropNames.get(rule.propertyId) ?? null,
          };
          break;
        }
        const supported = polarisDadosFilterOperatorsForType(targetProp.type);
        if (!supported.includes(rule.op)) {
          filterIssue =
            numericOperators.has(rule.op) &&
            targetProp.type !== 'number' &&
            targetProp.type !== 'duration' &&
            targetProp.type !== 'formula'
              ? {
                  kind: 'not-numeric',
                  propertyId: rule.propertyId,
                  propertyName: targetProp.name,
                  actualType: targetProp.type,
                  operator: rule.op,
                }
              : {
                  kind: 'incompatible-operator',
                  propertyId: rule.propertyId,
                  propertyName: targetProp.name,
                  actualType: targetProp.type,
                  operator: rule.op,
                };
          break;
        }
      }
      if (filterIssue) break;
    }
  }

  const reasons: string[] = [];
  if (missingColumns.length > 0) {
    const names = missingColumns.map((item) => item.propertyName ?? item.propertyId).join(', ');
    reasons.push(`Missing columns in “${targetTitle}”: ${names}.`);
  }
  if (filterIssue?.kind === 'missing-property') {
    reasons.push(
      `Missing filter property “${filterIssue.propertyName ?? filterIssue.propertyId}” in “${targetTitle}”.`,
    );
  } else if (filterIssue?.kind === 'not-numeric') {
    reasons.push(
      `Filter property “${filterIssue.propertyName ?? filterIssue.propertyId}” is ${filterIssue.actualType}, expected number${filterIssue.operator ? ` for operator “${filterIssue.operator}”` : ''}.`,
    );
  } else if (filterIssue?.kind === 'incompatible-operator') {
    reasons.push(
      `Filter operator “${filterIssue.operator ?? ''}” is incompatible with property “${filterIssue.propertyName ?? filterIssue.propertyId}” (${filterIssue.actualType ?? 'unknown'}).`,
    );
  }

  const compatible = missingColumns.length === 0 && filterIssue === null;
  const sameSource = targetSourceDatabaseId === currentSourceDatabaseId;
  return {
    allowed: compatible && !sameSource,
    compatible,
    sameSource,
    blocker: compatible ? null : 'incompatible-schema',
    targetDatabaseId: targetSourceDatabaseId,
    targetTitle,
    targetPropertyCount: targetProps.length,
    missingColumns,
    filterIssue,
    reasons,
  };
}

/** Inspects which linked views, source views, and formulas depend on a specific database property. */
export function inspectPropertyDeletionImpact(
  state: WorkspaceState,
  databaseId: PageId,
  propertyId: string,
): PropertyDependencyImpact {
  const map = inspectDatabaseDependencies(state, databaseId);
  const dbPage = state.pages[databaseId];
  const database = dbPage?.kind === 'database' ? dbPage.database : null;
  const prop = database?.properties.find((item) => item.id === propertyId) ?? null;

  const linkedViews = map.linkedViews.filter((view) =>
    view.referencedPropertyIds.includes(propertyId),
  );
  const formulas = map.formulas.filter((formula) =>
    formula.resolvedPropertyIds.includes(propertyId),
  );

  const sourceViews: Array<{
    readonly viewId: string;
    readonly viewName: string;
    readonly roles: readonly SourceViewPropertyRole[];
  }> = [];

  if (database) {
    for (const view of database.views) {
      const roles: SourceViewPropertyRole[] = [];
      if (view.filters.some((rule) => rule.prop === propertyId)) roles.push('filter');
      if (view.sorts.some((sort) => sort.prop === propertyId)) roles.push('sort');
      if (view.groupBy === propertyId) roles.push('groupBy');
      if (view.dateProp === propertyId) roles.push('dateProp');
      if (view.endProp === propertyId) roles.push('endProp');
      if (view.columns?.includes(propertyId)) roles.push('columns');
      if (view.widgets?.some((widget) => widget.prop === propertyId)) roles.push('widgets');
      if (roles.length > 0) {
        sourceViews.push({ viewId: view.id, viewName: view.name, roles });
      }
    }
  }

  const totalImpactCount = linkedViews.length + sourceViews.length + formulas.length;
  return {
    databaseId,
    propertyId,
    propertyName: prop?.name ?? null,
    linkedViews,
    sourceViews,
    formulas,
    hasDependencies: totalImpactCount > 0,
    totalImpactCount,
  };
}
