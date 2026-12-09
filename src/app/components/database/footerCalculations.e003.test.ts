// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDuration } from '../../../core/dateTimeDuration';
import { rowsOf } from '../../../core/database';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { getUi, setUi } from '../../ui';
import { setSession, useWorkspace } from '../../workspace';
import { Dialogs } from '../Dialogs';
import { DatabaseView } from './DatabaseView';

function DatabaseHarness({ databaseId }: { databaseId: string }) {
  const state = useWorkspace();
  const page = state.pages[databaseId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

let sequence = 0;
const newId = () => `footer-calculation-${++sequence}`;
const cleanups: Array<() => void | Promise<void>> = [];

async function flushTicks(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 80; i += 1) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(select, value);
  else select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function createVault(): MemoryVault {
  return new MemoryVault({
    'Items.md': `---
kind: database
externalCatalog:
  owner: preserve-me
database:
  properties:
    - id: amount
      name: Amount
      type: number
    - id: label
      name: Label
      type: text
    - id: done
      name: Done
      type: checkbox
  views:
    - id: all
      name: All items
      type: table
      columns: [title, amount, label, done]
      frozen: 2
    - id: positive
      name: Positive items
      type: table
      filters:
        - id: positive-amount
          prop: amount
          op: gt
          value: 0
      columns: [title, label, amount, done]
---
# Items
`,
    'Items/Alpha.md': `---
Amount: 0
Label: Alpha
Done: false
externalRowKey: keep-alpha
---
alpha body
`,
    'Items/Beta.md': `---
Amount: 10
Label: Beta
Done: true
externalRowKey: keep-beta
---
beta body
`,
    'Items/Gamma.md': `---
Label: Beta
externalRowKey: keep-gamma
---
gamma body
`,
    'Items/Delta.md': `---
Amount: 20
Label: Alpha
Done: false
externalRowKey: keep-delta
---
delta body
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Items.md': { id: 'db-items', created: 1, order: 1 },
        'Items/Alpha.md': { id: 'row-alpha', parent: 'db-items', created: 2, order: 1 },
        'Items/Beta.md': { id: 'row-beta', parent: 'db-items', created: 3, order: 2 },
        'Items/Gamma.md': { id: 'row-gamma', parent: 'db-items', created: 4, order: 3 },
        'Items/Delta.md': { id: 'row-delta', parent: 'db-items', created: 5, order: 4 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
}

function createLegacyVault(): MemoryVault {
  return new MemoryVault({
    'Footer Records.md': `---
kind: database
database:
  properties:
    - id: amount
      name: Amount
      type: number
    - id: done
      name: Done
      type: checkbox
  views:
    - id: first
      name: "First view"
      type: table
      order: [title, done, amount]
      frozenThrough: done
      summaries: { amount: median, done: checked }
    - id: second
      name: "Second view"
      type: table
      order: [amount, title, done]
      frozenThrough: amount
      summaries: { amount: countNotEmpty, done: percentNotEmpty }
---
`,
    'Footer Records/A zero.md': `---
Amount: 0
Done: false
---
Synthetic row A zero.
`,
    'Footer Records/B three.md': `---
Amount: 3
Done: true
---
Synthetic row B three.
`,
    'Footer Records/C three.md': `---
Amount: 3
Done: false
---
Synthetic row C three.
`,
    'Footer Records/D ten.md': `---
Amount: 10
Done: true
---
Synthetic row D ten.
`,
    'Footer Records/E blank.md': `---
IgnoreFixture: 'keep'
---
Synthetic row E blank.
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Footer Records.md': { id: 'db-footer-records', created: 1, order: 1 },
        'Footer Records/A zero.md': { id: 'row-zero', parent: 'db-footer-records', created: 2, order: 1 },
        'Footer Records/B three.md': { id: 'row-three-a', parent: 'db-footer-records', created: 3, order: 2 },
        'Footer Records/C three.md': { id: 'row-three-b', parent: 'db-footer-records', created: 4, order: 3 },
        'Footer Records/D ten.md': { id: 'row-ten', parent: 'db-footer-records', created: 5, order: 4 },
        'Footer Records/E blank.md': { id: 'row-blank', parent: 'db-footer-records', created: 6, order: 5 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
}

function createCoexistingVault(): MemoryVault {
  const base = createLegacyVault();
  const files: Record<string, string> = {};
  for (const [path, data] of base.files) {
    if (typeof data !== 'string') continue;
    files[path] = path === 'Footer Records.md'
      ? data.replace(
          '      summaries: { amount: median, done: checked }',
          [
            '      summaries: { amount: median }',
            '      footerCalculations: { amount: sum, done: percentUnchecked }',
          ].join('\n'),
        )
      : data;
  }
  return new MemoryVault(files);
}

function createMixedLayoutVault(): MemoryVault {
  return new MemoryVault({
    'Mixed Records.md': `---
kind: database
externalCatalog:
  owner: preserve-layout-fixture
database:
  properties:
    - id: a
      name: A
      type: number
    - id: b
      name: B
      type: checkbox
    - id: c
      name: C
      type: text
  views:
    - id: mixed
      name: Mixed
      type: table
      order: [title, c, b]
      columns: [title, c, b]
      frozenThrough: b
      frozen: 3
      summaries: { a: sum }
    - id: other
      name: Other
      type: table
      order: [title, b, c, a]
      columns: [title, b, c, a]
      frozenThrough: c
      frozen: 3
      summaries: { a: median }
---
# Mixed Records
`,
    'Mixed Records/One.md': `---
A: 0
B: false
C: first-c
externalRowKey: keep-one
---
First body.
`,
    'Mixed Records/Two.md': `---
A: 7
B: true
C: second-c
externalRowKey: keep-two
---
Second body.
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Mixed Records.md': { id: 'db-mixed-records', created: 1, order: 1 },
        'Mixed Records/One.md': { id: 'mixed-one', parent: 'db-mixed-records', created: 2, order: 1 },
        'Mixed Records/Two.md': { id: 'mixed-two', parent: 'db-mixed-records', created: 3, order: 2 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
}

function createDurationVault(): MemoryVault {
  return new MemoryVault({
    'Durations.md': `---
kind: database
database:
  properties:
    - id: elapsed
      name: Elapsed
      type: duration
      durationUnit: seconds
  views:
    - id: all
      name: All durations
      type: table
---
# Durations
`,
    'Durations/One hour.md': `---
Elapsed: 3600
---
One hour.
`,
    'Durations/Two hours.md': `---
Elapsed: 7200
---
Two hours.
`,
    'Durations/No value.md': `---
---
No duration.
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Durations.md': { id: 'db-durations', created: 1, order: 1 },
        'Durations/One hour.md': { id: 'duration-one-hour', parent: 'db-durations', created: 2, order: 1 },
        'Durations/Two hours.md': { id: 'duration-two-hours', parent: 'db-durations', created: 3, order: 2 },
        'Durations/No value.md': { id: 'duration-empty', parent: 'db-durations', created: 4, order: 3 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
}

async function openSession(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  cleanups.push(async () => {
    await session.close();
  });
  return session;
}

function mountDatabase(databaseId: string): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(DatabaseHarness, { databaseId })));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function mountDatabaseWithDialogs(databaseId: string): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(
        'div',
        null,
        createElement(DatabaseHarness, { databaseId }),
        createElement(Dialogs),
      ),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

async function selectFooterCalculation(
  host: HTMLElement,
  columnId: string,
  calculation: string,
  additionalOptions: readonly string[] = [],
) {
  const header = await waitForSelector<HTMLButtonElement>(host, `th[data-col-id="${columnId}"] .db-header`);
  await act(async () => header.click());
  const select = await waitForSelector<HTMLSelectElement>(
    document,
    `[data-action="db-footer-calculation"][data-column-id="${columnId}"]`,
  );
  const available = Array.from(select.options).map((option) => option.value);
  expect(available).toContain(calculation);
  for (const option of additionalOptions) expect(available).toContain(option);
  await act(async () => setSelectValue(select, calculation));
  await flushTicks();
}

async function closePopover(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flushTicks(1);
}

async function clickTab(host: HTMLElement, name: string): Promise<void> {
  const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((item) =>
    item.textContent?.includes(name),
  );
  if (!tab) throw new Error(`View tab "${name}" not found.`);
  await act(async () => tab.click());
  await flushTicks();
}

async function hideColumnFromHeader(host: HTMLElement, columnId: string): Promise<void> {
  const header = await waitForSelector<HTMLButtonElement>(host, `th[data-col-id="${columnId}"] .db-header`);
  await act(async () => header.click());
  const hide = await waitForSelector<HTMLButtonElement>(document, '[data-action="col-hide"]');
  await act(async () => hide.click());
  await flushTicks();
}

async function showColumnFromProperties(host: HTMLElement, columnId: string, columnName: string): Promise<void> {
  const options = await waitForSelector<HTMLButtonElement>(host, 'button.db-options-button');
  await act(async () => options.click());
  const properties = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find((button) =>
    button.textContent?.includes('Properties'),
  );
  if (!properties) throw new Error('Database properties option not found.');
  await act(async () => properties.click());
  const item = Array.from(document.querySelectorAll<HTMLLIElement>('.db-prop-list li')).find((candidate) =>
    candidate.querySelector('.db-prop-name')?.textContent === columnName,
  );
  const show = item?.querySelector<HTMLButtonElement>('button');
  if (!show) throw new Error(`Property toggle for ${columnId} was not found.`);
  await act(async () => show.click());
  await flushTicks();
  await closePopover();
}

async function deleteColumnFromHeader(host: HTMLElement, columnId: string): Promise<void> {
  const header = await waitForSelector<HTMLButtonElement>(host, `th[data-col-id="${columnId}"] .db-header`);
  await act(async () => header.click());
  const remove = await waitForSelector<HTMLButtonElement>(document, '.db-panel .button.danger');
  await act(async () => remove.click());
  await flushTicks(1);
  const confirm = document.querySelector<HTMLButtonElement>('.danger-solid');
  if (confirm) await act(async () => confirm.click());
  await flushTicks();
}

async function pressDatabaseHistory(host: HTMLElement, redo = false): Promise<void> {
  const cell = await waitForSelector<HTMLTableCellElement>(
    host,
    'tbody td[data-row-id="row-zero"][data-col-id="amount"]',
  );
  const event = new KeyboardEvent('keydown', {
    key: 'z',
    ctrlKey: true,
    shiftKey: redo,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => cell.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  await flushTicks();
}

afterEach(async () => {
  localStorage.clear();
  setUi({ toasts: [] });
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()?.();
    } catch {
      // ignore cleanup failures
    }
  }
  await flushTicks(2);
  document.body.innerHTML = '';
});

function expectFooterColumnsAligned(table: HTMLTableElement, hasReorderMargin: boolean): void {
  const headers = Array.from(table.querySelectorAll<HTMLTableCellElement>('thead th[data-col-id]'));
  const headerIds = headers.map((cell) => cell.dataset.colId);
  const bodyIds = Array.from(table.querySelectorAll<HTMLTableCellElement>('tbody tr:first-child td[data-col-id]'))
    .map((cell) => cell.dataset.colId);
  const newRowIds = Array.from(table.querySelectorAll<HTMLTableCellElement>('tr[data-footer-new-row] td[data-col-id]'))
    .map((cell) => cell.dataset.colId);
  const summaryIds = Array.from(table.querySelectorAll<HTMLTableCellElement>('tr.db-footer-calculations td[data-footer-column-id]'))
    .map((cell) => cell.dataset.footerColumnId);
  const reorderColumn = table.querySelector<HTMLElement>('colgroup col.db-col-reorder');
  expect(reorderColumn !== null).toBe(hasReorderMargin);
  expect(bodyIds).toEqual(headerIds);
  expect(newRowIds).toEqual(headerIds);
  expect(summaryIds).toEqual(headerIds);

  for (const id of headerIds) {
    const header = table.querySelector<HTMLElement>(`thead th[data-col-id="${id}"]`)!;
    const body = table.querySelector<HTMLElement>(`tbody td[data-col-id="${id}"]`)!;
    const newCell = table.querySelector<HTMLElement>(`tr[data-footer-new-row] td[data-col-id="${id}"]`)!;
    const summary = table.querySelector<HTMLElement>(`tr.db-footer-calculations td[data-footer-column-id="${id}"]`)!;
    expect(body.style.left).toBe(header.style.left);
    expect(newCell.style.left).toBe(header.style.left);
    expect(summary.style.left).toBe(header.style.left);
  }

  if (hasReorderMargin) {
    const selectColumn = table.querySelector<HTMLElement>('colgroup col.db-col-select')!;
    const allColumns = Array.from(table.querySelectorAll<HTMLElement>('colgroup col'));
    const dataColumnStart = Number(Boolean(reorderColumn)) + Number(Boolean(selectColumn));
    const titleIndex = headerIds.indexOf('title');
    const titleWidth = Number.parseFloat(allColumns[dataColumnStart + titleIndex]!.style.width);
    const selectWidth = Number.parseFloat(selectColumn.style.width);
    const reorderWidth = Number.parseFloat(reorderColumn!.style.width);
    const amountLeft = Number.parseFloat(table.querySelector<HTMLElement>('thead th[data-col-id="amount"]')!.style.left);
    expect(amountLeft - selectWidth - titleWidth).toBe(reorderWidth);
  }
}
describe('E003-G70 (#392): footer calculations by column and view', () => {
  it('persists independent calculations, orders New before the footer, and reopens frozen summaries without touching rows', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createVault();
    const originalRows = ['Alpha', 'Beta', 'Gamma', 'Delta'].map((name) => vault.text(`Items/${name}.md`));
    const session = await openSession(vault);
    const host = mountDatabase('db-items');

    await selectFooterCalculation(host, 'amount', 'median');
    await closePopover();
    await selectFooterCalculation(host, 'label', 'countUnique', ['countEmpty', 'percentEmpty']);
    await closePopover();
    await selectFooterCalculation(host, 'done', 'unchecked', ['checked', 'percentChecked']);

    let views = session.getState().pages['db-items']!.database!.views;
    expect(views[0]!.footerCalculations).toEqual({
      amount: 'median',
      label: 'countUnique',
      done: 'unchecked',
    });
    const firstFooter = await waitForSelector<HTMLTableSectionElement>(host, 'table.db-table tfoot');
    const firstTable = host.querySelector<HTMLTableElement>('table.db-table')!;
    const newRow = firstFooter.querySelector('tr[data-footer-new-row]')!;
    const summaryRow = firstFooter.querySelector('tr.db-footer-calculations')!;
    expect(newRow.compareDocumentPosition(summaryRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      firstFooter
        .querySelector('[data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('10');
    expect(
      firstFooter
        .querySelector('[data-footer-column-id="label"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('2');
    expect(
      firstFooter
        .querySelector('[data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('3');
    expect(host.querySelector('table.db-table')?.getAttribute('data-frozen-columns')).toBe('2');
    const amountSummaryCell = firstFooter.querySelector<HTMLElement>('[data-footer-column-id="amount"]')!;
    const amountNewCell = newRow.querySelector<HTMLElement>('td[data-col-id="amount"]')!;
    const amountHeader = firstTable.querySelector<HTMLElement>('thead th[data-col-id="amount"]')!;
    const amountBodyCell = firstTable.querySelector<HTMLElement>('tbody td[data-col-id="amount"]')!;
    expect(amountSummaryCell.style.position).toBe('sticky');
    expect(amountNewCell.style.position).toBe('sticky');
    expect(amountSummaryCell.dataset.footerColumnId).toBe(amountHeader.dataset.colId);
    expect(amountBodyCell.dataset.colId).toBe(amountHeader.dataset.colId);
    expect(amountNewCell.dataset.colId).toBe(amountHeader.dataset.colId);
    expect(amountSummaryCell.style.left).toBe(amountNewCell.style.left);
    expectFooterColumnsAligned(firstTable, true);

    await clickTab(host, 'Positive items');
    await selectFooterCalculation(host, 'amount', 'sum');
    expectFooterColumnsAligned(host.querySelector<HTMLTableElement>('table.db-table')!, false);
    const positiveFooter = await waitForSelector<HTMLTableRowElement>(host, 'tr.db-footer-calculations');
    expect(
      positiveFooter
        .querySelector('[data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('30');
    views = session.getState().pages['db-items']!.database!.views;
    expect(views.map((view) => view.columns)).toEqual([
      ['title', 'amount', 'label', 'done'],
      ['title', 'label', 'amount', 'done'],
    ]);
    expect(views[0]!.filters).toEqual([]);
    expect(views[1]!.filters).toEqual([{ id: 'positive-amount', prop: 'amount', op: 'gt', value: 0 }]);
    expect(views[0]!.footerCalculations).toEqual({
      amount: 'median',
      label: 'countUnique',
      done: 'unchecked',
    });
    expect(views[1]!.footerCalculations).toEqual({ amount: 'sum' });

    expect(await session.flush()).toBe(true);
    expect(['Alpha', 'Beta', 'Gamma', 'Delta'].map((name) => vault.text(`Items/${name}.md`))).toEqual(
      originalRows,
    );
    expect(vault.text('Items.md')).toContain('owner: preserve-me');
    await session.close();

    await openSession(vault);
    const reopenedHost = mountDatabase('db-items');
    await flushTicks();
    await clickTab(reopenedHost, 'Positive items');
    expect(
      reopenedHost
        .querySelector('tr.db-footer-calculations [data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('30');
    await clickTab(reopenedHost, 'All items');
    const reopenedAllFooter = await waitForSelector<HTMLTableRowElement>(
      reopenedHost,
      'tr.db-footer-calculations',
    );
    expect(
      reopenedAllFooter
        .querySelector('[data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('10');
    expect(
      reopenedAllFooter
        .querySelector('[data-footer-column-id="label"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('2');
    expect(
      reopenedAllFooter
        .querySelector('[data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('3');
    expect(['Alpha', 'Beta', 'Gamma', 'Delta'].map((name) => vault.text(`Items/${name}.md`))).toEqual(
      originalRows,
    );
  });

  it('opens and edits the published summaries wire format without rewriting the other view or rows', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createLegacyVault();
    const rowNames = ['A zero', 'B three', 'C three', 'D ten', 'E blank'];
    const originalRows = rowNames.map((name) =>
      vault.text(`Footer Records/${name}.md`),
    );
    const session = await openSession(vault);
    expect(session.protectedReasons.has('db-footer-records')).toBe(false);
    const host = mountDatabase('db-footer-records');
    await flushTicks();

    const initial = session.getState().pages['db-footer-records']!.database!.views;
    expect(initial[0]!.summaries).toEqual({ amount: 'median', done: 'checked' });
    expect(initial[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });
    expect(initial.map((view) => [view.order, view.frozenThrough])).toEqual([
      [['title', 'done', 'amount'], 'done'],
      [['amount', 'title', 'done'], 'amount'],
    ]);
    const firstTable = host.querySelector<HTMLTableElement>('table.db-table')!;
    expect(firstTable.getAttribute('data-view-id')).toBe('first');
    expect(firstTable.getAttribute('data-frozen-columns')).toBe('2');
    expect(
      Array.from(firstTable.querySelectorAll<HTMLTableCellElement>('thead th[data-col-id]')).map(
        (cell) => cell.dataset.colId,
      ),
    ).toEqual(['title', 'done', 'amount']);
    const firstDoneSummary = firstTable.querySelector<HTMLElement>(
      'tr.db-footer-calculations [data-footer-column-id="done"]',
    )!;
    const firstNewDone = firstTable.querySelector<HTMLElement>(
      'tr[data-footer-new-row] td[data-col-id="done"]',
    )!;
    expect(firstDoneSummary.style.position).toBe('sticky');
    expect(firstDoneSummary.style.left).toBe(firstNewDone.style.left);
    expect(
      host
        .querySelector('tr.db-footer-calculations [data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('3');
    expect(
      host
        .querySelector('tr.db-footer-calculations [data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('2');

    await selectFooterCalculation(host, 'amount', 'sum');
    await closePopover();
    await selectFooterCalculation(host, 'title', 'countAll');
    await closePopover();
    let views = session.getState().pages['db-footer-records']!.database!.views;
    expect(views[0]!.summaries).toEqual({ amount: 'sum', done: 'checked', title: 'count' });
    expect(views[0]!.footerCalculations).toBeUndefined();
    expect(views[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });

    await clickTab(host, 'Second view');
    const secondTable = host.querySelector<HTMLTableElement>('table.db-table')!;
    expect(secondTable.getAttribute('data-view-id')).toBe('second');
    expect(secondTable.getAttribute('data-frozen-columns')).toBe('1');
    expect(
      Array.from(secondTable.querySelectorAll<HTMLTableCellElement>('thead th[data-col-id]')).map(
        (cell) => cell.dataset.colId,
      ),
    ).toEqual(['amount', 'title', 'done']);
    const secondFooter = await waitForSelector<HTMLTableRowElement>(host, 'tr.db-footer-calculations');
    expect(
      secondFooter
        .querySelector('[data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('4');
    expect(
      secondFooter
        .querySelector('[data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('0.8');
    expect(secondFooter.querySelector('[data-footer-column-id="done"] .db-footer-value')?.textContent).toBe('80%');
    views = session.getState().pages['db-footer-records']!.database!.views;
    expect(views[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });

    expect(await session.flush()).toBe(true);
    expect(vault.text('Footer Records.md')).toContain('summaries:');
    expect(vault.text('Footer Records.md')).toContain('order:');
    expect(vault.text('Footer Records.md')).toContain('frozenThrough: done');
    expect(vault.text('Footer Records.md')).not.toContain('columns:');
    expect(rowNames.map((name) => vault.text(`Footer Records/${name}.md`))).toEqual(originalRows);
    expect(vault.text('Footer Records/E blank.md')).toContain("IgnoreFixture: 'keep'");
    await session.close();

    const reopened = await openSession(vault);
    expect(reopened.protectedReasons.has('db-footer-records')).toBe(false);
    const reopenedHost = mountDatabase('db-footer-records');
    await flushTicks();
    const reopenedViews = reopened.getState().pages['db-footer-records']!.database!.views;
    expect(reopenedViews[0]!.summaries).toEqual({ amount: 'sum', done: 'checked', title: 'count' });
    expect(reopenedViews[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });
    expect(reopenedViews.map((view) => [view.order, view.frozenThrough])).toEqual([
      [['title', 'done', 'amount'], 'done'],
      [['amount', 'title', 'done'], 'amount'],
    ]);
    await clickTab(reopenedHost, 'First view');
    expect(
      reopenedHost
        .querySelector('tr.db-footer-calculations [data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('16');
    expect(
      reopenedHost
        .querySelector('tr.db-footer-calculations [data-footer-column-id="title"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('5');
    await clickTab(reopenedHost, 'Second view');
    expect(
      reopenedHost
        .querySelector('tr.db-footer-calculations [data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('0.8');
    expect(rowNames.map((name) => vault.text(`Footer Records/${name}.md`))).toEqual(originalRows);
  });

  it('undoes and redoes a legacy footer menu change through table shortcuts across flush and reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createLegacyVault();
    const rowNames = ['A zero', 'B three', 'C three', 'D ten', 'E blank'];
    const originalRows = rowNames.map((name) => vault.text(`Footer Records/${name}.md`));
    const session = await openSession(vault);
    const host = mountDatabase('db-footer-records');
    await flushTicks();

    await selectFooterCalculation(host, 'amount', 'sum');
    await closePopover();
    await pressDatabaseHistory(host);
    let views = session.getState().pages['db-footer-records']!.database!.views;
    expect(views[0]!.summaries).toEqual({ amount: 'median', done: 'checked' });
    expect(views[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });
    expect(await session.flush()).toBe(true);
    expect(rowNames.map((name) => vault.text(`Footer Records/${name}.md`))).toEqual(originalRows);
    await session.close();

    const afterUndo = await openSession(vault);
    expect(afterUndo.protectedReasons.has('db-footer-records')).toBe(false);
    const reopenedHost = mountDatabase('db-footer-records');
    await flushTicks();
    views = afterUndo.getState().pages['db-footer-records']!.database!.views;
    expect(views[0]!.summaries).toEqual({ amount: 'median', done: 'checked' });
    expect(views[0]!.order).toEqual(['title', 'done', 'amount']);
    expect(views[0]!.frozenThrough).toBe('done');
    expect(views[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });

    await selectFooterCalculation(reopenedHost, 'amount', 'sum');
    await closePopover();
    await pressDatabaseHistory(reopenedHost);
    expect(afterUndo.getState().pages['db-footer-records']!.database!.views[0]!.summaries).toEqual({
      amount: 'median',
      done: 'checked',
    });
    await pressDatabaseHistory(reopenedHost, true);
    expect(afterUndo.getState().pages['db-footer-records']!.database!.views[0]!.summaries).toEqual({
      amount: 'sum',
      done: 'checked',
    });
    expect(afterUndo.getState().pages['db-footer-records']!.database!.views[1]!.summaries).toEqual({
      amount: 'countNotEmpty',
      done: 'percentNotEmpty',
    });
    expect(await afterUndo.flush()).toBe(true);
    expect(vault.text('Footer Records.md')).toContain('order:');
    expect(vault.text('Footer Records.md')).toContain('frozenThrough: done');
    expect(vault.text('Footer Records.md')).not.toContain('columns:');
    await afterUndo.close();

    const afterRedo = await openSession(vault);
    const finalViews = afterRedo.getState().pages['db-footer-records']!.database!.views;
    expect(finalViews[0]!.summaries).toEqual({ amount: 'sum', done: 'checked' });
    expect(finalViews[0]!.order).toEqual(['title', 'done', 'amount']);
    expect(finalViews[0]!.frozenThrough).toBe('done');
    expect(finalViews[1]!.summaries).toEqual({ amount: 'countNotEmpty', done: 'percentNotEmpty' });
    expect(rowNames.map((name) => vault.text(`Footer Records/${name}.md`))).toEqual(originalRows);
  });

  it('keeps mixed legacy/current layout fields equivalent through hide, show, property removal, flush and reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createMixedLayoutVault();
    const originalRows = ['Mixed Records/One.md', 'Mixed Records/Two.md'].map((path) => vault.text(path));
    const session = await openSession(vault);
    expect(session.protectedReasons.has('db-mixed-records')).toBe(false);
    const host = mountDatabase('db-mixed-records');
    await flushTicks();

    let views = session.getState().pages['db-mixed-records']!.database!.views;
    expect(views.map((view) => [view.order, view.columns, view.frozenThrough, view.frozen])).toEqual([
      [['title', 'c', 'b'], ['title', 'c', 'b'], 'b', 3],
      [['title', 'b', 'c', 'a'], ['title', 'b', 'c', 'a'], 'c', 3],
    ]);
    expect(host.querySelector('table.db-table')?.getAttribute('data-frozen-columns')).toBe('3');

    await hideColumnFromHeader(host, 'c');
    views = session.getState().pages['db-mixed-records']!.database!.views;
    expect(views[0]!.hidden).toEqual(['c']);
    expect([views[0]!.order, views[0]!.columns, views[0]!.frozenThrough, views[0]!.frozen]).toEqual([
      ['title', 'c', 'b'],
      ['title', 'c', 'b'],
      'b',
      2,
    ]);
    expect(views[1]!.hidden).toEqual([]);
    expect(views[1]!.frozen).toBe(3);
    expect(host.querySelector('table.db-table')?.getAttribute('data-frozen-columns')).toBe('2');
    expect(await session.flush()).toBe(true);
    expect(['Mixed Records/One.md', 'Mixed Records/Two.md'].map((path) => vault.text(path))).toEqual(originalRows);
    expect(vault.text('Mixed Records.md')).toContain('frozenThrough: b');
    expect(vault.text('Mixed Records.md')).toContain('order:');
    expect(vault.text('Mixed Records.md')).toContain('columns:');
    await session.close();

    const afterHide = await openSession(vault);
    expect(afterHide.protectedReasons.has('db-mixed-records')).toBe(false);
    const afterHideHost = mountDatabase('db-mixed-records');
    await flushTicks();
    views = afterHide.getState().pages['db-mixed-records']!.database!.views;
    expect(views[0]!.frozen).toBe(2);
    expect(views[1]!.frozen).toBe(3);
    expect(afterHideHost.querySelector('table.db-table')?.getAttribute('data-frozen-columns')).toBe('2');
    expect(
      Array.from(afterHideHost.querySelectorAll<HTMLTableCellElement>('table.db-table thead th[data-col-id]')).map(
        (cell) => cell.dataset.colId,
      ),
    ).toEqual(['title', 'b', 'a']);

    await showColumnFromProperties(afterHideHost, 'c', 'C');
    views = afterHide.getState().pages['db-mixed-records']!.database!.views;
    expect(views[0]!.hidden).toEqual([]);
    expect(views[0]!.frozenThrough).toBe('b');
    expect(views[0]!.frozen).toBe(3);
    expect(
      Array.from(afterHideHost.querySelectorAll<HTMLTableCellElement>('table.db-table thead th[data-col-id]')).map(
        (cell) => cell.dataset.colId,
      ),
    ).toEqual(['title', 'c', 'b', 'a']);
    expect(views[1]!.frozenThrough).toBe('c');
    expect(views[1]!.frozen).toBe(3);
    expect(await afterHide.flush()).toBe(true);
    expect(['Mixed Records/One.md', 'Mixed Records/Two.md'].map((path) => vault.text(path))).toEqual(originalRows);
    await afterHide.close();

    const afterShow = await openSession(vault);
    expect(afterShow.protectedReasons.has('db-mixed-records')).toBe(false);
    const afterShowHost = mountDatabaseWithDialogs('db-mixed-records');
    await flushTicks();
    views = afterShow.getState().pages['db-mixed-records']!.database!.views;
    expect(views[0]!.frozen).toBe(3);
    expect(views[0]!.columns).toEqual(['title', 'c', 'b']);
    expect(afterShowHost.querySelector('table.db-table')?.getAttribute('data-frozen-columns')).toBe('3');

    await deleteColumnFromHeader(afterShowHost, 'c');
    expect(afterShow.getState().pages['db-mixed-records']!.database!.properties.map((prop) => prop.id)).not.toContain('c');
    views = afterShow.getState().pages['db-mixed-records']!.database!.views;
    expect(views[0]!.frozenThrough).toBe('b');
    expect(views[0]!.frozen).toBe(2);
    expect(views[0]!.order).toEqual(['title', 'b']);
    expect(views[0]!.columns).toEqual(['title', 'b']);
    expect(views[1]!.frozenThrough).toBeUndefined();
    expect(views[1]!.frozen).toBeUndefined();
    expect(views[1]!.order).toEqual(['title', 'b', 'a']);
    expect(views[1]!.columns).toEqual(['title', 'b', 'a']);
    expect(await afterShow.flush()).toBe(true);
    const deletedRows = ['Mixed Records/One.md', 'Mixed Records/Two.md'].map((path) => vault.text(path) ?? '');
    expect(deletedRows.map((row) => row.match(/externalRowKey: keep-[^\n]+/)?.[0])).toEqual([
      'externalRowKey: keep-one',
      'externalRowKey: keep-two',
    ]);
    expect(deletedRows.map((row) => row.includes('First body.') || row.includes('Second body.'))).toEqual([true, true]);
    expect(deletedRows[0]!).toContain('A: 0');
    expect(deletedRows[0]!).toContain('B: false');
    expect(deletedRows[1]!).toContain('A: 7');
    expect(deletedRows[1]!).toContain('B: true');
    expect(deletedRows.every((row) => !/^C:/m.test(row))).toBe(true);
    expect(vault.text('Mixed Records.md')).toContain('owner: preserve-layout-fixture');
    await afterShow.close();

    const afterDelete = await openSession(vault);
    expect(afterDelete.protectedReasons.has('db-mixed-records')).toBe(false);
    const finalViews = afterDelete.getState().pages['db-mixed-records']!.database!.views;
    expect(finalViews[0]!.frozen).toBe(2);
    expect(finalViews[0]!.frozenThrough).toBe('b');
    expect(finalViews[1]!.summaries).toEqual({ a: 'median' });
    expect(finalViews[1]!.frozen).toBeUndefined();
    expect(finalViews[1]!.frozenThrough).toBeUndefined();
  });

  it('preserves coexisting maps and modern-only operations when editing a legacy view', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createCoexistingVault();
    const originalRows = ['A zero', 'B three', 'C three', 'D ten', 'E blank'].map((name) =>
      vault.text(`Footer Records/${name}.md`),
    );
    const session = await openSession(vault);
    expect(session.protectedReasons.has('db-footer-records')).toBe(false);
    const host = mountDatabase('db-footer-records');
    await flushTicks();

    const firstView = session.getState().pages['db-footer-records']!.database!.views[0]!;
    expect(firstView.summaries).toEqual({ amount: 'median' });
    expect(firstView.footerCalculations).toEqual({ amount: 'sum', done: 'percentUnchecked' });
    expect(
      host
        .querySelector('tr.db-footer-calculations [data-footer-column-id="amount"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('3');
    expect(
      host
        .querySelector('tr.db-footer-calculations [data-footer-column-id="done"] [data-footer-value]')
        ?.getAttribute('data-footer-value'),
    ).toBe('0.6');

    await selectFooterCalculation(host, 'done', 'percentUnchecked');
    await closePopover();
    await selectFooterCalculation(host, 'amount', 'sum');
    let view = session.getState().pages['db-footer-records']!.database!.views[0]!;
    expect(view.summaries).toEqual({ amount: 'sum' });
    expect(view.footerCalculations).toEqual({ done: 'percentUnchecked' });
    expect(
      host
        .querySelector('tr.db-footer-calculations [data-footer-column-id="done"] .db-footer-value')
        ?.textContent,
    ).toBe('60%');
    expect(await session.flush()).toBe(true);
    await session.close();

    const reopened = await openSession(vault);
    expect(reopened.protectedReasons.has('db-footer-records')).toBe(false);
    const reopenedHost = mountDatabase('db-footer-records');
    await flushTicks();
    await clickTab(reopenedHost, 'First view');
    view = reopened.getState().pages['db-footer-records']!.database!.views[0]!;
    expect(view.summaries).toEqual({ amount: 'sum' });
    expect(view.footerCalculations).toEqual({ done: 'percentUnchecked' });
    expect(
      reopenedHost
        .querySelector('tr.db-footer-calculations [data-footer-column-id="done"] .db-footer-value')
        ?.textContent,
    ).toBe('60%');
    expect(['A zero', 'B three', 'C three', 'D ten', 'E blank'].map((name) => vault.text(`Footer Records/${name}.md`)))
      .toEqual(originalRows);
  });

  it('formats only duration-valued footer operations as durations', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    await openSession(createDurationVault());
    const host = mountDatabase('db-durations');
    await flushTicks();

    await selectFooterCalculation(host, 'elapsed', 'countAll');
    await closePopover();
    expect(
      host.querySelector('[data-footer-column-id="elapsed"] .db-footer-value')?.textContent,
    ).toBe('3');

    await selectFooterCalculation(host, 'elapsed', 'countValues');
    await closePopover();
    expect(
      host.querySelector('[data-footer-column-id="elapsed"] .db-footer-value')?.textContent,
    ).toBe('2');

    await selectFooterCalculation(host, 'elapsed', 'percentEmpty');
    await closePopover();
    expect(
      host.querySelector('[data-footer-column-id="elapsed"] .db-footer-value')?.textContent,
    ).toBe('33.3%');

    await selectFooterCalculation(host, 'elapsed', 'sum');
    await closePopover();
    expect(
      host.querySelector('[data-footer-column-id="elapsed"] .db-footer-value')?.textContent,
    ).toBe(formatDuration(10_800, 'seconds'));
  });

  it('does not clear a selected range when Delete is pressed on New and supports app Undo', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    setUi({ toasts: [] });
    const session = await openSession(createVault());
    const host = mountDatabase('db-items');
    await flushTicks();
    const before = rowsOf(session.getState(), 'db-items').map((row) => ({ id: row.id, properties: row.properties }));
    const first = host.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-alpha"][data-col-id="amount"]',
    )!;
    const last = host.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-delta"][data-col-id="done"]',
    )!;
    await act(async () => {
      first.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      last.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, shiftKey: true }));
    });
    await flushTicks(1);
    expect(host.querySelectorAll('tbody td[data-cell-selected="true"]')).toHaveLength(12);

    const newButton = host.querySelector<HTMLButtonElement>('tr[data-footer-new-row] button.db-new-row')!;
    await act(async () => newButton.focus());
    const deleteEvent = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true });
    await act(async () => newButton.dispatchEvent(deleteEvent));
    expect(deleteEvent.defaultPrevented).toBe(false);
    expect(rowsOf(session.getState(), 'db-items').map((row) => ({ id: row.id, properties: row.properties }))).toEqual(
      before,
    );

    await act(async () => newButton.click());
    await flushTicks();
    expect(rowsOf(session.getState(), 'db-items')).toHaveLength(before.length + 1);
    const undo = getUi().toasts.at(-1)?.action;
    expect(undo?.label).toBe('Undo');
    await act(async () => undo?.run());
    await flushTicks();
    expect(rowsOf(session.getState(), 'db-items').map((row) => ({ id: row.id, properties: row.properties }))).toEqual(
      before,
    );
  });
});
