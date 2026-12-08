import { describe, expect, it } from 'vitest';
import { bindFormulaReferences } from './formulaBindings';
import { applyCommand } from './commands';
import type { Command } from './commands';
import { emptyWorkspace } from './model';
import type { DatabaseDef, DocNode, PropDef, WorkspaceState } from './model';
import { encodeFileIcon } from './icons';
import { archivedPages, childrenOf, isEffectivelyTrashed, livePages } from './tree';

function run(state: WorkspaceState, ...commands: Command[]): WorkspaceState {
  return commands.reduce((current, command) => {
    const result = applyCommand(current, command);
    if (!result.ok) throw new Error(result.error);
    return result.value.state;
  }, state);
}

const create = (id: string, parentId: string | null = null, extra: Partial<Command> = {}): Command =>
  ({ type: 'page.create', id, parentId, now: 1, title: id, ...extra }) as Command;

const paragraph = (text: string): DocNode => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('page creation and hierarchy', () => {
  it('creates nested pages in order', () => {
    const state = run(
      emptyWorkspace(),
      create('a'),
      create('b'),
      create('a1', 'a'),
      create('a0', 'a', { index: 0 } as Partial<Command>),
    );
    expect(childrenOf(state.pages, null).map((p) => p.id)).toEqual(['a', 'b']);
    expect(childrenOf(state.pages, 'a').map((p) => p.id)).toEqual(['a0', 'a1']);
    expect(state.docs.a1).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  it('rejects duplicate ids and missing parents', () => {
    const state = run(emptyWorkspace(), create('a'));
    expect(applyCommand(state, create('a')).ok).toBe(false);
    expect(applyCommand(state, create('b', 'missing')).ok).toBe(false);
  });

  it('refuses to move a page inside itself or its descendants', () => {
    const state = run(emptyWorkspace(), create('a'), create('b', 'a'), create('c', 'b'));
    expect(applyCommand(state, { type: 'page.move', id: 'a', parentId: 'a' }).ok).toBe(false);
    expect(applyCommand(state, { type: 'page.move', id: 'a', parentId: 'c' }).ok).toBe(false);
    const moved = run(state, { type: 'page.move', id: 'c', parentId: null, index: 0 });
    expect(childrenOf(moved.pages, null).map((p) => p.id)).toEqual(['c', 'a']);
  });

  it('reorders siblings without touching unrelated pages', () => {
    const state = run(emptyWorkspace(), create('a'), create('b'), create('c'));
    const result = applyCommand(state, { type: 'page.move', id: 'c', parentId: null, index: 0 });
    expect(result.ok && childrenOf(result.value.state.pages, null).map((p) => p.id)).toEqual(['c', 'a', 'b']);
    expect(result.ok && [...result.value.changes.pages].sort()).toEqual(['a', 'b', 'c']);
  });

  it('normalises titles', () => {
    const state = run(emptyWorkspace(), create('a'), {
      type: 'page.rename',
      id: 'a',
      title: 'Line\none',
      now: 2,
    });
    expect(state.pages.a!.title).toBe('Line one');
    expect(state.pages.a!.updatedAt).toBe(2);
  });
});

describe('conditional formatting command validation', () => {
  it('rejects numeric negative-match junk and syntactically incomplete formulas before writing', () => {
    const view = {
      id: 'view', name: 'Main', type: 'table' as const, filters: [], sorts: [],
      groupBy: null, dateProp: null, hidden: [],
    };
    const database: DatabaseDef = {
      properties: [{ id: 'score', name: 'Score', type: 'number', options: [] }],
      views: [view],
    };
    const state = run(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database } as Partial<Command>),
    );
    const invalidSimple: DatabaseDef = {
      ...database,
      views: [{ ...view, conditionalFormats: [{
        id: 'bad-number', prop: 'score', op: 'isNot', value: 'oops', scope: 'row', color: '#000000',
      }] }],
    };
    const invalidFormula: DatabaseDef = {
      ...database,
      views: [{ ...view, conditionalFormats: [{
        id: 'bad-formula', prop: 'score', op: 'is', value: null, scope: 'row',
        mode: 'formula', formula: 'thisRow.Score >', color: '#000000',
      }] }],
    };

    const simpleResult = applyCommand(state, { type: 'database.set', id: 'db', database: invalidSimple, now: 2 });
    const formulaResult = applyCommand(state, { type: 'database.set', id: 'db', database: invalidFormula, now: 3 });
    expect(simpleResult.ok).toBe(false);
    expect(formulaResult.ok).toBe(false);
    expect(state.pages.db?.database?.views[0]?.conditionalFormats).toBeUndefined();
  });
});

describe('page cover focal points', () => {
  it('keeps an image position, resets changed or removed covers, and rejects invalid values', () => {
    const state = run(
      emptyWorkspace(),
      create('cover', null, { cover: 'attachments/cover.webp', coverPosition: 31 } as Partial<Command>),
    );
    expect(state.pages.cover?.coverPosition).toBe(31);

    const same = applyCommand(state, {
      type: 'page.setCover',
      id: 'cover',
      cover: 'attachments/cover.webp',
      now: 2,
    });
    expect(same.ok && same.value.state.pages.cover?.coverPosition).toBe(31);

    const replaced = applyCommand(state, {
      type: 'page.setCover',
      id: 'cover',
      cover: 'attachments/other.webp',
      now: 3,
    });
    expect(replaced.ok && replaced.value.state.pages.cover?.coverPosition).toBe(50);
    if (!replaced.ok) return;

    const adjusted = applyCommand(replaced.value.state, {
      type: 'page.setCover',
      id: 'cover',
      cover: 'attachments/other.webp',
      coverPosition: 64,
      now: 4,
    });
    expect(adjusted.ok && adjusted.value.state.pages.cover?.coverPosition).toBe(64);
    if (!adjusted.ok) return;

    const gradient = applyCommand(adjusted.value.state, {
      type: 'page.setCover',
      id: 'cover',
      cover: 'gradient-1',
      coverPosition: 82,
      now: 5,
    });
    expect(gradient.ok && gradient.value.state.pages.cover?.coverPosition).toBe(50);
    if (!gradient.ok) return;

    const removed = applyCommand(gradient.value.state, {
      type: 'page.setCover',
      id: 'cover',
      cover: null,
      now: 6,
    });
    expect(removed.ok && removed.value.state.pages.cover?.coverPosition).toBe(50);
    expect(
      applyCommand(adjusted.value.state, {
        type: 'page.setCover',
        id: 'cover',
        cover: 'attachments/other.webp',
        coverPosition: 101,
        now: 7,
      }).ok,
    ).toBe(false);
  });

  it('keeps an image override when a page is duplicated or moved', () => {
    const state = run(
      emptyWorkspace(),
      create('parent'),
      create('image', null, { cover: 'attachments/cover.webp', coverPosition: 42 } as Partial<Command>),
    );
    const duplicated = applyCommand(state, {
      type: 'page.duplicate',
      id: 'image',
      newId: 'image-copy',
      now: 2,
    });
    expect(duplicated.ok && duplicated.value.state.pages['image-copy']?.coverPosition).toBe(42);
    if (!duplicated.ok) return;

    const moved = applyCommand(duplicated.value.state, { type: 'page.move', id: 'image-copy', parentId: 'parent' });
    expect(moved.ok && moved.value.state.pages['image-copy']?.coverPosition).toBe(42);
  });
});

describe('database row defaults', () => {
  const numberProperty = (id: string, name: string, extras: Partial<PropDef> = {}): PropDef => ({
    id,
    name,
    type: 'number',
    options: [],
    ...extras,
  });

  const bindLocalFormulaColumns = (properties: PropDef[], databaseId = 'db'): DatabaseDef => {
    const draft: DatabaseDef = { properties, views: [] };
    const pages = [{ id: databaseId, title: 'Table', kind: 'database', database: draft }];
    return {
      ...draft,
      properties: properties.map((property) => {
        if (property.type === 'formula' && property.formula !== undefined) {
          return {
            ...property,
            formulaBindings: bindFormulaReferences(
              property.formula,
              databaseId,
              pages,
              property.formulaBindings ?? [],
            ),
          };
        }
        if (property.defaultFormula !== undefined) {
          return {
            ...property,
            defaultFormulaBindings: bindFormulaReferences(
              property.defaultFormula,
              databaseId,
              pages,
              property.defaultFormulaBindings ?? [],
            ),
          };
        }
        return property;
      }),
    };
  };

  it('materializes literal defaults once and lets explicit zero, false, and blank values win', () => {
    const properties: PropDef[] = [
      numberProperty('default-number', 'Default number', { fillMode: 'default', defaultValue: 12 }),
      { id: 'default-false', name: 'Default false', type: 'checkbox', options: [], fillMode: 'default', defaultValue: false },
      { id: 'default-null', name: 'Default null', type: 'text', options: [], fillMode: 'default', defaultValue: null },
      { id: 'explicit-number', name: 'Explicit number', type: 'number', options: [], fillMode: 'default', defaultValue: 12 },
      { id: 'explicit-false', name: 'Explicit false', type: 'checkbox', options: [], fillMode: 'default', defaultValue: true },
      { id: 'explicit-text', name: 'Explicit text', type: 'text', options: [], fillMode: 'default', defaultValue: 'fallback' },
      {
        id: 'explicit-list', name: 'Explicit list', type: 'multiSelect', options: [{ id: 'choice', name: 'Choice', color: 'blue' }],
        fillMode: 'default', defaultValue: ['choice'],
      },
    ];
    const database: DatabaseDef = { properties, views: [] };
    const parent = applyCommand(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database } as Partial<Command>),
    );
    if (!parent.ok) throw new Error(parent.error);

    const made = applyCommand(
      parent.value.state,
      create('row', 'db', {
        properties: { 'explicit-number': 0, 'explicit-false': false, 'explicit-text': '', 'explicit-list': [] },
      } as Partial<Command>),
    );
    if (!made.ok) throw new Error(made.error);
    const row = made.value.state.pages.row!;

    expect(row.properties).toMatchObject({
      'default-number': 12,
      'default-false': false,
      'default-null': null,
      'explicit-number': 0,
      'explicit-false': false,
      'explicit-text': '',
      'explicit-list': [],
    });
    for (const id of ['default-null', 'explicit-text', 'explicit-list'])
      expect(Object.hasOwn(row.properties, id)).toBe(true);

    const restored = run(made.value.state, { type: 'page.trash', id: 'row', now: 2 }, { type: 'page.restore', id: 'row' });
    expect(restored.pages.row?.properties).toEqual(row.properties);
    expect(restored.pages.row?.id).toBe('row');
  });

  it('materializes relation defaults from stable row IDs, current unique titles, and existing inverses', () => {
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'targets',
        inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['target'], relationLimit: 'single',
      }],
      views: [],
    };
    const state = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('target', 'targets', { title: 'Before rename' } as Partial<Command>),
      { type: 'page.rename', id: 'target', title: 'After rename', now: 2 },
    );

    const made = applyCommand(state, create('row', 'source', { title: 'Created source' } as Partial<Command>));
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.state.pages.row?.properties.linked).toEqual(['After rename']);
    expect(made.value.state.pages.target?.properties.back).toEqual(['Created source']);

    const explicitClear = applyCommand(
      made.value.state,
      create('cleared', 'source', { properties: { linked: null } } as Partial<Command>),
    );
    expect(explicitClear.ok).toBe(true);
    if (explicitClear.ok) {
      expect(Object.hasOwn(explicitClear.value.state.pages.cleared!.properties, 'linked')).toBe(true);
      expect(explicitClear.value.state.pages.cleared?.properties.linked).toBeNull();
      expect(explicitClear.value.state.pages.target?.properties.back).toEqual(['Created source']);
    }
    const explicitEmpty = applyCommand(
      made.value.state,
      create('empty', 'source', { properties: { linked: [] } } as Partial<Command>),
    );
    expect(explicitEmpty.ok).toBe(true);
    if (explicitEmpty.ok) {
      expect(explicitEmpty.value.state.pages.empty?.properties.linked).toEqual([]);
      expect(explicitEmpty.value.state.pages.target?.properties.back).toEqual(['Created source']);
    }

    const duplicate = applyCommand(
      made.value.state,
      create('homonym', 'targets', { title: 'After rename' } as Partial<Command>),
    );
    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    const rejected = applyCommand(duplicate.value.state, create('ambiguous', 'source'));
    expect(rejected.ok).toBe(false);
    expect(rejected.ok ? '' : rejected.error).toMatch(/not unique/i);
    expect(duplicate.value.state.pages.ambiguous).toBeUndefined();
    const { inversePropertyId: _inversePropertyId, ...withoutInverse } = sourceDatabase.properties[0]!;
    const nonReciprocal = {
      ...duplicate.value.state,
      pages: {
        ...duplicate.value.state.pages,
        source: {
          ...duplicate.value.state.pages.source!,
          database: { ...duplicate.value.state.pages.source!.database!, properties: [withoutInverse] },
        },
      },
    };
    const noInverseRejected = applyCommand(nonReciprocal, create('ambiguous-no-inverse', 'source'));
    expect(noInverseRejected.ok).toBe(false);
    expect(noInverseRejected.ok ? '' : noInverseRejected.error).toMatch(/not unique/i);
  });

  it('rejects missing, trashed, protected, or multiple single-relation default targets atomically', () => {
    const targetDatabase: DatabaseDef = { properties: [], views: [] };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'targets',
        fillMode: 'default', defaultRelationRowIds: ['target'], relationLimit: 'single',
      }],
      views: [],
    };
    const state = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('target', 'targets', { title: 'Target' } as Partial<Command>),
    );
    const missing: WorkspaceState = { ...state, pages: { ...state.pages, source: {
      ...state.pages.source!, database: { ...state.pages.source!.database!, properties: [
        { ...sourceDatabase.properties[0]!, defaultRelationRowIds: ['missing'] },
      ] },
    } } };
    const missingResult = applyCommand(missing, create('missing-row', 'source'));
    expect(missingResult.ok).toBe(false);
    expect(missingResult.ok ? '' : missingResult.error).toMatch(/missing|unavailable/i);
    expect(missing.pages['missing-row']).toBeUndefined();

    const protectedState: WorkspaceState = {
      ...state,
      pages: { ...state.pages, target: { ...state.pages.target!, encrypted: true } },
    };
    const protectedResult = applyCommand(protectedState, create('protected-row', 'source'));
    expect(protectedResult.ok).toBe(false);
    expect(protectedResult.ok ? '' : protectedResult.error).toMatch(/protected/i);
    expect(protectedState.pages['protected-row']).toBeUndefined();

    const protectedTableState: WorkspaceState = {
      ...state,
      pages: { ...state.pages, targets: { ...state.pages.targets!, encrypted: true } },
    };
    const protectedTableResult = applyCommand(protectedTableState, create('protected-table-row', 'source'));
    expect(protectedTableResult.ok).toBe(false);
    expect(protectedTableResult.ok ? '' : protectedTableResult.error).toMatch(/protected/i);
    expect(protectedTableState.pages['protected-table-row']).toBeUndefined();

    const trashedState = run(state, { type: 'page.trash', id: 'target', now: 5 });
    const trashedResult = applyCommand(trashedState, create('trashed-row', 'source'));
    expect(trashedResult.ok).toBe(false);
    expect(trashedResult.ok ? '' : trashedResult.error).toMatch(/missing|trashed/i);
    expect(trashedState.pages['trashed-row']).toBeUndefined();

    const cardinality: WorkspaceState = { ...state, pages: { ...state.pages, source: {
      ...state.pages.source!, database: { ...state.pages.source!.database!, properties: [
        { ...sourceDatabase.properties[0]!, defaultRelationRowIds: ['target', 'target2'] },
      ] },
    } } };
    const cardinalityResult = applyCommand(cardinality, create('multiple-row', 'source'));
    expect(cardinalityResult.ok).toBe(false);
    expect(cardinalityResult.ok ? '' : cardinalityResult.error).toMatch(/invalid|single/i);
    expect(cardinality.pages['multiple-row']).toBeUndefined();
  });

  it('rejects an invalid database.set relation default without dropping the column', () => {
    const relation: PropDef = {
      id: 'linked', name: 'Linked', type: 'relation', options: [], relation: 'targets',
      fillMode: 'default', defaultRelationRowIds: ['target'],
    };
    const state = run(
      emptyWorkspace(),
      create('source', null, { kind: 'database', database: { properties: [relation], views: [] } } as Partial<Command>),
    );
    const rejected = applyCommand(state, {
      type: 'database.set',
      id: 'source',
      now: 2,
      database: {
        properties: [{ ...relation, relationLimit: 'single', defaultRelationRowIds: ['target', 'other'] }],
        views: [],
      },
    });

    expect(rejected.ok).toBe(false);
    expect(rejected.ok ? '' : rejected.error).toMatch(/relation row default/i);
    expect(state.pages.source?.database?.properties).toEqual([relation]);
  });

  it('rejects broken inverse defaults and preserves occupied single inverses', () => {
    const targetDatabase: DatabaseDef = {
      properties: [],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Linked', type: 'relation', options: [], relation: 'targets',
        inversePropertyId: 'missing-back', fillMode: 'default', defaultRelationRowIds: ['target'],
      }],
      views: [],
    };
    const broken = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('target', 'targets', { title: 'Target' } as Partial<Command>),
    );
    const brokenResult = applyCommand(broken, create('broken-row', 'source'));
    expect(brokenResult.ok).toBe(false);
    expect(brokenResult.ok ? '' : brokenResult.error).toMatch(/inverse.*broken/i);
    expect(broken.pages['broken-row']).toBeUndefined();

    const inverseDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Back', type: 'relation', options: [], relation: 'source',
        inversePropertyId: 'linked', relationLimit: 'single',
      }],
      views: [],
    };
    const inverseSource: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Linked', type: 'relation', options: [], relation: 'targets',
        inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['target'],
      }],
      views: [],
    };
    const occupied = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: inverseDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: inverseSource } as Partial<Command>),
      create('target', 'targets', { title: 'Target', properties: { back: ['Old row'] } } as Partial<Command>),
      create('old-row', 'source', { title: 'Old row', properties: { linked: ['Target'] } } as Partial<Command>),
    );
    const occupiedResult = applyCommand(occupied, create('new-row', 'source', { title: 'New row' } as Partial<Command>));
    expect(occupiedResult.ok).toBe(false);
    expect(occupiedResult.ok ? '' : occupiedResult.error).toMatch(/single inverse relation is already occupied/i);
    expect(occupied.pages['new-row']).toBeUndefined();
    expect(occupied.pages['old-row']?.properties.linked).toEqual(['Target']);
    expect(occupied.pages.target?.properties.back).toEqual(['Old row']);
  });

  it('rejects relation defaults whose stored wikilink resolves to another row or is ambiguous', () => {
    const relationDatabase = (targetId?: string): DatabaseDef => ({
      properties: [{
        id: 'linked', name: 'Linked', type: 'relation', options: [],
        ...(targetId ? { relation: targetId } : {}),
        fillMode: 'default', defaultRelationRowIds: ['target'],
      }],
      views: [],
    });
    const untargeted = (title: string, otherTitle: string) => run(
      emptyWorkspace(),
      create('source', null, { kind: 'database', database: relationDatabase() } as Partial<Command>),
      create('other', null, { title: otherTitle } as Partial<Command>),
      create('target', null, { title } as Partial<Command>),
    );

    for (const [title, otherTitle] of [['Café', 'Cafe'], ['Alpha.md', 'Alpha']] as const) {
      const state = untargeted(title, otherTitle);
      const rejected = applyCommand(state, create('new-row', 'source'));
      expect(rejected.ok).toBe(false);
      expect(rejected.ok ? '' : rejected.error).toMatch(/not unique|represented as a relation link/i);
      expect(state.pages['new-row']).toBeUndefined();
    }

    const targetedState = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: { properties: [], views: [] } } as Partial<Command>),
      create('source', null, { kind: 'database', database: relationDatabase('targets') } as Partial<Command>),
      create('other', 'targets', { title: 'Alpha' } as Partial<Command>),
      create('target', 'targets', { title: 'Alpha|Beta' } as Partial<Command>),
    );
    const targetedResult = applyCommand(targetedState, create('targeted-new', 'source'));
    expect(targetedResult.ok).toBe(false);
    expect(targetedResult.ok ? '' : targetedResult.error).toMatch(/not unique|represented as a relation link/i);
    expect(targetedState.pages['targeted-new']).toBeUndefined();

    const inverseTargetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Back', type: 'relation', options: [], relation: 'inverse-source',
        inversePropertyId: 'linked',
      }],
      views: [],
    };
    const inverseSourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Linked', type: 'relation', options: [], relation: 'inverse-targets',
        inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['safe-target'],
      }],
      views: [],
    };
    const inverseState = run(
      emptyWorkspace(),
      create('inverse-targets', null, { kind: 'database', database: inverseTargetDatabase } as Partial<Command>),
      create('inverse-source', null, { kind: 'database', database: inverseSourceDatabase } as Partial<Command>),
      create('safe-target', 'inverse-targets', { title: 'Safe target' } as Partial<Command>),
    );
    const inverseResult = applyCommand(
      inverseState,
      create('pipe-source', 'inverse-source', { title: 'Alpha|Beta' } as Partial<Command>),
    );
    expect(inverseResult.ok).toBe(false);
    expect(inverseResult.ok ? '' : inverseResult.error).toMatch(/unique inverse relation link/i);
    expect(inverseState.pages['pipe-source']).toBeUndefined();
    expect(inverseState.pages['safe-target']?.properties.back).toBeUndefined();
  });

  it('materializes ID relation defaults before formulas and preserves the inverse diff', () => {
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Back', type: 'relation', options: [], relation: 'source', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [
        {
          id: 'linked', name: 'Linked', type: 'relation', options: [], relation: 'targets', inversePropertyId: 'back',
          fillMode: 'default', defaultRelationRowIds: ['target'],
        },
        {
          id: 'derived', name: 'Derived marker', type: 'text', options: [], fillMode: 'default',
          defaultFormula: 'if(prop("Linked"), "present", "missing")',
        },
      ],
      views: [],
    };
    const state = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('target', 'targets', { title: 'Target' } as Partial<Command>),
    );
    const made = applyCommand(state, create('new-row', 'source', { title: 'New row' } as Partial<Command>));
    expect(made.ok).toBe(true);
    if (made.ok) {
      expect(made.value.state.pages['new-row']?.properties).toMatchObject({ linked: ['Target'], derived: 'present' });
      expect(made.value.state.pages.target?.properties.back).toEqual(['New row']);
    }

    const explicitlySet = applyCommand(
      state,
      create('explicit-row', 'source', {
        title: 'Explicit row',
        properties: { linked: ['Target'] },
      } as Partial<Command>),
    );
    expect(explicitlySet.ok).toBe(true);
    if (explicitlySet.ok) {
      expect(explicitlySet.value.state.pages['explicit-row']?.properties).toMatchObject({
        linked: ['Target'],
        derived: 'present',
      });
      expect(explicitlySet.value.state.pages.target?.properties.back).toBeUndefined();
    }
  });

  it('applies multiple relation defaults to every selected target and inverse', () => {
    const targetDatabase: DatabaseDef = {
      properties: [{
        id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'source', inversePropertyId: 'linked',
      }],
      views: [],
    };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Targets', type: 'relation', options: [], relation: 'targets', inversePropertyId: 'back',
        fillMode: 'default', defaultRelationRowIds: ['first', 'second'],
      }],
      views: [],
    };
    const state = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('first', 'targets', { title: 'First target' } as Partial<Command>),
      create('second', 'targets', { title: 'Second target' } as Partial<Command>),
    );
    const made = applyCommand(state, create('row', 'source', { title: 'Multiple source' } as Partial<Command>));
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.state.pages.row?.properties.linked).toEqual(['First target', 'Second target']);
    expect(made.value.state.pages.first?.properties.back).toEqual(['Multiple source']);
    expect(made.value.state.pages.second?.properties.back).toEqual(['Multiple source']);
  });

  it('keeps legacy title-based relation defaults readable and materialized', () => {
    const targetDatabase: DatabaseDef = { properties: [], views: [] };
    const sourceDatabase: DatabaseDef = {
      properties: [{
        id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'targets', relationLimit: 'single',
        fillMode: 'default', defaultValue: ['Target row'],
      }],
      views: [],
    };
    const state = run(
      emptyWorkspace(),
      create('targets', null, { kind: 'database', database: targetDatabase } as Partial<Command>),
      create('source', null, { kind: 'database', database: sourceDatabase } as Partial<Command>),
      create('target-row', 'targets', { title: 'Target row' } as Partial<Command>),
    );
    const made = applyCommand(state, create('legacy-default', 'source'));
    expect(made.ok).toBe(true);
    if (made.ok) expect(made.value.state.pages['legacy-default']?.properties.linked).toEqual(['Target row']);
  });

  it('evaluates local calculated defaults against the creation snapshot and stable property IDs', () => {
    const oldName = numberProperty('input', 'Old');
    const firstFormula = 'prop("Old") + 3';
    const secondFormula = 'thisRow.Old * 3';
    const original: DatabaseDef = { properties: [oldName], views: [] };
    const pages = [{ id: 'db', title: 'Table', kind: 'database', database: original }];
    const firstBindings = bindFormulaReferences(firstFormula, 'db', pages);
    const secondBindings = bindFormulaReferences(secondFormula, 'db', pages);
    const renamed: PropDef = { ...oldName, name: 'Renamed' };
    const database: DatabaseDef = {
      properties: [
        renamed,
        numberProperty('first', 'First', {
          fillMode: 'default', defaultFormula: firstFormula, defaultFormulaBindings: firstBindings,
        }),
        numberProperty('second', 'Second', {
          fillMode: 'default', defaultFormula: secondFormula, defaultFormulaBindings: secondBindings,
        }),
        numberProperty('zero', 'Zero', { fillMode: 'default', defaultFormula: '0' }),
        { id: 'false', name: 'False', type: 'checkbox', options: [], fillMode: 'default', defaultFormula: 'false' },
        { id: 'null', name: 'Null', type: 'text', options: [], fillMode: 'default', defaultFormula: 'null' },
        numberProperty('created-at', 'Created at', { fillMode: 'default', defaultFormula: 'now()' }),
      ],
      views: [],
    };
    const parent = applyCommand(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database } as Partial<Command>),
    );
    if (!parent.ok) throw new Error(parent.error);
    const made = applyCommand(
      parent.value.state,
      create('row', 'db', { now: Date.UTC(2026, 10, 10), properties: { input: 4 } } as Partial<Command>),
    );
    if (!made.ok) throw new Error(made.error);
    expect(made.value.state.pages.row?.properties).toMatchObject({
      input: 4,
      first: 7,
      second: 12,
      zero: 0,
      false: false,
      null: null,
      'created-at': Date.UTC(2026, 10, 10),
    });
    expect(Object.hasOwn(made.value.state.pages.row!.properties, 'null')).toBe(true);
  });

  it('orders defaults through continuous local formula columns regardless of schema order', () => {
    const derived = numberProperty('derived', 'Derived', {
      fillMode: 'default',
      defaultFormula: 'thisRow.Middle + 1',
    });
    const middle: PropDef = {
      id: 'middle',
      name: 'Middle',
      type: 'formula',
      options: [],
      formula: 'If(IsBlank(thisRow.Basis), 2, thisRow.Basis * 2)',
    };
    const basis = numberProperty('basis', 'Basis', { fillMode: 'default', defaultFormula: '40 + 2' });

    for (const ordered of [[derived, middle, basis], [basis, middle, derived]]) {
      const database = bindLocalFormulaColumns(ordered);
      const parent = applyCommand(
        emptyWorkspace(),
        create('db', null, { kind: 'database', database } as Partial<Command>),
      );
      if (!parent.ok) throw new Error(parent.error);
      const made = applyCommand(parent.value.state, create('row', 'db'));
      if (!made.ok) throw new Error(made.error);
      expect(made.value.state.pages.row?.properties).toMatchObject({ basis: 42, derived: 85 });
    }
  });

  it('keeps the official formula dialect for continuous columns reached by a default', () => {
    const database = bindLocalFormulaColumns([
      {
        id: 'derived',
        name: 'Derived',
        type: 'text',
        options: [],
        fillMode: 'default',
        defaultFormula: 'thisRow.Joined',
      },
      { id: 'joined', name: 'Joined', type: 'formula', options: [], formula: 'join(" ", prop("A"), prop("B"))' },
      { id: 'a', name: 'A', type: 'text', options: [], fillMode: 'default', defaultValue: 'first' },
      { id: 'b', name: 'B', type: 'text', options: [], fillMode: 'default', defaultValue: 'second' },
    ]);
    const parent = applyCommand(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database } as Partial<Command>),
    );
    if (!parent.ok) throw new Error(parent.error);

    const made = applyCommand(parent.value.state, create('row', 'db'));

    if (!made.ok) throw new Error(made.error);
    expect(made.value.state.pages.row?.properties).toMatchObject({ a: 'first', b: 'second', derived: 'first second' });
  });

  it('detects a mixed default/formula cycle before creating the row', () => {
    const database = bindLocalFormulaColumns([
      numberProperty('derived', 'Derived', {
        fillMode: 'default',
        defaultFormula: 'thisRow.Middle + 1',
      }),
      {
        id: 'middle',
        name: 'Middle',
        type: 'formula',
        options: [],
        formula: 'thisRow.Basis + 1',
      },
      numberProperty('basis', 'Basis', {
        fillMode: 'default',
        defaultFormula: 'thisRow.Derived + 1',
      }),
    ]);
    const parent = applyCommand(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database } as Partial<Command>),
    );
    if (!parent.ok) throw new Error(parent.error);

    const result = applyCommand(parent.value.state, create('row', 'db'));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/cycle/i);
    expect(parent.value.state.pages.row).toBeUndefined();
  });

  it('refuses rollups hidden behind continuous formula branches and dynamic local property references', () => {
    const remoteDatabase: DatabaseDef = {
      properties: [numberProperty('amount', 'Amount')],
      views: [],
    };
    const remote = applyCommand(
      emptyWorkspace(),
      create('remote', null, { kind: 'database', database: remoteDatabase } as Partial<Command>),
    );
    if (!remote.ok) throw new Error(remote.error);
    const withRemoteRow = applyCommand(remote.value.state, create('remote-row', 'remote', { properties: { amount: 10 } } as Partial<Command>));
    if (!withRemoteRow.ok) throw new Error(withRemoteRow.error);
    const relation: PropDef = {
      id: 'linked',
      name: 'Linked',
      type: 'relation',
      options: [],
      relation: 'remote',
      relationLimit: 'multiple',
    };
    const rolled: PropDef = {
      id: 'rolled',
      name: 'Rolled',
      type: 'formula',
      options: [],
      formula: 'rollup("Linked", "Amount", "sum")',
    };
    const middle: PropDef = {
      id: 'middle',
      name: 'Middle',
      type: 'formula',
      options: [],
      formula: 'If(prop("Rolled"), 20, 2)',
    };
    const derived = numberProperty('derived', 'Derived', {
      fillMode: 'default',
      defaultFormula: 'thisRow.Middle + 1',
    });
    const rollupDatabase = bindLocalFormulaColumns([derived, middle, rolled, relation]);
    const local = applyCommand(
      withRemoteRow.value.state,
      create('db', null, { kind: 'database', database: rollupDatabase } as Partial<Command>),
    );
    if (!local.ok) throw new Error(local.error);
    const rollupAttempt = applyCommand(
      local.value.state,
      create('rollup-row', 'db', { properties: { linked: ['remote-row'] } } as Partial<Command>),
    );
    expect(rollupAttempt.ok).toBe(false);
    if (!rollupAttempt.ok) expect(rollupAttempt.error).toMatch(/rollup.*unavailable/i);
    expect(local.value.state.pages['rollup-row']).toBeUndefined();

    const dynamicDatabase = bindLocalFormulaColumns([
      derived,
      {
        id: 'middle',
        name: 'Middle',
        type: 'formula',
        options: [],
        formula: 'prop(concat("Ba", "sis")) * 2',
      },
      numberProperty('basis', 'Basis', { fillMode: 'default', defaultValue: 42 }),
    ], 'dynamic-db');
    const dynamicParent = applyCommand(
      emptyWorkspace(),
      create('dynamic-db', null, { kind: 'database', database: dynamicDatabase } as Partial<Command>),
    );
    if (!dynamicParent.ok) throw new Error(dynamicParent.error);
    const dynamicAttempt = applyCommand(dynamicParent.value.state, create('dynamic-row', 'dynamic-db'));
    expect(dynamicAttempt.ok).toBe(false);
    if (!dynamicAttempt.ok) expect(dynamicAttempt.error).toMatch(/dynamic property reference/i);
    expect(dynamicParent.value.state.pages['dynamic-row']).toBeUndefined();
  });

  it('refuses unsupported defaults atomically, while an explicitly supplied blank bypasses them', () => {
    const db: DatabaseDef = {
      properties: [
        numberProperty('external', 'External', {
          fillMode: 'default',
          defaultFormula: 'MissingTable.Amount',
          defaultFormulaBindings: [{ start: 0, end: 12, source: 'MissingTable', kind: 'database', databaseId: 'missing' }],
        }),
      ],
      views: [],
    };
    const parent = applyCommand(
      emptyWorkspace(),
      create('db', null, { kind: 'database', database: db } as Partial<Command>),
    );
    if (!parent.ok) throw new Error(parent.error);
    const before = parent.value.state;
    const rejected = applyCommand(before, create('row', 'db'));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toMatch(/outside this table|database/i);
    expect(before.pages.row).toBeUndefined();

    const explicit = applyCommand(before, create('row', 'db', { properties: { external: null } } as Partial<Command>));
    expect(explicit.ok).toBe(true);
    if (explicit.ok) expect(Object.hasOwn(explicit.value.state.pages.row!.properties, 'external')).toBe(true);
  });
});

describe('archive', () => {
  const base = () => run(emptyWorkspace(), create('a'), create('b', 'a'));

  it('archives a page and brings it back', () => {
    const archived = run(base(), { type: 'page.setArchived', id: 'b', now: 5 });
    expect(archivedPages(archived.pages).map((page) => page.id)).toEqual(['b']);
    expect(livePages(archived.pages)).toHaveLength(2);
    const back = run(archived, { type: 'page.setArchived', id: 'b', now: null });
    expect(archivedPages(back.pages)).toHaveLength(0);
  });

  it('leaves archived pages inside the trash out of the archive', () => {
    const state = run(
      base(),
      { type: 'page.setArchived', id: 'b', now: 5 },
      { type: 'page.trash', id: 'a', now: 6 },
    );
    expect(archivedPages(state.pages)).toHaveLength(0);
  });
});

describe('trash', () => {
  const base = () => run(emptyWorkspace(), create('a'), create('b', 'a'), create('c', 'b'));

  it('hides a trashed page and its subpages', () => {
    const state = run(base(), { type: 'page.trash', id: 'a', now: 5 });
    expect(livePages(state.pages)).toHaveLength(0);
    expect(isEffectivelyTrashed(state.pages, 'c')).toBe(true);
  });

  it('restores a page to its original parent', () => {
    const state = run(base(), { type: 'page.trash', id: 'b', now: 5 }, { type: 'page.restore', id: 'b' });
    expect(state.pages.b!.parentId).toBe('a');
    expect(livePages(state.pages)).toHaveLength(3);
  });

  it('restores to the top level when the parent is still trashed', () => {
    const state = run(
      base(),
      { type: 'page.trash', id: 'b', now: 5 },
      { type: 'page.trash', id: 'a', now: 6 },
      { type: 'page.restore', id: 'b' },
    );
    expect(state.pages.b!.parentId).toBeNull();
    expect(isEffectivelyTrashed(state.pages, 'c')).toBe(false);
  });

  it('only deletes permanently from the trash, including subpages', () => {
    const state = base();
    expect(applyCommand(state, { type: 'page.deleteForever', id: 'a' }).ok).toBe(false);
    const deleted = run(
      state,
      { type: 'page.trash', id: 'a', now: 1 },
      { type: 'page.deleteForever', id: 'a' },
    );
    expect(Object.keys(deleted.pages)).toEqual([]);
    expect(Object.keys(deleted.docs)).toEqual([]);
  });

  it('empties the trash and keeps live pages', () => {
    const state = run(base(), create('d'), { type: 'page.trash', id: 'b', now: 1 }, { type: 'trash.empty' });
    expect(Object.keys(state.pages).sort()).toEqual(['a', 'd']);
  });

  it('cannot create pages inside a trashed page', () => {
    const state = run(base(), { type: 'page.trash', id: 'a', now: 1 });
    expect(applyCommand(state, create('x', 'b')).ok).toBe(false);
  });
});

describe('content', () => {
  it('stores valid documents and rejects invalid ones without changing state', () => {
    const state = run(emptyWorkspace(), create('a'));
    const next = run(state, { type: 'page.setDoc', id: 'a', doc: paragraph('hello'), now: 9 });
    expect(next.docs.a).toEqual(paragraph('hello'));
    const bad = applyCommand(next, {
      type: 'page.setDoc',
      id: 'a',
      doc: { type: 'paragraph' } as DocNode,
      now: 10,
    });
    expect(bad.ok).toBe(false);
    expect(next.docs.a).toEqual(paragraph('hello'));
  });

  it('toggles a checklist item by index', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
      ],
    };
    const state = run(emptyWorkspace(), create('a', null, { doc } as Partial<Command>), {
      type: 'task.setChecked',
      pageId: 'a',
      index: 1,
      checked: true,
      now: 3,
    });
    const items = state.docs.a!.content![0]!.content!;
    expect(items.map((item) => item.attrs?.checked)).toEqual([false, true]);
    expect(
      applyCommand(state, { type: 'task.setChecked', pageId: 'a', index: 7, checked: true, now: 3 }).ok,
    ).toBe(false);
  });

  it('duplicates a page next to the original with copied content', () => {
    const state = run(
      emptyWorkspace(),
      create('a'),
      create('b'),
      { type: 'page.setDoc', id: 'a', doc: paragraph('x'), now: 2 },
      { type: 'page.duplicate', id: 'a', newId: 'a2', now: 3 },
    );
    expect(childrenOf(state.pages, null).map((p) => p.id)).toEqual(['a', 'a2', 'b']);
    expect(state.pages.a2!.title).toBe('a (copy)');
    expect(state.docs.a2).toEqual(paragraph('x'));
    expect(state.docs.a2).not.toBe(state.docs.a);
  });
});

describe('robustness', () => {
  const junk: unknown[] = [
    null,
    undefined,
    0,
    -1,
    NaN,
    Infinity,
    '',
    '../../x',
    {},
    [],
    'a'.repeat(5000),
    { type: 'doc' },
  ];

  it('never throws on hostile command parameters', () => {
    const state = run(emptyWorkspace(), create('a'), create('b', 'a'));
    const types: Command['type'][] = [
      'page.create',
      'page.rename',
      'page.setIcon',
      'page.move',
      'page.duplicate',
      'page.setDoc',
      'page.setFavorite',
      'page.markOpened',
      'page.trash',
      'page.restore',
      'page.deleteForever',
      'trash.empty',
      'task.setChecked',
      'pages.insert',
    ];
    for (const type of types) {
      for (const value of junk) {
        const command = {
          type,
          id: value,
          newId: value,
          parentId: value,
          pageId: value,
          title: value,
          icon: value,
          doc: value,
          index: value,
          now: value,
          pages: value,
          docs: value,
          checked: value,
        } as unknown as Command;
        expect(() => applyCommand(state, command)).not.toThrow();
      }
    }
    expect(applyCommand(state, { type: 'nope' } as unknown as Command).ok).toBe(false);
  });

  it('survives a corrupted parent cycle in stored data', () => {
    const state = run(emptyWorkspace(), create('a'), create('b'));
    const corrupted: WorkspaceState = {
      ...state,
      pages: { a: { ...state.pages.a!, parentId: 'b' }, b: { ...state.pages.b!, parentId: 'a' } },
    };
    expect(() => livePages(corrupted.pages)).not.toThrow();
    expect(applyCommand(corrupted, { type: 'page.move', id: 'a', parentId: null }).ok).toBe(true);
  });
});

describe('page icons', () => {
  it('take a picture of your own or a flat icon with a long name', async () => {
    const { applyCommand } = await import('./commands');
    const { emptyWorkspace } = await import('./model');
    const made = applyCommand(emptyWorkspace(), { type: 'page.create', id: 'p', parentId: null, now: 1 });
    if (!made.ok) throw new Error(made.error);
    for (const icon of ['emoji:my_company_logo_2026', 'icon:calendar-check:fill:green']) {
      const set = applyCommand(made.value.state, { type: 'page.setIcon', id: 'p', icon, now: 2 });
      expect(set.ok).toBe(true);
    }
  });

  it('accepts legacy file icons beyond the general limit without widening other formats', () => {
    const made = applyCommand(emptyWorkspace(), { type: 'page.create', id: 'p', parentId: null, now: 1 });
    if (!made.ok) throw new Error(made.error);
    const icon = encodeFileIcon(`attachments/${'a'.repeat(44)}`, '#3B82F6')!;
    const set = applyCommand(made.value.state, { type: 'page.setIcon', id: 'p', icon, now: 2 });
    expect(set.ok && set.value.state.pages.p?.icon).toBe(icon);

    const unsupported = applyCommand(made.value.state, {
      type: 'page.setIcon',
      id: 'p',
      icon: `icon:${'a'.repeat(70)}`,
      now: 3,
    });
    expect(unsupported).toMatchObject({ ok: false, error: 'Invalid page icon.' });
  });
});
