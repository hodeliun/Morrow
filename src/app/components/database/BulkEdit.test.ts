// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { PropDef } from '../../../core/model';
import { MAX_SESSION_HISTORY_BYTES } from '../../../storage/historyBudget';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { undoRedo } from '../../editor/commits';
import {
  clearPropertyHistory,
  propertyHistorySequence,
  run,
  setSession,
  stepProperties,
  useWorkspace,
} from '../../workspace';
import { resolveBulkValue, toggleRowSelection } from './BulkEdit';
import { DatabaseView } from './DatabaseView';
import { setValues, updateView } from './data';

const makeProp = (partial: Partial<PropDef> & Pick<PropDef, 'id' | 'name' | 'type'>): PropDef => ({
  options: [],
  ...partial,
});

function DatabaseHarness({ databaseId }: { databaseId: string }) {
  const state = useWorkspace();
  const page = state.pages[databaseId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

async function openSession(vault = new MemoryVault()) {
  let sequence = 0;
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => `history${++sequence}`), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  setSession(opened.value);
  clearPropertyHistory();
  return opened.value;
}

describe('toggleRowSelection', () => {
  const rows = ['r1', 'r2', 'r3', 'r4', 'r5'];

  it('toggles individual rows', () => {
    const a = toggleRowSelection(new Set(), rows, 'r2', null, false);
    expect([...a]).toEqual(['r2']);
    const b = toggleRowSelection(a, rows, 'r4', 'r2', false);
    expect([...b]).toEqual(['r2', 'r4']);
    const c = toggleRowSelection(b, rows, 'r2', 'r4', false);
    expect([...c]).toEqual(['r4']);
  });

  it('selects and deselects a range on shift-click', () => {
    const start = toggleRowSelection(new Set(), rows, 'r2', null, false);
    const forward = toggleRowSelection(start, rows, 'r4', 'r2', true);
    expect([...forward]).toEqual(['r2', 'r3', 'r4']);

    const backward = toggleRowSelection(new Set(['r4']), rows, 'r1', 'r4', true);
    expect([...backward].sort()).toEqual(['r1', 'r2', 'r3', 'r4']);

    const deselectRange = toggleRowSelection(new Set(['r1', 'r2', 'r3', 'r4']), rows, 'r2', 'r4', true);
    expect([...deselectRange]).toEqual(['r1']);
  });
});

describe('resolveBulkValue', () => {
  it('clears any property to null', () => {
    const prop = makeProp({ id: 'p1', name: 'Status', type: 'text' });
    expect(resolveBulkValue('hello', prop, { kind: 'clear' })).toBeNull();
  });

  it('resolves scalar property types', () => {
    expect(
      resolveBulkValue(null, makeProp({ id: 't', name: 'Text', type: 'text' }), {
        kind: 'scalar',
        text: 'hello',
        checked: false,
        optionId: null,
      }),
    ).toBe('hello');
    expect(
      resolveBulkValue(null, makeProp({ id: 'n', name: 'Num', type: 'number' }), {
        kind: 'scalar',
        text: '42.5',
        checked: false,
        optionId: null,
      }),
    ).toBe(42.5);
    expect(
      resolveBulkValue(null, makeProp({ id: 'n', name: 'Num', type: 'number' }), {
        kind: 'scalar',
        text: 'abc',
        checked: false,
        optionId: null,
      }),
    ).toBeNull();
    expect(
      resolveBulkValue(null, makeProp({ id: 'd', name: 'Date', type: 'date' }), {
        kind: 'scalar',
        text: '2026-11-20',
        checked: false,
        optionId: null,
      }),
    ).toBe('2026-11-20');
    expect(
      resolveBulkValue(null, makeProp({ id: 'c', name: 'Done', type: 'checkbox' }), {
        kind: 'scalar',
        text: '',
        checked: true,
        optionId: null,
      }),
    ).toBe(true);
    expect(
      resolveBulkValue(null, makeProp({ id: 's', name: 'Status', type: 'select' }), {
        kind: 'scalar',
        text: '',
        checked: false,
        optionId: 'opt-1',
      }),
    ).toBe('opt-1');
  });

  it('supports replace, add and remove for multiSelect', () => {
    const prop = makeProp({ id: 'tags', name: 'Tags', type: 'multiSelect' });
    expect(resolveBulkValue(['a', 'b'], prop, { kind: 'list', items: ['c'], mode: 'replace' })).toEqual([
      'c',
    ]);
    expect(resolveBulkValue(['a', 'b'], prop, { kind: 'list', items: ['b', 'c'], mode: 'add' })).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(resolveBulkValue(['a', 'b'], prop, { kind: 'list', items: ['a'], mode: 'remove' })).toEqual(['b']);
    expect(resolveBulkValue(['a'], prop, { kind: 'list', items: ['a'], mode: 'remove' })).toBeNull();
  });

  it('deduplicates and removes relations case-insensitively', () => {
    const prop = makeProp({ id: 'rel', name: 'Project', type: 'relation' });
    expect(
      resolveBulkValue(['Alpha'], prop, { kind: 'list', items: ['alpha', 'Beta'], mode: 'add' }),
    ).toEqual(['Alpha', 'Beta']);
    expect(
      resolveBulkValue(['Alpha', 'Beta'], prop, { kind: 'list', items: ['alpha'], mode: 'remove' }),
    ).toEqual(['Beta']);
  });
});

describe('DatabaseView bulk selection and editing', () => {
  let host: HTMLElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    clearPropertyHistory();
    document.body.innerHTML = '';
  });

  it('selects pages with checkboxes and edits a property across all selected rows in one undo step', async () => {
    let seq = 0;
    const newId = () => `id${++seq}`;
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    clearPropertyHistory();

    const now = 1000;
    const seeded = session.executeAll([
      {
        type: 'page.create',
        id: 'db1',
        parentId: null,
        title: 'Tasks',
        kind: 'database',
        now,
        database: {
          properties: [
            {
              id: 'status',
              name: 'Status',
              type: 'select',
              options: [
                { id: 'todo', name: 'To do', color: 'gray' },
                { id: 'done', name: 'Done', color: 'green' },
              ],
            },
            { id: 'flag', name: 'Approved', type: 'checkbox', options: [] },
          ],
          views: [
            {
              id: 'v1',
              name: 'Table',
              type: 'table',
              filters: [],
              sorts: [],
              hidden: [],
              groupBy: null,
              dateProp: null,
            },
          ],
        },
      },
      {
        type: 'page.create',
        id: 'row1',
        parentId: 'db1',
        title: 'Alpha',
        now,
        properties: { status: 'todo' },
      },
      {
        type: 'page.create',
        id: 'row2',
        parentId: 'db1',
        title: 'Beta',
        now,
        properties: { status: 'todo' },
      },
      {
        type: 'page.create',
        id: 'row3',
        parentId: 'db1',
        title: 'Gamma',
        now,
        properties: { status: 'todo' },
      },
    ]);
    if (!seeded.ok) throw new Error(seeded.error);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(DatabaseView, { page: session.getState().pages['db1']!, editable: true }));
    });

    const row1Box = host.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]');
    const row3Box = host.querySelector<HTMLInputElement>('input[aria-label="Select Gamma"]');
    expect(row1Box).not.toBeNull();
    expect(row3Box).not.toBeNull();

    await act(async () => {
      row1Box!.click();
      row3Box!.click();
    });

    const bulkBar = host.querySelector('.db-bulk-bar');
    expect(bulkBar?.textContent).toContain('2 selected');

    const editButton = Array.from(bulkBar!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit property'),
    );
    expect(editButton).toBeDefined();

    await act(async () => {
      editButton!.click();
    });

    const popover = document.body.querySelector('.db-bulk-popover');
    expect(popover).not.toBeNull();

    const doneOption = Array.from(popover!.querySelectorAll<HTMLButtonElement>('.option-row')).find((b) =>
      b.textContent?.includes('Done'),
    );
    expect(doneOption).toBeDefined();

    await act(async () => {
      doneOption!.click();
    });

    const applyButton = Array.from(popover!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === 'Apply',
    );
    expect(applyButton?.disabled).toBe(false);

    await act(async () => {
      applyButton!.click();
    });

    expect(session.getState().pages['row1']!.properties['status']).toBe('done');
    expect(session.getState().pages['row2']!.properties['status']).toBe('todo');
    expect(session.getState().pages['row3']!.properties['status']).toBe('done');

    // Focus inside the official database table routes Undo to this database's property history.
    const historyTarget = host.querySelector<HTMLButtonElement>('.database button');
    expect(historyTarget).not.toBeNull();
    await act(async () => {
      historyTarget!.focus();
      undoRedo('undo', historyTarget);
    });
    expect(session.getState().pages['row1']!.properties['status']).toBe('todo');
    expect(session.getState().pages['row3']!.properties['status']).toBe('todo');

    // Select all checkbox selects every visible row
    const selectAll = host.querySelector<HTMLInputElement>('input[aria-label="Select all rows"]');
    expect(selectAll).not.toBeNull();
    await act(async () => {
      selectAll!.click();
    });
    expect(host.querySelector('.db-bulk-bar')?.textContent).toContain('3 selected');

    // The database retains ten page-property operations for this context.
    for (let i = 0; i < 11; i++) {
      const result = run({
        type: 'page.setProperties',
        id: 'row1',
        values: { flag: i % 2 === 0 },
        now: now + i + 1,
      });
      expect(result.ok).toBe(true);
      expect(await session.flush()).toBe(true);
    }
    for (let i = 0; i < 10; i++) {
      expect(stepProperties('undo', { kind: 'database', databaseId: 'db1' })).toBe(true);
      expect(await session.flush()).toBe(true);
    }
    expect(session.getState().pages['row1']!.properties['flag']).toBe(true);
    expect(stepProperties('undo', { kind: 'database', databaseId: 'db1' })).toBe(false);

    // An out-of-band mutation makes the next history step stale; repeated Undo must preserve it.
    const staleMutation = run({
      type: 'page.setProperties',
      id: 'row1',
      values: { flag: false },
      now: now + 20,
    });
    expect(staleMutation.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    const externalMutation = session.execute({
      type: 'page.setProperties',
      id: 'row1',
      values: { flag: true },
      now: now + 21,
    });
    expect(externalMutation.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    const historyCount = session.historyBudget.entryCount;
    expect(stepProperties('undo', { kind: 'database', databaseId: 'db1' })).toBe(true);
    expect(session.getState().pages['row1']!.properties['flag']).toBe(true);
    expect(session.historyBudget.entryCount).toBe(historyCount);
    expect(stepProperties('undo', { kind: 'database', databaseId: 'db1' })).toBe(true);
    expect(session.getState().pages['row1']!.properties['flag']).toBe(true);

    expect(await session.close()).toBe(true);
    expect(session.historyBudget.entryCount).toBe(0);
  });

  it('routes Undo from the focused official view to that view and preserves another view', async () => {
    const session = await openSession();
    try {
      const seeded = session.executeAll([
        {
          type: 'page.create',
          id: 'history-db',
          parentId: null,
          title: 'History',
          kind: 'database',
          now: 1,
          database: {
            properties: [{ id: 'number', name: 'Number', type: 'number', options: [] }],
            views: ['view-a', 'view-b'].map((id) => ({
              id,
              name: id === 'view-a' ? 'View A' : 'View B',
              type: 'table' as const,
              filters: [],
              sorts: [],
              hidden: [],
              groupBy: null,
              dateProp: null,
            })),
          },
        },
        {
          type: 'page.create',
          id: 'history-row',
          parentId: 'history-db',
          title: 'Row',
          now: 1,
          properties: { number: 2 },
        },
      ]);
      expect(seeded.ok).toBe(true);
      expect(await session.flush()).toBe(true);

      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      await act(async () => {
        root!.render(createElement(DatabaseHarness, { databaseId: 'history-db' }));
      });

      await act(async () =>
        updateView('history-db', 'view-a', (view) => ({
          ...view,
          footerCalculations: { title: 'countAll' },
        })),
      );
      expect(await session.flush()).toBe(true);
      await act(async () =>
        updateView('history-db', 'view-b', (view) => ({
          ...view,
          footerCalculations: { title: 'countAll' },
        })),
      );
      expect(await session.flush()).toBe(true);

      const viewATab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
        tab.textContent?.includes('View A'),
      );
      expect(viewATab).toBeDefined();
      await act(async () => viewATab!.click());
      expect(viewATab!.getAttribute('aria-selected')).toBe('true');
      expect(
        session
          .getState()
          .pages['history-db']!.database!.views.map((view) => [
            view.id,
            view.conditionalFormats?.length ?? 0,
            view.footerCalculations?.title ?? null,
          ]),
      ).toEqual([
        ['view-a', 0, 'countAll'],
        ['view-b', 0, 'countAll'],
      ]);

      await act(async () => {
        viewATab!.focus();
        undoRedo('undo', viewATab!);
      });
      expect(
        session
          .getState()
          .pages['history-db']!.database!.views.map((view) => [
            view.id,
            view.conditionalFormats?.length ?? 0,
            view.footerCalculations?.title ?? null,
          ]),
      ).toEqual([
        ['view-a', 0, null],
        ['view-b', 0, 'countAll'],
      ]);
      expect(await session.flush()).toBe(true);

      const externalDatabase = session.getState().pages['history-db']!.database!;
      expect(
        session.execute({
          type: 'database.set',
          id: 'history-db',
          database: {
            ...externalDatabase,
            views: externalDatabase.views.map((view) =>
              view.id === 'view-a' ? { ...view, footerCalculations: { title: 'countEmpty' as const } } : view,
            ),
          },
          now: 3,
        }).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);
      await act(async () => {
        undoRedo('redo', viewATab!);
      });
      expect(
        session
          .getState()
          .pages['history-db']!.database!.views.map((view) => [
            view.id,
            view.footerCalculations?.title ?? null,
          ]),
      ).toEqual([
        ['view-a', 'countEmpty'],
        ['view-b', 'countAll'],
      ]);
      await act(async () => {
        undoRedo('redo', viewATab!);
      });
      expect(
        session
          .getState()
          .pages['history-db']!.database!.views.map((view) => [
            view.id,
            view.footerCalculations?.title ?? null,
          ]),
      ).toEqual([
        ['view-a', 'countEmpty'],
        ['view-b', 'countAll'],
      ]);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) expect(await session.close()).toBe(true);
    }
  });

  it('evicts the oldest committed step when a third 11 MiB page edit crosses the shared budget', async () => {
    const session = await openSession();
    try {
      const ids = ['large-a', 'large-b', 'large-c'];
      expect(
        session.executeAll(
          ids.map((id) => ({ type: 'page.create' as const, id, parentId: null, title: id, now: 1 })),
        ).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);

      const payload = 'x'.repeat(11 * 1024 * 1024);
      for (const id of ids) {
        expect(
          run({ type: 'page.setFields', id, properties: {}, extra: { probe: payload }, now: 2 }).ok,
        ).toBe(true);
        expect(await session.flush()).toBe(true);
      }

      expect(ids.map((pageId) => propertyHistorySequence('undo', { kind: 'page', pageId }))).toEqual([
        null,
        2,
        3,
      ]);
      expect(session.historyBudget.usedBytes).toBeLessThanOrEqual(MAX_SESSION_HISTORY_BYTES);
      expect(session.historyBudget.entryCount).toBe(2);
    } finally {
      expect(await session.close()).toBe(true);
    }
  });

  it('keeps Pilot Data history behind an official bulk edit, undo, and redo in shared order', async () => {
    const vault = new MemoryVault();
    const session = await openSession(vault);
    try {
      const seeded = session.executeAll([
        {
          type: 'page.create',
          id: 'history-data-db',
          parentId: null,
          title: 'Data history',
          kind: 'database',
          now: 1,
          database: {
            properties: [{ id: 'number', name: 'Number', type: 'number', options: [] }],
            views: [
              {
                id: 'data-view',
                name: 'Data view',
                type: 'table',
                filters: [],
                sorts: [],
                hidden: [],
                groupBy: null,
                dateProp: null,
              },
            ],
          },
        },
        ...['data-row-a', 'data-row-b'].map((id) => ({
          type: 'page.create' as const,
          id,
          parentId: 'history-data-db',
          title: id,
          now: 1,
          properties: { number: 2 },
        })),
      ]);
      expect(seeded.ok).toBe(true);
      expect(await session.flush()).toBe(true);

      expect(
        session.patchPilotDataCell({
          databaseId: 'history-data-db',
          rowId: 'data-row-a',
          propertyId: 'number',
          value: 3,
          expectedRevision: session.pilotDataRevision('history-data-db'),
        }).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(session.pilotDataHistorySnapshot('history-data-db').canUndo).toBe(true);

      expect(
        setValues([
          { rowId: 'data-row-a', propId: 'number', value: 4 },
          { rowId: 'data-row-b', propId: 'number', value: 4 },
        ]),
      ).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(stepProperties('undo', { kind: 'database', databaseId: 'history-data-db' })).toBe(true);
      expect(await session.flush()).toBe(true);
      expect([
        session.getState().pages['data-row-a']!.properties.number,
        session.getState().pages['data-row-b']!.properties.number,
      ]).toEqual([3, 2]);

      const undoData = session.pilotDataHistoryChange({
        databaseId: 'history-data-db',
        direction: 'undo',
        expectedRevision: session.pilotDataRevision('history-data-db'),
      });
      expect(undoData.ok && undoData.status).toBe('staged');
      expect(await session.flush()).toBe(true);
      expect([
        session.getState().pages['data-row-a']!.properties.number,
        session.getState().pages['data-row-b']!.properties.number,
      ]).toEqual([2, 2]);

      const redoData = session.pilotDataHistoryChange({
        databaseId: 'history-data-db',
        direction: 'redo',
        expectedRevision: session.pilotDataRevision('history-data-db'),
      });
      expect(redoData.ok && redoData.status).toBe('staged');
      expect(await session.flush()).toBe(true);
      expect([
        session.getState().pages['data-row-a']!.properties.number,
        session.getState().pages['data-row-b']!.properties.number,
      ]).toEqual([3, 2]);

      expect(stepProperties('redo', { kind: 'database', databaseId: 'history-data-db' })).toBe(true);
      expect(await session.flush()).toBe(true);
      expect([
        session.getState().pages['data-row-a']!.properties.number,
        session.getState().pages['data-row-b']!.properties.number,
      ]).toEqual([4, 4]);
      expect(await session.close()).toBe(true);

      const reopened = await openSession(vault);
      try {
        expect(reopened.pilotDataHistorySnapshot('history-data-db')).toEqual({
          canUndo: false,
          canRedo: false,
        });
        expect([
          reopened.getState().pages['data-row-a']!.properties.number,
          reopened.getState().pages['data-row-b']!.properties.number,
        ]).toEqual([4, 4]);
      } finally {
        expect(await reopened.close()).toBe(true);
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });
});
