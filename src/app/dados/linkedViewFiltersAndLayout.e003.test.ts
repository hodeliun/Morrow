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
const newId = () => `e003-g59-367-${++seq}`;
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function createSampleVault() {
  const dbId = 'db-projects';
  const hostId = 'note-hub';
  const rowIds = {
    alpha: 'row-alpha',
    beta: 'row-beta',
    gamma: 'row-gamma',
    delta: 'row-delta',
  };

  const lv1: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-1',
    sourceDatabaseId: dbId,
    title: 'Primary Linked View',
    columnOrder: ['notes', 'score', 'done', 'stage', 'labels', 'due'],
    filter: null,
  };
  const lv2: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-2',
    sourceDatabaseId: dbId,
    title: 'Secondary Linked View',
    columnOrder: ['notes', 'score', 'done', 'stage', 'labels', 'due'],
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
        - id: opt-done
          name: Done
          color: green
    - id: labels
      name: Labels
      type: multiSelect
      options:
        - id: lbl-urgent
          name: Urgent
          color: red
        - id: lbl-ui
          name: UI
          color: purple
    - id: due
      name: Due
      type: date
  views:
    - id: tbl
      name: Table
      type: table
      columns: [notes, score, done, stage, labels, due]
---
# Projects
`;

  const vault = new MemoryVault({
    'Projects.md': dbMarkdown,
    'Projects/Alpha.md':
      '---\nNotes: Urgent launch task\nScore: 25\nDone: false\nStage: Doing\nLabels: [Urgent, UI]\nDue: 2026-05-10\n---\nAlpha\n',
    'Projects/Beta.md':
      '---\nNotes: Routine sync\nScore: 5\nDone: true\nStage: Done\nLabels: [UI]\nDue: 2026-04-20\n---\nBeta\n',
    'Projects/Gamma.md':
      '---\nNotes: Backlog item\nScore: 30\nDone: false\nStage: To do\nDue: 2026-07-15\n---\nGamma\n',
    'Projects/Delta.md':
      '---\nNotes: ""\nDone: false\nStage: Doing\nDue: 2026-06-05\n---\nDelta\n',
    'Hub.md': `# Hub

![[Projects#Table]]

${encodePolarisDadosViewMarker(lv1)}

${encodePolarisDadosViewMarker(lv2)}
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Projects.md': { id: dbId, created: 1, order: 0 },
        'Projects/Alpha.md': { id: rowIds.alpha, parent: dbId, created: 2, order: 0 },
        'Projects/Beta.md': { id: rowIds.beta, parent: dbId, created: 3, order: 1 },
        'Projects/Gamma.md': { id: rowIds.gamma, parent: dbId, created: 4, order: 2 },
        'Projects/Delta.md': { id: rowIds.delta, parent: dbId, created: 5, order: 3 },
        'Hub.md': { id: hostId, created: 6, order: 1 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return { vault, dbId, hostId, dbMarkdown, rowIds };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('per-view saved AND/OR filter groups, quick filter separation, and column layout (#367 · PAR-006 / PAR-007)', () => {
  it('configures typed AND/OR saved filter groups, clears quick filter without deleting saved filters, and persists across reopen', async () => {
    const { vault, dbId, hostId, dbMarkdown } = createSampleVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(OriginHarness, { dbId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });

    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');
    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    expect(lvRoots).toHaveLength(2);
    const lv1 = lvRoots[0]!;
    const lv2 = lvRoots[1]!;

    // 1) Open LV1 Options -> build (Stage = Doing AND Score >= 20) OR (Done is_true AND Due before 2026-05-01)
    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const addGroupBtn = await waitForSelector<HTMLButtonElement>(
      lv1,
      'button[data-action="view-filter-add-group"]',
    );
    await act(async () => {
      addGroupBtn.click();
    });

    // Group 1: Stage = opt-doing AND Score >= 20
    const g1 = lv1.querySelector<HTMLElement>('[data-filter-group-id]')!;
    const g1Id = g1.dataset.filterGroupId!;
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-property"][data-group-id="${g1Id}"][data-rule-index="0"]`,
        )!,
        'stage',
      );
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-op"][data-group-id="${g1Id}"][data-rule-index="0"]`,
        )!,
        'eq',
      );
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-value"][data-group-id="${g1Id}"][data-rule-index="0"]`,
        )!,
        'opt-doing',
      );
      lv1
        .querySelector<HTMLButtonElement>(
          `button[data-action="view-filter-add-rule"][data-group-id="${g1Id}"]`,
        )!
        .click();
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-property"][data-group-id="${g1Id}"][data-rule-index="1"]`,
        )!,
        'score',
      );
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-op"][data-group-id="${g1Id}"][data-rule-index="1"]`,
        )!,
        'gte',
      );
      setInputValue(
        lv1.querySelector<HTMLInputElement>(
          `input[data-action="view-filter-rule-value"][data-group-id="${g1Id}"][data-rule-index="1"]`,
        )!,
        '20',
      );
    });

    // Add Group 2 and switch root combinator to OR: Done is_true AND Due before 2026-05-01
    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="view-filter-add-group"]')!.click();
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>('select[data-action="view-filter-root-combinator"]')!,
        'or',
      );
    });
    const groups = lv1.querySelectorAll<HTMLElement>('[data-filter-group-id]');
    expect(groups).toHaveLength(2);
    const g2Id = groups[1]!.dataset.filterGroupId!;
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-property"][data-group-id="${g2Id}"][data-rule-index="0"]`,
        )!,
        'done',
      );
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-op"][data-group-id="${g2Id}"][data-rule-index="0"]`,
        )!,
        'is_true',
      );
      lv1
        .querySelector<HTMLButtonElement>(
          `button[data-action="view-filter-add-rule"][data-group-id="${g2Id}"]`,
        )!
        .click();
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-property"][data-group-id="${g2Id}"][data-rule-index="1"]`,
        )!,
        'due',
      );
    });
    await act(async () => {
      setSelectValue(
        lv1.querySelector<HTMLSelectElement>(
          `select[data-action="view-filter-rule-op"][data-group-id="${g2Id}"][data-rule-index="1"]`,
        )!,
        'before',
      );
      setInputValue(
        lv1.querySelector<HTMLInputElement>(
          `input[data-action="view-filter-rule-value"][data-group-id="${g2Id}"][data-rule-index="1"]`,
        )!,
        '2026-05-01',
      );
    });

    // Save filter groups
    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="view-save"]')!.click();
    });
    await flushTicks(5);

    // Alpha matches Group 1; Beta matches Group 2; Gamma and Delta are filtered out
    expect([...lv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id'))).toEqual([
      'row-alpha',
      'row-beta',
    ]);
    expect(lv1.querySelector('[data-view-saved-filter="true"]')?.textContent).toBe('Saved filters: 4');
    // LV2 and Origin remain completely unfiltered (all 4 rows)
    expect(lv2.querySelectorAll('tbody tr')).toHaveLength(4);
    expect(originHost.querySelectorAll('.db-table tbody tr')).toHaveLength(4);

    // 2) Apply transient quick filter ("Routine") -> narrows LV1 to Beta only
    const quickSearch = lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!;
    await act(async () => {
      setInputValue(quickSearch, 'Routine');
    });
    expect([...lv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id'))).toEqual([
      'row-beta',
    ]);
    expect(lv1.querySelector('[data-view-quick-filter="true"]')).not.toBeNull();
    expect(lv1.querySelector('[data-view-saved-filter="true"]')?.textContent).toBe('Saved filters: 4');

    // 3) Clear ONLY quick filter -> Alpha + Beta return, saved filter groups remain intact!
    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="view-clear-quick-filter"]')!.click();
    });
    await flushTicks(3);
    expect(lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!.value).toBe('');
    expect(lv1.querySelector('[data-view-quick-filter="true"]')).toBeNull();
    expect([...lv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id'))).toEqual([
      'row-alpha',
      'row-beta',
    ]);
    expect(lv1.querySelector('[data-view-saved-filter="true"]')?.textContent).toBe('Saved filters: 4');

    // 4) Flush, close, and reopen vault -> saved filterGroups persist and rehydrate identically
    expect(await session.flush()).toBe(true);
    expect(vault.text('Projects.md')).toBe(dbMarkdown);
    const savedHub = vault.text('Hub.md')!;
    const markers = [...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g)];
    expect(markers).toHaveLength(2);
    expect(decodePolarisDadosViewMarker(markers[0]![0])?.filterGroups).toMatchObject({
      combinator: 'or',
    });
    expect(decodePolarisDadosViewMarker(markers[1]![0])?.filterGroups).toBeUndefined();

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    setSession(reopened);
    cleanups.push(() => void reopened.close());

    const reopenedHost = document.createElement('div');
    document.body.append(reopenedHost);
    const reopenedRoot = createRoot(reopenedHost);
    cleanups.push(() => {
      act(() => reopenedRoot.unmount());
      reopenedHost.remove();
    });

    await act(async () => {
      reopenedRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: reopened.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(reopenedHost, '.polaris-dados-linked-provider-root');
    const reopenedLv1 = reopenedHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    const reopenedLv2 = reopenedHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;
    expect(
      [...reopenedLv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id')),
    ).toEqual(['row-alpha', 'row-beta']);
    expect(reopenedLv2.querySelectorAll('tbody tr')).toHaveLength(4);

    // 5) Clear saved filters explicitly -> all 4 rows reappear in LV1
    await act(async () => {
      reopenedLv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    await act(async () => {
      reopenedLv1
        .querySelector<HTMLButtonElement>('button[data-action="view-clear-saved-filters"]')!
        .click();
    });
    await flushTicks(4);
    expect(reopenedLv1.querySelectorAll('tbody tr')).toHaveLength(4);
  });

  it('persists per-view column order, width, hidden columns, alignment, and wrap via keyboard and mouse on LV1 only', async () => {
    const { vault, dbId, hostId, dbMarkdown } = createSampleVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(OriginHarness, { dbId, editable: true }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });

    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');
    const lvRoots = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root');
    const lv1 = lvRoots[0]!;
    const lv2 = lvRoots[1]!;

    // 1) Keyboard column reorder: Alt+ArrowRight on 'notes' swaps it past 'score'
    const notesHeaderBtn = lv1.querySelector<HTMLButtonElement>(
      'button[data-action="col-header-menu"][data-column-key="notes"]',
    )!;
    await act(async () => {
      notesHeaderBtn.focus();
      notesHeaderBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
      );
    });
    await flushTicks(4);
    expect(
      [...lv1.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'score', 'notes', 'done', 'stage', 'labels', 'due']);

    // 2) Mouse drag-and-drop reorder: drag 'due' onto 'score' (moves 'due' before 'score')
    const dueTh = lv1.querySelector<HTMLElement>('thead th[data-col-id="due"]')!;
    const scoreTh = lv1.querySelector<HTMLElement>('thead th[data-col-id="score"]')!;
    await act(async () => {
      dueTh.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
      scoreTh.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
      scoreTh.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    await flushTicks(4);
    expect(
      [...lv1.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'due', 'score', 'notes', 'done', 'stage', 'labels']);

    // 3) Mouse pointer drag resize on 'notes' resizer (+60px from 180 -> 240px)
    const notesResizer = lv1.querySelector<HTMLElement>(
      '[data-action="col-resize"][data-column-key="notes"]',
    )!;
    await act(async () => {
      notesResizer.dispatchEvent(
        new PointerEvent('pointerdown', { clientX: 100, bubbles: true, cancelable: true }),
      );
      document.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 160, bubbles: true, cancelable: true }),
      );
      document.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 160, bubbles: true, cancelable: true }),
      );
    });
    await flushTicks(4);
    expect(lv1.querySelector<HTMLElement>('colgroup col[data-column-key="notes"]')?.style.width).toBe(
      '240px',
    );

    // 4) Keyboard resize on 'score' resizer (ArrowRight -> +20px from 180 -> 200px)
    const scoreResizer = lv1.querySelector<HTMLElement>(
      '[data-action="col-resize"][data-column-key="score"]',
    )!;
    await act(async () => {
      scoreResizer.focus();
      scoreResizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await flushTicks(4);
    expect(lv1.querySelector<HTMLElement>('colgroup col[data-column-key="score"]')?.style.width).toBe(
      '200px',
    );

    // 5) Alignment ('right' on score) & Wrap ('wrap' on notes) via column header menu
    await act(async () => {
      lv1
        .querySelector<HTMLButtonElement>('button[data-action="col-header-menu"][data-column-key="score"]')!
        .click();
    });
    await act(async () => {
      lv1
        .querySelector<HTMLButtonElement>(
          'button[data-action="col-align"][data-column-key="score"][data-align="right"]',
        )!
        .click();
    });
    await flushTicks(4);

    await act(async () => {
      lv1
        .querySelector<HTMLButtonElement>('button[data-action="col-header-menu"][data-column-key="notes"]')!
        .click();
    });
    await act(async () => {
      lv1
        .querySelector<HTMLButtonElement>(
          'button[data-action="col-wrap-toggle"][data-column-key="notes"]',
        )!
        .click();
    });
    await flushTicks(4);

    const scoreCell = lv1.querySelector<HTMLElement>('tbody td[data-field="score"]')!;
    const notesCell = lv1.querySelector<HTMLElement>('tbody td[data-field="notes"]')!;
    expect(scoreCell.dataset.columnAlign).toBe('right');
    expect(scoreCell.style.textAlign).toBe('right');
    expect(notesCell.dataset.columnWrap).toBe('wrap');
    expect(notesCell.style.whiteSpace).toBe('normal');

    // 6) Hide 'labels' column via column header menu
    await act(async () => {
      lv1
        .querySelector<HTMLButtonElement>('button[data-action="col-header-menu"][data-column-key="labels"]')!
        .click();
    });
    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="col-hide"][data-column-id="labels"]')!.click();
    });
    await flushTicks(4);
    expect(
      [...lv1.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'due', 'score', 'notes', 'done', 'stage']);

    // Origin DatabaseView and LV2 remain completely untouched!
    expect(
      [...lv2.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'notes', 'score', 'done', 'stage', 'labels', 'due']);
    expect(lv2.querySelector<HTMLElement>('colgroup col[data-column-key="notes"]')?.style.width).toBe(
      '180px',
    );
    expect(lv2.querySelector<HTMLElement>('tbody td[data-field="score"]')?.dataset.columnAlign).toBe('left');
    expect(lv2.querySelector<HTMLElement>('tbody td[data-field="notes"]')?.dataset.columnWrap).toBe(
      'nowrap',
    );
    const originTable = originHost.querySelector<HTMLTableElement>('.db-table')!;
    expect(originTable.querySelectorAll('thead th.db-col-reorder')).toHaveLength(1);
    expect(originTable.querySelectorAll('thead th.db-col-select')).toHaveLength(1);
    expect(originTable.querySelectorAll('thead th[data-col-id]')).toHaveLength(7); // name + 6 props
    expect(originTable.querySelectorAll('thead th.db-col-add')).toHaveLength(1);
    expect(lv1.querySelector('thead th.db-col-reorder')).toBeNull();
    expect(lv2.querySelector('thead th.db-col-reorder')).toBeNull();

    // 7) Flush, close, and reopen vault -> LV1 column layout restores identically, LV2 & origin unchanged
    expect(await session.flush()).toBe(true);
    expect(vault.text('Projects.md')).toBe(dbMarkdown);
    const savedHub = vault.text('Hub.md')!;
    const markers = [...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g)];
    const persistedLv1 = decodePolarisDadosViewMarker(markers[0]![0])!;
    const persistedLv2 = decodePolarisDadosViewMarker(markers[1]![0])!;
    expect(persistedLv1).toMatchObject({
      viewId: 'lv-1',
      columnOrder: ['due', 'score', 'notes', 'done', 'stage', 'labels'],
      columnWidths: { notes: 240, score: 200 },
      hiddenColumns: ['labels'],
      columnAlign: { score: 'right' },
      columnWrap: { notes: 'wrap' },
    });
    expect(persistedLv2.columnWidths).toBeUndefined();
    expect(persistedLv2.hiddenColumns).toBeUndefined();
    expect(persistedLv2.columnAlign).toBeUndefined();
    expect(persistedLv2.columnWrap).toBeUndefined();

    await session.close();
    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    setSession(reopened);
    cleanups.push(() => void reopened.close());

    const reopenedHost = document.createElement('div');
    document.body.append(reopenedHost);
    const reopenedRoot = createRoot(reopenedHost);
    cleanups.push(() => {
      act(() => reopenedRoot.unmount());
      reopenedHost.remove();
    });

    await act(async () => {
      reopenedRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: reopened.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(reopenedHost, '.polaris-dados-linked-provider-root');
    const reopenedLv1 = reopenedHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    const reopenedLv2 = reopenedHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[1]!;

    expect(
      [...reopenedLv1.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'due', 'score', 'notes', 'done', 'stage']);
    expect(
      reopenedLv1.querySelector<HTMLElement>('colgroup col[data-column-key="notes"]')?.style.width,
    ).toBe('240px');
    expect(
      reopenedLv1.querySelector<HTMLElement>('colgroup col[data-column-key="score"]')?.style.width,
    ).toBe('200px');
    expect(reopenedLv1.querySelector<HTMLElement>('tbody td[data-field="score"]')?.style.textAlign).toBe(
      'right',
    );
    expect(reopenedLv1.querySelector<HTMLElement>('tbody td[data-field="notes"]')?.dataset.columnWrap).toBe(
      'wrap',
    );
    expect(
      [...reopenedLv2.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'notes', 'score', 'done', 'stage', 'labels', 'due']);

    // 8) Unhide 'labels' via Options -> Columns panel and verify it restores
    await act(async () => {
      reopenedLv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
    });
    const labelsCheckbox = await waitForSelector<HTMLInputElement>(
      reopenedLv1,
      'input[data-action="view-col-visible"][data-column-id="labels"]',
    );
    expect(labelsCheckbox.checked).toBe(false);
    await act(async () => {
      labelsCheckbox.click();
    });
    await flushTicks(4);
    expect(
      [...reopenedLv1.querySelectorAll<HTMLElement>('thead th')].map((th) => th.dataset.colId),
    ).toEqual(['row-title', 'due', 'score', 'notes', 'done', 'stage', 'labels']);
  });

  it('translates filter groups and column layout controls across pt/en/es and locks mutations in readonly mode', async () => {
    const { vault, hostId } = createSampleVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const noteHost = document.createElement('div');
    document.body.append(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => noteRoot.unmount());
      noteHost.remove();
    });

    await act(async () => {
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: false,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    for (const [locale, expected] of [
      ['pt', { addGroup: 'Adicionar grupo', columns: 'Colunas da visualização', clearQuick: 'Limpar filtro rápido' }],
      ['es', { addGroup: 'Añadir grupo', columns: 'Columnas de la vista', clearQuick: 'Limpiar filtro rápido' }],
      ['en', { addGroup: 'Add group', columns: 'View columns', clearQuick: 'Clear quick filter' }],
    ] as const) {
      await act(async () => {
        setPreferences({ locale });
      });
      await flushTicks(2);
      const lv1 = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
      await act(async () => {
        setInputValue(lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!, 'Alpha');
      });
      expect(lv1.querySelector('button[data-action="view-clear-quick-filter"]')?.textContent).toBe(
        expected.clearQuick,
      );
      await act(async () => {
        lv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
      expect(lv1.querySelector('button[data-action="view-filter-add-group"]')?.textContent).toBe(
        expected.addGroup,
      );
      expect(lv1.querySelector('[data-view-columns-panel] legend')?.textContent).toBe(expected.columns);
      expect(lv1.querySelector<HTMLButtonElement>('button[data-action="view-filter-add-group"]')?.disabled).toBe(
        true,
      );
      expect(lv1.querySelector('[data-action="col-resize"]')).toBeNull();
      await act(async () => {
        lv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!.click();
      });
    }
  });

  it('keeps quick search transient on blur without persisting to Markdown, stealing focus, or blocking Options', async () => {
    const { vault, hostId } = createSampleVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const noteHost = document.createElement('div');
    document.body.append(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => noteRoot.unmount());
      noteHost.remove();
    });

    await act(async () => {
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await waitForSelector(noteHost, '.polaris-dados-linked-provider-root');

    const lv1 = noteHost.querySelectorAll<HTMLElement>('.polaris-dados-linked-provider-root')[0]!;
    const quickSearch = lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!;
    const optionsButton = lv1.querySelector<HTMLButtonElement>('button[data-action="view-settings-toggle"]')!;

    // Type term in quick search, blur out, and click Options immediately
    await act(async () => {
      quickSearch.focus();
      setInputValue(quickSearch, 'Routine');
      quickSearch.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
      optionsButton.focus();
      optionsButton.click();
    });
    await flushTicks(4);

    // 1) Options opens immediately
    const currentOptionsButton = lv1.querySelector<HTMLButtonElement>(
      'button[data-action="view-settings-toggle"]',
    )!;
    expect(currentOptionsButton.getAttribute('aria-expanded')).toBe('true');
    expect(lv1.querySelector('[data-view-settings="true"]')).not.toBeNull();

    // 2) Focus is NOT stolen back to view-quick-search
    const currentQuickSearch = lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!;
    expect(document.activeElement).toBe(currentOptionsButton);
    expect(document.activeElement).not.toBe(currentQuickSearch);

    // 3) Quick search remains transient/local and is NOT persisted to Hub.md on flush
    expect(await session.flush()).toBe(true);
    const savedHub = vault.text('Hub.md')!;
    const markers = [...savedHub.matchAll(/<!-- morrow:polaris-dados-view:v1:[A-Za-z0-9_-]+ -->/g)];
    expect(markers).toHaveLength(2);
    expect(decodePolarisDadosViewMarker(markers[0]![0])?.search).toBeUndefined();

    // 4) Quick filter stays active in input, badge, and table while Options is open and after closing Options, and clears cleanly
    expect(currentQuickSearch.value).toBe('Routine');
    expect(lv1.querySelector('[data-view-quick-filter="true"]')?.textContent).toContain('Routine');
    expect([...lv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id'))).toEqual([
      'row-beta',
    ]);

    await act(async () => {
      currentOptionsButton.click();
    });
    await flushTicks(2);
    expect(lv1.querySelector('[data-view-settings="true"]')).toBeNull();
    expect(lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!.value).toBe(
      'Routine',
    );
    expect([...lv1.querySelectorAll('tbody tr')].map((r) => r.getAttribute('data-row-id'))).toEqual([
      'row-beta',
    ]);

    await act(async () => {
      lv1.querySelector<HTMLButtonElement>('button[data-action="view-clear-quick-filter"]')!.click();
    });
    await flushTicks(3);
    expect(lv1.querySelector<HTMLInputElement>('input[data-action="view-quick-search"]')!.value).toBe('');
    expect(lv1.querySelector('[data-view-quick-filter="true"]')).toBeNull();
    expect(lv1.querySelectorAll('tbody tr')).toHaveLength(4);
  });
});
