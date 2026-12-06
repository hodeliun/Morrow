// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { createPilotDataBackend } from '../../storage/pilotData';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';
import { createFormulaEvaluationScope, evaluateCell } from './formulas';

let sequence = 0;
const newId = () => `e003-scalar-${++sequence}`;
const cleanups: Array<() => void> = [];
let savedNavigatorLanguage: PropertyDescriptor | undefined;
let navigatorLanguageCaptured = false;

function setNavigatorLanguage(language: string): void {
  if (!navigatorLanguageCaptured) {
    savedNavigatorLanguage = Object.getOwnPropertyDescriptor(navigator, 'language');
    navigatorLanguageCaptured = true;
  }
  Object.defineProperty(navigator, 'language', { configurable: true, value: language });
}

function LiveDatabaseView({ id }: { id: string }) {
  const state = useWorkspace();
  const page = state.pages[id];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 50; i++) {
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
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function createScalarVault() {
  const marker = encodePolarisDadosViewMarker({
    version: 1,
    viewId: 'linked-scalars',
    sourceDatabaseId: 'db-scalars',
    title: 'Linked formulas',
    columnOrder: [],
    filter: null,
  });
  const databaseMarkdown = `---
# Keep formula bytes and this comment on save
kind: database
polarisDados:
  version: 1
  provider: polaris-dados
database:
  properties:
    - id: amount
      name: Amount
      type: number
    - id: thirds
      name: Thirds
      type: formula
      formula: 'thisRow.Amount / 3'
      formulaResultType: number
      format:
        precision: 2
    - id: dependent
      name: Dependent
      type: formula
      formula: 'prop("Thirds") * 3'
      formulaResultType: number
      format:
        precision: 2
    - id: calendar-date
      name: Calendar date
      type: formula
      formula: 'If(prop("Amount") > 1, "2024-02-29", "2024-02-28")'
      formulaResultType: date
      format:
        locale: de-DE
        dateStyle: long
    - id: date-dependent
      name: Date dependent
      type: formula
      formula: 'Concat(prop("Calendar date"), "!")'
    - id: browser-date
      name: Browser locale date
      type: formula
      formula: 'If(prop("Amount") > 1, "2024-02-29", "2024-02-28")'
      formulaResultType: date
      format:
        dateStyle: long
    - id: native
      name: Native
      type: formula
      formula: 'prop("Amount") * 2'
      formulaResultType: number
      format:
        precision: 2
    - id: mixed
      name: Mixed
      type: formula
      formula: 'List(0, false, null, 1.5)'
    - id: mapped
      name: Mapped
      type: formula
      formula: 'FormulaMap(Sequence(thisRow.Amount), CurrentValue * 2)'
    - id: mapped-total
      name: Mapped total
      type: formula
      formula: 'thisRow.Mapped.Sum()'
  views:
    - id: table
      name: Table
      type: table
      columns: [amount, thirds, dependent, calendar-date, date-dependent, browser-date, native, mixed, mapped, mapped-total]
---
# Calculations
`;
  const rowMarkdown = `---
Amount: 1
---
Alpha row
`;
  const hostMarkdown = `# Report\n\n${marker}\n`;
  const vault = new MemoryVault({
    'Calculations.md': databaseMarkdown,
    'Calculations/Alpha.md': rowMarkdown,
    'Report.md': hostMarkdown,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Calculations.md': { id: 'db-scalars', created: 1, order: 0 },
        'Calculations/Alpha.md': { id: 'row-alpha', parent: 'db-scalars', created: 2, order: 0 },
        'Report.md': { id: 'report', created: 3, order: 1 },
      },
    }),
  });
  return { vault };
}

function createBulkRollupVault(): MemoryVault {
  const taskTitles = Array.from({ length: 70 }, (_, index) => `Task ${String(index + 1).padStart(2, '0')}`);
  const pages: Record<string, { id: string; parent?: string; created: number; order: number }> = {
    'Tasks.md': { id: 'db-tasks', created: 1, order: 0 },
    'Projects.md': { id: 'db-projects', created: 2, order: 1 },
    'Projects/Project.md': { id: 'row-project', parent: 'db-projects', created: 3, order: 0 },
  };
  const files: Record<string, string> = {
    'Tasks.md': `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: amount
      name: Amount
      type: number
    - id: cost
      name: Cost
      type: formula
      formula: 'prop("Amount")'
  views: []
---
# Tasks
`,
    'Projects.md': `---
kind: database
polarisDados: { version: 1, provider: polaris-dados }
database:
  properties:
    - id: tasks
      name: Tasks
      type: relation
      relation: db-tasks
    - id: total
      name: Total
      type: formula
      formula: 'rollup("Tasks", "Cost", "sum")'
  views: []
---
# Projects
`,
    'Projects/Project.md': `---
Tasks:
${taskTitles.map((title) => `  - ${JSON.stringify(title)}`).join('\n')}
---
Project row
`,
  };

  taskTitles.forEach((title, index) => {
    const file = `Tasks/${title}.md`;
    files[file] = `---\nAmount: 1\n---\n${title}\n`;
    pages[file] = {
      id: `row-task-${index + 1}`,
      parent: 'db-tasks',
      created: 4 + index,
      order: index,
    };
  });
  files['.morrow/workspace.json'] = JSON.stringify({ version: 1, pages });
  return new MemoryVault(files);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  if (navigatorLanguageCaptured) {
    if (savedNavigatorLanguage) Object.defineProperty(navigator, 'language', savedNavigatorLanguage);
    else Reflect.deleteProperty(navigator, 'language');
    savedNavigatorLanguage = undefined;
    navigatorLanguageCaptured = false;
  }
  setPreferences({ locale: 'en', readingMode: false });
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('scalar formulas in the source grid and linked view (#382)', () => {
  it('edits the source row, shows formatted output with raw dependents, and keeps it after reopening', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    setNavigatorLanguage('pt-BR');
    const { vault } = createScalarVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    let originHost = document.createElement('div');
    let embedHost = document.createElement('div');
    document.body.append(originHost, embedHost);
    let originRoot = createRoot(originHost);
    let embedRoot = createRoot(embedHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        embedRoot.unmount();
      });
      originHost.remove();
      embedHost.remove();
    });

    const renderBoth = async (activeSession: WorkspaceSession) => {
      await act(async () => {
        originRoot.render(createElement(LiveDatabaseView, { id: 'db-scalars' }));
        embedRoot.render(
          createElement(PageEditor, {
            pageId: 'report',
            doc: activeSession.getState().docs.report!,
            editable: true,
            find: null,
            onExitTop: () => {},
            onDirty: () => {},
          }),
        );
      });
      await flushTicks(12);
    };
    await renderBoth(session);

    const originText = (name: string) => {
      const field = {
        Thirds: 'thirds',
        Dependent: 'dependent',
        'Calendar date': 'calendar-date',
        'Date dependent': 'date-dependent',
        'Browser locale date': 'browser-date',
        Native: 'native',
        Mixed: 'mixed',
        Mapped: 'mapped',
        'Mapped total': 'mapped-total',
      }[name as 'Thirds' | 'Dependent' | 'Calendar date' | 'Date dependent' | 'Browser locale date' | 'Native' | 'Mixed' | 'Mapped' | 'Mapped total'];
      return originHost
        .querySelector<HTMLElement>(`tbody tr[data-row-id="row-alpha"] td[data-col-id="${field}"]`)
        ?.textContent?.trim();
    };
    const embedText = (field: string) =>
      embedHost.querySelector<HTMLElement>(`tr[data-row-id="row-alpha"] td[data-field="${field}"]`)?.textContent?.trim();

    expect(originText('Thirds')).toBe('0.33');
    expect(embedText('thirds')).toBe('0.33');
    expect(originText('Dependent')).toBe('1.00');
    expect(embedText('dependent')).toBe('1.00');
    const formattedDateBeforeEdit = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-28T00:00:00Z'));
    expect(originText('Calendar date')).toBe(formattedDateBeforeEdit);
    expect(embedText('calendar-date')).toBe(formattedDateBeforeEdit);
    expect(originText('Date dependent')).toBe('2024-02-28!');
    expect(embedText('date-dependent')).toBe('2024-02-28!');
    const browserDateBeforeEdit = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-28T00:00:00Z'));
    expect(originText('Browser locale date')).toBe(browserDateBeforeEdit);
    expect(embedText('browser-date')).toBe(browserDateBeforeEdit);
    expect(originText('Native')).toBe('2.00');
    expect(embedText('native')).toBe('2.00');
    expect(originText('Mixed')).toBe('0, false, null, 1.5');
    expect(embedText('mixed')).toBe('0, false, null, 1.5');
    expect(originText('Mapped')).toBe('2');
    expect(embedText('mapped')).toBe('2');
    expect(originText('Mapped total')).toBe('2');
    expect(embedText('mapped-total')).toBe('2');

    await act(async () => {
      originHost.querySelector<HTMLButtonElement>('button[aria-label="Amount of Alpha"]')!.click();
    });
    await flushTicks();
    const input = await waitForSelector<HTMLInputElement>(originHost, 'input[aria-label="Amount of Alpha"]');
    await act(async () => {
      setInputValue(input, '2');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks(12);

    expect(session.getState().pages['row-alpha']!.properties.amount).toBe(2);
    expect(originText('Thirds')).toBe('0.67');
    expect(embedText('thirds')).toBe('0.67');
    // The dependent sees 0.666…, not the displayed 0.67.
    expect(originText('Dependent')).toBe('2.00');
    expect(embedText('dependent')).toBe('2.00');
    const formattedDateAfterEdit = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-29T00:00:00Z'));
    expect(originText('Calendar date')).toBe(formattedDateAfterEdit);
    expect(embedText('calendar-date')).toBe(formattedDateAfterEdit);
    expect(originText('Date dependent')).toBe('2024-02-29!');
    expect(embedText('date-dependent')).toBe('2024-02-29!');
    const browserDateAfterEdit = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date('2024-02-29T00:00:00Z'));
    expect(originText('Browser locale date')).toBe(browserDateAfterEdit);
    expect(embedText('browser-date')).toBe(browserDateAfterEdit);
    expect(originText('Mapped')).toBe('2, 4');
    expect(embedText('mapped')).toBe('2, 4');
    expect(originText('Mapped total')).toBe('6');
    expect(embedText('mapped-total')).toBe('6');

    await session.flush();
    expect(vault.text('Calculations/Alpha.md')).toContain('Amount: 2');
    expect(vault.text('Calculations/Alpha.md')).not.toMatch(
      /^(Thirds|Dependent|Native|Mixed|Mapped|Mapped total):/m,
    );
    expect(vault.text('Calculations.md')).toContain("formula: 'thisRow.Amount / 3'");
    expect(vault.text('Calculations.md')).toContain('precision: 2');
    expect(vault.text('Calculations.md')).toContain('dateStyle: long');
    expect(vault.text('Calculations.md')).toContain('# Keep formula bytes and this comment on save');
    expect(vault.text('Calculations/Alpha.md')).not.toMatch(/^(Calendar date|Date dependent):/m);
    await act(async () => {
      originRoot.unmount();
      embedRoot.unmount();
    });
    originHost.remove();
    embedHost.remove();
    await session.close();

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    const session2 = reopened.value;
    setSession(session2);
    cleanups.push(() => void session2.close());
    expect(
      session2.getState().pages['db-scalars']!.database!.properties.find((property) => property.id === 'calendar-date'),
    ).toMatchObject({ formulaResultType: 'date', format: { locale: 'de-DE', dateStyle: 'long' } });
    expect(session2.getState().pages['row-alpha']!.properties).not.toHaveProperty('calendar-date');
    expect(session2.getState().pages['row-alpha']!.properties).not.toHaveProperty('date-dependent');
    originHost = document.createElement('div');
    embedHost = document.createElement('div');
    document.body.append(originHost, embedHost);
    originRoot = createRoot(originHost);
    embedRoot = createRoot(embedHost);
    await renderBoth(session2);
    expect(originText('Thirds')).toBe('0.67');
    expect(embedText('thirds')).toBe('0.67');
    expect(originText('Dependent')).toBe('2.00');
    expect(embedText('dependent')).toBe('2.00');
    expect(originText('Calendar date')).toBe(formattedDateAfterEdit);
    expect(embedText('calendar-date')).toBe(formattedDateAfterEdit);
    expect(originText('Date dependent')).toBe('2024-02-29!');
    expect(embedText('date-dependent')).toBe('2024-02-29!');
    expect(originText('Browser locale date')).toBe(browserDateAfterEdit);
    expect(embedText('browser-date')).toBe(browserDateAfterEdit);
    expect(originText('Mixed')).toBe('0, false, null, 1.5');
    expect(embedText('mixed')).toBe('0, false, null, 1.5');
    expect(originText('Mapped')).toBe('2, 4');
    expect(embedText('mapped')).toBe('2, 4');
    expect(originText('Mapped total')).toBe('6');
    expect(embedText('mapped-total')).toBe('6');
  }, 15_000);

  it('evaluates native rollups in the linked-view evaluator without a 64-row cutoff', async () => {
    const vault = createBulkRollupVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const snapshot = createPilotDataBackend(session).snapshot('db-projects');
    if (snapshot.status !== 'ready') {
      throw new Error(snapshot.status === 'unsupported' ? snapshot.diagnostic.message : snapshot.status);
    }
    const total = snapshot.schema.properties.find((property) => property.id === 'total');
    if (!total) throw new Error('The synthetic Projects schema has no Total formula.');
    const project = snapshot.rows.find((row) => row.id === 'row-project');
    if (!project) throw new Error('The synthetic Projects database has no Project row.');

    expect(
      evaluateCell(
        project,
        snapshot.schema.properties,
        total,
        createFormulaEvaluationScope(snapshot),
      ),
    ).toEqual({ kind: 'number', value: 70 });
  }, 15_000);
});
