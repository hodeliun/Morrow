// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { rowsOf } from '../../../core/database';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { setSession, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';

let sequence = 0;
const newId = () => `row-default-ui-${++sequence}`;
let activeSession: WorkspaceSession | null = null;
let activeHost: HTMLDivElement | null = null;
let activeRoot: ReturnType<typeof createRoot> | null = null;

function LiveDatabaseView({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

function makeVault(): MemoryVault {
  return new MemoryVault({
    'Records.md': [
      '---',
      'kind: database',
      'database:',
      '  properties:',
      '    - id: label',
      '      name: Label',
      '      type: text',
      '    - id: score',
      '      name: Score',
      '      type: number',
      '    - id: active',
      '      name: Active',
      '      type: checkbox',
      '  views:',
      '    - id: table',
      '      name: Table',
      '      type: table',
      '      columns: [label, score, active]',
      '      filters: []',
      '      sorts: []',
      '      hidden: []',
      '      groupBy: null',
      '      dateProp: null',
      '---',
      '# Records',
      '',
    ].join('\n'),
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: { 'Records.md': { id: 'db-records', created: 1, order: 0 } },
    }),
  });
}

async function flushTicks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 20; i++) {
    const element = root.querySelector<T>(selector);
    if (element) return element;
    await flushTicks(1);
  }
  throw new Error(`Could not find ${selector}`);
}

async function openSession(): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(makeVault(), newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  return activeSession;
}

async function mountDatabase(): Promise<void> {
  if (!activeSession) throw new Error('A workspace session is required');
  activeHost = document.createElement('div');
  document.body.appendChild(activeHost);
  activeRoot = createRoot(activeHost);
  await act(async () => {
    activeRoot!.render(createElement(LiveDatabaseView, { dbId: 'db-records' }));
  });
  await flushTicks();
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(async () => {
  if (activeRoot) {
    await act(async () => activeRoot?.unmount());
    activeRoot = null;
  }
  if (activeSession) {
    await activeSession.close();
    activeSession = null;
  }
  activeHost?.remove();
  activeHost = null;
  document.body.innerHTML = '';
  setPreferences({ locale: 'en', readingMode: false });
});

describe('row defaults settings (#385)', () => {
  it('configures literal and formula defaults in column settings and applies them to a new table row', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const session = await openSession();
    await mountDatabase();

    const labelHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="label"] button.db-header',
    );
    await act(async () => labelHeader.click());
    await flushTicks();
    await act(async () => {
      (await waitForSelector<HTMLButtonElement>(document.body, '[data-action="prop-fill-mode-default"]')).click();
    });
    await flushTicks();
    const labelInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-default-value"]',
    );
    await act(async () => {
      labelInput.focus();
      setInputValue(labelInput, 'From settings');
      labelInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    const scoreHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="score"] button.db-header',
    );
    await act(async () => scoreHeader.click());
    await flushTicks();
    const scoreDefault = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-default"]',
    );
    await act(async () => scoreDefault.click());
    await flushTicks();
    const formulaSource = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-default-source-formula"]',
    );
    await act(async () => formulaSource.click());
    await flushTicks();
    const formula = await waitForSelector<HTMLTextAreaElement>(
      document.body,
      'textarea[data-action="prop-default-formula"]',
    );
    await act(async () => {
      formula.focus();
      setTextareaValue(formula, '40 + 2');
    });
    await flushTicks();
    await act(async () => formula.blur());
    await flushTicks();

    const schema = session.getState().pages['db-records']!.database!;
    expect(schema.properties.find((property) => property.id === 'label')).toMatchObject({
      fillMode: 'default',
      defaultValue: 'From settings',
    });
    expect(schema.properties.find((property) => property.id === 'score')).toMatchObject({
      fillMode: 'default',
      defaultFormula: '40 + 2',
    });

    const activeHeader = await waitForSelector<HTMLButtonElement>(
      activeHost!,
      'th[data-col-id="active"] button.db-header',
    );
    await act(async () => activeHeader.click());
    await flushTicks();
    const activeDefault = await waitForSelector<HTMLButtonElement>(
      document.body,
      '[data-action="prop-fill-mode-default"]',
    );
    await act(async () => activeDefault.click());
    await flushTicks();
    const activeValue = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="prop-default-value"]',
    );
    expect(activeValue.value).toBe('');
    await act(async () => {
      activeValue.value = 'false';
      activeValue.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushTicks();

    const addRow = await waitForSelector<HTMLButtonElement>(activeHost!, 'button.db-new-row');
    await act(async () => addRow.click());
    await flushTicks();
    const created = rowsOf(session.getState(), 'db-records').find(
      (row) =>
        row.properties.label === 'From settings' &&
        row.properties.score === 42 &&
        row.properties.active === false,
    );
    expect(created).toBeDefined();
  });
});
