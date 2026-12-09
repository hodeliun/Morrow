import { describe, expect, it } from 'vitest';
import { applyCommand } from './commands';
import type { Command } from './commands';
import { newView } from './database';
import type { DatabaseDef, PageId, PropDef, WorkspaceState } from './model';
import {
  createRowClipboardPayload,
  MAX_ROW_CLIPBOARD_CHARS,
  MAX_ROW_CLIPBOARD_RELATION_TARGETS,
  MAX_ROW_CLIPBOARD_ROWS,
  parseRowClipboardText,
  ROW_CLIPBOARD_RELATIONAL_PREFIX,
  serializeRowClipboard,
} from './rowClipboard';
import { emptyWorkspace } from './model';

const labelProperty: PropDef = { id: 'label', name: 'Label', type: 'text', options: [] };

function applyAll(state: WorkspaceState, commands: readonly Command[]): WorkspaceState {
  let next = state;
  for (const command of commands) {
    const applied = applyCommand(next, command);
    if (!applied.ok) throw new Error(applied.error);
    next = applied.value.state;
  }
  return next;
}

function relationalState(
  options: {
    duplicateTargetTitle?: boolean;
    homonymInOtherDatabase?: boolean;
    sourceCount?: number;
    sourceTargets?: string[];
    backLinks?: string[];
  } = {},
): { state: WorkspaceState; sourceRowIds: PageId[] } {
  const relation: PropDef = {
    id: 'links',
    name: 'Links',
    type: 'relation',
    options: [],
    relation: 'db-target',
    inversePropertyId: 'back',
    relationLimit: 'single',
  };
  const inverse: PropDef = {
    id: 'back',
    name: 'Backlinks',
    type: 'relation',
    options: [],
    relation: 'db-source',
    inversePropertyId: 'links',
    relationLimit: 'single',
  };
  const sourceDatabase: DatabaseDef = { properties: [labelProperty, relation], views: [] };
  const targetDatabase: DatabaseDef = { properties: [labelProperty, inverse], views: [] };
  sourceDatabase.views = [newView('table', sourceDatabase, () => 'source-view')];
  targetDatabase.views = [newView('table', targetDatabase, () => 'target-view')];
  const commands: Command[] = [
    {
      type: 'page.create',
      id: 'db-source',
      parentId: null,
      title: 'Source',
      kind: 'database',
      now: 1,
      database: sourceDatabase,
    },
    {
      type: 'page.create',
      id: 'db-target',
      parentId: null,
      title: 'Target',
      kind: 'database',
      now: 1,
      database: targetDatabase,
    },
    ...(options.homonymInOtherDatabase
      ? [
          {
            type: 'page.create' as const,
            id: 'db-other',
            parentId: null,
            title: 'Other',
            kind: 'database' as const,
            now: 1,
            database: { properties: [labelProperty], views: [] },
          },
          {
            type: 'page.create' as const,
            id: 'other-task-a',
            parentId: 'db-other',
            title: 'Task A',
            now: 2,
            properties: { label: 'unrelated' },
          },
        ]
      : []),
    {
      type: 'page.create',
      id: 'target-task-a',
      parentId: 'db-target',
      title: 'Task A',
      now: 2,
      properties: { label: 'T-A', back: options.backLinks ?? ['Source A'] },
    },
    ...(options.duplicateTargetTitle
      ? [
          {
            type: 'page.create' as const,
            id: 'target-task-a-duplicate',
            parentId: 'db-target',
            title: 'Task A',
            now: 3,
            properties: { label: 'T-A2', back: ['Source A'] },
          },
        ]
      : []),
    ...Array.from({ length: options.sourceCount ?? 1 }, (_, index): Command => ({
      type: 'page.create',
      id: index === 0 ? 'source-a' : `source-${index}`,
      parentId: 'db-source',
      title: index === 0 ? 'Source A' : `Source ${index}`,
      now: 10 + index,
      properties: {
        label: `S-${index}`,
        links: index === 0 ? (options.sourceTargets ?? ['Task A']) : [],
      },
    })),
  ];
  return {
    state: applyAll(emptyWorkspace(), commands),
    sourceRowIds: Array.from({ length: options.sourceCount ?? 1 }, (_, index) =>
      index === 0 ? 'source-a' : `source-${index}`,
    ),
  };
}

function multipleRelationIdentityState(): WorkspaceState {
  const { state } = relationalState({ homonymInOtherDatabase: true });
  const sourceDatabase = state.pages['db-source']!.database!;
  const additions: PropDef[] = [
    { id: 'links-same', name: 'Same row again', type: 'relation', options: [], relation: 'db-target' },
    { id: 'links-different', name: 'Other row', type: 'relation', options: [], relation: 'db-target' },
    { id: 'links-other', name: 'Other table', type: 'relation', options: [], relation: 'db-other' },
  ];
  return applyAll(state, [
    {
      type: 'page.create',
      id: 'target-task-b',
      parentId: 'db-target',
      title: 'Task B',
      now: 3,
      properties: { back: [] },
    },
    {
      type: 'database.set',
      id: 'db-source',
      now: 4,
      database: { ...sourceDatabase, properties: [...sourceDatabase.properties, ...additions] },
    },
    {
      type: 'page.setProperties',
      id: 'source-a',
      now: 5,
      values: {
        'links-same': [' task a '],
        'links-different': ['Task B'],
        'links-other': ['Task A'],
      },
    },
  ]);
}

function bodyOf(text: string): {
  relationReferences: Array<{
    sourcePropertyId: string;
    targets: Array<{ rowId: string; title: string }>;
  }>;
} {
  return JSON.parse(text.slice(text.indexOf('\n') + 1)) as {
    relationReferences: Array<{
      sourcePropertyId: string;
      targets: Array<{ rowId: string; title: string }>;
    }>;
  };
}

describe('relational row clipboard v2', () => {
  it('requires the header version to match the payload version for LF and CRLF', () => {
    const relational = createRowClipboardPayload(relationalState().state, 'db-source', ['source-a']);
    expect(relational.ok).toBe(true);
    if (!relational.ok) return;
    const relationalText = serializeRowClipboard(relational.value);
    expect(relationalText.ok).toBe(true);
    if (!relationalText.ok) return;

    const legacyState = structuredClone(relationalState().state);
    legacyState.pages['db-source']!.database!.properties = [labelProperty];
    delete legacyState.pages['source-a']!.properties.links;
    const legacy = createRowClipboardPayload(legacyState, 'db-source', ['source-a']);
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) return;
    const legacyText = serializeRowClipboard(legacy.value);
    expect(legacyText.ok).toBe(true);
    if (!legacyText.ok) return;

    const v1Body = legacyText.value.slice(legacyText.value.indexOf('\n') + 1);
    const v2Body = relationalText.value.slice(relationalText.value.indexOf('\n') + 1);
    for (const newline of ['\n', '\r\n']) {
      expect(parseRowClipboardText(`morrow-row-clipboard:v1${newline}${v1Body}`).ok).toBe(true);
      expect(parseRowClipboardText(`morrow-row-clipboard:v2${newline}${v2Body}`).ok).toBe(true);
      expect(parseRowClipboardText(`morrow-row-clipboard:v1${newline}${v2Body}`).ok).toBe(false);
      expect(parseRowClipboardText(`morrow-row-clipboard:v2${newline}${v1Body}`).ok).toBe(false);
    }
  });

  it('allows a stable target to recur across cells when the official relation codec treats titles as equivalent', () => {
    const payload = createRowClipboardPayload(multipleRelationIdentityState(), 'db-source', ['source-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok || payload.value.version !== 2) return;

    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    const parsed = parseRowClipboardText(serialized.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.value.version !== 2) return;
    expect(
      parsed.value.relationReferences.filter((reference) =>
        reference.targets.some((target) => target.rowId === 'target-task-a'),
      ),
    ).toHaveLength(2);
    expect(
      parsed.value.relationReferences.find((reference) => reference.sourcePropertyId === 'links-same')
        ?.targets,
    ).toEqual([{ rowId: 'target-task-a', title: 'task a' }]);
  });

  it('rejects one row ID assigned incompatible titles in a database or different database owners', () => {
    const payload = createRowClipboardPayload(multipleRelationIdentityState(), 'db-source', ['source-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok || payload.value.version !== 2) return;
    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;

    const wrongTitle = bodyOf(serialized.value);
    wrongTitle.relationReferences.find(
      (reference) => reference.sourcePropertyId === 'links-different',
    )!.targets[0]!.rowId = 'target-task-a';
    expect(parseRowClipboardText(`morrow-row-clipboard:v2\n${JSON.stringify(wrongTitle)}`).ok).toBe(false);

    const wrongOwner = bodyOf(serialized.value);
    wrongOwner.relationReferences.find(
      (reference) => reference.sourcePropertyId === 'links-other',
    )!.targets[0]!.rowId = 'target-task-a';
    expect(parseRowClipboardText(`morrow-row-clipboard:v2\n${JSON.stringify(wrongOwner)}`).ok).toBe(false);

    const selectedRowClaim = bodyOf(serialized.value);
    selectedRowClaim.relationReferences.find(
      (reference) => reference.sourcePropertyId === 'links',
    )!.targets[0]!.rowId = 'source-a';
    expect(parseRowClipboardText(`morrow-row-clipboard:v2\n${JSON.stringify(selectedRowClaim)}`).ok).toBe(
      false,
    );
  });

  it('round trips source and target identities plus reciprocal configuration without changing the source vault', () => {
    const { state } = relationalState({ homonymInOtherDatabase: true });
    state.pages['source-a']!.hideTasks = true;
    const original = structuredClone(state);

    const payload = createRowClipboardPayload(state, 'db-source', ['source-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok || payload.value.version !== 2) return;
    expect(payload.value.relationConfigurations).toEqual([
      {
        sourceDatabaseId: 'db-source',
        sourcePropertyId: 'links',
        targetDatabaseId: 'db-target',
        relationLimit: 'single',
        inversePropertyId: 'back',
        inverseRelationLimit: 'single',
      },
    ]);
    expect(payload.value.relationReferences).toEqual([
      {
        sourceDatabaseId: 'db-source',
        sourceRowId: 'source-a',
        sourcePropertyId: 'links',
        targetDatabaseId: 'db-target',
        targets: [{ rowId: 'target-task-a', title: 'Task A' }],
      },
    ]);

    const serialized = serializeRowClipboard(payload.value);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    expect(serialized.value.startsWith(ROW_CLIPBOARD_RELATIONAL_PREFIX)).toBe(true);
    const read = parseRowClipboardText(serialized.value);
    expect(read.ok).toBe(true);
    if (!read.ok || read.value.version !== 2) return;
    expect(read.value.relationReferences).toEqual(payload.value.relationReferences);
    expect(read.value.relationConfigurations).toEqual(payload.value.relationConfigurations);
    expect(read.value.rows[0]?.page.hideTasks).toBe(true);
    expect(serializeRowClipboard(read.value)).toEqual(serialized);

    const inversePayload = createRowClipboardPayload(state, 'db-target', ['target-task-a']);
    expect(inversePayload.ok).toBe(true);
    if (!inversePayload.ok || inversePayload.value.version !== 2) return;
    const inverseText = serializeRowClipboard(inversePayload.value);
    expect(inverseText.ok).toBe(true);
    if (!inverseText.ok) return;
    const inverseRead = parseRowClipboardText(inverseText.value);
    expect(inverseRead.ok).toBe(true);
    if (!inverseRead.ok || inverseRead.value.version !== 2) return;
    expect(inverseRead.value.relationReferences).toEqual([
      {
        sourceDatabaseId: 'db-target',
        sourceRowId: 'target-task-a',
        sourcePropertyId: 'back',
        targetDatabaseId: 'db-source',
        targets: [{ rowId: 'source-a', title: 'Source A' }],
      },
    ]);

    expect(state.pages['source-a']?.properties.links).toEqual(['Task A']);
    expect(state.pages['target-task-a']?.properties.back).toEqual(['Source A']);
    expect(state).toEqual(original);
  });

  it('rejects a duplicate target title in the configured table without changing either relation side', () => {
    const { state } = relationalState({ duplicateTargetTitle: true });
    const original = structuredClone(state);

    const payload = createRowClipboardPayload(state, 'db-source', ['source-a']);

    expect(payload).toMatchObject({ ok: false, error: expect.stringContaining('multiple live rows') });
    expect(state).toEqual(original);
  });

  it('rejects inverse relations that no longer point uniquely to the selected source row', () => {
    const { state } = relationalState({ backLinks: [] });
    const original = structuredClone(state);

    const payload = createRowClipboardPayload(state, 'db-source', ['source-a']);

    expect(payload).toMatchObject({
      ok: false,
      error: expect.stringContaining('does not uniquely point back'),
    });
    expect(state).toEqual(original);
  });

  it('rejects a selected batch over the published row limit', () => {
    const { state, sourceRowIds } = relationalState({
      sourceCount: MAX_ROW_CLIPBOARD_ROWS + 1,
      sourceTargets: [],
    });

    expect(createRowClipboardPayload(state, 'db-source', sourceRowIds)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`at most ${MAX_ROW_CLIPBOARD_ROWS} rows`),
    });
  });

  it('rejects more relation targets than the published relation-value limit', () => {
    const { state } = relationalState();
    state.pages['source-a']!.properties.links = Array.from(
      { length: MAX_ROW_CLIPBOARD_RELATION_TARGETS + 1 },
      (_, index) => `Task ${index}`,
    );

    expect(createRowClipboardPayload(state, 'db-source', ['source-a'])).toMatchObject({
      ok: false,
      error: expect.stringContaining('stable row identities'),
    });
  });

  it('rejects a relational envelope over the clipboard character limit', () => {
    const { state } = relationalState();
    const payload = createRowClipboardPayload(state, 'db-source', ['source-a']);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;

    payload.value.rows[0]!.doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(MAX_ROW_CLIPBOARD_CHARS) }] },
      ],
    };
    expect(serializeRowClipboard(payload.value)).toMatchObject({
      ok: false,
      error: expect.stringContaining('too large'),
    });
    expect(parseRowClipboardText('x'.repeat(MAX_ROW_CLIPBOARD_CHARS + 1))).toMatchObject({
      ok: false,
      error: expect.stringContaining('safe limit'),
    });
  });
});
