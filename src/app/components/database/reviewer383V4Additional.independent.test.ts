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
import { setValues, updateProp, updateView } from './data';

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
  it('prunes overlapping API redo when a new official edit branches to a different value', async () => {
    const session = await openSession();
    const databaseId = 'db';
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
      expect(session.patchPilotDataCell({
        databaseId, propertyId: 'num', rowId: 'row', value: 3, expectedRevision: session.pilotDataRevision(databaseId),
      }).ok).toBe(true);
      expect(session.pilotDataHistoryChange({
        databaseId, direction: 'undo', expectedRevision: session.pilotDataRevision(databaseId),
      }).ok).toBe(true);
      expect(session.getState().pages.row!.properties.num).toBe(2);
      expect(setValues([{ rowId: 'row', propId: 'num', value: 4 }])).toBe(true);
      expect(session.getState().pages.row!.properties.num).toBe(4);
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'view' }, 'redo')).toBeNull();
    } finally { await session.close(); }
  });

  it('preserves API redo when a new official edit changes a different cell', async () => {
    const session = await openSession();
    const databaseId = 'db-independent';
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
      expect(session.patchPilotDataCell({
        databaseId, propertyId: 'num', rowId: 'row', value: 3,
        expectedRevision: session.pilotDataRevision(databaseId),
      }).ok).toBe(true);
      expect(session.pilotDataHistoryChange({
        databaseId, direction: 'undo', expectedRevision: session.pilotDataRevision(databaseId),
      }).ok).toBe(true);
      expect(setValues([{ rowId: 'row', propId: 'other', value: 6 }])).toBe(true);
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'view' }, 'redo')).toBe('data');
      const redone = session.pilotDataHistoryChange({
        databaseId, direction: 'redo', expectedRevision: session.pilotDataRevision(databaseId),
      });
      expect(redone.ok && redone.status).toBe('staged');
      expect(session.getState().pages.row!.properties).toMatchObject({ num: 3, other: 6 });
    } finally { await session.close(); }
  });

  it('routes page-property undo when that page initially had no properties', async () => {
    const session = await openSession();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      expect(session.execute({ type: 'page.create', id: 'blank-note', title: 'Blank note', parentId: null, now: 1 }).ok).toBe(true);
      await act(async () => root.render(createElement(PageHarness, { pageId: 'blank-note' })));
      expect(host.querySelector('.row-props')).toBeNull();
      await act(async () => {
        expect(run({ type: 'page.setFields', id: 'blank-note', extra: { Marker: 'added' }, now: 2 }).ok).toBe(true);
      });
      const button = host.querySelector<HTMLButtonElement>('button.row-prop-name');
      expect(button?.textContent).toBe('Marker');
      button!.focus();
      expect(document.activeElement).toBe(button);
      await act(async () => undoRedo('undo'));
      expect(session.getState().pages['blank-note']!.extra.Marker).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      await session.close();
    }
  });

  it('lets focus in view A undo a database schema edit without reversing the independent change in view B', async () => {
    const session = await openSession();
    const databaseId = 'db';
    try {
      expect(session.execute({
        type: 'page.create', id: databaseId, title: 'Database', parentId: null, kind: 'database', now: 1,
        database: {
          views: ['A', 'B'].map(id => ({ id, name: id, type: 'table', filters: [], sorts: [], hidden: [], groupBy: null, dateProp: null })),
          properties: [{ id: 'num', name: 'Number', type: 'number', options: [] }],
        },
      }).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      updateProp(databaseId, 'num', prop => ({ ...prop, name: 'Updated' }));
      updateView(databaseId, 'B', view => ({ ...view, name: 'Updated B' }));
      expect(contextualHistoryOwner({ databaseId, databaseViewId: 'A' }, 'undo')).toBe('page');
      expect(stepProperties('undo', { kind: 'database', databaseId })).toBe(true);
      const { properties, views } = session.getState().pages.db!.database!;
      expect(views.map(view => view.name)).toEqual(['A', 'Updated B']);
      expect(properties[0]!.name).toBe('Number');
    } finally { await session.close(); }
  });
});
