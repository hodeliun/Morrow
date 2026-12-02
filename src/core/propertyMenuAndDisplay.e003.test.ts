import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import {
  databaseRowLabel,
  insertPropertyInDatabase,
  planDuplicateProperty,
  TITLE_PROP,
  titleColumnLabel,
  titleLabelMatchesProperty,
  viewColumns,
} from './database';
import { normalizeDatabase } from './migrations';
import { newPageMeta } from './model';
import type { DatabaseDef, PropDef, WorkspaceState } from './model';
import { findUnrepresentablePageContent } from './vault/compatibility';
import { managedFrontmatter, readPageText, renderPageText } from './vault/pageFile';

const textProp = (id: string, name: string): PropDef => ({ id, name, type: 'text', options: [] });
const selectProp = (id: string, name: string): PropDef => ({
  id,
  name,
  type: 'select',
  options: [
    { id: 'opt-open', name: 'Open', color: 'blue' },
    { id: 'opt-done', name: 'Done', color: 'green' },
  ],
});

describe('E003-G61 (#369) core schema, titleLabel, displayPropertyId, insert & duplicate', () => {
  it('resolves titleLabel and displayPropertyId while keeping row page.title and page.id intact', () => {
    const database: DatabaseDef = {
      titleLabel: 'Projeto',
      displayPropertyId: 'code',
      properties: [textProp('code', 'Code'), selectProp('status', 'Status')],
      views: [{ id: 'v1', name: 'Table', type: 'table', filters: [], sorts: [], groupBy: null, dateProp: null, hidden: [] }],
    };
    const db = newPageMeta({ id: 'db-1', parentId: null, title: 'Projects', kind: 'database', database });
    const r1 = newPageMeta({
      id: 'row-1',
      parentId: 'db-1',
      title: 'Alpha Task',
      properties: { code: 'PRJ-01', status: 'opt-done' },
    });
    const r2 = newPageMeta({
      id: 'row-2',
      parentId: 'db-1',
      title: 'Beta Task',
      properties: { code: '', status: 'opt-open' },
    });
    const state: WorkspaceState = { pages: { 'db-1': db, 'row-1': r1, 'row-2': r2 }, docs: {} };

    expect(titleColumnLabel(database, 'Name')).toBe('Projeto');
    expect(titleColumnLabel(undefined, 'Name')).toBe('Name');
    expect(titleLabelMatchesProperty(database, '  STATUS ')).toBe(true);
    expect(titleLabelMatchesProperty(database, 'Projeto')).toBe(false);

    // displayPropertyId resolves formatted property value with fallback to displayTitle(row)
    expect(databaseRowLabel(state, r1)).toBe('PRJ-01');
    expect(databaseRowLabel(state, r2)).toBe('Beta Task');
    expect(databaseRowLabel(state, r1, 'status')).toBe('Done');
    // Underlying row.id and row.title are untouched
    expect(r1.id).toBe('row-1');
    expect(r1.title).toBe('Alpha Task');

    // Restoring displayPropertyId to null omits it cleanly and restores page title display
    const restored = applyCommand(state, {
      type: 'database.set',
      id: 'db-1',
      now: 10,
      database: { ...database, displayPropertyId: null, titleLabel: '   ' },
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.state.pages['db-1']?.database?.displayPropertyId).toBeUndefined();
    expect(restored.value.state.pages['db-1']?.database?.titleLabel).toBeUndefined();
    expect(databaseRowLabel(restored.value.state, restored.value.state.pages['row-1']!)).toBe('Alpha Task');
  });

  it('omits defaults in YAML round-trip and enforces compatibility checks (#357)', () => {
    const dbPage = newPageMeta({
      id: 'db-1',
      parentId: null,
      title: 'Projects',
      kind: 'database',
      database: {
        titleLabel: 'Projeto',
        displayPropertyId: 'code',
        properties: [textProp('code', 'Code')],
        views: [],
      },
    });
    const withCustom = renderPageText(
      Object.fromEntries(managedFrontmatter(dbPage, 'Projects', null)),
      null,
      '# Projects\n',
    );
    expect(withCustom).toContain('titleLabel: Projeto');
    expect(withCustom).toContain('displayPropertyId: code');
    expect(findUnrepresentablePageContent(withCustom)).toBeNull();
    expect(readPageText(withCustom).database).toMatchObject({
      titleLabel: 'Projeto',
      displayPropertyId: 'code',
    });

    const defaultDbPage = newPageMeta({
      ...dbPage,
      database: { properties: [textProp('code', 'Code')], views: [] },
    });
    const withoutCustom = renderPageText(
      Object.fromEntries(managedFrontmatter(defaultDbPage, 'Projects', null)),
      null,
      '# Projects\n',
    );
    expect(withoutCustom).not.toContain('titleLabel');
    expect(withoutCustom).not.toContain('displayPropertyId');

    expect(
      normalizeDatabase({
        titleLabel: '   ',
        displayPropertyId: 'nonexistent',
        properties: [textProp('code', 'Code')],
        views: [],
      }),
    ).toEqual({ properties: [textProp('code', 'Code')], views: [] });
  });

  it('inserts columns left/right in exact position and duplicates with or without values in one batch', () => {
    const baseDb: DatabaseDef = {
      properties: [textProp('code', 'Code'), selectProp('status', 'Status')],
      views: [
        {
          id: 'v1',
          name: 'Table',
          type: 'table',
          filters: [],
          sorts: [],
          groupBy: null,
          dateProp: null,
          hidden: [],
          columns: [TITLE_PROP, 'code', 'status'],
        },
      ],
    };

    const insertedBeforeCode = insertPropertyInDatabase(
      baseDb,
      'code',
      'before',
      textProp('owner', 'Owner'),
      'v1',
    );
    expect(insertedBeforeCode.properties.map((p) => p.id)).toEqual(['code', 'owner', 'status'].includes('owner') ? ['owner', 'code', 'status'] : []);
    expect(viewColumns(insertedBeforeCode.views[0]!, insertedBeforeCode.properties).map((c) => (c === TITLE_PROP ? TITLE_PROP : c.id))).toEqual([
      TITLE_PROP,
      'owner',
      'code',
      'status',
    ]);

    const insertedLeftOfTitle = insertPropertyInDatabase(
      baseDb,
      TITLE_PROP,
      'before',
      textProp('lead', 'Lead'),
      'v1',
    );
    expect(viewColumns(insertedLeftOfTitle.views[0]!, insertedLeftOfTitle.properties).map((c) => (c === TITLE_PROP ? TITLE_PROP : c.id))).toEqual([
      'lead',
      TITLE_PROP,
      'code',
      'status',
    ]);

    const db = newPageMeta({ id: 'db-1', parentId: null, title: 'Projects', kind: 'database', database: baseDb });
    const r1 = newPageMeta({
      id: 'r1',
      parentId: 'db-1',
      title: 'Alpha',
      properties: { code: 'PRJ-1', status: 'opt-done' },
      extra: { legacyKey: 'keep-me' },
    });
    const r2 = newPageMeta({
      id: 'r2',
      parentId: 'db-1',
      title: 'Beta',
      properties: { status: 'opt-open' },
    });
    const state: WorkspaceState = { pages: { 'db-1': db, r1, r2 }, docs: {} };

    // Duplicate structure only
    const emptyPlan = planDuplicateProperty(state, 'db-1', 'status', 'status_copy', false, 20, '(cópia)')!;
    expect(emptyPlan).not.toBeNull();
    expect(emptyPlan.property.name).toBe('Status (cópia)');
    expect(emptyPlan.commands).toHaveLength(1);

    // Duplicate with values
    const withValuesPlan = planDuplicateProperty(state, 'db-1', 'status', 'status_copy2', true, 21, '(cópia)')!;
    expect(withValuesPlan).not.toBeNull();
    expect(withValuesPlan.commands).toHaveLength(3); // database.set + 2 rows
    let next = state;
    for (const cmd of withValuesPlan.commands) {
      const res = applyCommand(next, cmd);
      expect(res.ok).toBe(true);
      if (res.ok) next = res.value.state;
    }
    expect(next.pages.r1!.properties.status_copy2).toBe('opt-done');
    expect(next.pages.r2!.properties.status_copy2).toBe('opt-open');
    expect(next.pages.r1!.extra).toEqual({ legacyKey: 'keep-me' });
    expect(next.pages.r1!.title).toBe('Alpha');
    expect(next.pages.r1!.id).toBe('r1');
  });

  it('formats displayPropertyId for formatted numbers (currency/precision) and labeled contacts (#369/#372/#373)', () => {
    const database: DatabaseDef = {
      displayPropertyId: 'price',
      properties: [
        {
          id: 'price',
          name: 'Price',
          type: 'number',
          options: [],
          currency: 'USD',
          precision: 2,
        },
        {
          id: 'contact',
          name: 'Contact',
          type: 'email',
          options: [],
        },
      ],
      views: [],
    };
    const db = newPageMeta({ id: 'db-fmt', parentId: null, title: 'Catalog', kind: 'database', database });
    const row = newPageMeta({
      id: 'row-fmt',
      parentId: 'db-fmt',
      title: 'Fallback Title',
      properties: {
        price: 9.996,
        contact: '[Suporte](suporte@example.org)',
      },
    });
    const state: WorkspaceState = { pages: { 'db-fmt': db, 'row-fmt': row }, docs: {} };

    expect(databaseRowLabel(state, row)).toBe('$10.00');
    expect(databaseRowLabel(state, row, 'contact')).toBe('Suporte');
  });
});
