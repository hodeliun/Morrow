import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import type { Command } from './commands';
import { markdownToDoc } from './markdown/parse';
import { normalizeDatabase } from './migrations';
import { encodePolarisDadosViewMarker } from './polarisDadosView';
import { planPropertyConversion, previewPropertyConversion } from './propertyConversion';
import type { DatabaseDef, PageMeta, PropDef, WorkspaceState } from './model';
import { findUnrepresentablePageContent } from './vault/compatibility';
import { composeFrontmatter, managedFrontmatter, readPageText, renderPageText } from './vault/pageFile';

function applyOrThrow(state: WorkspaceState, command: Command): WorkspaceState {
  const result = applyCommand(state, command);
  if (!result.ok) throw new Error(result.error);
  return result.value.state;
}

let seq = 0;
const newId = () => `conv-id-${++seq}`;

function makeRow(id: string, title: string, properties: Record<string, unknown>, encrypted = false): PageMeta {
  return {
    id,
    parentId: 'db-1',
    title,
    icon: null,
    kind: 'page',
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    trashedAt: null,
    archivedAt: null,
    hideTasks: false,
    favorite: false,
    dailyDate: null,
    lastOpenedAt: null,
    tags: [],
    properties: properties as PageMeta['properties'],
    extra: {},
    database: null,
    cover: null,
    coverPosition: 50,
    encrypted,
  };
}

describe('E003-G61 (#371 · PAR-012): pure propertyConversion preview & planning', () => {
  it('classifies text -> number with valid numbers, empty rows, and incompatible text values', () => {
    const sourceProp: PropDef = { id: 'amount', name: 'Amount', type: 'text', options: [], icon: 'icon:coins' };
    const rows = [
      makeRow('r1', 'Alpha', { amount: '42' }),
      makeRow('r2', 'Beta', { amount: '1,250.5' }),
      makeRow('r3', 'Gamma', { amount: '' }),
      makeRow('r4', 'Delta', { amount: 'abc' }),
    ];

    const preview = previewPropertyConversion({
      sourceProp,
      targetType: 'number',
      rows,
      newId,
    });

    expect(preview.totalRows).toBe(4);
    expect(preview.nonEmptyCount).toBe(3);
    expect(preview.convertedCount).toBe(2);
    expect(preview.emptyCount).toBe(1);
    expect(preview.incompatibleCount).toBe(1);
    expect(preview.hasLoss).toBe(true);
    expect(preview.requiresConfirmation).toBe(true);
    expect(preview.canApply).toBe(true);
    expect(preview.blocker).toBeNull();
    expect(preview.targetProp.icon).toBe('icon:coins');
    expect(preview.rows[0]).toMatchObject({
      status: 'converted',
      beforeLabel: '42',
      afterValue: 42,
      afterLabel: '42',
    });
    expect(preview.rows[1]).toMatchObject({
      status: 'converted',
      afterValue: 1250.5,
    });
    expect(preview.rows[2]).toMatchObject({ status: 'empty', afterValue: null });
    expect(preview.rows[3]).toMatchObject({
      status: 'incompatible',
      beforeLabel: 'abc',
      afterValue: null,
      reason: 'invalid-number',
    });
    expect(preview.samples.some((sample) => sample.beforeLabel === 'abc' && sample.status === 'incompatible')).toBe(
      true,
    );
  });

  it('refuses text -> number when all non-empty rows are incompatible (e.g. "abc", "xyz")', () => {
    const sourceProp: PropDef = { id: 'note', name: 'Note', type: 'text', options: [] };
    const rows = [makeRow('r1', 'One', { note: 'abc' }), makeRow('r2', 'Two', { note: '' })];

    const preview = previewPropertyConversion({
      sourceProp,
      targetType: 'number',
      rows,
      newId,
    });

    expect(preview.convertedCount).toBe(0);
    expect(preview.incompatibleCount).toBe(1);
    expect(preview.canApply).toBe(false);
    expect(preview.blocker).toBe('all-incompatible');
  });

  it('classifies text -> date and rejects invalid calendar dates', () => {
    const sourceProp: PropDef = { id: 'due', name: 'Due', type: 'text', options: [] };
    const rows = [
      makeRow('r1', 'Valid', { due: '2026-11-20' }),
      makeRow('r2', 'InvalidDay', { due: '2026-02-30' }),
      makeRow('r3', 'Text', { due: 'next week' }),
    ];

    const preview = previewPropertyConversion({
      sourceProp,
      targetType: 'date',
      rows,
      newId,
    });

    expect(preview.convertedCount).toBe(1);
    expect(preview.incompatibleCount).toBe(2);
    expect(preview.canApply).toBe(true);
    expect(preview.rows[0]).toMatchObject({ status: 'converted', afterValue: '2026-11-20' });
    expect(preview.rows[1]).toMatchObject({ status: 'incompatible', reason: 'invalid-date' });
    expect(preview.rows[2]).toMatchObject({ status: 'incompatible', reason: 'invalid-date' });
  });

  it('handles select -> multiSelect, multiSelect -> select truncation loss, and select -> text', () => {
    const selectProp: PropDef = {
      id: 'stage',
      name: 'Stage',
      type: 'select',
      options: [
        { id: 'todo', name: 'Todo', color: 'gray' },
        { id: 'done', name: 'Done', color: 'green' },
      ],
    };
    const rowsSelect = [makeRow('r1', 'A', { stage: 'done' })];

    const toMulti = previewPropertyConversion({
      sourceProp: selectProp,
      targetType: 'multiSelect',
      rows: rowsSelect,
      newId,
    });
    expect(toMulti.convertedCount).toBe(1);
    expect(toMulti.incompatibleCount).toBe(0);
    expect(toMulti.rows[0]?.afterValue).toEqual(['done']);

    const toText = previewPropertyConversion({
      sourceProp: selectProp,
      targetType: 'text',
      rows: rowsSelect,
      newId,
    });
    expect(toText.convertedCount).toBe(1);
    expect(toText.rows[0]?.afterValue).toBe('Done');

    const multiProp: PropDef = { ...selectProp, type: 'multiSelect' };
    const rowsMulti = [
      makeRow('r1', 'Single', { stage: ['todo'] }),
      makeRow('r2', 'Multiple', { stage: ['todo', 'done'] }),
    ];
    const multiToSingle = previewPropertyConversion({
      sourceProp: multiProp,
      targetType: 'select',
      rows: rowsMulti,
      newId,
    });
    expect(multiToSingle.convertedCount).toBe(1);
    expect(multiToSingle.incompatibleCount).toBe(1);
    expect(multiToSingle.hasLoss).toBe(true);
    expect(multiToSingle.rows[1]).toMatchObject({
      status: 'incompatible',
      afterValue: 'todo',
      reason: 'multiple-options-truncated',
    });
  });

  it('blocks conversion to formula when non-empty manual values would be lost, and allows when rows are empty', () => {
    const textProp: PropDef = { id: 'notes', name: 'Notes', type: 'text', options: [] };
    const filled = previewPropertyConversion({
      sourceProp: textProp,
      targetType: 'formula',
      rows: [makeRow('r1', 'Row 1', { notes: 'Manual text' })],
      newId,
    });
    expect(filled.incompatibleCount).toBe(1);
    expect(filled.canApply).toBe(false);
    expect(filled.blocker).toBe('all-incompatible');

    const empty = previewPropertyConversion({
      sourceProp: textProp,
      targetType: 'formula',
      rows: [makeRow('r1', 'Row 1', {})],
      newId,
    });
    expect(empty.canApply).toBe(true);
    expect(empty.hasLoss).toBe(false);
  });

  it('refuses conversion on #357 protected rows/databases, refuses unconfirmed loss, and reports view/formula impact', () => {
    let state: WorkspaceState = { pages: {}, docs: {} };
    const dbDef: DatabaseDef = {
      properties: [
        { id: 'score', name: 'Score', type: 'text', options: [], wrap: true, description: 'Numeric score' },
        { id: 'bonus', name: 'Bonus', type: 'formula', options: [], formula: 'prop("Score")' },
      ],
      views: [
        {
          id: 'tbl',
          name: 'Table',
          type: 'table',
          filters: [{ id: 'f1', prop: 'score', op: 'notEmpty', value: '' }],
          sorts: [],
          groupBy: null,
          dateProp: null,
          hidden: [],
        },
      ],
    };
    state = applyOrThrow(state, {
      type: 'page.create',
      id: 'db-1',
      parentId: null,
      kind: 'database',
      title: 'DB',
      now: 1,
    });
    state = applyOrThrow(state, { type: 'database.set', id: 'db-1', database: dbDef, now: 2 });
    state = applyOrThrow(state, {
      type: 'page.create',
      id: 'row-1',
      parentId: 'db-1',
      title: 'Row 1',
      properties: { score: '100' },
      now: 3,
    });
    state = applyOrThrow(state, {
      type: 'page.create',
      id: 'row-2',
      parentId: 'db-1',
      title: 'Row 2',
      properties: { score: 'bad' },
      now: 4,
    });
    state = applyOrThrow(state, {
      type: 'page.create',
      id: 'host-1',
      parentId: null,
      title: 'Host',
      doc: markdownToDoc(
        encodePolarisDadosViewMarker({
          version: 1,
          viewId: 'lv-1',
          sourceDatabaseId: 'db-1',
          title: 'Linked',
          columnOrder: ['score'],
          filter: null,
        }),
      ),
      now: 5,
    });

    // 1. Protected row (#357) refuses conversion
    const blocked = planPropertyConversion({
      state,
      databaseId: 'db-1',
      propertyId: 'score',
      targetType: 'number',
      newId,
      now: 10,
      confirmLoss: true,
      protectedRowIds: new Set(['row-2']),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.blocker).toBe('protected');

    // 2. Partial loss without confirmLoss refuses conversion
    const unconfirmed = planPropertyConversion({
      state,
      databaseId: 'db-1',
      propertyId: 'score',
      targetType: 'number',
      newId,
      now: 10,
      confirmLoss: false,
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) {
      expect(unconfirmed.blocker).toBe('loss-unconfirmed');
      expect(unconfirmed.preview?.impact?.sourceViews).toHaveLength(1);
      expect(unconfirmed.preview?.impact?.formulas).toHaveLength(1);
      expect(unconfirmed.preview?.impact?.linkedViews).toHaveLength(1);
    }

    // 3. Confirmed conversion cleans wrap (text-only) and produces atomic commands
    const confirmed = planPropertyConversion({
      state,
      databaseId: 'db-1',
      propertyId: 'score',
      targetType: 'number',
      newId,
      now: 11,
      confirmLoss: true,
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.preview.targetProp.wrap).toBeUndefined();
      expect(confirmed.preview.targetProp.description).toBe('Numeric score');
      expect(confirmed.commands[0]).toMatchObject({ type: 'database.set', id: 'db-1' });
      expect(confirmed.commands.slice(1)).toEqual([
        { type: 'page.setProperties', id: 'row-1', now: 11, values: { score: 100 } },
        { type: 'page.setProperties', id: 'row-2', now: 11, values: { score: null } },
      ]);
    }
  });

  it('persists icon, description, currency and timezone in YAML omitting defaults and enforces #357 guards', () => {
    const dbPage: PageMeta = {
      id: 'db-meta',
      parentId: null,
      title: 'Budget',
      icon: null,
      kind: 'database',
      order: 0,
      createdAt: 1,
      updatedAt: 1,
      trashedAt: null,
      archivedAt: null,
      hideTasks: false,
      favorite: false,
      dailyDate: null,
      lastOpenedAt: null,
      tags: [],
      properties: {},
      extra: {},
      database: {
        properties: [
          {
            id: 'cost',
            name: 'Cost',
            type: 'number',
            options: [],
            icon: 'icon:coins',
            description: 'Total cost in BRL',
            display: 'currency',
            currency: 'BRL',
          },
          {
            id: 'deadline',
            name: 'Deadline',
            type: 'date',
            options: [],
            icon: 'icon:calendar',
            description: 'Target due date',
            timezone: 'America/Sao_Paulo',
          },
          {
            id: 'plain',
            name: 'Plain',
            type: 'text',
            options: [],
          },
        ],
        views: [],
      },
      cover: null,
      coverPosition: 50,
      encrypted: false,
    };

    const frontmatter = composeFrontmatter(managedFrontmatter(dbPage, 'Budget', null), {}, null, dbPage);
    const rendered = renderPageText(frontmatter, null, '# Budget\n');
    expect(findUnrepresentablePageContent(rendered)).toBeNull();
    expect(rendered).toContain('icon: icon:coins');
    expect(rendered).toContain('description: Total cost in BRL');
    expect(rendered).toContain('display: currency');
    expect(rendered).toContain('currency: BRL');
    expect(rendered).toContain('timezone: America/Sao_Paulo');

    const reparsed = readPageText(rendered);
    expect(reparsed.database?.properties[0]).toMatchObject({
      icon: 'icon:coins',
      description: 'Total cost in BRL',
      display: 'currency',
      currency: 'BRL',
    });
    expect(reparsed.database?.properties[1]).toMatchObject({
      icon: 'icon:calendar',
      description: 'Target due date',
      timezone: 'America/Sao_Paulo',
    });

    // Omitting defaults produces clean 2.3.0-compatible YAML without new keys
    const defaultDbPage: PageMeta = {
      ...dbPage,
      database: normalizeDatabase({
        properties: [{ id: 'plain', name: 'Plain', type: 'text', options: [], icon: '  ', description: '' }],
        views: [],
      }),
    };
    const defaultYaml = renderPageText(
      composeFrontmatter(managedFrontmatter(defaultDbPage, 'Budget', null), {}, null, defaultDbPage),
      null,
      '# Budget\n',
    );
    expect(defaultYaml).not.toContain('icon:');
    expect(defaultYaml).not.toContain('description:');
    expect(defaultYaml).not.toContain('currency:');
    expect(defaultYaml).not.toContain('timezone:');
    expect(findUnrepresentablePageContent(defaultYaml)).toBeNull();

    // #357 rejects invalid currency or timezone on non-matching types
    const invalidTimezone = `---\nkind: database\ndatabase:\n  properties:\n    - id: n\n      name: N\n      type: text\n      timezone: UTC\n  views: []\n---\n`;
    expect(findUnrepresentablePageContent(invalidTimezone)).toMatch(/timezone/i);

    const invalidCurrency = `---\nkind: database\ndatabase:\n  properties:\n    - id: d\n      name: D\n      type: number\n      currency: INVALID\n  views: []\n---\n`;
    expect(findUnrepresentablePageContent(invalidCurrency)).toMatch(/currency/i);
  });
});
