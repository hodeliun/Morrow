// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { run, setSession, stepProperties } from '../../workspace';
import { updateView } from './data';

describe('per-stack cap while saving has not completed', () => {
  it.each(['page','database-view'] as const)('exposes only the latest ten %s edits without committing', async (kind) => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => crypto.randomUUID()), { delayMs: 100_000 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    let reopened: WorkspaceSession | null = null;
    try {
      expect(session.executeAll([
        { type: 'page.create', id: 'note', title: 'Plain page', parentId: null, now: 1, extra: { Marker: 0 } },
        { type: 'page.create', id: 'note-other', title: 'Other page', parentId: null, now: 1, extra: { Marker: 0 } },
        { type: 'page.create', id: 'db', title: 'Database', parentId: null, kind: 'database', now: 1,
          database: {
            views: ['view', 'other'].map(id => ({
              id, name: id === 'view' ? 'View 0' : 'Other 0', type: 'table', filters: [], sorts: [], hidden: [], groupBy: null, dateProp: null,
            })),
            properties: [],
          } },
      ]).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const committedBefore = session.queue.committedRevision;
      const context = kind === 'page' ? { kind, pageId: 'note' } : { kind, databaseId: 'db', viewId: 'view' };
      const otherContext = kind === 'page' ? { kind, pageId: 'note-other' } : { kind, databaseId: 'db', viewId: 'other' };
      for (let i = 1; i <= 11; i++) {
        if (kind === 'page') {
          expect(run({ type: 'page.setFields', id: 'note', extra: { Marker: i }, now: i + 1 }).ok).toBe(true);
        } else {
          updateView('db', 'view', (view) => ({ ...view, name: 'View ' + i }));
        }
      }
      expect(session.queue.committedRevision).toBe(committedBefore);
      if (kind === 'page') {
        expect(run({ type: 'page.setFields', id: 'note-other', extra: { Marker: 1 }, now: 20 }).ok).toBe(true);
      } else {
        updateView('db', 'other', (view) => ({ ...view, name: 'Other 1' }));
      }
      expect(session.queue.hasPending()).toBe(true);
      for (let i = 0; i < 10; i++) expect(stepProperties('undo', context)).toBe(true);
      const state = () => session.getState().pages;
      const current = () => kind === 'page' ? state().note!.extra.Marker : state().db!.database!.views[0]!.name;
      const otherCurrent = () => kind === 'page'
        ? state()['note-other']!.extra.Marker
        : state().db!.database!.views.find(view => view.id === 'other')!.name;
      expect(current()).toBe(kind === 'page' ? 1 : 'View 1');
      expect(stepProperties('undo', otherContext)).toBe(true);
      expect(otherCurrent()).toBe(kind === 'page' ? 0 : 'Other 0');
      expect(stepProperties('redo', otherContext)).toBe(true);
      expect(otherCurrent()).toBe(kind === 'page' ? 1 : 'Other 1');
      expect(current()).toBe(kind === 'page' ? 1 : 'View 1');
      expect(stepProperties('undo', context)).toBe(false);
      expect(current()).toBe(kind === 'page' ? 1 : 'View 1');
      expect(await session.flush()).toBe(true);
      expect(session.queue.hasPending()).toBe(false);
      expect(stepProperties('undo', context)).toBe(false);
      expect(current()).toBe(kind === 'page' ? 1 : 'View 1');

      for (let i = 0; i < 10; i++) expect(stepProperties('redo', context)).toBe(true);
      expect(current()).toBe(kind === 'page' ? 11 : 'View 11');
      expect(stepProperties('redo', context)).toBe(false);
      expect(await session.flush()).toBe(true);
      expect(stepProperties('redo', context)).toBe(false);
      expect(current()).toBe(kind === 'page' ? 11 : 'View 11');
      expect(await session.close()).toBe(true);

      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, () => crypto.randomUUID()), { delayMs: 100_000 });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      reopened = reopenedResult.value;
      setSession(reopened);
      const restored = reopened.getState().pages;
      expect(kind === 'page' ? restored.note!.extra.Marker : restored.db!.database!.views[0]!.name)
        .toBe(kind === 'page' ? 11 : 'View 11');
      expect(kind === 'page' ? restored['note-other']!.extra.Marker : restored.db!.database!.views.find(view => view.id === 'other')!.name)
        .toBe(kind === 'page' ? 1 : 'Other 1');
    } finally {
      if (!session.isClosed) await session.close();
      if (reopened && !reopened.isClosed) await reopened.close();
    }
  });
});
