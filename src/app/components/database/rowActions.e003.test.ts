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
import * as rowOperations from '../../../core/rowOperations';
import { planReorderRows, rowInsertionIndex } from '../../../core/rowOperations';
import type { WorkspaceState } from '../../../core/model';
import type { VaultOp, VaultOpResult } from '../../../core/vault/plan';
import { readPageText } from '../../../core/vault/pageFile';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { REGISTRY_PATH, VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { restorePage } from '../../operations';
import { closeConfirm, getUi, setUi } from '../../ui';
import { clearPropertyHistory, setSession, stepProperties, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';
import { createRowAsync } from './data';

let sequence = 0;
let activeSession: WorkspaceSession | null = null;
let replacementSession: WorkspaceSession | null = null;
let activeVault: MemoryVault | null = null;
let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
let currentEditable = true;

class FailingRowWriteMemoryVault extends MemoryVault {
  failNextRowWrite = false;
  failPageId: string | null = null;
  failAfterActionWrites: number | null = null;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const failedIndex = this.failAfterActionWrites !== null
      ? (() => {
          let seen = 0;
          return operations.findIndex((operation) =>
            operation.op === 'write' && operation.path.startsWith('Actions/') && ++seen > this.failAfterActionWrites!,
          );
        })()
      : this.failPageId
        ? operations.findIndex((operation) => operation.op === 'write' && operation.id === this.failPageId)
        : this.failNextRowWrite
          ? operations.findIndex((operation) => operation.op === 'write' && operation.path.startsWith('Actions/'))
          : -1;
    if (failedIndex < 0) return super.apply(operations);
    this.failNextRowWrite = false;
    this.failPageId = null;
    this.failAfterActionWrites = null;
    const completed = failedIndex > 0 ? await super.apply(operations.slice(0, failedIndex)) : [];
    return [...completed, { ok: false, code: 'error', message: 'injected row write failure' }];
  }
}

class PausedActionRowWriteMemoryVault extends MemoryVault {
  pauseActionRowWrite = false;
  failPausedActionRowWrite = false;
  onActionRowWriteStarted: (() => void) | null = null;
  waitForActionRowWrite: Promise<void> | null = null;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const rowIndex = this.pauseActionRowWrite
      ? operations.findIndex((operation) => operation.op === 'write' && operation.path.startsWith('Actions/'))
      : -1;
    if (rowIndex < 0) return super.apply(operations);
    this.pauseActionRowWrite = false;
    const completed = rowIndex > 0 ? await super.apply(operations.slice(0, rowIndex)) : [];
    this.onActionRowWriteStarted?.();
    await this.waitForActionRowWrite;
    if (this.failPausedActionRowWrite) {
      this.failPausedActionRowWrite = false;
      return [...completed, { ok: false, code: 'error', message: 'injected paused row write failure' }];
    }
    return [...completed, ...(await super.apply(operations.slice(rowIndex)))];
  }
}

function LiveDatabase({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: currentEditable }) : null;
}

async function openDatabase(
  withSequence = false,
  viewOptions: {
    groupBy?: string | null;
    groupOrder?: string[];
    limit?: number;
    sorted?: boolean;
    filtered?: boolean;
    search?: string;
    withDistribution?: boolean;
    distributionCurrency?: string;
    distributionPrecision?: number;
    distributionTotal?: number;
    distributionCount?: number;
  } = {},
  vault: MemoryVault = new MemoryVault(),
): Promise<WorkspaceSession> {
  activeVault = vault;
  const opened = await WorkspaceSession.open(
    new VaultRepository(activeVault, () => `row-actions-${++sequence}`),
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
          ...(viewOptions.withDistribution ? [
            {
              id: 'total', name: 'Total', type: 'number' as const, options: [], display: 'currency' as const,
              currency: viewOptions.distributionCurrency ?? 'USD',
              ...(viewOptions.distributionPrecision === undefined ? {} : { precision: viewOptions.distributionPrecision }),
            },
            { id: 'count', name: 'Parts', type: 'number' as const, options: [], min: 1, max: 100 },
            {
              id: 'amount', name: 'Amount', type: 'number' as const, options: [], display: 'currency' as const,
              currency: viewOptions.distributionCurrency ?? 'USD',
              ...(viewOptions.distributionPrecision === undefined ? {} : { precision: viewOptions.distributionPrecision }),
            },
          ] : []),
        ],
        views: [
          {
            id: 'table-actions',
            name: 'Table',
            type: 'table',
            filters: viewOptions.filtered
              ? [{ id: 'filter-label', prop: 'label', op: 'contains' as const, value: 'A' }]
              : [],
            sorts: viewOptions.sorted ? [{ prop: 'label', dir: 'asc' as const }] : [],
            hidden: [],
            groupBy: viewOptions.groupBy ?? null,
            dateProp: null,
            ...(viewOptions.groupOrder ? { groupOrder: viewOptions.groupOrder } : {}),
            ...(viewOptions.limit === undefined ? {} : { limit: viewOptions.limit }),
            ...(viewOptions.search === undefined ? {} : { search: viewOptions.search }),
          },
        ],
        ...(viewOptions.withDistribution ? {
          automations: [{
            id: 'mark-standard-share',
            when: { prop: 'amount', value: 33.33 },
            then: { prop: 'checked', value: true },
          }],
        } : {}),
      },
    },
    {
      type: 'page.create',
      id: 'row-alpha',
      parentId: 'db-actions',
      title: 'Alpha',
      now: 2,
      properties: {
        label: 'A', checked: false,
        ...(viewOptions.withDistribution ? {
          total: viewOptions.distributionTotal ?? 100,
          count: viewOptions.distributionCount ?? 3,
        } : {}),
      },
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
  if (!(await activeSession.flush())) throw new Error(activeSession.saveStatus.error ?? 'Synthetic database did not save.');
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

async function addTableAction(name: string, disableWhenChecked = false): Promise<void> {
  const optionsButton = host?.querySelector<HTMLButtonElement>('button.db-options-button');
  if (!optionsButton) throw new Error('Could not find the table options button.');
  await act(async () => optionsButton.click());
  await flushTicks(1);
  const actionsItem = document.body.querySelector<HTMLButtonElement>('[data-action="db-table-actions"]');
  if (!actionsItem) throw new Error('Could not find the table actions settings.');
  await act(async () => actionsItem.click());
  await flushTicks(1);
  const panel = document.body.querySelector<HTMLElement>('.db-table-actions-settings');
  const nameInput = panel?.querySelector<HTMLInputElement>('input[placeholder="e.g. Create follow-up"]');
  if (!panel || !nameInput) throw new Error('The table actions settings did not open.');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(nameInput, name);
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    if (disableWhenChecked) {
      const condition = panel.querySelector<HTMLSelectElement>('[data-action-config="disabledWhen"]');
      if (!condition) throw new Error('Could not find the disabled condition selector.');
      condition.value = 'checked';
      condition.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  const addButton = [...panel.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
    (button) => button.textContent?.includes('Add button'),
  );
  if (!addButton) throw new Error('Could not find the add table action button.');
  await act(async () => addButton.click());
  await flushTicks(2);
}

async function addCurrencyDistributionAction(name: string): Promise<void> {
  const optionsButton = host?.querySelector<HTMLButtonElement>('button.db-options-button');
  if (!optionsButton) throw new Error('Could not find the table options button.');
  await act(async () => optionsButton.click());
  await flushTicks(1);
  const actionsItem = document.body.querySelector<HTMLButtonElement>('[data-action="db-table-actions"]');
  if (!actionsItem) throw new Error('Could not find the table actions settings.');
  await act(async () => actionsItem.click());
  await flushTicks(1);
  const panel = document.body.querySelector<HTMLElement>('.db-table-actions-settings');
  const nameInput = panel?.querySelector<HTMLInputElement>('input[placeholder="e.g. Create follow-up"]');
  const operation = panel?.querySelector<HTMLSelectElement>('[data-action-config="operation"]');
  if (!panel || !nameInput || !operation) throw new Error('The table actions settings did not open.');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(nameInput, name);
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    operation.value = 'distributeCurrency';
    operation.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flushTicks(1);
  const amount = panel.querySelector<HTMLSelectElement>('[data-action-config="amount"]');
  if (!amount) throw new Error('Could not find the amount property selector.');
  await act(async () => {
    amount.value = 'amount';
    amount.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const addButton = [...panel.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
    (button) => button.textContent?.includes('Add button'),
  );
  if (!addButton) throw new Error('Could not find the add table action button.');
  await act(async () => addButton.click());
  await flushTicks(2);
}

function tableActionButton(name: string): HTMLButtonElement {
  const button = [...(host?.querySelectorAll<HTMLButtonElement>('.db-table-action-button') ?? [])].find(
    (candidate) => candidate.getAttribute('aria-label') === name,
  );
  if (!button) throw new Error(`Could not find table action button ${name}.`);
  return button;
}

function liveIds(state: WorkspaceState): string[] {
  return rowsOf(state, 'db-actions').map((row) => row.id);
}

function pointerEvent(type: string, pointerId: number, clientX: number, clientY: number): PointerEvent {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ pointerId, clientX, clientY, button: 0 })) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  return event as PointerEvent;
}

function installRowPointerGeometry(): void {
  const rows = () => Array.from(host?.querySelectorAll<HTMLTableRowElement>('table.db-table tbody tr[data-row-id]') ?? []);
  for (const row of rows()) {
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
      const index = rows().indexOf(row);
      const top = Math.max(0, index) * 30;
      return {
        x: 0,
        y: top,
        top,
        right: 500,
        bottom: top + 30,
        left: 0,
        width: 500,
        height: 30,
        toJSON: () => ({}),
      } as DOMRect;
    });
  }
  vi.spyOn(document, 'elementFromPoint').mockImplementation((_x, y) => {
    const currentRows = rows();
    const index = Math.min(currentRows.length - 1, Math.max(0, Math.floor(y / 30)));
    return currentRows[index] ?? null;
  });
}

async function dragRowHandle(
  handleRowId: string,
  targetRowId: string,
  placement: 'before' | 'after',
  pointerId = 47,
): Promise<void> {
  const handle = host?.querySelector<HTMLButtonElement>(
    `tr[data-row-id="${handleRowId}"] [data-testid="row-reorder-handle"]`,
  );
  if (!handle) throw new Error(`Could not find the reorder handle for ${handleRowId}.`);
  const rowIds = liveIds(activeSession!.getState());
  const targetIndex = rowIds.indexOf(targetRowId);
  const sourceIndex = rowIds.indexOf(handleRowId);
  if (targetIndex < 0 || sourceIndex < 0) throw new Error('The synthetic drag rows are not visible.');
  const targetY = targetIndex * 30 + (placement === 'before' ? 5 : 25);
  await act(async () => {
    handle.dispatchEvent(pointerEvent('pointerdown', pointerId, 10, sourceIndex * 30 + 15));
  });
  await act(async () => {
    document.dispatchEvent(pointerEvent('pointermove', pointerId, 20, targetY));
  });
  await act(async () => {
    document.dispatchEvent(pointerEvent('pointerup', pointerId, 20, targetY));
  });
  await flushTicks(1);
}

async function reopenActiveSession(): Promise<WorkspaceSession> {
  const vault = activeVault;
  const current = activeSession;
  if (!vault || !current) throw new Error('A persisted synthetic vault is required.');
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  await current.close();
  activeSession = null;
  const opened = await WorkspaceSession.open(
    new VaultRepository(vault, () => `row-actions-reopen-${++sequence}`),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  return activeSession;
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
  activeVault = null;
  currentEditable = true;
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

  it('copies relation identities through v2 while keeping existing internal duplication available', async () => {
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
    expect(copyMock).toHaveBeenCalledTimes(1);
    const copiedText = copyMock.mock.calls[0]?.[0];
    expect(copiedText).toContain('morrow-row-clipboard:v2\n');
    const copied = parseRowClipboardText(copiedText!);
    expect(copied.ok).toBe(true);
    if (copied.ok && copied.value.version === 2) {
      expect(copied.value.relationReferences).toEqual([{
        sourceDatabaseId: 'db-actions',
        sourceRowId: 'row-alpha',
        sourcePropertyId: 'related',
        targetDatabaseId: 'db-target',
        targets: [{ rowId: 'target-row', title: 'Target' }],
      }]);
    }

    menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copy = rowsOf(session.getState(), 'db-actions').find((row) => row.title === 'Alpha copy');
    expect(copy?.properties.related).toEqual(['Target']);
    expect(copyMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an ambiguous relation target before the clipboard bridge', async () => {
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
      { type: 'page.create', id: 'target-row-a', parentId: 'db-target', title: 'Task A', now: 101 },
      { type: 'page.create', id: 'target-row-b', parentId: 'db-target', title: 'Task A', now: 102 },
      {
        type: 'database.set', id: 'db-actions', now: 103,
        database: {
          ...sourceDatabase,
          properties: [...sourceDatabase.properties, {
            id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-target',
          }],
        },
      },
      { type: 'page.setProperties', id: 'row-alpha', values: { related: ['Task A'] }, now: 104 },
    ]);
    expect(seeded.ok).toBe(true);
    await mountDatabase();
    await act(async () => selectRow('Alpha'));
    const before = session.getState();

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Copy rows');

    expect(copyMock).not.toHaveBeenCalled();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error' });
    expect(getUi().toasts.at(-1)?.message).toContain('multiple live rows');
    expect(session.getState()).toEqual(before);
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

  it('duplicates multiple sequenced rows through durable reservations and keeps one guarded Undo', async () => {
    const session = await openDatabase(true);
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Gamma');
    });
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');

    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Alpha copy', 'Gamma copy']);
    expect(copies.map((row) => row.properties.serial)).toEqual([101, 102]);
    expect(copies[0]?.properties.label).toBe('A');
    expect(copies[0]?.extra).toEqual({ source: 'synthetic', nested: { keep: true } });
    expect(session.getState().docs[copies[0]!.id]?.content?.[0]?.content?.[0]).toMatchObject({ text: 'Alpha note' });
    expect(host?.querySelector<HTMLInputElement>('input[aria-label="Select Alpha copy"]')?.checked).toBe(true);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    expect(getUi().toasts.filter((toast) => toast.action)).toHaveLength(1);
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(103);

    await act(async () => getUi().toasts.at(-1)?.action?.run());
    expect(session.getState().pages[copies[0]!.id]?.trashedAt).not.toBeNull();
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(103);
  });

  it.each(['session changed', 'origin protected', 'target protected', 'actor became read-only'])(
    'revalidates reciprocal duplication before staging when %s',
    async (mode) => {
      const session = await openDatabase();
      const source = session.getState().pages['db-actions']!;
      const targetDatabase = {
        properties: [
          { id: 'label', name: 'Label', type: 'text' as const, options: [] },
          {
            id: 'back', name: 'Backlinks', type: 'relation' as const, options: [], relation: 'db-actions',
            inversePropertyId: 'related', relationLimit: 'multiple' as const,
          },
        ],
        views: [],
      };
      const seeded = session.executeAll([
        {
          type: 'page.create', id: 'db-target', parentId: null, title: 'Targets', kind: 'database', now: 20,
          database: targetDatabase,
        },
        {
          type: 'page.create', id: 'target-row', parentId: 'db-target', title: 'Target row', now: 21,
          properties: { label: 'T', back: ['Alpha', 'Beta'] },
        },
        {
          type: 'database.set', id: 'db-actions', now: 22,
          database: {
            ...source.database!,
            properties: [...source.database!.properties, {
              id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-target',
              inversePropertyId: 'back',
            }],
          },
        },
        { type: 'page.setProperties', id: 'row-alpha', values: { related: ['Target row'] }, now: 23 },
        { type: 'page.setProperties', id: 'row-beta', values: { related: ['Target row'] }, now: 24 },
      ]);
      expect(seeded.ok).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(session.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta']);
      await mountDatabase();
      await act(async () => {
        selectRow('Alpha');
        selectRow('Beta');
      });

      const openedReplacement = await WorkspaceSession.open(
        new VaultRepository(new MemoryVault(), () => `replacement-${++sequence}`), { delayMs: 0 },
      );
      if (!openedReplacement.ok) throw new Error(openedReplacement.error);
      replacementSession = openedReplacement.value;
      const menu = await openActionsMenu();
      const journal = '.morrow/reciprocal-row-batch-recovery.json';
      const readText = activeVault!.readText.bind(activeVault);
      let entered = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(activeVault!, 'readText').mockImplementation(async (path) => {
        if (!entered && path === journal) {
          entered = true;
          await gate;
        }
        return readText(path);
      });
      const before = new Map(activeVault!.paths().map((path) => [path, activeVault!.text(path)]));
      await chooseMenuItem(menu, 'Duplicate rows');
      for (let attempt = 0; attempt < 30 && !entered; attempt++) await flushTicks();
      expect(entered).toBe(true);
      if (mode === 'actor became read-only') {
        await act(async () => {
          currentEditable = false;
          root!.render(createElement(LiveDatabase, { dbId: 'db-actions' }));
        });
        await flushTicks();
      }
      await act(async () => {
        if (mode === 'session changed') setSession(replacementSession!);
        if (mode === 'origin protected') session.protectedReasons.set('row-alpha', 'New read-only origin');
        if (mode === 'target protected') session.protectedReasons.set('target-row', 'New read-only backlink target');
        release();
        await flushTicks();
      });
      expect(await session.flush()).toBe(true);
      const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
      const markdownCopies = activeVault!.paths().filter((path) => /copy\.md$/i.test(path));
      expect(markdownCopies).toEqual([]);
      expect(copies.map((row) => row.title)).toEqual([]);
      expect(new Map(activeVault!.paths().map((path) => [path, activeVault!.text(path)]))).toEqual(before);
    },
  );

  it('finishes reciprocal writes on the old vault without publishing stale Undo after a session switch', async () => {
    const session = await openDatabase();
    const source = session.getState().pages['db-actions']!;
    const targetDatabase = {
      properties: [
        { id: 'label', name: 'Label', type: 'text' as const, options: [] },
        {
          id: 'back', name: 'Backlinks', type: 'relation' as const, options: [], relation: 'db-actions',
          inversePropertyId: 'related', relationLimit: 'multiple' as const,
        },
      ],
      views: [],
    };
    const seeded = session.executeAll([
      {
        type: 'page.create', id: 'db-target', parentId: null, title: 'Targets', kind: 'database', now: 20,
        database: targetDatabase,
      },
      {
        type: 'page.create', id: 'target-row', parentId: 'db-target', title: 'Target row', now: 21,
        properties: { label: 'T', back: ['Alpha', 'Beta'] },
      },
      {
        type: 'database.set', id: 'db-actions', now: 22,
        database: {
          ...source.database!,
          properties: [...source.database!.properties, {
            id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-target',
            inversePropertyId: 'back',
          }],
        },
      },
      { type: 'page.setProperties', id: 'row-alpha', values: { related: ['Target row'] }, now: 23 },
      { type: 'page.setProperties', id: 'row-beta', values: { related: ['Target row'] }, now: 24 },
    ]);
    expect(seeded.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta']);
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });

    const openedReplacement = await WorkspaceSession.open(
      new VaultRepository(new MemoryVault(), () => `replacement-${++sequence}`), { delayMs: 0 },
    );
    if (!openedReplacement.ok) throw new Error(openedReplacement.error);
    replacementSession = openedReplacement.value;
    const menu = await openActionsMenu();
    const journal = '.morrow/reciprocal-row-batch-recovery.json';
    const apply = activeVault!.apply.bind(activeVault);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(activeVault!, 'apply').mockImplementation(async (operations) => {
      if (operations.some((op) => op.op === 'delete' && op.path === journal)) {
        entered = true;
        await gate;
      }
      return apply(operations);
    });
    await chooseMenuItem(menu, 'Duplicate rows');
    for (let attempt = 0; attempt < 30 && !entered; attempt++) await flushTicks();
    expect(entered).toBe(true);
    expect(activeVault!.text(journal)).toBeTruthy();
    const oldToastIds = getUi().toasts.map((item) => item.id);
    await act(async () => {
      setSession(replacementSession!);
      release();
      await flushTicks();
    });
    expect(activeVault!.text(journal)).toBeUndefined();
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Alpha copy', 'Beta copy']);
    expect(rowsOf(replacementSession.getState(), 'db-actions')).toEqual([]);
    const newToasts = getUi().toasts.filter((item) => !oldToastIds.includes(item.id));
    expect(newToasts).toEqual([]);
  });

  it('ignores a contextual Undo action after its workspace session has been replaced', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies).toHaveLength(2);

    const openedReplacement = await WorkspaceSession.open(
      new VaultRepository(new MemoryVault(), () => `replacement-${++sequence}`), { delayMs: 0 },
    );
    if (!openedReplacement.ok) throw new Error(openedReplacement.error);
    replacementSession = openedReplacement.value;
    const priorToasts = getUi().toasts.map((item) => item.id);
    setSession(replacementSession);
    await act(async () => undo?.run());

    expect(rowsOf(session.getState(), 'db-actions')).toHaveLength(6);
    expect(rowsOf(replacementSession.getState(), 'db-actions')).toEqual([]);
    expect(getUi().toasts.map((item) => item.id)).toEqual(priorToasts);
  });

  it('persists reciprocal copies, undoes once, restores backlinks, and suppresses a stale restore toast', async () => {
    const session = await openDatabase();
    const source = session.getState().pages['db-actions']!;
    const targetDatabase = {
      properties: [
        { id: 'label', name: 'Label', type: 'text' as const, options: [] },
        {
          id: 'back', name: 'Backlinks', type: 'relation' as const, options: [], relation: 'db-actions',
          inversePropertyId: 'related', relationLimit: 'multiple' as const,
        },
      ],
      views: [],
    };
    const seeded = session.executeAll([
      {
        type: 'page.create', id: 'db-target', parentId: null, title: 'Targets', kind: 'database', now: 20,
        database: targetDatabase,
      },
      {
        type: 'page.create', id: 'target-row', parentId: 'db-target', title: 'Target row', now: 21,
        properties: { label: 'T', back: ['Alpha', 'Beta'] },
      },
      {
        type: 'database.set', id: 'db-actions', now: 22,
        database: {
          ...source.database!,
          properties: [...source.database!.properties, {
            id: 'related', name: 'Related', type: 'relation', options: [], relation: 'db-target',
            inversePropertyId: 'back',
          }],
        },
      },
      { type: 'page.setProperties', id: 'row-alpha', values: { related: ['Target row'] }, now: 23 },
      { type: 'page.setProperties', id: 'row-beta', values: { related: ['Target row'] }, now: 24 },
    ]);
    expect(seeded.ok).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta']);
    await mountDatabase();
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });

    const menu = await openActionsMenu();
    await chooseMenuItem(menu, 'Duplicate rows');
    const copies = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.endsWith('copy'));
    expect(copies.map((row) => row.title)).toEqual(['Alpha copy', 'Beta copy']);
    expect(session.getState().pages['target-row']?.properties.back).toEqual([
      'Alpha', 'Beta', 'Alpha copy', 'Beta copy',
    ]);
    expect(copies.map((row) => row.properties.related)).toEqual([['Target row'], ['Target row']]);
    expect(session.getState().pages['row-alpha']?.properties.related).toEqual(['Target row']);
    expect(session.getState().pages['row-beta']?.properties.related).toEqual(['Target row']);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    expect(await session.flush()).toBe(true);

    const undo = getUi().toasts.at(-1)?.action;
    await act(async () => {
      undo?.run();
      await flushTicks();
    });
    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta']);
    expect(session.getState().pages[copies[0]!.id]?.properties.related).toEqual(['Target row']);
    expect(session.getState().pages[copies[0]!.id]?.trashedAt).not.toBeNull();

    expect(await session.flush()).toBe(true);
    const openedReplacement = await WorkspaceSession.open(
      new VaultRepository(new MemoryVault(), () => `replacement-${++sequence}`), { delayMs: 0 },
    );
    if (!openedReplacement.ok) throw new Error(openedReplacement.error);
    replacementSession = openedReplacement.value;
    const journal = '.morrow/reciprocal-row-batch-recovery.json';
    const apply = activeVault!.apply.bind(activeVault);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(activeVault!, 'apply').mockImplementation(async (operations) => {
      if (operations.some((op) => op.op === 'delete' && op.path === journal)) {
        entered = true;
        await gate;
      }
      return apply(operations);
    });
    const toastIdsBeforeRestore = getUi().toasts.map((item) => item.id);
    await act(async () => restorePage(copies[0]!.id));
    for (let attempt = 0; attempt < 30 && !entered; attempt++) await flushTicks();
    expect(entered).toBe(true);
    expect(activeVault!.text(journal)).toBeTruthy();
    await act(async () => {
      setSession(replacementSession!);
      release();
      await flushTicks();
    });
    expect(activeVault!.text(journal)).toBeUndefined();
    const restoreToasts = getUi().toasts.filter((item) => !toastIdsBeforeRestore.includes(item.id));
    expect(restoreToasts).toEqual([]);

    expect(session.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta', 'Alpha copy']);
    expect(session.getState().pages[copies[0]!.id]?.properties.related).toEqual(['Target row']);
    expect(session.getState().pages[copies[0]!.id]?.trashedAt).toBeNull();
    expect(await session.flush()).toBe(true);

    const reopened = await reopenActiveSession();
    expect(reopened.getState().pages['target-row']?.properties.back).toEqual(['Alpha', 'Beta', 'Alpha copy']);
    expect(reopened.getState().pages[copies[0]!.id]?.properties.related).toEqual(['Target row']);
    expect(reopened.getState().pages[copies[0]!.id]?.trashedAt).toBeNull();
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

describe('named table row actions (#396)', () => {
  it('confirms one named row action, uses sequenced row creation, persists, and offers one Undo', async () => {
    const session = await openDatabase(true);
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));

    const before = rowsOf(session.getState(), 'db-actions').map((row) => row.id);
    const button = tableActionButton('Create follow-up');
    expect(button.disabled).toBe(false);
    let firstConfirmation = null as ReturnType<typeof getUi>['confirm'];
    await act(async () => {
      button.click();
      firstConfirmation = getUi().confirm;
      button.click();
      expect(getUi().confirm).toBe(firstConfirmation);
    });
    expect(firstConfirmation?.title).toBe('Run Create follow-up?');
    await flushTicks(1);
    const pending = tableActionButton('Create follow-up');
    expect(pending.disabled).toBe(true);
    expect(pending.dataset.disabledReason).toBe('pending');
    expect(rowsOf(session.getState(), 'db-actions').map((row) => row.id)).toEqual(before);

    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });

    const created = rowsOf(session.getState(), 'db-actions').find((row) => !before.includes(row.id));
    expect(created).toBeDefined();
    expect(created?.properties.serial).toBe(101);
    expect(rowsOf(session.getState(), 'db-actions').findIndex((row) => row.id === created?.id)).toBe(
      rowsOf(session.getState(), 'db-actions').findIndex((row) => row.id === 'row-alpha') + 1,
    );
    expect(getUi().toasts.at(-1)?.message).toBe('Row created.');
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    expect(activeVault?.paths().length).toBeGreaterThan(0);
    const persisted = readPageText(activeVault?.text('Actions.md') ?? '');
    const configuredAction = session.getState().pages['db-actions']?.database?.actions?.[0];
    expect(persisted.database?.actions).toEqual([configuredAction]);
    expect(persisted.error).toBeNull();
    const undo = getUi().toasts.at(-1)?.action;
    await act(async () => undo?.run());
    expect(session.getState().pages[created!.id]?.trashedAt).not.toBeNull();
  });

  it('uses the declarative disabled condition independently from the temporary confirmation lock', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await addTableAction('Create follow-up', true);
    await act(async () => expect(await session.flush()).toBe(true));
    let markedOk = false;
    await act(async () => {
      markedOk = session.execute({
        type: 'page.setProperties',
        id: 'row-alpha',
        values: { checked: true },
        now: 30,
      }).ok;
    });
    expect(markedOk).toBe(true);
    await flushTicks(4);
    await act(async () => selectRow('Alpha'));

    const button = tableActionButton('Create follow-up');
    expect(button.disabled).toBe(true);
    expect(button.dataset.disabledReason).toBe('condition');
    expect(getUi().confirm).toBeNull();

    let clearedOk = false;
    await act(async () => {
      clearedOk = session.execute({
        type: 'page.setProperties',
        id: 'row-alpha',
        values: { checked: false },
        now: 31,
      }).ok;
    });
    expect(clearedOk).toBe(true);
    await flushTicks(4);
    const enabled = tableActionButton('Create follow-up');
    expect(enabled.disabled).toBe(false);
    await act(async () => enabled.click());
    expect(getUi().confirm?.title).toBe('Run Create follow-up?');
    expect(tableActionButton('Create follow-up').dataset.disabledReason).toBe('pending');
  });

  it('requires exactly one selected visible origin row', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => {
      selectRow('Alpha');
      selectRow('Beta');
    });
    expect(tableActionButton('Create follow-up').dataset.disabledReason).toBe('selection');

    const database = session.getState().pages['db-actions']!;
    let limitedOk = false;
    await act(async () => {
      limitedOk = session.execute({
        type: 'database.set',
        id: 'db-actions',
        now: 30,
        database: {
          ...database.database!,
          views: database.database!.views.map((view) => ({ ...view, limit: 1 })),
        },
      }).ok;
    });
    expect(limitedOk).toBe(true);
    await flushTicks(2);
    expect(tableActionButton('Create follow-up').disabled).toBe(true);
    expect(tableActionButton('Create follow-up').dataset.disabledReason).toBe('selection');
    expect(getUi().confirm).toBeNull();
  });

  it('refuses protected database or origin rows, including a protection added while confirmation is open', async () => {
    const session = await openDatabase();
    const database = session.getState().pages['db-actions']!;
    const seededAction = session.execute({
      type: 'database.set',
      id: 'db-actions',
      now: 30,
      database: {
        ...database.database!,
        actions: [{ id: 'protected-create', name: 'Create follow-up', type: 'createRow' }],
      },
    });
    expect(seededAction.ok).toBe(true);
    session.protectedReasons.set('db-actions', 'Synthetic database protection.');
    await mountDatabase();
    await act(async () => selectRow('Alpha'));
    expect(tableActionButton('Create follow-up').disabled).toBe(true);
    expect(tableActionButton('Create follow-up').dataset.disabledReason).toBe('unavailable');
    expect(getUi().confirm).toBeNull();

    session.protectedReasons.delete('db-actions');
    await act(async () => root?.render(createElement(LiveDatabase, { dbId: 'db-actions' })));
    await flushTicks(2);
    const button = tableActionButton('Create follow-up');
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    const confirmation = getUi().confirm;
    expect(confirmation).not.toBeNull();
    session.protectedReasons.set('row-alpha', 'Synthetic origin protection.');
    await act(async () => root?.render(createElement(LiveDatabase, { dbId: 'db-actions' })));
    await flushTicks(2);
    await act(async () => {
      closeConfirm();
      await confirmation?.onConfirm();
    });

    expect(rowsOf(session.getState(), 'db-actions')).toHaveLength(4);
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error', message: 'Synthetic origin protection.' });
  });

  it('reports a staged row as unsaved and offers an Undo after a partial save failure', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const before = rowsOf(session.getState(), 'db-actions').map((row) => row.id);
    let enterFlush!: () => void;
    let releaseFlush!: (saved: boolean) => void;
    const flushEntered = new Promise<void>((resolve) => (enterFlush = resolve));
    const flushGate = new Promise<boolean>((resolve) => (releaseFlush = resolve));
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      enterFlush();
      return flushGate;
    });

    const button = tableActionButton('Create follow-up');
    await act(async () => button.click());
    const confirmation = getUi().confirm;
    expect(confirmation).not.toBeNull();
    let actionRun: void | Promise<void>;
    await act(async () => {
      closeConfirm();
      actionRun = confirmation?.onConfirm();
      await flushEntered;
    });
    expect(tableActionButton('Create follow-up').dataset.disabledReason).toBe('pending');
    expect(rowsOf(session.getState(), 'db-actions').map((row) => row.id)).toHaveLength(before.length + 1);
    expect(getUi().toasts.some((toast) => toast.message === 'Row created.')).toBe(false);

    releaseFlush(false);
    await act(async () => {
      await actionRun;
    });
    const staged = rowsOf(session.getState(), 'db-actions').find((row) => !before.includes(row.id));
    expect(staged).toBeDefined();
    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error' });
    expect(getUi().toasts.at(-1)?.message).toContain('save was not confirmed');
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');

    const undo = getUi().toasts.at(-1)?.action;
    await act(async () => undo?.run());
    expect(session.getState().pages[staged!.id]?.trashedAt).not.toBeNull();
  });

  it('retries a partially saved sequenced action by persisting its same staged row and Undo target', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(true, {}, vault);
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const before = rowsOf(session.getState(), 'db-actions').map((row) => row.id);
    vault.failNextRowWrite = true;

    const button = tableActionButton('Create follow-up');
    await act(async () => button.click());
    const firstConfirmation = getUi().confirm;
    expect(firstConfirmation).not.toBeNull();
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });

    const staged = rowsOf(session.getState(), 'db-actions').find((row) => !before.includes(row.id));
    expect(staged).toBeDefined();
    expect(staged?.properties.serial).toBe(101);
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(102);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');

    const retryButton = tableActionButton('Create follow-up');
    await act(async () => retryButton.click());
    const retryConfirmation = getUi().confirm;
    expect(retryConfirmation).not.toBeNull();
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    const afterRetry = rowsOf(session.getState(), 'db-actions').filter((row) => !before.includes(row.id));
    expect(afterRetry).toHaveLength(1);
    expect(afterRetry[0]?.id).toBe(staged?.id);
    expect(afterRetry[0]?.properties.serial).toBe(101);
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(102);
    const rowFile = vault.paths().filter((path) => path.startsWith('Actions/'));
    expect(rowFile).toHaveLength(5);
    expect(getUi().toasts.at(-1)?.message).toBe('Row created.');

    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    expect(session.getState().pages[staged!.id]?.trashedAt).not.toBeNull();
    expect(rowsOf(session.getState(), 'db-actions').filter((row) => !before.includes(row.id))).toHaveLength(0);
  });

  it.each(['saved', 'failed'] as const)(
    'preserves a sequenced row edited while its first %s write is paused',
    async (outcome) => {
      const vault = new PausedActionRowWriteMemoryVault();
      const session = await openDatabase(true, {}, vault);
      await mountDatabase();
      await addTableAction('Create follow-up');
      await act(async () => expect(await session.flush()).toBe(true));
      await act(async () => selectRow('Alpha'));
      const beforeIds = liveIds(session.getState());

      let enterRowWrite!: () => void;
      let releaseRowWrite!: () => void;
      const rowWriteStarted = new Promise<void>((resolve) => (enterRowWrite = resolve));
      const rowWriteGate = new Promise<void>((resolve) => (releaseRowWrite = resolve));
      vault.pauseActionRowWrite = true;
      vault.failPausedActionRowWrite = outcome === 'failed';
      vault.onActionRowWriteStarted = enterRowWrite;
      vault.waitForActionRowWrite = rowWriteGate;

      await act(async () => tableActionButton('Create follow-up').click());
      const confirmation = getUi().confirm;
      let actionRun: void | Promise<void>;
      await act(async () => {
        closeConfirm();
        actionRun = confirmation?.onConfirm();
        await rowWriteStarted;
      });

      const staged = rowsOf(session.getState(), 'db-actions').find((row) => !beforeIds.includes(row.id));
      expect(staged).toBeDefined();
      expect(host?.querySelector(`[data-row-id="${staged!.id}"]`)).not.toBeNull();
      await act(async () => {
        expect(session.execute({
          type: 'page.rename', id: staged!.id, title: 'Edited during first write', now: 60,
        }).ok).toBe(true);
        expect(session.execute({
          type: 'page.setProperties', id: staged!.id, values: { label: 'Edited first-write cell' }, now: 61,
        }).ok).toBe(true);
        releaseRowWrite();
        await actionRun;
      });

      expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toEqual([staged!.id]);
      expect(staged?.properties.serial).toBe(101);
      expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
        .toBe(102);
      const toast = getUi().toasts.at(-1);
      expect(toast?.tone).toBe('error');
      expect(toast?.action?.label).toBe('Undo');
      await act(async () => toast?.action?.run());
      expect(session.getState().pages[staged!.id]).toMatchObject({
        title: 'Edited during first write',
        trashedAt: null,
        properties: { label: 'Edited first-write cell' },
      });
    },
  );

  it('keeps the original Undo after a staged row is edited before retry', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(true, {}, vault);
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    vault.failNextRowWrite = true;

    await act(async () => tableActionButton('Create follow-up').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });

    const staged = rowsOf(session.getState(), 'db-actions').find((row) => !beforeIds.includes(row.id));
    expect(staged).toBeDefined();
    const originalUndo = getUi().toasts.at(-1)?.action;
    expect(originalUndo?.label).toBe('Undo');

    await act(async () => {
      expect(session.execute({
        type: 'page.rename', id: staged!.id, title: 'Edited staged title', now: 40,
      }).ok).toBe(true);
      expect(session.execute({
        type: 'page.setProperties', id: staged!.id, values: { label: 'Edited staged cell' }, now: 41,
      }).ok).toBe(true);
    });
    const sequenceBeforeRetry = session.getState().pages['db-actions']?.database?.properties
      .find((property) => property.id === 'serial')?.sequenceNext;

    await act(async () => tableActionButton('Create follow-up').click());
    const retryConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toEqual([staged!.id]);
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
      .toBe(sequenceBeforeRetry);
    expect(getUi().toasts.at(-1)?.message).toContain('pending row changed');
    expect(getUi().toasts.at(-1)?.action).toBe(originalUndo);
    await act(async () => originalUndo?.run());
    expect(session.getState().pages[staged!.id]).toMatchObject({
      title: 'Edited staged title',
      trashedAt: null,
      properties: { label: 'Edited staged cell' },
    });
  });

  it('keeps the original Undo when a retry rejects after the staged row changes during its wait', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(true, {}, vault);
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    vault.failNextRowWrite = true;

    await act(async () => tableActionButton('Create follow-up').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });
    const staged = rowsOf(session.getState(), 'db-actions').find((row) => !beforeIds.includes(row.id));
    expect(staged).toBeDefined();
    const originalUndo = getUi().toasts.at(-1)?.action;
    expect(originalUndo?.label).toBe('Undo');

    let enterFlush!: () => void;
    let releaseFlush!: () => void;
    const flushEntered = new Promise<void>((resolve) => (enterFlush = resolve));
    const flushGate = new Promise<void>((resolve) => (releaseFlush = resolve));
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      enterFlush();
      await flushGate;
      throw new Error('retry save failed after staged edit');
    });

    await act(async () => tableActionButton('Create follow-up').click());
    const retryConfirmation = getUi().confirm;
    let actionRun: void | Promise<void>;
    await act(async () => {
      closeConfirm();
      actionRun = retryConfirmation?.onConfirm();
      await flushEntered;
    });
    await act(async () => {
      expect(session.execute({
        type: 'page.rename', id: staged!.id, title: 'Edited during retry', now: 50,
      }).ok).toBe(true);
      expect(session.execute({
        type: 'page.setProperties', id: staged!.id, values: { label: 'Edited cell during retry' }, now: 51,
      }).ok).toBe(true);
      releaseFlush();
      await actionRun;
    });

    expect(getUi().toasts.at(-1)).toMatchObject({ tone: 'error' });
    expect(getUi().toasts.at(-1)?.action).toBe(originalUndo);
    await act(async () => originalUndo?.run());
    expect(session.getState().pages[staged!.id]).toMatchObject({
      title: 'Edited during retry',
      trashedAt: null,
      properties: { label: 'Edited cell during retry' },
    });
  });

  it('withholds relation-default Undo until retry finishes the durable row and backlink save', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, {}, vault);
    const targetSetup = session.executeAll([
      {
        type: 'page.create', id: 'db-targets', parentId: null, title: 'Targets', kind: 'database', now: 10,
        database: {
          properties: [{
            id: 'back', name: 'Sources', type: 'relation', options: [], relation: 'db-actions', inversePropertyId: 'linked',
          }],
          views: [],
        },
      },
      {
        type: 'page.create', id: 'target-row', parentId: 'db-targets', title: 'Target row', now: 11,
        properties: { back: ['Alpha'] },
      },
    ]);
    expect(targetSetup.ok).toBe(true);
    const actionsDatabase = session.getState().pages['db-actions']!;
    expect(session.execute({
      type: 'database.set', id: 'db-actions', now: 12,
      database: {
        ...actionsDatabase.database!,
        properties: [
          ...actionsDatabase.database!.properties,
          {
            id: 'linked', name: 'Target', type: 'relation', options: [], relation: 'db-targets',
            inversePropertyId: 'back', fillMode: 'default', defaultRelationRowIds: ['target-row'],
          },
        ],
      },
    }).ok).toBe(true);
    expect(await session.flush()).toBe(true);
    const previousBacklinks = session.getState().pages['target-row']?.properties.back;
    await mountDatabase();
    await addTableAction('Create follow-up');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    vault.failPageId = 'target-row';

    await act(async () => tableActionButton('Create follow-up').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });

    const staged = rowsOf(session.getState(), 'db-actions').find((row) => !beforeIds.includes(row.id));
    expect(staged).toBeDefined();
    expect(session.pendingDefaultRowCreationIds).toContain(staged!.id);
    expect(getUi().toasts.at(-1)?.action).toBeUndefined();
    expect(getUi().toasts.at(-1)?.message).toContain('Retry the same button');

    await act(async () => tableActionButton('Create follow-up').click());
    const retryConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toEqual([staged!.id]);
    expect(staged?.properties.linked).toEqual(['Target row']);
    expect(session.pendingDefaultRowCreationIds).toEqual([]);
    expect(session.getState().pages['target-row']?.properties.back).toHaveLength((previousBacklinks as string[]).length + 1);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    expect(session.getState().pages[staged!.id]?.trashedAt).not.toBeNull();
    expect(session.getState().pages['target-row']?.properties.back).toEqual(previousBacklinks);
    expect(session.getState().pages['target-row']?.trashedAt).toBeNull();
    expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'linked'))
      .toMatchObject({ fillMode: 'default', defaultRelationRowIds: ['target-row'] });
  });

  it.each(['checkbox condition', 'selection'] as const)(
    'revalidates the %s after the durable sequence reservation and before row creation',
    async (change) => {
      const vault = new MemoryVault();
      const session = await openDatabase(true, {}, vault);
      await mountDatabase();
      await addTableAction('Create follow-up', change === 'checkbox condition');
      await act(async () => expect(await session.flush()).toBe(true));
      await act(async () => selectRow('Alpha'));
      const beforeIds = rowsOf(session.getState(), 'db-actions').map((row) => row.id);

      let resumeReservation!: () => void;
      let reservationEntered!: () => void;
      const reservationGate = new Promise<void>((resolve) => (resumeReservation = resolve));
      const reservationStarted = new Promise<void>((resolve) => (reservationEntered = resolve));
      const originalFlush = session.queue.flush.bind(session.queue);
      let flushCount = 0;
      vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
        const saved = await originalFlush();
        flushCount++;
        if (flushCount === 2) {
          reservationEntered();
          await reservationGate;
        }
        return saved;
      });

      const button = tableActionButton('Create follow-up');
      await act(async () => button.click());
      const confirmation = getUi().confirm;
      expect(confirmation).not.toBeNull();
      let actionRun: void | Promise<void>;
      await act(async () => {
        closeConfirm();
        actionRun = confirmation?.onConfirm();
        await reservationStarted;
      });
      expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
        .toBe(102);

      if (change === 'checkbox condition') {
        let updated = false;
        await act(async () => {
          updated = session.execute({
            type: 'page.setProperties',
            id: 'row-alpha',
            values: { checked: true },
            now: 90,
          }).ok;
        });
        expect(updated).toBe(true);
      } else {
        await act(async () => {
          selectRow('Alpha');
          selectRow('Gamma');
        });
      }

      resumeReservation();
      await act(async () => {
        await actionRun;
      });
      expect(rowsOf(session.getState(), 'db-actions').map((row) => row.id)).toEqual(beforeIds);
      expect(session.getState().pages['db-actions']?.database?.properties.find((property) => property.id === 'serial')?.sequenceNext)
        .toBe(102);
      expect(vault.paths().filter((path) => path.startsWith('Actions/'))).toHaveLength(4);
      expect(getUi().toasts.at(-1)?.tone).toBe('error');
    },
  );
});

describe('currency distribution table action (#400)', () => {
  it('explains when a tiny total needs its leftover cents spread across final parts', async () => {
    await openDatabase(false, { withDistribution: true, distributionTotal: 0.03, distributionCount: 5 });
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(activeSession!.getState());

    await act(async () => tableActionButton('Split total').click());
    const preview = getUi().confirm;
    expect(preview?.details).toEqual([
      'Part 1: $0.00',
      'Part 2: $0.00',
      'Part 3: $0.01',
      'Part 4: $0.01',
      'Part 5: $0.01',
    ]);
    expect(preview?.body).toContain('Equal rounding would reverse the amount’s sign');
    expect(liveIds(activeSession!.getState())).toEqual(beforeIds);
    await act(async () => {
      closeConfirm();
      preview?.onCancel?.();
    });
  });

  it('shows the exact cents before any effect, supports cancel, then creates and undoes one bounded batch', async () => {
    const session = await openDatabase(false, { withDistribution: true });
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    const configuredAction = session.getState().pages['db-actions']?.database?.actions?.[0];
    const serialized = readPageText(activeVault?.text('Actions.md') ?? '');
    expect(serialized.database?.actions).toEqual([configuredAction]);
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    const beforePaths = activeVault?.paths();

    await act(async () => tableActionButton('Split total').click());
    const preview = getUi().confirm;
    expect(preview?.details).toEqual([
      'Part 1: $33.33',
      'Part 2: $33.33',
      'Part 3: $33.34',
    ]);
    expect(liveIds(session.getState())).toEqual(beforeIds);
    expect(activeVault?.paths()).toEqual(beforePaths);
    await act(async () => {
      closeConfirm();
      preview?.onCancel?.();
    });
    expect(liveIds(session.getState())).toEqual(beforeIds);

    await act(async () => tableActionButton('Split total').click());
    const confirmation = getUi().confirm;
    expect(confirmation?.details).toEqual(preview?.details);
    await act(async () => {
      closeConfirm();
      await confirmation?.onConfirm();
    });

    const created = rowsOf(session.getState(), 'db-actions').filter((row) =>
      row.id !== 'row-alpha' && row.title.startsWith('Split total '),
    );
    expect(created.map((row) => row.properties.amount)).toEqual([33.33, 33.33, 33.34]);
    expect(created.map((row) => row.properties.checked)).toEqual([true, true, undefined]);
    expect(created.reduce((sum, row) => sum + Math.round(Number(row.properties.amount) * 100), 0)).toBe(10_000);
    expect(liveIds(session.getState())).toHaveLength(beforeIds.length + 3);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    const undo = getUi().toasts.at(-1)?.action;
    await act(async () => undo?.run());
    expect(created.every((row) => session.getState().pages[row.id]?.trashedAt !== null)).toBe(true);
  });

  it('recovers a partial row-file write by retrying the same staged ids without duplicating rows', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    vault.failAfterActionWrites = 1;

    await act(async () => tableActionButton('Split total').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });

    const staged = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    expect(staged).toHaveLength(3);
    expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toHaveLength(3);
    expect(getUi().toasts.at(-1)?.tone).toBe('error');
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    const firstDurableRows = vault.paths().filter((path) => /^Actions\/Split total [123]\.md$/i.test(path));
    expect(firstDurableRows).toHaveLength(1);

    await act(async () => tableActionButton('Split total').click());
    const retryConfirmation = getUi().confirm;
    expect(retryConfirmation?.details).toEqual([
      'Part 1: $33.33',
      'Part 2: $33.33',
      'Part 3: $33.34',
    ]);
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    const recovered = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    expect(recovered.map((row) => row.id)).toEqual(staged.map((row) => row.id));
    expect(recovered.map((row) => row.properties.amount)).toEqual([33.33, 33.33, 33.34]);
    expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toHaveLength(3);
    expect(vault.paths().filter((path) => /^Actions\/Split total [123]\.md$/i.test(path))).toHaveLength(3);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
  });

  it('clears a failed attempt after its Undo is saved so the same selection can start a new batch', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    const beforeIds = liveIds(session.getState());
    vault.failAfterActionWrites = 1;

    await act(async () => tableActionButton('Split total').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });
    const firstBatch = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    const firstBatchIds = firstBatch.map((row) => row.id);
    const undo = getUi().toasts.at(-1)?.action;
    expect(firstBatch).toHaveLength(3);
    expect(undo?.label).toBe('Undo');

    await act(async () => undo?.run());
    expect(firstBatchIds.every((id) => session.getState().pages[id]?.trashedAt !== null)).toBe(true);

    await act(async () => tableActionButton('Split total').click());
    const secondConfirmation = getUi().confirm;
    expect(secondConfirmation?.details).toEqual(['Part 1: $33.33', 'Part 2: $33.33', 'Part 3: $33.34']);
    await act(async () => {
      closeConfirm();
      await secondConfirmation?.onConfirm();
    });

    const secondBatch = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    expect(secondBatch).toHaveLength(3);
    expect(secondBatch.every((row) => !firstBatchIds.includes(row.id))).toBe(true);
    expect(liveIds(session.getState()).filter((id) => !beforeIds.includes(id))).toEqual(secondBatch.map((row) => row.id));
    expect(Object.values(session.getState().pages).filter((page) => page.title.startsWith('Split total '))).toHaveLength(6);
  });

  it('retries a failed pending Undo flush before showing another distribution preview', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    vault.failAfterActionWrites = 1;

    await act(async () => tableActionButton('Split total').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });
    const firstBatch = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    const firstBatchIds = firstBatch.map((row) => row.id);
    expect(firstBatch).toHaveLength(3);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');

    const originalFlush = session.flush.bind(session);
    let failUndoFlush = true;
    let retryFlush: Promise<boolean> | null = null;
    vi.spyOn(session, 'flush').mockImplementation(() => {
      if (failUndoFlush) {
        failUndoFlush = false;
        return Promise.resolve(false);
      }
      retryFlush = originalFlush();
      return retryFlush;
    });
    await act(async () => undo?.run());
    expect(firstBatchIds.every((id) => session.getState().pages[id]?.trashedAt !== null)).toBe(true);
    expect(getUi().toasts.at(-1)?.message).toContain('Undo is staged but not saved');

    await act(async () => {
      tableActionButton('Split total').click();
      await Promise.resolve();
      expect(retryFlush).not.toBeNull();
      await retryFlush!;
    });

    expect(getUi().confirm).toBeNull();
    expect(getUi().toasts.at(-1)?.message).toBe('Undo saved.');
    expect(firstBatchIds.every((id) => session.getState().pages[id]?.trashedAt !== null)).toBe(true);
    expect(liveIds(session.getState())).not.toContain(firstBatchIds[0]);

    await act(async () => tableActionButton('Split total').click());
    const nextConfirmation = getUi().confirm;
    expect(nextConfirmation?.details).toEqual(['Part 1: $33.33', 'Part 2: $33.33', 'Part 3: $33.34']);
    await act(async () => {
      closeConfirm();
      await nextConfirmation?.onConfirm();
    });
    const allBatches = Object.values(session.getState().pages).filter((page) => page.title.startsWith('Split total '));
    expect(allBatches).toHaveLength(6);
    expect(allBatches.filter((page) => !firstBatchIds.includes(page.id)).map((page) => page.id)).toHaveLength(3);
  });

  it('keeps batch B reserved when the historical Undo for batch A runs after B is reordered', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));

    await act(async () => tableActionButton('Split total').click());
    const confirmationA = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await confirmationA?.onConfirm();
    });
    const undoA = getUi().toasts.at(-1)?.action;
    expect(undoA?.label).toBe('Undo');
    const batchAIds = rowsOf(session.getState(), 'db-actions')
      .filter((row) => row.title.startsWith('Split total '))
      .map((row) => row.id);
    expect(batchAIds).toHaveLength(3);

    vault.failAfterActionWrites = 1;
    await act(async () => tableActionButton('Split total').click());
    const confirmationB = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await confirmationB?.onConfirm();
    });
    const batchBIds = rowsOf(session.getState(), 'db-actions')
      .filter((row) => row.title.startsWith('Split total ') && !batchAIds.includes(row.id))
      .map((row) => row.id);
    expect(batchBIds).toHaveLength(3);

    for (const id of batchBIds) {
      expect(session.execute({ type: 'page.move', id, parentId: 'db-actions' }).ok).toBe(true);
    }
    expect(rowsOf(session.getState(), 'db-actions').slice(-3).map((row) => row.id)).toEqual(batchBIds);

    await act(async () => undoA?.run());
    expect(batchAIds.every((id) => session.getState().pages[id]?.trashedAt !== null)).toBe(true);

    await act(async () => tableActionButton('Split total').click());
    const retryConfirmation = getUi().confirm;
    expect(retryConfirmation?.details).toEqual(['Part 1: $33.33', 'Part 2: $33.33', 'Part 3: $33.34']);
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    const allBatches = Object.values(session.getState().pages).filter((page) => page.title.startsWith('Split total '));
    expect(allBatches).toHaveLength(6);
    expect(allBatches.filter((page) => !batchAIds.includes(page.id)).map((page) => page.id)).toEqual(batchBIds);
    expect(batchBIds.every((id) => session.getState().pages[id]?.trashedAt === null)).toBe(true);
  });

  it('keeps its staged ids when one generated row is trashed during a partially failed flush', async () => {
    const vault = new PausedActionRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    vault.pauseActionRowWrite = true;
    vault.failPausedActionRowWrite = true;
    let enterRowWrite!: () => void;
    let releaseRowWrite!: () => void;
    const rowWriteStarted = new Promise<void>((resolve) => (enterRowWrite = resolve));
    const rowWriteGate = new Promise<void>((resolve) => (releaseRowWrite = resolve));
    vault.onActionRowWriteStarted = enterRowWrite;
    vault.waitForActionRowWrite = rowWriteGate;

    await act(async () => tableActionButton('Split total').click());
    const firstConfirmation = getUi().confirm;
    let actionRun: void | Promise<void>;
    await act(async () => {
      closeConfirm();
      actionRun = firstConfirmation?.onConfirm();
      await rowWriteStarted;
    });
    const staged = rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '));
    const stagedIds = staged.map((row) => row.id);
    expect(staged).toHaveLength(3);
    await act(async () => {
      expect(session.execute({ type: 'page.trash', id: staged[0]!.id, now: 30 }).ok).toBe(true);
      releaseRowWrite();
      await actionRun;
    });
    expect(getUi().toasts.at(-1)?.tone).toBe('error');
    expect(stagedIds.filter((id) => session.getState().pages[id]?.trashedAt !== null)).toHaveLength(1);

    await act(async () => tableActionButton('Split total').click());
    const retryConfirmation = getUi().confirm;
    expect(retryConfirmation?.details).toEqual(['Part 1: $33.33', 'Part 2: $33.33', 'Part 3: $33.34']);
    await act(async () => {
      closeConfirm();
      await retryConfirmation?.onConfirm();
    });

    const allGenerated = Object.values(session.getState().pages).filter((page) => page.title.startsWith('Split total '));
    expect(allGenerated.map((row) => row.id)).toEqual(stagedIds);
    expect(allGenerated.filter((row) => row.trashedAt === null)).toHaveLength(2);
    expect(allGenerated.filter((row) => row.trashedAt !== null)).toHaveLength(1);
  });

  it('refuses to retry staged ids after the currency schema changes', async () => {
    const vault = new FailingRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    vault.failAfterActionWrites = 1;

    await act(async () => tableActionButton('Split total').click());
    const firstConfirmation = getUi().confirm;
    await act(async () => {
      closeConfirm();
      await firstConfirmation?.onConfirm();
    });
    const stagedIds = rowsOf(session.getState(), 'db-actions')
      .filter((row) => row.title.startsWith('Split total '))
      .map((row) => row.id);
    expect(stagedIds).toHaveLength(3);

    const database = session.getState().pages['db-actions']!.database!;
    await act(async () => {
      expect(session.execute({
        type: 'database.set',
        id: 'db-actions',
        now: 40,
        database: {
          ...database,
          properties: database.properties.map((property) =>
            property.id === 'total' || property.id === 'amount' ? { ...property, currency: 'EUR' } : property,
          ),
        },
      }).ok).toBe(true);
    });

    await act(async () => tableActionButton('Split total').click());
    expect(getUi().confirm).toBeNull();
    expect(getUi().toasts.at(-1)?.message).toContain('pending rows changed');
    expect(rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total '))
      .map((row) => row.id)).toEqual(stagedIds);
  });

  it('shows JPY rateio cents with two fraction digits when its column precision is unset', async () => {
    const session = await openDatabase(false, {
      withDistribution: true,
      distributionCurrency: 'JPY',
    });
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));
    await act(async () => tableActionButton('Split total').click());
    const preview = getUi().confirm;
    expect(preview?.details?.join(' ')).toMatch(/33\.33.*33\.33.*33\.34/);
    expect(preview?.body).toContain('100.00');
    await act(async () => {
      closeConfirm();
      preview?.onCancel?.();
    });
  });

  it('preserves a generated row edited while its first write is in flight', async () => {
    const vault = new PausedActionRowWriteMemoryVault();
    const session = await openDatabase(false, { withDistribution: true }, vault);
    await mountDatabase();
    await addCurrencyDistributionAction('Split total');
    await act(async () => expect(await session.flush()).toBe(true));
    await act(async () => selectRow('Alpha'));

    let enterRowWrite!: () => void;
    let releaseRowWrite!: () => void;
    const rowWriteStarted = new Promise<void>((resolve) => (enterRowWrite = resolve));
    const rowWriteGate = new Promise<void>((resolve) => (releaseRowWrite = resolve));
    vault.pauseActionRowWrite = true;
    vault.onActionRowWriteStarted = enterRowWrite;
    vault.waitForActionRowWrite = rowWriteGate;

    await act(async () => tableActionButton('Split total').click());
    const confirmation = getUi().confirm;
    let actionRun: void | Promise<void>;
    await act(async () => {
      closeConfirm();
      actionRun = confirmation?.onConfirm();
      await rowWriteStarted;
    });

    const staged = rowsOf(session.getState(), 'db-actions').find((row) => row.title === 'Split total 1');
    expect(staged).toBeDefined();
    await act(async () => {
      expect(session.execute({
        type: 'page.setProperties', id: staged!.id, values: { amount: 33.32 }, now: 30,
      }).ok).toBe(true);
      releaseRowWrite();
      await actionRun;
    });

    expect(session.getState().pages[staged!.id]?.properties.amount).toBe(33.32);
    expect(getUi().toasts.at(-1)?.tone).toBe('error');
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    expect(session.getState().pages[staged!.id]).toMatchObject({
      title: 'Split total 1',
      trashedAt: null,
      properties: { amount: 33.32 },
    });
    expect(rowsOf(session.getState(), 'db-actions').filter((row) => row.title.startsWith('Split total ')))
      .toHaveLength(3);
  });
});

describe('database row margin reorder (#431)', () => {
  it('previews a selected block from its own margin, offers one Undo, and persists the reordered ids', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await flushTicks();
    expect(host?.querySelectorAll('[data-testid="row-reorder-handle"]')).toHaveLength(4);
    expect(host?.querySelectorAll('thead th.db-col-reorder')).toHaveLength(1);
    expect(host?.querySelectorAll('tbody td.db-col-reorder')).toHaveLength(4);
    expect(host?.querySelector('tr[data-row-id="row-alpha"] td.db-col-reorder'))
      .not.toBe(host?.querySelector('tr[data-row-id="row-alpha"] td.db-col-select'));
    await act(async () => {
      selectRow('Gamma');
      selectRow('Alpha');
    });
    installRowPointerGeometry();

    const before = session.getState();
    const beforeIds = liveIds(before);
    const alpha = before.pages['row-alpha']!;
    const alphaDoc = before.docs['row-alpha'];
    const handle = host?.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    );
    expect(handle).not.toBeNull();
    await act(async () => {
      handle!.dispatchEvent(pointerEvent('pointerdown', 47, 10, 15));
    });
    await act(async () => {
      document.dispatchEvent(pointerEvent('pointermove', 47, 20, 115));
    });

    expect(session.getState()).toBe(before);
    expect(host?.querySelector<HTMLTableRowElement>('tr[data-row-id="row-alpha"]')?.dataset.rowReorderSource).toBe('true');
    expect(host?.querySelector<HTMLTableRowElement>('tr[data-row-id="row-gamma"]')?.dataset.rowReorderSource).toBe('true');
    expect(host?.querySelector<HTMLTableRowElement>('tr[data-row-id="row-delta"]')?.dataset.rowReorderPlacement).toBe('after');

    await act(async () => {
      document.dispatchEvent(pointerEvent('pointerup', 47, 20, 115));
    });
    await flushTicks(1);
    expect(liveIds(session.getState())).toEqual(['row-beta', 'row-delta', 'row-alpha', 'row-gamma']);
    expect(session.getState().pages['row-alpha']?.id).toBe(alpha.id);
    expect(session.getState().pages['row-alpha']?.extra).toEqual(alpha.extra);
    expect(session.getState().docs['row-alpha']).toEqual(alphaDoc);
    expect(getUi().toasts.at(-1)?.message).toBe('Rows reordered.');
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    const undo = getUi().toasts.at(-1)?.action;
    await act(async () => undo?.run());
    expect(liveIds(session.getState())).toEqual(beforeIds);

    installRowPointerGeometry();
    await dragRowHandle('row-beta', 'row-delta', 'after', 48);
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-gamma', 'row-delta', 'row-beta']);
    expect(getUi().toasts.at(-1)?.action?.label).toBe('Undo');
    await act(async () => expect(await session.flush()).toBe(true));

    const reopened = await reopenActiveSession();
    expect(liveIds(reopened.getState())).toEqual(['row-alpha', 'row-gamma', 'row-delta', 'row-beta']);
    expect(reopened.getState().pages['row-alpha']?.extra).toEqual(alpha.extra);
    expect(reopened.getState().docs['row-alpha']).toEqual(alphaDoc);
    expect(activeVault?.paths()).toContain('Actions/Alpha.md');
  });

  it.each([
    ['partial', { limit: 2 }],
    ['sorted', { sorted: true }],
    ['filtered', { filtered: true }],
    ['searched', { search: 'Alpha' }],
    ['grouped', { groupBy: 'checked' }],
  ] as const)('does not offer a margin handle in a %s table view', async (_name, viewOptions) => {
    const session = await openDatabase(false, viewOptions);
    await mountDatabase();
    await flushTicks();
    expect(host?.querySelector('[data-testid="row-reorder-handle"]')).toBeNull();
    expect(host?.querySelector('thead th.db-col-reorder')).toBeNull();
    expect(host?.querySelector('tbody td.db-col-reorder')).toBeNull();
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
  });

  it.each(['escape', 'pointercancel', 'outside', 'blur', 'unmount'] as const)(
    'cancels a margin preview on %s without changing rows',
    async (cancelWith) => {
      const session = await openDatabase();
      await mountDatabase();
      await flushTicks();
      installRowPointerGeometry();
      const before = session.getState();
      const handle = host?.querySelector<HTMLButtonElement>(
        'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
      );
      expect(handle).not.toBeNull();
      await act(async () => handle!.dispatchEvent(pointerEvent('pointerdown', 51, 10, 15)));
      await act(async () => document.dispatchEvent(pointerEvent('pointermove', 51, 20, 55)));
      expect(host?.querySelector<HTMLTableRowElement>('tr[data-row-id="row-beta"]')?.dataset.rowReorderPlacement).toBe('after');

      if (cancelWith === 'escape') {
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
      } else if (cancelWith === 'pointercancel') {
        await act(async () => document.dispatchEvent(pointerEvent('pointercancel', 51, 20, 55)));
      } else if (cancelWith === 'outside') {
        vi.mocked(document.elementFromPoint).mockImplementationOnce(() => null);
        await act(async () => document.dispatchEvent(pointerEvent('pointerup', 51, 900, 900)));
      } else if (cancelWith === 'blur') {
        await act(async () => window.dispatchEvent(new Event('blur')));
      } else {
        await act(async () => root?.unmount());
        root = null;
        host?.remove();
        host = null;
      }
      await act(async () => document.dispatchEvent(pointerEvent('pointerup', 51, 20, 55)));

      expect(session.getState()).toBe(before);
      expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-beta', 'row-gamma', 'row-delta']);
      expect(host?.querySelector('[data-row-reorder-source="true"]') ?? null).toBeNull();
      expect(getUi().toasts.some((item) => item.message === 'Rows reordered.')).toBe(false);
    },
  );

  it('revalidates the session snapshot and refuses protected rows at drop', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    const beforeIds = liveIds(session.getState());
    const handle = host?.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    );
    expect(handle).not.toBeNull();
    await act(async () => handle!.dispatchEvent(pointerEvent('pointerdown', 55, 10, 15)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 55, 20, 115)));
    session.protectedReasons.set('row-delta', 'Synthetic anchor protection.');
    await act(async () => root?.render(createElement(LiveDatabase, { dbId: 'db-actions' })));
    await flushTicks(1);
    expect(host?.querySelector('tr[data-row-id="row-delta"] [data-testid="row-reorder-handle"]')).toBeNull();
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 55, 20, 115)));
    expect(liveIds(session.getState())).toEqual(beforeIds);

    session.protectedReasons.delete('row-delta');
    const nextHandle = host?.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    );
    expect(nextHandle).not.toBeNull();
    await act(async () => nextHandle!.dispatchEvent(pointerEvent('pointerdown', 56, 10, 15)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 56, 20, 115)));
    expect(session.execute({ type: 'page.rename', id: 'row-delta', title: 'Changed anchor', now: 70 }).ok).toBe(true);
    await act(async () => root?.render(createElement(LiveDatabase, { dbId: 'db-actions' })));
    await flushTicks(1);
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 56, 20, 115)));
    expect(liveIds(session.getState())).toEqual(beforeIds);
    expect(session.getState().pages['row-delta']?.title).toBe('Changed anchor');
  });
});

describe('reviewer #431 independent edge replay', () => {
  it('blocks a sparse-order collateral change before preview, drop, persistence, and reopen', async () => {
    const session = await openDatabase();
    expect(session.execute({ type: 'page.trash', id: 'row-alpha', now: 90 }).ok).toBe(true);
    expect(await session.flush()).toBe(true);
    expect((await session.protectPage('row-beta', 'synthetic sparse protection')).ok).toBe(true);
    const before = session.getState();
    const beforeIds = liveIds(before);
    expect(beforeIds).toEqual(['row-beta', 'row-gamma', 'row-delta']);
    expect(before.pages['row-beta']?.order).toBe(1);
    const betaPath = 'Actions/Beta.md';
    const betaCiphertext = await activeVault?.readText(betaPath);
    const registryBefore = await activeVault?.readText(REGISTRY_PATH);
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    const planner = vi.spyOn(rowOperations, 'planReorderRows');
    const handle = host!.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-gamma"] [data-testid="row-reorder-handle"]',
    );
    expect(handle).not.toBeNull();
    await act(async () => handle!.dispatchEvent(pointerEvent('pointerdown', 81, 10, 45)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 81, 20, 85)));
    expect(session.getState()).toBe(before);
    expect(host!.querySelector<HTMLTableRowElement>('tr[data-row-id="row-delta"]')?.dataset.rowReorderPlacement)
      .toBeUndefined();
    expect(planner).not.toHaveBeenCalled();
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 81, 20, 85)));
    expect(await session.flush()).toBe(true);
    expect(planner).not.toHaveBeenCalled();
    expect(liveIds(session.getState())).toEqual(beforeIds);
    expect(session.getState().pages['row-beta']?.order).toBe(1);
    expect(await activeVault?.readText(betaPath)).toBe(betaCiphertext);
    expect(await activeVault?.readText(REGISTRY_PATH)).toBe(registryBefore);

    const reopened = await reopenActiveSession();
    expect(liveIds(reopened.getState())).toEqual(beforeIds);
    expect(reopened.getState().pages['row-beta']?.order).toBe(1);
    expect(await activeVault?.readText(betaPath)).toBe(betaCiphertext);
  });

  it('allows a sparse reorder and Undo when the protected sibling metadata stays unchanged', async () => {
    const session = await openDatabase();
    expect(session.execute({ type: 'page.trash', id: 'row-beta', now: 91 }).ok).toBe(true);
    expect(await session.flush()).toBe(true);
    expect((await session.protectPage('row-alpha', 'synthetic stable protection')).ok).toBe(true);
    const alphaPath = 'Actions/Alpha.md';
    const alphaPageBefore = session.getState().pages['row-alpha'];
    const alphaCiphertext = await activeVault?.readText(alphaPath);
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    await dragRowHandle('row-gamma', 'row-delta', 'after', 82);
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-delta', 'row-gamma']);
    expect(session.getState().pages['row-alpha']?.order).toBe(0);
    expect(await activeVault?.readText(alphaPath)).toBe(alphaCiphertext);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    expect(liveIds(session.getState())).toEqual(['row-alpha', 'row-gamma', 'row-delta']);
    expect(session.getState().pages['row-alpha']?.order).toBe(0);
    expect(session.getState().pages['row-alpha']).toBe(alphaPageBefore);
    expect(await activeVault?.readText(alphaPath)).toBe(alphaCiphertext);
    expect(await session.flush()).toBe(true);
    const reopened = await reopenActiveSession();
    expect(liveIds(reopened.getState())).toEqual(['row-alpha', 'row-gamma', 'row-delta']);
    expect(reopened.getState().pages['row-alpha']?.order).toBe(0);
    expect(reopened.getState().pages['row-alpha']?.encrypted).toBe(true);
    expect(await activeVault?.readText(alphaPath)).toBe(alphaCiphertext);
  });

  it('refuses a protected sibling in the changed order set before preview or persistence', async () => {
    const session = await openDatabase();
    expect((await session.protectPage('row-beta', 'synthetic only')).ok).toBe(true);
    expect(session.getState().pages['row-beta']?.encrypted).toBe(true);
    expect(session.unreadable.has('row-beta')).toBe(false);
    const before = session.getState();
    const beforeIds = liveIds(before);
    const betaOrder = before.pages['row-beta']?.order;
    const rowPath = 'Actions/Beta.md';
    const originalText = await activeVault?.readText(rowPath);
    const registryBefore = await activeVault?.readText(REGISTRY_PATH);
    const view = before.pages['db-actions']!.database!.views[0]!;
    expect(
      planReorderRows(
        before,
        'db-actions',
        ['row-alpha'],
        'row-delta',
        'after',
        beforeIds,
        view,
        new Set([...session.unreadable, ...session.protectedReasons.keys()]),
      ),
    ).toMatchObject({ ok: false });
    expect(originalText).toBeTruthy();

    await mountDatabase();
    await flushTicks();
    expect(host?.querySelector('tr[data-row-id="row-beta"] [data-testid="row-reorder-handle"]')).toBeNull();
    installRowPointerGeometry();
    const handle = host!.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    );
    expect(handle).not.toBeNull();
    await act(async () => handle!.dispatchEvent(pointerEvent('pointerdown', 67, 10, 15)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 67, 20, 115)));
    expect(session.getState()).toBe(before);
    expect(host!.querySelector<HTMLTableRowElement>('tr[data-row-id="row-delta"]')?.dataset.rowReorderPlacement).toBeUndefined();
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 67, 20, 115)));
    expect(await session.flush()).toBe(true);
    expect(liveIds(session.getState())).toEqual(beforeIds);
    expect(session.getState().pages['row-beta']?.order).toBe(betaOrder);
    expect(await activeVault?.readText(rowPath)).toBe(originalText);
    const registryAfter = await activeVault?.readText(REGISTRY_PATH);
    expect(registryAfter).toBe(registryBefore);

    const reopened = await reopenActiveSession();
    expect(liveIds(reopened.getState())).toEqual(beforeIds);
    expect(reopened.getState().pages['row-beta']?.order).toBe(betaOrder);
    expect(await activeVault?.readText(rowPath)).toBe(originalText);
  });

  it('does not undo collateral rows after one becomes protected', async () => {
    const session = await openDatabase();
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    await dragRowHandle('row-alpha', 'row-delta', 'after', 68);
    const reorderedIds = liveIds(session.getState());
    const betaOrder = session.getState().pages['row-beta']?.order;
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    expect((await session.protectPage('row-beta', 'Synthetic protection after reorder.')).ok).toBe(true);
    const protectedState = session.getState();
    const betaCiphertext = await activeVault?.readText('Actions/Beta.md');
    const protectedRegistry = await activeVault?.readText(REGISTRY_PATH);
    await act(async () => undo?.run());
    expect(session.getState()).toBe(protectedState);
    expect(liveIds(session.getState())).toEqual(reorderedIds);
    expect(session.getState().pages['row-beta']?.order).toBe(betaOrder);
    expect(await activeVault?.readText('Actions/Beta.md')).toBe(betaCiphertext);
    expect(await activeVault?.readText(REGISTRY_PATH)).toBe(protectedRegistry);
    expect(getUi().toasts.at(-1)?.tone).toBe('error');
  });

  it('cancels capture loss and ignores the later pointerup', async () => {
    const session = await openDatabase();
    const before = session.getState();
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    const handle = host!.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    )!;
    let capturedId: number | null = null;
    Object.defineProperty(handle, 'setPointerCapture', {
      configurable: true,
      value: vi.fn((pointerId: number) => { capturedId = pointerId; }),
    });
    Object.defineProperty(handle, 'hasPointerCapture', {
      configurable: true,
      value: (pointerId: number) => capturedId === pointerId,
    });
    Object.defineProperty(handle, 'releasePointerCapture', {
      configurable: true,
      value: vi.fn((pointerId: number) => {
        capturedId = null;
        handle.dispatchEvent(pointerEvent('lostpointercapture', pointerId, 20, 115));
      }),
    });

    await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', 71, 10, 15)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 71, 20, 115)));
    expect(host?.querySelector('[data-row-reorder-placement="after"]')).not.toBeNull();
    await act(async () => handle.dispatchEvent(pointerEvent('lostpointercapture', 71, 20, 115)));
    expect(host?.querySelector('[data-row-reorder-placement="after"]')).toBeNull();
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 71, 20, 115)));
    expect(session.getState()).toBe(before);
    expect(liveIds(session.getState())).toEqual(liveIds(before));
    expect(getUi().toasts.some((item) => item.message === 'Rows reordered.')).toBe(false);
  });

  it('cancels a released mouse gesture and a new down cannot commit the old pointer', async () => {
    const session = await openDatabase();
    const before = session.getState();
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    const handle = host!.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    )!;
    const anchor = host!.querySelector<HTMLTableRowElement>('tr[data-row-id="row-delta"]')!;
    await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', 1, 10, 15)));
    await act(async () => document.dispatchEvent(pointerEvent('pointermove', 1, 20, 115)));
    expect(host?.querySelector('[data-row-reorder-placement="after"]')).not.toBeNull();
    const returnedWithoutButton = pointerEvent('pointermove', 1, 20, 115);
    Object.defineProperty(returnedWithoutButton, 'buttons', { value: 0 });
    Object.defineProperty(returnedWithoutButton, 'pointerType', { value: 'mouse' });
    await act(async () => anchor.dispatchEvent(returnedWithoutButton));
    expect(host?.querySelector('[data-row-reorder-placement="after"]')).toBeNull();
    await act(async () => anchor.dispatchEvent(pointerEvent('pointerdown', 1, 20, 115)));
    await act(async () => anchor.dispatchEvent(pointerEvent('pointerup', 1, 20, 115)));
    expect(session.getState()).toBe(before);
    expect(liveIds(session.getState())).toEqual(liveIds(before));
  });

  it('runs no full reorder plan during pointer previews and only once on drop', async () => {
    const session = await openDatabase();
    const before = session.getState();
    await mountDatabase();
    await flushTicks();
    installRowPointerGeometry();
    const handle = host!.querySelector<HTMLButtonElement>(
      'tr[data-row-id="row-alpha"] [data-testid="row-reorder-handle"]',
    )!;
    let capturedId: number | null = null;
    Object.defineProperty(handle, 'setPointerCapture', {
      configurable: true,
      value: vi.fn((pointerId: number) => { capturedId = pointerId; }),
    });
    Object.defineProperty(handle, 'hasPointerCapture', {
      configurable: true,
      value: (pointerId: number) => capturedId === pointerId,
    });
    Object.defineProperty(handle, 'releasePointerCapture', {
      configurable: true,
      value: vi.fn((pointerId: number) => {
        capturedId = null;
        handle.dispatchEvent(pointerEvent('lostpointercapture', pointerId, 20, 115));
      }),
    });
    const planner = vi.spyOn(rowOperations, 'planReorderRows');

    await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', 72, 10, 15)));
    for (const y of [45, 75, 105, 115]) {
      await act(async () => document.dispatchEvent(pointerEvent('pointermove', 72, 20, y)));
    }
    expect(planner).not.toHaveBeenCalled();
    expect(session.getState()).toBe(before);
    await act(async () => document.dispatchEvent(pointerEvent('pointerup', 72, 20, 115)));
    expect(planner).toHaveBeenCalledTimes(1);
    expect(liveIds(session.getState())).toEqual(['row-beta', 'row-gamma', 'row-delta', 'row-alpha']);
    expect(getUi().toasts.filter((item) => item.message === 'Rows reordered.')).toHaveLength(1);
  });
});
