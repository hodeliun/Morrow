// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { dateKey } from '../../../core/daily';
import { encodePolarisDadosViewMarker } from '../../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../../core/polarisDadosView';
import { findUnrepresentablePageContent } from '../../../core/vault/compatibility';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { PageEditor } from '../../editor/PageEditor';
import { setPreferences } from '../../platform/preferences';
import { run, setSession, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';

function OriginHarness({ dbId, editable = true }: { dbId: string; editable?: boolean }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable }) : null;
}

let seq = 0;
const newId = () => `e003-g60-368-${++seq}`;
const cleanups: Array<() => void | Promise<void>> = [];

async function flushTicks(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function currentMonthDay(day: number): string {
  const now = new Date();
  return dateKey(new Date(now.getFullYear(), now.getMonth(), day));
}

function createSampleVault() {
  const dbId = 'db-roadmap';
  const hostId = 'note-overview';
  const rowIds = {
    alpha: 'row-alpha',
    beta: 'row-beta',
    gamma: 'row-gamma',
  };
  const startAlpha = currentMonthDay(10);
  const endAlpha = currentMonthDay(14);
  const startBeta = currentMonthDay(12);
  const endBeta = currentMonthDay(16);
  const startGamma = currentMonthDay(15);
  const endGamma = currentMonthDay(15);

  const lv: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-overview',
    sourceDatabaseId: dbId,
    title: 'Linked Overview',
    columnOrder: ['stage', 'score', 'done', 'priority', 'start'],
    filter: null,
  };

  const dbMarkdown = `---
kind: database
vaultSection: engineering-core
externalCatalog:
  owner: team-alpha
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: score
      name: Score
      type: number
      display: bar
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
        - id: lbl-core
          name: Core
          color: purple
        - id: lbl-ui
          name: UI
          color: orange
    - id: start
      name: Start
      type: date
    - id: end
      name: End
      type: date
    - id: priority
      name: Priority
      type: formula
      formula: 'if(prop("Done"), "Shipped", if(prop("Score") >= 80, "High", "Normal"))'
  views:
    - id: v-table
      name: Main Table
      type: table
      frozen: 2
      rowHeight: tall
      columns: [title, stage, score, done, priority, start, end, notes, labels]
      hidden: [end]
    - id: v-board
      name: Sprint Board
      type: board
      groupBy: stage
      hidden: [notes, end]
    - id: v-calendar
      name: Release Calendar
      type: calendar
      dateProp: start
      hidden: [notes, end, labels]
    - id: v-list
      name: Compact List
      type: list
      groupBy: stage
      hidden: [notes, end, labels]
    - id: v-gallery
      name: Visual Gallery
      type: gallery
      groupBy: stage
      hidden: [notes, end, labels]
    - id: v-timeline
      name: Delivery Timeline
      type: timeline
      dateProp: start
      endProp: end
      hidden: [notes]
    - id: v-form
      name: Intake Form
      type: form
      hidden: [notes, end, labels]
---
# Roadmap
`;

  const registry = {
    version: 1 as const,
    pages: {
      'Roadmap.md': { id: dbId, created: 1, order: 1 },
      'Roadmap/Alpha.md': { id: rowIds.alpha, parent: dbId, created: 2, order: 1 },
      'Roadmap/Beta.md': { id: rowIds.beta, parent: dbId, created: 3, order: 2 },
      'Roadmap/Gamma.md': { id: rowIds.gamma, parent: dbId, created: 4, order: 3 },
      'Overview.md': { id: hostId, created: 5, order: 2 },
    },
  };

  const vault = new MemoryVault({
    'Roadmap.md': dbMarkdown,
    'Roadmap/Alpha.md': `---
icon: "🚀"
cover: Roadmap/attachments/alpha-hero.png
Notes: Alpha internal specification
Score: 85
Done: false
Stage: Doing
Labels:
  - Core
Start: ${startAlpha}
End: ${endAlpha}
legacyOrigin: obsidian-v1
customMetric: 777
---
- [x] Spec
- [ ] Ship
`,
    'Roadmap/Beta.md': `---
cover: gradient-3
Notes: Beta polish
Score: 45
Done: true
Stage: Done
Labels:
  - UI
Start: ${startBeta}
End: ${endBeta}
legacyOrigin: pilot-v2
---
Beta details
`,
    'Roadmap/Gamma.md': `---
Notes: Gamma inline diagram
Score: 60
Done: false
Stage: To do
Labels:
  - Core
Start: ${startGamma}
End: ${endGamma}
---
![Diagram](attachments/gamma-diagram.png)
`,
    'Roadmap/attachments/alpha-hero.png': 'PNGDATA-ALPHA',
    'Roadmap/attachments/gamma-diagram.png': 'PNGDATA-GAMMA',
    'Overview.md': `# Overview\n\n${encodePolarisDadosViewMarker(lv)}\n`,
    '.morrow/workspace.json': JSON.stringify(registry, null, 2),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return {
    vault,
    dbId,
    hostId,
    rowIds,
    dates: { startAlpha, endAlpha, startBeta, endBeta, startGamma, endGamma },
  };
}

async function openSession(vault: MemoryVault) {
  const repo = new VaultRepository(vault, newId);
  const opened = await WorkspaceSession.open(repo, { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  setSession(session);
  cleanups.push(async () => {
    await session.close();
  });
  return { repo, session };
}

function mountDatabase(dbId: string, editable = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(OriginHarness, { dbId, editable }));
  });
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function mountEditor(session: WorkspaceSession, pageId: string, editable = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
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
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

async function clickTab(host: HTMLElement, viewName: string): Promise<void> {
  const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const target = tabs.find((tab) => tab.textContent?.includes(viewName));
  if (!target) {
    throw new Error(`View tab "${viewName}" not found. Available: ${tabs.map((t) => t.textContent).join(', ')}`);
  }
  await act(async () => {
    target.click();
  });
  await flushTicks();
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(select, value);
  else select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

afterEach(async () => {
  localStorage.clear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // ignore cleanup failures
    }
  }
  await flushTicks(2);
  document.body.innerHTML = '';
});

describe('E003-G60 (#368): native views advanced cards alongside Timeline, Form, and linked views', () => {
  it('renders and switches across all 5 native views + Timeline + Form on one schema, propagates Form rows to native and linked views, and preserves all configs and unknown YAML after save/reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, hostId, dates } = createSampleVault();

    // Compatibility guard #357 must accept initial database + rows
    expect(findUnrepresentablePageContent(vault.text('Roadmap.md')!)).toBeNull();
    expect(findUnrepresentablePageContent(vault.text('Roadmap/Alpha.md')!)).toBeNull();
    expect(findUnrepresentablePageContent(vault.text('Roadmap/Beta.md')!)).toBeNull();
    expect(findUnrepresentablePageContent(vault.text('Roadmap/Gamma.md')!)).toBeNull();

    const { session } = await openSession(vault);
    const dbHost = mountDatabase(dbId, true);
    const editorHost = mountEditor(session, hostId, true);
    await flushTicks(12);

    // Linked view is mounted on Overview.md in parallel
    const linkedHost = await waitForSelector<HTMLElement>(
      editorHost,
      '.polaris-dados-linked-provider-root',
    );
    expect(linkedHost.textContent).toContain('Alpha');
    expect(linkedHost.textContent).toContain('Beta');
    expect(linkedHost.textContent).toContain('Gamma');

    // 1) Table view: frozen=2, rowHeight=tall, computed formula, progress bar
    const table = await waitForSelector<HTMLTableElement>(dbHost, 'table.db-table');
    expect(table.dataset.frozenColumns).toBe('2');
    expect(table.dataset.rowHeight).toBe('tall');
    expect(table.textContent).toContain('High');
    expect(table.textContent).toContain('Shipped');
    expect(table.textContent).toContain('Normal');
    expect(table.textContent).not.toContain(dates.endAlpha);

    // 2) Board view: grouped by Stage, covers (image + gradient + inline doc image), visible fields, progress
    await clickTab(dbHost, 'Sprint Board');
    const board = await waitForSelector<HTMLElement>(dbHost, '.db-board');
    const boardColumns = Array.from(board.querySelectorAll<HTMLElement>('.db-column'));
    expect(boardColumns.map((col) => col.getAttribute('aria-label'))).toEqual([
      'To do',
      'Doing',
      'Done',
    ]);
    const doingColumn = boardColumns.find((col) => col.getAttribute('aria-label') === 'Doing')!;
    const doneColumn = boardColumns.find((col) => col.getAttribute('aria-label') === 'Done')!;
    const todoColumn = boardColumns.find((col) => col.getAttribute('aria-label') === 'To do')!;

    const alphaBoardCard = Array.from(doingColumn.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Alpha'),
    )!;
    expect(alphaBoardCard).toBeDefined();
    expect(alphaBoardCard.querySelector('.db-cover img')?.getAttribute('src')).toBe(
      'memory://Roadmap/attachments/alpha-hero.png',
    );
    expect(alphaBoardCard.querySelector('.db-progress-label')?.textContent).toBe('1/2');
    expect(alphaBoardCard.textContent).toContain('85%');
    expect(alphaBoardCard.textContent).toContain('High');
    expect(alphaBoardCard.textContent).toContain('Core');
    expect(alphaBoardCard.textContent).not.toContain('Alpha internal specification');

    const betaBoardCard = Array.from(doneColumn.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Beta'),
    )!;
    expect(betaBoardCard.querySelector('.db-cover.cover-gradient-3')).not.toBeNull();
    expect(betaBoardCard.textContent).toContain('Shipped');
    expect(betaBoardCard.textContent).toContain('Done'); // Checkbox label rendered when true

    const gammaBoardCard = Array.from(todoColumn.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Gamma'),
    )!;
    expect(gammaBoardCard.querySelector('.db-cover img')?.getAttribute('src')).toBe(
      'memory://Roadmap/attachments/gamma-diagram.png',
    );

    // 3) Calendar view: events placed by Start date with configured visible properties
    await clickTab(dbHost, 'Release Calendar');
    const calendar = await waitForSelector<HTMLElement>(dbHost, '.db-calendar');
    const events = Array.from(calendar.querySelectorAll<HTMLElement>('.db-event'));
    const alphaEvent = events.find((el) => el.textContent?.includes('Alpha'))!;
    expect(alphaEvent).toBeDefined();
    expect(alphaEvent.textContent).toContain('Doing');
    expect(alphaEvent.textContent).toContain('85%');
    expect(alphaEvent.textContent).toContain('High');
    expect(alphaEvent.textContent).not.toContain('Alpha internal specification');

    // 4) List view: grouped by Stage with independent visible fields
    await clickTab(dbHost, 'Compact List');
    const listGroups = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-group'));
    expect(listGroups.map((g) => g.getAttribute('aria-label'))).toEqual([
      'No stage',
      'To do',
      'Doing',
      'Done',
    ]);
    const listRowAlpha = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-list .link-row')).find((r) =>
      r.textContent?.includes('Alpha'),
    )!;
    expect(listRowAlpha).toBeDefined();
    expect(listRowAlpha.textContent).toContain('85%');
    expect(listRowAlpha.textContent).toContain('High');
    expect(listRowAlpha.textContent).not.toContain('Core'); // labels hidden on list view

    // 5) Gallery view: grouped by Stage, covers (vault image, gradient, inline image), independent visible fields
    await clickTab(dbHost, 'Visual Gallery');
    const galleryGroups = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-group'));
    expect(galleryGroups.length).toBe(4);
    const galleryCards = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-gallery .db-card'));
    expect(galleryCards.length).toBe(3);
    const alphaGalleryCard = galleryCards.find((c) => c.textContent?.includes('Alpha'))!;
    expect(alphaGalleryCard.querySelector('.db-cover img')?.getAttribute('src')).toBe(
      'memory://Roadmap/attachments/alpha-hero.png',
    );
    expect(alphaGalleryCard.textContent).toContain('High');
    expect(alphaGalleryCard.textContent).not.toContain('Core'); // tags hidden on gallery view

    // 6) Timeline view: spans rendered using start + endProp
    await clickTab(dbHost, 'Delivery Timeline');
    const timeline = await waitForSelector<HTMLElement>(dbHost, '.db-timeline');
    const timelineItems = Array.from(timeline.querySelectorAll<HTMLElement>('.db-timeline-item'));
    expect(timelineItems.length).toBe(3);
    const alphaBar = timelineItems.find((el) => el.getAttribute('title')?.startsWith('Alpha'))!;
    const gammaBar = timelineItems.find((el) => el.getAttribute('title')?.startsWith('Gamma'))!;
    expect(alphaBar).toBeDefined();
    expect(gammaBar).toBeDefined();
    // Alpha spans 5 days (10..14) vs Gamma 1 day (15..15)
    expect(parseFloat(alphaBar.style.width)).toBeGreaterThan(parseFloat(gammaBar.style.width));
    expect(alphaBar.querySelector('.db-timeline-handle.is-start')).not.toBeNull();
    expect(alphaBar.querySelector('.db-timeline-handle.is-end')).not.toBeNull();

    // 7) Form view: hides hidden/formula fields, submits new row "Delta" propagating to all views + linked view
    await clickTab(dbHost, 'Intake Form');
    const form = await waitForSelector<HTMLFormElement>(dbHost, 'form.db-form');
    // Formula 'Priority' and hidden 'Notes'/'End'/'Tags' must NOT appear in FormView
    const formLabels = Array.from(form.querySelectorAll<HTMLElement>('.db-form-label')).map((el) =>
      el.textContent?.trim(),
    );
    expect(formLabels).toContain('Score');
    expect(formLabels).toContain('Done');
    expect(formLabels).toContain('Stage');
    expect(formLabels).toContain('Start');
    expect(formLabels).not.toContain('Priority');
    expect(formLabels).not.toContain('Notes');
    expect(formLabels).not.toContain('Labels');

    const titleInput = form.querySelector<HTMLInputElement>('input.text-input:not([aria-label])')!;
    const scoreInput = form.querySelector<HTMLInputElement>('input[aria-label="Score"]')!;
    const doingRadio = Array.from(form.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === 'Doing',
    )!;
    const startBtn = form.querySelector<HTMLButtonElement>('button[aria-label="Start"]')!;

    await act(async () => {
      setInputValue(titleInput, 'Delta');
      setInputValue(scoreInput, '92');
      doingRadio.click();
      startBtn.click();
    });
    await flushTicks(4);
    const day18Btn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.date-picker-popover .daily-calendar-day'),
    ).find((btn) => btn.textContent?.trim() === '18')!;
    await act(async () => {
      day18Btn.click();
    });
    await flushTicks(4);
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushTicks(12);

    // Verify Delta propagated to Board, Gallery, Calendar, Table, Timeline, and Linked View
    await clickTab(dbHost, 'Sprint Board');
    expect(dbHost.querySelector('.db-column[aria-label="Doing"]')?.textContent).toContain('Delta');
    await clickTab(dbHost, 'Release Calendar');
    const deltaCalEvent = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-event')).find((el) =>
      el.textContent?.includes('Delta'),
    );
    expect(deltaCalEvent).toBeDefined();
    expect(deltaCalEvent?.textContent).toContain('92%');
    expect(deltaCalEvent?.textContent).toContain('High');
    await clickTab(dbHost, 'Visual Gallery');
    expect(dbHost.querySelector('.db-group[aria-label="Doing"]')?.textContent).toContain('Delta');
    await clickTab(dbHost, 'Delivery Timeline');
    expect(dbHost.querySelectorAll('.db-timeline-item').length).toBe(4);
    await clickTab(dbHost, 'Main Table');
    const tableTitles = Array.from(dbHost.querySelectorAll<HTMLInputElement>('input.db-title-input')).map(
      (input) => input.value,
    );
    expect(tableTitles).toContain('Delta');
    expect(linkedHost.textContent).toContain('Delta');

    // Mutate per-view local options on Board (hide 'To do' group + show 'Notes' only on Board)
    await clickTab(dbHost, 'Sprint Board');
    const optionsBtn = dbHost.querySelector<HTMLButtonElement>('.db-options-button')!;
    await act(async () => {
      optionsBtn.click();
    });
    await flushTicks(4);
    const propsOption = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find(
      (b) => b.textContent?.includes('Properties'),
    )!;
    await act(async () => {
      propsOption.click();
    });
    await flushTicks(4);
    const showNotesBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Show Notes"]')!;
    await act(async () => {
      showNotesBtn.click();
    });
    await flushTicks(4);
    expect(dbHost.textContent).toContain('Alpha internal specification');

    // Close options popover, then open Layout -> hide 'To do' group on Board only
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks(4);
    await act(async () => {
      optionsBtn.click();
    });
    await flushTicks(4);
    const layoutOption = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find(
      (b) => b.textContent?.includes('Group'),
    )!;
    await act(async () => {
      layoutOption.click();
    });
    await flushTicks(4);
    const hideTodoBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Hide To do"]')!;
    await act(async () => {
      hideTodoBtn.click();
    });
    await flushTicks(6);
    expect(dbHost.querySelector('.db-column[aria-label="To do"]')).toBeNull();

    // Flush & close session, verify #357 guards and unknown YAML preservation on disk
    await session.flush();
    await session.close();
    cleanups.length = 0;
    document.body.innerHTML = '';
    localStorage.clear();

    const savedRoadmap = vault.text('Roadmap.md')!;
    const savedAlpha = vault.text('Roadmap/Alpha.md')!;
    expect(findUnrepresentablePageContent(savedRoadmap)).toBeNull();
    expect(findUnrepresentablePageContent(savedAlpha)).toBeNull();
    expect(savedRoadmap).toContain('vaultSection: engineering-core');
    expect(savedRoadmap).toContain('owner: team-alpha');
    expect(savedAlpha).toContain('legacyOrigin: obsidian-v1');
    expect(savedAlpha).toContain('customMetric: 777');

    // Reopen fresh WorkspaceSession from saved MemoryVault and verify all 7 views & configs persisted
    const reopened = await openSession(vault);
    const dbHost2 = mountDatabase(dbId, true);
    const editorHost2 = mountEditor(reopened.session, hostId, true);
    await flushTicks(12);

    const linkedHost2 = await waitForSelector<HTMLElement>(
      editorHost2,
      '.polaris-dados-linked-provider-root',
    );
    expect(linkedHost2.textContent).toContain('Delta');

    // Table still has frozen=2, rowHeight=tall, and Delta
    const table2 = await waitForSelector<HTMLTableElement>(dbHost2, 'table.db-table');
    expect(table2.dataset.frozenColumns).toBe('2');
    expect(table2.dataset.rowHeight).toBe('tall');
    const table2Titles = Array.from(table2.querySelectorAll<HTMLInputElement>('input.db-title-input')).map(
      (input) => input.value,
    );
    expect(table2Titles).toContain('Delta');

    // Board kept hidden 'To do' group AND visible 'Notes' AND covers
    await clickTab(dbHost2, 'Sprint Board');
    expect(dbHost2.querySelector('.db-column[aria-label="To do"]')).toBeNull();
    expect(dbHost2.textContent).toContain('Alpha internal specification');
    expect(dbHost2.textContent).toContain('Delta');
    const alphaBoardCard2 = Array.from(dbHost2.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Alpha'),
    )!;
    expect(alphaBoardCard2.querySelector('.db-cover img')?.getAttribute('src')).toBe(
      'memory://Roadmap/attachments/alpha-hero.png',
    );

    // Gallery stayed isolated from Board (still has 'To do' group and still hides 'Notes')
    await clickTab(dbHost2, 'Visual Gallery');
    expect(dbHost2.querySelector('.db-group[aria-label="To do"]')).not.toBeNull();
    expect(dbHost2.textContent).not.toContain('Alpha internal specification');
    expect(dbHost2.textContent).toContain('Delta');

    // Calendar, List, Timeline, Form all survived reopen with independent configs
    await clickTab(dbHost2, 'Release Calendar');
    expect(dbHost2.textContent).toContain('Delta');
    await clickTab(dbHost2, 'Compact List');
    expect(dbHost2.querySelector('.db-group[aria-label="To do"]')).not.toBeNull();
    await clickTab(dbHost2, 'Delivery Timeline');
    expect(dbHost2.querySelectorAll('.db-timeline-item').length).toBe(4);
    await clickTab(dbHost2, 'Intake Form');
    expect(dbHost2.querySelector('form.db-form')).not.toBeNull();
  }, 20_000);

  it('persists groupBy changes on Gallery and List independently from Board across save and reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId } = createSampleVault();
    const { session } = await openSession(vault);
    const dbHost = mountDatabase(dbId, true);
    await flushTicks(10);

    // Change Gallery groupBy from 'stage' to 'done' (checkbox)
    await clickTab(dbHost, 'Visual Gallery');
    const optionsBtn = dbHost.querySelector<HTMLButtonElement>('.db-options-button')!;
    await act(async () => {
      optionsBtn.click();
    });
    await flushTicks(4);
    const layoutOption = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find(
      (b) => b.textContent?.includes('Group'),
    )!;
    await act(async () => {
      layoutOption.click();
    });
    await flushTicks(4);
    const layoutSelects = Array.from(document.querySelectorAll<HTMLSelectElement>('.db-panel select.text-input'));
    const groupBySelect = layoutSelects[1]!;
    await act(async () => {
      setSelectValue(groupBySelect, 'done');
    });
    await flushTicks(6);

    const galleryGroups = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-group'));
    expect(galleryGroups.map((g) => g.getAttribute('aria-label'))).toEqual(['Not checked', 'Checked']);

    // Board must remain grouped by 'stage'
    await clickTab(dbHost, 'Sprint Board');
    const boardCols = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-column'));
    expect(boardCols.map((c) => c.getAttribute('aria-label'))).toEqual(['To do', 'Doing', 'Done']);

    await session.flush();
    await session.close();
    cleanups.length = 0;
    document.body.innerHTML = '';
    localStorage.clear();

    await openSession(vault);
    const dbHost2 = mountDatabase(dbId, true);
    await flushTicks(10);

    await clickTab(dbHost2, 'Visual Gallery');
    const reopenedGalleryGroups = Array.from(dbHost2.querySelectorAll<HTMLElement>('.db-group'));
    expect(reopenedGalleryGroups.map((g) => g.getAttribute('aria-label'))).toEqual([
      'Not checked',
      'Checked',
    ]);

    await clickTab(dbHost2, 'Sprint Board');
    const reopenedBoardCols = Array.from(dbHost2.querySelectorAll<HTMLElement>('.db-column'));
    expect(reopenedBoardCols.map((c) => c.getAttribute('aria-label'))).toEqual(['To do', 'Doing', 'Done']);
  }, 15_000);

  it('preserves independent Calendar visible fields, Timeline endProp, and cover updates across view switching and reopen', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, rowIds } = createSampleVault();
    const { session } = await openSession(vault);
    const dbHost = mountDatabase(dbId, true);
    await flushTicks(10);

    // Update row Beta's cover from gradient-3 to gradient-9 and verify Board & Gallery update immediately
    await act(async () => {
      run({ type: 'page.setCover', id: rowIds.beta, cover: 'gradient-9', now: Date.now() });
    });
    await flushTicks(4);

    await clickTab(dbHost, 'Sprint Board');
    const betaBoard = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Beta'),
    )!;
    expect(betaBoard.querySelector('.db-cover.cover-gradient-9')).not.toBeNull();

    // Configure Timeline endProp to 'One day' (null) on Delivery Timeline without affecting Calendar dateProp
    await clickTab(dbHost, 'Delivery Timeline');
    const optionsBtn = dbHost.querySelector<HTMLButtonElement>('.db-options-button')!;
    await act(async () => {
      optionsBtn.click();
    });
    await flushTicks(4);
    const layoutBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find((b) =>
      b.textContent?.includes('Date'),
    )!;
    await act(async () => {
      layoutBtn.click();
    });
    await flushTicks(4);
    const selects = Array.from(document.querySelectorAll<HTMLSelectElement>('.db-panel select.text-input'));
    // selects[0] = layout, selects[1] = start dateProp, selects[2] = endProp
    const endPropSelect = selects[2]!;
    expect(endPropSelect.value).toBe('end');
    await act(async () => {
      setSelectValue(endPropSelect, '');
    });
    await flushTicks(4);

    // Alpha bar now has no end handles and spans 1 day (same width as Gamma)
    const alphaBar = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-timeline-item')).find((el) =>
      el.getAttribute('title')?.startsWith('Alpha'),
    )!;
    const gammaBar = Array.from(dbHost.querySelectorAll<HTMLElement>('.db-timeline-item')).find((el) =>
      el.getAttribute('title')?.startsWith('Gamma'),
    )!;
    expect(alphaBar.querySelector('.db-timeline-handle.is-end')).toBeNull();
    expect(alphaBar.style.width).toBe(gammaBar.style.width);

    // Show 'Notes' on Calendar independently without showing it on Gallery
    await clickTab(dbHost, 'Release Calendar');
    await act(async () => {
      dbHost.querySelector<HTMLButtonElement>('.db-options-button')!.click();
    });
    await flushTicks(4);
    const propsBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find((b) =>
      b.textContent?.includes('Properties'),
    )!;
    await act(async () => {
      propsBtn.click();
    });
    await flushTicks(4);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Show Notes"]')!.click();
    });
    await flushTicks(4);
    expect(dbHost.querySelector('.db-calendar')?.textContent).toContain('Alpha internal specification');

    await session.flush();
    await session.close();
    cleanups.length = 0;
    document.body.innerHTML = '';
    localStorage.clear();

    await openSession(vault);
    const dbHost2 = mountDatabase(dbId, true);
    await flushTicks(10);

    await clickTab(dbHost2, 'Visual Gallery');
    const betaGallery = Array.from(dbHost2.querySelectorAll<HTMLElement>('.db-card')).find((c) =>
      c.textContent?.includes('Beta'),
    )!;
    expect(betaGallery.querySelector('.db-cover.cover-gradient-9')).not.toBeNull();
    expect(dbHost2.textContent).not.toContain('Alpha internal specification');

    await clickTab(dbHost2, 'Release Calendar');
    expect(dbHost2.querySelector('.db-calendar')?.textContent).toContain('Alpha internal specification');

    await clickTab(dbHost2, 'Delivery Timeline');
    const alphaBar2 = Array.from(dbHost2.querySelectorAll<HTMLElement>('.db-timeline-item')).find((el) =>
      el.getAttribute('title')?.startsWith('Alpha'),
    )!;
    expect(alphaBar2.querySelector('.db-timeline-handle.is-end')).toBeNull();
  }, 15_000);
});
