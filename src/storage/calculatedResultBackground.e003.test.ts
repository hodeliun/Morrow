import { describe, expect, it } from 'vitest';
import { resolveFormulaResultBackground } from '../core/noteStyle';
import { readPageText } from '../core/vault/pageFile';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

describe('legacy calculated result background', () => {
  it('keeps the T29 page status while a newer note style override takes precedence', async () => {
    const source =
      '---\n' +
      'title: Legacy formula note\n' +
      'morrowCalculatedResultBackground: false\n' +
      'futureField: keep this\n' +
      'morrowNoteStyle:\n' +
      '  font: sans\n' +
      '  fontSize: 16\n' +
      '  lineHeight: 1.68\n' +
      '  blockSpacing: 9\n' +
      '  width: comfortable\n' +
      '---\n' +
      'Body stays the same.\n';
    expect(readPageText(source).calculatedResultBackground).toBe(false);
    const vault = new MemoryVault({ 'Legacy formula note.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'legacy-background-page'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    const pageId = 'legacy-background-page';
    const page = session.getState().pages[pageId];
    expect(page?.calculatedResultBackground).toBe(false);
    expect(session.protectedReasons.has(pageId)).toBe(false);

    const snapshot = session.readNoteStyle(pageId);
    if (!snapshot.ok) throw new Error(snapshot.code);
    const saved = await session.setNoteStyle({
      pageId,
      expectedRevision: snapshot.value.revision,
      style: {
        ...snapshot.value.style!,
        formulaResultBackground: true,
      },
    });
    expect(saved.ok).toBe(true);
    expect(resolveFormulaResultBackground(true, page?.calculatedResultBackground)).toBe(true);
    expect(resolveFormulaResultBackground(undefined, page?.calculatedResultBackground)).toBe(false);
    expect(await session.flush()).toBe(true);

    const updated = vault.text('Legacy formula note.md')!;
    expect(updated).toContain('morrowCalculatedResultBackground: false');
    expect(updated).toContain('futureField: keep this');
    expect(updated.endsWith('Body stays the same.\n')).toBe(true);
    expect(readPageText(updated).calculatedResultBackground).toBe(false);
    await session.close();
  });

  it('protects malformed legacy status values instead of normalizing them away', async () => {
    const source = '---\ntitle: Bad legacy status\nmorrowCalculatedResultBackground: off\n---\nBody.\n';
    const vault = new MemoryVault({ 'Bad legacy status.md': source });
    const opened = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'bad-legacy-status'),
      { delayMs: 0 },
    );
    if (!opened.ok) throw new Error(opened.error);

    expect(opened.value.protectedReasons.has('bad-legacy-status')).toBe(true);
    await opened.value.flush();
    expect(vault.text('Bad legacy status.md')).toBe(source);
    await opened.value.close();
  });
});
