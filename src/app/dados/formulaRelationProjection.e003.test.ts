import { describe, expect, it } from 'vitest';
import { formulaResult } from '../../core/database';
import { newPageMeta } from '../../core/model';
import type { DatabaseDef, FormulaReferenceBinding, PageMeta, WorkspaceState } from '../../core/model';
import type { WorkspaceSession } from '../../storage/session';
import type { DataApiRow } from '../plugins/dataApi';
import {
  createFormulaEvaluationScope,
  evaluateCell,
  formulaDatabaseSnapshotSignature,
  formulaDatabaseTitleCandidatesSignature,
} from './formulas';
import { readFormulaDatabaseSnapshot } from './builtinDados';
import { createFormulaRelationProjectionContext } from './formulaRelationProjection';
import type { FormulaProjectionDatabaseSnapshot } from './formulaRelationProjection';

const databaseId = 'projects-db';

function makeDatabase(): PageMeta {
  return newPageMeta({
    id: databaseId,
    parentId: null,
    kind: 'database',
    title: 'Projects',
    database: {
      properties: [
        { id: 'budget-one', name: 'Budget', type: 'number', options: [] },
        { id: 'budget-two', name: ' Budget ', type: 'number', options: [] },
      ],
      views: [],
    } satisfies DatabaseDef,
  });
}

function makeRow(id = 'project-row', extra: Partial<PageMeta> = {}): PageMeta {
  return newPageMeta({
    id,
    parentId: databaseId,
    title: 'Project Alpha',
    properties: { 'budget-one': 100 },
    ...extra,
  });
}

function stateWith(...pages: PageMeta[]): WorkspaceState {
  return { pages: Object.fromEntries(pages.map((page) => [page.id, page])), docs: {} };
}

function fakeSession(state: WorkspaceState): WorkspaceSession {
  return {
    isClosed: false,
    getState: () => state,
    protectedReasons: new Map(),
    unreadable: new Set(),
  } as unknown as WorkspaceSession;
}

describe('first-party related database snapshots (#421)', () => {
  it('selects by database ID with duplicate schema names, while rejecting protected and trashed targets', () => {
    const database = makeDatabase();
    const row = makeRow();
    const session = fakeSession(stateWith(database, row));

    expect(readFormulaDatabaseSnapshot(session, databaseId)).toMatchObject({
      status: 'ready',
      snapshot: {
        databaseId,
        schema: { properties: [{ id: 'budget-one' }, { id: 'budget-two' }] },
        rows: [{ id: row.id, title: 'Project Alpha', properties: { 'budget-one': 100 } }],
      },
    });

    session.protectedReasons.set(databaseId, 'Protected schema');
    expect(readFormulaDatabaseSnapshot(session, databaseId)).toMatchObject({
      status: 'unavailable',
      message: 'Protected schema',
    });
    session.protectedReasons.delete(databaseId);

    session.protectedReasons.set(row.id, 'Protected row');
    expect(readFormulaDatabaseSnapshot(session, databaseId)).toMatchObject({
      status: 'unavailable',
      message: 'Protected row',
    });
    session.protectedReasons.delete(row.id);

    session.unreadable.add(row.id);
    expect(readFormulaDatabaseSnapshot(session, databaseId)).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('protected'),
    });
    session.unreadable.clear();

    const trashedDatabase = makeDatabase();
    const trashedRow = makeRow('trashed-row', { trashedAt: 1 });
    expect(
      readFormulaDatabaseSnapshot(fakeSession(stateWith(trashedDatabase, trashedRow)), databaseId),
    ).toMatchObject({
      status: 'ready',
      snapshot: { rows: [] },
    });

    const trashedParent = makeDatabase();
    trashedParent.trashedAt = 1;
    expect(
      readFormulaDatabaseSnapshot(fakeSession(stateWith(trashedParent, makeRow())), databaseId),
    ).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('trash'),
    });
  });

  it('caps related target scans before expanding a large snapshot', () => {
    const rows = Array.from({ length: 2001 }, (_, index) => makeRow(`project-${index}`));
    const result = readFormulaDatabaseSnapshot(fakeSession(stateWith(makeDatabase(), ...rows)), databaseId);
    expect(result).toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('2000-row formula scan limit'),
    });
  });
});

describe('bound related property names (#421)', () => {
  it('keeps a simple relation access as its stored title list', () => {
    const source = 'thisRow.Project';
    const relation = {
      id: 'project-link',
      name: 'Project',
      type: 'relation' as const,
      relation: 'projects-db',
      relationLimit: 'single' as const,
      options: [],
    };
    const formula = { id: 'project-value', name: 'Project value', type: 'formula' as const, formula: source, options: [] };
    const sourceDatabase: DatabaseDef = {
      properties: [relation, formula],
      views: [],
      legacyFormulaDialect: 'polaris-dados-v1',
    };
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { 'project-link': ['Client A'] },
    });
    const context = createFormulaRelationProjectionContext({
      source,
      bindings: [],
      currentPage: page,
      currentDatabase: sourceDatabase,
      currentSnapshot: { databaseId: 'source-db', schema: sourceDatabase, rows: [] },
      databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
      snapshotFor: () => {
        throw new Error('A simple relation access must not scan the target table.');
      },
      readFormulaCell: () => null,
    });

    expect(formulaResult(page, formula, sourceDatabase, () => context)).toEqual({
      value: ['Client A'],
      error: null,
    });
  });

  it('projects multiple unbound relations in the order stored on the source row', () => {
    const source = 'thisRow.Project.Balance';
    const relation = {
      id: 'project-link',
      name: 'Project',
      type: 'relation' as const,
      relation: 'projects-db',
      relationLimit: 'multiple' as const,
      options: [],
    };
    const formula = { id: 'balances', name: 'Balances', type: 'formula' as const, formula: source, options: [] };
    const sourceDatabase: DatabaseDef = {
      properties: [relation, formula],
      views: [],
      legacyFormulaDialect: 'polaris-dados-v1',
    };
    const targetDatabase: DatabaseDef = {
      properties: [{ id: 'balance', name: 'Balance', type: 'number', options: [] }],
      views: [],
    };
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { 'project-link': ['Client B', 'Client A'] },
    });
    const targetSnapshot = {
      databaseId: 'projects-db',
      schema: targetDatabase,
      rows: [
        { id: 'client-a', title: 'Client A', properties: { balance: 3 } },
        { id: 'client-b', title: 'Client B', properties: { balance: 7 } },
      ],
    };
    const context = createFormulaRelationProjectionContext({
      source,
      bindings: [],
      currentPage: page,
      currentDatabase: sourceDatabase,
      currentSnapshot: { databaseId: 'source-db', schema: sourceDatabase, rows: [] },
      databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
      snapshotFor: () => targetSnapshot,
      readFormulaCell: (_snapshot, row, property) =>
        (row.properties[property.id] as number | null | undefined) ?? null,
    });

    expect(formulaResult(page, formula, sourceDatabase, () => context)).toEqual({
      value: [7, 3],
      error: null,
    });
  });

  it('keeps a bound property ID authoritative after its column is renamed to Name', () => {
    const source = 'Projects.Balance.Sum()';
    const bindings: FormulaReferenceBinding[] = [
      { start: 0, end: 8, source: 'Projects', kind: 'database', databaseId: 'projects-db' },
      {
        start: 9,
        end: 16,
        source: 'Balance',
        kind: 'property',
        databaseId: 'projects-db',
        propertyId: 'project-balance',
      },
    ];
    const formula = {
      id: 'stable-total',
      name: 'Stable total',
      type: 'formula' as const,
      formula: source,
      formulaResultType: 'number' as const,
      formulaBindings: bindings,
      options: [],
    };
    const sourceDatabase: DatabaseDef = { properties: [formula], views: [], legacyFormulaDialect: 'polaris-dados-v1' };
    const targetDatabase: DatabaseDef = {
      properties: [{ id: 'project-balance', name: 'Name', type: 'number', options: [] }],
      views: [],
    };
    const page = newPageMeta({ id: 'source-row', parentId: 'source-db', title: 'Source row' });
    const currentSnapshot = {
      databaseId: 'source-db',
      schema: sourceDatabase,
      rows: [],
    };
    const targetSnapshot = {
      databaseId: 'projects-db',
      schema: targetDatabase,
      rows: [{ id: 'client-a', title: 'Client A', properties: { 'project-balance': 42 } }],
    };
    const context = createFormulaRelationProjectionContext({
      source,
      bindings,
      currentPage: page,
      currentDatabase: sourceDatabase,
      currentSnapshot,
      databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
      snapshotFor: (databaseId) => {
        if (databaseId !== 'projects-db') throw new Error(`Unexpected database: ${databaseId}`);
        return targetSnapshot;
      },
      readFormulaCell: (_snapshot, row, property) =>
        (row.properties[property.id] as number | null | undefined) ?? null,
    });

    expect(formulaResult(page, formula, sourceDatabase, () => context)).toEqual({ value: 42, error: null });
  });

  it('keeps the title pseudo-field when an unbound related row has no Name column', () => {
    const source = 'thisRow.Project.Name';
    const formula = {
      id: 'first-name',
      name: 'First name',
      type: 'formula' as const,
      formula: source,
      options: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [
        { id: 'project-link', name: 'Project', type: 'relation', relation: 'projects-db', relationLimit: 'single', options: [] },
        formula,
      ],
      views: [],
      legacyFormulaDialect: 'polaris-dados-v1',
    };
    const targetDatabase: DatabaseDef = {
      properties: [{ id: 'balance', name: 'Balance', type: 'number', options: [] }],
      views: [],
    };
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { 'project-link': 'Client A' },
    });
    const currentSnapshot = { databaseId: 'source-db', schema: sourceDatabase, rows: [] };
    const targetSnapshot = {
      databaseId: 'projects-db',
      schema: targetDatabase,
      rows: [{ id: 'client-a', title: 'Client A', properties: { balance: 42 } }],
    };
    const context = createFormulaRelationProjectionContext({
      source,
      bindings: [],
      currentPage: page,
      currentDatabase: sourceDatabase,
      currentSnapshot,
      databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
      snapshotFor: () => targetSnapshot,
      readFormulaCell: (_snapshot, row, property) =>
        (row.properties[property.id] as number | null | undefined) ?? null,
    });

    expect(formulaResult(page, formula, sourceDatabase, () => context)).toEqual({ value: 'Client A', error: null });
  });

  it('reports a removed bound column even when its single relation is empty', () => {
    const source = 'thisRow.Project.Name';
    const relation = {
      id: 'project-link',
      name: 'Project',
      type: 'relation' as const,
      relation: 'projects-db',
      relationLimit: 'single' as const,
      options: [],
    };
    const bindings: FormulaReferenceBinding[] = [
      {
        start: 8,
        end: 15,
        source: 'Project',
        kind: 'property',
        databaseId: 'source-db',
        propertyId: 'project-link',
      },
      {
        start: 16,
        end: 20,
        source: 'Name',
        kind: 'property',
        databaseId: 'projects-db',
        propertyId: 'removed-name',
      },
    ];
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { 'project-link': null },
    });
    const targetDatabase: DatabaseDef = { properties: [], views: [] };
    const targetSnapshot = { databaseId: 'projects-db', schema: targetDatabase, rows: [] };
    const evaluate = (formulaBindings: FormulaReferenceBinding[]) => {
      const formula = {
        id: 'first-name',
        name: 'First name',
        type: 'formula' as const,
        formula: source,
        formulaBindings,
        options: [],
      };
      const sourceDatabase: DatabaseDef = {
        properties: [relation, formula],
        views: [],
        legacyFormulaDialect: 'polaris-dados-v1',
      };
      const context = createFormulaRelationProjectionContext({
        source,
        bindings: formulaBindings,
        currentPage: page,
        currentDatabase: sourceDatabase,
        currentSnapshot: {
          databaseId: 'source-db',
          schema: sourceDatabase,
          rows: [{ id: page.id, title: page.title, properties: { 'project-link': null } }],
        },
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor: () => targetSnapshot,
        readFormulaCell: () => null,
      });
      return formulaResult(page, formula, sourceDatabase, () => context);
    };

    expect(evaluate([])).toEqual({ value: null, error: null });
    expect(evaluate(bindings)).toMatchObject({
      value: null,
      error: expect.stringContaining('Bound column “Name” no longer exists.'),
    });
  });
});

describe('unbound relation access syntax matrix (#421)', () => {
  const relationAccesses = [
    'thisRow.Project.Balance',
    'thisRow.Project["Balance"]',
    'thisRow["Project"].Balance',
    'thisRow["Project"]["Balance"]',
  ] as const;

  it.each([
    { label: 'single filled', relationLimit: 'single' as const, storedValue: 'Client A', expected: 42 },
    { label: 'single empty', relationLimit: 'single' as const, storedValue: null, expected: null },
    {
      label: 'multiple in stored order',
      relationLimit: 'multiple' as const,
      storedValue: ['Client B', 'Client A'],
      expected: [7, 42],
    },
  ])('projects all four access forms for a $label relation', ({ relationLimit, storedValue, expected }) => {
    for (const access of relationAccesses) {
      const source = access;
      const relation = {
        id: 'project-link',
        name: 'Project',
        type: 'relation' as const,
        relation: 'projects-db',
        relationLimit,
        options: [],
      };
      const formula = {
        id: 'project-balance',
        name: 'Project balance',
        type: 'formula' as const,
        formula: source,
        options: [],
      };
      const sourceDatabase: DatabaseDef = {
        properties: [relation, formula],
        views: [],
        legacyFormulaDialect: 'polaris-dados-v1',
      };
      const page = newPageMeta({
        id: 'source-row',
        parentId: 'source-db',
        title: 'Source row',
        properties: { 'project-link': storedValue },
      });
      const currentSnapshot = {
        databaseId: 'source-db',
        schema: sourceDatabase,
        rows: [{ id: page.id, title: page.title, properties: { 'project-link': storedValue } }],
      };
      const targetDatabase: DatabaseDef = {
        properties: [{ id: 'balance', name: 'Balance', type: 'number', options: [] }],
        views: [],
      };
      const targetSnapshot = {
        databaseId: 'projects-db',
        schema: targetDatabase,
        rows: [
          { id: 'client-a', title: 'Client A', properties: { balance: 42 } },
          { id: 'client-b', title: 'Client B', properties: { balance: 7 } },
        ],
      };
      const context = createFormulaRelationProjectionContext({
        source,
        bindings: [],
        currentPage: page,
        currentDatabase: sourceDatabase,
        currentSnapshot,
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor: (targetId) => {
          if (targetId !== 'projects-db') throw new Error(`Unexpected database: ${targetId}`);
          return targetSnapshot;
        },
        readFormulaCell: (_snapshot, row, property) =>
          (row.properties[property.id] as number | null | undefined) ?? null,
      });

      expect(formulaResult(page, formula, sourceDatabase, () => context), `${access} (${relationLimit})`).toEqual({
        value: expected,
        error: null,
      });
    }
  });
});

describe('cross-database formula evaluation limits (#421)', () => {
  it('shares the root formula reference limit across a chain of related calculated columns', () => {
    const databaseCount = 65;
    const snapshots = new Map<string, FormulaProjectionDatabaseSnapshot>();
    const databasePages = Array.from({ length: databaseCount }, (_, index) => ({
      id: `chain-db-${index}`,
      title: `Chain ${index}`,
      kind: 'database',
    }));
    for (let index = 0; index < databaseCount; index++) {
      const databaseId = `chain-db-${index}`;
      const schema: DatabaseDef = {
        legacyFormulaDialect: 'polaris-dados-v1',
        properties: [
          ...(index < databaseCount - 1
            ? [{ id: 'next', name: 'Next', type: 'relation' as const, relation: `chain-db-${index + 1}`, relationLimit: 'single' as const, options: [] }]
            : []),
          {
            id: 'value',
            name: 'Value',
            type: 'formula',
            formula: index < databaseCount - 1 ? 'thisRow.Next.Value' : '42',
            formulaResultType: 'number',
            options: [],
          },
        ],
        views: [],
      };
      const row: DataApiRow = {
        id: `chain-row-${index}`,
        title: `Row ${index}`,
        properties: index < databaseCount - 1 ? { next: `Row ${index + 1}` } : {},
      };
      snapshots.set(databaseId, { databaseId, schema, rows: [row] });
    }

    const first = snapshots.get('chain-db-0')!;
    const readySnapshot = {
      version: 1 as const,
      status: 'ready' as const,
      databaseId: first.databaseId,
      revision: '0',
      schema: first.schema,
      rows: first.rows,
      history: { canUndo: false, canRedo: false },
      readonly: true,
      diagnostic: null,
    };
    const scope = createFormulaEvaluationScope(readySnapshot, undefined, {
      databasePages,
      readDatabaseSnapshot: (databaseId) => {
        const snapshot = snapshots.get(databaseId);
        return snapshot ? { status: 'ready', snapshot } : { status: 'unavailable', message: 'missing' };
      },
    });
    const formula = first.schema.properties.find((property) => property.id === 'value')!;
    const row = first.rows[0]!;

    expect(evaluateCell(row, first.schema.properties, formula, scope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('too many calculated properties'),
    });
  });

  it('counts sibling related formula cells within one root evaluation, without relying on a cycle', () => {
    const rows: DataApiRow[] = Array.from({ length: 65 }, (_, index) => ({
      id: `related-row-${index}`,
      title: `Related ${index}`,
      properties: {},
    }));
    const targetSchema: DatabaseDef = {
      legacyFormulaDialect: 'polaris-dados-v1',
      properties: [
        {
          id: 'value',
          name: 'Value',
          type: 'formula',
          formula: '42',
          formulaResultType: 'number',
          options: [],
        },
      ],
      views: [],
    };
    const targetSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'related-db',
      schema: targetSchema,
      rows,
    };
    const sourceSchema: DatabaseDef = {
      legacyFormulaDialect: 'polaris-dados-v1',
      properties: [
        {
          id: 'related',
          name: 'Related',
          type: 'relation',
          relation: 'related-db',
          relationLimit: 'multiple',
          options: [],
        },
        {
          id: 'total',
          name: 'Total',
          type: 'formula',
          formula: 'thisRow.Related.Value.Sum()',
          formulaResultType: 'number',
          options: [],
        },
      ],
      views: [],
    };
    const sourceRow: DataApiRow = {
      id: 'source-row',
      title: 'Source',
      properties: { related: rows.map((row) => row.title) },
    };
    const sourceSnapshot = {
      version: 1 as const,
      status: 'ready' as const,
      databaseId: 'source-db',
      revision: '0',
      schema: sourceSchema,
      rows: [sourceRow],
      history: { canUndo: false, canRedo: false },
      readonly: true,
      diagnostic: null,
    };
    const scope = createFormulaEvaluationScope(sourceSnapshot, undefined, {
      databasePages: [
        { id: 'source-db', title: 'Source', kind: 'database' },
        { id: 'related-db', title: 'Related', kind: 'database' },
      ],
      readDatabaseSnapshot: (databaseId) =>
        databaseId === 'related-db'
          ? { status: 'ready', snapshot: targetSnapshot }
          : { status: 'unavailable', message: 'missing' },
    });

    expect(evaluateCell(sourceRow, sourceSchema.properties, sourceSchema.properties[1]!, scope)).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('too many calculated properties'),
    });
  });

  it('tracks unavailable database IDs and title searches so later recovery can invalidate the scope (#422)', () => {
    const sourceSchema: DatabaseDef = {
      legacyFormulaDialect: 'polaris-dados-v1',
      properties: [
        {
          id: 'link',
          name: 'Link',
          type: 'relation',
          relation: 'late-db',
          relationLimit: 'single',
          options: [],
        },
        {
          id: 'by-id',
          name: 'By ID',
          type: 'formula',
          formula: 'thisRow.Link.Value',
          formulaResultType: 'number',
          options: [],
        },
        {
          id: 'by-title',
          name: 'By title',
          type: 'formula',
          formula: 'Later.Value.Sum()',
          formulaResultType: 'number',
          options: [],
        },
      ],
      views: [],
    };
    const sourceRow: DataApiRow = { id: 'source-row', title: 'Source', properties: { link: 'Ghost' } };
    const sourceSnapshot = {
      version: 1 as const,
      status: 'ready' as const,
      databaseId: 'source-db',
      revision: '0',
      schema: sourceSchema,
      rows: [sourceRow],
      history: { canUndo: false, canRedo: false },
      readonly: true,
      diagnostic: null,
    };
    let targetSnapshot: FormulaProjectionDatabaseSnapshot | null = null;
    const databasePages = [{ id: 'source-db', title: 'Source', kind: 'database' }];
    const scope = createFormulaEvaluationScope(sourceSnapshot, undefined, {
      databasePages,
      readDatabaseSnapshot: () =>
        targetSnapshot
          ? { status: 'ready', snapshot: targetSnapshot }
          : { status: 'unavailable', message: 'missing database' },
    });

    expect(evaluateCell(sourceRow, sourceSchema.properties, sourceSchema.properties[1]!, scope).kind).toBe('error');
    expect(evaluateCell(sourceRow, sourceSchema.properties, sourceSchema.properties[2]!, scope).kind).toBe('error');
    expect(scope.databaseSnapshotDependencies.has('late-db')).toBe(true);
    expect(scope.databaseTitleDependencies.get('later')).toBe('[]');

    const unavailableSignature = scope.databaseSnapshotDependencies.get('late-db');
    const missingTitleSignature = scope.databaseTitleDependencies.get('later');
    const recoveredPages = [...databasePages, { id: 'late-db', title: 'Later', kind: 'database' }];
    targetSnapshot = {
      databaseId: 'late-db',
      schema: {
        legacyFormulaDialect: 'polaris-dados-v1',
        properties: [{ id: 'value', name: 'Value', type: 'number', options: [] }],
        views: [],
      },
      rows: [{ id: 'ghost-row', title: 'Ghost', properties: { value: 9 } }],
    };

    expect(formulaDatabaseSnapshotSignature({ status: 'ready', snapshot: targetSnapshot })).not.toBe(
      unavailableSignature,
    );
    expect(formulaDatabaseTitleCandidatesSignature('Later', recoveredPages)).not.toBe(missingTitleSignature);
  });
});
