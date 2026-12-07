// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { DocNode, NamedControlDef } from '../../core/model';
import { anchorSlice } from '../../core/anchors';
import { inlineText } from '../../core/doc';
import type { Editor } from '@tiptap/core';
import { SyncedBlock } from './SyncedBlock';
import {
  commitSyncedBlockSlice,
  isSyncedBlockOwnerCurrent,
  syncedBlockNamedControlEditIsSafe,
} from './syncedBlockCommit';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { PaneContext } from '../tabs';
import { navigate, useRoute } from '../router';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';

const sessions: WorkspaceSession[] = [];
const roots: Root[] = [];
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  for (const session of sessions.splice(0)) await session.close();
});

async function openVault(): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  sessions.push(opened.value);
  setSession(opened.value);
  return opened.value;
}

function createSectionNote(session: WorkspaceSession, id: string): void {
  const created = session.execute({ type: 'page.create', id, parentId: null, title: id, now: 1 });
  if (!created.ok) throw new Error(created.error);
  const doc: DocNode = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'prefix survives' }] },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'old section text' }] },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Following' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'suffix survives' }] },
    ],
  };
  const saved = session.execute({ type: 'page.setDoc', id, doc, now: 2 });
  if (!saved.ok) throw new Error(saved.error);
}

function replacement(title: string, body = 'pasted literal'): DocNode[] {
  return [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: title }] },
    { type: 'paragraph', content: [{ type: 'text', text: body }] },
  ];
}

function controlledSectionDoc(pageId: string, control: NamedControlDef, duplicateOutside = false): DocNode {
  const marker: DocNode = {
    type: 'namedControl',
    attrs: { controlId: control.id, pageId, label: control.name, provisional: false },
  };
  return {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'prefix' }] },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'body ' }, marker] },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Following' }] },
      {
        type: 'paragraph',
        content: duplicateOutside
          ? [{ type: 'text', text: 'outside ' }, marker]
          : [{ type: 'text', text: 'suffix' }],
      },
    ],
  };
}

async function createControlledSection(session: WorkspaceSession, pageId: string, duplicateOutside = false) {
  const control: NamedControlDef = {
    id: 'section-control',
    name: 'Section control',
    type: 'text',
    value: 'current',
    defaultValue: 'default',
  };
  const created = session.execute({ type: 'page.create', id: pageId, parentId: null, title: pageId, now: 1 });
  if (!created.ok) throw new Error(created.error);
  const doc = controlledSectionDoc(pageId, control, duplicateOutside);
  const saved = session.execute({ type: 'page.setDoc', id: pageId, doc, now: 2 });
  if (!saved.ok) throw new Error(saved.error);
  const configured = session.execute({ type: 'page.control.configure', id: pageId, control, now: 3 });
  if (!configured.ok) throw new Error(configured.error);
  return { control, doc };
}

describe('synchronized block saves', () => {
  it('replaces only its current section and preserves the source note around it', async () => {
    const session = await openVault();
    const pageId = 'synced-source';
    createSectionNote(session, pageId);
    const initial = session.getState().docs[pageId]!;
    const slice = anchorSlice(initial, 'Section')!;
    const owner = { session, sessionGeneration: getWorkspaceSessionGeneration() };
    const result = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(slice.content ?? []),
      replacement('Renamed section', 'pasted literal'),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.anchor).toBe('Renamed section');
    expect(result.value.doc.content?.map((node) => node.content?.[0]?.text ?? '')).toEqual([
      'prefix survives',
      'Renamed section',
      'pasted literal',
      'Following',
      'suffix survives',
    ]);
    expect(anchorSlice(result.value.doc, 'Renamed section')?.content).toEqual(
      replacement('Renamed section', 'pasted literal'),
    );
  });

  it('refuses a stale section draft while preserving the newer source content', async () => {
    const session = await openVault();
    const pageId = 'synced-stale';
    createSectionNote(session, pageId);
    const initial = session.getState().docs[pageId]!;
    const baseline = anchorSlice(initial, 'Section')!;
    const owner = { session, sessionGeneration: getWorkspaceSessionGeneration() };
    const latest: DocNode = {
      ...initial,
      content: initial.content?.map((node, index) =>
        index === 2 ? { type: 'paragraph', content: [{ type: 'text', text: 'newer external edit' }] } : node,
      ),
    };
    const changed = session.execute({ type: 'page.setDoc', id: pageId, doc: latest, now: 3 });
    expect(changed.ok).toBe(true);

    const result = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(baseline.content ?? []),
      replacement('Section', 'stale edit'),
    );

    expect(result.ok).toBe(false);
    expect(session.getState().docs[pageId]).toEqual(latest);
  });

  it('refuses an unsupported block expansion and an outdated workspace route', async () => {
    const source = await openVault();
    const pageId = 'synced-guard';
    createSectionNote(source, pageId);
    const owner = { session: source, sessionGeneration: getWorkspaceSessionGeneration() };
    const before = source.getState().docs[pageId]!;
    const section = anchorSlice(before, 'Section')!;
    const invalidSection = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(section.content ?? []),
      [{ type: 'paragraph', content: [{ type: 'text', text: 'no heading' }] }],
    );
    expect(invalidSection.ok).toBe(false);
    expect(source.getState().docs[pageId]).toEqual(before);

    const blockPageId = 'synced-block-only';
    const created = source.execute({
      type: 'page.create',
      id: blockPageId,
      parentId: null,
      title: blockPageId,
      now: 3,
    });
    expect(created.ok).toBe(true);
    const blockDoc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { blockId: 'linked-block' },
          content: [{ type: 'text', text: 'one block' }],
        },
      ],
    };
    const savedBlock = source.execute({ type: 'page.setDoc', id: blockPageId, doc: blockDoc, now: 4 });
    expect(savedBlock.ok).toBe(true);
    const blockSlice = anchorSlice(source.getState().docs[blockPageId]!, '^linked-block')!;
    const multiBlock = commitSyncedBlockSlice(
      owner,
      blockPageId,
      '^linked-block',
      JSON.stringify(blockSlice.content ?? []),
      [
        { type: 'paragraph', content: [{ type: 'text', text: 'first' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'second' }] },
      ],
    );
    expect(multiBlock.ok).toBe(false);
    expect(source.getState().docs[blockPageId]).toEqual(blockDoc);

    const second = await openVault();
    createSectionNote(second, pageId);
    const secondBefore = second.getState().docs[pageId];
    expect(isSyncedBlockOwnerCurrent(owner)).toBe(false);
    const staleRoute = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(section.content ?? []),
      replacement('Section', 'wrong vault'),
    );
    expect(staleRoute.ok).toBe(false);
    expect(source.getState().docs[pageId]).toEqual(before);
    expect(secondBefore).toBeDefined();
    expect(second.getState().docs[pageId]).toEqual(secondBefore);
  });

  it('refuses deleting the last control marker or mutating its label in a synced section', async () => {
    const session = await openVault();
    const pageId = 'synced-control-guard';
    const { control, doc } = await createControlledSection(session, pageId);
    const initial = session.getState().docs[pageId]!;
    const sourceSection = anchorSlice(initial, 'Section')!;
    const owner = { session, sessionGeneration: getWorkspaceSessionGeneration() };
    const withoutMarker: DocNode[] = [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
    ];
    const removeLast = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(sourceSection.content ?? []),
      withoutMarker,
    );
    expect(removeLast.ok).toBe(false);
    expect(session.getState().docs[pageId]).toEqual(initial);

    const mutated: DocNode[] = [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'body ' },
          {
            type: 'namedControl',
            attrs: { controlId: control.id, pageId, label: 'changed label', provisional: false },
          },
        ],
      },
    ];
    const changeDefinition = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(sourceSection.content ?? []),
      mutated,
    );
    expect(changeDefinition.ok).toBe(false);
    expect(session.getState().docs[pageId]).toEqual(initial);
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);
    expect(doc).toEqual(initial);
  });

  it('allows deleting one marker when the same definition remains elsewhere in the note', async () => {
    const session = await openVault();
    const pageId = 'synced-control-duplicate';
    const { control } = await createControlledSection(session, pageId, true);
    const initial = session.getState().docs[pageId]!;
    const slice = anchorSlice(initial, 'Section')!;
    const owner = { session, sessionGeneration: getWorkspaceSessionGeneration() };
    const blocks: DocNode[] = [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
    ];
    const nextDoc: DocNode = {
      ...initial,
      content: [initial.content![0]!, ...blocks, ...initial.content!.slice(3)],
    };
    expect(
      syncedBlockNamedControlEditIsSafe(
        { type: 'doc', content: slice.content ?? [] },
        { type: 'doc', content: blocks },
        initial,
        nextDoc,
        pageId,
        [control],
      ),
    ).toBe(true);
    const saved = commitSyncedBlockSlice(
      owner,
      pageId,
      'Section',
      JSON.stringify(slice.content ?? []),
      blocks,
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);
    expect(session.getState().docs[pageId]!.content?.map(inlineText)).toEqual([
      'prefix',
      'Section',
      'body',
      'Following',
      'outside Section control',
    ]);
  });

  it('blocks removing a last marker in the live synced editor and keeps prose undoable', async () => {
    const session = await openVault();
    const pageId = 'synced-control-live';
    const { control } = await createControlledSection(session, pageId);
    const initial = session.getState().docs[pageId]!;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(createElement(SyncedBlock, { sourceId: pageId, anchor: 'Section', setAnchor: () => {} }));
    });
    const body = host.querySelector<HTMLElement>('.synced-block-body') as
      (HTMLElement & { editor: Editor }) | null;
    expect(body).not.toBeNull();
    const editor = body!.editor;
    const countMarkers = () => {
      let count = 0;
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'namedControl') count++;
      });
      return count;
    };
    let markerAt = -1;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'namedControl') markerAt = position;
    });
    expect(markerAt).toBeGreaterThan(0);

    await act(async () => {
      editor.commands.setTextSelection({ from: markerAt, to: markerAt + 1 });
      editor.view.pasteText('replacement');
    });
    expect(countMarkers()).toBe(1);
    const retainedMarker = editor.state.doc.nodeAt(markerAt)!;
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(markerAt, retainedMarker.type, {
          ...retainedMarker.attrs,
          label: 'Changed label',
        }),
      );
    });
    expect(editor.state.doc.nodeAt(markerAt)?.attrs.label).toBe(control.name);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(session.getState().docs[pageId]).toEqual(initial);
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);

    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.pasteText(' prose');
      await vi.waitFor(
        () => expect(inlineText(session.getState().docs[pageId]!.content![2]!)).toContain('prose'),
        { timeout: 1800 },
      );
    });
    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
      await vi.waitFor(
        () => expect(inlineText(session.getState().docs[pageId]!.content![2]!)).toBe('body Section control'),
        { timeout: 1800 },
      );
    });
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);
    expect(session.getState().docs[pageId]!.content?.map(inlineText)).toEqual([
      'prefix',
      'Section',
      'body Section control',
      'Following',
      'suffix',
    ]);
  });

  it('saves and undoes prose beside a reopened Markdown control without changing its metadata', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    let session = opened.value;
    sessions.push(session);
    setSession(session);
    const pageId = 'reopened-synced-control';
    const control: NamedControlDef = {
      id: 'control',
      name: 'Control A',
      type: 'text',
      value: 'active',
      defaultValue: 'default',
    };
    const source: DocNode = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'prefix' }] },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Section' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'body ' },
            { type: 'namedControl', attrs: { pageId, controlId: control.id, label: control.name } },
          ],
        },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Following' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'suffix' }] },
      ],
    };
    expect(session.execute({ type: 'page.create', id: pageId, title: pageId, now: 1, parentId: null }).ok).toBe(
      true,
    );
    expect(session.execute({ type: 'page.setDoc', id: pageId, now: 2, doc: source }).ok).toBe(true);
    expect(session.execute({ type: 'page.control.configure', id: pageId, now: 3, control }).ok).toBe(true);
    expect(await session.flush()).toBe(true);
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);

    const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!reopened.ok) throw new Error(reopened.error);
    session = reopened.value;
    sessions.push(session);
    setSession(session);
    const reopenedMarker = session.getState().docs[pageId]!.content![2]!.content![1]!;
    expect(reopenedMarker.attrs).toEqual({ controlId: control.id, label: control.name });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(createElement(SyncedBlock, { sourceId: pageId, anchor: 'Section', setAnchor: () => {} }));
    });
    const content = host.querySelector<HTMLElement>('.synced-block-body') as
      (HTMLElement & { editor: Editor }) | null;
    expect(content).not.toBeNull();
    const editor = content!.editor;
    let markerAt = -1;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'namedControl') markerAt = position;
    });
    expect(markerAt).toBeGreaterThan(0);

    await act(async () => {
      editor.commands.setTextSelection(markerAt + 1);
      editor.view.pasteText(' pasted');
      expect(editor.getText()).toContain('Control A pasted');
      await vi.waitFor(
        () => expect(session.getState().docs[pageId]!.content!.map(inlineText)).toEqual([
          'prefix',
          'Section',
          'body Control A pasted',
          'Following',
          'suffix',
        ]),
        { timeout: 1800 },
      );
    });
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);
    expect(await session.flush()).toBe(true);
    const saved = await vault.readText(session.pathOf(pageId)!);
    expect(saved).toContain('id: control');
    expect(saved).toContain('<span data-morrow-control="control">Control A</span>');
    expect(saved).toContain('pasted');

    const marker = editor.state.doc.nodeAt(markerAt)!;
    const markerAttrs = { ...marker.attrs };
    for (const attrs of [
      { ...markerAttrs, controlId: 'other-control' },
      { ...markerAttrs, pageId: 'other-owner' },
      { ...markerAttrs, label: 'Changed label' },
      { ...markerAttrs, provisional: true },
    ]) {
      await act(async () => {
        editor.view.dispatch(editor.state.tr.setNodeMarkup(markerAt, marker.type, attrs));
      });
      expect(editor.state.doc.nodeAt(markerAt)?.attrs).toEqual(markerAttrs);
    }
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);

    await act(async () => {
      expect(editor.commands.undo()).toBe(true);
      await vi.waitFor(
        () => expect(session.getState().docs[pageId]!.content!.map(inlineText)).toEqual([
          'prefix',
          'Section',
          'body Control A',
          'Following',
          'suffix',
        ]),
        { timeout: 1800 },
      );
    });
    expect(session.getState().pages[pageId]!.controls).toEqual([control]);
    const undoneMarker = session.getState().docs[pageId]!.content![2]!.content![1]!;
    expect(undoneMarker.attrs?.controlId).toBe(control.id);
    expect(undoneMarker.attrs?.pageId).toBeNull();
    expect(undoneMarker.attrs?.label).toBe(control.name);
    expect(undoneMarker.attrs?.provisional).toBe(false);
    expect(await session.flush()).toBe(true);
    const undone = await vault.readText(session.pathOf(pageId)!);
    expect(undone).toContain('id: control');
    expect(undone).toContain('<span data-morrow-control="control">Control A</span>');
    expect(undone).not.toContain('pasted');
  });

  it('does not save a synced draft after real same-vault route navigation', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    sessions.push(session);
    setSession(session);
    const sourceId = 'route-synced-source';
    createSectionNote(session, sourceId);
    expect(session.execute({ type: 'page.create', id: 'route-target', title: 'Target', now: 3, parentId: null }).ok).toBe(
      true,
    );
    expect(await session.flush()).toBe(true);
    const initial = structuredClone(session.getState().docs[sourceId]!);
    window.localStorage.clear();
    window.location.hash = `#/page/${sourceId}`;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    let currentRoute = '';
    function RoutedBlock() {
      const route = useRoute();
      currentRoute = route.name === 'page' ? route.id : route.name;
      return route.name === 'page' && route.id === sourceId
        ? createElement(SyncedBlock, { sourceId, anchor: 'Section', setAnchor: () => {} })
        : null;
    }
    await act(async () => {
      root.render(createElement(PaneContext.Provider, { value: 'main' }, createElement(RoutedBlock)));
    });
    await vi.waitFor(() => expect(host.querySelector('.synced-block-body')).not.toBeNull());
    const content = host.querySelector<HTMLElement>('.synced-block-body') as HTMLElement & { editor: Editor };
    const editor = content.editor;
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.pasteText(' unsaved');
      expect(editor.getText()).toContain('unsaved');
      await navigate({ name: 'page', id: 'route-target', find: null }, { pane: 'main' });
    });
    await vi.waitFor(() => expect(currentRoute).toBe('route-target'));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(session.getState().docs[sourceId]).toEqual(initial);
    expect(await vault.readText(session.pathOf(sourceId)!)).toContain('old section text');
    expect(await vault.readText(session.pathOf(sourceId)!)).not.toContain('unsaved');
  });
});
