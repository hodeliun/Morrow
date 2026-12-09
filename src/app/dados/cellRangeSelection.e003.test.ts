// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cellRangeSize,
  clampCellCoord,
  copyPlainTextToClipboard,
  expandCellRange,
  isCellInRange,
  isEditableCellPropertyType,
  normalizeCellRange,
  resolveIdCellRange,
  serializeCellRangeTsv,
  setCellRangeFocus,
} from '../../core/cellRange';
import { t } from '../i18n';
import { providerMessages } from './locale';
import { formatTimestampDisplay } from '../../core/dateTimeDuration';
import { gridClipboardHtml, serializeGridClipboard } from '../../core/gridClipboard';
import type { GridClipboardCell } from '../../core/gridClipboard';
import { encodePolarisDadosViewMarker, POLARIS_DADOS_ROW_TITLE_COLUMN } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { createDataApi } from '../plugins/dataApi';
import { clearPropertyHistory, setSession, stepProperties, useWorkspace } from '../workspace';
import { mountPolarisDados } from './mount';

let seq = 0;
const newId = () => `e003-g64-380-${++seq}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id, editable }: { id: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[id];
  if (!page) return null;
  return createElement(DatabaseView, { page, editable });
}

async function flushTicks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function dispatchKey(target: EventTarget, options: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...options,
  });
  target.dispatchEvent(event);
  return event;
}

function clipboardEvent(type: 'copy' | 'paste', values: Record<string, string> = {}): ClipboardEvent {
  const data = new Map(Object.entries(values));
  const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', {
    value: {
      getData: (format: string) => data.get(format) ?? '',
      setData: (format: string, value: string) => data.set(format, value),
    },
  });
  Object.defineProperty(event, 'testClipboardData', { value: data });
  return event;
}

function typedClipboardText(rows: readonly (readonly GridClipboardCell[])[]): { text: string; html: string } {
  const serialized = serializeGridClipboard(rows);
  if (!serialized.ok) throw new Error(serialized.error);
  const html = gridClipboardHtml(serialized.envelope);
  if (!html) throw new Error('Could not create synthetic typed clipboard HTML.');
  return { text: serialized.text, html };
}

function createClipboardMock() {
  const writes: string[] = [];
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        writes.push(text);
      }),
    },
  });
  const restore = () => {
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  };
  return { writes, restore };
}

function createSyntheticVault() {
  const dbId = 'db-380';
  const projectsDbId = 'db-380-proj';
  const projRowId = 'row-380-proj-1';
  const rowAlphaId = 'row-380-alpha';
  const rowBetaId = 'row-380-beta';
  const rowGammaId = 'row-380-gamma';
  const hostId = 'note-380-host';

  const projectsDbMarkdown = `---
kind: database
database:
  properties:
    - id: budget
      name: Budget
      type: number
  views:
    - id: proj-tbl
      name: Table
      type: table
      columns: [budget]
---
# Projects
`;

  const projectRowMarkdown = `---
Budget: 150
---
Project 1 body.
`;

  const dbMarkdown = `---
# Preserve unknown YAML comment #380
kind: database
customDbTag: keep-db-380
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
    - id: status
      name: Status
      type: select
      options:
        - id: opt-open
          name: Open
          color: blue
        - id: opt-done
          name: Done
          color: green
    - id: labels
      name: Labels
      type: multiSelect
      options:
        - id: tag-a
          name: Core
          color: purple
        - id: tag-b
          name: UI
          color: orange
    - id: due
      name: Due
      type: date
    - id: meeting
      name: Meeting
      type: datetime
      timezone: UTC
    - id: estimate
      name: Estimate
      type: duration
      durationUnit: minutes
    - id: contact
      name: Contact
      type: email
    - id: link
      name: Link
      type: url
    - id: attachment
      name: Attachment
      type: file
    - id: summary
      name: Summary
      type: richText
    - id: project
      name: Project
      type: relation
      relation: ${projectsDbId}
    - id: total
      name: Total
      type: formula
      formula: 'prop("Score") * 2 + rollup("Project", "Budget", "sum")'
    - id: created
      name: Created
      type: createdTime
      timezone: UTC
    - id: mixed
      name: Mixed
      type: formula
      formula: 'List(0, false, null, 1.5)'
  views:
    - id: tbl
      name: Table
      type: table
      columns: [title, notes, score, done, status, labels, due, meeting, estimate, contact, link, attachment, summary, project, total, created, mixed]
---
# Tasks
`;

  const rowAlphaMarkdown = `---
# Keep row comment & anchor #380
customRowKey: keep-alpha-380
anchor: &rowAnchor
  tag: alpha
mirror: *rowAnchor
Notes: Alpha note
Score: 10
Done: true
Status: Open
Labels: [Core, UI]
Due: 2026-05-01
Meeting: "2026-05-01T14:30:00.000Z"
Estimate: 5400
Contact: "[Alice](mailto:alice@example.test)"
Link: "[Docs](https://example.test/docs)"
Attachment: "attachments/spec.pdf"
Summary: "Alpha **rich** summary"
Project: [Website]
---
Alpha body.
`;

  const rowBetaMarkdown = `---
Notes: Beta note
Score: 25
Done: false
Status: Done
Labels: [UI]
Due: 2026-05-02
Meeting: "2026-05-02T09:00:00.000Z"
Estimate: 3600
Contact: "bob@example.test"
Link: "https://example.test/beta"
Attachment: "attachments/beta.pdf"
Summary: "Beta rich summary"
Project: [Website]
---
Beta body.
`;

  const rowGammaMarkdown = `---
Notes: Gamma keep
Score: 99
Done: true
---
Gamma body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-380',
    sourceDatabaseId: dbId,
    title: 'Linked Range Grid',
    columnOrder: [
      POLARIS_DADOS_ROW_TITLE_COLUMN,
      'notes',
      'score',
      'done',
      'status',
      'labels',
      'due',
      'meeting',
      'estimate',
      'contact',
      'link',
      'attachment',
      'summary',
      'total',
      'created',
      'mixed',
    ],
    filter: null,
  };

  const hostMarkdown = `---
hostMarker: keep-host-380
---
# Host Note

${encodePolarisDadosViewMarker(linkedView)}
`;

  const alphaCreated = 1_700_000_000_000;
  const betaCreated = 1_700_086_400_000;

  const vault = new MemoryVault({
    'Projects.md': projectsDbMarkdown,
    'Projects/Website.md': projectRowMarkdown,
    'Tasks.md': dbMarkdown,
    'Tasks/Alpha.md': rowAlphaMarkdown,
    'Tasks/Beta.md': rowBetaMarkdown,
    'Tasks/Gamma.md': rowGammaMarkdown,
    'Host Note.md': hostMarkdown,
    'attachments/spec.pdf': 'PDF_SPEC',
    'attachments/beta.pdf': 'PDF_BETA',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Projects.md': { id: projectsDbId, created: 1, order: 0 },
        'Projects/Website.md': { id: projRowId, parent: projectsDbId, created: 2, order: 0 },
        'Tasks.md': { id: dbId, created: 3, order: 1 },
        'Tasks/Alpha.md': { id: rowAlphaId, parent: dbId, created: alphaCreated, order: 0 },
        'Tasks/Beta.md': { id: rowBetaId, parent: dbId, created: betaCreated, order: 1 },
        'Tasks/Gamma.md': { id: rowGammaId, parent: dbId, created: 1_700_172_800_000, order: 2 },
        'Host Note.md': { id: hostId, created: 4, order: 2 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  let applyCount = 0;
  const originalApply = vault.apply.bind(vault);
  vault.apply = async (ops) => {
    applyCount += 1;
    return originalApply(ops);
  };

  return {
    vault,
    getApplyCount: () => applyCount,
    dbId,
    rowAlphaId,
    rowBetaId,
    rowGammaId,
    hostId,
    alphaPath: 'Tasks/Alpha.md',
    betaPath: 'Tasks/Beta.md',
    gammaPath: 'Tasks/Gamma.md',
    alphaCreated,
    betaCreated,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  clearPropertyHistory();
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('grid fill copy and preview (#387 · PAR-025)', () => {
  it('rejects a whole origin fill when an unchanged destination is protected', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId, rowGammaId, getApplyCount } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());
    expect(session.execute({
      type: 'page.setProperties',
      id: rowGammaId,
      values: { score: 10 },
      now: 50,
    }).ok).toBe(true);
    await session.flush();
    clearPropertyHistory();
    session.protectedReasons.set(rowGammaId, 'synthetic protected destination');

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    await act(async () => root.render(createElement(LiveDatabaseView, { id: dbId, editable: true })));
    const table = await waitForSelector<HTMLTableElement>(host, 'table.db-table');
    const cellAt = (rowId: string) =>
      table.querySelector<HTMLTableCellElement>(`tbody tr[data-row-id="${rowId}"] td[data-col-id="score"]`)!;
    const pointer = (type: string, target: EventTarget, pointerId: number) => {
      target.dispatchEvent(new PointerEvent(type, { button: 0, bubbles: true, pointerId, pointerType: 'mouse' }));
    };
    const alphaCell = cellAt(rowAlphaId);
    await act(async () => {
      pointer('pointerdown', alphaCell, 301);
      alphaCell.focus();
    });
    await flushTicks(2);
    const handle = await waitForSelector<HTMLButtonElement>(table, '[data-testid="grid-fill-handle"]');
    const writesBeforeApply = getApplyCount();
    await act(async () => {
      pointer('pointerdown', handle, 302);
      pointer('pointermove', cellAt(rowGammaId), 302);
      pointer('pointerup', document, 302);
    });
    await flushTicks(2);
    expect(cellAt(rowBetaId).dataset.fillPreviewValue).toBe('10');
    expect(cellAt(rowGammaId).dataset.fillPreviewValue).toBe('10');
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(10);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="grid-fill-apply"]')!.click());
    await flushTicks(2);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(10);
    expect(getApplyCount()).toBe(writesBeforeApply);
    expect(stepProperties('undo')).toBe(false);
  });

  it('previews destination values without writes and applies one undo in origin and linked grids', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId, rowGammaId, hostId, betaPath, gammaPath, getApplyCount } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    document.body.append(originHost);
    const originRoot = createRoot(originHost);
    cleanups.push(() => {
      act(() => originRoot.unmount());
      originHost.remove();
    });
    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    const originTable = await waitForSelector<HTMLTableElement>(originHost, 'table.db-table');
    const cellAt = (table: HTMLTableElement, rowId: string) =>
      table.querySelector<HTMLTableCellElement>(`tbody tr[data-row-id="${rowId}"] td[data-col-id="score"]`)!;
    const pointer = (type: string, target: EventTarget, pointerId: number) => {
      target.dispatchEvent(new PointerEvent(type, { button: 0, bubbles: true, pointerId, pointerType: 'mouse' }));
    };

    const originAlpha = cellAt(originTable, rowAlphaId);
    await act(async () => {
      pointer('pointerdown', originAlpha, 101);
      originAlpha.focus();
    });
    await flushTicks(2);
    const originHandle = await waitForSelector<HTMLButtonElement>(originTable, '[data-testid="grid-fill-handle"]');
    const writesBeforeOriginPreview = getApplyCount();
    await act(async () => {
      pointer('pointerdown', originHandle, 100);
      pointer('pointermove', document.body, 100);
      pointer('pointerup', document, 100);
    });
    await flushTicks(2);
    expect(originHost.querySelector('[data-testid="grid-fill-preview"]')).toBeNull();
    expect(getApplyCount()).toBe(writesBeforeOriginPreview);
    const originHandleAfterCancel = await waitForSelector<HTMLButtonElement>(originTable, '[data-testid="grid-fill-handle"]');
    await act(async () => {
      pointer('pointerdown', originHandleAfterCancel, 102);
      pointer('pointermove', cellAt(originTable, rowGammaId), 102);
      pointer('pointerup', document, 102);
    });
    await flushTicks(2);
    await waitForSelector(originHost, '[data-testid="grid-fill-preview"]');
    expect(document.activeElement).toBe(originHost.querySelector('[data-testid="grid-fill-copy"]'));
    expect(cellAt(originTable, rowBetaId).dataset.fillPreviewValue).toBe('10');
    expect(cellAt(originTable, rowGammaId).dataset.fillPreviewValue).toBe('10');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    expect(getApplyCount()).toBe(writesBeforeOriginPreview);
    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('[data-testid="grid-fill-apply"]')!.click();
    });
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(10);
    await act(async () => dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true }));
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);

    await act(async () => dispatchKey(document.activeElement!, { key: 'ArrowDown', shiftKey: true }));
    await flushTicks(2);
    expect(originTable.querySelectorAll('td[data-cell-selected="true"]').length).toBe(2);
    const seriesHandle = await waitForSelector<HTMLButtonElement>(
      cellAt(originTable, rowBetaId),
      '[data-testid="grid-fill-handle"]',
    );
    const writesBeforeSeriesPreview = getApplyCount();
    await act(async () => {
      pointer('pointerdown', seriesHandle, 103);
      pointer('pointermove', cellAt(originTable, rowGammaId), 103);
      pointer('pointerup', document, 103);
    });
    await flushTicks(2);
    expect(cellAt(originTable, rowGammaId).dataset.fillPreviewValue).toBe('10');
    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('[data-testid="grid-fill-sequence"]')!.click();
    });
    await flushTicks(2);
    expect(cellAt(originTable, rowGammaId).dataset.fillPreviewValue).toBe('40');
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    expect(getApplyCount()).toBe(writesBeforeSeriesPreview);
    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('[data-testid="grid-fill-cancel"]')!.click();
    });
    await flushTicks(2);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    expect(getApplyCount()).toBe(writesBeforeSeriesPreview);

    const noteHost = document.createElement('div');
    document.body.append(noteHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => noteRoot.unmount());
      noteHost.remove();
    });
    await act(async () => {
      noteRoot.render(createElement(PageEditor, {
        pageId: hostId,
        doc: session.getState().docs[hostId]!,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }));
    });
    const linkedRoot = await waitForSelector<HTMLElement>(noteHost, '.polaris-dados-linked-provider-root');
    const linkedTable = await waitForSelector<HTMLTableElement>(linkedRoot, 'table.polaris-dados-grid');
    const linkedAlpha = cellAt(linkedTable, rowAlphaId);
    await act(async () => {
      pointer('pointerdown', linkedAlpha, 201);
      linkedAlpha.focus();
    });
    await flushTicks(2);
    const linkedHandle = await waitForSelector<HTMLButtonElement>(linkedTable, '[data-testid="grid-fill-handle"]');
    const writesBeforeLinkedPreview = getApplyCount();
    await act(async () => {
      pointer('pointerdown', linkedHandle, 202);
      pointer('pointermove', cellAt(linkedTable, rowGammaId), 202);
      pointer('pointerup', document, 202);
    });
    await flushTicks(2);
    await waitForSelector(linkedRoot, '[data-testid="grid-fill-preview"]');
    expect(document.activeElement).toBe(linkedRoot.querySelector('[data-testid="grid-fill-copy"]'));
    expect(cellAt(linkedTable, rowBetaId).dataset.fillPreviewValue).toBe('10');
    expect(cellAt(linkedTable, rowGammaId).dataset.fillPreviewValue).toBe('10');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    expect(getApplyCount()).toBe(writesBeforeLinkedPreview);
    await act(async () => {
      linkedRoot.querySelector<HTMLButtonElement>('[data-testid="grid-fill-apply"]')!.click();
    });
    await flushTicks(8);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(10);
    expect(vault.text(betaPath)).toContain('Score: 10');
    expect(vault.text(gammaPath)).toContain('Score: 10');
    expect(session.pilotDataHistorySnapshot(dbId).canUndo).toBe(true);
    expect(linkedRoot.contains(document.activeElement)).toBe(true);
    await act(async () => dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true }));
    await flushTicks(8);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    await session.flush();
  });
});

describe('rectangular cell range selection, calculated TSV copy, and atomic clear with undo (#380 · PAR-023)', () => {
  it('normalizes coordinates, expands Shift+Arrow & pointer ranges, filters editable types, and serializes TSV', () => {
    expect(clampCellCoord({ rowIndex: -2, colIndex: 10 }, 3, 4)).toEqual({ rowIndex: 0, colIndex: 3 });
    expect(clampCellCoord({ rowIndex: 0, colIndex: 0 }, 0, 4)).toBeNull();

    const bounds = normalizeCellRange({ rowIndex: 2, colIndex: 3 }, { rowIndex: 1, colIndex: 1 }, 4, 5);
    expect(bounds).toEqual({ rowStart: 1, rowEnd: 2, colStart: 1, colEnd: 3 });
    expect(cellRangeSize(bounds)).toBe(6);
    expect(isCellInRange(bounds, 1, 2)).toBe(true);
    expect(isCellInRange(bounds, 0, 2)).toBe(false);

    const step1 = expandCellRange(null, { rowIndex: 0, colIndex: 1 }, 'ArrowRight', 3, 4);
    expect(step1).toEqual({ anchor: { rowIndex: 0, colIndex: 1 }, focus: { rowIndex: 0, colIndex: 2 } });
    const step2 = expandCellRange(step1, { rowIndex: 0, colIndex: 1 }, 'ArrowDown', 3, 4);
    expect(step2).toEqual({ anchor: { rowIndex: 0, colIndex: 1 }, focus: { rowIndex: 1, colIndex: 2 } });
    const clamped = expandCellRange(step2, { rowIndex: 0, colIndex: 1 }, 'ArrowRight', 3, 4);
    expect(clamped).toEqual({ anchor: { rowIndex: 0, colIndex: 1 }, focus: { rowIndex: 1, colIndex: 3 } });

    const mouseFocus = setCellRangeFocus(step1, { rowIndex: 0, colIndex: 0 }, { rowIndex: 2, colIndex: 0 }, 3, 4);
    expect(mouseFocus).toEqual({ anchor: { rowIndex: 0, colIndex: 1 }, focus: { rowIndex: 2, colIndex: 0 } });

    expect(resolveIdCellRange({ anchor: { rowId: 'r2', colId: 'c2' }, focus: { rowId: 'r1', colId: 'c1' } }, ['r1', 'r2'], ['c1', 'c2'])).toEqual({
      anchor: { rowIndex: 1, colIndex: 1 },
      focus: { rowIndex: 0, colIndex: 0 },
      bounds: { rowStart: 0, rowEnd: 1, colStart: 0, colEnd: 1 },
    });
    expect(resolveIdCellRange({ anchor: { rowId: 'missing', colId: 'c1' }, focus: { rowId: 'r1', colId: 'c1' } }, ['r1'], ['c1'])).toBeNull();

    expect(isEditableCellPropertyType('title')).toBe(false);
    expect(isEditableCellPropertyType('row-title')).toBe(false);
    expect(isEditableCellPropertyType('formula')).toBe(false);
    expect(isEditableCellPropertyType('createdTime')).toBe(false);
    expect(isEditableCellPropertyType('updatedTime')).toBe(false);
    for (const editableType of [
      'text',
      'number',
      'checkbox',
      'select',
      'multiSelect',
      'date',
      'datetime',
      'duration',
      'email',
      'phone',
      'url',
      'file',
      'image',
      'richText',
    ] as const) {
      expect(isEditableCellPropertyType(editableType)).toBe(true);
    }

    const matrix = [
      ['Alpha', '10', 'Line 1\nLine 2'],
      ['Beta', '20\tTabbed', 'Plain "quoted"'],
    ];
    expect(
      serializeCellRangeTsv(
        { rowStart: 0, rowEnd: 1, colStart: 0, colEnd: 2 },
        (r, c) => matrix[r]![c]!,
      ),
    ).toBe('Alpha\t10\t"Line 1\nLine 2"\nBeta\t"20\tTabbed"\t"Plain ""quoted"""');
  });

  it('supports mouse & keyboard cell range selection, calculated TSV copy (editable & readonly), atomic clear across editable types, single-step undo, persistence, and #357 protection in Origin DatabaseView', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    clearPropertyHistory();
    const clipboard = createClipboardMock();
    cleanups.push(clipboard.restore);

    const fixture = createSyntheticVault();
    const {
      vault,
      getApplyCount,
      dbId,
      rowAlphaId,
      rowBetaId,
      rowGammaId,
      alphaPath,
      betaPath,
      gammaPath,
      alphaCreated,
      betaCreated,
    } = fixture;

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () => {
      root.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    const table = await waitForSelector<HTMLTableElement>(host, 'table.db-table');

    const cellAt = (rowId: string, colId: string) =>
      table.querySelector<HTMLTableCellElement>(`tbody tr[data-row-id="${rowId}"] td[data-col-id="${colId}"]`)!;

    // 1. Keyboard Shift+Arrow selection from Score of Alpha -> right to Done, down to Beta
    const alphaScoreBtn = table.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]')!;
    await act(async () => {
      alphaScoreBtn.focus();
      dispatchKey(alphaScoreBtn, { key: 'ArrowRight', shiftKey: true });
    });
    await flushTicks(2);
    expect(cellAt(rowAlphaId, 'score').dataset.cellSelected).toBe('true');
    expect(cellAt(rowAlphaId, 'score').dataset.cellAnchor).toBe('true');
    expect(cellAt(rowAlphaId, 'done').dataset.cellSelected).toBe('true');
    expect(cellAt(rowAlphaId, 'done').dataset.cellFocus).toBe('true');
    expect(document.activeElement).not.toBe(document.body);
    expect(table.contains(document.activeElement)).toBe(true);
    expect(host.querySelector('.db-bulk-bar')).toBeNull();

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    });
    await flushTicks(2);
    expect(table.querySelectorAll('td[data-cell-selected="true"]').length).toBe(4);
    expect(cellAt(rowBetaId, 'score').dataset.cellSelected).toBe('true');
    expect(cellAt(rowBetaId, 'done').dataset.cellSelected).toBe('true');

    // Escape clears range selection without dropping focus to document.body
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(table.querySelectorAll('td[data-cell-selected="true"]').length).toBe(0);
    expect(document.activeElement).not.toBe(document.body);
    expect(table.contains(document.activeElement)).toBe(true);

    // 2. Mouse Shift+Click selection: Title of Alpha -> Created (formula + createdTime included) of Beta
    await act(async () => {
      cellAt(rowAlphaId, 'title').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      cellAt(rowAlphaId, 'title').focus();
    });
    await flushTicks(1);
    await act(async () => {
      cellAt(rowBetaId, 'created').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }),
      );
      cellAt(rowBetaId, 'created').dispatchEvent(
        new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushTicks(2);
    // 2 rows * 16 columns (title + 15 props) = 32 cells
    expect(table.querySelectorAll('td[data-cell-selected="true"]').length).toBe(32);

    // Copy TSV (Ctrl+C) including calculated formula (10*2+150=170, 25*2+150=200) & createdTime
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
    });
    await flushTicks(2);
    expect(clipboard.writes.length).toBe(1);
    const copiedLines = clipboard.writes[0]!.split('\n');
    expect(copiedLines.length).toBe(2);
    const row1Cols = copiedLines[0]!.split('\t');
    const row2Cols = copiedLines[1]!.split('\t');
    expect(row1Cols[0]).toBe('Alpha');
    expect(row1Cols[1]).toBe('Alpha note');
    expect(row1Cols[2]).toBe('10');
    expect(row1Cols[14]).toBe('170'); // formula rollup + arithmetic
    expect(row1Cols[15]).toBe(formatTimestampDisplay(alphaCreated, 'en', 'UTC'));
    expect(row2Cols[0]).toBe('Beta');
    expect(row2Cols[14]).toBe('200');
    expect(row2Cols[15]).toBe(formatTimestampDisplay(betaCreated, 'en', 'UTC'));

    // Also verify native copy event fallback sets clipboardData
    const copyData = new Map<string, string>();
    const nativeCopy = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(nativeCopy, 'clipboardData', {
      value: { setData: (type: string, val: string) => copyData.set(type, val) },
    });
    await act(async () => {
      document.activeElement!.dispatchEvent(nativeCopy);
    });
    expect(nativeCopy.defaultPrevented).toBe(true);
    expect(copyData.get('text/plain')).toBe(clipboard.writes[0]);
    expect(copyData.get('text/html')).toContain('data-morrow-grid-clipboard=');

    const originEditor = document.createElement('input');
    cellAt(rowAlphaId, 'notes').append(originEditor);
    originEditor.focus();
    originEditor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'に' }));
    const pasteIntoOriginEditor = clipboardEvent('paste', { 'text/plain': 'editor text' });
    const editorPasteWritesBefore = getApplyCount();
    await act(async () => {
      originEditor.dispatchEvent(pasteIntoOriginEditor);
    });
    expect(pasteIntoOriginEditor.defaultPrevented).toBe(false);
    expect(getApplyCount()).toBe(editorPasteWritesBefore);
    originEditor.remove();

    // 2a. One native paste event carries TSV and metadata from the same snapshot.
    const originPaste = typedClipboardText([[
      { type: 'text', value: null, display: '' },
      { type: 'number', value: 0, display: '0' },
      { type: 'checkbox', value: false, display: 'false' },
      { type: 'select', value: 'Open', display: 'Open' },
      { type: 'multiSelect', value: ['UI'], display: 'UI' },
    ]]);
    await act(async () => {
      cellAt(rowBetaId, 'notes').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      cellAt(rowBetaId, 'notes').focus();
    });
    await flushTicks(1);
    const pasteWritesBefore = getApplyCount();
    const paste = clipboardEvent('paste', { 'text/plain': originPaste.text, 'text/html': originPaste.html });
    await act(async () => {
      cellAt(rowBetaId, 'notes').dispatchEvent(paste);
    });
    await flushTicks(5);
    expect(paste.defaultPrevented).toBe(true);
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBeUndefined();
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(0);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(false);
    expect(session.getState().pages[rowBetaId]!.properties.status).toBe('opt-open');
    expect(session.getState().pages[rowBetaId]!.properties.labels).toEqual(['tag-b']);
    expect(getApplyCount()).toBe(pasteWritesBefore + 1);
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    await flushTicks(4);
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('Beta note');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowBetaId]!.properties.status).toBe('opt-done');

    // A late invalid cell and a protected row both reject the whole paste without writes or undo.
    const invalidOriginPaste = typedClipboardText([[
      { type: 'number', value: 0, display: '0' },
      { type: 'text', value: 'not a checkbox', display: 'not a checkbox' },
    ]]);
    const pasteWritesBeforeInvalid = getApplyCount();
    await act(async () => {
      cellAt(rowBetaId, 'score').dispatchEvent(
        clipboardEvent('paste', { 'text/plain': invalidOriginPaste.text, 'text/html': invalidOriginPaste.html }),
      );
    });
    await flushTicks(2);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(getApplyCount()).toBe(pasteWritesBeforeInvalid);
    await act(async () => {
      expect(stepProperties('undo')).toBe(false);
    });

    const protectedFill = typedClipboardText([[{ type: 'text', value: 'Protected overwrite', display: 'Protected overwrite' }]]);
    session.unreadable.add(rowBetaId);
    session.protectedReasons.set(rowBetaId, 'Protected synthetic paste row (#386)');
    const pasteWritesBeforeProtected = getApplyCount();
    await act(async () => {
      cellAt(rowAlphaId, 'notes').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      cellAt(rowAlphaId, 'notes').focus();
      cellAt(rowBetaId, 'notes').dispatchEvent(new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }));
      cellAt(rowBetaId, 'notes').dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }));
    });
    await flushTicks(1);
    await act(async () => {
      cellAt(rowBetaId, 'notes').dispatchEvent(
        clipboardEvent('paste', { 'text/plain': protectedFill.text, 'text/html': protectedFill.html }),
      );
    });
    await flushTicks(2);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Alpha note');
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('Beta note');
    expect(getApplyCount()).toBe(pasteWritesBeforeProtected);
    session.unreadable.delete(rowBetaId);
    session.protectedReasons.delete(rowBetaId);

    // List-valued formula output uses the same formatted text in the grid clipboard path.
    await act(async () => {
      cellAt(rowAlphaId, 'mixed').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, bubbles: true }),
      );
      cellAt(rowAlphaId, 'mixed').focus();
      cellAt(rowBetaId, 'mixed').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }),
      );
      cellAt(rowBetaId, 'mixed').dispatchEvent(
        new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushTicks(2);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
    });
    await flushTicks(2);
    expect(clipboard.writes.at(-1)).toBe('0, false, null, 1.5\n0, false, null, 1.5');

    // 3. Mouse drag selection (pointerdown + pointermove + pointerup) on Notes..Summary of Alpha..Beta
    await act(async () => {
      cellAt(rowAlphaId, 'notes').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      cellAt(rowBetaId, 'summary').dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await flushTicks(2);
    // 2 rows * 12 editable columns (notes..summary) = 24 cells
    expect(table.querySelectorAll('td[data-cell-selected="true"]').length).toBe(24);
    expect(cellAt(rowAlphaId, 'notes').dataset.cellAnchor).toBe('true');
    expect(cellAt(rowBetaId, 'summary').dataset.cellFocus).toBe('true');

    // Re-select full span including title, editable columns, formula, and createdTime, then press Delete
    await act(async () => {
      cellAt(rowAlphaId, 'title').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      cellAt(rowBetaId, 'created').dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await flushTicks(2);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Delete' });
    });
    await flushTicks(6);

    // Editable fields in Alpha & Beta are cleared, while title, formula (now 0*2+150=150), createdTime, and Gamma stay intact
    const alphaAfterDelete = session.getState().pages[rowAlphaId]!;
    const betaAfterDelete = session.getState().pages[rowBetaId]!;
    expect(alphaAfterDelete.title).toBe('Alpha');
    expect(betaAfterDelete.title).toBe('Beta');
    expect(alphaAfterDelete.createdAt).toBe(alphaCreated);
    expect(betaAfterDelete.createdAt).toBe(betaCreated);
    for (const propId of [
      'notes',
      'score',
      'done',
      'status',
      'labels',
      'due',
      'meeting',
      'estimate',
      'contact',
      'link',
      'attachment',
      'summary',
    ]) {
      expect(alphaAfterDelete.properties[propId]).toBeUndefined();
      expect(betaAfterDelete.properties[propId]).toBeUndefined();
    }
    // Gamma outside selection is untouched
    expect(session.getState().pages[rowGammaId]!.properties.notes).toBe('Gamma keep');
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    // Focus preserved inside table
    expect(document.activeElement).not.toBe(document.body);
    expect(table.contains(document.activeElement)).toBe(true);

    // Persistence check after flush & reopen
    await session.flush();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    expect(reopened.value.getState().pages[rowAlphaId]!.properties.notes).toBeUndefined();
    expect(reopened.value.getState().pages[rowAlphaId]!.title).toBe('Alpha');
    expect(vault.text(alphaPath)).toContain('# Keep row comment & anchor #380');
    expect(vault.text(alphaPath)).toContain('mirror: *rowAnchor');
    await reopened.value.close();

    // 4. SINGLE Undo (Ctrl+Z) restores ALL 24+ cleared cells across Alpha and Beta atomically!
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(6);
    const alphaRestored = session.getState().pages[rowAlphaId]!;
    const betaRestored = session.getState().pages[rowBetaId]!;
    expect(alphaRestored.properties.notes).toBe('Alpha note');
    expect(alphaRestored.properties.score).toBe(10);
    expect(alphaRestored.properties.done).toBe(true);
    expect(alphaRestored.properties.status).toBe('opt-open');
    expect(alphaRestored.properties.labels).toEqual(['tag-a', 'tag-b']);
    expect(alphaRestored.properties.due).toBe('2026-05-01');
    expect(alphaRestored.properties.estimate).toBe(5400);
    expect(alphaRestored.properties.attachment).toBe('attachments/spec.pdf');
    expect(alphaRestored.properties.summary).toBe('Alpha **rich** summary');
    expect(betaRestored.properties.notes).toBe('Beta note');
    expect(betaRestored.properties.score).toBe(25);
    expect(betaRestored.properties.done).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(table.contains(document.activeElement)).toBe(true);

    // Backspace also clears in one step and single stepProperties('undo') restores it
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Backspace' });
    });
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBeUndefined();
    expect(session.getState().pages[rowBetaId]!.properties.score).toBeUndefined();
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);

    // 5. Protected row (#357) in range refuses entire batch without partial changes
    await session.flush();
    const alphaBytesBeforeProtected = vault.text(alphaPath);
    const betaBytesBeforeProtected = vault.text(betaPath);
    const gammaBytesBeforeProtected = vault.text(gammaPath);
    const writesBeforeProtected = getApplyCount();
    session.unreadable.add(rowBetaId);
    session.protectedReasons.set(rowBetaId, 'Protected synthetic row (#357)');
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Delete' });
    });
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(getApplyCount()).toBe(writesBeforeProtected);
    expect(vault.text(alphaPath)).toBe(alphaBytesBeforeProtected);
    expect(vault.text(betaPath)).toBe(betaBytesBeforeProtected);
    expect(vault.text(gammaPath)).toBe(gammaBytesBeforeProtected);
    session.unreadable.delete(rowBetaId);
    session.protectedReasons.delete(rowBetaId);

    // 6. Readonly DatabaseView: Copy TSV works, Delete refuses safely with 0 writes
    await act(async () => {
      root.render(createElement(LiveDatabaseView, { id: dbId, editable: false }));
    });
    await flushTicks(4);
    const readonlyTable = await waitForSelector<HTMLTableElement>(host, 'table.db-table');
    const roCellAlphaScore = readonlyTable.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowAlphaId}"] td[data-col-id="score"]`,
    )!;
    const roCellBetaTotal = readonlyTable.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowBetaId}"] td[data-col-id="total"]`,
    )!;
    await act(async () => {
      roCellAlphaScore.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      roCellAlphaScore.focus();
      roCellBetaTotal.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }),
      );
      roCellBetaTotal.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }));
    });
    await flushTicks(2);
    const writesBeforeReadonly = getApplyCount();
    const writesCountBeforeCopy = clipboard.writes.length;
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
      dispatchKey(document.activeElement!, { key: 'Delete' });
    });
    await flushTicks(4);
    expect(clipboard.writes.length).toBe(writesCountBeforeCopy + 1);
    expect(clipboard.writes.at(-1)!).toContain('170');
    expect(clipboard.writes.at(-1)!).toContain('200');
    expect(getApplyCount()).toBe(writesBeforeReadonly);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    const readonlyPasteWrites = getApplyCount();
    const readonlyPaste = clipboardEvent('paste', { 'text/plain': '0' });
    await act(async () => {
      roCellAlphaScore.dispatchEvent(readonlyPaste);
    });
    expect(readonlyPaste.defaultPrevented).toBe(true);
    expect(getApplyCount()).toBe(readonlyPasteWrites);
  });

  it('supports mouse & keyboard cell range selection, calculated TSV copy (editable & readonly), atomic clear across editable types, single-step undo, and focus conservation in PolarisDadosView', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const clipboard = createClipboardMock();
    cleanups.push(clipboard.restore);

    const fixture = createSyntheticVault();
    const {
      vault,
      getApplyCount,
      dbId,
      rowAlphaId,
      rowBetaId,
      rowGammaId,
      hostId,
      alphaPath,
      alphaCreated,
      betaCreated,
    } = fixture;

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
    const lvRoot = await waitForSelector<HTMLElement>(noteHost, '.polaris-dados-linked-provider-root');
    await waitForSelector<HTMLTableElement>(lvRoot, 'table.polaris-dados-grid');
    const getLvTable = () => lvRoot.querySelector<HTMLTableElement>('table.polaris-dados-grid')!;

    const lvCellAt = (rowId: string, colId: string) =>
      getLvTable().querySelector<HTMLTableCellElement>(
        `tbody tr[data-row-id="${rowId}"] td[data-col-id="${colId}"]`,
      )!;

    // 1. Keyboard Shift+Arrow selection starting from Score of Alpha
    const scoreEditBtn = lvCellAt(rowAlphaId, 'score').querySelector<HTMLButtonElement>('button[data-action="edit"]')!;
    await act(async () => {
      scoreEditBtn.focus();
      dispatchKey(scoreEditBtn, { key: 'ArrowRight', shiftKey: true });
    });
    await flushTicks(2);
    expect(lvCellAt(rowAlphaId, 'score').dataset.cellSelected).toBe('true');
    expect(lvCellAt(rowAlphaId, 'done').dataset.cellSelected).toBe('true');
    expect(lvRoot.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    });
    await flushTicks(2);
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(4);
    expect(lvCellAt(rowBetaId, 'done').dataset.cellSelected).toBe('true');

    // Escape clears range while keeping focus on cell
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(0);
    expect(getLvTable().contains(document.activeElement)).toBe(true);

    // #377 first-key editing still works when single cell button is focused after Escape
    const restoredScoreBtn = lvCellAt(rowAlphaId, 'score').querySelector<HTMLButtonElement>(
      'button[data-action="edit"]',
    )!;
    await act(async () => {
      restoredScoreBtn.focus();
      dispatchKey(restoredScoreBtn, { key: '7' });
    });
    await flushTicks(2);
    const numInput = getLvTable().querySelector<HTMLInputElement>('input[data-field="score"]')!;
    expect(numInput.value).toBe('7');
    await act(async () => {
      dispatchKey(numInput, { key: 'Escape' });
    });
    await flushTicks(2);

    // 2. Mouse Shift+Click across row-title..created on Alpha..Beta and Copy TSV (including formula + createdTime)
    await act(async () => {
      lvCellAt(rowAlphaId, POLARIS_DADOS_ROW_TITLE_COLUMN).dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, bubbles: true }),
      );
      lvCellAt(rowAlphaId, POLARIS_DADOS_ROW_TITLE_COLUMN).focus();
      lvCellAt(rowBetaId, 'created').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }),
      );
      lvCellAt(rowBetaId, 'created').dispatchEvent(
        new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushTicks(2);
    // 2 rows * 15 columns = 30 cells
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(30);

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
    });
    await flushTicks(2);
    expect(clipboard.writes.length).toBe(1);
    const lvLines = clipboard.writes[0]!.split('\n');
    expect(lvLines.length).toBe(2);
    const lvRow1 = lvLines[0]!.split('\t');
    const lvRow2 = lvLines[1]!.split('\t');
    expect(lvRow1[0]).toBe('Alpha');
    expect(lvRow1[1]).toBe('Alpha note');
    expect(lvRow1[2]).toBe('10');
    expect(lvRow1[13]).toBe('170'); // formula rollup + arithmetic
    expect(lvRow1[14]).toBe(formatTimestampDisplay(alphaCreated, 'en', 'UTC'));
    expect(lvRow2[0]).toBe('Beta');
    expect(lvRow2[13]).toBe('200');
    expect(lvRow2[14]).toBe(formatTimestampDisplay(betaCreated, 'en', 'UTC'));

    await act(async () => {
      lvCellAt(rowAlphaId, 'mixed').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, bubbles: true }),
      );
      lvCellAt(rowAlphaId, 'mixed').focus();
      lvCellAt(rowBetaId, 'mixed').dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }),
      );
      lvCellAt(rowBetaId, 'mixed').dispatchEvent(
        new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushTicks(2);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
    });
    await flushTicks(2);
    expect(clipboard.writes.at(-1)).toBe('0, false, null, 1.5\n0, false, null, 1.5');

    const linkedNativeCopy = clipboardEvent('copy');
    await act(async () => {
      document.activeElement!.dispatchEvent(linkedNativeCopy);
    });
    const nativeCopyData = (linkedNativeCopy as ClipboardEvent & { testClipboardData: Map<string, string> })
      .testClipboardData;
    expect(nativeCopyData.get('text/plain')).toBe(clipboard.writes.at(-1));
    expect(nativeCopyData.get('text/html')).toContain('data-morrow-grid-clipboard=');

    const linkedEditor = document.createElement('input');
    lvCellAt(rowAlphaId, 'notes').append(linkedEditor);
    linkedEditor.focus();
    linkedEditor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'に' }));
    const pasteIntoLinkedEditor = clipboardEvent('paste', { 'text/plain': 'editor text' });
    const linkedEditorWritesBefore = getApplyCount();
    await act(async () => {
      linkedEditor.dispatchEvent(pasteIntoLinkedEditor);
    });
    expect(pasteIntoLinkedEditor.defaultPrevented).toBe(false);
    expect(getApplyCount()).toBe(linkedEditorWritesBefore);
    linkedEditor.remove();

    // Same-event typed paste converts values in PolarisDadosView and creates one undo entry.
    const linkedPaste = typedClipboardText([[
      { type: 'number', value: 0, display: '0' },
      { type: 'checkbox', value: true, display: 'true' },
      { type: 'select', value: 'Open', display: 'Open' },
    ]]);
    await act(async () => {
      lvCellAt(rowBetaId, 'score').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
      lvCellAt(rowBetaId, 'score').focus();
    });
    await flushTicks(1);
    const linkedPasteWritesBefore = getApplyCount();
    const linkedPasteEvent = clipboardEvent('paste', { 'text/plain': linkedPaste.text, 'text/html': linkedPaste.html });
    await act(async () => {
      lvCellAt(rowBetaId, 'score').dispatchEvent(linkedPasteEvent);
    });
    await flushTicks(6);
    expect(linkedPasteEvent.defaultPrevented).toBe(true);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(0);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(true);
    expect(session.getState().pages[rowBetaId]!.properties.status).toBe('opt-open');
    expect(getApplyCount()).toBe(linkedPasteWritesBefore + 1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(false);
    expect(session.getState().pages[rowBetaId]!.properties.status).toBe('opt-done');

    const invalidLinkedPasteWrites = getApplyCount();
    const invalidLinkedPaste = clipboardEvent('paste', { 'text/plain': '0\tnot-a-boolean' });
    await act(async () => {
      lvCellAt(rowBetaId, 'score').dispatchEvent(invalidLinkedPaste);
    });
    await flushTicks(2);
    expect(getApplyCount()).toBe(invalidLinkedPasteWrites);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(false);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(2);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(false);

    // Portable empty TSV clears a filled number cell through the scoped internal batch route.
    const emptyNumberPasteWrites = getApplyCount();
    const emptyNumberPaste = clipboardEvent('paste', { 'text/plain': '""' });
    await act(async () => {
      lvCellAt(rowBetaId, 'score').dispatchEvent(emptyNumberPaste);
    });
    await flushTicks(6);
    expect(emptyNumberPaste.defaultPrevented).toBe(true);
    expect(getApplyCount()).toBe(emptyNumberPasteWrites + 1);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBeUndefined();
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);

    // 3. Mouse drag over Alpha..Beta and atomic Delete clear (preserving row-title, formula, createdTime, and Gamma)
    await act(async () => {
      lvCellAt(rowAlphaId, POLARIS_DADOS_ROW_TITLE_COLUMN).dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, bubbles: true }),
      );
      lvCellAt(rowBetaId, 'created').dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await flushTicks(2);
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(30);

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Delete' });
    });
    await flushTicks(6);

    const lvAlphaCleared = session.getState().pages[rowAlphaId]!;
    const lvBetaCleared = session.getState().pages[rowBetaId]!;
    expect(lvAlphaCleared.title).toBe('Alpha');
    expect(lvBetaCleared.title).toBe('Beta');
    expect(lvAlphaCleared.createdAt).toBe(alphaCreated);
    expect(lvBetaCleared.createdAt).toBe(betaCreated);
    for (const propId of [
      'notes',
      'score',
      'done',
      'status',
      'labels',
      'due',
      'meeting',
      'estimate',
      'contact',
      'link',
      'attachment',
      'summary',
    ]) {
      expect(lvAlphaCleared.properties[propId]).toBeUndefined();
      expect(lvBetaCleared.properties[propId]).toBeUndefined();
    }
    expect(session.getState().pages[rowGammaId]!.properties.notes).toBe('Gamma keep');
    expect(lvRoot.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    // 4. Single Ctrl+Z restores ALL cleared cells in ONE atomic step, and Ctrl+Shift+Z redoes it
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Alpha note');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowAlphaId]!.properties.done).toBe(true);
    expect(session.getState().pages[rowAlphaId]!.properties.status).toBe('opt-open');
    expect(session.getState().pages[rowAlphaId]!.properties.labels).toEqual(['tag-a', 'tag-b']);
    expect(session.getState().pages[rowAlphaId]!.properties.summary).toBe('Alpha **rich** summary');
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('Beta note');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    expect(session.getState().pages[rowBetaId]!.properties.done).toBe(false);
    expect(lvRoot.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true, shiftKey: true });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBeUndefined();
    expect(session.getState().pages[rowBetaId]!.properties.score).toBeUndefined();

    // Undo once more so Alpha/Beta return to initial values cleanly
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'z', ctrlKey: true });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);

    // Persistence check after clearing with Backspace, flushing, and reopening
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Backspace' });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBeUndefined();
    await session.flush();
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    expect(reopened.value.getState().pages[rowAlphaId]!.properties.notes).toBeUndefined();
    expect(vault.text(alphaPath)).toContain('# Keep row comment & anchor #380');
    await reopened.value.close();

    // 5. Standalone readonly PolarisDadosView mount: Copy TSV works, Delete refuses safely
    const roHost = document.createElement('div');
    document.body.append(roHost);
    const controller = new AbortController();
    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !controller.signal.aborted,
      isProviderActive: () => true,
      isHostReadonly: () => true,
      registerCleanup: (fn) => controller.signal.addEventListener('abort', fn, { once: true }),
    });
    cleanups.push(() => {
      controller.abort();
      roHost.remove();
    });

    await act(async () => {
      mountPolarisDados({
        element: roHost,
        databaseId: dbId,
        editable: false,
        locale: 'en',
        signal: controller.signal,
        data: dataApi,
      });
    });
    const roTable = await waitForSelector<HTMLTableElement>(roHost, 'table.polaris-dados-grid');
    const roScoreCell = roTable.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowGammaId}"] td[data-col-id="score"]`,
    )!;
    const roTotalCell = roTable.querySelector<HTMLTableCellElement>(
      `tbody tr[data-row-id="${rowGammaId}"] td[data-col-id="total"]`,
    )!;
    await act(async () => {
      roScoreCell.focus();
      dispatchKey(roScoreCell, { key: 'ArrowRight', shiftKey: true });
    });
    // Step right across columns to select up to total via Shift+Click
    await act(async () => {
      roTotalCell.dispatchEvent(new PointerEvent('pointerdown', { button: 0, shiftKey: true, bubbles: true }));
      roTotalCell.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true, cancelable: true }));
    });
    await flushTicks(2);
    const writesBeforeRo = getApplyCount();
    const copyCountBeforeRo = clipboard.writes.length;
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'c', ctrlKey: true });
      dispatchKey(document.activeElement!, { key: 'Delete' });
    });
    await flushTicks(4);
    expect(clipboard.writes.length).toBe(copyCountBeforeRo + 1);
    expect(clipboard.writes.at(-1)!).toContain('99');
    expect(clipboard.writes.at(-1)!).toContain('198');
    expect(getApplyCount()).toBe(writesBeforeRo);
    expect(session.getState().pages[rowGammaId]!.properties.score).toBe(99);
    const readonlyProviderPasteWrites = getApplyCount();
    const readonlyProviderPaste = clipboardEvent('paste', { 'text/plain': '0' });
    await act(async () => {
      roScoreCell.dispatchEvent(readonlyProviderPaste);
    });
    expect(readonlyProviderPaste.defaultPrevented).toBe(true);
    expect(getApplyCount()).toBe(readonlyProviderPasteWrites);
  });

  it('preserves focus in clipboard fallback, keeps BulkEdit & DraftInput intact, enforces session clearPilotDataCells guards, and provides pt/en/es messages', async () => {
    // 1. Clipboard fallback without navigator.clipboard preserves activeElement
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.textContent = 'Cell Anchor';
    document.body.append(focusBtn);
    focusBtn.focus();
    const fallbackEvents: string[] = [];
    const onDocCopy = (event: ClipboardEvent) => {
      if (event.clipboardData) {
        fallbackEvents.push(event.clipboardData.getData('text/plain'));
      }
    };
    document.addEventListener('copy', onDocCopy);
    try {
      await copyPlainTextToClipboard('Alpha\t10\nBeta\t25', document);
      expect(document.activeElement).toBe(focusBtn);
    } finally {
      document.removeEventListener('copy', onDocCopy);
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
      focusBtn.remove();
    }

    // 2. Translations pt/en/es
    for (const loc of ['pt', 'en', 'es'] as const) {
      expect(t('database.cellsCopied', { count: 4 }, loc)).toContain('4');
      expect(t('database.cellsCleared', { count: 4 }, loc)).toContain('4');
      expect(t('database.protectedRangeRefused', undefined, loc).length).toBeGreaterThan(5);
      expect(t('database.readonlyRangeRefused', undefined, loc).length).toBeGreaterThan(5);
      expect(t('database.pasteRefused', undefined, loc).length).toBeGreaterThan(5);
      expect(providerMessages(loc).cellsCopied(3)).toContain('3');
      expect(providerMessages(loc).cellsCleared(3)).toContain('3');
      expect(providerMessages(loc).cellsPasted(3)).toContain('3');
      expect(providerMessages(loc).pasteRefused.length).toBeGreaterThan(5);
    }

    // 3. Session clearPilotDataCells guards (stale revision, #357 protection, all-empty no-op) + BulkEdit coexistence
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId, rowGammaId } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const rev = session.pilotDataRevision(dbId);
    const staleRes = session.clearPilotDataCells({
      databaseId: dbId,
      cells: [{ rowId: rowAlphaId, propertyId: 'notes' }],
      expectedRevision: '00000000-0000-0000-0000-000000000000:r999',
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) expect(staleRes.code).toBe('stale-revision');

    session.unreadable.add(rowBetaId);
    session.protectedReasons.set(rowBetaId, 'Protected row #357');
    const protectedRes = session.clearPilotDataCells({
      databaseId: dbId,
      cells: [
        { rowId: rowAlphaId, propertyId: 'notes' },
        { rowId: rowBetaId, propertyId: 'notes' },
      ],
      expectedRevision: rev,
    });
    expect(protectedRes.ok).toBe(false);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Alpha note');
    const protectedPasteRes = session.applyPilotDataCells({
      databaseId: dbId,
      cells: [
        { rowId: rowAlphaId, propertyId: 'score', value: 0 },
        { rowId: rowBetaId, propertyId: 'score', value: 0 },
      ],
      expectedRevision: rev,
    });
    expect(protectedPasteRes.ok).toBe(false);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(25);
    session.unreadable.delete(rowBetaId);
    session.protectedReasons.delete(rowBetaId);

    const noopRes = session.clearPilotDataCells({
      databaseId: dbId,
      cells: [{ rowId: rowGammaId, propertyId: 'status' }],
      expectedRevision: session.pilotDataRevision(dbId),
    });
    expect(noopRes).toEqual({
      ok: true,
      clearedCount: 0,
      revision: session.pilotDataRevision(dbId),
    });

    // BulkEdit row checkbox + DraftInput 1x1 Delete safety in DatabaseView
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    await act(async () => {
      root.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    const table = await waitForSelector<HTMLTableElement>(host, 'table.db-table');
    const rowCheckbox = table.querySelector<HTMLInputElement>(
      `tbody tr[data-row-id="${rowAlphaId}"] input.db-row-checkbox`,
    )!;
    await act(async () => {
      rowCheckbox.click();
    });
    await flushTicks(2);
    expect(host.querySelector('.db-bulk-bar')).not.toBeNull();
    expect(table.querySelectorAll('td[data-cell-selected="true"]').length).toBe(0);

    // 1x1 focus on DraftInput: Delete does NOT clear whole cell via grid shortcut
    const notesInput = table.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')!;
    await act(async () => {
      notesInput.focus();
      dispatchKey(notesInput, { key: 'Delete' });
    });
    await flushTicks(2);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Alpha note');
  });

  it('supports first-key editing in DatabaseView after plain arrows and Shift+Arrows + Escape while preserving subsequent arrow navigation, and collapses 2x2 range on first-key in PolarisDadosView', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId, hostId } = fixture;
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
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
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

    const originTable = await waitForSelector<HTMLTableElement>(originHost, 'table.db-table');
    const lvRoot = await waitForSelector<HTMLElement>(noteHost, '.polaris-dados-linked-provider-root');
    await waitForSelector<HTMLTableElement>(lvRoot, 'table.polaris-dados-grid');
    const getLvTable = () => lvRoot.querySelector<HTMLTableElement>('table.polaris-dados-grid')!;

    const originCellAt = (rowId: string, colId: string) =>
      originTable.querySelector<HTMLTableCellElement>(
        `tbody tr[data-row-id="${rowId}"] td[data-col-id="${colId}"]`,
      )!;

    // 1. Plain arrow navigation on Origin DatabaseView:
    // Start on Score of Alpha button -> ArrowLeft -> Notes <td> -> ArrowRight -> Score of Alpha button -> '7'
    const alphaScoreBtn = originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]')!;
    await act(async () => {
      alphaScoreBtn.focus();
      dispatchKey(alphaScoreBtn, { key: 'ArrowLeft' });
    });
    await flushTicks(2);
    expect(document.activeElement).toBe(originCellAt(rowAlphaId, 'notes'));

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowRight' });
    });
    await flushTicks(2);
    expect(document.activeElement).toBe(
      originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]'),
    );

    // First-key '7' on Score button, commit, then subsequent ArrowRight without Shift continues navigating
    await act(async () => {
      dispatchKey(document.activeElement!, { key: '7' });
    });
    await flushTicks(2);
    const alphaScoreInput = await waitForSelector<HTMLInputElement>(
      originTable,
      'input[aria-label="Score of Alpha"]',
    );
    expect(alphaScoreInput.value).toBe('7');
    await act(async () => {
      dispatchKey(alphaScoreInput, { key: 'Enter' });
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(7);

    // ArrowRight -> Done of Alpha, then Shift+ArrowLeft + Shift+ArrowDown -> 2x2 range ending on Score of Beta -> Escape
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowRight' });
    });
    await flushTicks(1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowLeft', shiftKey: true });
    });
    await flushTicks(1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    });
    await flushTicks(2);
    expect(originTable.querySelectorAll('td[data-cell-selected="true"]').length).toBe(4);
    expect(originCellAt(rowBetaId, 'score').dataset.cellFocus).toBe('true');

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(originTable.querySelectorAll('td[data-cell-selected="true"]').length).toBe(0);
    // Focus returned to button on number cell after Escape
    expect(document.activeElement).toBe(
      originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Beta"]'),
    );

    // First-key '-' -> '-5' on Score of Beta, Enter, then plain ArrowUp navigates to Alpha Score
    await act(async () => {
      dispatchKey(document.activeElement!, { key: '-' });
    });
    await flushTicks(2);
    const betaScoreInput = await waitForSelector<HTMLInputElement>(
      originTable,
      'input[aria-label="Score of Beta"]',
    );
    expect(betaScoreInput.value).toBe('-');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(betaScoreInput, '-5');
      betaScoreInput.dispatchEvent(new Event('input', { bubbles: true }));
      dispatchKey(betaScoreInput, { key: 'Enter' });
    });
    await flushTicks(3);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(-5);

    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowUp' });
    });
    await flushTicks(2);
    expect(document.activeElement).toBe(
      originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]'),
    );

    // Shift+Arrows + Escape ending on text ('notes') and title ('title') cells, then 'A' first-key
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowLeft' }); // -> Notes of Alpha <td>
    });
    await flushTicks(1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowLeft', shiftKey: true }); // Title..Notes
    });
    await flushTicks(1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(document.activeElement).toBe(originCellAt(rowAlphaId, 'title'));

    // Plain arrow navigation still works from Title <td>
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowRight' });
    });
    await flushTicks(1);
    expect(document.activeElement).toBe(originCellAt(rowAlphaId, 'notes'));

    // First-key 'A' on Notes <td> focuses input, replaces displayed value with 'A' and places caret at end
    await act(async () => {
      const keyEvent = dispatchKey(document.activeElement!, { key: 'A' });
      expect(keyEvent.defaultPrevented).toBe(true);
    });
    await flushTicks(2);
    const notesInput = originTable.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')!;
    expect(document.activeElement).toBe(notesInput);
    expect(notesInput.value).toBe('A');
    expect(notesInput.selectionStart).toBe(1);
    await act(async () => {
      dispatchKey(notesInput, { key: 'Enter' });
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('A');

    // First-key 'A' on Title <td> focuses title input, seeds 'A' and commits on Enter
    await act(async () => {
      originCellAt(rowBetaId, 'title').focus();
    });
    await flushTicks(1);
    await act(async () => {
      const keyEvent = dispatchKey(document.activeElement!, { key: 'A' });
      expect(keyEvent.defaultPrevented).toBe(true);
    });
    await flushTicks(2);
    const betaTitleInput = originCellAt(rowBetaId, 'title').querySelector<HTMLInputElement>('input.db-title-input')!;
    expect(document.activeElement).toBe(betaTitleInput);
    expect(betaTitleInput.value).toBe('A');
    expect(betaTitleInput.selectionStart).toBe(1);
    await act(async () => {
      dispatchKey(betaTitleInput, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(session.getState().pages[rowBetaId]!.title).toBe('Beta');

    // 2. PolarisDadosView: first-key with 2x2 multi-cell range selected opens editor and collapses 4-cell highlight
    const lvNotesBtn = getLvTable().querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="notes"]`,
    )!;
    await act(async () => {
      lvNotesBtn.focus();
      dispatchKey(lvNotesBtn, { key: 'ArrowRight', shiftKey: true });
    });
    await flushTicks(1);
    await act(async () => {
      dispatchKey(document.activeElement!, { key: 'ArrowDown', shiftKey: true });
    });
    await flushTicks(2);
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(4);

    await act(async () => {
      const firstKey = dispatchKey(document.activeElement!, { key: '7' });
      expect(firstKey.defaultPrevented).toBe(true);
    });
    await flushTicks(2);
    const lvBetaScoreInput = await waitForSelector<HTMLInputElement>(
      lvRoot,
      `input[data-row-id="${rowBetaId}"][data-field="score"]`,
    );
    expect(lvBetaScoreInput.value).toBe('7');
    expect(document.activeElement).toBe(lvBetaScoreInput);
    expect(getLvTable().querySelectorAll('td[data-cell-selected="true"]').length).toBe(1);
  });
});
