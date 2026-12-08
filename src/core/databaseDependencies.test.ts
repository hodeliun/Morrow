import { describe, expect, it } from 'vitest';
import {
  extractFormulaReferences,
  inspectDatabaseDependencies,
  inspectLinkedViewDependencies,
  inspectPropertyDeletionImpact,
  inspectSourceChangeCompatibility,
} from './databaseDependencies';
import type { DocNode, PageMeta, WorkspaceState } from './model';
import { encodePolarisDadosViewMarker } from './polarisDadosView';

function makePage(overrides: Partial<PageMeta> & { id: string; title: string }): PageMeta {
  return {
    parentId: null,
    kind: 'page',
    icon: null,
    cover: null,
    coverPosition: 50,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    order: 0,
    favorite: false,
    archivedAt: null,
    trashedAt: null,
    hideTasks: false,
    dailyDate: null,
    lastOpenedAt: null,
    encrypted: false,
    properties: {},
    extra: {},
    database: null,
    ...overrides,
  };
}

function makeDoc(content: DocNode[]): DocNode {
  return { type: 'doc', content };
}

function sampleState(): WorkspaceState {
  const dbProjects = makePage({
    id: 'db-projects',
    title: 'Projects',
    kind: 'database',
    database: {
      properties: [
        { id: 'score', name: 'Score', type: 'number', options: [] },
        { id: 'budget', name: 'Budget', type: 'number', options: [] },
        { id: 'notes', name: 'Notes', type: 'text', options: [] },
        {
          id: 'weighted',
          name: 'Weighted',
          type: 'formula',
          options: [],
          formula: 'prop("Score") * 2 + prop("Budget")',
        },
      ],
      views: [
        {
          id: 'v-main',
          name: 'Table',
          type: 'table',
          filters: [{ id: 'f1', prop: 'score', op: 'gt', value: 5 }],
          sorts: [{ prop: 'budget', dir: 'desc' }],
          groupBy: null,
          dateProp: null,
          hidden: [],
          columns: ['score', 'budget', 'notes', 'weighted'],
        },
      ],
    },
  });

  const dbCompatible = makePage({
    id: 'db-compat',
    title: 'Archive Projects',
    kind: 'database',
    database: {
      properties: [
        { id: 'score', name: 'Score', type: 'number', options: [] },
        { id: 'notes', name: 'Notes', type: 'text', options: [] },
      ],
      views: [
        {
          id: 'v-compat',
          name: 'Table',
          type: 'table',
          filters: [],
          sorts: [],
          groupBy: null,
          dateProp: null,
          hidden: [],
        },
      ],
    },
  });

  const dbIncompatible = makePage({
    id: 'db-incompat',
    title: 'People',
    kind: 'database',
    database: {
      properties: [
        { id: 'score', name: 'Score Label', type: 'text', options: [] },
        { id: 'email', name: 'Email', type: 'text', options: [] },
      ],
      views: [],
    },
  });

  const dbClients = makePage({
    id: 'db-clients',
    title: 'Clients',
    kind: 'database',
    database: {
      properties: [
        { id: 'projRel', name: 'Projects', type: 'relation', options: [], relation: 'db-projects' },
        {
          id: 'avgScore',
          name: 'Average Score',
          type: 'formula',
          options: [],
          formula: 'rollup("Projects", "Score", "average")',
        },
      ],
      views: [],
    },
  });

  const row1 = makePage({
    id: 'row-1',
    title: 'Alpha',
    parentId: 'db-projects',
    properties: { score: 15, budget: 100, notes: 'Active' },
  });

  const hubNote = makePage({ id: 'note-hub', title: 'Hub' });
  const weeklyNote = makePage({ id: 'note-weekly', title: 'Weekly' });
  const plainNote = makePage({ id: 'note-plain', title: 'Plain Note' });
  const trashedNote = makePage({ id: 'note-trashed', title: 'Trashed Note', trashedAt: 10 });

  const lv1 = {
    version: 1 as const,
    viewId: 'lv-1',
    sourceDatabaseId: 'db-projects',
    title: 'High Score Projects',
    columnOrder: ['score', 'notes'],
    filter: { propertyId: 'score', op: 'gte' as const, value: 10 },
  };
  const lv2 = {
    version: 1 as const,
    viewId: 'lv-2',
    sourceDatabaseId: 'db-projects',
    title: 'All Projects Mirror',
    columnOrder: ['notes'],
    filter: null,
  };
  const lvTrashed = {
    version: 1 as const,
    viewId: 'lv-trashed',
    sourceDatabaseId: 'db-projects',
    title: 'Old View',
    columnOrder: [],
    filter: null,
  };

  // Validate marker encoding remains valid for the fixtures
  encodePolarisDadosViewMarker(lv1);
  encodePolarisDadosViewMarker(lv2);

  return {
    pages: {
      [dbProjects.id]: dbProjects,
      [dbCompatible.id]: dbCompatible,
      [dbIncompatible.id]: dbIncompatible,
      [dbClients.id]: dbClients,
      [row1.id]: row1,
      [hubNote.id]: hubNote,
      [weeklyNote.id]: weeklyNote,
      [plainNote.id]: plainNote,
      [trashedNote.id]: trashedNote,
    },
    docs: {
      [hubNote.id]: makeDoc([
        {
          type: 'paragraph',
          content: [{ type: 'pageLink', attrs: { id: 'db-projects', label: 'Projects', embed: true } }],
        },
        { type: 'polarisDadosView', attrs: lv1 },
        { type: 'polarisDadosView', attrs: lv2 },
      ]),
      [weeklyNote.id]: makeDoc([
        {
          type: 'paragraph',
          content: [
            {
              type: 'pageLink',
              attrs: { id: 'db-projects', label: 'Projects', anchor: 'Table', embed: true },
            },
          ],
        },
      ]),
      [plainNote.id]: makeDoc([{ type: 'paragraph', content: [{ type: 'text', text: 'Just text' }] }]),
      [trashedNote.id]: makeDoc([{ type: 'polarisDadosView', attrs: lvTrashed }]),
    },
  };
}

describe('databaseDependencies (#366)', () => {
  it('extracts prop() and rollup() references from valid and malformed formulas', () => {
    expect(extractFormulaReferences('prop("Score") * 2 + rollup("Projects", "Budget", "sum")')).toEqual({
      propNames: ['Score'],
      rollupRefs: [{ relationName: 'Projects', targetPropertyName: 'Budget' }],
    });
    expect(extractFormulaReferences('prop("Score") + (')).toEqual({
      propNames: ['Score'],
      rollupRefs: [],
    });
  });

  it('maps multiple linked views, official named embeds, incoming relations, and local/cross-database formulas', () => {
    const state = sampleState();
    const map = inspectDatabaseDependencies(state, 'db-projects');

    expect(map.exists).toBe(true);
    expect(map.rowCount).toBe(1);
    expect(map.propertyCount).toBe(4);
    expect(map.linkedViews).toHaveLength(2);
    expect(map.linkedViews.map((v) => v.viewId)).toEqual(['lv-1', 'lv-2']);
    expect(map.linkedViews[0]).toMatchObject({
      pageId: 'note-hub',
      pageTitle: 'Hub',
      title: 'High Score Projects',
      referencedPropertyIds: ['score', 'notes'],
    });
    expect(map.officialEmbeds).toHaveLength(2);
    expect(map.officialEmbeds).toEqual([
      { pageId: 'note-hub', pageTitle: 'Hub', targetId: 'db-projects', label: 'Projects', anchor: null, alias: null },
      {
        pageId: 'note-weekly',
        pageTitle: 'Weekly',
        targetId: 'db-projects',
        label: 'Projects',
        anchor: 'Table',
        alias: null,
      },
    ]);
    expect(map.incomingRelations).toEqual([
      {
        databaseId: 'db-clients',
        databaseTitle: 'Clients',
        propertyId: 'projRel',
        propertyName: 'Projects',
        targetDatabaseId: 'db-projects',
      },
    ]);
    expect(map.formulas).toHaveLength(2);
    expect(map.formulas.map((f) => `${f.scope}:${f.propertyName}`)).toEqual([
      'cross-database:Average Score',
      'local:Weighted',
    ]);
    expect(map.hasExternalImpact).toBe(true);
    expect(map.totalImpactCount).toBe(6);

    const viewInspection = inspectLinkedViewDependencies(state, 'note-hub', 'lv-1');
    expect(viewInspection).not.toBeNull();
    expect(viewInspection!.siblingLinkedViews.map((v) => v.viewId)).toEqual(['lv-2']);
    expect(viewInspection!.referencedProperties).toEqual([
      {
        propertyId: 'score',
        propertyName: 'Score',
        type: 'number',
        missing: false,
        usedInColumnOrder: true,
        usedInFilter: true,
        dependentFormulaNames: ['Clients.Average Score', 'Weighted'],
      },
      {
        propertyId: 'notes',
        propertyName: 'Notes',
        type: 'text',
        missing: false,
        usedInColumnOrder: true,
        usedInFilter: false,
        dependentFormulaNames: [],
      },
    ]);
  });

  it('refuses incompatible, non-database, missing, and protected source changes while allowing compatible ones', () => {
    const state = sampleState();
    const viewConfig = {
      title: 'High Score Projects',
      columnOrder: ['score', 'notes'],
      filter: { propertyId: 'score', op: 'gte' as const, value: 10 },
    };

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig,
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: 'db-compat',
      }),
    ).toMatchObject({ allowed: true, compatible: true, blocker: null });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig,
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: 'note-plain',
      }),
    ).toMatchObject({ allowed: false, blocker: 'target-not-database' });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig,
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: 'does-not-exist',
      }),
    ).toMatchObject({ allowed: false, blocker: 'target-missing' });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig,
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: 'db-compat',
        protectedIds: new Set(['db-compat']),
      }),
    ).toMatchObject({ allowed: false, blocker: 'target-protected' });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig,
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: 'db-incompat',
      }),
    ).toMatchObject({
      allowed: false,
      compatible: false,
      blocker: 'incompatible-schema',
      missingColumns: [{ propertyId: 'notes', propertyName: 'Notes' }],
      filterIssue: { kind: 'not-numeric', propertyId: 'score', actualType: 'text' },
    });
  });

  it('inspects property deletion impact across linked views, source views, and formulas', () => {
    const state = sampleState();
    const impact = inspectPropertyDeletionImpact(state, 'db-projects', 'score');
    expect(impact.hasDependencies).toBe(true);
    expect(impact.linkedViews.map((v) => v.viewId)).toEqual(['lv-1']);
    expect(impact.sourceViews).toEqual([{ viewId: 'v-main', viewName: 'Table', roles: ['filter', 'columns'] }]);
    expect(impact.formulas.map((f) => f.propertyName)).toEqual(['Average Score', 'Weighted']);
  });

  it('rejects incompatible filterGroups operators and accepts compatible ones on source change', () => {
    const dbDateText = makePage({
      id: 'db-text-props',
      title: 'Text Props',
      kind: 'database',
      database: {
        properties: [
          { id: 'score', name: 'Score', type: 'text', options: [] },
          { id: 'due', name: 'Due', type: 'text', options: [] },
          { id: 'done', name: 'Done', type: 'number', options: [] },
        ],
        views: [],
      },
    });
    const dbFullCompat = makePage({
      id: 'db-full-compat',
      title: 'Full Compat',
      kind: 'database',
      database: {
        properties: [
          { id: 'score', name: 'Score', type: 'number', options: [] },
          { id: 'due', name: 'Due', type: 'date', options: [] },
          { id: 'done', name: 'Done', type: 'checkbox', options: [] },
        ],
        views: [],
      },
    });
    const base = sampleState();
    const state: WorkspaceState = {
      ...base,
      pages: {
        ...base.pages,
        [dbDateText.id]: dbDateText,
        [dbFullCompat.id]: dbFullCompat,
      },
    };

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig: {
          title: 'Numeric group',
          columnOrder: [],
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'score', op: 'gte', value: 10 }] }],
          },
        },
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: dbDateText.id,
      }),
    ).toMatchObject({
      allowed: false,
      compatible: false,
      blocker: 'incompatible-schema',
      filterIssue: { kind: 'not-numeric', propertyId: 'score', actualType: 'text', operator: 'gte' },
    });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig: {
          title: 'Date group',
          columnOrder: [],
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [
              {
                id: 'g1',
                combinator: 'and',
                rules: [{ propertyId: 'due', op: 'before', value: '2026-01-01' }],
              },
            ],
          },
        },
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: dbDateText.id,
      }),
    ).toMatchObject({
      allowed: false,
      compatible: false,
      blocker: 'incompatible-schema',
      filterIssue: {
        kind: 'incompatible-operator',
        propertyId: 'due',
        actualType: 'text',
        operator: 'before',
      },
    });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig: {
          title: 'Checkbox group',
          columnOrder: [],
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [{ id: 'g1', combinator: 'and', rules: [{ propertyId: 'done', op: 'is_true', value: null }] }],
          },
        },
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: dbDateText.id,
      }),
    ).toMatchObject({
      allowed: false,
      compatible: false,
      blocker: 'incompatible-schema',
      filterIssue: {
        kind: 'incompatible-operator',
        propertyId: 'done',
        actualType: 'number',
        operator: 'is_true',
      },
    });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig: {
          title: 'Row title bad op',
          columnOrder: [],
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [
              {
                id: 'g1',
                combinator: 'and',
                rules: [{ propertyId: 'row-title', op: 'before', value: '2026-01-01' }],
              },
            ],
          },
        },
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: dbFullCompat.id,
      }),
    ).toMatchObject({
      allowed: false,
      compatible: false,
      blocker: 'incompatible-schema',
      filterIssue: {
        kind: 'incompatible-operator',
        propertyId: 'row-title',
        actualType: 'row-title',
        operator: 'before',
      },
    });

    expect(
      inspectSourceChangeCompatibility({
        state,
        viewConfig: {
          title: 'All compat',
          columnOrder: [],
          filter: null,
          filterGroups: {
            combinator: 'and',
            groups: [
              {
                id: 'g1',
                combinator: 'and',
                rules: [
                  { propertyId: 'score', op: 'gte', value: 10 },
                  { propertyId: 'due', op: 'before', value: '2026-01-01' },
                  { propertyId: 'done', op: 'is_true', value: null },
                ],
              },
            ],
          },
        },
        currentSourceDatabaseId: 'db-projects',
        targetSourceDatabaseId: dbFullCompat.id,
      }),
    ).toMatchObject({ allowed: true, compatible: true, blocker: null, filterIssue: null });
  });

  it('detects dependencies and blocks incompatible source switch for layout-only column metadata when columnOrder is empty', () => {
    const base = sampleState();
    const layoutNote = makePage({ id: 'note-layout-only', title: 'Layout Only' });
    const state: WorkspaceState = {
      ...base,
      pages: { ...base.pages, [layoutNote.id]: layoutNote },
      docs: {
        ...base.docs,
        [layoutNote.id]: makeDoc([
          {
            type: 'polarisDadosView',
            attrs: {
              version: 1,
              viewId: 'lv-hidden-only',
              sourceDatabaseId: 'db-projects',
              title: 'Hidden Only',
              columnOrder: [],
              filter: null,
              hiddenColumns: ['budget'],
            },
          },
          {
            type: 'polarisDadosView',
            attrs: {
              version: 1,
              viewId: 'lv-width-only',
              sourceDatabaseId: 'db-projects',
              title: 'Width Only',
              columnOrder: [],
              filter: null,
              columnWidths: { 'row-title': 280, budget: 210 },
            },
          },
          {
            type: 'polarisDadosView',
            attrs: {
              version: 1,
              viewId: 'lv-align-only',
              sourceDatabaseId: 'db-projects',
              title: 'Align Only',
              columnOrder: [],
              filter: null,
              columnAlign: { budget: 'right' },
            },
          },
          {
            type: 'polarisDadosView',
            attrs: {
              version: 1,
              viewId: 'lv-wrap-only',
              sourceDatabaseId: 'db-projects',
              title: 'Wrap Only',
              columnOrder: [],
              filter: null,
              columnWrap: { budget: 'wrap' },
            },
          },
        ]),
      },
    };

    const impact = inspectPropertyDeletionImpact(state, 'db-projects', 'budget');
    expect(impact.linkedViews.map((v) => v.viewId)).toEqual([
      'lv-align-only',
      'lv-hidden-only',
      'lv-width-only',
      'lv-wrap-only',
    ]);

    for (const layoutPatch of [
      { hiddenColumns: ['budget'] },
      { columnWidths: { 'row-title': 280, budget: 210 } },
      { columnAlign: { budget: 'right' as const } },
      { columnWrap: { budget: 'wrap' as const } },
    ]) {
      expect(
        inspectSourceChangeCompatibility({
          state,
          viewConfig: {
            title: 'Layout Only',
            columnOrder: [],
            filter: null,
            ...layoutPatch,
          },
          currentSourceDatabaseId: 'db-projects',
          targetSourceDatabaseId: 'db-compat',
        }),
      ).toMatchObject({
        allowed: false,
        compatible: false,
        blocker: 'incompatible-schema',
        missingColumns: [{ propertyId: 'budget', propertyName: 'Budget' }],
      });
    }
  });
});
