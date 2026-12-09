import { describe, expect, it } from 'vitest';
import { formulaResult } from '../../core/database';
import type { LegacyFormulaContextFactory } from '../../core/database';
import { newPageMeta } from '../../core/model';
import type { DatabaseDef, PageMeta, PropDef } from '../../core/model';
import type { FormulaRuntimeValue } from '../../core/legacyFormula';
import { createFormulaRelationProjectionContext } from './formulaRelationProjection';
import type { FormulaProjectionDatabaseSnapshot } from './formulaRelationProjection';
import { providerMessages } from './locale';

describe('calculated relation formula results (#424)', () => {
  it('returns stable target IDs for single, ordered multiple, first and empty relations', () => {
    const sourceDatabase: DatabaseDef = {
      legacyFormulaDialect: 'polaris-dados-v1',
      properties: [
        { id: 'project', name: 'Project', type: 'relation', relation: 'projects-db', relationLimit: 'single', options: [] },
        { id: 'projects', name: 'Projects', type: 'relation', relation: 'projects-db', relationLimit: 'multiple', options: [] },
        { id: 'empty-projects', name: 'Empty projects', type: 'relation', relation: 'projects-db', relationLimit: 'multiple', options: [] },
        { id: 'missing-project', name: 'Missing project', type: 'relation', relation: 'projects-db', relationLimit: 'single', options: [] },
        { id: 'derived-project', name: 'Derived project', type: 'relation', fillMode: 'calculated', formula: 'thisRow.Project', relation: 'projects-db', relationLimit: 'single', options: [] },
        { id: 'derived-projects', name: 'Derived projects', type: 'relation', fillMode: 'calculated', formula: 'thisRow.Projects', relation: 'projects-db', relationLimit: 'multiple', options: [] },
        { id: 'first-project', name: 'First project', type: 'relation', fillMode: 'calculated', formula: 'thisRow.Projects.First()', relation: 'projects-db', relationLimit: 'single', options: [] },
        { id: 'no-projects', name: 'No projects', type: 'relation', fillMode: 'calculated', formula: 'thisRow["Empty projects"]', relation: 'projects-db', relationLimit: 'multiple', options: [] },
        { id: 'invalid-project', name: 'Invalid project', type: 'relation', fillMode: 'calculated', formula: 'thisRow["Missing project"]', relation: 'projects-db', relationLimit: 'single', options: [] },
      ],
      views: [],
    };
    const row = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: {
        project: 'Client B',
        projects: ['Client B', 'Client A'],
        'missing-project': 'Not a project',
      },
    });
    const targetSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'projects-db',
      schema: { properties: [], views: [] },
      rows: [
        { id: 'client-a', title: 'Client A', properties: {} },
        { id: 'client-b', title: 'Client B', properties: {} },
      ],
    };
    const evaluate = (propertyId: string) => {
      const property = sourceDatabase.properties.find((candidate) => candidate.id === propertyId)!;
      const context = createFormulaRelationProjectionContext({
        source: property.formula ?? '',
        bindings: [],
        currentPage: row,
        currentDatabase: sourceDatabase,
        currentFormulaProperty: property,
        currentSnapshot: { databaseId: 'source-db', schema: sourceDatabase, rows: [] },
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor: () => targetSnapshot,
        readFormulaCell: (_snapshot, targetRow) => targetRow.properties.value as string | null,
      });
      return formulaResult(row, property, sourceDatabase, () => context);
    };

    expect(evaluate('derived-project')).toEqual({ value: 'client-b', error: null });
    expect(evaluate('derived-projects')).toEqual({ value: ['client-b', 'client-a'], error: null });
    expect(evaluate('first-project')).toEqual({ value: 'client-b', error: null });
    expect(evaluate('no-projects')).toEqual({ value: [], error: null });
    expect(evaluate('invalid-project').error).toContain('unavailable row: “Not a project”');
    expect(row.properties).not.toHaveProperty('derived-project');
    expect(row.properties).not.toHaveProperty('derived-projects');
  });

  it('keeps manual relation identity and title precedence separate from derived IDs', () => {
    const manual: PropDef = {
      id: 'manual',
      name: 'Manual',
      type: 'relation',
      relation: 'projects-a',
      relationLimit: 'single',
      options: [],
    };
    const wrongTarget: PropDef = {
      id: 'wrong-target',
      name: 'Wrong target',
      type: 'relation',
      fillMode: 'calculated',
      formula: 'thisRow.Manual',
      relation: 'projects-b',
      relationLimit: 'single',
      options: [],
    };
    const sameTarget: PropDef = {
      ...wrongTarget,
      id: 'same-target',
      name: 'Same target',
      relation: 'projects-a',
    };
    const projectedWeight: PropDef = {
      id: 'projected-weight',
      name: 'Projected weight',
      type: 'formula',
      formula: 'thisRow.Manual.Weight',
      formulaResultType: 'number',
      options: [],
    };
    const explicitId: PropDef = {
      ...sameTarget,
      id: 'explicit-id',
      name: 'Explicit ID',
      formula: '"Shared label"',
    };
    const nativeManual: PropDef = {
      ...sameTarget,
      id: 'native-manual',
      name: 'Native manual relation',
      formula: 'prop("Manual")',
    };
    const legacyBare: PropDef = {
      ...sameTarget,
      id: 'legacy-bare',
      name: 'Legacy bare relation',
      formula: 'Manual',
    };
    const legacyBound: PropDef = {
      ...legacyBare,
      id: 'legacy-bound',
      name: 'Legacy bound relation',
      formulaBindings: [
        { start: 0, end: 6, source: 'Manual', kind: 'property', databaseId: 'source-db', propertyId: 'manual' },
      ],
    };
    const legacyHybrid: PropDef = {
      ...legacyBare,
      id: 'legacy-hybrid',
      name: 'Legacy hybrid relation',
      formula: 'If(true, prop("Manual"), List().First())',
    };
    const nativeCollision: PropDef = {
      ...sameTarget,
      id: 'native-collision',
      name: 'Native collision relation',
      formula: 'if(prop("Manual"), "Shared label", "missing-id")',
    };
    const nativeOperandCollision: PropDef = {
      ...sameTarget,
      id: 'native-operand-collision',
      name: 'Native operand collision relation',
      formula: 'if(prop("Manual") == "Shared label", "Shared label", "missing-id")',
    };
    const nativeReturnsManual: PropDef = {
      ...sameTarget,
      id: 'native-returns-manual',
      name: 'Native manual branch relation',
      formula: 'if(prop("Manual"), prop("Manual"), "missing-id")',
    };
    const sourceDatabase: DatabaseDef = {
      legacyFormulaDialect: 'polaris-dados-v1',
      properties: [
        manual,
        wrongTarget,
        sameTarget,
        projectedWeight,
        explicitId,
        nativeManual,
        legacyBare,
        legacyBound,
        legacyHybrid,
        nativeCollision,
        nativeOperandCollision,
        nativeReturnsManual,
      ],
      views: [],
    };
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { manual: 'Shared label' },
    });
    const sourceSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'source-db',
      schema: sourceDatabase,
      rows: [{ id: page.id, title: page.title, properties: page.properties }],
    };
    const targetSchema: DatabaseDef = {
      properties: [{ id: 'weight', name: 'Weight', type: 'number', options: [] }],
      views: [],
    };
    const row1 = { id: 'a-real', title: 'Shared label', properties: { weight: 1 } };
    const row2 = { id: 'Shared label', title: 'A different row', properties: { weight: 2 } };
    const targetSnapshots = new Map<string, FormulaProjectionDatabaseSnapshot>([
      [
        'projects-a',
        {
          databaseId: 'projects-a',
          schema: targetSchema,
          rows: [row1, row2],
        },
      ],
      [
        'projects-b',
        {
          databaseId: 'projects-b',
          schema: targetSchema,
          rows: [{ id: 'b-real', title: 'Shared label', properties: { weight: 3 } }],
        },
      ],
    ]);
    const evaluateIn = (
      property: PropDef,
      database: DatabaseDef = sourceDatabase,
      snapshots: Map<string, FormulaProjectionDatabaseSnapshot> = targetSnapshots,
    ) =>
      formulaResult(page, property, database, () =>
        createFormulaRelationProjectionContext({
          source: property.formula ?? '',
          bindings: property.formulaBindings ?? [],
          currentPage: page,
          currentDatabase: database,
          currentFormulaProperty: property,
          currentSnapshot: { ...sourceSnapshot, schema: database },
          databasePages: [
            { id: 'projects-a', title: 'Projects A', kind: 'database' },
            { id: 'projects-b', title: 'Projects B', kind: 'database' },
          ],
          snapshotFor: (databaseId) => {
            const snapshot = snapshots.get(databaseId);
            if (!snapshot) throw new Error(`Table “${databaseId}” is unavailable.`);
            return snapshot;
          },
          readFormulaCell: (_snapshot, row, property) => row.properties[property.id] as number | null,
        }),
      );
    const evaluate = (property: PropDef) => evaluateIn(property);

    expect(evaluate(wrongTarget).error).toContain('different table');
    expect(evaluate(sameTarget)).toEqual({ value: 'a-real', error: null });
    expect(evaluate(projectedWeight)).toEqual({ value: 1, error: null });
    expect(evaluate(explicitId)).toEqual({ value: 'Shared label', error: null });

    const noCollisionSnapshots = new Map(targetSnapshots);
    noCollisionSnapshots.set('projects-a', { ...targetSnapshots.get('projects-a')!, rows: [row1] });
    for (const property of [legacyBare, legacyBound, legacyHybrid]) {
      expect.soft(evaluateIn(property, sourceDatabase, noCollisionSnapshots)).toEqual({ value: 'a-real', error: null });
      expect.soft(evaluate(property)).toEqual({ value: 'a-real', error: null });
    }

    const nativeDatabase: DatabaseDef = {
      properties: [manual, nativeManual, nativeCollision, nativeOperandCollision, nativeReturnsManual],
      views: [],
    };
    expect(nativeDatabase.legacyFormulaDialect).toBeUndefined();
    expect.soft(evaluateIn(nativeManual, nativeDatabase)).toEqual({ value: 'a-real', error: null });
    expect.soft(evaluateIn(nativeCollision, nativeDatabase)).toEqual({ value: 'Shared label', error: null });
    expect.soft(evaluateIn(nativeReturnsManual, nativeDatabase)).toEqual({ value: 'a-real', error: null });

    let relationTargetReads = 0;
    const nativeOperandContext = createFormulaRelationProjectionContext({
      source: nativeOperandCollision.formula ?? '',
      bindings: [],
      currentPage: page,
      currentDatabase: nativeDatabase,
      currentFormulaProperty: nativeOperandCollision,
      currentSnapshot: { ...sourceSnapshot, schema: nativeDatabase },
      databasePages: [
        { id: 'projects-a', title: 'Projects A', kind: 'database' },
        { id: 'projects-b', title: 'Projects B', kind: 'database' },
      ],
      snapshotFor: (databaseId) => {
        relationTargetReads++;
        const snapshot = targetSnapshots.get(databaseId);
        if (!snapshot) throw new Error(`Table “${databaseId}” is unavailable.`);
        return snapshot;
      },
      readFormulaCell: (_snapshot, targetRow, property) => targetRow.properties[property.id] as number | null,
    });
    expect(formulaResult(page, nativeOperandCollision, nativeDatabase, () => nativeOperandContext)).toEqual({
      value: 'Shared label',
      error: null,
    });
    expect(relationTargetReads).toBe(1);


    const renamedSnapshots = new Map(targetSnapshots);
    renamedSnapshots.set('projects-a', {
      ...targetSnapshots.get('projects-a')!,
      rows: [
        { id: 'a-real', title: 'Renamed proper row', properties: { weight: 1 } },
        row2,
      ],
    });
    for (const property of [sameTarget, legacyBare, legacyBound, legacyHybrid]) {
      expect.soft(evaluateIn(property, sourceDatabase, renamedSnapshots)).toMatchObject({
        value: null,
        error: expect.stringContaining('unavailable row: “Shared label”'),
      });
    }
    expect.soft(evaluateIn(projectedWeight, sourceDatabase, renamedSnapshots)).toMatchObject({
      value: null,
      error: expect.stringContaining('unavailable row: “Shared label”'),
    });
  });

  it('keeps native select labels, conditionals and rollups on the native evaluator path', () => {
    const manual: PropDef = {
      id: 'manual',
      name: 'Manual',
      type: 'relation',
      relation: 'projects-db',
      relationLimit: 'single',
      options: [],
    };
    const status: PropDef = {
      id: 'status',
      name: 'Status',
      type: 'select',
      options: [{ id: 'opt-open', name: 'Open', color: 'green' }],
    };
    const active: PropDef = { id: 'active', name: 'Active', type: 'checkbox', options: [] };
    const statusFormula = 'if(prop("Status") == "Open", "a-real", "Shared label")';
    const rollupFormula =
      'if(prop("Active") && rollup("Manual", "Weight", "sum") > 0, "a-real", "Shared label")';
    const nativeStatus: PropDef = {
      id: 'native-status',
      name: 'Native status relation',
      type: 'relation',
      fillMode: 'calculated',
      formula: statusFormula,
      relation: 'projects-db',
      relationLimit: 'single',
      options: [],
    };
    const nativeRollup: PropDef = { ...nativeStatus, id: 'native-rollup', name: 'Native rollup relation', formula: rollupFormula };
    const statusControl: PropDef = { id: 'status-control', name: 'Status control', type: 'formula', formula: statusFormula, options: [] };
    const rollupControl: PropDef = { id: 'rollup-control', name: 'Rollup control', type: 'formula', formula: rollupFormula, options: [] };
    const sourceDatabase: DatabaseDef = {
      properties: [manual, status, active, nativeStatus, nativeRollup, statusControl, rollupControl],
      views: [],
    };
    expect(sourceDatabase.legacyFormulaDialect).toBeUndefined();
    const page = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { manual: 'Shared label', status: 'opt-open', active: true },
    });
    const targetDatabase: DatabaseDef = {
      properties: [{ id: 'weight', name: 'Weight', type: 'number', options: [] }],
      views: [],
    };
    const targetSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'projects-db',
      schema: targetDatabase,
      rows: [
        { id: 'a-real', title: 'Shared label', properties: { weight: 1 } },
        { id: 'Shared label', title: 'Another page', properties: { weight: 2 } },
      ],
    };
    const contextFor = (property: PropDef) =>
      createFormulaRelationProjectionContext({
        source: property.formula ?? '',
        bindings: [],
        currentPage: page,
        currentDatabase: sourceDatabase,
        currentFormulaProperty: property,
        currentSnapshot: { databaseId: 'source-db', schema: sourceDatabase, rows: [] },
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor: () => targetSnapshot,
        readFormulaCell: (_snapshot, row, property) => row.properties[property.id] as number | null,
      });
    const relatedLookup = () => [
      {
        page: newPageMeta({
          id: 'a-real',
          parentId: 'projects-db',
          title: 'Shared label',
          properties: { weight: 1 },
        }),
        database: targetDatabase,
      },
    ];
    const evaluate = (property: PropDef) =>
      formulaResult(page, property, sourceDatabase, () => contextFor(property), { relatedLookup });

    expect.soft(evaluate(nativeStatus)).toEqual({ value: 'a-real', error: null });
    expect.soft(evaluate(statusControl)).toEqual({ value: 'a-real', error: null });
    expect.soft(evaluate(nativeRollup)).toEqual({ value: 'a-real', error: null });
    expect.soft(evaluate(rollupControl)).toEqual({ value: 'a-real', error: null });
  });

  it('passes ordered multiple rows through calculated relation dependencies only', () => {
    const manualMany: PropDef = {
      id: 'projects',
      name: 'Projects',
      type: 'relation',
      relation: 'projects-db',
      relationLimit: 'multiple',
      options: [],
    };
    const derivedMany: PropDef = {
      id: 'derived-many',
      name: 'Derived many',
      type: 'relation',
      fillMode: 'calculated',
      formula: 'prop("Projects")',
      relation: 'projects-db',
      relationLimit: 'multiple',
      options: [],
    };
    const chainedMany: PropDef = {
      ...derivedMany,
      id: 'chained-many',
      name: 'Chained many',
      formula: 'prop("Derived many")',
    };
    const selectedMany: PropDef = {
      ...chainedMany,
      id: 'selected-many',
      name: 'Selected many',
      formula: 'if(true, prop("Derived many"), "Shared label")',
    };
    const scalarConsumer: PropDef = {
      id: 'scalar-consumer',
      name: 'Scalar consumer',
      type: 'formula',
      formula: 'prop("Derived many")',
      options: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [manualMany, derivedMany, chainedMany, selectedMany, scalarConsumer],
      views: [],
    };
    const sourcePage = newPageMeta({
      id: 'source-row',
      parentId: 'source-db',
      title: 'Source row',
      properties: { projects: ['Another page', 'Shared label'] },
    });
    const targetDatabase: DatabaseDef = { properties: [], views: [] };
    const targetSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'projects-db',
      schema: targetDatabase,
      rows: [
        { id: 'a-real', title: 'Shared label', properties: {} },
        { id: 'Shared label', title: 'Another page', properties: {} },
      ],
    };
    const contextFactory: LegacyFormulaContextFactory = (
      currentPage,
      currentProperty,
      currentDatabase,
      evaluateDependency,
    ) =>
      createFormulaRelationProjectionContext({
        source: currentProperty.formula ?? '',
        bindings: currentProperty.formulaBindings ?? [],
        currentPage,
        currentDatabase,
        currentFormulaProperty: currentProperty,
        currentSnapshot: {
          databaseId: currentPage.parentId ?? '',
          schema: currentDatabase,
          rows: [{ id: currentPage.id, title: currentPage.title, properties: currentPage.properties }],
        },
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor: (databaseId) => {
          if (databaseId !== targetSnapshot.databaseId) throw new Error(`Table “${databaseId}” is unavailable.`);
          return targetSnapshot;
        },
        readFormulaCell: (snapshot, targetRow, targetProperty) => {
          if (snapshot.databaseId === currentPage.parentId) {
            const result = evaluateDependency(currentPage, targetProperty, currentDatabase);
            if (result.error) throw new Error(result.error);
            return result.value as FormulaRuntimeValue;
          }
          return (targetRow.properties[targetProperty.id] as FormulaRuntimeValue | undefined) ?? null;
        },
      });
    const evaluate = (property: PropDef) => formulaResult(sourcePage, property, sourceDatabase, contextFactory);

    expect.soft(evaluate(derivedMany)).toEqual({ value: ['Shared label', 'a-real'], error: null });
    expect.soft(evaluate(chainedMany)).toEqual({ value: ['Shared label', 'a-real'], error: null });
    expect.soft(evaluate(selectedMany)).toEqual({ value: ['Shared label', 'a-real'], error: null });
    expect(evaluate(scalarConsumer)).toMatchObject({
      value: null,
      error: expect.stringContaining('prop() does not support list-valued formula results'),
    });

    const emptyPage = newPageMeta({
      id: 'empty-source-row',
      parentId: 'source-db',
      title: 'Empty source row',
      properties: { projects: [] },
    });
    expect(formulaResult(emptyPage, chainedMany, sourceDatabase, contextFactory)).toEqual({ value: [], error: null });

    const cycleA: PropDef = { ...derivedMany, id: 'cycle-a', name: 'Cycle A', formula: 'prop("Cycle B")' };
    const cycleB: PropDef = { ...derivedMany, id: 'cycle-b', name: 'Cycle B', formula: 'prop("Cycle A")' };
    const cycleDatabase: DatabaseDef = { properties: [cycleA, cycleB], views: [] };
    expect(formulaResult(sourcePage, cycleA, cycleDatabase, contextFactory)).toMatchObject({
      value: null,
      error: expect.stringContaining('Formula cycle at “Cycle A”.'),
    });
  });

  it('diagnoses native formulas, unavailable targets, missing projection context and over-limit context', () => {
    const property: PropDef = {
      id: 'derived',
      name: 'Derived relation',
      type: 'relation',
      fillMode: 'calculated',
      formula: '"missing-id"',
      relation: 'projects-db',
      relationLimit: 'single',
      options: [],
    };
    const database: DatabaseDef = { properties: [property], views: [] };
    const page: PageMeta = newPageMeta({ id: 'source-row', parentId: 'source-db', title: 'Source row' });

    const native = formulaResult(page, property, database, () => undefined);
    expect(native.error).toContain('relation target context');

    const optedInDatabase: DatabaseDef = { ...database, legacyFormulaDialect: 'polaris-dados-v1' };
    const missingContext = formulaResult(page, property, optedInDatabase, () => undefined);
    expect(missingContext.error).toContain('relation target context');

    const contextFor = (
      snapshotFor: (databaseId: string) => FormulaProjectionDatabaseSnapshot,
    ) =>
      createFormulaRelationProjectionContext({
        source: property.formula!,
        bindings: [],
        currentPage: page,
        currentDatabase: optedInDatabase,
        currentFormulaProperty: property,
        currentSnapshot: { databaseId: 'source-db', schema: optedInDatabase, rows: [] },
        databasePages: [{ id: 'projects-db', title: 'Projects', kind: 'database' }],
        snapshotFor,
        readFormulaCell: () => null,
      });

    const unavailableTarget = formulaResult(page, property, optedInDatabase, () =>
      contextFor(() => {
        throw new Error('Table “Projects” is protected.');
      }),
    );
    expect(unavailableTarget.error).toBe('Table “Projects” is protected.');

    const missingTarget = formulaResult(page, property, optedInDatabase, () =>
      contextFor(() => {
        throw new Error('Table “projects-db” is unavailable.');
      }),
    );
    expect(missingTarget.error).toBe('Table “projects-db” is unavailable.');

    const overLimitSnapshot: FormulaProjectionDatabaseSnapshot = {
      databaseId: 'projects-db',
      schema: { properties: [], views: [] },
      rows: Array.from({ length: 2001 }, (_, index) => ({
        id: `project-${index}`,
        title: `Project ${index}`,
        properties: {},
      })),
    };
    const overLimit = formulaResult(page, property, optedInDatabase, () =>
      contextFor(() => overLimitSnapshot),
    );
    expect(overLimit.error).toContain('Table scans are limited to 2000 rows.');
  });

  it('localizes relation target tooltips in Portuguese, English and Spanish', () => {
    expect(providerMessages('pt').relationOpenTarget('Cliente A')).toBe('Abrir Cliente A');
    expect(providerMessages('pt').relationMissingTarget('id-1')).toBe('Destino ausente: id-1');
    expect(providerMessages('en').relationOpenTarget('Client A')).toBe('Open Client A');
    expect(providerMessages('en').relationMissingTarget('id-1')).toBe('Missing target: id-1');
    expect(providerMessages('es').relationOpenTarget('Cliente A')).toBe('Abrir Cliente A');
    expect(providerMessages('es').relationMissingTarget('id-1')).toBe('Destino ausente: id-1');
  });
});
