// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VaultOp } from '../../core/vault/plan';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { getPreferences, setPreferences } from '../platform/preferences';
import { closeDialog, openDialog } from '../ui';
import { setSession } from '../workspace';
import { Dialogs } from './Dialogs';

let sequence = 0;
const nextId = () => `note-style-batch-ui-${++sequence}`;
const cleanup: Array<() => void> = [];

class InterleavingVault extends MemoryVault {
  afterWrite: ((path: string) => void) | null = null;
  writeCount = 0;
  private nextWriteGate: {
    started: () => void;
    wait: Promise<void>;
  } | null = null;

  pauseNextWrite(): { started: Promise<void>; release: () => void } {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    this.nextWriteGate = { started: start, wait };
    return { started, release };
  }

  override async apply(ops: VaultOp[]) {
    const gate = this.nextWriteGate;
    if (gate && ops.some((op) => op.op === 'write' && op.path.toLowerCase().endsWith('.md'))) {
      this.nextWriteGate = null;
      gate.started();
      await gate.wait;
    }
    const results = await super.apply(ops);
    for (const op of ops) {
      if (op.op === 'write' && op.path.toLowerCase().endsWith('.md')) {
        this.writeCount += 1;
        this.afterWrite?.(op.path);
      }
    }
    return results;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  closeDialog();
  setPreferences({ locale: 'en', defaultNoteStyle: undefined });
  while (cleanup.length) cleanup.pop()?.();
});

describe('note style batch dialog', () => {
  it('previews without writing, reports per-note outcomes, and undoes the latest batch', async () => {
    const vault = new InterleavingVault({ 'One.md': '# One\n', 'Neighbor.md': '# Neighbor\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, nextId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setPreferences({
      locale: 'en',
      defaultNoteStyle: {
        font: 'serif',
        fontSize: 20,
        lineHeight: 1.9,
        blockSpacing: 15,
        width: 'wide',
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanup.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    const before = { one: vault.text('One.md'), neighbor: vault.text('Neighbor.md') };
    openDialog({ kind: 'settings', section: 'appearance' });
    await act(async () => root.render(createElement(Dialogs)));
    const settings = document.body.querySelector<HTMLElement>('.settings-dialog')!;
    const openBatch = [...settings.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Preview and apply batch'),
    );
    expect(openBatch).toBeDefined();
    await act(async () => openBatch!.click());

    let dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.textContent).toContain('Notes that will receive the style: 2');
    expect(vault.text('One.md')).toBe(before.one);
    expect(vault.text('Neighbor.md')).toBe(before.neighbor);

    const review = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Review batch for 2 notes'),
    );
    expect(review).toBeDefined();
    expect(vault.text('One.md')).toBe(before.one);
    await act(async () => {
      review!.click();
    });

    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.textContent).toContain('Mode: preserve existing styles. Apply the default to these 2 listed notes?');
    expect(vault.text('One.md')).toBe(before.one);
    const apply = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Confirm and apply to 2 notes'),
    );
    expect(apply).toBeDefined();
    expect(document.activeElement).toBe(apply);
    await act(async () => {
      apply!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.textContent).toContain('Application results');
    expect(dialog.textContent).toContain('Applied: 2');
    expect(vault.text('One.md')).toContain('morrowNoteStyle:');
    expect(vault.text('Neighbor.md')).toContain('morrowNoteStyle:');
    expect(getPreferences().defaultNoteStyle?.font).toBe('serif');

    const undo = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Undo latest batch'),
    );
    expect(undo).toBeDefined();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const writeGate = vault.pauseNextWrite();
    undo!.focus();
    await act(async () => {
      undo!.click();
    });
    await writeGate.started;
    expect(document.activeElement).toBe(undo);
    expect(undo?.getAttribute('aria-disabled')).toBe('true');
    expect(document.body.querySelector('[role="status"]')?.textContent).toContain('Undoing the latest batch');
    writeGate.release();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.textContent).toContain('Undo results');
    expect(dialog.textContent).toContain('Restored: 2');
    expect(document.activeElement).toBe(dialog.querySelector('.note-style-batch-undo-result'));
    expect(vault.text('One.md')).not.toContain('morrowNoteStyle:');
    expect(vault.text('Neighbor.md')).not.toContain('morrowNoteStyle:');
  });

  it('refreshes the preview after a refused target while showing applied and refused results', async () => {
    const vault = new InterleavingVault({ 'One.md': '# One\n', 'Two.md': '# Two\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, nextId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    setPreferences({
      locale: 'en',
      defaultNoteStyle: {
        font: 'serif',
        fontSize: 20,
        lineHeight: 1.9,
        blockSpacing: 15,
        width: 'wide',
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanup.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });
    openDialog({ kind: 'settings', section: 'appearance' });
    await act(async () => root.render(createElement(Dialogs)));
    const settings = document.body.querySelector<HTMLElement>('.settings-dialog')!;
    const openBatch = [...settings.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Preview and apply batch'),
    );
    expect(openBatch).toBeDefined();
    await act(async () => openBatch!.click());

    let dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    const review = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Review batch for 2 notes'),
    );
    expect(review).toBeDefined();
    await act(async () => review!.click());
    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    const confirm = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Confirm and apply to 2 notes'),
    );
    expect(confirm).toBeDefined();
    vault.afterWrite = (path) => {
      if (path !== 'One.md') return;
      vault.afterWrite = null;
      vault.external({ 'Two.md': '# Changed in another app during the batch.\n' });
    };

    await act(async () => {
      confirm!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.textContent).toContain('Applied: 1');
    expect(dialog.textContent).toContain('Refused: 1');
    expect(dialog.textContent).toContain('Notes that will receive the style: 1');
    expect(dialog.textContent).toContain('Review batch for 1 notes');
    expect(vault.text('Two.md')).toBe('# Changed in another app during the batch.\n');
  });

  it('does not write or steal focus when the workspace changes during an Undo flush', async () => {
    const vault = new InterleavingVault({ 'One.md': '# One\n', 'Neighbor.md': '# Neighbor\n' });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, nextId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    const replacementVault = new MemoryVault({ 'Other.md': '# Other workspace\n' });
    const replacementOpen = await WorkspaceSession.open(new VaultRepository(replacementVault, nextId), { delayMs: 0 });
    if (!replacementOpen.ok) throw new Error(replacementOpen.error);
    const replacement = replacementOpen.value;
    setSession(session);
    setPreferences({
      locale: 'en',
      defaultNoteStyle: { font: 'serif', fontSize: 20, lineHeight: 1.9, blockSpacing: 15, width: 'wide' },
    });

    const container = document.createElement('div');
    const outside = document.createElement('button');
    outside.textContent = 'Outside focus target';
    document.body.append(container, outside);
    const root = createRoot(container);
    cleanup.push(() => {
      act(() => root.unmount());
      container.remove();
      outside.remove();
      void session.close();
      void replacement.close();
    });
    openDialog({ kind: 'settings', section: 'appearance' });
    await act(async () => root.render(createElement(Dialogs)));
    const openBatch = [...document.body.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Preview and apply batch'),
    );
    expect(openBatch).toBeDefined();
    await act(async () => openBatch!.click());
    let dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    const review = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Review batch for 2 notes'),
    );
    await act(async () => review!.click());
    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    const confirm = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Confirm and apply to 2 notes'),
    );
    await act(async () => {
      confirm!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const beforeUndo = { one: vault.text('One.md'), neighbor: vault.text('Neighbor.md') };
    let resolveFlushStarted!: () => void;
    let releaseFlush!: () => void;
    const flushStarted = new Promise<void>((resolve) => { resolveFlushStarted = resolve; });
    const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const originalFlush = session.queue.flush.bind(session.queue);
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      resolveFlushStarted();
      await flushGate;
      return originalFlush();
    });
    const undo = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Undo latest batch'),
    );
    expect(undo).toBeDefined();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    undo!.focus();
    await act(async () => undo!.click());
    await flushStarted;

    outside.focus();
    expect(document.activeElement).toBe(outside);
    const writeCountBeforeSwap = vault.writeCount;
    await act(async () => setSession(replacement));
    dialog = document.body.querySelector<HTMLElement>('.note-style-batch-dialog')!;
    expect(dialog.querySelector('[role="status"]')).toBeNull();
    expect(dialog.querySelector('.note-style-batch-undo-result')).toBeNull();
    await act(async () => {
      releaseFlush();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.activeElement).toBe(outside);
    expect(vault.writeCount).toBe(writeCountBeforeSwap);
    expect(vault.text('One.md')).toBe(beforeUndo.one);
    expect(vault.text('Neighbor.md')).toBe(beforeUndo.neighbor);
    expect(replacementVault.text('Other.md')).toBe('# Other workspace\n');
  });
});
