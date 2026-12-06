// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { createDataApi } from '../plugins/dataApi';
import { createLinkedViewApi } from '../plugins/linkedViewApi';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

let sequence = 0;
const newId = () => `e003-relations-${++sequence}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id }: { id: string }) {
  const state = useWorkspace();
  const page = state.pages[id];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

async function flushTicks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function createRelatedFormulaVault(): MemoryVault {
  const linkedView = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'linked-related-formulas',
    sourceDatabaseId: 'source-db',
    title: 'Linked related formulas',
    columnOrder: [],
    filter: null,
  });
  const linkedListView = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'linked-related-formulas-list',
    sourceDatabaseId: 'source-db',
    title: 'Related formula list',
    columnOrder: [],
    filter: null,
    layout: 'list',
  });
  const sourceDatabase = `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: source-amount
      name: Amount
      type: number
    - id: source-notes
      name: Notes
      type: text
    - id: project-link
      name: Project
      type: relation
      relation: projects-db
      relationLimit: single
    - id: projected-balance
      name: Projected balance
      type: formula
      formula: 'thisRow.Project.Balance'
      formulaResultType: number
    - id: indexed-balance
      name: Indexed balance
      type: formula
      formula: 'thisRow.Project["Balance"]'
      formulaResultType: number
    - id: bracketed-project-balance
      name: Bracketed project balance
      type: formula
      formula: 'thisRow["Project"].Balance'
      formulaResultType: number
    - id: double-bracketed-project-balance
      name: Double-bracketed project balance
      type: formula
      formula: 'thisRow["Project"]["Balance"]'
      formulaResultType: number
    - id: indexed-amount
      name: Indexed amount
      type: formula
      formula: 'thisRow["Amount"]'
      formulaResultType: number
    - id: array-index
      name: Array index
      type: formula
      formula: 'List(7, 42)[1]'
      formulaResultType: number
    - id: array-numeric-string-index
      name: Array numeric-string index
      type: formula
      formula: 'List(7, 42)["1"]'
      formulaResultType: number
    - id: bound-balance
      name: Bound balance
      type: formula
      formula: 'thisRow.Project.Balance'
      formulaResultType: number
      formulaBindings:
        - start: 8
          end: 15
          source: Project
          kind: property
          databaseId: source-db
          propertyId: project-link
        - start: 16
          end: 23
          source: Balance
          kind: property
          databaseId: projects-db
          propertyId: project-balance
    - id: project-total
      name: Project total
      type: formula
      formula: 'Projects.Balance.Sum()'
      formulaResultType: number
      formulaBindings:
        - start: 0
          end: 8
          source: Projects
          kind: database
          databaseId: projects-db
        - start: 9
          end: 16
          source: Balance
          kind: property
          databaseId: projects-db
          propertyId: project-balance
    - id: named-project-total
      name: Named project total
      type: formula
      formula: 'Projects.Balance.Sum()'
      formulaResultType: number
  views:
    - id: table
      name: Table
      type: table
      columns: [source-amount, source-notes, project-link, projected-balance, indexed-balance, bracketed-project-balance, double-bracketed-project-balance, indexed-amount, array-index, array-numeric-string-index, bound-balance, project-total, named-project-total]
---
# Source
`;
  const projectsDatabase = `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: amount
      name: Amount
      type: number
    - id: project-balance
      name: Balance
      type: formula
      formula: 'prop("Amount") * 2'
      formulaResultType: number
  views: []
---
# Projects
`;
  const vault = new MemoryVault({
    'Source.md': sourceDatabase,
    'Source/Alpha.md': '---\nAmount: 5\nNotes: Original note\nProject: Client A\n---\nAlpha row\n',
    'Projects.md': projectsDatabase,
    'Projects/Client A.md': '---\nAmount: 21\n---\nClient A\n',
    'Report.md': `# Report\n\n${linkedView}\n`,
    'List report.md': `# List report

${linkedListView}
`,
    'Plain report.md': `# Plain report

${encodePolarisDadosViewMarker({
      version: 1,
      viewId: 'plain-view',
      sourceDatabaseId: 'source-db',
      title: 'Unrelated view',
      columnOrder: ['source-amount', 'source-notes'],
      filter: null,
      hiddenColumns: [
        'project-link',
        'projected-balance',
        'indexed-balance',
        'bracketed-project-balance',
        'double-bracketed-project-balance',
        'indexed-amount',
        'array-index',
        'array-numeric-string-index',
        'bound-balance',
        'project-total',
        'named-project-total',
      ],
    })}
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Source.md': { id: 'source-db', created: 1, order: 0 },
        'Source/Alpha.md': { id: 'source-row', parent: 'source-db', created: 2, order: 0 },
        'Projects.md': { id: 'projects-db', created: 3, order: 1 },
        'Projects/Client A.md': { id: 'client-a', parent: 'projects-db', created: 4, order: 0 },
        'Report.md': { id: 'report', created: 5, order: 2 },
        'List report.md': { id: 'list-report', created: 6, order: 3 },
        'Plain report.md': { id: 'plain-report', created: 7, order: 4 },
      },
    }),
  });
  return vault;
}

function mountRelatedFormulaViews(session: WorkspaceSession) {
  const originHost = document.createElement('div');
  const embedHost = document.createElement('div');
  const listHost = document.createElement('div');
  const plainHost = document.createElement('div');
  document.body.append(originHost, embedHost, listHost, plainHost);
  const originRoot = createRoot(originHost);
  const embedRoot = createRoot(embedHost);
  const listRoot = createRoot(listHost);
  const plainRoot = createRoot(plainHost);
  act(() => {
    originRoot.render(createElement(LiveDatabaseView, { id: 'source-db' }));
    embedRoot.render(
      createElement(PageEditor, {
        pageId: 'report',
        doc: session.getState().docs.report!,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }),
    );
    listRoot.render(
      createElement(PageEditor, {
        pageId: 'list-report',
        doc: session.getState().docs['list-report']!,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }),
    );
    plainRoot.render(
      createElement(PageEditor, {
        pageId: 'plain-report',
        doc: session.getState().docs['plain-report']!,
        editable: true,
        find: null,
        onExitTop: () => {},
        onDirty: () => {},
      }),
    );
  });
  let mounted = true;
  return {
    originHost,
    embedHost,
    listHost,
    plainHost,
    dispose() {
      if (!mounted) return;
      mounted = false;
      act(() => {
        originRoot.unmount();
        embedRoot.unmount();
        listRoot.unmount();
        plainRoot.unmount();
      });
      originHost.remove();
      embedHost.remove();
      listHost.remove();
      plainHost.remove();
    },
  };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('related formula projections in the source grid and linked view (#421)', () => {
  it('projects an unbound relation title in both surfaces and resolves explicitly bound references', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createRelatedFormulaVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const embedHost = document.createElement('div');
    document.body.append(originHost, embedHost);
    const originRoot = createRoot(originHost);
    const embedRoot = createRoot(embedHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        embedRoot.unmount();
      });
      originHost.remove();
      embedHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: 'source-db' }));
      embedRoot.render(
        createElement(PageEditor, {
          pageId: 'report',
          doc: session.getState().docs.report!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    await flushTicks(12);

    const originText = (columnId: string) =>
      originHost
        .querySelector<HTMLElement>(`tbody tr[data-row-id="source-row"] td[data-col-id="${columnId}"]`)
        ?.textContent?.trim();
    const embedText = (field: string) =>
      embedHost
        .querySelector<HTMLElement>(`tr[data-row-id="source-row"] td[data-field="${field}"]`)
        ?.textContent?.trim();

    for (const [columnId, field, value] of [
      ['projected-balance', 'projected-balance', '42'],
      ['indexed-balance', 'indexed-balance', '42'],
      ['bracketed-project-balance', 'bracketed-project-balance', '42'],
      ['double-bracketed-project-balance', 'double-bracketed-project-balance', '42'],
      ['indexed-amount', 'indexed-amount', '5'],
      ['array-index', 'array-index', '42'],
      ['array-numeric-string-index', 'array-numeric-string-index', '42'],
      ['bound-balance', 'bound-balance', '42'],
      ['project-total', 'project-total', '42'],
      ['named-project-total', 'named-project-total', '42'],
    ] as const) {
      expect(originText(columnId)).toBe(value);
      expect(embedText(field)).toBe(value);
    }
  }, 15_000);

  it('reacts to target edits and recovery without changing the source revision or a live linked draft (#422)', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createRelatedFormulaVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let session = opened.value;
    setSession(session);
    let sessionOpen = true;
    cleanups.push(() => {
      if (sessionOpen) void session.close();
    });

    const views = mountRelatedFormulaViews(session);
    cleanups.push(views.dispose);
    await flushTicks(12);

    const sourceFormulaValue = (propertyId: string) =>
      views.originHost.querySelector<HTMLElement>(
        `tr[data-row-id="source-row"] td[data-col-id="${propertyId}"]`,
      )?.querySelector('[data-value-kind], .formula-error')?.textContent?.trim();
    const linkedFormulaValue = (propertyId: string) =>
      views.embedHost
        .querySelector<HTMLElement>(`tr[data-row-id="source-row"] td[data-field="${propertyId}"]`)
        ?.querySelector('[data-value-kind]')?.textContent?.trim();
    const sourceValue = () => sourceFormulaValue('projected-balance');
    const linkedValue = () => linkedFormulaValue('projected-balance');
    const sourceDiagnostic = (propertyId = 'projected-balance') =>
      views.originHost
        .querySelector<HTMLElement>(
          `tr[data-row-id="source-row"] td[data-col-id="${propertyId}"] .formula-error`,
        )
        ?.getAttribute('title');
    const linkedDiagnostic = (propertyId = 'projected-balance') =>
      views.embedHost.querySelector<HTMLElement>(
        `tr[data-row-id="source-row"] td[data-field="${propertyId}"] details code`,
      )?.textContent;

    expect(sourceValue()).toBe('42');
    expect(linkedValue()).toBe('42');
    expect(sourceFormulaValue('named-project-total')).toBe('42');
    expect(linkedFormulaValue('named-project-total')).toBe('42');
    const unrelatedTable = views.plainHost.querySelector('table');
    expect(unrelatedTable).not.toBeNull();

    const sourceSnapshots: string[] = [];
    let disposeSourceApi = () => {};
    const sourceApi = createDataApi({
      session,
      ownerIsActive: () => true,
      isProviderActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: (cleanup) => {
        disposeSourceApi = cleanup;
      },
    });
    const stopSourceApi = sourceApi.subscribe('source-db', (snapshot) => {
      sourceSnapshots.push(snapshot.status === 'ready' ? snapshot.revision : snapshot.status);
    });
    cleanups.push(() => {
      stopSourceApi();
      disposeSourceApi();
    });
    const sourceRevision = sourceApi.snapshot('source-db');
    if (sourceRevision.status !== 'ready') throw new Error('expected a ready source snapshot');
    const viewApi = createLinkedViewApi({
      session,
      pageId: 'report',
      viewId: 'linked-related-formulas',
      sourceDatabaseId: 'source-db',
      mountGeneration: Symbol('formula-reactivity-test'),
      ownerIsActive: () => true,
      isMountGenerationActive: () => true,
      isHostReadonly: () => false,
      registerCleanup: () => {},
    });
    const initialView = viewApi.snapshot();
    if (initialView.status !== 'ready') throw new Error('expected a ready linked view');

    const noteEditButton = views.embedHost.querySelector<HTMLButtonElement>(
      'tr[data-row-id="source-row"] td[data-field="source-notes"] button[data-action="edit"]',
    );
    expect(noteEditButton).not.toBeNull();
    await act(async () => {
      noteEditButton!.click();
    });
    const draft = views.embedHost.querySelector<HTMLTextAreaElement>(
      'textarea[data-row-id="source-row"][data-field="source-notes"]',
    );
    expect(draft).not.toBeNull();
    await act(async () => {
      draft!.value = 'Draft note kept';
      draft!.dispatchEvent(new Event('input', { bubbles: true }));
      draft!.focus();
      draft!.setSelectionRange(3, 8);
    });
    const sourceRevisionBeforeTargetEdit = session.pilotDataRevision('source-db');
    const targetRevision = session.pilotDataRevision('projects-db');
    let patch: ReturnType<WorkspaceSession['patchPilotDataCell']> | undefined;
    await act(async () => {
      patch = session.patchPilotDataCell({
        databaseId: 'projects-db',
        rowId: 'client-a',
        propertyId: 'amount',
        value: 30,
        expectedRevision: targetRevision,
      });
    });
    if (!patch?.ok) throw new Error(patch?.message ?? 'target edit did not complete');
    const targetPatchRevision = patch.revision;
    await flushTicks(4);

    expect(sourceValue()).toBe('60');
    expect(linkedValue()).toBe('60');
    expect(views.embedHost.querySelector('textarea[data-field="source-notes"]')).toBe(draft);
    expect(document.activeElement).toBe(draft);
    expect(draft!.value).toBe('Draft note kept');
    expect(draft!.selectionStart).toBe(3);
    expect(draft!.selectionEnd).toBe(8);
    expect(session.pilotDataRevision('source-db')).toBe(sourceRevisionBeforeTargetEdit);
    expect(sourceApi.snapshot('source-db')).toMatchObject({ status: 'ready', revision: sourceRevision.revision });
    expect(sourceSnapshots).toHaveLength(1);
    expect(viewApi.snapshot()).toMatchObject({ status: 'ready', revision: initialView.revision });
    expect(views.plainHost.querySelector('table')).toBe(unrelatedTable);

    let undo: ReturnType<WorkspaceSession['pilotDataHistoryChange']> | undefined;
    await act(async () => {
      undo = session.pilotDataHistoryChange({
        databaseId: 'projects-db',
        direction: 'undo',
        expectedRevision: targetPatchRevision,
      });
    });
    if (!undo) throw new Error('target undo did not complete');
    expect(undo).toMatchObject({ ok: true, status: 'staged' });
    await flushTicks(4);
    expect(sourceValue()).toBe('42');
    expect(linkedValue()).toBe('42');
    expect(views.embedHost.querySelector('textarea[data-field="source-notes"]')).toBe(draft);
    expect(document.activeElement).toBe(draft);
    expect(sourceSnapshots).toHaveLength(1);

    await act(async () => {
      views.embedHost.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flushTicks(6);
    expect(session.getState().pages['source-row']!.properties['source-notes']).toBe('Draft note kept');
    expect(session.pilotDataRevision('source-db')).not.toBe(sourceRevisionBeforeTargetEdit);
    expect(viewApi.snapshot()).toMatchObject({ status: 'ready', revision: initialView.revision });

    const listFormulaValue = () =>
      views.listHost
        .querySelector<HTMLElement>(
          '[data-row-id="source-row"] .polaris-dados-record-value[data-field="projected-balance"]',
        )
        ?.querySelector('[data-value-kind]')?.textContent?.trim();
    expect(listFormulaValue()).toBe('42');
    const listNoteEdit = views.listHost.querySelector<HTMLButtonElement>(
      '[data-row-id="source-row"] .polaris-dados-record-value[data-field="source-notes"] button[data-action="edit"]',
    );
    expect(listNoteEdit).not.toBeNull();
    await act(async () => {
      listNoteEdit!.click();
    });
    const listDraft = views.listHost.querySelector<HTMLTextAreaElement>(
      'textarea[data-row-id="source-row"][data-field="source-notes"]',
    );
    expect(listDraft).not.toBeNull();
    await act(async () => {
      listDraft!.value = 'List draft kept';
      listDraft!.dispatchEvent(new Event('input', { bubbles: true }));
      listDraft!.focus();
      listDraft!.setSelectionRange(2, 6);
    });
    let listTargetPatch: ReturnType<WorkspaceSession['patchPilotDataCell']> | undefined;
    await act(async () => {
      listTargetPatch = session.patchPilotDataCell({
        databaseId: 'projects-db',
        rowId: 'client-a',
        propertyId: 'amount',
        value: 25,
        expectedRevision: session.pilotDataRevision('projects-db'),
      });
    });
    if (!listTargetPatch?.ok) throw new Error(listTargetPatch?.message ?? 'list target edit did not complete');
    const listTargetPatchRevision = listTargetPatch.revision;
    await flushTicks(4);
    expect(listFormulaValue()).toBe('50');
    expect(views.listHost.querySelector('textarea[data-field="source-notes"]')).toBe(listDraft);
    expect(document.activeElement).toBe(listDraft);
    expect(listDraft!.selectionStart).toBe(2);
    expect(listDraft!.selectionEnd).toBe(6);
    let listTargetUndo: ReturnType<WorkspaceSession['pilotDataHistoryChange']> | undefined;
    await act(async () => {
      listTargetUndo = session.pilotDataHistoryChange({
        databaseId: 'projects-db',
        direction: 'undo',
        expectedRevision: listTargetPatchRevision,
      });
    });
    if (!listTargetUndo) throw new Error('list target undo did not complete');
    await flushTicks(4);
    expect(listFormulaValue()).toBe('42');
    expect(views.listHost.querySelector('textarea[data-field="source-notes"]')).toBe(listDraft);
    await act(async () => {
      views.listHost.querySelector<HTMLButtonElement>('button[data-action="cancel"]')!.click();
    });
    await flushTicks(2);

    let rename: ReturnType<WorkspaceSession['execute']>;
    await act(async () => {
      rename = session.execute({ type: 'page.rename', id: 'client-a', title: 'Client B', now: Date.now() });
    });
    expect(rename!.ok).toBe(true);
    await flushTicks(4);
    expect(sourceValue()).toBe('Error');
    expect(linkedValue()).toBe('Formula error');
    expect(sourceDiagnostic()).toContain('unavailable row');
    expect(linkedDiagnostic()).toContain('unavailable row');

    await act(async () => {
      rename = session.execute({ type: 'page.rename', id: 'client-a', title: 'Client A', now: Date.now() });
    });
    expect(rename!.ok).toBe(true);
    await flushTicks(4);
    expect(sourceValue()).toBe('42');
    expect(linkedValue()).toBe('42');
    expect(views.plainHost.querySelector('table')).toBe(unrelatedTable);

    await act(async () => {
      rename = session.execute({ type: 'page.rename', id: 'projects-db', title: 'Renamed Projects', now: Date.now() });
    });
    expect(rename!.ok).toBe(true);
    await flushTicks(4);
    expect(sourceFormulaValue('named-project-total')).toBe('Error');
    expect(linkedFormulaValue('named-project-total')).toBe('Formula error');
    expect(sourceDiagnostic('named-project-total')).toContain('Projects');
    expect(linkedDiagnostic('named-project-total')).toContain('Projects');

    await act(async () => {
      rename = session.execute({ type: 'page.rename', id: 'projects-db', title: 'Projects', now: Date.now() });
    });
    expect(rename!.ok).toBe(true);
    await flushTicks(4);
    expect(sourceFormulaValue('named-project-total')).toBe('42');
    expect(linkedFormulaValue('named-project-total')).toBe('42');

    expect(await session.flush()).toBe(true);
    expect(vault.text('Source/Alpha.md')).toContain('Notes: Draft note kept');
    expect(vault.text('Source/Alpha.md')).not.toMatch(/projected-balance|Projected balance/);
    expect(vault.text('Projects/Client A.md')).toContain('Amount: 21');
    expect(vault.text('Projects/Client A.md')).not.toMatch(/project-balance|Balance:/);

    views.dispose();
    await session.close();
    sessionOpen = false;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    setSession(session);
    cleanups.push(() => void session.close());
    const reopenedViews = mountRelatedFormulaViews(session);
    cleanups.push(reopenedViews.dispose);
    await flushTicks(12);
    expect(
      reopenedViews.originHost
        .querySelector<HTMLElement>('tr[data-row-id="source-row"] td[data-col-id="projected-balance"]')
        ?.querySelector('[data-value-kind]')?.textContent?.trim(),
    ).toBe('42');
    expect(
      reopenedViews.embedHost
        .querySelector<HTMLElement>('tr[data-row-id="source-row"] td[data-field="projected-balance"]')
        ?.querySelector('[data-value-kind]')?.textContent?.trim(),
    ).toBe('42');
    let reopenedPatch: ReturnType<WorkspaceSession['patchPilotDataCell']> | undefined;
    await act(async () => {
      reopenedPatch = session.patchPilotDataCell({
        databaseId: 'projects-db',
        rowId: 'client-a',
        propertyId: 'amount',
        value: 31,
        expectedRevision: session.pilotDataRevision('projects-db'),
      });
    });
    if (!reopenedPatch) throw new Error('post-reopen target edit did not complete');
    expect(reopenedPatch.ok).toBe(true);
    await flushTicks(4);
    expect(
      reopenedViews.originHost
        .querySelector<HTMLElement>('tr[data-row-id="source-row"] td[data-col-id="projected-balance"]')
        ?.querySelector('[data-value-kind]')?.textContent?.trim(),
    ).toBe('62');
    expect(
      reopenedViews.embedHost
        .querySelector<HTMLElement>('tr[data-row-id="source-row"] td[data-field="projected-balance"]')
        ?.querySelector('[data-value-kind]')?.textContent?.trim(),
    ).toBe('62');
  }, 20_000);
});
