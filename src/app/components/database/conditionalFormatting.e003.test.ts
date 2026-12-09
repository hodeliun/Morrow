// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { setPreferences } from '../../platform/preferences';
import { closeConfirm, getUi } from '../../ui';
import { resolveConditionalFormatForCell } from '../../../core/conditionalFormatEvaluation';
import type { ConditionalFormatRule } from '../../../core/model';
import { setSession, useWorkspace } from '../../workspace';
import { DatabaseView } from './DatabaseView';

function OriginHarness({ dbId }: { dbId: string }) {
  const page = useWorkspace().pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

const dbId = 'db-signals';
const rowId = 'row-alpha';
let sequence = 0;
const newId = () => `conditional-ui-${++sequence}`;
const cleanups: Array<() => void | Promise<void>> = [];

function makeVault(): MemoryVault {
  return new MemoryVault({
    'Signals.md': `---
kind: database
database:
  properties:
    - id: score
      name: Score
      type: number
    - id: status
      name: Status
      type: text
  views:
    - id: view-table
      name: Main
      type: table
      filters: []
      sorts: []
      groupBy: null
      dateProp: null
      hidden: []
---
# Signals
`,
    'Signals/Alpha.md': `---
Score: 900
Status: Urgent
---
Synthetic row
`,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Signals.md': { id: dbId, created: 1, order: 1 },
        'Signals/Alpha.md': { id: rowId, parent: dbId, created: 2, order: 1 },
      },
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

async function openSession(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  setSession(opened.value);
  cleanups.push(async () => {
    await opened.value.close();
  });
  return opened.value;
}

function mountDatabase(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(OriginHarness, { dbId })));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

async function openConditionalPanel(host: HTMLElement): Promise<void> {
  await act(async () => host.querySelector<HTMLButtonElement>('.db-options-button')!.click());
  await flushTicks();
  const option = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-options-item')).find((button) =>
    button.textContent?.includes('Conditional formatting'),
  );
  if (!option) throw new Error('Conditional formatting menu item was not rendered.');
  await act(async () => option.click());
  await flushTicks();
}

afterEach(async () => {
  localStorage.clear();
  while (cleanups.length) await cleanups.pop()!();
  await flushTicks(2);
  document.body.innerHTML = '';
});

describe('E003-G69 (#391): conditional formatting table interface', () => {
  it('creates collapsed simple and formula rule cards, applies styles to cells, and persists them in the synthetic vault', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault();
    const session = await openSession(vault);
    const host = mountDatabase();
    await flushTicks(8);
    await openConditionalPanel(host);

    const addSimple = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-conditional-formats button')).find(
      (button) => button.textContent?.includes('Add simple rule'),
    );
    const addFormula = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-conditional-formats button')).find(
      (button) => button.textContent?.includes('Add formula rule'),
    );
    expect(addSimple).toBeTruthy();
    expect(addFormula).toBeTruthy();
    await act(async () => addSimple!.click());
    await act(async () => addFormula!.click());
    await flushTicks(8);

    const cards = Array.from(document.querySelectorAll<HTMLDetailsElement>('details.db-conditional-rule'));
    expect(cards).toHaveLength(2);
    expect(cards.every((card) => !card.open)).toBe(true);
    const formulaCard = cards[1]!;
    const formulaRuleId = formulaCard.dataset.conditionalRule;
    expect(formulaCard.querySelector('summary')?.textContent).toContain('thisRow["Score"] > 0');
    expect(formulaCard.querySelector('summary')?.textContent).toContain('Background colour: #dbeafe');
    await act(async () => {
      formulaCard.open = true;
    });
    await flushTicks();
    const formula = document.querySelector<HTMLTextAreaElement>(
      '.db-conditional-formula[aria-label="Formula condition"]',
    );
    expect(formula).toBeTruthy();
    await act(async () => {
      formula!.focus();
      setTextareaValue(formula!, 'thisRow["Score"] > 850');
    });
    await flushTicks();
    await act(async () => formula!.blur());
    await flushTicks();
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[1]?.formula)
      .toBe('thisRow["Score"] > 0');
    await act(async () => {
      formulaCard.open = false;
    });
    await flushTicks();
    await act(async () => {
      formulaCard.open = true;
    });
    await flushTicks();
    expect(formulaCard.dataset.conditionalRule).toBe(formulaRuleId);
    expect(formulaCard.querySelector<HTMLTextAreaElement>('.db-conditional-formula')?.value)
      .toBe('thisRow["Score"] > 850');
    expect(formulaCard.querySelector('summary')?.textContent).toContain('thisRow["Score"] > 850');
    const cancelDraft = Array.from(formulaCard.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      button.textContent?.includes('Cancel draft'),
    );
    expect(cancelDraft).toBeTruthy();
    await act(async () => cancelDraft!.click());
    await flushTicks();
    expect(formulaCard.querySelector<HTMLTextAreaElement>('.db-conditional-formula')?.value)
      .toBe('thisRow["Score"] > 0');
    const formulaDraft = formulaCard.querySelector<HTMLTextAreaElement>('.db-conditional-formula')!;
    await act(async () => setTextareaValue(formulaDraft, 'thisRow["Score"] > 850'));
    const saveFormula = Array.from(formulaCard.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      button.textContent?.includes('Save formula'),
    );
    expect(saveFormula).toBeTruthy();
    await act(async () => saveFormula!.click());
    await flushTicks();
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[1]?.formula)
      .toBe('thisRow["Score"] > 850');
    const currentState = session.getState();
    const currentDatabase = currentState.pages[dbId]?.database;
    expect(currentDatabase).toBeDefined();
    if (!currentDatabase) throw new Error('The conditional format database disappeared.');
    const resolved = resolveConditionalFormatForCell(
      currentState.pages[rowId]!, 'score', currentDatabase.views[0]!, currentDatabase, currentState,
    );
    expect(resolved.matchedRuleIds).toHaveLength(2);
    const scoreCell = host.querySelector<HTMLElement>(`td[data-row-id="${rowId}"][data-col-id="score"]`);
    expect(scoreCell?.style.backgroundColor).not.toBe('');

    await session.flush();
    const persisted = vault.text('Signals.md')!;
    expect(persisted).toContain('conditionalFormats:');
    expect(persisted).toContain('mode: simple');
    expect(persisted).toContain('mode: formula');
    expect(persisted).toContain('thisRow["Score"] > 850');
  });

  it('opens the rule panel from a column menu, defaults to that property, and confirms removal by target', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault();
    const session = await openSession(vault);
    const host = mountDatabase();
    await flushTicks(8);

    const scoreHeader = host.querySelector<HTMLButtonElement>('th[data-col-id="score"] button.db-header');
    expect(scoreHeader).toBeTruthy();
    await act(async () => scoreHeader!.click());
    await flushTicks();
    const formatAction = document.querySelector<HTMLButtonElement>('[data-action="col-conditional-format"]');
    expect(formatAction).toBeTruthy();
    await act(async () => formatAction!.click());
    await flushTicks(8);
    const addSimple = Array.from(document.querySelectorAll<HTMLButtonElement>('.db-conditional-formats button')).find(
      (button) => button.textContent?.includes('Add simple rule'),
    );
    expect(addSimple).toBeTruthy();
    await act(async () => addSimple!.click());
    await flushTicks(8);
    const rule = session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[0];
    expect(rule?.prop).toBe('score');
    const card = document.querySelector<HTMLDetailsElement>(`details[data-conditional-rule="${rule?.id}"]`)!;
    await act(async () => { card.open = true; });
    await flushTicks();
    const remove = Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
      button.textContent?.includes('Remove rule'),
    );
    expect(remove).toBeTruthy();
    await act(async () => remove!.click());
    const confirm = getUi().confirm;
    expect(confirm?.title).toMatch(/rule 1/i);
    expect(confirm?.body).toContain('Score');
    expect(confirm?.body).toMatch(/greater than/i);
    await act(async () => { await confirm?.onConfirm(); });
    closeConfirm();
    await flushTicks(8);
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats ?? []).toEqual([]);
  });

  it('drafts operator and value changes together, saves valid criteria, and cancels back to the baseline', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const vault = makeVault();
    const session = await openSession(vault);
    const database = session.getState().pages[dbId]?.database;
    expect(database).toBeDefined();
    if (!database) throw new Error('The conditional format database disappeared.');
    const textRule: ConditionalFormatRule = {
      id: 'status-not-empty', prop: 'status', op: 'notEmpty', value: null, scope: 'cell', color: '#dbeafe',
    };
    const dateRule: ConditionalFormatRule = {
      id: 'due-empty', prop: 'due', op: 'empty', value: null, scope: 'cell', color: '#fef3c7',
    };
    const configured = session.execute({
      type: 'database.set',
      id: dbId,
      now: 3,
      database: {
        ...database,
        properties: [...database.properties, { id: 'due', name: 'Due', type: 'date', options: [] }],
        views: database.views.map((view) => ({ ...view, conditionalFormats: [textRule, dateRule] })),
      },
    });
    expect(configured.ok, JSON.stringify(configured)).toBe(true);
    const host = mountDatabase();
    await flushTicks(8);
    await openConditionalPanel(host);

    const textCard = document.querySelector<HTMLDetailsElement>(`details[data-conditional-rule="${textRule.id}"]`)!;
    await act(async () => { textCard.open = true; });
    await flushTicks();
    const textOperator = textCard.querySelector<HTMLSelectElement>('select[aria-label="Condition"]')!;
    await act(async () => setSelectValue(textOperator, 'contains'));
    await flushTicks();
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[0])
      .toMatchObject({ op: 'notEmpty', value: null });
    const textValue = textCard.querySelector<HTMLInputElement>('input[aria-label="Value"]');
    expect(textValue?.type).toBe('text');
    await act(async () => setInputValue(textValue!, 'Urgent'));
    const saveText = textCard.querySelector<HTMLButtonElement>('.db-conditional-condition-actions button');
    expect(saveText?.textContent).toContain('Save');
    await act(async () => saveText!.click());
    await flushTicks(8);
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[0])
      .toMatchObject({ op: 'contains', value: 'Urgent' });

    const currentTextOperator = textCard.querySelector<HTMLSelectElement>('select[aria-label="Condition"]')!;
    await act(async () => setSelectValue(currentTextOperator, 'notContains'));
    const cancelText = textCard.querySelectorAll<HTMLButtonElement>('.db-conditional-condition-actions button')[1];
    await act(async () => cancelText!.click());
    await flushTicks();
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[0])
      .toMatchObject({ op: 'contains', value: 'Urgent' });

    const dateCard = document.querySelector<HTMLDetailsElement>(`details[data-conditional-rule="${dateRule.id}"]`)!;
    await act(async () => { dateCard.open = true; });
    await flushTicks();
    const dateOperator = dateCard.querySelector<HTMLSelectElement>('select[aria-label="Condition"]')!;
    await act(async () => setSelectValue(dateOperator, 'gt'));
    await flushTicks();
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[1]?.op).toBe('empty');
    const dateValue = dateCard.querySelector<HTMLInputElement>('input[aria-label="Value"]');
    expect(dateValue?.type).toBe('date');
    await act(async () => setInputValue(dateValue!, '2026-01-01'));
    const saveDate = dateCard.querySelector<HTMLButtonElement>('.db-conditional-condition-actions button');
    await act(async () => saveDate!.click());
    await flushTicks(8);
    expect(session.getState().pages[dbId]?.database?.views[0]?.conditionalFormats?.[1])
      .toMatchObject({ op: 'gt', value: '2026-01-01' });
  });
});
