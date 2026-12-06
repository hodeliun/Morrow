// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { copyMock } = vi.hoisted(() => ({ copyMock: vi.fn(async (_text: string) => true) }));
vi.mock('../../platform/desktop', async (importOriginal) => ({
  ...(await importOriginal()),
  copyText: copyMock,
}));

import { rowsOf } from '../../../core/database';
import { parseRowClipboardText } from '../../../core/rowClipboard';
import { rowInsertionIndex } from '../../../core/rowOperations';
import type { WorkspaceState } from '../../../core/model';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { closeConfirm, getUi, setUi } from '../../ui';
import { clearPropertyHistory, setSession, stepProperties, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';
import { createRowAsync } from './data';

let sequence = 0;
let activeSession: WorkspaceSession | null = null;
let replacementSession: WorkspaceSession | null = null;
let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

function LiveDatabase({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

async function openDatabase(
  withSequence = false,
  viewOptions: { groupBy?: string | null; groupOrder?: string[]; limit?: number } = {},
): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(
    new VaultRepository(new MemoryVault(), () => `row-actions-${++sequence}`),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  const seeded = activeSession.executeAll([
    {
      type: 'page.create',
      id: 'db-actions',
      parentId: null,
      title: 'Actions',
      kind: 'database',
      now: 1,
      database: {
        properties: [
          { id: 'label', name: 'Label', type: 'text', options: [] },
          { id: 'checked', name: 'Checked', type: 'checkbox', options: [] },
        ],
        views: [
          {
            id: 'table-actions',
            name: 'Table',
            type: 'table',
            filters: [],
            sorts: [],
            hidden: [],
            groupBy: viewOptions.groupBy ?? null,
            dateProp: null,
            ...(viewOptions.groupOrder ? { groupOrder: viewOptions.groupOrder } : {}),
            ...(viewOptions.limit === undefined ? {} : { limit: viewOptions.limit }),
          },
        ],
      },
    },
    {
      type: 'page.create',
      id: 'row-alpha',
      parentId: 'db-actions',
      title: 'Alpha',
      now: 2,
      properties: { label: 'A', checked: false },
      extra: { source: 'synthetic', nested: { keep: true } },
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Alpha note' }] }] },
    },
    {
      type: 'page.create',
      id: 'row-beta',
      parentId: 'db-actions',
      title: 'Beta',
      now: 3,
      properties: { label: 'B', checked: viewOptions.groupBy === 'checked' },
    },
    {
      type: 'page.create',
      id: 'row-gamma',
      parentId: 'db-actions',
      title: 'Gamma',
      now: 4,
      properties: { label: 'C', checked: false },
    },
    {
      type: 'page.create',
      id: 'row-delta',
      parentId: 'db-actions',
      title: 'Delta',
      now: 5,
      properties: { label: 'D', checked: false },
    },
  ]);
  if (!seeded.ok) throw new Error(seeded.error);
  if (withSequence) {
    const page = activeSession.getState().pages['db-actions']!;
    const configured = activeSession.execute({
      type: 'database.set',
      id: page.id,
      now: 6,
      database: {
        ...page.database!,
        properties: [
          ...page.database!.properties,
          {
            id: 'serial',
            name: 'Serial',
            type: 'number',
            options: [],
            fillMode: 'default',
            defaultSequence: { start: 101, increment: 1 },
          },
        ],
      },
    });
    if (!configured.ok) throw new Error(configured.error);
    if (!(await activeSession.flush())) throw new Error(activeSession.saveStatus.error ?? 'Sequence schema did not save.');
  }
  return activeSession;
}

async function mountDatabase(): Promise<void> {
  if (!activeSession) throw new Error('A synthetic database session is required.');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(LiveDatabase, { dbId: 'db-actions' }));
  });
  await flushTicks();
}

async function flushTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

function selectRow(title: string, shiftKey = false): HTMLInputElement {
  const checkbox = host?.querySelector<HTMLInputElement>(`input[aria-label="Select ${title}"]`);
  if (!checkbox) throw new Error(`Could not find selection checkbox for ${title}.`);
  if (shiftKey) checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  else checkbox.click();
  return checkbox;
}

async function openActionsMenu(): Promise<HTMLElement> {
  const button = host?.querySelector<HTMLButtonElement>('button[aria-label="Row actions"]');
  if (!button) throw new Error('Could not find the row actions menu button.');
  await act(async () => button.click());
  await flushTicks(1);
  const menu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Row actions"]');
  if (!menu) throw new Error('The row actions menu did not open.');
  return menu;
}

async function chooseMenuItem(menu: HTMLElement, label: string): Promise<void> {
  const button = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Could not find menu item ${label}.`);
  await act(async () => button.click());
  await flushTicks();
}

function liveIds(state: WorkspaceState): string[] {
  return rowsOf(state, 'db-actions').map((row) => row.id);
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  if (activeSession) {
    await activeSession.close();
    activeSession = null;
  }
  if (replacementSession) {
    await replacementSession.close();
    replacementSession = null;
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
  clearPropertyHistory();
  closeConfirm();
  setUi({ toasts: [] });
  copyMock.mockReset();
  copyMock.mockResolvedValue(true);
  setPreferences({ locale: 'en', readingMode: false });
});

describe('database row actions (#378)', () => {
  it('copies the selected rows through one injected v1 clipboard bridge call in visible order', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => {
      selectRow('Gamma');
      selectRow('Alpha');
    });

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Copy rows');

    expect(copyMock).toHaveBeenCalledTimes(1);
    const text = copyMock.mock.calls[0]?.[0];
    expect(typeof text).toBe('string');
    const payload = parseRowClipboardText(text!);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.value.rows.map((row) => row.page.id)).toEqual(['row-alpha', 'row-gamma']);
    expect(payload.value.rows[0]?.page.extra).toEqual({ source: 'synthetic', nested: { keep: true } });
    expect(payload.value.rows[0]?.doc.content?.[0]?.content?.[0]).toMatchObject({ text: 'Alpha note' });
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]')?.checked).toBe(true);
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Gamma"]')?.checked).toBe(true);
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
  });

  it('previews destination property incompatibility without mutating the session or using the clipboard', async () => {
    const session = await openDatabase();
    const seeded = session.execute({
      type: 'page.create',
      id: 'db-conflict',
      parentId: null,
      title: 'Conflict',
      kind: 'database',
      now: 20,
      database: {
        properties: [{ id: 'score', name: 'Score', type: 'number', options: [] }],
        views: [],
      },
    });
    expect(seeded.ok).toBe(true);
    await mountDatabase();
    await act(async () => selectRow('Alpha'));
    const before = session.getState();

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Preview move…');

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.querySelector('[data-testid="row-move-preview-only"]')?.textContent).toMatch(/no rows will be moved/i);
    expect(dialog?.textContent).toContain('YAML fields kept with these rows');
    expect(dialog?.textContent).toContain('source: "synthetic"');
    const destination = dialog?.querySelector<HTMLSelectElement>('[data-testid="row-move-preview-destination"]');
    expect(destination?.value).toBe('db-conflict');
    const mapping = dialog?.querySelector<HTMLSelectElement>('select[aria-label="Map Label to"]');
    expect(mapping).not.toBeNull();
    await act(async () => {
      mapping!.value = 'score';
      mapping!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(dialog?.querySelector('[role="alert"]')?.textContent).toMatch(/cannot map/i);
    expect(session.getState()).toBe(before);
    expect(copyMock).not.toHaveBeenCalled();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]')?.checked).toBe(true);

    await act(async () => {
      dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
    });
    expect(session.getState()).toBe(before);
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]')?.checked).toBe(true);
  });

  it('uses arranged grouped order for copy and duplicate batches', async () => {
    const session = await openDatabase(false, { groupBy: 'checked', groupOrder: ['true', 'false'] });
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    const renderedIds = Array.from(host?.querySelectorAll<HTMLTableRowElement>('table.db-table tbody tr[data-row-id]') ?? [])
      .map((row) => row.dataset.rowId);
    expect(renderedIds.slice(0, 2)).toEqual(['row-beta', 'row-alpha']);

    let menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Copy rows');
    const copiedText = copyMock.mock.calls[0]?.[0];
    expect(copiedText).toBeDefined();
    const copied = parseRowClipboardText(copiedText!);
    expect(copied.ok).toBe(true);
    if (copied.ok) expect(copied.value.rows.map((row) => row.page.id)).toEqual(['row-beta', 'row-alpha']);

    menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Beta copy', 'Alpha copy']);
  });

  it('anchors grouped insertion to the last selected row in visible order', async () => {
    const session = await openDatabase(false, { groupBy: 'checked', groupOrder: ['true', 'false'] });
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    const before = liveIds(session.getState());
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Insert below');

    const after = liveIds(session.getState());
    const insertedId = after.find((id) => !before.includes(id));
    expect(insertedId).toBeDefined();
    expect(after.indexOf(insertedId!)).toBe(after.indexOf('row-alpha') + 1);
  });

  it('refuses v1 relation copy before the bridge while keeping safe internal duplication available', async () => {
    const session = await openDatabase();
    const sourceDatabase = session.getState().pages['db-actions']!.database!;
    const targetDatabase = {
      properties: sourceDatabase.properties.filter((property) => property.id === 'label'),
      views: [{ ...sourceDatabase.views[0]!, id: 'table-target' }],
    };
    const seeded = session.executeAll([
      {
        type: 'page.create', id: 'db-target', parentId: null, title: 'Targets', kind: 'database', now: 100,
        database: targetDatabase,
      },
      {
        type: 'page.create', id: 'target-row', parentId: 'db-target', title: 'Target', now: 101,
        properties: { label: 'T' },
      },
      {
        type: 'database.set', id: 'db-actions', now: 102,
        database: {
          ...sourceDatabase,
          properties: [...sourceDatabase.properties, {
            id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-target',
          }],
        },
      },
      { type: 'page.setProperties', id: 'row-alpha', values: { related: ['Target'] }, now: 103 },
    ]);
    expect(seeded.ok).toBe(true);
    await mountDatabase();
    await act(async () => selectRow('Alpha'));

    let menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Copy rows');
    expect(copyMock).not.toHaveBeenCalled();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error' });
    expect(getUi().toasts.at(-1)?.message).toContain('stable row ids');

    menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copy = rowsOf(session.getState(), 'db-actions').find((row) => row.title === 'Alpha copy');
    expect(copy?.properties.related).toEqual(['Target']);
    expect(copyMock).not.toHaveBeenCalled();
  });

  it('duplicates selected rows as one batch, focuses/selects the copies, and provides one contextual Undo', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Gamma');
    });
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');

    const state = session.getState();
    const copies = rowsOf(state, 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Alpha copy', 'Gamma copy']);
    expect(copies[0]?.properties.label).toBe('A');
    expect(copies[0]?.extra).toEqual({ source: 'synthetic', nested: { keep: true } });
    expect(state.docs[copies[0]!.id]?.content?.[0]?.content?.[0]).toMatchObject({ text: 'Alpha note' });
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha copy"]')?.checked).toBe(true);
    expect(document.activeElement).toBe(
      host?.querySelector<HTMLInputElement>(`tr[data-row-id="${copies[0]!.id}"] .db-title-input`),
    );
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    expect(getUi().toasts.filter((toast) => toast.action)).toHaveLength(1);
    expect(stepProperties('undo')).toBe(false);

    await act(async () => getUi().toasts.at(-1)?.action?.run());
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
    expect(session.getState().pages[copies[0]!.id]?.trashedAt).not.toBeNull();
  });

  it('refuses duplicate Undo when a child page was added to a copied row', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => selectRow('Alpha'));
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');

    const copy = rowsOf(session.getState(), 'db-actions').find((row) => row.title === 'Alpha copy');
    expect(copy).toBeDefined();
    if (!copy) return;
    const createdChild = session.execute({
      type: 'page.create',
      id: 'row-copy-child',
      parentId: copy.id,
      title: 'New child',
      now: 50,
    });
    expect(createdChild.ok).toBe(true);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');

    await act(async () => undo?.run());
    expect(session.getState().pages[copy.id]?.trashedAt).toBeNull();
    expect(session.getState().pages['row-copy-child']?.parentId).toBe(copy.id);
    expect(rowsOf(session.getState(), 'db-actions')).toHaveLength(5);
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error' });
    expect(getUi().toasts.at(-1)?.message).toContain('child pages');
  });

  it('only duplicates selected rows still rendered after a view limit shrinks', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    const databasePage = session.getState().pages['db-actions']!;
    const changed = session.execute({
      type: 'database.set',
      id: 'db-actions',
      now: 60,
      database: {
        ...databasePage.database!,
        views: databasePage.database!.views.map((view) => ({ ...view, limit: 1 })),
      },
    });
    expect(changed.ok).toBe(true);
    await flushTicks();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]')?.checked).toBe(true);
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')).toBeNull();

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Alpha copy']);
  });

  it('disables reorder while Limited hides siblings and enables it after Show All', async () => {
    const session = await openDatabase(false, { limit: 2 });
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    let menu = await openActionsMenu();
    const limitedMoveDown = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === 'Move down',
    );
    expect(limitedMoveDown?.disabled).toBe(true);

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const showAll = Array.from(host?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Show all',
    );
    expect(showAll).toBeDefined();
    await act(async () => showAll?.click());
    await flushTicks();

    menu = await openActionsMenu();
    const fullMoveDown = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === 'Move down',
    );
    expect(fullMoveDown?.disabled).toBe(false);
    await chooseMenuItem(menu, 'Move down');
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-gamma', 'row-beta', 'row-delta']);
  });

  it('revalidates insert Undo against the current rendered rows', async () => {
    const session = await openDatabase(false, { limit: 2 });
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    const menu = await openActionsMenu();
    const before = new Set(liveIds(session.getState()));
    await chooseMenuItem(menu, 'Insert below');

    const inserted = rowsOf(session.getState(), 'db-actions').find((row) => !before.has(row.id));
    expect(inserted).toBeDefined();
    if (!inserted) return;
    expect(host?.querySelector(`tr[data-row-id="${inserted.id}"]`)).toBeNull();
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    expect(session.getState().pages[inserted.id]?.trashedAt).toBeNull();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error', message: 'The table changed while this action was waiting. Try again.' });

    const showAll = Array.from(host?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Show all',
    );
    await act(async () => showAll?.click());
    await flushTicks();
    expect(host?.querySelector(`tr[data-row-id="${inserted.id}"]`)).not.toBeNull();
    await act(async () => undo?.run());
    expect(session.getState().pages[inserted.id]?.trashedAt).not.toBeNull();
  });

  it('excludes a collapsed group from the selected batch after selection', async () => {
    const session = await openDatabase(false, { groupBy: 'checked' });
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    const collapsedGroup = host?.querySelector<HTMLElement>('section.db-group[aria-label="Not checked"]');
    expect(collapsedGroup).toBeDefined();
    await act(async () => collapsedGroup?.querySelector<HTMLButtonElement>('.db-group-head')?.click());
    await flushTicks();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha"]')).toBeNull();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')?.checked).toBe(true);

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Beta copy']);
  });

  it('inserts above the selected row, then focuses and selects the newly created row', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Insert above');

    const ids = liveIds(session.getState());
    expect(ids).toHaveLength(5);
    expect(ids[1]).not.toBe('row-beta');
    expect(ids[2]).toBe('row-beta');
    const createdId = ids[1]!;
    expect(host?.querySelector<HTMLInputElement>(`tr[data-row-id="${createdId}"] .db-row-checkbox`)?.checked).toBe(true);
    expect(document.activeElement).toBe(
      host?.querySelector<HTMLInputElement>(`tr[data-row-id="${createdId}"] .db-title-input`),
    );
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');

    await act(async () => host?.querySelector<HTMLButtonElement>('button[aria-label="Clear selection"]')?.click());
    await act(async () => selectRow('Delta'));
    const belowMenu = await openActionsMenu();
    await chooseMenuItem(belowMenu, 'Insert below');
    const afterBelow = liveIds(session.getState());
    expect(afterBelow).toHaveLength(6);
    expect(afterBelow.at(-2)).toBe('row-delta');
    expect(afterBelow.at(-1)).not.toBe('row-delta');
  });

  it('inserts a sequenced row at the stable anchor through the durable reservation route', async () => {
    const session = await openDatabase(true);
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Insert above');

    const rows = rowsOf(session.getState(), 'db-actions');
    expect(rows).toHaveLength(5);
    expect(rows[1]?.id).not.toBe('row-beta');
    expect(rows[2]?.id).toBe('row-beta');
    expect(rows[1]?.properties.serial).toBe(101);
    expect(session.saveStatus.errorCode).toBeNull();
  });

  it('revalidates a sequenced insertion anchor after the reservation wait and creates no row if it vanished', async () => {
    const session = await openDatabase(true);
    let resolutions = 0;
    const result = await session.createSequencedDatabaseRow(
      {
        type: 'page.create',
        id: 'row-stale-anchor-create',
        parentId: 'db-actions',
        title: '',
        now: 100,
        index: 1,
      },
      undefined,
      (state) => {
        resolutions += 1;
        if (resolutions === 1) return rowInsertionIndex(state, 'db-actions', 'row-beta', 'before');
        const trashed = session.execute({ type: 'page.trash', id: 'row-beta', now: 101 });
        if (!trashed.ok) throw new Error(trashed.error);
        return rowInsertionIndex(session.getState(), 'db-actions', 'row-beta', 'before');
      },
    );

    expect(resolutions).toBe(2);
    expect(result.ok).toBe(false);
    expect(session.getState().pages['row-stale-anchor-create']).toBeUndefined();
    expect(session.getState().pages['row-beta']?.trashedAt).not.toBeNull();
  });

  it('refuses a sequenced insert if the workspace session changes while reservation persistence is pending', async () => {
    const session = await openDatabase(true);
    const openedReplacement = await WorkspaceSession.open(
      new VaultRepository(new MemoryVault(), () => `replacement-${++sequence}`),
      { delayMs: 0 },
    );
    if (!openedReplacement.ok) throw new Error(openedReplacement.error);
    replacementSession = openedReplacement.value;

    let flushCalls = 0;
    let releaseReservation!: () => void;
    const reservationGate = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    const originalFlush = session.queue.flush.bind(session.queue);
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      flushCalls += 1;
      if (flushCalls >= 2) await reservationGate;
      return originalFlush();
    });

    const creation = createRowAsync('db-actions', {}, '', 'row-stale-session', {
      anchorRowId: 'row-beta',
      placement: 'before',
    });
    for (let attempt = 0; attempt < 20 && flushCalls < 2; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(flushCalls).toBeGreaterThanOrEqual(2);
    setSession(replacementSession);
    releaseReservation();

    expect(await creation).toBeNull();
    expect(session.getState().pages['row-stale-session']).toBeUndefined();
    await originalFlush();
  });

  it('does not finish a sequenced insert when its anchor becomes unrendered during reservation', async () => {
    const session = await openDatabase(true);
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    let flushCalls = 0;
    let releaseReservation!: () => void;
    const reservationGate = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    const originalFlush = session.queue.flush.bind(session.queue);
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      flushCalls += 1;
      if (flushCalls >= 2) await reservationGate;
      return originalFlush();
    });

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Insert below');
    for (let attempt = 0; attempt < 20 && flushCalls < 2; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(flushCalls).toBeGreaterThanOrEqual(2);

    const search = host?.querySelector<HTMLInputElement>('input[aria-label="Search rows"]');
    expect(search).toBeDefined();
    await act(async () => {
      if (!search) return;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(search, 'Alpha');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushTicks();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')).toBeNull();
    releaseReservation();
    await flushTicks();

    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error', message: 'The table changed while this action was waiting. Try again.' });
    await originalFlush();
  });

  it('moves selected rows in complete manual view order and restores order with its single Undo', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => {
      selectRow('Beta');
      selectRow('Gamma');
    });
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Move down');

    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-delta', 'row-beta', 'row-gamma']);
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')?.checked).toBe(true);
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Gamma"]')?.checked).toBe(true);
    expect(document.activeElement).toBe(host?.querySelector<HTMLInputElement>('tr[data-row-id="row-beta"] .db-title-input'));
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    await act(async () => getUi().toasts.at(-1)?.action?.run());
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
  });

  it('rechecks protection at the action invocation and leaves the selected batch untouched', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    session.protectedReasons.set('row-beta', 'Synthetic protection for this test.');
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');

    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
    expect(session.getState().pages['row-beta']?.trashedAt).toBeNull();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error', message: 'Synthetic protection for this test.' });
  });

  it('keeps selection intact when trash confirmation is cancelled and offers one Undo after confirmation', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    let menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Move to trash');
    expect(getUi().confirm).not.toBeNull();
    expect(session.getState().pages['row-beta']?.trashedAt).toBeNull();
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')?.checked).toBe(true);

    await act(async () => closeConfirm());
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Beta"]')?.checked).toBe(true);

    menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Move to trash');
    const confirm = getUi().confirm;
    expect(confirm).not.toBeNull();
    await act(async () => {
      closeConfirm();
      confirm?.onConfirm();
    });
    expect(session.getState().pages['row-beta']?.trashedAt).not.toBeNull();
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-gamma', 'row-delta']);
    expect(document.activeElement).toBe(host?.querySelector<HTMLInputElement>('tr[data-row-id="row-gamma"] .db-title-input'));
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    await act(async () => getUi().toasts.at(-1)?.action?.run());
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
  });

  it('refuses confirmed trash if a selected row is hidden before confirmation', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => selectRow('Beta'));
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Move to trash');
    const confirm = getUi().confirm;
    expect(confirm).not.toBeNull();

    const databasePage = session.getState().pages['db-actions']!;
    const changed = session.execute({
      type: 'database.set',
      id: 'db-actions',
      now: 80,
      database: {
        ...databasePage.database!,
        views: databasePage.database!.views.map((view) => ({ ...view, limit: 1 })),
      },
    });
    expect(changed.ok).toBe(true);
    await flushTicks();
    await act(async () => {
      closeConfirm();
      confirm?.onConfirm();
    });

    expect(session.getState().pages['row-beta']?.trashedAt).toBeNull();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error', message: 'The table changed while this action was waiting. Try again.' });
  });
});
