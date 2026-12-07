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
import { PropertySettings } from '../components/database/PropertySettings';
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

function createCalculatedRelationVault(): MemoryVault {
  const linkedView = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'calculated-relations-view',
    sourceDatabaseId: 'source-db',
    title: 'Calculated relations',
    columnOrder: ['derived-project', 'derived-projects', 'no-projects', 'invalid-project', 'cycle-project'],
    filter: null,
  });
  const linkedListView = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'calculated-relations-list',
    sourceDatabaseId: 'source-db',
    title: 'Calculated relation list',
    columnOrder: ['derived-project', 'derived-projects'],
    filter: null,
    layout: 'list',
  });
  const sourceDatabase = `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: project
      name: Project
      type: relation
      relation: projects-db
      relationLimit: single
    - id: projects
      name: Projects
      type: relation
      relation: projects-db
    - id: empty-projects
      name: Empty projects
      type: relation
      relation: projects-db
    - id: missing-project
      name: Missing project
      type: relation
      relation: projects-db
      relationLimit: single
    - id: manual-project
      name: Manual project
      type: relation
      relation: projects-db
      inversePropertyId: manual-sources
    - id: derived-project
      name: Derived project
      type: relation
      fillMode: calculated
      formula: 'thisRow.Project'
      relation: projects-db
      relationLimit: single
    - id: derived-projects
      name: Derived projects
      type: relation
      fillMode: calculated
      formula: 'thisRow.Projects'
      relation: projects-db
      inversePropertyId: project-sources
    - id: no-projects
      name: No projects
      type: relation
      fillMode: calculated
      formula: 'thisRow["Empty projects"]'
      relation: projects-db
    - id: invalid-project
      name: Invalid project
      type: relation
      fillMode: calculated
      formula: 'thisRow["Missing project"]'
      relation: projects-db
      relationLimit: single
    - id: cycle-project
      name: Cycle project
      type: relation
      fillMode: calculated
      formula: 'thisRow["Cycle project"]'
      relation: projects-db
      relationLimit: single
  views:
    - id: table
      name: Table
      type: table
      columns: [derived-project, derived-projects, no-projects, invalid-project, cycle-project]
---
# Source
`;
  const projectsDatabase = `---
kind: database
database:
  properties:
    - id: project-sources
      name: Sources
      type: relation
      relation: source-db
      inversePropertyId: derived-projects
    - id: manual-sources
      name: Manual sources
      type: relation
      relation: source-db
      inversePropertyId: manual-project
  views: []
---
# Projects
`;
  return new MemoryVault({
    'Source.md': sourceDatabase,
    'Source/Alpha.md': '---\nProject: Client B\nProjects: [Client B, Client A]\nMissing project: Not a project\n---\nAlpha row\n',
    'Projects.md': projectsDatabase,
    'Projects/Client A.md': '---\n---\nClient A\n',
    'Projects/Client B.md': '---\n---\nClient B\n',
    'Report.md': `# Report\n\n${linkedView}\n`,
    'List report.md': `# List report\n\n${linkedListView}\n`,
    'Plain report.md': '# Plain report\n',
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Source.md': { id: 'source-db', created: 1, order: 0 },
        'Source/Alpha.md': { id: 'source-row', parent: 'source-db', created: 2, order: 0 },
        'Projects.md': { id: 'projects-db', created: 3, order: 1 },
        'Projects/Client A.md': { id: 'client-a', parent: 'projects-db', created: 4, order: 0 },
        'Projects/Client B.md': { id: 'client-b', parent: 'projects-db', created: 5, order: 1 },
        'Report.md': { id: 'report', created: 6, order: 2 },
        'List report.md': { id: 'list-report', created: 7, order: 3 },
        'Plain report.md': { id: 'plain-report', created: 8, order: 4 },
      },
    }),
  });
}

function createNativeCalculatedRelationVault(): MemoryVault {
  const linkedView = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'native-calculated-relation-view',
    sourceDatabaseId: 'source-db',
    title: 'Native calculated relation',
    columnOrder: ['derived-project'],
    filter: null,
  });
  const sourceDatabase = [
    '---',
    'kind: database',
    'database:',
    '  properties:',
    '    - id: project',
    '      name: Project',
    '      type: relation',
    '      relation: projects-db',
    '      relationLimit: single',
    '    - id: derived-project',
    '      name: Derived project',
    '      type: relation',
    '      fillMode: calculated',
    "      formula: 'prop(\"Project\")'",
    '      relation: projects-db',
    '      relationLimit: single',
    '  views:',
    '    - id: table',
    '      name: Table',
    '      type: table',
    '      columns: [project, derived-project]',
    '---',
    '# Source',
    '',
  ].join('\n');
  const projectsDatabase = ['---', 'kind: database', 'database:', '  properties: []', '  views: []', '---', '# Projects', ''].join('\n');
  return new MemoryVault({
    'Source.md': sourceDatabase,
    'Source/Alpha.md': '---\nProject: Client A\n---\nAlpha row\n',
    'Projects.md': projectsDatabase,
    'Projects/Client A.md': '---\n---\nClient A\n',
    'Report.md': '# Report\n\n' + linkedView + '\n',
    'List report.md': '# List report\n',
    'Plain report.md': '# Plain report\n',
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

function mountPropertySettings(session: WorkspaceSession, propertyId: string) {
  const host = document.createElement('div');
  const anchor = document.createElement('button');
  document.body.append(host, anchor);
  const root = createRoot(host);
  const database = session.getState().pages['source-db']?.database;
  const property = database?.properties.find((candidate) => candidate.id === propertyId);
  if (!database || !property) throw new Error(`Property ${propertyId} is unavailable in the fixture.`);
  act(() => {
    root.render(
      createElement(PropertySettings, {
        dbId: 'source-db',
        database,
        prop: property,
        anchor,
        onClose: () => {},
      }),
    );
  });
  let mounted = true;
  return {
    host,
    dispose() {
      if (!mounted) return;
      mounted = false;
      act(() => root.unmount());
      host.remove();
      anchor.remove();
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

describe('calculated relation values in the source grid and linked view (#424)', () => {
  it('resolves a native prop formula without a dialect marker when its target context is available', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const opened = await WorkspaceSession.open(
      new VaultRepository(createNativeCalculatedRelationVault(), newId),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    expect(session.getState().pages['source-db']?.database?.legacyFormulaDialect).toBeUndefined();
    const views = mountRelatedFormulaViews(session);
    cleanups.push(views.dispose);
    await flushTicks(12);

    const originCell = views.originHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-col-id="derived-project"]',
    );
    const linkedCell = views.embedHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-field="derived-project"]',
    );
    const targetIds = (cell: HTMLElement | null) =>
      [...(cell?.querySelectorAll<HTMLElement>('.relation-chip') ?? [])].map((chip) => chip.dataset.pageId);
    expect(targetIds(originCell)).toEqual(['client-a']);
    expect(targetIds(linkedCell)).toEqual(['client-a']);
    expect(originCell?.querySelector('.formula-error')).toBeNull();
    expect(linkedCell?.querySelector('details code')).toBeNull();
    expect(session.getState().pages['source-row']?.properties).not.toHaveProperty('derived-project');
  }, 15_000);

  it('keeps relation type, order and targets across reopen without editing or persisting results', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = createCalculatedRelationVault();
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

    const calculatedWithoutInverseSettings = mountPropertySettings(session, 'derived-project');
    cleanups.push(calculatedWithoutInverseSettings.dispose);
    await flushTicks(2);
    let calculatedPanel = document.querySelector<HTMLElement>('.db-panel');
    expect(calculatedPanel?.querySelector('[data-action="relation-inverse-mode"]')).toBeNull();
    expect(calculatedPanel?.querySelector('[data-action="relation-inverse-create"]')).toBeNull();
    calculatedWithoutInverseSettings.dispose();

    const calculatedSettings = mountPropertySettings(session, 'derived-projects');
    cleanups.push(calculatedSettings.dispose);
    await flushTicks(2);
    calculatedPanel = document.querySelector<HTMLElement>('.db-panel');
    expect(calculatedPanel?.querySelector('[data-action="relation-inverse-mode"]')).toBeNull();
    expect(calculatedPanel?.querySelector('[data-action="relation-inverse-create"]')).toBeNull();
    expect(calculatedPanel?.querySelector('[data-action="relation-inverse-link"]')).toBeNull();
    expect(
      (calculatedPanel?.querySelector('[data-action="prop-fill-mode-calculated"]') as HTMLButtonElement | null)
        ?.disabled,
    ).toBe(true);
    calculatedSettings.dispose();

    const manualSettings = mountPropertySettings(session, 'project');
    cleanups.push(manualSettings.dispose);
    await flushTicks(2);
    const manualPanel = document.querySelector<HTMLElement>('.db-panel');
    expect(manualPanel?.querySelector('[data-action="relation-inverse-mode"]')).not.toBeNull();
    expect(manualPanel?.querySelector('[data-action="relation-inverse-create"]')).not.toBeNull();
    manualSettings.dispose();

    const inverseManualSettings = mountPropertySettings(session, 'manual-project');
    cleanups.push(inverseManualSettings.dispose);
    await flushTicks(2);
    const inverseManualPanel = document.querySelector<HTMLElement>('.db-panel');
    expect(inverseManualPanel?.querySelector('[data-action="relation-inverse-unlink"]')).not.toBeNull();
    expect(
      (inverseManualPanel?.querySelector('[data-action="prop-fill-mode-calculated"]') as HTMLButtonElement | null)
        ?.disabled,
    ).toBe(true);
    inverseManualSettings.dispose();

    const originCell = (propertyId: string) =>
      views.originHost.querySelector<HTMLElement>(
        `tr[data-row-id="source-row"] td[data-col-id="${propertyId}"]`,
      );
    const linkedCell = (propertyId: string) =>
      views.embedHost.querySelector<HTMLElement>(
        `tr[data-row-id="source-row"] td[data-field="${propertyId}"]`,
      );
    const targetIds = (cell: HTMLElement | null) =>
      [...(cell?.querySelectorAll<HTMLElement>('.relation-chip') ?? [])].map((chip) => chip.dataset.pageId);
    const targetLabels = (cell: HTMLElement | null) =>
      [...(cell?.querySelectorAll<HTMLElement>('.relation-chip') ?? [])].map((chip) => chip.textContent?.trim());
    const originDiagnostic = (propertyId: string) =>
      originCell(propertyId)?.querySelector<HTMLElement>('.formula-error')?.getAttribute('title');
    const linkedDiagnostic = (propertyId: string) =>
      linkedCell(propertyId)?.querySelector('details code')?.textContent;

    expect(targetIds(originCell('derived-project'))).toEqual(['client-b']);
    expect(targetIds(linkedCell('derived-project'))).toEqual(['client-b']);
    expect(targetIds(originCell('derived-projects'))).toEqual(['client-b', 'client-a']);
    expect(targetIds(linkedCell('derived-projects'))).toEqual(['client-b', 'client-a']);
    expect(targetLabels(originCell('derived-projects'))).toEqual(['Client B', 'Client A']);
    expect(targetLabels(linkedCell('derived-projects'))).toEqual(['Client B', 'Client A']);
    expect(originCell('no-projects')?.textContent?.trim()).toBe('');
    expect(linkedCell('no-projects')?.textContent?.trim()).toBe('');
    expect(originDiagnostic('invalid-project')).toContain('unavailable row: “Not a project”');
    expect(linkedDiagnostic('invalid-project')).toBe(originDiagnostic('invalid-project'));
    expect(originDiagnostic('cycle-project')).toBe('Formula cycle at “Cycle project”.');
    expect(linkedDiagnostic('cycle-project')).toBe(originDiagnostic('cycle-project'));
    expect(originCell('derived-projects')?.querySelector('button, input, select')).toBeNull();
    expect(linkedCell('derived-projects')?.querySelector('button, input, select')).toBeNull();

    const state = session.getState();
    const derivedProjects = state.pages['source-db']?.database?.properties.find(
      (property) => property.id === 'derived-projects',
    );
    expect(derivedProjects).toMatchObject({
      type: 'relation',
      relation: 'projects-db',
      fillMode: 'calculated',
      formula: 'thisRow.Projects',
      inversePropertyId: 'project-sources',
    });
    expect(derivedProjects?.relationLimit ?? 'multiple').toBe('multiple');
    for (const targetId of ['client-a', 'client-b']) {
      expect(state.pages[targetId]?.properties).not.toHaveProperty('project-sources');
    }
    expect(state.pages['source-row']?.properties).not.toHaveProperty('derived-project');
    expect(state.pages['source-row']?.properties).not.toHaveProperty('derived-projects');

    const refused = session.execute({
      type: 'page.setProperties',
      id: 'source-row',
      values: { 'derived-projects': ['Client A'] },
      now: Date.now(),
    });
    expect(refused).toMatchObject({ ok: false, error: 'Derived projects is calculated and cannot be edited.' });
    expect(await session.flush()).toBe(true);
    expect(vault.text('Source/Alpha.md')).not.toMatch(/Derived project|Derived projects|No projects|Cycle project/);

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

    const reopenedOriginSingle = reopenedViews.originHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-col-id="derived-project"]',
    );
    const reopenedLinkedSingle = reopenedViews.embedHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-field="derived-project"]',
    );
    const reopenedOriginMultiple = reopenedViews.originHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-col-id="derived-projects"]',
    );
    const reopenedLinkedMultiple = reopenedViews.embedHost.querySelector<HTMLElement>(
      'tr[data-row-id="source-row"] td[data-field="derived-projects"]',
    );
    expect(targetIds(reopenedOriginSingle)).toEqual(['client-b']);
    expect(targetIds(reopenedLinkedSingle)).toEqual(['client-b']);
    expect(targetIds(reopenedOriginMultiple)).toEqual(['client-b', 'client-a']);
    expect(targetIds(reopenedLinkedMultiple)).toEqual(['client-b', 'client-a']);
    expect(targetLabels(reopenedOriginMultiple)).toEqual(['Client B', 'Client A']);
    expect(targetLabels(reopenedLinkedMultiple)).toEqual(['Client B', 'Client A']);
    const reopenedSingleProperty = session.getState().pages['source-db']?.database?.properties.find(
      (property) => property.id === 'derived-project',
    );
    expect(reopenedSingleProperty).toMatchObject({
      type: 'relation',
      relation: 'projects-db',
      relationLimit: 'single',
      fillMode: 'calculated',
      formula: 'thisRow.Project',
    });
    const reopenedProperty = session.getState().pages['source-db']?.database?.properties.find(
      (property) => property.id === 'derived-projects',
    );
    expect(reopenedProperty).toMatchObject({
      type: 'relation',
      relation: 'projects-db',
      fillMode: 'calculated',
      formula: 'thisRow.Projects',
      inversePropertyId: 'project-sources',
    });
    expect(reopenedProperty?.relationLimit ?? 'multiple').toBe('multiple');
    expect(session.getState().pages['client-b']?.properties['project-sources']).toBeUndefined();
    expect(session.getState().pages['source-row']?.properties).not.toHaveProperty('derived-project');
    expect(session.getState().pages['source-row']?.properties).not.toHaveProperty('derived-projects');
    for (const targetId of ['client-a', 'client-b']) {
      expect(session.getState().pages[targetId]?.properties).not.toHaveProperty('project-sources');
    }
  }, 20_000);
});
