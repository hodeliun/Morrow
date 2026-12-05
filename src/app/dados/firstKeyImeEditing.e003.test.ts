// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodePolarisDadosViewMarker } from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { splitFrontmatter } from '../../core/vault/frontmatter';
import {
  E003_FUTURE_DATABASE,
  E003_FUTURE_DATABASE_PATH,
  E003_FUTURE_ROW,
  E003_FUTURE_ROW_PATH,
} from '../../storage/fixtures/e003-fork-compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { DraftInput, PropertyInput } from '../components/database/PropertyValue';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { createDataApi } from '../plugins/dataApi';
import { setSession, useWorkspace } from '../workspace';
import { cellEditStartKey, isImeComposingEvent, numberEditStartKey } from './cellEditing';
import { mountPolarisDados } from './mount';

let seq = 0;
const newId = () => `e003-g64-377-${++seq}`;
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

function setTextControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKey(
  target: HTMLElement,
  options: KeyboardEventInit & { readonly altGraph?: boolean; readonly keyCode?: number },
): KeyboardEvent {
  const { altGraph, keyCode, ...init } = options;
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (altGraph !== undefined) {
    Object.defineProperty(event, 'getModifierState', {
      value: (key: string) => key === 'AltGraph' && altGraph,
    });
  }
  if (keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: keyCode });
  }
  target.dispatchEvent(event);
  return event;
}

function createSyntheticVault() {
  const dbId = 'db-377';
  const rowAlphaId = 'row-377-alpha';
  const rowBetaId = 'row-377-beta';
  const hostId = 'note-377-host';

  const dbMarkdown = `---
# Preserve unknown YAML comment
kind: database
customDbTag: keep-db-377
database:
  properties:
    - id: notes
      name: Notes
      type: text
    - id: details
      name: Details
      type: text
      wrap: true
    - id: score
      name: Score
      type: number
  views:
    - id: tbl
      name: Table
      type: table
      columns: [notes, details, score]
---
# Tasks
`;

  const rowAlphaMarkdown = `---
# Keep row comment & anchor
customRowKey: keep-alpha-377
anchor: &rowAnchor
  tag: alpha
mirror: *rowAnchor
Notes: Initial Alpha
Details: Initial multiline
Score: 10
---
Alpha body.
`;

  const rowBetaMarkdown = `---
Notes: Initial Beta
Details: Beta details
Score: 20
---
Beta body.
`;

  const linkedView: PolarisDadosViewData = {
    version: 1,
    viewId: 'lv-377',
    sourceDatabaseId: dbId,
    title: 'Linked Focus Grid',
    columnOrder: ['notes', 'details', 'score'],
    filter: null,
  };

  const hostMarkdown = `---
hostMarker: keep-host-377
---
# Host Note

${encodePolarisDadosViewMarker(linkedView)}
`;

  const vault = new MemoryVault({
    'Tasks.md': dbMarkdown,
    'Tasks/Alpha.md': rowAlphaMarkdown,
    'Tasks/Beta.md': rowBetaMarkdown,
    'Host Note.md': hostMarkdown,
    [E003_FUTURE_DATABASE_PATH]: E003_FUTURE_DATABASE,
    [E003_FUTURE_ROW_PATH]: E003_FUTURE_ROW,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Tasks.md': { id: dbId, created: 1, order: 0 },
        'Tasks/Alpha.md': { id: rowAlphaId, parent: dbId, created: 2, order: 0 },
        'Tasks/Beta.md': { id: rowBetaId, parent: dbId, created: 3, order: 1 },
        'Host Note.md': { id: hostId, created: 4, order: 1 },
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
    hostId,
    alphaPath: 'Tasks/Alpha.md',
    betaPath: 'Tasks/Beta.md',
    dbPath: 'Tasks.md',
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('first-key editing, IME composition, keyboard shortcuts, and safe blur commit (#377 · PAR-022)', () => {
  it('classifies printable text/numeric start keys and IME composition keys cleanly', () => {
    for (const key of ['a', ' ', 'ç', '東京', '🌱']) {
      expect(cellEditStartKey({ key })).toEqual({ kind: 'text', text: key });
    }
    for (const key of ['0', '7', '-', '+', '.', ',']) {
      expect(numberEditStartKey({ key })).toEqual({ kind: 'text', text: key });
    }
    for (const key of [' ', 'a', 'Enter', 'Escape', 'ArrowRight', 'Tab']) {
      expect(numberEditStartKey({ key })).toEqual({ kind: 'none' });
    }
    expect(cellEditStartKey({ key: 'c', ctrlKey: true })).toEqual({ kind: 'none' });
    expect(cellEditStartKey({ key: '@', ctrlKey: true, altKey: true, altGraph: true })).toEqual({
      kind: 'text',
      text: '@',
    });
    for (const evt of [
      { key: 'Dead' },
      { key: 'Process' },
      { key: 'a', isComposing: true },
      { key: 'a', keyCode: 229 },
    ]) {
      expect(cellEditStartKey(evt)).toEqual({ kind: 'composition' });
      expect(numberEditStartKey(evt)).toEqual({ kind: 'composition' });
    }
    expect(isImeComposingEvent({ key: 'Enter', isComposing: true })).toBe(true);
    expect(isImeComposingEvent({ key: 'Escape', keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ key: 'Enter' }, true)).toBe(true);
    expect(isImeComposingEvent({ key: 'Enter' }, false)).toBe(false);
  });

  it('supports first-key editing for text and number in Origin DatabaseView and PolarisDadosView, IME composition guards, shortcuts, #370 Shift+Enter preservation, and external blur without stealing focus', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, getApplyCount, dbId, rowAlphaId, rowBetaId, hostId, alphaPath, betaPath, dbPath } =
      fixture;

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    const noteExternalInput = document.createElement('input');
    noteExternalInput.type = 'text';
    noteExternalInput.setAttribute('aria-label', 'Same Note Control');
    const noteExternalButton = document.createElement('button');
    noteExternalButton.type = 'button';
    noteExternalButton.textContent = 'Note Action';
    noteHost.append(noteExternalInput, noteExternalButton);
    const noteEditorHost = document.createElement('div');
    noteHost.append(noteEditorHost);
    document.body.append(originHost, noteHost);

    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteEditorHost);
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
    const lvRoot = await waitForSelector<HTMLElement>(noteEditorHost, '.polaris-dados-linked-provider-root');
    await waitForSelector<HTMLTableElement>(lvRoot, 'table.polaris-dados-grid');

    // --- 1. Origin DatabaseView: First-key editing on NumberCell + Escape discard without disk write + Enter commit ---
    const originScoreBtn = originTable.querySelector<HTMLButtonElement>(
      'button[aria-label="Score of Alpha"]',
    )!;
    const writesBeforeOriginEscape = getApplyCount();
    const alphaBytesBefore = vault.text(alphaPath);
    await act(async () => {
      originScoreBtn.focus();
      dispatchKey(originScoreBtn, { key: '7' });
    });
    await flushTicks(2);
    const originScoreInput = await waitForSelector<HTMLInputElement>(
      originTable,
      'input[aria-label="Score of Alpha"]',
    );
    expect(originScoreInput.value).toBe('7');
    expect(document.activeElement).toBe(originScoreInput);

    // Escape discards draft, restores 10, performs 0 writes, and returns focus to cell button
    await act(async () => {
      dispatchKey(originScoreInput, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(originTable.querySelector('input[aria-label="Score of Alpha"]')).toBeNull();
    const restoredOriginScoreBtn = originTable.querySelector<HTMLButtonElement>(
      'button[aria-label="Score of Alpha"]',
    )!;
    expect(restoredOriginScoreBtn.textContent?.trim()).toBe('10');
    expect(document.activeElement).toBe(restoredOriginScoreBtn);
    expect(getApplyCount()).toBe(writesBeforeOriginEscape);
    expect(vault.text(alphaPath)).toBe(alphaBytesBefore);

    // First-key '7' -> append '5' -> Enter commits 75 and keeps focus on cell button
    await act(async () => {
      dispatchKey(restoredOriginScoreBtn, { key: '7' });
    });
    await flushTicks(2);
    const originScoreInput2 = await waitForSelector<HTMLInputElement>(
      originTable,
      'input[aria-label="Score of Alpha"]',
    );
    await act(async () => {
      setTextControlValue(originScoreInput2, '75');
      dispatchKey(originScoreInput2, { key: 'Enter' });
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(75);
    const originScoreBtnAfterEnter = originTable.querySelector<HTMLButtonElement>(
      'button[aria-label="Score of Alpha"]',
    )!;
    expect(originScoreBtnAfterEnter.textContent?.trim()).toBe('75');
    expect(document.activeElement).toBe(originScoreBtnAfterEnter);

    // --- 2. Origin DatabaseView: IME composition + #370 Shift+Enter + Escape + Ctrl+Enter on text & WrappedText ---
    const originNotesInput = originTable.querySelector<HTMLInputElement>(
      'input[aria-label="Notes of Alpha"]',
    )!;
    await act(async () => {
      originNotesInput.focus();
      setTextControlValue(originNotesInput, 'Draft #370');
      const shiftEnter = dispatchKey(originNotesInput, { key: 'Enter', shiftKey: true });
      expect(shiftEnter.defaultPrevented).toBe(false);
    });
    await flushTicks(2);
    // Regression #370: Shift+Enter in non-wrapped text cell preserves draft & focus and does NOT expand row
    expect(originNotesInput.closest('tr')?.dataset.expanded).toBeUndefined();
    expect(document.activeElement).toBe(originNotesInput);
    expect(originNotesInput.value).toBe('Draft #370');
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Initial Alpha');

    // Escape discards DraftInput draft, restores Initial Alpha, keeps focus on cell input, 0 writes
    const writesBeforeNotesEsc = getApplyCount();
    await act(async () => {
      dispatchKey(originNotesInput, { key: 'Escape' });
    });
    await flushTicks(2);
    expect(originNotesInput.value).toBe('Initial Alpha');
    expect(document.activeElement).toBe(originNotesInput);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Initial Alpha');
    expect(getApplyCount()).toBe(writesBeforeNotesEsc);

    // IME composition in Origin DraftInput: Enter/Escape ignored during composition, commits cleanly after compositionend
    await act(async () => {
      originNotesInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      originNotesInput.dispatchEvent(
        new CompositionEvent('compositionupdate', { data: 'とうきょう', bubbles: true }),
      );
      setTextControlValue(originNotesInput, 'とうきょう');
      dispatchKey(originNotesInput, { key: 'Enter', isComposing: true });
      dispatchKey(originNotesInput, { key: 'Enter', keyCode: 229 });
      dispatchKey(originNotesInput, { key: 'Escape', isComposing: true });
    });
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Initial Alpha');
    expect(originNotesInput.value).toBe('とうきょう');

    await act(async () => {
      setTextControlValue(originNotesInput, '東京タワー');
      originNotesInput.dispatchEvent(new CompositionEvent('compositionend', { data: '東京タワー', bubbles: true }));
      dispatchKey(originNotesInput, { key: 'Enter' });
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('東京タワー');
    expect(document.activeElement).toBe(originNotesInput);

    // Origin WrappedText: Shift+Enter keeps multiline uncommitted; Ctrl+Enter commits and keeps focus
    const originDetailsArea = originTable.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Details of Alpha"]',
    )!;
    await act(async () => {
      originDetailsArea.focus();
      setTextControlValue(originDetailsArea, 'Line 1');
      const shiftEnterWrap = dispatchKey(originDetailsArea, { key: 'Enter', shiftKey: true });
      expect(shiftEnterWrap.defaultPrevented).toBe(false);
    });
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe('Initial multiline');

    await act(async () => {
      setTextControlValue(originDetailsArea, 'Line 1\nLine 2');
      const ctrlEnterWrap = dispatchKey(originDetailsArea, { key: 'Enter', ctrlKey: true });
      expect(ctrlEnterWrap.defaultPrevented).toBe(true);
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe('Line 1\nLine 2');
    expect(document.activeElement).toBe(originDetailsArea);

    // Origin NumberCell IME guard: keyCode 229 / compositionstart blocks Enter & Escape; confirms after compositionend
    const originBetaScoreBtn = originTable.querySelector<HTMLButtonElement>(
      'button[aria-label="Score of Beta"]',
    )!;
    await act(async () => {
      originBetaScoreBtn.focus();
      dispatchKey(originBetaScoreBtn, { key: '4' });
    });
    await flushTicks(2);
    const originBetaScoreInput = await waitForSelector<HTMLInputElement>(
      originTable,
      'input[aria-label="Score of Beta"]',
    );
    await act(async () => {
      originBetaScoreInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setTextControlValue(originBetaScoreInput, '42');
      dispatchKey(originBetaScoreInput, { key: 'Enter', keyCode: 229 });
      dispatchKey(originBetaScoreInput, { key: 'Escape', isComposing: true });
    });
    expect(originTable.querySelector('input[aria-label="Score of Beta"]')).toBe(originBetaScoreInput);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(20);

    await act(async () => {
      originBetaScoreInput.dispatchEvent(new CompositionEvent('compositionend', { data: '42', bubbles: true }));
      // Blur to another control on the same note confirms safely without stealing focus
      noteExternalInput.focus();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(42);
    expect(document.activeElement).toBe(noteExternalInput);

    // Origin DraftInput blur to another control confirms safely without stealing focus
    await act(async () => {
      originNotesInput.focus();
      setTextControlValue(originNotesInput, '東京タワー · blurred');
      noteExternalButton.focus();
    });
    await flushTicks(4);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('東京タワー · blurred');
    expect(document.activeElement).toBe(noteExternalButton);

    // --- 3. PolarisDadosView: First-key editing (text & number), IME, Shift+Enter, Ctrl+Enter, Escape, and external blur ---
    const lvBetaNotesBtn = lvRoot.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="notes"]`,
    )!;
    await act(async () => {
      lvBetaNotesBtn.focus();
      // IME keydown on edit button must NOT start a bogus draft
      const imeKey = dispatchKey(lvBetaNotesBtn, { key: 'Process' });
      expect(imeKey.defaultPrevented).toBe(false);
    });
    expect(lvRoot.querySelector(`textarea[data-row-id="${rowBetaId}"][data-field="notes"]`)).toBeNull();

    // First printable key 'N' starts textarea seeded with 'N'
    await act(async () => {
      const startKey = dispatchKey(lvBetaNotesBtn, { key: 'N' });
      expect(startKey.defaultPrevented).toBe(true);
    });
    await flushTicks(2);
    const lvBetaTextarea = await waitForSelector<HTMLTextAreaElement>(
      lvRoot,
      `textarea[data-row-id="${rowBetaId}"][data-field="notes"]`,
    );
    expect(lvBetaTextarea.value).toBe('N');
    expect(document.activeElement).toBe(lvBetaTextarea);

    // Shift+Enter & plain Enter in PolarisDadosView textarea do NOT confirm prematurely
    await act(async () => {
      const shiftEnter = dispatchKey(lvBetaTextarea, { key: 'Enter', shiftKey: true });
      const plainEnter = dispatchKey(lvBetaTextarea, { key: 'Enter' });
      expect(shiftEnter.defaultPrevented).toBe(false);
      expect(plainEnter.defaultPrevented).toBe(false);
    });
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('Initial Beta');

    // Escape in PolarisDadosView textarea discards draft, writes 0 bytes, and returns focus to cell edit button
    const betaBytesBeforeEsc = vault.text(betaPath);
    const writesBeforeLvEsc = getApplyCount();
    await act(async () => {
      dispatchKey(lvBetaTextarea, { key: 'Escape' });
    });
    await flushTicks(3);
    expect(lvRoot.querySelector(`textarea[data-row-id="${rowBetaId}"][data-field="notes"]`)).toBeNull();
    expect(getApplyCount()).toBe(writesBeforeLvEsc);
    expect(vault.text(betaPath)).toBe(betaBytesBeforeEsc);
    const lvBetaNotesBtnRestored = lvRoot.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="notes"]`,
    )!;
    expect(document.activeElement).toBe(lvBetaNotesBtnRestored);

    // First-key + IME composition + Ctrl+Enter on PolarisDadosView textarea
    await act(async () => {
      dispatchKey(lvBetaNotesBtnRestored, { key: '日' });
    });
    await flushTicks(2);
    const lvBetaTextarea2 = await waitForSelector<HTMLTextAreaElement>(
      lvRoot,
      `textarea[data-row-id="${rowBetaId}"][data-field="notes"]`,
    );
    expect(lvBetaTextarea2.value).toBe('日');
    await act(async () => {
      lvBetaTextarea2.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      lvBetaTextarea2.dispatchEvent(
        new CompositionEvent('compositionupdate', { data: '日本語', bubbles: true }),
      );
      setTextControlValue(lvBetaTextarea2, '日本語');
      const blockedEnter = dispatchKey(lvBetaTextarea2, { key: 'Enter', ctrlKey: true, isComposing: true });
      const blockedEsc = dispatchKey(lvBetaTextarea2, { key: 'Escape', keyCode: 229 });
      expect(blockedEnter.defaultPrevented).toBe(false);
      expect(blockedEsc.defaultPrevented).toBe(false);
    });
    expect(lvRoot.querySelector(`textarea[data-row-id="${rowBetaId}"][data-field="notes"]`)).toBe(lvBetaTextarea2);
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('Initial Beta');

    await act(async () => {
      setTextControlValue(lvBetaTextarea2, '日本語メモ\n2行目');
      lvBetaTextarea2.dispatchEvent(
        new CompositionEvent('compositionend', { data: '日本語メモ\n2行目', bubbles: true }),
      );
      const ctrlEnter = dispatchKey(lvBetaTextarea2, { key: 'Enter', ctrlKey: true });
      expect(ctrlEnter.defaultPrevented).toBe(true);
    });
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.notes).toBe('日本語メモ\n2行目');
    // Origin non-wrapped Notes renders single-line <input type="text"> which strips \n from DOM .value;
    // multiline \n is preserved in session state and in linked PolarisDadosView / wrapped cells.
    expect(
      originTable.querySelector<HTMLInputElement>('input[aria-label="Notes of Beta"]')?.value,
    ).toBe('日本語メモ2行目');
    expect(
      lvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowBetaId}"] td[data-field="notes"]`)
        ?.textContent,
    ).toContain('日本語メモ\n2行目');
    expect(document.activeElement).toBe(
      lvRoot.querySelector<HTMLButtonElement>(
        `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="notes"]`,
      ),
    );

    // PolarisDadosView number cell: first-key '9' -> Escape -> first-key '9' -> '99' -> Enter returns focus to edit button
    const lvAlphaScoreBtn = lvRoot.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="score"]`,
    )!;
    await act(async () => {
      lvAlphaScoreBtn.focus();
      const firstKey = dispatchKey(lvAlphaScoreBtn, { key: '9' });
      expect(firstKey.defaultPrevented).toBe(true);
    });
    await flushTicks(2);
    const lvAlphaScoreInput = await waitForSelector<HTMLInputElement>(
      lvRoot,
      `input[data-row-id="${rowAlphaId}"][data-field="score"]`,
    );
    expect(lvAlphaScoreInput.value).toBe('9');
    expect(document.activeElement).toBe(lvAlphaScoreInput);

    await act(async () => {
      setTextControlValue(lvAlphaScoreInput, '99');
      dispatchKey(lvAlphaScoreInput, { key: 'Enter' });
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(99);
    expect(document.activeElement).toBe(
      lvRoot.querySelector<HTMLButtonElement>(
        `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="score"]`,
      ),
    );

    // PolarisDadosView number cell: IME guard + external blur to another control on the same note without stealing focus
    const lvBetaScoreBtn = lvRoot.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="score"]`,
    )!;
    await act(async () => {
      lvBetaScoreBtn.focus();
      dispatchKey(lvBetaScoreBtn, { key: '5' });
    });
    await flushTicks(2);
    const lvBetaScoreInput = await waitForSelector<HTMLInputElement>(
      lvRoot,
      `input[data-row-id="${rowBetaId}"][data-field="score"]`,
    );
    await act(async () => {
      lvBetaScoreInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setTextControlValue(lvBetaScoreInput, '58');
      dispatchKey(lvBetaScoreInput, { key: 'Enter', isComposing: true });
      dispatchKey(lvBetaScoreInput, { key: 'Escape', keyCode: 229 });
    });
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(42);
    await act(async () => {
      lvBetaScoreInput.dispatchEvent(new CompositionEvent('compositionend', { data: '58', bubbles: true }));
      noteExternalInput.focus();
    });
    await flushTicks(6);
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(58);
    expect(document.activeElement).toBe(noteExternalInput);

    // PolarisDadosView text cell: external blur commits safely without stealing focus from destination control
    const lvAlphaDetailsBtn = lvRoot.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="details"]`,
    )!;
    await act(async () => {
      lvAlphaDetailsBtn.focus();
      dispatchKey(lvAlphaDetailsBtn, { key: 'A' });
    });
    await flushTicks(2);
    const lvAlphaDetailsArea = await waitForSelector<HTMLTextAreaElement>(
      lvRoot,
      `textarea[data-row-id="${rowAlphaId}"][data-field="details"]`,
    );
    await act(async () => {
      setTextControlValue(lvAlphaDetailsArea, 'Alpha blur line 1\nAlpha blur line 2');
      noteExternalButton.focus();
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe(
      'Alpha blur line 1\nAlpha blur line 2',
    );
    expect(document.activeElement).toBe(noteExternalButton);

    // --- 4. Reopen persistence, unknown YAML preservation, and #357 protected files untouched ---
    expect(vault.text(E003_FUTURE_DATABASE_PATH)).toBe(E003_FUTURE_DATABASE);
    expect(vault.text(E003_FUTURE_ROW_PATH)).toBe(E003_FUTURE_ROW);
    const alphaRaw = vault.text(alphaPath) ?? '';
    const alphaFm = splitFrontmatter(alphaRaw).yaml;
    expect(alphaFm).toContain('# Keep row comment & anchor');
    expect(alphaFm).toContain('customRowKey: keep-alpha-377');
    expect(alphaFm).toContain('anchor: &rowAnchor');
    expect(alphaFm).toContain('mirror: *rowAnchor');
    expect(splitFrontmatter(vault.text(dbPath) ?? '').yaml).toContain('customDbTag: keep-db-377');

    await act(async () => {
      originRoot.unmount();
      noteRoot.unmount();
    });
    await session.close();

    const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedRes.ok) throw new Error(reopenedRes.error);
    const reopened = reopenedRes.value;
    setSession(reopened);
    cleanups.push(() => void reopened.close());

    const rAlpha = reopened.getState().pages[rowAlphaId]!;
    const rBeta = reopened.getState().pages[rowBetaId]!;
    expect(rAlpha.properties.notes).toBe('東京タワー · blurred');
    expect(rAlpha.properties.details).toBe('Alpha blur line 1\nAlpha blur line 2');
    expect(rAlpha.properties.score).toBe(99);
    expect(rBeta.properties.notes).toBe('日本語メモ\n2行目');
    expect(rBeta.properties.score).toBe(58);

    // Remount Origin & Linked PolarisDadosView on reopened session and confirm rendered values
    const reopenOrigin = document.createElement('div');
    const reopenNote = document.createElement('div');
    document.body.append(reopenOrigin, reopenNote);
    const reopenOriginRoot = createRoot(reopenOrigin);
    const reopenNoteRoot = createRoot(reopenNote);
    cleanups.push(() => {
      act(() => {
        reopenOriginRoot.unmount();
        reopenNoteRoot.unmount();
      });
      reopenOrigin.remove();
      reopenNote.remove();
    });

    await act(async () => {
      reopenOriginRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
      reopenNoteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: reopened.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });

    const reopenedOriginTable = await waitForSelector<HTMLTableElement>(reopenOrigin, 'table.db-table');
    const reopenedLvRoot = await waitForSelector<HTMLElement>(
      reopenNote,
      '.polaris-dados-linked-provider-root',
    );
    await waitForSelector<HTMLTableElement>(reopenedLvRoot, 'table.polaris-dados-grid');

    expect(
      reopenedOriginTable.querySelector<HTMLInputElement>('input[aria-label="Notes of Alpha"]')?.value,
    ).toBe('東京タワー · blurred');
    expect(
      reopenedOriginTable.querySelector<HTMLTextAreaElement>('textarea[aria-label="Details of Alpha"]')?.value,
    ).toBe('Alpha blur line 1\nAlpha blur line 2');
    expect(
      reopenedOriginTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]')
        ?.textContent?.trim(),
    ).toBe('99');
    expect(
      reopenedLvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowBetaId}"] td[data-field="notes"]`)
        ?.textContent,
    ).toContain('日本語メモ\n2行目');
    expect(
      reopenedLvRoot.querySelector<HTMLElement>(`tr[data-row-id="${rowBetaId}"] td[data-field="score"]`)
        ?.textContent,
    ).toContain('58');
  });

  it('supports Cmd+Enter (metaKey), source-mode PolarisDadosView first-key/IME/blur, and #357 readonly protection without disk mutation', async () => {
    setPreferences({ readingMode: false, locale: 'pt' });
    const fixture = createSyntheticVault();
    const { vault, getApplyCount, dbId, rowAlphaId, alphaPath } = fixture;

    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => !session.isClosed,
      isHostReadonly: () => false,
      registerCleanup: (fn) => cleanups.push(fn),
    });
    const controller = new AbortController();
    const sourceHost = document.createElement('div');
    const readonlyHost = document.createElement('div');
    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'External Control';
    document.body.append(sourceHost, readonlyHost, outsideButton);

    const unmountSource = mountPolarisDados({
      element: sourceHost,
      databaseId: dbId,
      data: dataApi,
      locale: 'pt',
      editable: true,
      signal: controller.signal,
    });
    const unmountReadonly = mountPolarisDados({
      element: readonlyHost,
      databaseId: dbId,
      data: dataApi,
      locale: 'pt',
      editable: false,
      signal: controller.signal,
    });
    cleanups.push(() => {
      controller.abort();
      unmountSource();
      unmountReadonly();
      sourceHost.remove();
      readonlyHost.remove();
      outsideButton.remove();
    });

    await waitForSelector<HTMLTableElement>(sourceHost, 'table');

    // Readonly grid must not render editable buttons or open on first key
    expect(readonlyHost.querySelector('button[data-action="edit"]')).toBeNull();
    const alphaBefore = vault.text(alphaPath);
    const writesBefore = getApplyCount();

    // Source PolarisDadosView: first-key 'M' -> Cmd+Enter (metaKey) confirms and keeps focus on cell button
    const notesBtn = sourceHost.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="notes"]`,
    )!;
    await act(async () => {
      notesBtn.focus();
      dispatchKey(notesBtn, { key: 'M' });
    });
    await flushTicks(2);
    const textarea = await waitForSelector<HTMLTextAreaElement>(
      sourceHost,
      `textarea[data-row-id="${rowAlphaId}"][data-field="notes"]`,
    );
    expect(textarea.value).toBe('M');
    await act(async () => {
      setTextControlValue(textarea, 'Meta line 1\nMeta line 2');
      const metaEnter = dispatchKey(textarea, { key: 'Enter', metaKey: true });
      expect(metaEnter.defaultPrevented).toBe(true);
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Meta line 1\nMeta line 2');
    expect(document.activeElement).toBe(
      sourceHost.querySelector<HTMLButtonElement>(
        `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="notes"]`,
      ),
    );
    expect(getApplyCount()).toBeGreaterThan(writesBefore);
    expect(vault.text(alphaPath)).not.toBe(alphaBefore);

    // Source PolarisDadosView: number first-key '3' -> Escape discards -> first-key '4' -> blur to outsideButton saves without stealing focus
    const scoreBtn = sourceHost.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="score"]`,
    )!;
    await act(async () => {
      scoreBtn.focus();
      dispatchKey(scoreBtn, { key: '3' });
    });
    await flushTicks(2);
    const scoreInput1 = await waitForSelector<HTMLInputElement>(
      sourceHost,
      `input[data-row-id="${rowAlphaId}"][data-field="score"]`,
    );
    expect(scoreInput1.value).toBe('3');
    const writesBeforeEsc = getApplyCount();
    await act(async () => {
      dispatchKey(scoreInput1, { key: 'Escape' });
    });
    await flushTicks(3);
    expect(getApplyCount()).toBe(writesBeforeEsc);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(10);
    const scoreBtnRestored = sourceHost.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="score"]`,
    )!;
    expect(document.activeElement).toBe(scoreBtnRestored);

    await act(async () => {
      dispatchKey(scoreBtnRestored, { key: '4' });
    });
    await flushTicks(2);
    const scoreInput2 = await waitForSelector<HTMLInputElement>(
      sourceHost,
      `input[data-row-id="${rowAlphaId}"][data-field="score"]`,
    );
    await act(async () => {
      setTextControlValue(scoreInput2, '45');
      outsideButton.focus();
    });
    await flushTicks(6);
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(45);
    expect(document.activeElement).toBe(outsideButton);
    expect(vault.text(E003_FUTURE_DATABASE_PATH)).toBe(E003_FUTURE_DATABASE);
    expect(vault.text(E003_FUTURE_ROW_PATH)).toBe(E003_FUTURE_ROW);
  });

  it('prevents Escape+blur same-cycle race in DraftInput and WrappedText (onDone={undefined}) while preserving later blur commits', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const host = document.createElement('div');
    const outsideBtn = document.createElement('button');
    outsideBtn.type = 'button';
    outsideBtn.textContent = 'Outside Blur Target';
    document.body.append(host, outsideBtn);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
      outsideBtn.remove();
    });

    const draftCommits: string[] = [];
    const onDraftCommit = vi.fn((text: string) => {
      draftCommits.push(text);
    });
    const detailsProp = session.getState().pages[dbId]!.database!.properties.find((p) => p.id === 'details')!;

    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(DraftInput, {
            type: 'text',
            label: 'Standalone DraftInput',
            value: 'Initial Draft',
            editable: true,
            onCommit: onDraftCommit,
          }),
          createElement(PropertyInput, {
            dbId,
            prop: detailsProp,
            row: session.getState().pages[rowAlphaId]!,
            editable: true,
          }),
        ),
      );
    });

    const draftInput = host.querySelector<HTMLInputElement>('input[aria-label="Standalone DraftInput"]')!;
    const wrappedArea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Details of Alpha"]')!;

    // 1. DraftInput: Escape + blur in the SAME synchronous act() cycle must NOT commit discarded text
    await act(async () => {
      draftInput.focus();
      setTextControlValue(draftInput, 'Discarded Draft');
      dispatchKey(draftInput, { key: 'Escape' });
      outsideBtn.focus();
    });
    await flushTicks(2);
    expect(onDraftCommit).not.toHaveBeenCalled();
    expect(draftInput.value).toBe('Initial Draft');

    // Editing again in the same DraftInput after Escape (without leaving) and then blurring MUST commit
    await act(async () => {
      draftInput.focus();
      setTextControlValue(draftInput, 'Transient');
      dispatchKey(draftInput, { key: 'Escape' });
    });
    await flushTicks(1);
    expect(onDraftCommit).not.toHaveBeenCalled();
    await act(async () => {
      setTextControlValue(draftInput, 'Kept After Escape');
      outsideBtn.focus();
    });
    await flushTicks(2);
    expect(draftCommits).toEqual(['Kept After Escape']);

    // 2. WrappedText: Escape + blur in the SAME synchronous act() cycle must NOT commit discarded text
    await act(async () => {
      wrappedArea.focus();
      setTextControlValue(wrappedArea, 'Discarded Multiline');
      dispatchKey(wrappedArea, { key: 'Escape' });
      outsideBtn.focus();
    });
    await flushTicks(2);
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe('Initial multiline');
    expect(wrappedArea.value).toBe('Initial multiline');

    // Continuing to edit WrappedText after Escape without leaving, then blurring, MUST commit
    await act(async () => {
      wrappedArea.focus();
      setTextControlValue(wrappedArea, 'Aborted edit');
      dispatchKey(wrappedArea, { key: 'Escape' });
    });
    await flushTicks(1);
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe('Initial multiline');
    await act(async () => {
      setTextControlValue(wrappedArea, 'Committed After Escape');
      outsideBtn.focus();
    });
    await flushTicks(3);
    expect(session.getState().pages[rowAlphaId]!.properties.details).toBe('Committed After Escape');
  });

  it('commits and closes PolarisDadosView text and number editors on blur to another <td> in the same table', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => !session.isClosed,
      isHostReadonly: () => false,
      registerCleanup: (fn) => cleanups.push(fn),
    });
    const controller = new AbortController();
    const host = document.createElement('div');
    document.body.append(host);
    const unmount = mountPolarisDados({
      element: host,
      databaseId: dbId,
      data: dataApi,
      locale: 'en',
      editable: true,
      signal: controller.signal,
    });
    cleanups.push(() => {
      controller.abort();
      unmount();
      host.remove();
    });

    const table = await waitForSelector<HTMLTableElement>(host, 'table.polaris-dados-grid');
    const getOtherTd = () =>
      host.querySelector<HTMLTableCellElement>(
        `table.polaris-dados-grid tbody tr[data-row-id="${rowBetaId}"] td[data-col-id="details"]`,
      )!;

    // Text editor blur -> another <td>
    const alphaNotesBtn = table.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="notes"]`,
    )!;
    await act(async () => {
      alphaNotesBtn.click();
    });
    await flushTicks(2);
    const notesTextarea = await waitForSelector<HTMLTextAreaElement>(
      host,
      `textarea[data-row-id="${rowAlphaId}"][data-field="notes"]`,
    );
    await act(async () => {
      setTextControlValue(notesTextarea, 'Committed on td blur');
      // Blurring onto the editor's own parent <td> must NOT close or commit prematurely
      notesTextarea.closest('td')!.focus();
    });
    await flushTicks(3);
    expect(host.querySelector(`textarea[data-row-id="${rowAlphaId}"][data-field="notes"]`)).not.toBeNull();
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Initial Alpha');

    await act(async () => {
      notesTextarea.focus();
      getOtherTd().focus();
    });
    await flushTicks(6);
    expect(host.querySelector(`textarea[data-row-id="${rowAlphaId}"][data-field="notes"]`)).toBeNull();
    expect(session.getState().pages[rowAlphaId]!.properties.notes).toBe('Committed on td blur');
    expect(getOtherTd().contains(document.activeElement)).toBe(true);

    // Number editor blur -> another <td>
    const alphaScoreBtn = host.querySelector<HTMLButtonElement>(
      `button[data-action="edit"][data-row-id="${rowAlphaId}"][data-field="score"]`,
    )!;
    await act(async () => {
      alphaScoreBtn.click();
    });
    await flushTicks(2);
    const scoreInput = await waitForSelector<HTMLInputElement>(
      host,
      `input[data-row-id="${rowAlphaId}"][data-field="score"]`,
    );
    await act(async () => {
      setTextControlValue(scoreInput, '88');
      getOtherTd().focus();
    });
    await flushTicks(6);
    expect(host.querySelector(`input[data-row-id="${rowAlphaId}"][data-field="score"]`)).toBeNull();
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(88);
    expect(getOtherTd().contains(document.activeElement)).toBe(true);
  });

  it('supports numeric prefixes (+, -, ., ,) and decimal comma in both grids while rejecting invalid input', async () => {
    setPreferences({ readingMode: false, locale: 'en' });
    const fixture = createSyntheticVault();
    const { vault, dbId, rowAlphaId, rowBetaId } = fixture;
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const sourceHost = document.createElement('div');
    document.body.append(originHost, sourceHost);
    const originRoot = createRoot(originHost);

    const dataApi = createDataApi({
      session,
      ownerIsActive: () => !session.isClosed,
      isProviderActive: () => !session.isClosed,
      isHostReadonly: () => false,
      registerCleanup: (fn) => cleanups.push(fn),
    });
    const controller = new AbortController();
    const unmountSource = mountPolarisDados({
      element: sourceHost,
      databaseId: dbId,
      data: dataApi,
      locale: 'en',
      editable: true,
      signal: controller.signal,
    });
    cleanups.push(() => {
      controller.abort();
      unmountSource();
      act(() => originRoot.unmount());
      originHost.remove();
      sourceHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { id: dbId, editable: true }));
    });
    const originTable = await waitForSelector<HTMLTableElement>(originHost, 'table.db-table');
    await waitForSelector<HTMLTableElement>(sourceHost, 'table.polaris-dados-grid');

    const enterOriginNumber = async (prefix: string, full: string) => {
      const btn = originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]')!;
      await act(async () => {
        btn.focus();
        dispatchKey(btn, { key: prefix });
      });
      await flushTicks(2);
      const input = await waitForSelector<HTMLInputElement>(
        originTable,
        'input[aria-label="Score of Alpha"]',
      );
      expect(input.type).toBe('text');
      expect(input.inputMode).toBe('decimal');
      expect(input.value).toBe(prefix);
      expect(input.selectionStart).toBe(prefix.length);
      await act(async () => {
        setTextControlValue(input, full);
        dispatchKey(input, { key: 'Enter' });
      });
      await flushTicks(3);
    };

    await enterOriginNumber('-', '-5');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(-5);

    await enterOriginNumber(',', ',5');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(0.5);

    await enterOriginNumber('1', '1,5');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(1.5);

    await enterOriginNumber('.', '.25');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(0.25);

    await enterOriginNumber('+', '+12');
    expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(12);

    // Invalid numbers in Origin must be rejected without mutating stored value
    for (const invalid of ['1,2,3', 'abc']) {
      const btn = originTable.querySelector<HTMLButtonElement>('button[aria-label="Score of Alpha"]')!;
      await act(async () => {
        btn.focus();
        dispatchKey(btn, { key: '1' });
      });
      await flushTicks(2);
      const input = await waitForSelector<HTMLInputElement>(
        originTable,
        'input[aria-label="Score of Alpha"]',
      );
      await act(async () => {
        setTextControlValue(input, invalid);
        dispatchKey(input, { key: 'Enter' });
      });
      await flushTicks(2);
      expect(originTable.querySelector('.prop-number-error')?.textContent).toBeTruthy();
      expect(session.getState().pages[rowAlphaId]!.properties.score).toBe(12);
      await act(async () => {
        dispatchKey(input, { key: 'Escape' });
      });
      await flushTicks(2);
    }

    // Same prefixes and rejections in PolarisDadosView
    const enterPdNumber = async (prefix: string, full: string) => {
      const btn = sourceHost.querySelector<HTMLButtonElement>(
        `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="score"]`,
      )!;
      await act(async () => {
        btn.focus();
        dispatchKey(btn, { key: prefix });
      });
      await flushTicks(2);
      const input = await waitForSelector<HTMLInputElement>(
        sourceHost,
        `input[data-row-id="${rowBetaId}"][data-field="score"]`,
      );
      expect(input.type).toBe('text');
      expect(input.inputMode).toBe('decimal');
      expect(input.value).toBe(prefix);
      expect(input.selectionStart).toBe(prefix.length);
      await act(async () => {
        setTextControlValue(input, full);
        dispatchKey(input, { key: 'Enter' });
      });
      await flushTicks(5);
    };

    await enterPdNumber('-', '-5');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(-5);

    await enterPdNumber(',', ',5');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(0.5);

    await enterPdNumber('1', '1,5');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(1.5);

    await enterPdNumber('.', '.25');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(0.25);

    await enterPdNumber('+', '+18');
    expect(session.getState().pages[rowBetaId]!.properties.score).toBe(18);

    for (const invalid of ['1,2,3', 'abc']) {
      const btn = sourceHost.querySelector<HTMLButtonElement>(
        `button[data-action="edit"][data-row-id="${rowBetaId}"][data-field="score"]`,
      )!;
      await act(async () => {
        btn.focus();
        dispatchKey(btn, { key: '1' });
      });
      await flushTicks(2);
      const input = await waitForSelector<HTMLInputElement>(
        sourceHost,
        `input[data-row-id="${rowBetaId}"][data-field="score"]`,
      );
      await act(async () => {
        setTextControlValue(input, invalid);
        dispatchKey(input, { key: 'Enter' });
      });
      await flushTicks(3);
      expect(session.getState().pages[rowBetaId]!.properties.score).toBe(18);
      await act(async () => {
        dispatchKey(input, { key: 'Escape' });
      });
      await flushTicks(2);
    }
  });
});
