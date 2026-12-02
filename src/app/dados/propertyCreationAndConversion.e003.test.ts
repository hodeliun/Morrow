// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { E003_FUTURE_MARKER } from '../../storage/fixtures/e003-fork-compatibility';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, useWorkspace } from '../workspace';

let seq = 0;
const newId = () => `e003-371-${++seq}`;
const cleanups: Array<() => void> = [];

function LiveDatabaseView({ id, editable }: { id: string; editable: boolean }) {
  const state = useWorkspace();
  const page = state.pages[id];
  if (!page) return null;
  return createElement(DatabaseView, { page, editable });
}

async function flushTicks(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4));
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

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeTestVault(extraFiles: Record<string, string> = {}) {
  const dbId = 'db-budget';
  const rowOneId = 'row-one';
  const rowTwoId = 'row-two';
  const rowEmptyId = 'row-empty';
  const hostId = 'note-report';

  const dbMarkdown = `---
# Keep database YAML comment
kind: database
customDbKey: keep-db-371
database:
  properties:
    - id: amountText
      name: Amount
      type: text
    - id: invalidOnly
      name: Label
      type: text
    - id: doubled
      name: Summary
      type: formula
      formula: prop("Amount")
  views:
    - id: tbl
      name: Table
      type: table
      filters:
        - id: f1
          prop: amountText
          op: notEmpty
          value: ""
---
# Budget
`;

  const rowOneMarkdown = `---
# Keep row one YAML comment
okfRowId: okf-row-1
anchor: &rowAnchor
  tag: alpha
mirror: *rowAnchor
Amount: "150"
Label: alpha-text
---
Row one body.
`;

  const rowTwoMarkdown = `---
okfRowId: okf-row-2
Amount: abc
Label: beta-text
---
Row two body.
`;

  const rowEmptyMarkdown = `---
okfRowId: okf-row-3
---
Row three body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-budget',
    sourceDatabaseId: dbId,
    title: 'Budget Grid',
    columnOrder: ['amountText', 'invalidOnly'],
    filter: null,
  };

  const hostMarkdown = `---
hostKey: preserve-host
---
# Report

${encodePolarisDadosViewMarker(linkedView)}
`;

  const files: Record<string, string> = {
    'Budget.md': dbMarkdown,
    'Budget/Item One.md': rowOneMarkdown,
    'Budget/Item Two.md': rowTwoMarkdown,
    'Budget/Item Three.md': rowEmptyMarkdown,
    'Report.md': hostMarkdown,
    ...extraFiles,
  };

  const registryPages: Record<string, { id: string; parent?: string; created: number; order: number }> = {
    'Budget.md': { id: dbId, created: 1, order: 0 },
    'Budget/Item One.md': { id: rowOneId, parent: dbId, created: 2, order: 0 },
    'Budget/Item Two.md': { id: rowTwoId, parent: dbId, created: 3, order: 1 },
    'Budget/Item Three.md': { id: rowEmptyId, parent: dbId, created: 4, order: 2 },
    'Report.md': { id: hostId, created: 5, order: 1 },
  };

  let extraOrder = 10;
  for (const path of Object.keys(extraFiles)) {
    if (!registryPages[path]) {
      registryPages[path] = {
        id: `extra-${extraOrder}`,
        ...(path.startsWith('Budget/') ? { parent: dbId } : {}),
        created: extraOrder,
        order: extraOrder,
      };
      extraOrder += 1;
    }
  }

  const vault = new MemoryVault({
    ...files,
    '.morrow/workspace.json': JSON.stringify({ version: 1, pages: registryPages }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });

  return { vault, dbId, rowOneId, rowTwoId, rowEmptyId, hostId };
}

afterEach(async () => {
  setPreferences({ locale: 'en', readingMode: false });
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G61 (#371 · PAR-011 / PAR-012): searchable property creation, keyboard descriptions, and conversion preview', () => {
  it('creates properties by searching type, icon, currency, and timezone; toggles description via keyboard; and persists/omits defaults cleanly on reopen', async () => {
    setPreferences({ locale: 'pt', readingMode: false });
    const { vault, dbId } = makeTestVault();

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
    });

    await act(async () => {
      root.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    await flushTicks();

    // 1. Open "Add a property" from table '+' column, search "number" in PT locale, pick icon & currency BRL
    const addBtn = await waitForSelector<HTMLButtonElement>(
      host,
      'th.db-col-add button',
    );
    await act(async () => {
      addBtn.click();
    });
    await flushTicks();

    const nameInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-create-name"]',
    );
    await act(async () => {
      setInputValue(nameInput, 'Price');
    });

    const typePickerBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-create-type"]',
    );
    await act(async () => {
      typePickerBtn.click();
    });
    await flushTicks();

    const typeSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-popover .select-search input',
    );
    await act(async () => {
      setInputValue(typeSearch, 'number');
    });
    await flushTicks();

    const numberOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent?.includes('Número'),
    );
    expect(numberOption).toBeTruthy();
    await act(async () => {
      numberOption!.click();
    });
    await flushTicks();

    // Pick icon by searching "coins"
    const iconPickerBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-icon-picker"]',
    );
    await act(async () => {
      iconPickerBtn.click();
    });
    await flushTicks();
    const iconSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-icon-search"]',
    );
    await act(async () => {
      setInputValue(iconSearch, 'coins');
    });
    await flushTicks();
    const coinsBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-icon-option"][data-icon-value="icon:coins"]',
    );
    await act(async () => {
      coinsBtn.click();
    });
    await flushTicks();

    // Pick currency BRL by searching "BRL"
    const currencyBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-create-currency"]',
    );
    await act(async () => {
      currencyBtn.click();
    });
    await flushTicks();
    const currencySearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-popover .select-search input',
    );
    await act(async () => {
      setInputValue(currencySearch, 'BRL');
    });
    await flushTicks();
    const brlOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent?.includes('BRL'),
    );
    expect(brlOption).toBeTruthy();
    await act(async () => {
      brlOption!.click();
    });
    await flushTicks();

    const submitCreate = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-create-submit"]',
    );
    await act(async () => {
      submitCreate.click();
    });
    await flushTicks();

    // 2. Create a date property with timezone America/Sao_Paulo via InsertColumnPopover (searching "date")
    const priceHeaderBtn = await waitForSelector<HTMLButtonElement>(
      host,
      'th[data-col-id] button.db-header',
    );
    const priceHeader = [...host.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Price'),
    );
    expect(priceHeader).toBeTruthy();
    expect(priceHeader!.querySelector('.flat-icon')).toBeTruthy();
    void priceHeaderBtn;

    await act(async () => {
      priceHeader!.click();
    });
    await flushTicks();

    // Configure description on Price
    const descInput = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-description"]',
    );
    await act(async () => {
      setInputValue(descInput, 'Unit price in Brazilian Reais');
      descInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    // Insert right -> create "Scheduled" searching "date" and timezone "America/Sao_Paulo"
    const insertRight = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="col-insert-right"]',
    );
    await act(async () => {
      insertRight.click();
    });
    await flushTicks();

    const insertName = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="col-insert-name"]',
    );
    await act(async () => {
      setInputValue(insertName, 'Scheduled');
    });
    const insertTypeBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="col-insert-type-picker"]',
    );
    await act(async () => {
      insertTypeBtn.click();
    });
    await flushTicks();
    const insertTypeSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-popover .select-search input',
    );
    await act(async () => {
      setInputValue(insertTypeSearch, 'date');
    });
    await flushTicks();
    const dateOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent?.includes('Data'),
    );
    expect(dateOption).toBeTruthy();
    await act(async () => {
      dateOption!.click();
    });
    await flushTicks();

    const tzBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-create-timezone"]',
    );
    await act(async () => {
      tzBtn.click();
    });
    await flushTicks();
    const tzSearch = await waitForSelector<HTMLInputElement>(
      document.body,
      '.select-popover .select-search input',
    );
    await act(async () => {
      setInputValue(tzSearch, 'Sao_Paulo');
    });
    await flushTicks();
    const spOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent?.includes('America/Sao_Paulo'),
    );
    expect(spOption).toBeTruthy();
    await act(async () => {
      spOption!.click();
    });
    await flushTicks();

    const insertSubmit = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="col-insert-submit"]',
    );
    await act(async () => {
      insertSubmit.click();
    });
    await flushTicks();

    // 3. Verify keyboard-accessible description trigger in header: Enter / Space opens, Escape closes
    const priceProp = session.getState().pages[dbId]!.database!.properties.find((p) => p.name === 'Price')!;
    const infoBtn = await waitForSelector<HTMLButtonElement>(
      host,
      `button[data-action="col-description-trigger"][data-prop-id="${priceProp.id}"]`,
    );
    expect(infoBtn.tabIndex).not.toBe(-1);

    await act(async () => {
      infoBtn.focus();
      infoBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();
    const tooltip = await waitForSelector<HTMLElement>(
      document.body,
      `[role="tooltip"][data-prop-description-popover="${priceProp.id}"]`,
    );
    expect(tooltip.textContent).toBe('Unit price in Brazilian Reais');
    expect(infoBtn.getAttribute('aria-describedby')).toBe(tooltip.id);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks();
    expect(document.body.querySelector(`[data-prop-description-popover="${priceProp.id}"]`)).toBeNull();

    // Space also toggles open
    await act(async () => {
      infoBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    await flushTicks();
    expect(document.body.querySelector(`[data-prop-description-popover="${priceProp.id}"]`)).not.toBeNull();

    await act(async () => {
      infoBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks();
    expect(document.body.querySelector(`[data-prop-description-popover="${priceProp.id}"]`)).toBeNull();

    // 4. Save, reopen, and verify metadata persisted in YAML & state
    await session.flush();
    const savedDbText = vault.text('Budget.md')!;
    expect(savedDbText).toContain('icon: icon:coins');
    expect(savedDbText).toContain('description: Unit price in Brazilian Reais');
    expect(savedDbText).toContain('display: currency');
    expect(savedDbText).toContain('currency: BRL');
    expect(savedDbText).toContain('timezone: America/Sao_Paulo');
    expect(savedDbText).toContain('# Keep database YAML comment');

    const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedResult.ok) throw new Error(reopenedResult.error);
    const reopened = reopenedResult.value;
    cleanups.push(() => void reopened.close());

    const reopenedPrice = reopened.getState().pages[dbId]!.database!.properties.find((p) => p.name === 'Price')!;
    const reopenedScheduled = reopened
      .getState()
      .pages[dbId]!.database!.properties.find((p) => p.name === 'Scheduled')!;
    expect(reopenedPrice).toMatchObject({
      type: 'number',
      icon: 'icon:coins',
      description: 'Unit price in Brazilian Reais',
      display: 'currency',
      currency: 'BRL',
    });
    expect(reopenedScheduled).toMatchObject({
      type: 'date',
      timezone: 'America/Sao_Paulo',
    });

    // 5. Clear icon, description, currency, and timezone back to defaults -> YAML omits them
    setSession(session);
    const priceBtnAgain = [...host.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Price'),
    )!;
    await act(async () => {
      priceBtnAgain.click();
    });
    await flushTicks();

    const iconBtnEdit = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-icon-picker"]',
    );
    await act(async () => {
      iconBtnEdit.click();
    });
    await flushTicks();
    const clearIconBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-icon-clear"]',
    );
    await act(async () => {
      clearIconBtn.click();
    });
    await flushTicks();

    const descEdit = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-description"]',
    );
    await act(async () => {
      setInputValue(descEdit, '');
      descEdit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushTicks();

    const plainNumBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.db-panel [role="radio"]')].find(
      (btn) => btn.textContent === 'Número',
    )!;
    await act(async () => {
      plainNumBtn.click();
    });
    await flushTicks();

    await session.flush();
    const clearedText = vault.text('Budget.md')!;
    expect(clearedText).not.toContain('icon: icon:coins');
    expect(clearedText).not.toContain('description: Unit price');
    expect(clearedText).not.toContain('currency: BRL');
  }, 15_000);

  it('shows readable conversion preview with impact, refuses invalid/canceled conversions without disk changes, and applies confirmed conversion atomically to PolarisDadosView', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, dbId, hostId } = makeTestVault();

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
    cleanups.push(
      () => {
        act(() => {
          originRoot.unmount();
          noteRoot.unmount();
        });
      },
    );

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
    await flushTicks(12);

    // Snapshot raw disk bytes before any conversion attempt
    const dbBefore = vault.text('Budget.md')!;
    const rowOneBefore = vault.text('Budget/Item One.md')!;
    const rowTwoBefore = vault.text('Budget/Item Two.md')!;
    const rowThreeBefore = vault.text('Budget/Item Three.md')!;

    // 1. Open "Label" (all non-empty rows incompatible for number) -> preview blocks conversion
    const labelHeader = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Label'),
    )!;
    await act(async () => {
      labelHeader.click();
    });
    await flushTicks();

    const typeSelectBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-type-select"]',
    );
    await act(async () => {
      typeSelectBtn.click();
    });
    await flushTicks();
    const numOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent === 'Number',
    )!;
    await act(async () => {
      numOption.click();
    });
    await flushTicks();

    const blocker = await waitForSelector<HTMLElement>(document.body, '[data-conversion-blocker="all-incompatible"]');
    expect(blocker.textContent).toMatch(/cannot convert/i);
    const confirmBlockedBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-convert-confirm"]',
    );
    expect(confirmBlockedBtn.disabled).toBe(true);

    // Cancel and verify disk is 100% untouched
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-convert-cancel"]')!.click();
    });
    await session.flush();
    expect(vault.text('Budget.md')).toBe(dbBefore);
    expect(vault.text('Budget/Item One.md')).toBe(rowOneBefore);
    expect(vault.text('Budget/Item Two.md')).toBe(rowTwoBefore);
    expect(vault.text('Budget/Item Three.md')).toBe(rowThreeBefore);

    // Close popover
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushTicks();

    // 2. Open "Amount" (partial conversion: "150" -> 150, "abc" -> incompatible, empty -> unchanged)
    const amountHeader = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (btn) => btn.textContent?.includes('Amount'),
    )!;
    await act(async () => {
      amountHeader.click();
    });
    await flushTicks();

    const amountTypeBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-type-select"]',
    );
    await act(async () => {
      amountTypeBtn.click();
    });
    await flushTicks();
    const numOption2 = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent === 'Number',
    )!;
    await act(async () => {
      numOption2.click();
    });
    await flushTicks();

    const previewEl = await waitForSelector<HTMLElement>(document.body, '[data-conversion-preview="true"]');
    expect(previewEl.querySelector('[data-conversion-count="converted"]')?.textContent).toContain('1');
    expect(previewEl.querySelector('[data-conversion-count="empty"]')?.textContent).toContain('1');
    expect(previewEl.querySelector('[data-conversion-count="incompatible"]')?.textContent).toContain('1');
    expect(previewEl.textContent).toContain('150');
    expect(previewEl.textContent).toContain('abc');
    expect(previewEl.querySelector('[data-conversion-impact="true"]')?.textContent).toContain('1');

    // Without checking explicit loss acknowledgment, Confirm remains disabled
    const confirmLossBtn = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="prop-convert-confirm"]',
    );
    expect(confirmLossBtn.disabled).toBe(true);

    // Cancel first -> schema and rows stay untouched
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-convert-cancel"]')!.click();
    });
    await session.flush();
    expect(session.getState().pages[dbId]!.database!.properties.find((p) => p.id === 'amountText')!.type).toBe('text');
    expect(vault.text('Budget.md')).toBe(dbBefore);
    expect(vault.text('Budget/Item One.md')).toBe(rowOneBefore);
    expect(vault.text('Budget/Item Two.md')).toBe(rowTwoBefore);

    // Select Number again, acknowledge loss, and confirm
    await act(async () => {
      amountTypeBtn.click();
    });
    await flushTicks();
    const numOption3 = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (btn) => btn.textContent === 'Number',
    )!;
    await act(async () => {
      numOption3.click();
    });
    await flushTicks();

    const ackCheckbox = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-convert-ack-loss"]',
    );
    await act(async () => {
      ackCheckbox.click();
    });
    await flushTicks();
    expect(
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-convert-confirm"]')!.disabled,
    ).toBe(false);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-convert-confirm"]')!.click();
    });
    await flushTicks(10);
    await session.flush();

    // Schema & values updated atomically, unknown YAML preserved, PolarisDadosView updated
    const updatedProp = session.getState().pages[dbId]!.database!.properties.find((p) => p.id === 'amountText')!;
    expect(updatedProp.type).toBe('number');
    expect(session.getState().pages['row-one']!.properties.amountText).toBe(150);
    expect(session.getState().pages['row-two']!.properties.amountText).toBeUndefined();

    const updatedDbText = vault.text('Budget.md')!;
    expect(updatedDbText).toContain('# Keep database YAML comment');
    expect(updatedDbText).toContain('customDbKey: keep-db-371');
    expect(updatedDbText).toContain('type: number');

    const updatedRowOneText = vault.text('Budget/Item One.md')!;
    expect(updatedRowOneText).toContain('# Keep row one YAML comment');
    expect(updatedRowOneText).toContain('okfRowId: okf-row-1');
    expect(updatedRowOneText).toContain('Amount: 150');

    const updatedRowTwoText = vault.text('Budget/Item Two.md')!;
    expect(updatedRowTwoText).toContain('okfRowId: okf-row-2');
    expect(updatedRowTwoText).not.toContain('Amount: abc');

    expect(vault.text('Budget/Item Three.md')).toBe(rowThreeBefore);

    // PolarisDadosView updated th type metadata & reflects converted row values
    const linkedTh = await waitForSelector<HTMLTableCellElement>(
      noteHost,
      'th[data-col-id="amountText"][data-column-type="number"]',
    );
    expect(linkedTh).toBeTruthy();
    const linkedCell = noteHost.querySelector<HTMLTableCellElement>(
      'tr[data-row-id="row-one"] td[data-col-id="amountText"]',
    );
    expect(linkedCell?.textContent).toContain('150');
  });

  it('refuses conversion when a #357 protected row exists in the database and translates UI in en/pt/es', async () => {
    const { vault, dbId } = makeTestVault({
      'Budget/Protected.md': E003_FUTURE_MARKER,
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
    });

    for (const [locale, expectedTitle, expectedBlocker] of [
      ['en', 'Preview conversion', /protected/i],
      ['pt', 'Prévia da conversão', /protegido/i],
      ['es', 'Vista previa de conversión', /protegida/i],
    ] as const) {
      await act(async () => {
        setPreferences({ locale, readingMode: false });
        root.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      });
      await flushTicks();

      const amountHeader = await waitForSelector<HTMLButtonElement>(
        host,
        'th[data-col-id="amountText"] button.db-header',
      );
      await act(async () => {
        amountHeader.click();
      });
      await flushTicks();

      const typeBtn = await waitForSelector<HTMLButtonElement>(
        document.body,
        'button[data-action="prop-type-select"]',
      );
      await act(async () => {
        typeBtn.click();
      });
      await flushTicks();
      const firstOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
        (btn) => btn.getAttribute('aria-selected') === 'false',
      )!;
      await act(async () => {
        firstOption.click();
      });
      await flushTicks();

      const preview = await waitForSelector<HTMLElement>(document.body, '[data-conversion-preview="true"]');
      expect(preview.textContent).toContain(expectedTitle);
      const blocker = await waitForSelector<HTMLElement>(document.body, '[data-conversion-blocker="protected"]');
      expect(blocker.textContent).toMatch(expectedBlocker);
      expect(
        document.body.querySelector<HTMLButtonElement>('button[data-action="prop-convert-confirm"]')!.disabled,
      ).toBe(true);

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await flushTicks();
    }

    expect(vault.text('Budget/Protected.md')).toBe(E003_FUTURE_MARKER);
    expect(session.getState().pages[dbId]!.database!.properties.find((p) => p.id === 'amountText')!.type).toBe('text');
  });
});
