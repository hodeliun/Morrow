import type { Command } from './commands';
import { insertPropertyInDatabase, rowsOf, titleLabelMatchesProperty, withViewHiddenColumns } from './database';
import { displayTitle, isCalculatedProperty } from './model';
import type { DatabaseDef, PageId, PageMeta, PropDef, PropValue, RelationLimit, WorkspaceState } from './model';
import { linkTargetMatches, resolveLinkTarget } from './search';
import { isEffectivelyTrashed } from './tree';
import { readProperty, reservedPropertyName, writeProperty } from './vault/pageFile';

export interface InverseRelationStatus {
  readonly status: 'none' | 'valid' | 'broken';
  readonly targetDb?: PageMeta;
  readonly targetProp?: PropDef;
  readonly targetDbId?: string;
  readonly inversePropertyId?: string;
}

export type RelationPlanResult =
  | {
      readonly ok: true;
      readonly commands: Command[];
      readonly touchedCells: ReadonlyArray<{ readonly rowId: PageId; readonly propertyId: string }>;
      readonly createdProperty?: PropDef;
      readonly inverseProperty?: PropDef;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/** Normalize a relation property value into deduplicated (case-insensitive) non-empty target strings. */
export function relationTargets(value: PropValue): string[] {
  const rawList = Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

/** Resolve a relation target title to a live row within `targetDbId` (or any live page when untargeted). */
export function resolveRelationTargetRow(
  state: WorkspaceState,
  targetDbId: string | undefined,
  target: string,
): PageMeta | null {
  const needle = target.trim().toLowerCase();
  if (!needle) return null;
  if (targetDbId) {
    const db = state.pages[targetDbId];
    if (!db || db.kind !== 'database' || isEffectivelyTrashed(state.pages, db.id)) return null;
    return rowsOf(state, targetDbId).find((row) => displayTitle(row).trim().toLowerCase() === needle) ?? null;
  }
  const id = resolveLinkTarget(state, target);
  const page = id ? state.pages[id] : undefined;
  return page && !isEffectivelyTrashed(state.pages, page.id) ? page : null;
}

/** Check that a title survives Morrow's stored wikilink codec and resolves uniquely to the same row. */
export function relationTitleResolvesUniquelyToRow(
  state: WorkspaceState,
  targetDbId: string | undefined,
  title: string,
  rowId: PageId,
): boolean {
  const codecProperty: PropDef = {
    id: 'relation-title-check',
    name: 'Relation title check',
    type: 'relation',
    options: [],
  };
  const stored = writeProperty(codecProperty, title);
  const decoded = readProperty(codecProperty, stored, () => 'relation-title-check-option').value;
  const tokens = relationTargets(decoded);
  if (tokens.length !== 1) return false;
  if (resolveRelationTargetRow(state, targetDbId, tokens[0]!)?.id !== rowId) return false;

  const matches = targetDbId
    ? rowsOf(state, targetDbId).filter(
        (row) => displayTitle(row).trim().toLowerCase() === tokens[0]!.trim().toLowerCase(),
      )
    : linkTargetMatches(state, tokens[0]!);
  return matches.length === 1 && matches[0]?.id === rowId;
}

function rowsMatchingRelationTitle(state: WorkspaceState, databaseId: PageId, title: string): PageMeta[] {
  const needle = title.trim().toLowerCase();
  return needle
    ? rowsOf(state, databaseId).filter((row) => displayTitle(row).trim().toLowerCase() === needle)
    : [];
}

function resolveReciprocalTargetRow(
  state: WorkspaceState,
  databaseId: PageId,
  title: string,
): { row: PageMeta | null; ambiguous: boolean } {
  const matches = rowsMatchingRelationTitle(state, databaseId, title);
  return { row: matches.length === 1 ? matches[0]! : null, ambiguous: matches.length > 1 };
}

function reciprocalTitleAmbiguityReason(title: string, side: 'source' | 'target'): string {
  return `The reciprocal relation is ambiguous: “${title}” matches multiple live rows in the ${side} database.`;
}

function reciprocalPairAmbiguityReason(
  state: WorkspaceState,
  sourceDbId: PageId,
  targetDbId: PageId,
  sourceRow: PageMeta,
  targetRow: PageMeta,
): string | null {
  const sourceTitle = displayTitle(sourceRow);
  if (rowsMatchingRelationTitle(state, sourceDbId, sourceTitle).length > 1) {
    return reciprocalTitleAmbiguityReason(sourceTitle, 'source');
  }
  const targetTitle = displayTitle(targetRow);
  if (rowsMatchingRelationTitle(state, targetDbId, targetTitle).length > 1) {
    return reciprocalTitleAmbiguityReason(targetTitle, 'target');
  }
  return null;
}

/** Inspect whether a relation property has a valid reciprocal link on its target database. */
export function inspectInverseRelation(
  state: WorkspaceState,
  dbId: PageId,
  propId: string,
): InverseRelationStatus {
  const db = state.pages[dbId];
  const prop = db?.kind === 'database' ? db.database?.properties.find((item) => item.id === propId) : undefined;
  if (!prop || prop.type !== 'relation' || !prop.inversePropertyId) {
    return { status: 'none' };
  }
  const targetDb = prop.relation ? state.pages[prop.relation] : undefined;
  const targetProp =
    targetDb?.kind === 'database' && !isEffectivelyTrashed(state.pages, targetDb.id)
      ? targetDb.database?.properties.find((item) => item.id === prop.inversePropertyId)
      : undefined;
  if (
    targetDb &&
    targetProp &&
    targetProp.type === 'relation' &&
    targetProp.relation === dbId &&
    targetProp.inversePropertyId === propId &&
    (targetDb.id !== dbId || targetProp.id !== propId)
  ) {
    return { status: 'valid', targetDb, targetProp };
  }
  return {
    status: 'broken',
    targetDbId: prop.relation,
    inversePropertyId: prop.inversePropertyId,
  };
}

function isProtectedOrUnavailable(
  state: WorkspaceState,
  id: PageId,
  protectedIds: ReadonlySet<PageId>,
): boolean {
  const page = state.pages[id];
  if (!page || isEffectivelyTrashed(state.pages, id)) return true;
  return page.encrypted || protectedIds.has(id);
}

function validatePropNameForDatabase(database: DatabaseDef, name: string, extraTakenLower?: string): string | null {
  const clean = name.trim();
  if (!clean) return 'Property name cannot be empty.';
  if (
    reservedPropertyName(clean) ||
    titleLabelMatchesProperty(database, clean) ||
    database.properties.some((prop) => prop.name.trim().toLowerCase() === clean.toLowerCase()) ||
    (extraTakenLower && clean.toLowerCase() === extraTakenLower)
  ) {
    return `A property named “${clean}” already exists or uses a reserved name.`;
  }
  return null;
}

function stripInverseOnProp(prop: PropDef): PropDef {
  const { inversePropertyId: _old, ...rest } = prop;
  return rest;
}

function samePropValue(a: PropValue | undefined, b: PropValue | undefined): boolean {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (na === nb) return true;
  if (Array.isArray(na) && Array.isArray(nb)) {
    return na.length === nb.length && na.every((item, idx) => item === nb[idx]);
  }
  return false;
}

/** Plan atomic creation of a relation property, optionally with a reciprocal inverse property. */
export function planCreateRelationProperty(input: {
  state: WorkspaceState;
  dbId: PageId;
  property: PropDef;
  insertAt?: { anchorKey: string; position: 'before' | 'after'; activeViewId?: string };
  inverse?: {
    create: boolean;
    inversePropId: string;
    inverseName: string;
    inverseLimit?: RelationLimit;
  };
  protectedIds?: ReadonlySet<PageId>;
  now?: number;
}): RelationPlanResult {
  const { state, dbId, property, insertAt, inverse } = input;
  const protectedIds = input.protectedIds ?? new Set<PageId>();
  const now = input.now ?? Date.now();

  const sourceDb = state.pages[dbId];
  if (!sourceDb || sourceDb.kind !== 'database' || !sourceDb.database) {
    return { ok: false, reason: 'Source database does not exist.' };
  }
  if (isProtectedOrUnavailable(state, dbId, protectedIds)) {
    return { ok: false, reason: 'This database is protected or read-only.' };
  }
  const sourceNameErr = validatePropNameForDatabase(sourceDb.database, property.name);
  if (sourceNameErr) return { ok: false, reason: sourceNameErr };

  const cleanSourceProp: PropDef = {
    ...property,
    type: 'relation',
    options: [],
    ...(property.relation ? { relation: property.relation } : {}),
    ...(property.relationLimit === 'single' ? { relationLimit: 'single' as const } : {}),
  };
  delete cleanSourceProp.inversePropertyId;

  if (isCalculatedProperty(cleanSourceProp) && inverse?.create) {
    return { ok: false, reason: 'A calculated relation cannot have a manual inverse.' };
  }

  if (!inverse?.create) {
    const nextDb = insertAt
      ? insertPropertyInDatabase(
          sourceDb.database,
          insertAt.anchorKey,
          insertAt.position,
          cleanSourceProp,
          insertAt.activeViewId,
        )
      : { ...sourceDb.database, properties: [...sourceDb.database.properties, cleanSourceProp] };
    return {
      ok: true,
      commands: [{ type: 'database.set', id: dbId, database: nextDb, now }],
      touchedCells: [],
      createdProperty: cleanSourceProp,
    };
  }

  if (!cleanSourceProp.relation) {
    return { ok: false, reason: 'Select a target database to create an inverse relation.' };
  }
  const targetDb = state.pages[cleanSourceProp.relation];
  if (!targetDb || targetDb.kind !== 'database' || !targetDb.database) {
    return { ok: false, reason: 'Target database does not exist.' };
  }
  if (isProtectedOrUnavailable(state, targetDb.id, protectedIds)) {
    return { ok: false, reason: 'The target database is protected or read-only.' };
  }
  const cleanInverseName = inverse.inverseName.trim();
  const extraTaken = targetDb.id === dbId ? cleanSourceProp.name.trim().toLowerCase() : undefined;
  const targetNameErr = validatePropNameForDatabase(targetDb.database, cleanInverseName, extraTaken);
  if (targetNameErr) return { ok: false, reason: targetNameErr };
  if (targetDb.id === dbId && inverse.inversePropId === cleanSourceProp.id) {
    return { ok: false, reason: 'A relation property cannot be its own inverse.' };
  }

  const linkedSourceProp: PropDef = {
    ...cleanSourceProp,
    inversePropertyId: inverse.inversePropId,
  };
  const inverseProp: PropDef = {
    id: inverse.inversePropId,
    name: cleanInverseName,
    type: 'relation',
    options: [],
    relation: dbId,
    ...(inverse.inverseLimit === 'single' ? { relationLimit: 'single' as const } : {}),
    inversePropertyId: linkedSourceProp.id,
  };

  if (targetDb.id === dbId) {
    const withSource = insertAt
      ? insertPropertyInDatabase(
          sourceDb.database,
          insertAt.anchorKey,
          insertAt.position,
          linkedSourceProp,
          insertAt.activeViewId,
        )
      : { ...sourceDb.database, properties: [...sourceDb.database.properties, linkedSourceProp] };
    const nextDb: DatabaseDef = {
      ...withSource,
      properties: [...withSource.properties, inverseProp],
    };
    return {
      ok: true,
      commands: [{ type: 'database.set', id: dbId, database: nextDb, now }],
      touchedCells: [],
      createdProperty: linkedSourceProp,
      inverseProperty: inverseProp,
    };
  }

  const nextSourceDb = insertAt
    ? insertPropertyInDatabase(
        sourceDb.database,
        insertAt.anchorKey,
        insertAt.position,
        linkedSourceProp,
        insertAt.activeViewId,
      )
    : { ...sourceDb.database, properties: [...sourceDb.database.properties, linkedSourceProp] };
  const nextTargetDb: DatabaseDef = {
    ...targetDb.database,
    properties: [...targetDb.database.properties, inverseProp],
  };

  return {
    ok: true,
    commands: [
      { type: 'database.set', id: dbId, database: nextSourceDb, now },
      { type: 'database.set', id: targetDb.id, database: nextTargetDb, now },
    ],
    touchedCells: [],
    createdProperty: linkedSourceProp,
    inverseProperty: inverseProp,
  };
}

/** Plan enabling a reciprocal inverse link on an existing relation property (create or link existing). */
export function planEnableInverseRelation(input: {
  state: WorkspaceState;
  dbId: PageId;
  propId: string;
  mode: 'create' | 'link';
  inversePropId: string;
  inverseName?: string;
  inverseLimit?: RelationLimit;
  protectedIds?: ReadonlySet<PageId>;
  now?: number;
}): RelationPlanResult {
  const { state, dbId, propId, mode, inversePropId } = input;
  const protectedIds = input.protectedIds ?? new Set<PageId>();
  const now = input.now ?? Date.now();

  const sourceDb = state.pages[dbId];
  const sourceProp =
    sourceDb?.kind === 'database'
      ? sourceDb.database?.properties.find((item) => item.id === propId)
      : undefined;
  if (!sourceDb || sourceDb.kind !== 'database' || !sourceDb.database || !sourceProp || sourceProp.type !== 'relation') {
    return { ok: false, reason: 'Relation property not found.' };
  }
  if (isCalculatedProperty(sourceProp)) {
    return { ok: false, reason: 'A calculated relation cannot have a manual inverse.' };
  }
  if (!sourceProp.relation) {
    return { ok: false, reason: 'Select a target database before creating an inverse relation.' };
  }
  if (isProtectedOrUnavailable(state, dbId, protectedIds)) {
    return { ok: false, reason: 'This database is protected or read-only.' };
  }
  const targetDb = state.pages[sourceProp.relation];
  if (!targetDb || targetDb.kind !== 'database' || !targetDb.database) {
    return { ok: false, reason: 'Target database does not exist.' };
  }
  if (isProtectedOrUnavailable(state, targetDb.id, protectedIds)) {
    return { ok: false, reason: 'The target database is protected or read-only.' };
  }
  if (sourceProp.inversePropertyId) {
    return { ok: false, reason: 'This relation already has an inverse link. Unlink it first.' };
  }

  let nextTargetProp: PropDef;
  if (mode === 'create') {
    const cleanName = (input.inverseName ?? '').trim();
    const err = validatePropNameForDatabase(targetDb.database, cleanName);
    if (err) return { ok: false, reason: err };
    if (targetDb.id === dbId && inversePropId === propId) {
      return { ok: false, reason: 'A relation property cannot be linked to itself.' };
    }
    nextTargetProp = {
      id: inversePropId,
      name: cleanName,
      type: 'relation',
      options: [],
      relation: dbId,
      ...(input.inverseLimit === 'single' ? { relationLimit: 'single' as const } : {}),
      inversePropertyId: propId,
    };
  } else {
    const existingTarget = targetDb.database.properties.find((item) => item.id === inversePropId);
    if (!existingTarget || existingTarget.type !== 'relation') {
      return { ok: false, reason: 'Selected inverse property does not exist.' };
    }
    if (isCalculatedProperty(existingTarget)) {
      return { ok: false, reason: 'A calculated relation cannot be used as a manual inverse.' };
    }
    if (targetDb.id === dbId && existingTarget.id === propId) {
      return { ok: false, reason: 'A relation property cannot be linked to itself.' };
    }
    if (existingTarget.relation && existingTarget.relation !== dbId) {
      return { ok: false, reason: 'The selected inverse property targets a different database.' };
    }
    if (existingTarget.inversePropertyId && existingTarget.inversePropertyId !== propId) {
      return { ok: false, reason: 'The selected inverse property is already linked to another relation.' };
    }
    nextTargetProp = {
      ...existingTarget,
      relation: dbId,
      inversePropertyId: propId,
    };
  }

  const nextSourceProp: PropDef = {
    ...sourceProp,
    inversePropertyId: nextTargetProp.id,
  };

  // Collect all existing pairs across both sides and check cardinality limits.
  const sourceRows = rowsOf(state, dbId);
  const targetRows = rowsOf(state, targetDb.id);
  const sourceById = new Map(sourceRows.map((row) => [row.id, row]));
  const targetById = new Map(targetRows.map((row) => [row.id, row]));
  const sourceToTargets = new Map<PageId, Set<PageId>>();
  const targetToSources = new Map<PageId, Set<PageId>>();

  const addPair = (sId: PageId, tId: PageId) => {
    if (!sourceToTargets.has(sId)) sourceToTargets.set(sId, new Set());
    sourceToTargets.get(sId)!.add(tId);
    if (!targetToSources.has(tId)) targetToSources.set(tId, new Set());
    targetToSources.get(tId)!.add(sId);
  };

  for (const sRow of sourceRows) {
    for (const token of relationTargets(sRow.properties[sourceProp.id] ?? null)) {
      const resolution = resolveReciprocalTargetRow(state, targetDb.id, token);
      if (resolution.ambiguous) {
        return { ok: false, reason: reciprocalTitleAmbiguityReason(token, 'target') };
      }
      if (resolution.row) {
        const ambiguity = reciprocalPairAmbiguityReason(state, dbId, targetDb.id, sRow, resolution.row);
        if (ambiguity) return { ok: false, reason: ambiguity };
        addPair(sRow.id, resolution.row.id);
      }
    }
  }
  if (mode === 'link') {
    for (const tRow of targetRows) {
      for (const token of relationTargets(tRow.properties[nextTargetProp.id] ?? null)) {
        const resolution = resolveReciprocalTargetRow(state, dbId, token);
        if (resolution.ambiguous) {
          return { ok: false, reason: reciprocalTitleAmbiguityReason(token, 'source') };
        }
        if (resolution.row) {
          const ambiguity = reciprocalPairAmbiguityReason(state, dbId, targetDb.id, resolution.row, tRow);
          if (ambiguity) return { ok: false, reason: ambiguity };
          addPair(resolution.row.id, tRow.id);
        }
      }
    }
  }

  if (nextSourceProp.relationLimit === 'single') {
    for (const [sId, tSet] of sourceToTargets) {
      if (tSet.size > 1) {
        return {
          ok: false,
          reason: `Cardinality conflict: “${displayTitle(sourceById.get(sId)!)}” has ${tSet.size} links, but “${nextSourceProp.name}” allows only one.`,
        };
      }
    }
  }
  if (nextTargetProp.relationLimit === 'single') {
    for (const [tId, sSet] of targetToSources) {
      if (sSet.size > 1) {
        return {
          ok: false,
          reason: `Cardinality conflict: “${displayTitle(targetById.get(tId)!)}” would receive ${sSet.size} back-links, but “${nextTargetProp.name}” allows only one.`,
        };
      }
    }
  }

  const commands: Command[] = [];
  if (targetDb.id === dbId) {
    const props = sourceDb.database.properties.map((item) => {
      if (item.id === propId) return nextSourceProp;
      if (item.id === nextTargetProp.id) return nextTargetProp;
      return item;
    });
    if (mode === 'create') props.push(nextTargetProp);
    commands.push({
      type: 'database.set',
      id: dbId,
      database: { ...sourceDb.database, properties: props },
      now,
    });
  } else {
    commands.push({
      type: 'database.set',
      id: dbId,
      database: {
        ...sourceDb.database,
        properties: sourceDb.database.properties.map((item) => (item.id === propId ? nextSourceProp : item)),
      },
      now,
    });
    commands.push({
      type: 'database.set',
      id: targetDb.id,
      database: {
        ...targetDb.database,
        properties:
          mode === 'create'
            ? [...targetDb.database.properties, nextTargetProp]
            : targetDb.database.properties.map((item) =>
                item.id === nextTargetProp.id ? nextTargetProp : item,
              ),
      },
      now,
    });
  }

  const touchedCells: Array<{ rowId: PageId; propertyId: string }> = [];
  const rowPatches = new Map<PageId, Record<string, PropValue>>();

  const stageRowProp = (row: PageMeta, propertyId: string, titles: string[]) => {
    const nextVal: PropValue = titles.length ? titles : null;
    if (samePropValue(row.properties[propertyId], nextVal)) return;
    if (isProtectedOrUnavailable(state, row.id, protectedIds)) {
      throw new Error(`Row “${displayTitle(row)}” is protected or read-only.`);
    }
    const existing = rowPatches.get(row.id) ?? {};
    existing[propertyId] = nextVal;
    rowPatches.set(row.id, existing);
    touchedCells.push({ rowId: row.id, propertyId });
  };

  try {
    for (const sRow of sourceRows) {
      const existing = relationTargets(sRow.properties[sourceProp.id] ?? null);
      const pairedTitles = [...(sourceToTargets.get(sRow.id) ?? [])].map((tId) =>
        displayTitle(targetById.get(tId)!),
      );
      const merged = mergeTitles(existing, pairedTitles);
      if (nextSourceProp.relationLimit === 'single' && merged.length > 1) {
        return {
          ok: false,
          reason: `Cardinality conflict: “${displayTitle(sRow)}” has ${merged.length} stored links, including unresolved targets, but “${nextSourceProp.name}” allows only one.`,
        };
      }
      stageRowProp(sRow, sourceProp.id, merged);
    }
    for (const tRow of targetRows) {
      const existing = mode === 'link' ? relationTargets(tRow.properties[nextTargetProp.id] ?? null) : [];
      const pairedTitles = [...(targetToSources.get(tRow.id) ?? [])].map((sId) =>
        displayTitle(sourceById.get(sId)!),
      );
      const merged = mergeTitles(existing, pairedTitles);
      if (nextTargetProp.relationLimit === 'single' && merged.length > 1) {
        return {
          ok: false,
          reason: `Cardinality conflict: “${displayTitle(tRow)}” has ${merged.length} stored links, including unresolved targets, but “${nextTargetProp.name}” allows only one.`,
        };
      }
      stageRowProp(tRow, nextTargetProp.id, merged);
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  for (const [rowId, values] of rowPatches) {
    commands.push({ type: 'page.setProperties', id: rowId, values, now });
  }

  return {
    ok: true,
    commands,
    touchedCells,
    createdProperty: nextSourceProp,
    inverseProperty: nextTargetProp,
  };
}

/** Plan atomic unlinking of a reciprocal inverse relation without deleting data or columns. */
export function planUnlinkInverseRelation(input: {
  state: WorkspaceState;
  dbId: PageId;
  propId: string;
  protectedIds?: ReadonlySet<PageId>;
  now?: number;
}): RelationPlanResult {
  const { state, dbId, propId } = input;
  const protectedIds = input.protectedIds ?? new Set<PageId>();
  const now = input.now ?? Date.now();

  const sourceDb = state.pages[dbId];
  const sourceProp =
    sourceDb?.kind === 'database'
      ? sourceDb.database?.properties.find((item) => item.id === propId)
      : undefined;
  if (!sourceDb || sourceDb.kind !== 'database' || !sourceDb.database || !sourceProp) {
    return { ok: false, reason: 'Relation property not found.' };
  }
  if (!sourceProp.inversePropertyId) {
    return { ok: true, commands: [], touchedCells: [] };
  }
  if (isProtectedOrUnavailable(state, dbId, protectedIds)) {
    return { ok: false, reason: 'This database is protected or read-only.' };
  }

  const targetDb = sourceProp.relation ? state.pages[sourceProp.relation] : undefined;
  const targetProp =
    targetDb?.kind === 'database' && !isEffectivelyTrashed(state.pages, targetDb.id)
      ? targetDb.database?.properties.find(
          (item) => item.id === sourceProp.inversePropertyId && item.inversePropertyId === propId,
        )
      : undefined;

  if (targetDb && targetProp && isProtectedOrUnavailable(state, targetDb.id, protectedIds)) {
    return { ok: false, reason: 'The target database is protected or read-only.' };
  }

  const commands: Command[] = [];
  if (targetDb && targetDb.id === dbId && targetProp) {
    commands.push({
      type: 'database.set',
      id: dbId,
      database: {
        ...sourceDb.database,
        properties: sourceDb.database.properties.map((item) =>
          item.id === propId || item.id === targetProp.id ? stripInverseOnProp(item) : item,
        ),
      },
      now,
    });
  } else {
    commands.push({
      type: 'database.set',
      id: dbId,
      database: {
        ...sourceDb.database,
        properties: sourceDb.database.properties.map((item) =>
          item.id === propId ? stripInverseOnProp(item) : item,
        ),
      },
      now,
    });
    if (targetDb?.database && targetProp) {
      commands.push({
        type: 'database.set',
        id: targetDb.id,
        database: {
          ...targetDb.database,
          properties: targetDb.database.properties.map((item) =>
            item.id === targetProp.id ? stripInverseOnProp(item) : item,
          ),
        },
        now,
      });
    }
  }

  return { ok: true, commands, touchedCells: [] };
}

/** Plan updating relation target database and/or cardinality, keeping reciprocal consistency. */
export function planUpdateRelationSettings(input: {
  state: WorkspaceState;
  dbId: PageId;
  propId: string;
  nextRelation?: string | undefined;
  nextLimit?: RelationLimit;
  protectedIds?: ReadonlySet<PageId>;
  now?: number;
}): RelationPlanResult {
  const { state, dbId, propId } = input;
  const protectedIds = input.protectedIds ?? new Set<PageId>();
  const now = input.now ?? Date.now();

  const sourceDb = state.pages[dbId];
  const sourceProp =
    sourceDb?.kind === 'database'
      ? sourceDb.database?.properties.find((item) => item.id === propId)
      : undefined;
  if (!sourceDb || sourceDb.kind !== 'database' || !sourceDb.database || !sourceProp || sourceProp.type !== 'relation') {
    return { ok: false, reason: 'Relation property not found.' };
  }
  if (isProtectedOrUnavailable(state, dbId, protectedIds)) {
    return { ok: false, reason: 'This database is protected or read-only.' };
  }

  const nextRelation = Object.hasOwn(input, 'nextRelation')
    ? input.nextRelation || undefined
    : sourceProp.relation;
  const nextLimit: RelationLimit = Object.hasOwn(input, 'nextLimit')
    ? (input.nextLimit ?? 'multiple')
    : (sourceProp.relationLimit ?? 'multiple');

  const targetChanged = nextRelation !== sourceProp.relation;
  const commands: Command[] = [];
  const touchedCells: Array<{ rowId: PageId; propertyId: string }> = [];

  let updatedSourceProp: PropDef = {
    ...sourceProp,
    ...(nextRelation ? { relation: nextRelation } : {}),
    ...(nextLimit === 'single' ? { relationLimit: 'single' as const } : {}),
  };
  if (nextLimit === 'single' && (updatedSourceProp.defaultRelationRowIds?.length ?? 0) > 1) {
    updatedSourceProp = {
      ...updatedSourceProp,
      defaultRelationRowIds: updatedSourceProp.defaultRelationRowIds!.slice(0, 1),
    };
  }
  if (!nextRelation) delete updatedSourceProp.relation;
  if (nextLimit !== 'single') delete updatedSourceProp.relationLimit;

  let nextSourceDatabase: DatabaseDef = {
    ...sourceDb.database,
    properties: sourceDb.database.properties.map((item) => (item.id === propId ? updatedSourceProp : item)),
  };

  if (targetChanged && sourceProp.inversePropertyId) {
    const oldTargetDb = sourceProp.relation ? state.pages[sourceProp.relation] : undefined;
    const oldTargetProp =
      oldTargetDb?.kind === 'database' && !isEffectivelyTrashed(state.pages, oldTargetDb.id)
        ? oldTargetDb.database?.properties.find(
            (item) => item.id === sourceProp.inversePropertyId && item.inversePropertyId === propId,
          )
        : undefined;
    if (oldTargetDb && oldTargetProp && isProtectedOrUnavailable(state, oldTargetDb.id, protectedIds)) {
      return { ok: false, reason: 'The linked inverse database is protected or read-only.' };
    }
    updatedSourceProp = stripInverseOnProp(updatedSourceProp);
    nextSourceDatabase = {
      ...sourceDb.database,
      properties: sourceDb.database.properties.map((item) =>
        item.id === propId ? updatedSourceProp : item,
      ),
    };

    if (oldTargetDb && oldTargetProp && oldTargetDb.id === dbId) {
      nextSourceDatabase = {
        ...sourceDb.database,
        properties: sourceDb.database.properties.map((item) => {
          if (item.id === propId) return updatedSourceProp;
          if (item.id === oldTargetProp.id) return stripInverseOnProp(item);
          return item;
        }),
      };
      commands.push({
        type: 'database.set',
        id: dbId,
        database: nextSourceDatabase,
        now,
      });
    } else {
      commands.push({
        type: 'database.set',
        id: dbId,
        database: nextSourceDatabase,
        now,
      });
      if (oldTargetDb?.database && oldTargetProp) {
        commands.push({
          type: 'database.set',
          id: oldTargetDb.id,
          database: {
            ...oldTargetDb.database,
            properties: oldTargetDb.database.properties.map((item) =>
              item.id === oldTargetProp.id ? stripInverseOnProp(item) : item,
            ),
          },
          now,
        });
      }
    }
  } else {
    commands.push({ type: 'database.set', id: dbId, database: nextSourceDatabase, now });
  }

  if (nextLimit === 'single' && sourceProp.relationLimit !== 'single') {
    const trimUpdates: Array<{ rowId: PageId; propId: string; value: PropValue }> = [];
    for (const row of rowsOf(state, dbId)) {
      const targets = relationTargets(row.properties[propId] ?? null);
      if (targets.length > 1) {
        trimUpdates.push({ rowId: row.id, propId, value: [targets[0]!] });
      }
    }
    if (trimUpdates.length > 0) {
      const nextState: WorkspaceState = {
        ...state,
        pages: {
          ...state.pages,
          [dbId]: {
            ...sourceDb,
            database: nextSourceDatabase,
          },
        },
      };
      const trimPlan = planRelationBatchUpdate(nextState, trimUpdates, { protectedIds, now });
      if (!trimPlan.ok) return trimPlan;
      commands.push(...trimPlan.commands);
      touchedCells.push(...trimPlan.touchedCells);
    }
  }

  return { ok: true, commands, touchedCells };
}

/** Plan deleting a property and cleaning up any reciprocal inverse link on the partner database. */
export function planDeletePropertyWithCleanup(input: {
  state: WorkspaceState;
  dbId: PageId;
  propId: string;
  protectedIds?: ReadonlySet<PageId>;
  now?: number;
}): RelationPlanResult {
  const { state, dbId, propId } = input;
  const protectedIds = input.protectedIds ?? new Set<PageId>();
  const now = input.now ?? Date.now();

  const sourceDb = state.pages[dbId];
  if (!sourceDb || sourceDb.kind !== 'database' || !sourceDb.database) {
    return { ok: false, reason: 'Database not found.' };
  }
  if (isProtectedOrUnavailable(state, dbId, protectedIds)) {
    return { ok: false, reason: 'This database is protected or read-only.' };
  }
  const prop = sourceDb.database.properties.find((item) => item.id === propId);
  if (!prop) return { ok: false, reason: 'Property not found.' };

  const removePropFromDb = (database: DatabaseDef, extraPropUnlinkId?: string): DatabaseDef => {
    const { displayPropertyId: currentDisplay, ...rest } = database;
    const properties = database.properties
      .filter((item) => item.id !== propId)
      .map((item) => (extraPropUnlinkId && item.id === extraPropUnlinkId ? stripInverseOnProp(item) : item));
    const views = database.views.map((item) => {
      const view = {
        ...item,
        filters: item.filters.filter((rule) => rule.prop !== propId),
        sorts: item.sorts.filter((sort) => sort.prop !== propId),
        hidden: item.hidden.filter((id) => id !== propId),
        columns: item.columns?.filter((id) => id !== propId),
        order: item.order?.filter((id) => id !== propId),
        ...(item.frozenThrough === propId ? { frozenThrough: undefined, frozen: undefined } : {}),
        groupBy: item.groupBy === propId ? null : item.groupBy,
        dateProp: item.dateProp === propId ? null : item.dateProp,
        endProp: item.endProp === propId ? null : item.endProp,
      };
      return withViewHiddenColumns(view, view.hidden, properties);
    });
    return {
      ...rest,
      ...(currentDisplay && currentDisplay !== propId ? { displayPropertyId: currentDisplay } : {}),
      properties,
      views,
    };
  };

  if (prop.type === 'relation' && prop.inversePropertyId && prop.relation) {
    const targetDb = state.pages[prop.relation];
    const targetProp =
      targetDb?.kind === 'database' && !isEffectivelyTrashed(state.pages, targetDb.id)
        ? targetDb.database?.properties.find(
            (item) => item.id === prop.inversePropertyId && item.inversePropertyId === propId,
          )
        : undefined;
    if (targetDb && targetProp) {
      if (targetDb.id !== dbId && isProtectedOrUnavailable(state, targetDb.id, protectedIds)) {
        return { ok: false, reason: 'The linked inverse database is protected or read-only.' };
      }
      if (targetDb.id === dbId) {
        return {
          ok: true,
          commands: [{ type: 'database.set', id: dbId, database: removePropFromDb(sourceDb.database, targetProp.id), now }],
          touchedCells: [],
        };
      }
      if (!isProtectedOrUnavailable(state, targetDb.id, protectedIds) && targetDb.database) {
        return {
          ok: true,
          commands: [
            { type: 'database.set', id: dbId, database: removePropFromDb(sourceDb.database), now },
            {
              type: 'database.set',
              id: targetDb.id,
              database: {
                ...targetDb.database,
                properties: targetDb.database.properties.map((item) =>
                  item.id === targetProp.id ? stripInverseOnProp(item) : item,
                ),
              },
              now,
            },
          ],
          touchedCells: [],
        };
      }
    }
  }

  return {
    ok: true,
    commands: [{ type: 'database.set', id: dbId, database: removePropFromDb(sourceDb.database), now }],
    touchedCells: [],
  };
}

/**
 * Plan atomic cell updates, synchronizing reciprocal inverse relations and enforcing
 * single/multiple cardinality and #357 protection across both sides.
 */
export function planRelationBatchUpdate(
  state: WorkspaceState,
  updates: ReadonlyArray<{ readonly rowId: PageId; readonly propId: string; readonly value: PropValue }>,
  options: { readonly protectedIds?: ReadonlySet<PageId>; readonly now?: number } = {},
): RelationPlanResult {
  if (updates.length === 0) return { ok: true, commands: [], touchedCells: [] };
  const protectedIds = options.protectedIds ?? new Set<PageId>();
  const now = options.now ?? Date.now();

  const workingProps = new Map<PageId, Record<string, PropValue>>();
  const touchedKeys = new Set<string>();

  const getProps = (row: PageMeta): Record<string, PropValue> => {
    let entry = workingProps.get(row.id);
    if (!entry) {
      entry = { ...row.properties };
      workingProps.set(row.id, entry);
    }
    return entry;
  };

  const setCell = (row: PageMeta, propId: string, nextValue: PropValue) => {
    if (isProtectedOrUnavailable(state, row.id, protectedIds)) {
      throw new Error(`Page “${displayTitle(row)}” is protected or read-only.`);
    }
    const props = getProps(row);
    if (nextValue === null || (Array.isArray(nextValue) && nextValue.length === 0)) {
      delete props[propId];
    } else {
      props[propId] = nextValue;
    }
    touchedKeys.add(`${row.id}\0${propId}`);
  };

  try {
    for (const update of updates) {
      const row = state.pages[update.rowId];
      if (!row || isEffectivelyTrashed(state.pages, row.id)) {
        return { ok: false, reason: 'That row no longer exists.' };
      }
      const parentDb = row.parentId ? state.pages[row.parentId] : undefined;
      if (!parentDb || parentDb.kind !== 'database' || !parentDb.database) {
        return { ok: false, reason: 'The row no longer belongs to a database.' };
      }
      if (isProtectedOrUnavailable(state, parentDb.id, protectedIds)) {
        return { ok: false, reason: 'The source database is protected or read-only.' };
      }
      const prop =
        parentDb?.kind === 'database'
          ? parentDb.database?.properties.find((candidate) => candidate.id === update.propId)
          : undefined;

      if (!prop || prop.type !== 'relation') {
        setCell(row, update.propId, update.value);
        continue;
      }

      if (isCalculatedProperty(prop)) {
        return { ok: false, reason: `${prop.name} is calculated and cannot be edited.` };
      }
      const inverse = inspectInverseRelation(state, parentDb.id, prop.id);
      if (
        inverse.status === 'valid' &&
        inverse.targetProp &&
        isCalculatedProperty(inverse.targetProp)
      ) {
        return { ok: false, reason: 'The inverse relation is calculated and cannot receive manual values.' };
      }

      const currentProps = getProps(row);
      const oldTargets = relationTargets(currentProps[prop.id] ?? null);
      let nextTargets = relationTargets(update.value);
      if (prop.relationLimit === 'single' && nextTargets.length > 1) {
        nextTargets = [nextTargets[nextTargets.length - 1]!];
      }
      const normalizedNext: PropValue = nextTargets.length ? nextTargets : null;

      setCell(row, prop.id, normalizedNext);

      const targetDb = prop.relation ? state.pages[prop.relation] : undefined;
      if (targetDb && isProtectedOrUnavailable(state, targetDb.id, protectedIds)) {
        return { ok: false, reason: 'The target database is protected or read-only.' };
      }
      if (inverse.status !== 'valid' || !inverse.targetDb || !inverse.targetProp) {
        continue;
      }

      if (isProtectedOrUnavailable(state, inverse.targetDb.id, protectedIds)) {
        return { ok: false, reason: 'The inverse database is protected or read-only.' };
      }
      const inverseDb = inverse.targetDb;
      const inverseProp = inverse.targetProp;
      const rowTitle = displayTitle(row);

      const oldTargetRows: PageMeta[] = [];
      for (const title of oldTargets) {
        const resolution = resolveReciprocalTargetRow(state, inverseDb.id, title);
        if (resolution.ambiguous) {
          return { ok: false, reason: reciprocalTitleAmbiguityReason(title, 'target') };
        }
        if (resolution.row) oldTargetRows.push(resolution.row);
      }
      const newTargetRows: PageMeta[] = [];
      for (const title of nextTargets) {
        const resolution = resolveReciprocalTargetRow(state, inverseDb.id, title);
        if (resolution.ambiguous) {
          return { ok: false, reason: reciprocalTitleAmbiguityReason(title, 'target') };
        }
        if (resolution.row) newTargetRows.push(resolution.row);
      }

      const oldIds = new Set(oldTargetRows.map((item) => item.id));
      const newIds = new Set(newTargetRows.map((item) => item.id));
      for (const targetRow of oldTargetRows) {
        if (newIds.has(targetRow.id)) continue;
        const ambiguity = reciprocalPairAmbiguityReason(state, parentDb.id, inverseDb.id, row, targetRow);
        if (ambiguity) return { ok: false, reason: ambiguity };
      }
      for (const targetRow of newTargetRows) {
        if (oldIds.has(targetRow.id)) continue;
        const ambiguity = reciprocalPairAmbiguityReason(state, parentDb.id, inverseDb.id, row, targetRow);
        if (ambiguity) return { ok: false, reason: ambiguity };
      }

      for (const removedRow of oldTargetRows) {
        if (newIds.has(removedRow.id)) continue;
        const removedProps = getProps(removedRow);
        const existingBack = relationTargets(removedProps[inverseProp.id] ?? null);
        const nextBack = existingBack.filter((title) => title.toLowerCase() !== rowTitle.toLowerCase());
        setCell(removedRow, inverseProp.id, nextBack.length ? nextBack : null);
      }

      for (const addedRow of newTargetRows) {
        if (oldIds.has(addedRow.id)) continue;
        const addedProps = getProps(addedRow);
        const existingBack = relationTargets(addedProps[inverseProp.id] ?? null);

        if (inverseProp.relationLimit === 'single') {
          const addedTitle = displayTitle(addedRow);
          for (const prevSourceTitle of existingBack) {
            const resolution = resolveReciprocalTargetRow(state, parentDb.id, prevSourceTitle);
            if (resolution.ambiguous) {
              return { ok: false, reason: reciprocalTitleAmbiguityReason(prevSourceTitle, 'source') };
            }
            const prevSourceRow = resolution.row;
            if (!prevSourceRow || prevSourceRow.id === row.id) continue;
            const ambiguity = reciprocalPairAmbiguityReason(
              state,
              parentDb.id,
              inverseDb.id,
              prevSourceRow,
              addedRow,
            );
            if (ambiguity) return { ok: false, reason: ambiguity };
            const prevSourceProps = getProps(prevSourceRow);
            const prevSourceLinks = relationTargets(prevSourceProps[prop.id] ?? null);
            const cleanedSourceLinks = prevSourceLinks.filter(
              (title) => title.toLowerCase() !== addedTitle.toLowerCase(),
            );
            setCell(prevSourceRow, prop.id, cleanedSourceLinks.length ? cleanedSourceLinks : null);
          }
          setCell(addedRow, inverseProp.id, [rowTitle]);
        } else {
          const nextBack = mergeTitles(existingBack, [rowTitle]);
          setCell(addedRow, inverseProp.id, nextBack.length ? nextBack : null);
        }
      }
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const commands: Command[] = [];
  const touchedCells: Array<{ rowId: PageId; propertyId: string }> = [];

  for (const [rowId, nextProps] of workingProps) {
    const original = state.pages[rowId];
    if (!original) continue;
    const delta: Record<string, PropValue> = {};
    let hasChange = false;
    for (const key of touchedKeys) {
      const [kRowId, propId] = key.split('\0') as [PageId, string];
      if (kRowId !== rowId) continue;
      const beforeVal = Object.hasOwn(original.properties, propId) ? original.properties[propId]! : null;
      const afterVal = Object.hasOwn(nextProps, propId) ? nextProps[propId]! : null;
      if (samePropValue(beforeVal, afterVal)) continue;
      delta[propId] = afterVal;
      hasChange = true;
      touchedCells.push({ rowId, propertyId: propId });
    }
    if (hasChange) {
      commands.push({ type: 'page.setProperties', id: rowId, values: delta, now });
    }
  }

  return { ok: true, commands, touchedCells };
}

function mergeTitles(existing: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(existing.map((item) => item.toLowerCase()));
  const merged = [...existing];
  for (const item of additions) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}
