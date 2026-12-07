import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let activeSession: WorkspaceSession | null = null;

afterEach(async () => {
  if (activeSession) await activeSession.close();
  activeSession = null;
});

describe('named text control vault roundtrip (#452)', () => {
  it('reopens a saved text control with its current and default values', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    const created = activeSession.execute({
      type: 'page.create', id: 'control-page', parentId: null, title: 'Controls', now: 1,
    });
    if (!created.ok) throw new Error(created.error);
    const control = {
      id: 'summary', name: 'Summary', type: 'text' as const,
      value: 'Current', defaultValue: 'Initial',
    };
    const doc = {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{ type: 'namedControl', attrs: { controlId: 'summary', pageId: 'control-page', label: 'Summary', provisional: false } }],
      }],
    };
    const saved = activeSession.executeAll([
      { type: 'page.control.configure', id: 'control-page', control, now: 2 },
      { type: 'page.setDoc', id: 'control-page', doc, now: 2 },
    ]);
    if (!saved.ok) throw new Error(saved.error);
    expect(await activeSession.flush()).toBe(true);
    const sourcePath = activeSession.pathOf('control-page');
    if (!sourcePath) throw new Error('The source note has no vault path.');
    const sourceBeforeDuplicate = vault.text(sourcePath);
    expect(sourceBeforeDuplicate).toContain('morrowControls:');
    expect(sourceBeforeDuplicate).toContain('<span data-morrow-control="summary">Summary</span>');

    const duplicated = activeSession.execute({
      type: 'page.duplicate', id: 'control-page', newId: 'control-copy', now: 3,
    });
    if (!duplicated.ok) throw new Error(duplicated.error);
    expect(await activeSession.flush()).toBe(true);
    const copyPath = activeSession.pathOf('control-copy');
    if (!copyPath) throw new Error('The duplicate note has no vault path.');
    const duplicateBytes = vault.text(copyPath) ?? '';
    expect(vault.text(sourcePath)).toBe(sourceBeforeDuplicate);
    expect(duplicateBytes).toContain('Summary');
    expect(duplicateBytes).not.toContain('morrowControls:');
    expect(duplicateBytes).not.toContain('data-morrow-control');

    await activeSession.close();
    activeSession = null;

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    activeSession = reopened.value;
    const page = activeSession.getState().pages['control-page']!;
    expect(page.controls).toEqual([control]);
    expect(activeSession.getState().docs['control-page']!.content?.[0]?.content?.[0]).toMatchObject({
      type: 'namedControl', attrs: { controlId: 'summary', label: 'Summary' },
    });
  });
});
