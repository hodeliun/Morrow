// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { decodePolarisDadosViewMarker, encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

function OriginHarness({ dbId, editable }: { dbId: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable }) : null;
}

let seq = 0;
const newId = () => `e003-g60-370-${++seq}`;
const cleanups: Array<() => void> = [];

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 40; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextAreaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function createSampleVault(lv1Override?: Partial<PolarisDadosViewData>) {
  const dbId = 'db-roadmap';
  const hostId = 'note-overview';
  const longText =
    'Detailed engineering specification with multiple constraints and cross-team dependencies across modules.\nSecond line for expansion.';
  const rowIds = {
    alpha: 'row-alpha',
    beta: 'row-beta',
  };

  const lv1: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-1',
    sourceDatabaseId: dbId,
    title: 'Primary Linked View',
    columnOrder: ['notes', 'score', 'done', 'stage', 'due'],
    filter: null,
    ...lv1Override,
  };
  const lv2: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-2',
    sourceDatabaseId: dbId,
    title: 'Secondary Linked View',
    columnOrder: ['notes', 'score', 'done', 'stage', 'due'],
    filter: null,
  };

  const dbMarkdown = `---
kind: database
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: score
      name: Score
      type: number
    - id: done
      name: Done
      type: checkbox
    - id: stage
      name: Stage
      type: select
      options:
        - id: opt-todo
          name: To do
          color: gray
        - id: opt-doing
          name: Doing
          color: blue
    - id: due
      name: Due
      type: date
  views:
    - id: tbl-1
      name: Table A
      type: table
      widths:
        title: 220
        notes: 200
        score: 140
      columns: [title, notes, score, done, stage, due]
    - id: tbl-2
      name: Table B
      type: table
      columns: [title, notes, score, done, stage, due]
---
# Roadmap
`;

  const registry = {
    version: 1 as const,
    pages: {
      'Roadmap.md': { id: dbId, created: 1, order: 1 },
      'Roadmap/Alpha.md': { id: rowIds.alpha, parent: dbId, created: 2, order: 1 },
      'Roadmap/Beta.md': { id: rowIds.beta, parent: dbId, created: 3, order: 2 },
      'Overview.md': { id: hostId, created: 4, order: 2 },
    },
  };

  const overviewMarkdown = lv1Override
    ? `# Overview\n\n${encodePolarisDadosViewMarker(lv1)}\n`
    : `# Overview\n\n${encodePolarisDadosViewMarker(lv1)}\n\n${encodePolarisDadosViewMarker(lv2)}\n`;

  const vault = new MemoryVault({
    'Roadmap.md': dbMarkdown,
    'Roadmap/Alpha.md': `---\nNotes: ${JSON.stringify(longText)}\nScore: 42\nDone: false\nStage: Doing\nDue: 2026-08-10\n---\nAlpha item with a very long title for expansion testing\n`,
    'Roadmap/Beta.md':
      '---\nNotes: Short note\nScore: 15\nDone: true\nStage: To do\nDue: 2026-09-01\n---\nBeta\n',
    'Overview.md': overviewMarkdown,
    '.morrow/workspace.json': JSON.stringify(registry, null, 2),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return { vault, dbId, hostId, rowIds, longText };
}

async function openSession(vault: MemoryVault) {
  const repo = new VaultRepository(vault, newId);
  const opened = await WorkspaceSession.open(repo, { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  cleanups.push(() => {
    void session.close();
  });
  return { repo, session };
}

function mountEditor(session: WorkspaceSession, pageId: string, editable = true) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      createElement(PageEditor, {
        pageId,
        doc: session.getState().docs[pageId]!,
        editable,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }),
    );
  });
  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });
  return host;
}

function mountOrigin(dbId: string, editable = true) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(OriginHarness, { dbId, editable }));
  });
  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });
  return host;
}

afterEach(async () => {
  await flushTicks(2);
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
});

describe('frozen columns (1-4), row height, expansion, focus, and zoom layout (#370 · PAR-008)', () => {
  it('supports native 1-4 frozen columns, z-index layering, rowHeight, and row expansion on origin DatabaseView with per-view isolation and persistence', async () => {
    const { vault, dbId, rowIds } = createSampleVault();
    const { session } = await openSession(vault);
    const originHost = mountOrigin(dbId, true);

    const originTable = await waitForSelector<HTMLTableElement>(originHost, 'table.db-table');
    expect(originTable.dataset.frozenColumns).toBe('0');
    expect(originTable.dataset.rowHeight).toBe('normal');

    // Open Options -> Layout in origin Table A (tbl-1)
    const optionsBtn = await waitForSelector<HTMLButtonElement>(originHost, 'button.db-options-button');
    await act(async () => {
      optionsBtn.click();
    });
    const layoutMenuBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.db-options-item')].find(
      (btn) => btn.textContent?.includes('Layout'),
    )!;
    await act(async () => {
      layoutMenuBtn.click();
    });

    const frozenSelect = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="db-frozen-columns"]',
    );
    const rowHeightSelect = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="db-row-height"]',
    );
    await act(async () => {
      setSelectValue(frozenSelect, '3');
      setSelectValue(rowHeightSelect, 'tall');
    });
    await flushTicks(4);

    expect(originTable.dataset.frozenColumns).toBe('3');
    expect(originTable.dataset.rowHeight).toBe('tall');
    expect(originTable.classList.contains('is-row-tall')).toBe(true);

    // Check sticky offsets & distinct header vs cell z-index by semantic column id.
    // The 24px reorder gutter precedes the 34px selection column and the frozen data columns.
    const reorderHeader = originTable.querySelector<HTMLTableCellElement>('thead th.db-col-reorder')!;
    const selectHeader = originTable.querySelector<HTMLTableCellElement>('thead th.db-col-select')!;
    const headerFor = (id: string) => originTable.querySelector<HTMLTableCellElement>(`thead th[data-col-id="${id}"]`)!;
    expect(reorderHeader.classList.contains('is-frozen')).toBe(true);
    expect(reorderHeader.style.position).toBe('sticky');
    expect(reorderHeader.style.left).toBe('0px');
    expect(reorderHeader.style.zIndex).toBe('3');
    expect(selectHeader.classList.contains('is-frozen')).toBe(true);
    expect(selectHeader.style.position).toBe('sticky');
    expect(selectHeader.style.left).toBe('24px');
    expect(selectHeader.style.zIndex).toBe('3');

    const titleHeader = headerFor('title');
    const notesHeader = headerFor('notes');
    const scoreHeader = headerFor('score');
    expect(titleHeader.classList.contains('is-frozen')).toBe(true);
    expect(titleHeader.style.left).toBe('58px');
    expect(titleHeader.style.zIndex).toBe('3');
    expect(notesHeader.classList.contains('is-frozen')).toBe(true);
    expect(notesHeader.style.left).toBe('278px');
    expect(notesHeader.style.zIndex).toBe('3');
    expect(scoreHeader.classList.contains('is-frozen')).toBe(true);
    expect(scoreHeader.classList.contains('is-frozen-last')).toBe(true);
    expect(scoreHeader.style.left).toBe('478px');
    expect(scoreHeader.style.zIndex).toBe('3');
    expect(headerFor('done').classList.contains('is-frozen')).toBe(false);
    expect(headerFor('done').style.position).not.toBe('sticky');

    const firstBodyRow = originTable.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const reorderCell = firstBodyRow.querySelector<HTMLTableCellElement>('td.db-col-reorder')!;
    const selectCell = firstBodyRow.querySelector<HTMLTableCellElement>('td.db-col-select')!;
    const bodyCellFor = (id: string) => firstBodyRow.querySelector<HTMLTableCellElement>(`td[data-col-id="${id}"]`)!;
    expect(reorderCell.classList.contains('is-frozen')).toBe(true);
    expect(reorderCell.style.left).toBe('0px');
    expect(reorderCell.style.zIndex).toBe('2');
    expect(selectCell.classList.contains('is-frozen')).toBe(true);
    expect(selectCell.style.left).toBe('24px');
    expect(selectCell.style.zIndex).toBe('2');
    expect(bodyCellFor('title').classList.contains('is-frozen')).toBe(true);
    expect(bodyCellFor('title').style.left).toBe('58px');
    expect(bodyCellFor('title').style.zIndex).toBe('2');
    expect(bodyCellFor('notes').style.left).toBe('278px');
    expect(bodyCellFor('score').classList.contains('is-frozen-last')).toBe(true);
    expect(bodyCellFor('score').style.left).toBe('478px');
    expect(bodyCellFor('done').classList.contains('is-frozen')).toBe(false);

    const newRow = originTable.querySelector<HTMLTableRowElement>('tr[data-footer-new-row]')!;
    const newReorderCell = newRow.querySelector<HTMLTableCellElement>('td.db-col-reorder')!;
    expect(newReorderCell.classList.contains('is-frozen')).toBe(true);
    expect(newReorderCell.style.left).toBe('0px');
    expect(newReorderCell.style.zIndex).toBe('2');
    // Close layout popover before interacting with table focus
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks(2);

    // Expand row via toggle button, keeping frozen cells aligned in the same row and revealing WrappedText textarea
    const expandBtn = firstBodyRow.querySelector<HTMLButtonElement>('button[data-action="db-row-expand"]')!;
    await act(async () => {
      expandBtn.focus();
      expandBtn.click();
    });
    expect(firstBodyRow.dataset.expanded).toBe('true');
    expect(firstBodyRow.classList.contains('is-row-expanded')).toBe(true);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');
    expect(firstBodyRow.querySelector('textarea.prop-wrap')).not.toBeNull();
    expect(firstBodyRow.querySelectorAll('td.is-frozen')).toHaveLength(5);

    // Keyboard Shift+Enter toggles row expansion back off while keeping focus inside the row
    const titleInput = firstBodyRow.querySelector<HTMLInputElement>('input.db-title-input')!;
    await act(async () => {
      titleInput.focus();
      titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    expect(firstBodyRow.dataset.expanded).toBeUndefined();
    expect(document.activeElement).toBe(titleInput);

    // Switch to Table B (tbl-2): must remain completely isolated (frozen=0, rowHeight='normal')
    const tabB = [...originHost.querySelectorAll<HTMLButtonElement>('.db-tab')].find(
      (btn) => btn.textContent?.includes('Table B'),
    )!;
    await act(async () => {
      tabB.click();
    });
    await flushTicks(2);
    const tableB = originHost.querySelector<HTMLTableElement>('table.db-table')!;
    expect(tableB.dataset.frozenColumns).toBe('0');
    expect(tableB.dataset.rowHeight).toBe('normal');

    // Switch back to Table A and persist via flush + reopen
    const tabA = [...originHost.querySelectorAll<HTMLButtonElement>('.db-tab')].find(
      (btn) => btn.textContent?.includes('Table A'),
    )!;
    await act(async () => {
      tabA.click();
    });
    await expect(session.flush()).resolves.toBe(true);
    while (cleanups.length > 0) cleanups.pop()?.();

    const reopened = await openSession(vault);
    const persistedViewA = reopened.session.getState().pages[dbId]?.database?.views.find((v) => v.id === 'tbl-1');
    const persistedViewB = reopened.session.getState().pages[dbId]?.database?.views.find((v) => v.id === 'tbl-2');
    expect(persistedViewA?.frozen).toBe(3);
    expect(persistedViewA?.rowHeight).toBe('tall');
    expect(persistedViewB?.frozen).toBeUndefined();
    expect(persistedViewB?.rowHeight).toBeUndefined();

    const reopenedOrigin = mountOrigin(dbId, true);
    const reopenedTable = await waitForSelector<HTMLTableElement>(reopenedOrigin, 'table.db-table');
    expect(reopenedTable.dataset.frozenColumns).toBe('3');
    expect(reopenedTable.dataset.rowHeight).toBe('tall');
  });

  it('persists 1-4 frozen columns and rowHeight on LV1 with sticky offsets, cell/row expansion, keyboard focus preservation, and full isolation from LV2 and origin', async () => {
    const { vault, dbId, hostId, rowIds } = createSampleVault();
    const { session } = await openSession(vault);
    const originHost = mountOrigin(dbId, true);
    const editorHost = mountEditor(session, hostId, true);

    await waitForSelector<HTMLElement>(editorHost, '.polaris-dados-linked-provider-root');
    const lvRoots = editorHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    const lv1Root = lvRoots[0]!;
    const lv2Root = lvRoots[1]!;

    // Reorder 'notes' right via Alt+ArrowRight in LV1 so effective order changes: row-title -> score -> notes -> done -> ...
    const notesHeader = await waitForSelector<HTMLButtonElement>(
      lv1Root,
      'button[data-action="col-header-menu"][data-column-key="notes"]',
    );
    await act(async () => {
      notesHeader.focus();
      notesHeader.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
      );
    });
    await flushTicks(4);

    // Resize row-title column by +40px (260 -> 300) using keyboard ArrowRight on separator
    const titleResizer = await waitForSelector<HTMLElement>(
      lv1Root,
      '[data-action="col-resize"][data-column-key="row-title"]',
    );
    await act(async () => {
      titleResizer.focus();
      titleResizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
    });
    await flushTicks(4);

    // Open LV1 Options and configure frozenColumns = 3 and rowHeight = 'compact'
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const frozenSelect = await waitForSelector<HTMLSelectElement>(
      lv1Root,
      'select[data-action="view-frozen-columns"]',
    );
    await act(async () => {
      setSelectValue(frozenSelect, '3');
    });
    await flushTicks(4);
    await act(async () => {
      setSelectValue(lv1Root.querySelector<HTMLSelectElement>('select[data-action="view-row-height"]')!, 'compact');
    });
    await flushTicks(4);

    // Close Options
    await act(async () => {
      lv1Root.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await flushTicks(3);

    const lv1Table = lv1Root.querySelector<HTMLTableElement>('table.polaris-dados-grid')!;
    expect(lv1Table.dataset.frozenColumns).toBe('3');
    expect(lv1Table.dataset.rowHeight).toBe('compact');
    expect(lv1Table.classList.contains('is-row-compact')).toBe(true);

    // Verify first 3 columns in EFFECTIVE order (row-title=300px, score=180px, notes=180px)
    const lv1Headers = [...lv1Table.querySelectorAll<HTMLTableCellElement>('thead th')];
    expect(lv1Headers.map((h) => h.dataset.colId)).toEqual(['row-title', 'score', 'notes', 'done', 'stage', 'due']);
    expect(lv1Headers[0]!.classList.contains('is-frozen')).toBe(true);
    expect(lv1Headers[0]!.style.position).toBe('sticky');
    expect(lv1Headers[0]!.style.left).toBe('0px');
    expect(lv1Headers[0]!.style.zIndex).toBe('3');

    expect(lv1Headers[1]!.classList.contains('is-frozen')).toBe(true);
    expect(lv1Headers[1]!.style.left).toBe('300px');
    expect(lv1Headers[1]!.style.zIndex).toBe('3');

    expect(lv1Headers[2]!.classList.contains('is-frozen')).toBe(true);
    expect(lv1Headers[2]!.classList.contains('is-frozen-last')).toBe(true);
    expect(lv1Headers[2]!.style.left).toBe('480px');
    expect(lv1Headers[2]!.style.zIndex).toBe('3');

    expect(lv1Headers[3]!.classList.contains('is-frozen')).toBe(false);
    expect(lv1Headers[3]!.style.position).toBe('relative');

    // Simulate horizontal scroll inside wrapper
    const gridWrap = lv1Root.querySelector<HTMLElement>('.polaris-dados-grid-wrap')!;
    gridWrap.scrollLeft = 240;
    gridWrap.dispatchEvent(new Event('scroll'));

    const alphaRow = lv1Table.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const alphaCells = [...alphaRow.querySelectorAll<HTMLTableCellElement>('td')];
    expect(alphaCells[0]!.classList.contains('is-frozen')).toBe(true);
    expect(alphaCells[0]!.style.position).toBe('sticky');
    expect(alphaCells[0]!.style.left).toBe('0px');
    expect(alphaCells[0]!.style.zIndex).toBe('2');
    expect(alphaCells[1]!.style.left).toBe('300px');
    expect(alphaCells[2]!.style.left).toBe('480px');
    expect(alphaCells[2]!.classList.contains('is-frozen-last')).toBe(true);
    expect(alphaCells[3]!.classList.contains('is-frozen')).toBe(false);

    // Cell expansion via click on long Notes cell preserves focus on the expand button and keeps frozen columns aligned
    const notesCell = alphaCells[2]!;
    const notesExpandBtn = notesCell.querySelector<HTMLButtonElement>('button[data-action="toggle-expand"]')!;
    const expectedExpandFocusKey = notesExpandBtn.getAttribute('data-focus-key');
    await act(async () => {
      notesExpandBtn.focus();
      notesExpandBtn.click();
    });
    const expandedRow = lv1Root.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const expandedNotesCell = expandedRow.querySelectorAll<HTMLTableCellElement>('td')[2]!;
    const expandedFrozenTitle = expandedRow.querySelectorAll<HTMLTableCellElement>('td')[0]!;
    expect(expandedRow.dataset.expanded).toBe('true');
    expect(expandedRow.classList.contains('is-row-expanded')).toBe(true);
    expect(expandedNotesCell.dataset.cellExpanded).toBe('true');
    expect(expandedNotesCell.style.whiteSpace).toBe('normal');
    expect(expandedNotesCell.style.overflow).toBe('visible');
    expect(expandedFrozenTitle.style.verticalAlign).toBe('top');
    expect(expandedFrozenTitle.style.position).toBe('sticky');
    expect(document.activeElement?.getAttribute('data-focus-key')).toBe(expectedExpandFocusKey);

    // Arrow key navigation moves cleanly from expand button to adjacent cell
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect((document.activeElement as HTMLElement).closest('td')?.dataset.colId).toBe('done');

    // Keyboard Shift+Enter expands/collapses a cell while keeping focus on its edit button
    const scoreEditBtn = expandedRow
      .querySelectorAll<HTMLTableCellElement>('td')[1]!
      .querySelector<HTMLButtonElement>('button[data-action="edit"]')!;
    const scoreFocusKey = scoreEditBtn.getAttribute('data-focus-key');
    await act(async () => {
      scoreEditBtn.focus();
      scoreEditBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    const scoreCellAfter = lv1Root
      .querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!
      .querySelectorAll<HTMLTableCellElement>('td')[1]!;
    expect(scoreCellAfter.dataset.cellExpanded).toBe('true');
    expect(document.activeElement?.getAttribute('data-focus-key')).toBe(scoreFocusKey);

    // LV2 and origin remain untouched!
    const lv2Table = lv2Root.querySelector<HTMLTableElement>('table.polaris-dados-grid')!;
    expect(lv2Table.dataset.frozenColumns).toBe('0');
    expect(lv2Table.dataset.rowHeight).toBe('normal');
    expect(lv2Table.querySelectorAll('.is-frozen')).toHaveLength(0);

    const originTable = originHost.querySelector<HTMLTableElement>('table.db-table')!;
    expect(originTable.dataset.frozenColumns).toBe('0');
    expect(originTable.dataset.rowHeight).toBe('normal');

    // Flush, close, and reopen vault -> LV1 persists frozenColumns=3 and rowHeight='compact'
    await expect(session.flush()).resolves.toBe(true);
    const savedOverview = vault.text('Overview.md')!;
    const markers = savedOverview.match(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g) ?? [];
    expect(markers).toHaveLength(2);
    const decodedLv1 = decodePolarisDadosViewMarker(markers[0]!)!;
    const decodedLv2 = decodePolarisDadosViewMarker(markers[1]!)!;
    expect(decodedLv1.frozenColumns).toBe(3);
    expect(decodedLv1.rowHeight).toBe('compact');
    expect(decodedLv2.frozenColumns).toBeUndefined();
    expect(decodedLv2.rowHeight).toBeUndefined();

    while (cleanups.length > 0) cleanups.pop()?.();
    const reopened = await openSession(vault);
    const reopenedEditor = mountEditor(reopened.session, hostId, true);
    const reopenedLv1 = await waitForSelector<HTMLElement>(reopenedEditor, '.polaris-dados-linked-provider-root');
    const reopenedLv1Table = await waitForSelector<HTMLTableElement>(reopenedLv1, 'table.polaris-dados-grid');
    expect(reopenedLv1Table.dataset.frozenColumns).toBe('3');
    expect(reopenedLv1Table.dataset.rowHeight).toBe('compact');
    const reopenedHeaders = [...reopenedLv1Table.querySelectorAll<HTMLTableCellElement>('thead th')];
    expect(reopenedHeaders[0]!.style.left).toBe('0px');
    expect(reopenedHeaders[1]!.style.left).toBe('300px');
    expect(reopenedHeaders[2]!.style.left).toBe('480px');

    // Live pointer resize on frozen column 0 updates subsequent frozen column left offsets immediately
    const liveResizer = reopenedLv1Table.querySelector<HTMLElement>(
      '[data-action="col-resize"][data-column-key="row-title"]',
    )!;
    await act(async () => {
      liveResizer.dispatchEvent(new PointerEvent('pointerdown', { clientX: 300, bubbles: true }));
      document.dispatchEvent(new PointerEvent('pointermove', { clientX: 350, bubbles: true }));
    });
    expect(reopenedHeaders[1]!.style.left).toBe('350px');
    expect(reopenedHeaders[2]!.style.left).toBe('530px');
    await act(async () => {
      document.dispatchEvent(new PointerEvent('pointerup', { clientX: 350, bubbles: true }));
    });
    await flushTicks(4);

    // Cycle frozenColumns = 1 and 2 as well before resetting to 0
    await act(async () => {
      reopenedLv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    for (const count of [1, 2] as const) {
      await act(async () => {
        setSelectValue(
          await waitForSelector<HTMLSelectElement>(reopenedLv1, 'select[data-action="view-frozen-columns"]'),
          String(count),
        );
      });
      await flushTicks(4);
      const t = reopenedLv1.querySelector<HTMLTableElement>('table.polaris-dados-grid')!;
      expect(t.dataset.frozenColumns).toBe(String(count));
      expect(t.querySelectorAll('thead th.is-frozen')).toHaveLength(count);
    }

    // Resetting back to 0 and 'normal' omits both fields from canonical marker
    await act(async () => {
      setSelectValue(
        await waitForSelector<HTMLSelectElement>(reopenedLv1, 'select[data-action="view-frozen-columns"]'),
        '0',
      );
    });
    await flushTicks(4);
    await act(async () => {
      setSelectValue(
        await waitForSelector<HTMLSelectElement>(reopenedLv1, 'select[data-action="view-row-height"]'),
        'normal',
      );
    });
    await flushTicks(4);
    await expect(reopened.session.flush()).resolves.toBe(true);
    const resetMarkers = vault.text('Overview.md')!.match(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g) ?? [];
    const resetDecodedLv1 = decodePolarisDadosViewMarker(resetMarkers[0]!)!;
    expect(resetDecodedLv1.frozenColumns).toBeUndefined();
    expect(resetDecodedLv1.rowHeight).toBeUndefined();
  });

  it('translates controls in pt/en/es, enforces readonly mode while allowing local cell expansion, and keeps narrow 125%-zoom layout intact', async () => {
    const { vault, dbId, hostId, rowIds } = createSampleVault({
      title: 'Zoom & Locale View',
      frozenColumns: 4,
      rowHeight: 'tall',
    });

    const { session } = await openSession(vault);

    // Check pt/en/es translations
    for (const [locale, frozenLabel, heightLabel, tallLabel] of [
      ['pt', 'Colunas congeladas', 'Altura da linha', 'Alta'],
      ['en', 'Frozen columns', 'Row height', 'Tall'],
      ['es', 'Columnas congeladas', 'Altura de fila', 'Alta'],
    ] as const) {
      setPreferences({ locale, readingMode: false });
      const host = mountEditor(session, hostId, true);
      const lv1 = await waitForSelector<HTMLElement>(host, '.polaris-dados-linked-provider-root');
      await act(async () => {
        lv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
      expect(lv1.textContent).toContain(frozenLabel);
      expect(lv1.textContent).toContain(heightLabel);
      expect(lv1.textContent).toContain(tallLabel);
      while (cleanups.length > 1) cleanups.pop()?.();
    }

    // Readonly mode: locks frozenColumns and rowHeight selects, while local cell expansion still works without saving
    setPreferences({ locale: 'en', readingMode: true });
    const readonlyHost = mountEditor(session, hostId, false);
    const readonlyOrigin = mountOrigin(dbId, false);

    // Simulate narrow 125% zoom viewport (effective width ~720px)
    Object.defineProperty(window, 'innerWidth', { value: 720, configurable: true });
    window.dispatchEvent(new Event('resize'));
    readonlyHost.style.width = '640px';
    readonlyHost.style.maxWidth = '100%';

    const roLv1 = await waitForSelector<HTMLElement>(readonlyHost, '.polaris-dados-linked-provider-root');
    const roTable = await waitForSelector<HTMLTableElement>(roLv1, 'table.polaris-dados-grid');
    expect(roTable.dataset.frozenColumns).toBe('4');
    expect(roTable.dataset.rowHeight).toBe('tall');
    // 4 frozen columns have increasing sticky left offsets even in narrow viewport & readonly (no checkbox column)
    const roHeaders = [...roTable.querySelectorAll<HTMLTableCellElement>('thead th')];
    expect(roHeaders.filter((h) => h.classList.contains('is-frozen'))).toHaveLength(4);
    expect(roHeaders[0]!.style.left).toBe('0px');
    expect(roHeaders[1]!.style.left).toBe('260px');
    expect(roHeaders[2]!.style.left).toBe('440px');
    expect(roHeaders[3]!.style.left).toBe('620px');
    expect(roHeaders[3]!.classList.contains('is-frozen-last')).toBe(true);
    expect(roLv1.querySelector('.polaris-dados-grid-wrap')).not.toBeNull();
    expect(roLv1.querySelector('.polaris-dados-view-toolbar')).not.toBeNull();

    await act(async () => {
      roLv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    expect(
      (await waitForSelector<HTMLSelectElement>(roLv1, 'select[data-action="view-frozen-columns"]')).disabled,
    ).toBe(true);
    expect(
      (await waitForSelector<HTMLSelectElement>(roLv1, 'select[data-action="view-row-height"]')).disabled,
    ).toBe(true);

    // Local expand toggle still works in readonly mode
    const roRow = roTable.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const roExpandBtn = roRow.querySelector<HTMLButtonElement>('button[data-action="toggle-expand"]')!;
    const overviewBefore = vault.text('Overview.md');
    await act(async () => {
      roExpandBtn.click();
    });
    expect(
      roLv1.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)?.dataset.expanded,
    ).toBe('true');
    expect(session.saveStatus.state).toBe('saved');
    expect(vault.text('Overview.md')).toBe(overviewBefore);

    // Origin in readonly mode disables Options -> Layout mutation controls
    const roOriginTable = await waitForSelector<HTMLTableElement>(readonlyOrigin, 'table.db-table');
    expect(roOriginTable.querySelector('.db-col-select')).toBeNull();
  });

  it('preserves uncommitted DraftInput draft and focus on Shift+Enter in non-wrapped text cells in native TableView (regression #370 Bug 1)', async () => {
    const { vault, dbId, rowIds } = createSampleVault();
    await openSession(vault);
    const originHost = mountOrigin(dbId, true);

    const originTable = await waitForSelector<HTMLTableElement>(originHost, 'table.db-table');
    const row = originTable.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const textCell = row.querySelector<HTMLTableCellElement>('td[data-prop-type="text"]')!;
    const draftInput = textCell.querySelector<HTMLInputElement>('input.prop-input')!;

    await act(async () => {
      draftInput.focus();
      setInputValue(draftInput, 'Unsaved draft text');
    });
    expect(document.activeElement).toBe(draftInput);
    expect(draftInput.value).toBe('Unsaved draft text');

    await act(async () => {
      draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    await flushTicks(2);

    const updatedRow = originTable.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const updatedCell = updatedRow.querySelector<HTMLTableCellElement>('td[data-prop-type="text"]')!;
    const activeInput = updatedCell.querySelector<HTMLInputElement>('input.prop-input');
    expect(updatedRow.dataset.expanded).toBeUndefined();
    expect(updatedCell.querySelector('textarea.prop-wrap')).toBeNull();
    expect(activeInput).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(activeInput);
    expect(activeInput!.value).toBe('Unsaved draft text');
  });

  it('restores focus to the cell or edit button when collapsing a shortened (< 24 chars) cell whose toggle-expand button disappears (regression #370 Bug 2)', async () => {
    const { vault, hostId, rowIds } = createSampleVault();
    const { session } = await openSession(vault);
    const editorHost = mountEditor(session, hostId, true);

    await waitForSelector<HTMLElement>(editorHost, '.polaris-dados-linked-provider-root');
    const lv1Root = editorHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    const table = await waitForSelector<HTMLTableElement>(lv1Root, 'table.polaris-dados-grid');

    // Expand the long Notes cell first
    const alphaRow = table.querySelector<HTMLTableRowElement>(`tbody tr[data-row-id="${rowIds.alpha}"]`)!;
    const notesCell = alphaRow.querySelector<HTMLTableCellElement>('td[data-col-id="notes"]')!;
    const expandBtn = notesCell.querySelector<HTMLButtonElement>('button[data-action="toggle-expand"]')!;
    await act(async () => {
      expandBtn.focus();
      expandBtn.click();
    });
    await flushTicks(2);
    expect(
      lv1Root.querySelector<HTMLTableCellElement>(`tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"]`)
        ?.dataset.cellExpanded,
    ).toBe('true');

    // Shorten the Notes cell text to < 24 chars while keeping it expanded
    const editBtn = lv1Root.querySelector<HTMLButtonElement>(
      `tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"] button[data-action="edit"]`,
    )!;
    await act(async () => {
      editBtn.click();
    });
    const textarea = await waitForSelector<HTMLTextAreaElement>(
      lv1Root,
      `tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"] textarea[data-field="notes"]`,
    );
    await act(async () => {
      setTextAreaValue(textarea, 'Short text');
    });
    const saveBtn = lv1Root.querySelector<HTMLButtonElement>(
      `tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"] button[data-action="save"]`,
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flushTicks(6);

    // Focus toggle-expand button (still present because cell is expanded) and press Shift+Enter to collapse
    const expandedCell = lv1Root.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"]`,
    )!;
    const expandBtnAfterEdit = expandedCell.querySelector<HTMLButtonElement>('button[data-action="toggle-expand"]')!;
    await act(async () => {
      expandBtnAfterEdit.focus();
      expandBtnAfterEdit.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
    });
    await flushTicks(4);

    const collapsedCell = lv1Root.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowIds.alpha}"] td[data-col-id="notes"]`,
    )!;
    expect(collapsedCell.dataset.cellExpanded).toBeUndefined();
    expect(collapsedCell.querySelector('button[data-action="toggle-expand"]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    const cellEditButton = collapsedCell.querySelector<HTMLButtonElement>('button[data-action="edit"]');
    expect(
      document.activeElement === collapsedCell || (cellEditButton !== null && document.activeElement === cellEditButton),
    ).toBe(true);
  });
});
