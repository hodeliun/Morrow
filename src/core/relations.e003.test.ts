import { describe, expect, it } from 'vitest';
import { emptyWorkspace, newPageMeta } from './model';
import type { DatabaseDef, PropDef, WorkspaceState } from './model';
import {
  planCreateRelationProperty,
  planEnableInverseRelation,
  planRelationBatchUpdate,
  planUpdateRelationSettings,
} from './relations';

function relation(id: string, name: string, other: Partial<PropDef> = {}): PropDef {
  return { id, name, type: 'relation', options: [], relation: 'target-db', ...other };
}

function workspace(sourceProperties: PropDef[], targetProperties: PropDef[] = []): WorkspaceState {
  const source: DatabaseDef = { properties: sourceProperties, views: [] };
  const target: DatabaseDef = { properties: targetProperties, views: [] };
  const base = emptyWorkspace();
  return {
    ...base,
    pages: {
      'source-db': newPageMeta({
        id: 'source-db',
        parentId: null,
        title: 'Source',
        kind: 'database',
        database: source,
      }),
      'target-db': newPageMeta({
        id: 'target-db',
        parentId: null,
        title: 'Target',
        kind: 'database',
        database: target,
      }),
      'source-row': newPageMeta({ id: 'source-row', parentId: 'source-db', title: 'Source row' }),
      'target-row': newPageMeta({ id: 'target-row', parentId: 'target-db', title: 'Target row' }),
    },
  };
}

describe('calculated relation inverse protections (#424)', () => {
  it('does not offer an inverse for a calculated relation through either planner', () => {
    const calculated = relation('derived', 'Derived', {
      fillMode: 'calculated',
      formula: '"target-row"',
    });
    const state = workspace([calculated]);

    expect(
      planEnableInverseRelation({
        state,
        dbId: 'source-db',
        propId: 'derived',
        mode: 'create',
        inversePropId: 'back',
        inverseName: 'Back',
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('calculated') });
    expect(
      planCreateRelationProperty({
        state,
        dbId: 'source-db',
        property: relation('new-derived', 'New derived', {
          fillMode: 'calculated',
          formula: '"target-row"',
        }),
        inverse: { create: true, inversePropId: 'new-back', inverseName: 'Back' },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('calculated') });
  });

  it('does not link a manual relation to a calculated inverse or write into it', () => {
    const manual = relation('manual', 'Manual');
    const calculatedBack = relation('derived-back', 'Derived back', {
      relation: 'source-db',
      inversePropertyId: 'manual',
      fillMode: 'calculated',
      formula: '"source-row"',
    });
    const linkState = workspace([manual], [calculatedBack]);

    expect(
      planEnableInverseRelation({
        state: linkState,
        dbId: 'source-db',
        propId: 'manual',
        mode: 'link',
        inversePropId: 'derived-back',
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('calculated') });
    expect(
      planRelationBatchUpdate(workspace([relation('manual', 'Manual', { inversePropertyId: 'derived-back' })], [calculatedBack]), [
        { rowId: 'source-row', propId: 'manual', value: ['Target row'] },
      ]),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('calculated') });
  });

  it('does not accept direct writes to a calculated relation even when it has a manual inverse', () => {
    const calculated = relation('derived', 'Derived', {
      inversePropertyId: 'manual-back',
      fillMode: 'calculated',
      formula: '"target-row"',
    });
    const manualBack = relation('manual-back', 'Manual back', {
      relation: 'source-db',
      inversePropertyId: 'derived',
    });
    const state = workspace([calculated], [manualBack]);

    expect(
      planRelationBatchUpdate(state, [
        { rowId: 'source-row', propId: 'derived', value: ['Target row'] },
      ]),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('calculated') });
  });
});

describe('relation row defaults (#425)', () => {
  it('keeps a valid single-row default when changing relation cardinality', () => {
    const state = workspace([
      relation('related', 'Related', {
        fillMode: 'default',
        defaultRelationRowIds: ['target-row', 'second-target-row'],
      }),
    ]);
    const plan = planUpdateRelationSettings({
      state,
      dbId: 'source-db',
      propId: 'related',
      nextLimit: 'single',
    });

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.commands[0]).toMatchObject({
      type: 'database.set',
      database: {
        properties: [
          { id: 'related', relationLimit: 'single', defaultRelationRowIds: ['target-row'] },
        ],
      },
    });
  });
});
