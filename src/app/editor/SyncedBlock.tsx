import { EditorContent, useEditor } from '@tiptap/react';
import { RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { anchorSlice } from '../../core/anchors';
import { displayTitle } from '../../core/model';
import type { DocNode, PageId } from '../../core/model';
import { findPagesByTitle, pageIdByTitle, resolveLinkTarget } from '../../core/search';
import { t } from '../i18n';
import { createPage, openToday } from '../operations';
import { navigate, openPage } from '../router';
import { getSession, getWorkspaceSessionGeneration } from '../workspace';
import { toast } from '../ui';
import { registerUndoEditor } from './commits';
import { createExtensions } from './extensions';
import {
  commitSyncedBlockSlice,
  createSyncedBlockControlGuard,
  disposeSyncedBlockControlGuard,
  getSyncedBlockControlGuardState,
  initializeSyncedBlockControlGuard,
  isSyncedBlockOwnerCurrent,
  updateSyncedBlockControlGuard,
} from './syncedBlockCommit';
import type { SyncedBlockOwner } from './syncedBlockCommit';

const SAVE_AFTER_MS = 400;

// a block or a heading's section of another page, edited right where it is shown. what is typed is written
// into that page, so every page showing the same block shows the change, the way notion's synced blocks do
export function SyncedBlock({
  sourceId,
  anchor,
  setAnchor,
}: {
  sourceId: PageId;
  anchor: string;
  setAnchor: (anchor: string | null) => void;
}) {
  const [owner] = useState<SyncedBlockOwner>(() => ({
    session: getSession(),
    sessionGeneration: getWorkspaceSessionGeneration(),
  }));
  const anchorRef = useRef(anchor);
  const boundAnchorRef = useRef(anchor);
  const sourceIdRef = useRef(sourceId);
  const initialSlice = anchorSlice(owner.session.getState().docs[sourceId] ?? { type: 'doc' }, anchor) ?? {
    type: 'doc',
    content: [],
  };
  const sourceSliceRef = useRef<DocNode>(initialSlice);
  const saveBlocked = useRef(false);
  const writing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    initializeSyncedBlockControlGuard(owner, sourceId, anchor);
    if (sourceIdRef.current !== sourceId || boundAnchorRef.current !== anchor)
      updateSyncedBlockControlGuard(owner, { disabled: true });
  }, [anchor, owner, sourceId]);
  useEffect(() => () => disposeSyncedBlockControlGuard(owner), [owner]);
  // the anchor can change when its heading is renamed, the latest one is read when saving
  useEffect(() => {
    if (sourceIdRef.current !== sourceId || boundAnchorRef.current !== anchor) {
      saveBlocked.current = true;
      updateSyncedBlockControlGuard(owner, { disabled: true });
      if (timer.current) clearTimeout(timer.current);
      toast('The synchronized target changed. Reopen it before saving.', { tone: 'error' });
    }
    sourceIdRef.current = sourceId;
    anchorRef.current = anchor;
    updateSyncedBlockControlGuard(owner, { sourceId, anchor });
  }, [anchor, owner, sourceId]);

  const save = (blocks: DocNode[]) => {
    if (saveBlocked.current) return;
    const signature = JSON.stringify(sourceSliceRef.current.content ?? []);
    writing.current = true;
    updateSyncedBlockControlGuard(owner, { isWriting: true });
    let result: ReturnType<typeof commitSyncedBlockSlice>;
    try {
      result = commitSyncedBlockSlice(owner, sourceId, anchorRef.current, signature, blocks);
    } finally {
      writing.current = false;
      updateSyncedBlockControlGuard(owner, { isWriting: false });
    }
    if (!result.ok) {
      saveBlocked.current = true;
      toast(result.error, { tone: 'error' });
      return;
    }
    const committedSlice = anchorSlice(result.value.doc, result.value.anchor);
    if (!committedSlice) {
      saveBlocked.current = true;
      toast('The saved synchronized section could not be reopened safely.', { tone: 'error' });
      return;
    }
    sourceSliceRef.current = committedSlice;
    anchorRef.current = result.value.anchor;
    boundAnchorRef.current = result.value.anchor;
    updateSyncedBlockControlGuard(owner, { anchor: result.value.anchor });
    if (result.value.anchor !== anchor) setAnchor(result.value.anchor);
  };

  const editor = useEditor({
    extensions: [
      ...createExtensions({
        getTitle: (id) =>
          owner.session.getState().pages[id] ? displayTitle(owner.session.getState().pages[id]) : null,
        getIcon: (id) => owner.session.getState().pages[id]?.icon ?? null,
        subscribe: (listener) => owner.session.subscribe(listener),
        open: (id, target) => {
          if (isSyncedBlockOwnerCurrent(owner)) openPage(id, null, target);
        },
        findPages: (query) =>
          findPagesByTitle(owner.session.getState(), query, 8).map((page) => ({
            id: page.id,
            title: displayTitle(page),
            path: '',
          })),
        createPage: (title) =>
          isSyncedBlockOwnerCurrent(owner) ? createPage({ parentId: sourceId, title, open: false }) : null,
        resolveTarget: (target) => resolveLinkTarget(owner.session.getState(), target),
        createFromTarget: (target) =>
          isSyncedBlockOwnerCurrent(owner)
            ? createPage({ title: target.split('/').pop() || target, open: false })
            : null,
        openTag: (tag) => {
          if (isSyncedBlockOwnerCurrent(owner)) navigate({ name: 'tag', tag });
        },
        // a synced block never shows other pages inside itself, so embeds can't go round in a loop
        renderEmbed: () => null,
        createChild: () => null,
        openDate: (date) => {
          if (isSyncedBlockOwnerCurrent(owner)) openToday(date);
        },
        onBlockMenu: () => {},
        resolvePage: (title) => pageIdByTitle(owner.session.getState(), title),
      }),
      createSyncedBlockControlGuard({
        getContext: () => {
          const guardState = getSyncedBlockControlGuardState(owner);
          if (!isSyncedBlockOwnerCurrent(owner) || !guardState || guardState.disabled) return null;
          const state = owner.session.getState();
          const sourceDoc = state.docs[guardState.sourceId];
          const page = state.pages[guardState.sourceId];
          if (!sourceDoc || !page) return null;
          return {
            pageId: guardState.sourceId,
            anchor: guardState.anchor,
            sourceDoc,
            controls: page.controls ?? [],
          };
        },
        isHostSync: () => getSyncedBlockControlGuardState(owner)?.isWriting ?? false,
        onRefuse: () =>
          toast('A synchronized block cannot change named-control metadata. This edit was refused.', {
            tone: 'error',
          }),
      }),
    ],
    content: initialSlice,
    editorProps: { attributes: { class: 'prose synced-block-body', 'aria-label': t('editor.synced.label') } },
    onUpdate: ({ editor: current }) => {
      if (saveBlocked.current || !isSyncedBlockOwnerCurrent(owner)) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => save((current.getJSON().content ?? []) as DocNode[]), SAVE_AFTER_MS);
    },
  });

  useEffect(() => {
    if (!editor) return;
    return registerUndoEditor(editor);
  }, [editor]);

  // changes made to the block elsewhere show here, unless this editor has a local draft
  useEffect(() => {
    if (!editor) return;
    return owner.session.subscribe(() => {
      if (writing.current || editor.isDestroyed || !isSyncedBlockOwnerCurrent(owner)) return;
      const source = owner.session.getState().docs[sourceId];
      const slice = source && anchorSlice(source, anchorRef.current);
      if (!slice) {
        saveBlocked.current = true;
        return;
      }
      const nextSignature = JSON.stringify(slice.content ?? []);
      if (nextSignature === JSON.stringify(sourceSliceRef.current.content ?? [])) return;
      const currentMatchesBaseline = (() => {
        try {
          const baseline = editor.schema.nodeFromJSON(sourceSliceRef.current);
          return (
            JSON.stringify(editor.state.doc.content.toJSON()) === JSON.stringify(baseline.content.toJSON())
          );
        } catch {
          return false;
        }
      })();
      if (!currentMatchesBaseline) {
        saveBlocked.current = true;
        if (timer.current) clearTimeout(timer.current);
        toast('The synchronized section changed elsewhere. Review it before saving.', { tone: 'error' });
        return;
      }
      writing.current = true;
      updateSyncedBlockControlGuard(owner, { isWriting: true });
      try {
        editor.commands.setContent(slice, { emitUpdate: false });
      } finally {
        writing.current = false;
        updateSyncedBlockControlGuard(owner, { isWriting: false });
      }
      sourceSliceRef.current = slice;
      saveBlocked.current = false;
    });
  }, [editor, owner, sourceId]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <div className="synced-block" title={t('editor.synced.hint')}>
      <span className="synced-block-mark" aria-hidden="true">
        <RefreshCw size={11} /> {t('editor.synced.label')}
      </span>
      <EditorContent editor={editor} />
    </div>
  );
}
