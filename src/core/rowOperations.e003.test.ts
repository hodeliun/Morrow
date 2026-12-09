import { describe, expect, it } from 'vitest';
import { newView, rowsOf } from './database';
import { applyCommand } from './commands';
import type { Command } from './commands';
import { emptyWorkspace } from './model';
import type { DatabaseDef, DocNode, PageId, PropDef, PropValue, ViewDef, WorkspaceState } from './model';
import { encodeFileIcon } from './icons';
import {
  createRowClipboardPayload,
  parseRowClipboardText,
  serializeRowClipboard,
} from './rowClipboard';
import {
  observeRowOperation,
  planDuplicateRows,
  planReorderRows,
  planTrashRows,
  planUndoRowOperation,
  rowInsertionIndex,
  rowOrderMutationIds,
} from './rowOperations';

const textProperty: PropDef = { id: 'label', name: 'Label', type: 'text', options: [] };

function applyAll(state: WorkspaceState, commands: readonly Command[]): WorkspaceState {
  let next = state;
  for (const command of commands) {
    const applied = applyCommand(next, command);
    if (!applied.ok) throw new Error(applied.error);
    next = applied.value.state;
  }
  return next;
}

function makeTableState(input: {
  properties?: PropDef[];
  rows?: Array<{
    id: PageId;
    title: string;
    properties?: Record<string, unknown>;
    extra?: Record<string, unknown>;
    doc?: DocNode;
    calculatedResultBackground?: boolean;
  }>;
} = {}): { state: WorkspaceState; view: ViewDef } {
  const properties = input.properties ?? [textProperty];
  const database: DatabaseDef = { properties, views: [] };
  const view = newView('table', database, () => 'table-view');
  database.views = [view];
  const commands: Command[] = [
    { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', now: 1, database },
    ...(input.rows ?? [
      { id: 'row-a', title: 'Alpha', properties: { label: 'a' } },
      { id: 'row-b', title: 'Beta', properties: { label: 'b' } },
      { id: 'row-c', title: 'Gamma', properties: { label: 'c' } },
      { id: 'row-d', title: 'Delta', properties: { label: 'd' } },
    ]).flatMap((row, index): Command[] => [
      {
        type: 'page.create',
        id: row.id,
        parentId: 'db-main',
        title: row.title,
        now: index + 2,
        properties: (row.properties ?? {}) as Record<string, PropValue>,
        extra: row.extra,
        doc: row.doc,
        calculatedResultBackground: row.calculatedResultBackground,
      },
    ]),
  ];
  return { state: applyAll(emptyWorkspace(), commands), view };
}

function relationState(inverseLimit: 'single' | 'multiple') {
  const forward: PropDef = {
    id: 'links',
    name: 'Links',
    type: 'relation',
    options: [],
    relation: 'db-target',
    inversePropertyId: 'back',
  };
  const inverse: PropDef = {
    id: 'back',
    name: 'Backlinks',
    type: 'relation',
    options: [],
    relation: 'db-main',
    inversePropertyId: 'links',
    relationLimit: inverseLimit,
  };
  const mainDb: DatabaseDef = { properties: [textProperty, forward], views: [] };
  const targetDb: DatabaseDef = { properties: [textProperty, inverse], views: [] };
  mainDb.views = [newView('table', mainDb, () => 'main-view')];
  targetDb.views = [newView('table', targetDb, () => 'target-view')];
  return applyAll(emptyWorkspace(), [
    { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', now: 1, database: mainDb },
    { type: 'page.create', id: 'db-target', parentId: null, title: 'Target', kind: 'database', now: 1, database: targetDb },
    {
      type: 'page.create',
      id: 'row-source',
      parentId: 'db-main',
      title: 'Alpha',
      now: 2,
      properties: { label: 'a', links: ['Target row'] },
    },
    {
      type: 'page.create',
      id: 'row-target',
      parentId: 'db-target',
      title: 'Target row',
      now: 3,
      properties: { label: 'target', back: ['Alpha'] },
    },
  ]);
}

describe('row clipboard v1', () => {
  it('round trips selected rows in the supplied order with their content and YAML fields', () => {
    const { state } = makeTableState({
      rows: [
        {
          id: 'row-a',
          title: 'Alpha',
          properties: { label: 'a' },
          extra: { source: 'synthetic', nested: { keep: true } },
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note' }] }] },
        },
        { id: 'row-b', title: 'Beta', properties: { label: 'b' } },
      ],
    });
    const payload = createRowClipboardPayload(state, 'db-main', ['row-b', 'row-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;

    const parsed = parseRowClipboardText(serialized.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.rows.map((row) => row.page.id)).toEqual(['row-b', 'row-a']);
    expect(parsed.value.rows[1]?.page.extra).toEqual({ source: 'synthetic', nested: { keep: true } });
    expect(parsed.value.rows[1]?.doc.content?.[0]?.content?.[0]).toMatchObject({ text: 'note' });
  });

  it('reads and preserves the historical v1 page metadata shape', () => {
    const legacyFileIcon = encodeFileIcon(`attachments/${'a'.repeat(44)}`, '#3B82F6')!;
    const historical = {
      version: 1,
      kind: 'morrow-row-clipboard',
      sourceDatabaseId: 'db-main',
      sourceProperties: [textProperty],
      rows: [
        {
          page: {
            id: 'legacy-row',
            parentId: 'db-main',
            title: 'Legacy row',
            icon: legacyFileIcon,
            kind: 'page',
            order: 0,
            createdAt: 1,
            updatedAt: 2,
            trashedAt: null,
            archivedAt: null,
            favorite: false,
            dailyDate: null,
            lastOpenedAt: null,
            tags: [],
            controls: [],
            properties: { label: 'legacy' },
            extra: { source: 'historical-v1' },
            database: null,
            cover: 'attachments/cover.webp',
            coverPosition: 42.5,
            noteStyle: { font: 'serif', fontSize: 18, lineHeight: 1.6, blockSpacing: 8, width: 'wide' },
            calculatedResultBackground: false,
            encrypted: false,
          },
          doc: { type: 'doc' },
        },
      ],
    };
    const fixtureBytes = `morrow-row-clipboard:v1\n${JSON.stringify(historical)}`;
    const parsed = parseRowClipboardText(fixtureBytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.rows[0]?.page.hideTasks).toBe(false);
    expect(parsed.value.rows[0]?.page.extra).toMatchObject({
      source: 'historical-v1',
      controls: [],
      noteStyle: historical.rows[0]!.page.noteStyle,
      calculatedResultBackground: false,
    });
    expect(parsed.value.rows[0]?.page.icon).toBe(legacyFileIcon);
    expect(parsed.value.rows[0]?.page.coverPosition).toBe(43);

    const reserialized = serializeRowClipboard(parsed.value);
    expect(reserialized.ok).toBe(true);
    if (!reserialized.ok) return;
    expect(reserialized.value).toBe(fixtureBytes);
    const wirePage = JSON.parse(reserialized.value.slice('morrow-row-clipboard:v1\n'.length)).rows[0].page;
    expect(wirePage).toMatchObject({
      controls: [],
      icon: legacyFileIcon,
      cover: 'attachments/cover.webp',
      coverPosition: 42.5,
      noteStyle: historical.rows[0]!.page.noteStyle,
      calculatedResultBackground: false,
      extra: { source: 'historical-v1' },
    });
    expect(Object.hasOwn(wirePage, 'hideTasks')).toBe(false);
    expect(Object.keys(wirePage).every((key: string) => [
      'id', 'parentId', 'title', 'icon', 'kind', 'order', 'createdAt', 'updatedAt', 'trashedAt', 'archivedAt',
      'favorite', 'dailyDate', 'lastOpenedAt', 'tags', 'controls', 'properties', 'extra', 'database', 'cover',
      'coverPosition', 'noteStyle', 'calculatedResultBackground', 'encrypted',
    ].includes(key))).toBe(true);

    const gradientHistorical = structuredClone(historical);
    gradientHistorical.rows[0]!.page.cover = 'gradient-1';
    const gradientBytes = `morrow-row-clipboard:v1\n${JSON.stringify(gradientHistorical)}`;
    const gradient = parseRowClipboardText(gradientBytes);
    expect(gradient.ok).toBe(true);
    if (!gradient.ok) return;
    expect(gradient.value.rows[0]?.page.coverPosition).toBe(50);
    expect(serializeRowClipboard(gradient.value)).toMatchObject({ ok: true, value: gradientBytes });

    parsed.value.rows[0]!.page.coverPosition = 24;
    const edited = serializeRowClipboard(parsed.value);
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      const editedPage = JSON.parse(edited.value.slice('morrow-row-clipboard:v1\n'.length)).rows[0].page;
      expect(editedPage.coverPosition).toBe(24);
    }
  });

  it('preserves top-level T29 false with a custom cover position through create, serialize, and parse', () => {
    const { state } = makeTableState({
      rows: [{ id: 'row-a', title: 'Alpha', calculatedResultBackground: false }],
    });
    state.pages['row-a']!.cover = 'attachments/cover.webp';
    state.pages['row-a']!.coverPosition = 42;

    const payload = createRowClipboardPayload(state, 'db-main', ['row-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    const parsed = parseRowClipboardText(serialized.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const wirePage = JSON.parse(serialized.value.slice('morrow-row-clipboard:v1\n'.length)).rows[0].page;
    expect(wirePage).toMatchObject({
      cover: 'attachments/cover.webp',
      coverPosition: 42,
      calculatedResultBackground: false,
    });
    expect(parsed.value.rows[0]?.page.coverPosition).toBe(42);
    expect(parsed.value.rows[0]?.page.extra.calculatedResultBackground).toBe(false);

    const legacyExtra = makeTableState({
      rows: [{ id: 'row-a', title: 'Alpha', extra: { calculatedResultBackground: false } }],
    });
    const legacyPayload = createRowClipboardPayload(legacyExtra.state, 'db-main', ['row-a']);
    expect(legacyPayload.ok).toBe(true);
    if (!legacyPayload.ok) return;
    const legacySerialized = serializeRowClipboard(legacyPayload.value);
    expect(legacySerialized.ok).toBe(true);
    if (!legacySerialized.ok) return;
    const legacyWirePage = JSON.parse(
      legacySerialized.value.slice('morrow-row-clipboard:v1\n'.length),
    ).rows[0].page;
    expect(legacyWirePage.calculatedResultBackground).toBe(false);

    const conflicting = makeTableState({
      rows: [{
        id: 'row-a',
        title: 'Alpha',
        calculatedResultBackground: false,
        extra: { calculatedResultBackground: true },
      }],
    });
    const conflictingPayload = createRowClipboardPayload(conflicting.state, 'db-main', ['row-a']);
    expect(conflictingPayload.ok).toBe(true);
    if (!conflictingPayload.ok) return;
    expect(serializeRowClipboard(conflictingPayload.value)).toMatchObject({
      ok: false,
      error: expect.stringContaining('conflict'),
    });
  });

  it('omits the hide-tasks default and refuses to emit an unrepresentable true value', () => {
    const { state } = makeTableState();
    const payload = createRowClipboardPayload(state, 'db-main', ['row-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    const reopened = parseRowClipboardText(serialized.value);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(serializeRowClipboard(reopened.value)).toEqual(serialized);
    const wirePage = JSON.parse(serialized.value.slice('morrow-row-clipboard:v1\n'.length)).rows[0].page;
    expect(Object.hasOwn(wirePage, 'hideTasks')).toBe(false);

    state.pages['row-a']!.hideTasks = true;
    const hiddenTasks = createRowClipboardPayload(state, 'db-main', ['row-a']);
    expect(hiddenTasks.ok).toBe(true);
    if (!hiddenTasks.ok) return;
    const rejected = serializeRowClipboard(hiddenTasks.value);
    expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('hide-tasks enabled') });
  });

  it('does not emit named-control metadata or markers into the v1 row clipboard', () => {
    const { state } = makeTableState({
      rows: [{
        id: 'row-a', title: 'Alpha', properties: { label: 'a' },
        doc: { type: 'doc', content: [{ type: 'paragraph', content: [{
          type: 'namedControl', attrs: { controlId: 'owner', label: 'Owner' },
        }] }] },
      }],
    });
    expect(createRowClipboardPayload(state, 'db-main', ['row-a'])).toMatchObject({
      ok: false,
      error: expect.stringContaining('historical v1 clipboard format'),
    });

    state.pages['row-a']!.controls = [{
      id: 'owner', name: 'Owner', type: 'text', value: null, defaultValue: null,
    }];
    expect(createRowClipboardPayload(state, 'db-main', ['row-a'])).toMatchObject({
      ok: false,
      error: expect.stringContaining('historical v1 clipboard format'),
    });

    state.pages['row-a']!.controls = [];
    state.pages['row-a']!.extra = {
      controls: [{ id: 'owner', name: 'Owner', type: 'text', value: null, defaultValue: null }],
    };
    expect(createRowClipboardPayload(state, 'db-main', ['row-a'])).toMatchObject({
      ok: false,
      error: expect.stringContaining('historical v1 clipboard format'),
    });
  });

  it('rejects named-control domains passed directly to the v1 serializer and parser', () => {
    const { state } = makeTableState();
    const payload = createRowClipboardPayload(state, 'db-main', ['row-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;

    const markerPayload = {
      ...payload.value,
      rows: [{
        ...payload.value.rows[0]!,
        doc: {
          type: 'doc',
          content: [{
            type: 'paragraph',
            content: [{ type: 'namedControl', attrs: { controlId: 'owner', label: 'Owner' } }],
          }],
        },
      }],
    };
    const markerError = {
      ok: false,
      error: expect.stringContaining('historical v1 clipboard format'),
    };
    expect(serializeRowClipboard(markerPayload)).toMatchObject(markerError);
    expect(parseRowClipboardText(`morrow-row-clipboard:v1\n${JSON.stringify(markerPayload)}`)).toMatchObject(markerError);

    const controlPayload = {
      ...payload.value,
      rows: [{
        ...payload.value.rows[0]!,
        page: {
          ...payload.value.rows[0]!.page,
          controls: [{ id: 'owner', name: 'Owner', type: 'text', value: 'Ada', defaultValue: '' }],
        },
      }],
    };
    expect(serializeRowClipboard(controlPayload)).toMatchObject(markerError);
    expect(parseRowClipboardText(`morrow-row-clipboard:v1\n${JSON.stringify(controlPayload)}`)).toMatchObject(markerError);

    const extraControlPayload = {
      ...payload.value,
      rows: [{
        ...payload.value.rows[0]!,
        page: {
          ...payload.value.rows[0]!.page,
          extra: { controls: [{ id: 'owner', name: 'Owner', type: 'text', value: 'Ada', defaultValue: '' }] },
        },
      }],
    };
    expect(serializeRowClipboard(extraControlPayload)).toMatchObject(markerError);
    expect(parseRowClipboardText(`morrow-row-clipboard:v1\n${JSON.stringify(extraControlPayload)}`)).toMatchObject(markerError);
  });

  it('continues refusing relation schemas in the historical v1 clipboard format', () => {
    const state = relationState('multiple');
    const payload = createRowClipboardPayload(state, 'db-main', ['row-source']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;

    const historicalV1 = {
      version: 1 as const,
      kind: payload.value.kind,
      sourceDatabaseId: payload.value.sourceDatabaseId,
      sourceProperties: payload.value.sourceProperties,
      rows: payload.value.rows,
    };
    const serialized = serializeRowClipboard(historicalV1);
    expect(serialized).toMatchObject({
      ok: false,
      error: expect.stringContaining('relation configuration and stable row ids'),
    });
  });
});

describe('row operation planners', () => {
  it('resolves stable insertion anchors and rejects an anchor that disappeared', () => {
    const { state } = makeTableState();
    expect(rowInsertionIndex(state, 'db-main', 'row-b', 'before')).toBe(1);
    expect(rowInsertionIndex(state, 'db-main', 'row-b', 'after')).toBe(2);
    expect(rowInsertionIndex(state, 'db-main', 'missing', 'after')).toBeNull();
  });

  it('duplicates rows atomically with new ids, notes, properties, and extra YAML data, then undoes once', () => {
    const { state } = makeTableState({
      rows: [
        {
          id: 'row-a',
          title: 'Alpha',
          properties: { label: 'a' },
          calculatedResultBackground: false,
          extra: { source: 'synthetic' },
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept' }] }] },
        },
        { id: 'row-b', title: 'Beta', properties: { label: 'b' } },
      ],
    });
    let nextId = 0;
    const planned = planDuplicateRows(state, 'db-main', ['row-a', 'row-b'], () => `copy-${++nextId}`, 50, 'copy');
    expect(planned.ok, planned.ok ? 'duplicate plan unexpectedly succeeded' : planned.error).toBe(true);
    if (!planned.ok) return;
    const after = applyAll(state, planned.value.commands);
    const copies = planned.value.rowIds.map((id) => after.pages[id]!);
    expect(copies.map((page) => page.title)).toEqual(['Alpha copy', 'Beta copy']);
    expect(copies.map((page) => page.id)).toEqual(['copy-1', 'copy-2']);
    expect(copies[0]?.properties.label).toBe('a');
    expect(copies[0]?.extra).toEqual({ source: 'synthetic' });
    expect(copies[0]?.calculatedResultBackground).toBe(false);
    expect(after.docs['copy-1']?.content?.[0]?.content?.[0]).toMatchObject({ text: 'kept' });

    const observed = observeRowOperation(planned.value, after);
    const undo = planUndoRowOperation(after, observed, 60);
    expect(undo.ok).toBe(true);
    if (!undo.ok) return;
    const restored = applyAll(after, undo.value);
    expect(rowsOf(restored, 'db-main').map((row) => row.id)).toEqual(['row-a', 'row-b']);
    expect(restored.pages['copy-1']?.trashedAt).not.toBeNull();
  });

  it('duplicates a controlled row as literal text without copying its definition or changing the source', () => {
    const { state } = makeTableState({
      rows: [{
        id: 'row-control',
        title: 'Controlled',
        properties: { label: 'a' },
        doc: {
          type: 'doc',
          content: [{
            type: 'paragraph',
            content: [
              { type: 'namedControl', attrs: { controlId: 'owner', label: 'Project owner' } },
              { type: 'text', text: ' stays readable' },
            ],
          }],
        },
      }],
    });
    state.pages['row-control']!.controls = [{
      id: 'owner', name: 'Project owner', type: 'text', options: [], value: 'Ada', defaultValue: '',
    }];

    const planned = planDuplicateRows(state, 'db-main', ['row-control'], () => 'copy-control', 50, 'copy');
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    const duplicated = applyAll(state, planned.value.commands);
    expect(duplicated.pages['row-control']!.controls).toHaveLength(1);
    expect(duplicated.docs['row-control']).toEqual(state.docs['row-control']);
    expect(duplicated.pages['copy-control']!.controls ?? []).toEqual([]);
    expect(JSON.stringify(duplicated.docs['copy-control'])).not.toContain('namedControl');
    expect(JSON.stringify(duplicated.docs['copy-control'])).toContain('Project owner');
    expect(JSON.stringify(duplicated.docs['copy-control'])).toContain('stays readable');
  });

  it('refuses duplicate Undo when a child page was added after the copy', () => {
    const { state } = makeTableState();
    const planned = planDuplicateRows(state, 'db-main', ['row-a'], () => 'copy-a', 50, 'copy');
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const afterCopy = applyAll(state, planned.value.commands);
    const observed = observeRowOperation(planned.value, afterCopy);
    const withChild = applyAll(afterCopy, [
      { type: 'page.create', id: 'copy-child', parentId: 'copy-a', title: 'New child', now: 55 },
    ]);

    const undo = planUndoRowOperation(withChild, observed, 60);
    expect(undo).toMatchObject({ ok: false, error: expect.stringContaining('child pages') });
    expect(withChild.pages['copy-a']?.trashedAt).toBeNull();
    expect(withChild.pages['copy-child']?.parentId).toBe('copy-a');
  });

  it('plans duplicate rows in a sequence table for the durable session route without changing state', () => {
    const sequence: PropDef = {
      id: 'serial',
      name: 'Serial',
      type: 'number',
      options: [],
      fillMode: 'default',
      defaultSequence: { start: 101, increment: 1 },
    };
    const { state } = makeTableState({ properties: [textProperty, sequence] });
    const result = planDuplicateRows(state, 'db-main', ['row-a'], () => 'copy-1', 50, 'copy');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe('duplicate');
      expect(result.value.rowIds).toEqual(['copy-1']);
    }
    expect(state.pages['row-a']?.trashedAt).toBeNull();
    expect(rowsOf(state, 'db-main')).toHaveLength(4);
  });

  it('duplicates reciprocal multiple links atomically, refuses a single inverse, and copies one-way multi-links', () => {
    let reciprocal = relationState('multiple');
    reciprocal = applyAll(reciprocal, [
      {
        type: 'page.create', id: 'row-beta', parentId: 'db-main', title: 'Beta', now: 4,
        properties: { label: 'b', links: ['Target row'] },
      },
      { type: 'page.setProperties', id: 'row-target', values: { back: ['Alpha', 'Beta'] }, now: 5 },
      {
        type: 'page.create', id: 'db-other', parentId: null, title: 'Other target', kind: 'database', now: 6,
        database: { properties: [textProperty], views: [] },
      },
      { type: 'page.create', id: 'other-target-row', parentId: 'db-other', title: 'Target row', now: 7 },
    ]);
    const generated = ['copy-alpha', 'copy-beta'];
    const planned = planDuplicateRows(
      reciprocal,
      'db-main',
      ['row-source', 'row-beta'],
      () => generated.shift()!,
      50,
      'copy',
    );
    expect(planned.ok, planned.ok ? 'duplicate plan unexpectedly succeeded' : planned.error).toBe(true);
    if (planned.ok) {
      const after = applyAll(reciprocal, planned.value.commands);
      expect(planned.value.rowIds).toEqual(['copy-alpha', 'copy-beta']);
      expect(after.pages['row-source']?.properties.links).toEqual(['Target row']);
      expect(after.pages['row-beta']?.properties.links).toEqual(['Target row']);
      expect(after.pages['copy-alpha']?.properties.links).toEqual(['Target row']);
      expect(after.pages['copy-beta']?.properties.links).toEqual(['Target row']);
      expect(after.pages['row-target']?.properties.back).toEqual([
        'Alpha', 'Beta', 'Alpha copy', 'Beta copy',
      ]);
      expect(after.pages['other-target-row']?.properties).toEqual({});

      const observed = observeRowOperation(planned.value, after);
      const undo = planUndoRowOperation(after, observed, 60);
      expect(undo.ok).toBe(true);
      if (undo.ok) {
        expect(undo.value[0]).toMatchObject({
          type: 'page.setProperties', id: 'row-target', values: { back: ['Alpha', 'Beta'] },
        });
        expect(undo.value.slice(1)).toEqual([
          { type: 'page.trash', id: 'copy-alpha', now: 60 },
          { type: 'page.trash', id: 'copy-beta', now: 60 },
        ]);
        const undone = applyAll(after, undo.value);
        expect(undone.pages['row-target']?.properties.back).toEqual(['Alpha', 'Beta']);
        expect(undone.pages['row-source']?.properties.links).toEqual(['Target row']);
        expect(undone.pages['row-beta']?.properties.links).toEqual(['Target row']);
        expect(undone.pages['copy-alpha']?.properties.links).toEqual(['Target row']);
        expect(undone.pages['copy-beta']?.properties.links).toEqual(['Target row']);
        expect(undone.pages['copy-alpha']?.trashedAt).toBe(60);
        expect(undone.pages['copy-beta']?.trashedAt).toBe(60);
      }
    }

    const single = relationState('single');
    const singleBefore = structuredClone(single);
    const rejected = planDuplicateRows(single, 'db-main', ['row-source'], () => 'copy-source', 50, 'copy');
    expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('single reciprocal link') });
    expect(single).toEqual(singleBefore);
    expect(rowsOf(single, 'db-main')).toHaveLength(1);
    expect(single.pages['row-source']?.properties.links).toEqual(['Target row']);
    expect(single.pages['row-target']?.properties.back).toEqual(['Alpha']);

    const ambiguous = applyAll(relationState('multiple'), [{
      type: 'page.create', id: 'row-target-duplicate', parentId: 'db-target', title: 'Target row', now: 7,
      properties: { label: 'duplicate' },
    }]);
    const ambiguousBefore = structuredClone(ambiguous);
    const ambiguousResult = planDuplicateRows(
      ambiguous,
      'db-main',
      ['row-source'],
      () => 'copy-source',
      50,
      'copy',
    );
    expect(ambiguousResult).toMatchObject({
      ok: false,
      error: expect.stringContaining('does not point to one unique live row'),
    });
    expect(ambiguous).toEqual(ambiguousBefore);

    const forward: PropDef = {
      id: 'out',
      name: 'Out',
      type: 'relation',
      options: [],
      relation: 'db-target',
    };
    const sourceDb: DatabaseDef = { properties: [textProperty, forward], views: [] };
    const targetDb: DatabaseDef = { properties: [textProperty], views: [] };
    sourceDb.views = [newView('table', sourceDb, () => 'source-view')];
    targetDb.views = [newView('table', targetDb, () => 'target-view')];
    const unidirectional = applyAll(emptyWorkspace(), [
      { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', now: 1, database: sourceDb },
      { type: 'page.create', id: 'db-target', parentId: null, title: 'Target', kind: 'database', now: 1, database: targetDb },
      {
        type: 'page.create', id: 'row-source', parentId: 'db-main', title: 'Alpha', now: 2,
        properties: { out: ['Target one', 'Target two'] },
      },
      { type: 'page.create', id: 'row-one', parentId: 'db-target', title: 'Target one', now: 3 },
      { type: 'page.create', id: 'row-two', parentId: 'db-target', title: 'Target two', now: 4 },
    ]);
    const oneWayPlan = planDuplicateRows(unidirectional, 'db-main', ['row-source'], () => 'copy-source', 50, 'copy');
    expect(oneWayPlan.ok).toBe(true);
    if (!oneWayPlan.ok) return;
    const after = applyAll(unidirectional, oneWayPlan.value.commands);
    expect(after.pages['copy-source']?.properties.out).toEqual(['Target one', 'Target two']);
    expect(after.pages['row-one']?.properties).toEqual({});
    expect(after.pages['row-two']?.properties).toEqual({});

    const observed = observeRowOperation(oneWayPlan.value, after);
    const undo = planUndoRowOperation(after, observed, 60);
    expect(undo.ok).toBe(true);
    if (undo.ok) {
      const restored = applyAll(after, undo.value);
      expect(restored.pages['copy-source']?.properties.out).toEqual(['Target one', 'Target two']);
      expect(restored.pages['row-one']?.properties).toEqual({});
      expect(restored.pages['row-two']?.properties).toEqual({});
    }
  });

  it('moves selected ids in manual visible order, undoes, and refuses sorted or filtered views', () => {
    const { state, view } = makeTableState();
    const visible = rowsOf(state, 'db-main').map((row) => row.id);
    const planned = planReorderRows(state, 'db-main', ['row-b', 'row-c'], 'row-d', 'after', visible, view);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const after = applyAll(state, planned.value.commands);
    expect(rowsOf(after, 'db-main').map((row) => row.id)).toEqual(['row-a', 'row-d', 'row-b', 'row-c']);
    const observed = observeRowOperation(planned.value, after);
    const undo = planUndoRowOperation(after, observed, 60);
    expect(undo.ok).toBe(true);
    if (undo.ok) expect(rowsOf(applyAll(after, undo.value), 'db-main').map((row) => row.id)).toEqual(visible);

    expect(
      planReorderRows(state, 'db-main', ['row-b'], 'row-c', 'after', visible, { ...view, sorts: [{ prop: 'label', dir: 'asc' }] }),
    ).toMatchObject({ ok: false });
    expect(
      planReorderRows(state, 'db-main', ['row-b'], 'row-c', 'after', visible.slice(1), view),
    ).toMatchObject({ ok: false });
    expect(
      planReorderRows(state, 'db-main', ['row-b'], 'row-c', 'after', visible, view, new Set(['row-c'])),
    ).toMatchObject({ ok: false });
    expect(
      planReorderRows(state, 'db-main', ['row-b'], 'row-missing', 'after', visible, view),
    ).toMatchObject({ ok: false });
  });

  it('refuses a reorder that would move a protected or nested sibling as collateral', () => {
    const { state, view } = makeTableState();
    const visible = rowsOf(state, 'db-main').map((row) => row.id);
    expect(
      planReorderRows(state, 'db-main', ['row-a'], 'row-d', 'after', visible, view, new Set(['row-b'])),
    ).toMatchObject({ ok: false });

    const nestedState: WorkspaceState = {
      ...state,
      pages: {
        ...state.pages,
        'row-b': {
          ...state.pages['row-b']!,
          kind: 'database',
          database: { properties: [], views: [] },
        },
      },
    };
    expect(
      planReorderRows(nestedState, 'db-main', ['row-a'], 'row-d', 'after', visible, view),
    ).toMatchObject({ ok: false });
  });

  it('accounts for sparse sibling order metadata while protecting only rows whose metadata changes', () => {
    const original = makeTableState();
    const sparse = applyAll(original.state, [{ type: 'page.trash', id: 'row-a', now: 50 }]);
    const visible = rowsOf(sparse, 'db-main').map((row) => row.id);
    expect(visible).toEqual(['row-b', 'row-c', 'row-d']);
    expect(sparse.pages['row-b']?.order).toBe(1);
    expect(rowOrderMutationIds(visible, ['row-b', 'row-d', 'row-c'], sparse.pages)).toContain('row-b');
    expect(
      planReorderRows(sparse, 'db-main', ['row-c'], 'row-d', 'after', visible, original.view, new Set(['row-b'])),
    ).toMatchObject({ ok: false });

    const sparseWithSafeProtectedRow = applyAll(original.state, [{ type: 'page.trash', id: 'row-b', now: 51 }]);
    const safeVisible = rowsOf(sparseWithSafeProtectedRow, 'db-main').map((row) => row.id);
    const permitted = planReorderRows(
      sparseWithSafeProtectedRow,
      'db-main',
      ['row-c'],
      'row-d',
      'after',
      safeVisible,
      original.view,
      new Set(['row-a']),
    );
    expect(permitted.ok).toBe(true);
    if (!permitted.ok) return;
    const after = applyAll(sparseWithSafeProtectedRow, permitted.value.commands);
    expect(rowsOf(after, 'db-main').map((row) => row.id)).toEqual(['row-a', 'row-d', 'row-c']);
    expect(after.pages['row-a']?.order).toBe(0);
    const observed = observeRowOperation(permitted.value, after);
    const undo = planUndoRowOperation(after, observed, 52, new Set(['row-a']));
    expect(undo.ok).toBe(true);
    if (undo.ok) {
      const restored = applyAll(after, undo.value);
      expect(rowsOf(restored, 'db-main').map((row) => row.id)).toEqual(safeVisible);
      expect(restored.pages['row-a']?.order).toBe(0);
    }
  });

  it('revalidates protected collateral before applying a reorder Undo', () => {
    const { state, view } = makeTableState();
    const visible = rowsOf(state, 'db-main').map((row) => row.id);
    const planned = planReorderRows(state, 'db-main', ['row-a'], 'row-d', 'after', visible, view);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    const after = applyAll(state, planned.value.commands);
    const observed = observeRowOperation(planned.value, after);
    expect(planUndoRowOperation(after, observed, 60, new Set(['row-b']))).toMatchObject({ ok: false });
  });

  it('keeps one-way and reciprocal relation values through soft trash and ordinary restore', () => {
    const oneWay: PropDef = {
      id: 'out',
      name: 'Out',
      type: 'relation',
      options: [],
      relation: 'db-target',
    };
    const sourceDb: DatabaseDef = { properties: [textProperty, oneWay], views: [] };
    sourceDb.views = [newView('table', sourceDb, () => 'source-view')];
    const targetDb: DatabaseDef = { properties: [textProperty], views: [] };
    targetDb.views = [newView('table', targetDb, () => 'target-view')];
    const oneWayState = applyAll(emptyWorkspace(), [
      { type: 'page.create', id: 'db-main', parentId: null, title: 'Main', kind: 'database', now: 1, database: sourceDb },
      { type: 'page.create', id: 'db-target', parentId: null, title: 'Target', kind: 'database', now: 1, database: targetDb },
      { type: 'page.create', id: 'row-source', parentId: 'db-main', title: 'Alpha', now: 2, properties: { out: ['Target row'] } },
      { type: 'page.create', id: 'row-target', parentId: 'db-target', title: 'Target row', now: 3 },
    ]);
    const oneWayPlan = planTrashRows(oneWayState, 'db-main', ['row-source'], 50);
    expect(oneWayPlan.ok).toBe(true);
    if (!oneWayPlan.ok) return;
    expect(oneWayPlan.value.commands).toEqual([{ type: 'page.trash', id: 'row-source', now: 50 }]);
    const oneWayTrashed = applyAll(oneWayState, oneWayPlan.value.commands);
    expect(oneWayTrashed.pages['row-source']?.properties.out).toEqual(['Target row']);
    const ordinaryRestore = applyAll(oneWayTrashed, [{ type: 'page.restore', id: 'row-source' }]);
    expect(ordinaryRestore.pages['row-source']?.properties.out).toEqual(['Target row']);

    let reciprocal = relationState('multiple');
    const sourceTrash = planTrashRows(reciprocal, 'db-main', ['row-source'], 60, new Set(['row-target']));
    expect(sourceTrash.ok).toBe(true);
    if (!sourceTrash.ok) return;
    reciprocal = applyAll(reciprocal, sourceTrash.value.commands);
    const targetTrash = planTrashRows(reciprocal, 'db-target', ['row-target'], 61);
    expect(targetTrash.ok).toBe(true);
    if (!targetTrash.ok) return;
    reciprocal = applyAll(reciprocal, targetTrash.value.commands);
    expect(reciprocal.pages['row-source']?.properties.links).toEqual(['Target row']);
    expect(reciprocal.pages['row-target']?.properties.back).toEqual(['Alpha']);
    reciprocal = applyAll(reciprocal, [
      { type: 'page.restore', id: 'row-target' },
      { type: 'page.restore', id: 'row-source' },
    ]);
    expect(reciprocal.pages['row-source']?.properties.links).toEqual(['Target row']);
    expect(reciprocal.pages['row-target']?.properties.back).toEqual(['Alpha']);
  });

  it('restores an inverse-single relation without rewriting unrelated rows', () => {
    let state = relationState('single');
    state = applyAll(state, [
      {
        type: 'page.create',
        id: 'row-other',
        parentId: 'db-main',
        title: 'Beta',
        now: 4,
        properties: { label: 'other', links: ['Target row'] },
      },
      { type: 'page.setProperties', id: 'row-target', values: { back: ['Beta'] }, now: 5 },
    ]);
    const planned = planTrashRows(state, 'db-main', ['row-source'], 6);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const afterTrash = applyAll(state, planned.value.commands);
    const observed = observeRowOperation(planned.value, afterTrash);
    const undo = planUndoRowOperation(afterTrash, observed, 7);
    expect(undo.ok).toBe(true);
    if (!undo.ok) return;
    const restored = applyAll(afterTrash, undo.value);
    expect(restored.pages['row-source']?.properties.links).toEqual(['Target row']);
    expect(afterTrash.pages['row-other']?.properties.links).toEqual(['Target row']);
    expect(afterTrash.pages['row-target']?.properties.back).toEqual(['Beta']);
    expect(restored.pages['row-other']?.properties.links).toEqual(['Target row']);
    expect(restored.pages['row-target']?.properties.back).toEqual(['Beta']);
    expect(restored.pages['row-source']?.trashedAt).toBeNull();
  });
});
