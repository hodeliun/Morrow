import { describe, expect, it } from 'vitest';
import { findUnrepresentablePageContent } from '../core/vault/compatibility';
import type { DatabaseDef } from '../core/model';
import { newView } from '../core/database';
import { planDuplicateRows } from '../core/rowOperations';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

describe('literalized named controls in a vault', () => {
  it('reopens a duplicated label documenting a full HTML tag without protecting either file', async () => {
    const literalLabel = 'Document <span data-morrow-control="owner">Owner</span>';
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-id'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let active: WorkspaceSession | null = opened.value;
    try {
      expect(active.execute({
        type: 'page.create', id: 'source-note', parentId: null, title: 'Literal label', now: 1,
      }).ok).toBe(true);
      expect(active.executeAll([
        {
          type: 'page.control.configure', id: 'source-note',
          control: { id: 'owner', name: 'Owner', type: 'text', value: 'Ada', defaultValue: '' }, now: 2,
        },
        {
          type: 'page.setDoc', id: 'source-note', now: 2,
          doc: {
            type: 'doc',
            content: [{
              type: 'paragraph',
              content: [{
                type: 'namedControl',
                attrs: {
                  controlId: 'owner', pageId: 'source-note', label: literalLabel, provisional: false,
                },
              }],
            }],
          },
        },
      ]).ok).toBe(true);

      expect(await active.flush()).toBe(true);
      const sourcePath = active.pathOf('source-note');
      expect(sourcePath).not.toBeNull();
      const sourceText = vault.text(sourcePath!);
      expect(sourceText).toContain('<span data-morrow-control="owner">Document &lt;span data-morrow-control="owner"&gt;Owner&lt;/span&gt;</span>');

      const duplicate = active.execute({
        type: 'page.duplicate', id: 'source-note', newId: 'literal-copy', now: 2,
      });
      expect(duplicate.ok).toBe(true);
      expect(await active.flush()).toBe(true);
      const copyPath = active.pathOf('literal-copy');
      expect(copyPath).not.toBeNull();
      const copyText = vault.text(copyPath!);
      expect(copyText).toContain('data-morrow-control');
      expect(copyText).toContain('Document');
      expect(findUnrepresentablePageContent(copyText!)).toBeNull();
      expect(vault.text(sourcePath!)).toBe(sourceText);

      await active.close();
      active = null;
      const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened-id'), { delayMs: 0 });
      if (!reopened.ok) throw new Error(reopened.error);
      active = reopened.value;

      expect(active.protectedReasons.has('literal-copy')).toBe(false);
      expect(active.unreadable.has('literal-copy')).toBe(false);
      expect(active.getState().pages['literal-copy']?.controls ?? []).toEqual([]);
      expect(JSON.stringify(active.getState().docs['literal-copy'])).toContain('data-morrow-control');
      expect(vault.text(sourcePath!)).toBe(sourceText);
    } finally {
      if (active) await active.close();
    }
  });

  it('keeps an active future control attribute protected across MemoryVault reopen without changing its bytes', async () => {
    const sourceText = '<span data-morrow-control="future-owner">Owner</span>\n';
    const vault = new MemoryVault({
      'Future control.md': sourceText,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { 'Future control.md': { id: 'future-control', created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-id'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let active: WorkspaceSession | null = opened.value;
    try {
      expect(active.unreadable.has('future-control')).toBe(true);
      expect(active.protectedReasons.get('future-control')).toMatch(/attribute/i);
      expect(vault.text('Future control.md')).toBe(sourceText);

      await active.close();
      active = null;
      const reopened = await WorkspaceSession.open(
        new VaultRepository(vault, () => 'reopened-id'), { delayMs: 0 },
      );
      if (!reopened.ok) throw new Error(reopened.error);
      active = reopened.value;
      expect(active.unreadable.has('future-control')).toBe(true);
      expect(active.protectedReasons.get('future-control')).toMatch(/attribute/i);
      expect(vault.text('Future control.md')).toBe(sourceText);
    } finally {
      if (active) await active.close();
    }
  });

  it('reopens a duplicated row whose literal control label documents an HTML tag', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated-id'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let active: WorkspaceSession | null = opened.value;
    try {
      const database: DatabaseDef = { properties: [], views: [] };
      database.views = [newView('table', database, () => 'table-view')];
      expect(active.executeAll([
        {
          type: 'page.create', id: 'control-table', parentId: null, title: 'Controls',
          kind: 'database', database, now: 1,
        },
        { type: 'page.create', id: 'source-row', parentId: 'control-table', title: 'Source row', now: 2 },
        {
          type: 'page.control.configure', id: 'source-row',
          control: { id: 'owner', name: 'Owner', type: 'text', value: 'Ada', defaultValue: '' }, now: 3,
        },
        {
          type: 'page.setDoc', id: 'source-row', now: 3,
          doc: {
            type: 'doc',
            content: [{
              type: 'paragraph',
              content: [{
                type: 'namedControl',
                attrs: {
                  controlId: 'owner', pageId: 'source-row',
                  label: 'Document <span data-morrow-control="owner">Owner</span>', provisional: false,
                },
              }],
            }],
          },
        },
      ]).ok).toBe(true);
      expect(await active.flush()).toBe(true);
      const sourcePath = active.pathOf('source-row');
      expect(sourcePath).not.toBeNull();
      const sourceText = vault.text(sourcePath!);

      const plan = planDuplicateRows(
        active.getState(), 'control-table', ['source-row'], () => 'copied-row', 4, 'copy',
      );
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      expect(active.executeAll(plan.value.commands).ok).toBe(true);
      expect(await active.flush()).toBe(true);
      const copyPath = active.pathOf('copied-row');
      expect(copyPath).not.toBeNull();
      const copyText = vault.text(copyPath!);
      expect(copyText).toContain('data-morrow-control');
      expect(findUnrepresentablePageContent(copyText!)).toBeNull();
      expect(vault.text(sourcePath!)).toBe(sourceText);

      await active.close();
      active = null;
      const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened-id'), { delayMs: 0 });
      if (!reopened.ok) throw new Error(reopened.error);
      active = reopened.value;
      expect(active.protectedReasons.has('copied-row')).toBe(false);
      expect(active.unreadable.has('copied-row')).toBe(false);
      expect(active.getState().pages['copied-row']?.controls ?? []).toEqual([]);
      expect(vault.text(sourcePath!)).toBe(sourceText);
    } finally {
      if (active) await active.close();
    }
  });
});
