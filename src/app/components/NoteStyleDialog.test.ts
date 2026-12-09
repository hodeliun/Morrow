// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setSession } from '../workspace';
import { closeDialog, openDialog } from '../ui';
import { getPreferences, setPreferences } from '../platform/preferences';
import { Dialogs } from './Dialogs';

let seq = 0;
const newId = () => `note-style-ui-${++seq}`;
const cleanups: Array<() => void> = [];

afterEach(() => {
  closeDialog();
  setPreferences({ locale: 'en', defaultNoteStyle: undefined });
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('note style dialog', () => {
  it('gives the local width preview distinct 68%, 84%, and 100% widths', async () => {
    const vault = new MemoryVault({ 'Note.md': '# Body\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    const pageId = Object.keys(session.getState().pages)[0]!;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    openDialog({ kind: 'noteStyle', pageId });
    await act(async () => root.render(createElement(Dialogs)));
    const dialog = document.body.querySelector<HTMLElement>('.note-style-dialog')!;
    const preview = dialog.querySelector<HTMLElement>('.note-style-preview')!;
    const width = dialog.querySelectorAll<HTMLSelectElement>('select')[1]!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;

    for (const [mode, percentage] of [
      ['comfortable', '68%'],
      ['wide', '84%'],
      ['full', '100%'],
    ] as const) {
      setValue.call(width, mode);
      await act(async () => width.dispatchEvent(new Event('change', { bubbles: true })));
      expect(preview.style.width).toBe(percentage);
    }
  });

  it('keeps the preview local until save and applies the style and formula background override', async () => {
    const vault = new MemoryVault({ 'Note.md': '# Body\n\nSome text with [[Linked]].\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    const pageId = Object.keys(session.getState().pages)[0]!;
    const original = vault.text('Note.md');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    openDialog({ kind: 'noteStyle', pageId });
    await act(async () => root.render(createElement(Dialogs)));

    const dialog = document.body.querySelector<HTMLElement>('.note-style-dialog');
    expect(dialog).not.toBeNull();
    const preview = dialog!.querySelector<HTMLElement>('.note-style-preview');
    expect(preview?.className).toContain('font-sans');
    expect(vault.text('Note.md')).toBe(original);
    const formulaBackground = dialog!.querySelector<HTMLInputElement>('.note-style-toggle input')!;
    expect(formulaBackground.checked).toBe(true);
    await act(async () => formulaBackground.click());
    expect(preview?.getAttribute('data-formula-result-background')).toBe('false');

    const selects = dialog!.querySelectorAll<HTMLSelectElement>('select');
    const selectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    selectValue.call(selects[0], 'serif');
    await act(async () => selects[0]!.dispatchEvent(new Event('change', { bubbles: true })));
    selectValue.call(selects[1], 'wide');
    await act(async () => selects[1]!.dispatchEvent(new Event('change', { bubbles: true })));
    const ranges = dialog!.querySelectorAll<HTMLInputElement>('input[type="range"]');
    const values = ['20', '1.9', '15'];
    const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const [index, value] of values.entries()) {
      inputValue.call(ranges[index], value);
      await act(async () => ranges[index]!.dispatchEvent(new Event('change', { bubbles: true })));
    }

    expect(preview?.className).toContain('font-serif');
    expect(preview?.className).toContain('width-wide');
    expect(preview?.getAttribute('style')).toContain('--note-font-size: 20px');
    expect(vault.text('Note.md')).toBe(original);

    const save = dialog!.querySelector<HTMLButtonElement>('.button.primary');
    expect(save?.disabled).toBe(false);
    await act(async () => {
      save?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(session.getState().pages[pageId]!.extra.morrowNoteStyle).toEqual({
      font: 'serif',
      fontSize: 20,
      lineHeight: 1.9,
      blockSpacing: 15,
      width: 'wide',
      formulaResultBackground: false,
    });
    expect(vault.text('Note.md')).toContain('morrowNoteStyle:');
    expect(document.body.querySelector('.note-style-dialog')).toBeNull();
  });

  it('saves and resets the default style from its settings dialog without editing existing notes', async () => {
    setPreferences({ locale: 'en', defaultNoteStyle: undefined });
    const vault = new MemoryVault({ 'Note.md': '# Body\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    const pageId = Object.keys(session.getState().pages)[0]!;
    const original = vault.text('Note.md');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    openDialog({ kind: 'defaultNoteStyle' });
    await act(async () => root.render(createElement(Dialogs)));
    const dialog = document.body.querySelector<HTMLElement>('.note-style-dialog')!;
    const selects = dialog.querySelectorAll<HTMLSelectElement>('select');
    const setSelectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    setSelectValue.call(selects[0], 'serif');
    await act(async () => selects[0]!.dispatchEvent(new Event('change', { bubbles: true })));
    setSelectValue.call(selects[1], 'wide');
    await act(async () => selects[1]!.dispatchEvent(new Event('change', { bubbles: true })));
    const ranges = dialog.querySelectorAll<HTMLInputElement>('input[type="range"]');
    const setRangeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const [index, value] of ['20', '1.9', '15'].entries()) {
      setRangeValue.call(ranges[index], value);
      await act(async () => ranges[index]!.dispatchEvent(new Event('change', { bubbles: true })));
    }
    const save = dialog.querySelector<HTMLButtonElement>('.button.primary')!;
    await act(async () => save.click());
    expect(getPreferences().defaultNoteStyle).toEqual({
      font: 'serif',
      fontSize: 20,
      lineHeight: 1.9,
      blockSpacing: 15,
      width: 'wide',
    });
    expect(session.getState().pages[pageId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(vault.text('Note.md')).toBe(original);

    openDialog({ kind: 'defaultNoteStyle' });
    await act(async () => root.render(createElement(Dialogs)));
    const reopened = document.body.querySelector<HTMLElement>('.note-style-dialog')!;
    await act(async () => reopened.querySelector<HTMLButtonElement>('.link-button')!.click());
    await act(async () => reopened.querySelector<HTMLButtonElement>('.button.primary')!.click());
    expect(getPreferences().defaultNoteStyle).toBeUndefined();
    expect(session.getState().pages[pageId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(vault.text('Note.md')).toBe(original);
  });

  it.each([
    ['pt', 'A nota mudou enquanto o editor estava aberto.'],
    ['es', 'La nota cambió mientras el editor estaba abierto.'],
  ] as const)('localizes a stale-save error for %s', async (locale, message) => {
    setPreferences({ locale });
    const vault = new MemoryVault({ 'Note.md': '# Body\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    const pageId = Object.keys(session.getState().pages)[0]!;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    openDialog({ kind: 'noteStyle', pageId });
    await act(async () => root.render(createElement(Dialogs)));
    expect(session.execute({ type: 'page.setIcon', id: pageId, icon: '🌱', now: Date.now() }).ok).toBe(true);
    const save = document.body.querySelector<HTMLButtonElement>('.note-style-dialog .button.primary')!;
    await act(async () => {
      save.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.querySelector('.note-style-error')?.textContent).toContain(message);
  });
});
