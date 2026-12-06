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
  const sourceDatabase = `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: source-amount
      name: Amount
      type: number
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
  views:
    - id: table
      name: Table
      type: table
      columns: [source-amount, project-link, projected-balance, indexed-balance, bracketed-project-balance, double-bracketed-project-balance, indexed-amount, array-index, array-numeric-string-index, bound-balance, project-total]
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
    'Source/Alpha.md': '---\nAmount: 5\nProject: Client A\n---\nAlpha row\n',
    'Projects.md': projectsDatabase,
    'Projects/Client A.md': '---\nAmount: 21\n---\nClient A\n',
    'Report.md': `# Report\n\n${linkedView}\n`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Source.md': { id: 'source-db', created: 1, order: 0 },
        'Source/Alpha.md': { id: 'source-row', parent: 'source-db', created: 2, order: 0 },
        'Projects.md': { id: 'projects-db', created: 3, order: 1 },
        'Projects/Client A.md': { id: 'client-a', parent: 'projects-db', created: 4, order: 0 },
        'Report.md': { id: 'report', created: 5, order: 2 },
      },
    }),
  });
  return vault;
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
    ] as const) {
      expect(originText(columnId)).toBe(value);
      expect(embedText(field)).toBe(value);
    }
  }, 15_000);
});
