// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { EditorContent } from '@tiptap/react';
import { afterEach, describe, expect, it } from 'vitest';
import { documentFormulaResult } from '../../core/database';
import { encodeInlineFormulaAttrs, inlineFormulaMarkerFromHtml } from '../../core/inlineFormula';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setSession } from '../workspace';
import { CalculatedResult } from './CalculatedResult';
import { registerPageEditorCoordinator } from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';

let activeSession: WorkspaceSession | null = null;
let activeEditor: Editor | null = null;
let activeCoordinator: PageEditorCoordinator | null = null;
let activeHost: HTMLDivElement | null = null;
let activeRoot: Root | null = null;

async function flushTicks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
}

function setTextareaValue(input: HTMLTextAreaElement, value: string, caret = value.length): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('input', { bubbles: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function resultAttrs(editor: Editor): Record<string, unknown> | null {
  let attrs: Record<string, unknown> | null = null;
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'calculatedResult') attrs = node.attrs;
  });
  return attrs;
}

afterEach(async () => {
  activeCoordinator?.dispose();
  activeCoordinator = null;
  if (activeRoot) {
    await act(async () => activeRoot?.unmount());
    activeRoot = null;
  }
  if (activeEditor) {
    await act(async () => activeEditor?.destroy());
    activeEditor = null;
  }
  activeHost?.remove();
  activeHost = null;
  if (activeSession) await activeSession.close();
  activeSession = null;
  document.body.innerHTML = '';
});

describe('calculated result named references (#395)', () => {
  it('inserts, keeps offsets while editing, and persists a control binding from another page', async () => {
    const resultMarker = encodeInlineFormulaAttrs({
      resultId: 'total',
      pageId: 'summary',
      name: 'Total',
      formula: '1',
      bindings: [],
      outputType: 'auto',
      format: {},
    });
    if (!resultMarker) throw new Error('Could not create the synthetic result marker.');
    const vault = new MemoryVault({
      'Inputs.md': '---\ntitle: Inputs\n---\nForecast\n',
      'Summary.md': `---\ntitle: Summary\n---\n<span data-morrow-result="${resultMarker}">Total</span>\n`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Inputs.md': { id: 'inputs', created: 1, order: 0 },
          'Summary.md': { id: 'summary', created: 2, order: 1 },
        },
      }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    expect(
      activeSession.execute({
        type: 'page.control.configure',
        id: 'inputs',
        now: 3,
        control: { id: 'forecast', name: 'Forecast', type: 'number', value: 0.5, defaultValue: 0.5 },
      }).ok,
    ).toBe(true);
    const pageId = 'summary';
    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    const initialDoc = activeSession.getState().docs[pageId]!;
    activeCoordinator = registerPageEditorCoordinator(activeSession, pageId, initialDoc, true, () => {});
    await act(async () => {
      activeEditor = new Editor({
        extensions: [
          StarterKit,
          CalculatedResult.configure({ hostPageId: pageId }),
          activeCoordinator!.extension,
        ],
        content: initialDoc,
        onUpdate: activeCoordinator!.handleUpdate,
      });
      activeCoordinator!.attach(activeEditor);
      activeRoot = createRoot(activeHost!);
      activeRoot.render(createElement(EditorContent, { editor: activeEditor }));
      activeCoordinator!.ready();
    });
    await flushTicks();

    const value = activeHost.querySelector<HTMLButtonElement>('.calculated-result');
    expect(value, activeHost.innerHTML).not.toBeNull();
    await act(async () => value!.click());
    const input = activeHost.querySelector<HTMLTextAreaElement>('.calculated-result-popover textarea');
    const picker = activeHost.querySelector<HTMLSelectElement>(
      '[data-testid="formula-named-reference-picker"]',
    );
    expect(input).toBeDefined();
    expect(picker).toBeDefined();
    await act(async () => setTextareaValue(input!, ''));
    const choice = [...picker!.options].find(
      (option) => option.textContent?.includes('Inputs') && option.textContent.includes('Forecast'),
    );
    expect(choice).toBeDefined();
    await act(async () => setSelectValue(picker!, choice!.value));
    expect(input!.value).toBe('Forecast');

    await act(async () => setTextareaValue(input!, '1 + Forecast'));
    await act(async () =>
      activeHost!.querySelector<HTMLButtonElement>('.calculated-result-actions .primary')?.click(),
    );
    await flushTicks();

    const savedAttrs = resultAttrs(activeEditor!);
    expect(savedAttrs).toMatchObject({
      formula: '1 + Forecast',
      bindings: [
        { start: 4, end: 12, source: 'Forecast', kind: 'control', pageId: 'inputs', controlId: 'forecast' },
      ],
    });
    expect(activeHost.querySelector('.calculated-result-value')?.textContent).toBe('1.5');
    expect(activeCoordinator!.commit()).toBe(true);
    expect(await activeSession.flush()).toBe(true);
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({
      value: 1.5,
      error: null,
    });

    const savedMarker = /data-morrow-result=["']([^"']+)["']/.exec(vault.text('Summary.md') ?? '')?.[1];
    expect(savedMarker).toBeDefined();
    expect(inlineFormulaMarkerFromHtml(`<span data-morrow-result="${savedMarker}">`)).toMatchObject({
      pageId: 'summary',
      formula: '1 + Forecast',
      bindings: [{ pageId: 'inputs', controlId: 'forecast', kind: 'control', start: 4, end: 12 }],
    });

    expect(await activeSession.close()).toBe(true);
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    setSession(activeSession);
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({
      value: 1.5,
      error: null,
    });
  });

  it('resolves table and column IDs from a regular note after renames and reports deletion', async () => {
    const formula = 'Sum(Inventory.Amount)';
    const resultMarker = encodeInlineFormulaAttrs({
      resultId: 'total',
      pageId: 'summary',
      name: 'Total',
      formula,
      bindings: [
        { start: 4, end: 13, source: 'Inventory', kind: 'database', databaseId: 'inventory' },
        {
          start: 14,
          end: 20,
          source: 'Amount',
          kind: 'property',
          databaseId: 'inventory',
          propertyId: 'amount',
        },
      ],
      outputType: 'auto',
      format: {},
    });
    if (!resultMarker) throw new Error('Could not create the synthetic result marker.');
    const vault = new MemoryVault({
      'Inventory.md': `---\nkind: database\ndatabase:\n  properties:\n    - id: amount\n      name: Amount\n      type: number\n  views:\n    - id: table\n      name: Table\n      type: table\n      columns: [amount]\n---\n# Inventory\n`,
      'Inventory/Alpha.md': '---\nAmount: 40\n---\nAlpha\n',
      'Summary.md': `---\ntitle: Summary\n---\n<span data-morrow-result="${resultMarker}">Total</span>\n`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Inventory.md': { id: 'inventory', created: 1, order: 0 },
          'Inventory/Alpha.md': { id: 'row-alpha', parent: 'inventory', created: 2, order: 0 },
          'Summary.md': { id: 'summary', created: 3, order: 1 },
        },
      }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);

    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({ value: 40, error: null });
    const originalSummary = JSON.stringify(activeSession.getState().docs.summary);
    expect(activeSession.execute({ type: 'page.rename', id: 'inventory', title: 'Renamed inventory', now: 4 }).ok).toBe(
      true,
    );
    let inventory = activeSession.getState().pages.inventory!.database!;
    expect(
      activeSession.execute({
        type: 'database.set',
        id: 'inventory',
        now: 5,
        database: {
          ...inventory,
          properties: inventory.properties.map((property) =>
            property.id === 'amount' ? { ...property, name: 'Renamed amount' } : property,
          ),
        },
      }).ok,
    ).toBe(true);
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({ value: 40, error: null });
    expect(JSON.stringify(activeSession.getState().docs.summary)).toBe(originalSummary);

    inventory = activeSession.getState().pages.inventory!.database!;
    expect(
      activeSession.execute({
        type: 'database.set',
        id: 'inventory',
        now: 6,
        database: { ...inventory, properties: [] },
      }).ok,
    ).toBe(true);
    expect(documentFormulaResult('summary', 'total', activeSession.getState()).error).toBe(
      'Bound column “Amount” no longer exists.',
    );
  });

  it('reassigns a duplicate-title table column by ID, saves the adjacent binding, and leaves both tables unchanged', async () => {
    const formula = 'Sum(Inventory.Amount) + Forecast';
    const resultMarker = encodeInlineFormulaAttrs({
      resultId: 'total',
      pageId: 'summary',
      name: 'Total',
      formula,
      bindings: [
        { start: 4, end: 13, source: 'Inventory', kind: 'database', databaseId: 'inventory-one' },
        {
          start: 14,
          end: 20,
          source: 'Amount',
          kind: 'property',
          databaseId: 'inventory-one',
          propertyId: 'amount-one',
        },
        { start: 24, end: 32, source: 'Forecast', kind: 'control', pageId: 'inputs', controlId: 'forecast' },
      ],
      outputType: 'auto',
      format: {},
    });
    if (!resultMarker) throw new Error('Could not create the synthetic result marker.');
    const database = (propertyId: string) => `---
title: Inventory
kind: database
database:
  properties:
    - id: ${propertyId}
      name: Amount
      type: number
  views:
    - id: table
      name: Table
      type: table
      columns: [${propertyId}]
---
# Inventory
`;
    const vault = new MemoryVault({
      'Inputs.md': '---\ntitle: Inputs\n---\nForecast\n',
      'Inventory.md': database('amount-one'),
      'Inventory/Alpha.md': '---\nAmount: 40\n---\nAlpha\n',
      'Inventory copy.md': database('amount-two'),
      'Inventory copy/Alpha.md': '---\nAmount: 50\n---\nAlpha\n',
      'Summary.md': `---\ntitle: Summary\n---\n<span data-morrow-result="${resultMarker}">Total</span>\n`,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: {
          'Inputs.md': { id: 'inputs', created: 1, order: 0 },
          'Inventory.md': { id: 'inventory-one', created: 2, order: 1 },
          'Inventory/Alpha.md': { id: 'inventory-one-row', parent: 'inventory-one', created: 3, order: 0 },
          'Inventory copy.md': { id: 'inventory-two', created: 4, order: 2 },
          'Inventory copy/Alpha.md': { id: 'inventory-two-row', parent: 'inventory-two', created: 5, order: 0 },
          'Summary.md': { id: 'summary', created: 6, order: 3 },
        },
      }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    const originalTableState = ['inventory-one', 'inventory-one-row', 'inventory-two', 'inventory-two-row'].map(
      (id) => {
        const page = activeSession!.getState().pages[id]!;
        return JSON.stringify({ database: page.database, properties: page.properties });
      },
    );
    expect(
      activeSession.execute({
        type: 'page.control.configure',
        id: 'inputs',
        now: 7,
        control: { id: 'forecast', name: 'Forecast', type: 'number', value: 1, defaultValue: 1 },
      }).ok,
    ).toBe(true);
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({ value: 41, error: null });

    const pageId = 'summary';
    activeHost = document.createElement('div');
    document.body.appendChild(activeHost);
    const initialDoc = activeSession.getState().docs[pageId]!;
    activeCoordinator = registerPageEditorCoordinator(activeSession, pageId, initialDoc, true, () => {});
    await act(async () => {
      activeEditor = new Editor({
        extensions: [
          StarterKit,
          CalculatedResult.configure({ hostPageId: pageId }),
          activeCoordinator!.extension,
        ],
        content: initialDoc,
        onUpdate: activeCoordinator!.handleUpdate,
      });
      activeCoordinator!.attach(activeEditor);
      activeRoot = createRoot(activeHost!);
      activeRoot.render(createElement(EditorContent, { editor: activeEditor }));
      activeCoordinator!.ready();
    });
    await flushTicks();

    const value = activeHost.querySelector<HTMLButtonElement>('.calculated-result');
    expect(value, activeHost.innerHTML).not.toBeNull();
    await act(async () => value!.click());
    const input = activeHost.querySelector<HTMLTextAreaElement>('.calculated-result-popover textarea');
    const picker = activeHost.querySelector<HTMLSelectElement>(
      '[data-testid="formula-named-reference-picker"]',
    );
    expect(input).toBeDefined();
    expect(picker).toBeDefined();
    await act(async () => input!.setSelectionRange(4, 20));
    const choice = [...picker!.options].find(
      (option) => option.textContent?.includes('inventory-two') && option.textContent.includes('Amount'),
    );
    expect(choice).toBeDefined();
    await act(async () => setSelectValue(picker!, choice!.value));
    expect(input!.value).toBe(formula);

    await act(async () =>
      activeHost!.querySelector<HTMLButtonElement>('.calculated-result-actions .primary')?.click(),
    );
    await flushTicks();
    expect(resultAttrs(activeEditor!)).toMatchObject({
      formula,
      bindings: [
        { start: 4, end: 13, source: 'Inventory', kind: 'database', databaseId: 'inventory-two' },
        {
          start: 14,
          end: 20,
          source: 'Amount',
          kind: 'property',
          databaseId: 'inventory-two',
          propertyId: 'amount-two',
        },
        { start: 24, end: 32, source: 'Forecast', kind: 'control', pageId: 'inputs', controlId: 'forecast' },
      ],
    });
    expect(activeHost.querySelector('.calculated-result-value')?.textContent).toBe('51');
    await act(async () => expect(activeCoordinator!.commit()).toBe(true));
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({ value: 51, error: null });
    expect(activeSession.getState().pages['inventory-one-row']!.properties['amount-one']).toBe(40);
    expect(activeSession.getState().pages['inventory-two-row']!.properties['amount-two']).toBe(50);
    expect(await activeSession.flush()).toBe(true);
    expect(['inventory-one', 'inventory-one-row', 'inventory-two', 'inventory-two-row'].map((id) => {
      const page = activeSession!.getState().pages[id]!;
      return JSON.stringify({ database: page.database, properties: page.properties });
    })).toEqual(originalTableState);

    const savedMarker = /data-morrow-result=["']([^"']+)["']/.exec(vault.text('Summary.md') ?? '')?.[1];
    expect(inlineFormulaMarkerFromHtml(`<span data-morrow-result="${savedMarker}">`)).toMatchObject({
      formula,
      bindings: [
        { kind: 'database', databaseId: 'inventory-two', start: 4, end: 13 },
        { kind: 'property', databaseId: 'inventory-two', propertyId: 'amount-two', start: 14, end: 20 },
        { kind: 'control', pageId: 'inputs', controlId: 'forecast', start: 24, end: 32 },
      ],
    });

    expect(await activeSession.close()).toBe(true);
    activeSession = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
      delayMs: 0,
    });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    setSession(activeSession);
    expect(documentFormulaResult('summary', 'total', activeSession.getState())).toEqual({ value: 51, error: null });
  });
});
