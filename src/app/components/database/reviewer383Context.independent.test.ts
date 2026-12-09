// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { MemoryVault } from '../../../storage/memoryVault';
import { WorkspaceSession } from '../../../storage/session';
import { VaultRepository } from '../../../storage/vaultRepository';
import { undoRedo } from '../../editor/commits';
import { contextualHistoryOwner, run, setSession, stepProperties, useWorkspace } from '../../workspace';
import { PageProperties } from '../PageProperties';
import { setValues } from './data';

async function openSession() {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => crypto.randomUUID()), {
    delayMs: 100_000,
  });
  if (!opened.ok) throw new Error(opened.error);
  setSession(opened.value);
  return opened.value;
}

function PageHarness({ pageId }: { pageId: string }) {
  const state = useWorkspace();
  return createElement(PageProperties, {
    page: state.pages[pageId]!, database: null, editable: true, adding: false, onAdded() {},
  });
}

describe('separate contextual application histories', () => {
  it('undoes visible note A rather than the newer edit in note B after navigation', async () => {
    const session = await openSession();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      expect(session.executeAll(['note-a', 'note-b'].map(id => ({
        type: 'page.create', id, title: id, parentId: null, extra: { Marker: id + '-before' }, now: 1,
      }))).ok).toBe(true);
      expect(run({ type: 'page.setFields', id: 'note-a', extra: { Marker: 'A-after' }, now: 2 }).ok).toBe(true);
      expect(run({ type: 'page.setFields', id: 'note-b', extra: { Marker: 'B-after' }, now: 3 }).ok).toBe(true);
      await act(async () => root.render(createElement(PageHarness, { pageId: 'note-b' })));
      await act(async () => root.render(createElement(PageHarness, { pageId: 'note-a' })));
      const target = host.querySelector<HTMLButtonElement>('button.row-prop-name');
      expect(target?.textContent).toBe('Marker');
      target!.focus();
      expect(document.activeElement).toBe(target);
      await act(async () => undoRedo('undo'));
      expect([
        session.getState().pages['note-a']!.extra.Marker,
        session.getState().pages['note-b']!.extra.Marker,
      ]).toEqual(['note-a-before', 'B-after']);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      await session.close();
    }
  });

  it('clears redo of a divergent change to the same cell irrespective of the editing surface', async () => {
    const session = await openSession();
    const databaseId = 'db';
    const context = { kind: 'database', databaseId } as const;
    const editData = (value: number) => session.patchPilotDataCell({
      databaseId, propertyId: 'num', rowId: 'row', value, expectedRevision: session.pilotDataRevision(databaseId),
    });
    try {
      expect(session.executeAll([
        { type: 'page.create', id: databaseId, title: 'Database', parentId: null, kind: 'database', now: 1,
          database: {
            views: [{ id: 'view', name: 'View', type: 'table', filters: [], sorts: [], hidden: [], groupBy: null, dateProp: null }],
            properties: [{ id: 'num', name: 'Number', type: 'number', options: [] }],
          } },
        { type: 'page.create', id: 'row', parentId: databaseId, title: 'Row', now: 1, properties: { num: 2 } },
      ]).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(setValues([{ rowId: 'row', propId: 'num', value: 3 }])).toBe(true);
      expect(stepProperties('undo', context)).toBe(true);
      expect(session.getState().pages.row!.properties.num).toBe(2);
      expect(editData(4).ok).toBe(true);
      expect(session.getState().pages.row!.properties.num).toBe(4);
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'view' }, 'redo')).toBeNull();
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'view' }, 'undo')).toBe('data');
    } finally { await session.close(); }
  });

  it('preserves official redo when the data API changes a different property', async () => {
    const session = await openSession();
    const databaseId = 'db-independent';
    const context = { kind: 'database', databaseId } as const;
    try {
      expect(session.executeAll([
        { type: 'page.create', id: databaseId, title: 'Database', parentId: null, kind: 'database', now: 1,
          database: {
            views: [{ id: 'view', name: 'View', type: 'table', filters: [], sorts: [], hidden: [], groupBy: null, dateProp: null }],
            properties: [
              { id: 'num', name: 'Number', type: 'number', options: [] },
              { id: 'other', name: 'Other', type: 'number', options: [] },
            ],
          } },
        { type: 'page.create', id: 'row', parentId: databaseId, title: 'Row', now: 1, properties: { num: 2, other: 5 } },
      ]).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(setValues([{ rowId: 'row', propId: 'num', value: 3 }])).toBe(true);
      expect(stepProperties('undo', context)).toBe(true);
      expect(session.getState().pages.row!.properties).toMatchObject({ num: 2, other: 5 });
      expect(session.patchPilotDataCell({
        databaseId,
        propertyId: 'other',
        rowId: 'row',
        value: 6,
        expectedRevision: session.pilotDataRevision(databaseId),
      }).ok).toBe(true);
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'view' }, 'redo')).toBe('page');
      expect(stepProperties('redo', context)).toBe(true);
      expect(session.getState().pages.row!.properties).toMatchObject({ num: 3, other: 6 });
    } finally { await session.close(); }
  });
});
