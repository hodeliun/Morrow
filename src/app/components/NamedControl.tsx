import { useCallback, useEffect, useRef, useState } from 'react';
import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import type { NamedControlDef, PageId } from '../../core/model';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession, run, useWorkspace } from '../workspace';
import type { WorkspaceSession } from '../../storage/session';
import { t } from '../i18n';
import { newId } from '../platform/files';
import { cancelNamedControlConfigurationRequest, listenForNamedControlConfiguration } from '../editor/namedControlRequests';
import { recordNamedControlConfiguration } from '../editor/namedControlHistory';
import { capturePageEditorRevision, commitPageEditorRevision } from '../editor/pageEditorCoordination';
import type { PageEditorRevision } from '../editor/pageEditorCoordination';
import { isEffectivelyTrashed } from '../../core/tree';

function currentWritablePage(
  editor: NodeViewProps['editor'],
  hostPageId: PageId,
  hostSession?: WorkspaceSession,
  hostSessionGeneration?: number,
) {
  if (!editor.isEditable || !hostPageId) return null;
  try {
    const session = getSession();
    const generation = getWorkspaceSessionGeneration();
    if (hostSession && session !== hostSession) return null;
    if (hostSessionGeneration !== undefined && generation !== hostSessionGeneration) return null;
    const state = session.getState();
    const page = state.pages[hostPageId];
    if (!page || page.encrypted || page.kind === 'canvas' || page.kind === 'database' || isEffectivelyTrashed(state.pages, page.id)) return null;
    return { session, generation, state, page };
  } catch {
    return null;
  }
}

function markerIsCurrent(
  editor: NodeViewProps['editor'],
  getPos: NodeViewProps['getPos'],
  hostPageId: PageId,
  controlId: string,
): boolean {
  try {
    const position = getPos();
    const marker = position === undefined ? null : editor.state.doc.nodeAt(position);
    return Boolean(
      marker && marker.type.name === 'namedControl' && marker.attrs.controlId === controlId &&
      (typeof marker.attrs.pageId === 'string' ? marker.attrs.pageId : hostPageId) === hostPageId,
    );
  } catch {
    return false;
  }
}

interface EditSession {
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  pageId: PageId;
  controlId: string;
  mode: 'existing' | 'create';
  configurationSignature: string | null;
  revision: PageEditorRevision;
}

function configurationSignature(control: NamedControlDef): string {
  return JSON.stringify([
    control.id,
    control.name,
    control.type,
    control.options ?? null,
    control.textFormat ?? null,
    control.defaultValue,
  ]);
}

function stopMouseDown(event: React.MouseEvent): void {
  event.stopPropagation();
}

export function NamedControlNode({ node, editor, getPos }: NodeViewProps) {
  const state = useWorkspace();
  const extensionOptions = editor.extensionManager.extensions.find((item) => item.name === 'namedControl')?.options as {
    hostPageId?: PageId;
    hostSession?: WorkspaceSession;
    hostSessionGeneration?: number;
  } | undefined;
  const hostPageId = extensionOptions?.hostPageId ?? '';
  const pageId = String(node.attrs.pageId || hostPageId);
  const belongsToHost = Boolean(hostPageId) && pageId === hostPageId;
  const page = belongsToHost ? state.pages[pageId] : undefined;
  const controlId = String(node.attrs.controlId ?? '');
  const control = (page?.controls ?? []).find((item) => item.id === controlId);
  const controlsEditable = page?.kind !== 'database' && page?.kind !== 'canvas';
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [defaultDraft, setDefaultDraft] = useState('');
  const [defaultChanged, setDefaultChanged] = useState(false);
  const [formatDraft, setFormatDraft] = useState<'plain' | 'email'>('plain');
  const [formatChanged, setFormatChanged] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const editSession = useRef<EditSession | null>(null);

  const startEdit = useCallback(() => {
    if (!belongsToHost) return;
    const writable = currentWritablePage(editor, hostPageId, extensionOptions?.hostSession, extensionOptions?.hostSessionGeneration);
    const revision = capturePageEditorRevision(editor, hostPageId);
    if (!writable || !revision || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return;
    const liveControl = (writable.page.controls ?? []).find((item) => item.id === controlId);
    editSession.current = {
      session: writable.session,
      generation: writable.generation,
      location: writable.session.location,
      pageId,
      controlId,
      mode: liveControl ? 'existing' : 'create',
      configurationSignature: liveControl ? configurationSignature(liveControl) : null,
      revision,
    };
    setSaveError(null);
    setNameDraft(liveControl?.name ?? String(node.attrs.label || t('controls.defaultName')));
    setDefaultDraft(liveControl?.defaultValue ?? '');
    setDefaultChanged(false);
    setFormatDraft(liveControl?.textFormat ?? 'plain');
    setFormatChanged(false);
    setEditing(true);
  }, [belongsToHost, controlId, editor, extensionOptions, getPos, hostPageId, node.attrs.label, pageId]);

  useEffect(() => {
    if (!pageId || !controlId) return;
    const dispose = listenForNamedControlConfiguration(editor, pageId, controlId, () => startEdit());
    return () => {
      dispose();
      cancelNamedControlConfigurationRequest(editor, pageId, controlId);
    };
  }, [controlId, editor, pageId, startEdit]);

  const setValue = (value: string | null) => {
    if (!belongsToHost || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return;
    const writable = currentWritablePage(editor, hostPageId, extensionOptions?.hostSession, extensionOptions?.hostSessionGeneration);
    const liveControl = (writable?.page.controls ?? []).find((item) => item.id === controlId);
    if (!writable || !liveControl) return;
    run({ type: 'page.control.setValue', id: writable.page.id, controlId: liveControl.id, value, now: Date.now() });
  };

  const resetValue = () => {
    if (!belongsToHost || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return;
    const writable = currentWritablePage(editor, hostPageId, extensionOptions?.hostSession, extensionOptions?.hostSessionGeneration);
    const liveControl = (writable?.page.controls ?? []).find((item) => item.id === controlId);
    if (!writable || !liveControl) return;
    run({ type: 'page.control.reset', id: writable.page.id, controlId: liveControl.id, now: Date.now() });
  };

  const save = () => {
    const captured = editSession.current;
    const writable = currentWritablePage(editor, hostPageId, extensionOptions?.hostSession, extensionOptions?.hostSessionGeneration);
    if (
      !belongsToHost || !writable || !captured || writable.session !== captured.session ||
      writable.generation !== captured.generation || !isCurrentWorkspaceSession(captured.session, captured.generation) ||
      captured.session.location !== captured.location || !markerIsCurrent(editor, getPos, hostPageId, controlId)
    ) {
      setSaveError(t('controls.stale'));
      return;
    }
    const livePage = writable.page;
    const controls = livePage.controls ?? [];
    const before = controls.find((item) => item.id === controlId) ?? null;
    if (
      captured.pageId !== pageId || captured.controlId !== controlId ||
      (captured.mode === 'existing'
        ? !before || configurationSignature(before) !== captured.configurationSignature
        : before !== null)
    ) {
      setSaveError(t('controls.stale'));
      return;
    }
    const name = nameDraft.trim();
    if (!name || name.length > 100) {
      setSaveError(t('controls.invalidName'));
      return;
    }
    if (controls.some((item) => item.id !== controlId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setSaveError(t('controls.duplicateName'));
      return;
    }
    const defaultValue = defaultChanged ? defaultDraft : (before?.defaultValue ?? defaultDraft);
    const textFormat = formatChanged ? formatDraft : (before?.textFormat ?? formatDraft);
    const value = before ? before.value : defaultValue;
    const next: NamedControlDef = {
      id: controlId || newId(),
      name,
      type: 'text',
      ...(before?.options ? { options: [] } : {}),
      ...(textFormat !== 'plain' || before?.textFormat ? { textFormat } : {}),
      value,
      defaultValue,
    };
    if (next.textFormat === 'email') {
      const invalid = (item: string | null) => item !== null && item !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item);
      if (invalid(next.defaultValue) || invalid(next.value)) {
        setSaveError(t('controls.invalidEmail'));
        return;
      }
    }
    const position = getPos();
    const currentNode = position === undefined ? null : editor.state.doc.nodeAt(position);
    if (!currentNode || currentNode.type.name !== 'namedControl' || currentNode.attrs.controlId !== controlId) {
      setSaveError(t('controls.stale'));
      return;
    }

    let transaction = closeHistory(editor.state.tr).setMeta('addToHistory', true);
    let updatedMarkers = 0;
    editor.state.doc.descendants((candidate, markerPosition) => {
      if (candidate.type.name !== 'namedControl' || candidate.attrs.controlId !== controlId) return;
      const markerPageId = typeof candidate.attrs.pageId === 'string' ? candidate.attrs.pageId : hostPageId;
      if (markerPageId !== hostPageId) return;
      transaction = transaction.setNodeMarkup(markerPosition, undefined, {
        ...candidate.attrs,
        controlId: next.id,
        pageId: livePage.id,
        label: next.name,
        provisional: false,
      });
      updatedMarkers++;
    });
    if (!updatedMarkers) {
      setSaveError(t('controls.stale'));
      return;
    }
    const result = commitPageEditorRevision(editor, captured.revision, transaction, { type: 'configure', control: next });
    if (!result.ok) {
      setSaveError(result.error);
      return;
    }
    const saved = result.value.pages[livePage.id]?.controls?.find((item) => item.id === next.id) ?? next;
    recordNamedControlConfiguration(editor, livePage.id, next.id, before, saved);
    editSession.current = null;
    setEditing(false);
    editor.commands.focus();
  };

  const cancelEdit = () => {
    const captured = editSession.current;
    editSession.current = null;
    setEditing(false);
    if (captured?.mode === 'create' && belongsToHost) {
      const revision = capturePageEditorRevision(editor, hostPageId);
      if (revision) {
        const positions: Array<{ from: number; to: number }> = [];
        editor.state.doc.descendants((candidate, markerPosition) => {
          if (candidate.type.name !== 'namedControl' || candidate.attrs.controlId !== controlId) return;
          const markerPageId = typeof candidate.attrs.pageId === 'string' ? candidate.attrs.pageId : hostPageId;
          if (markerPageId === hostPageId) positions.push({ from: markerPosition, to: markerPosition + candidate.nodeSize });
        });
        let transaction = editor.state.tr;
        for (const position of positions.reverse()) transaction = transaction.delete(position.from, position.to);
        if (positions.length > 0) commitPageEditorRevision(editor, revision, transaction, null);
      }
    }
    editor.commands.focus();
  };

  const label = String(node.attrs.label ?? t('controls.defaultName'));
  if (!belongsToHost || !page) return <NodeViewWrapper as="span" className="named-control-wrapper" contentEditable={false} onMouseDown={stopMouseDown}>{label}</NodeViewWrapper>;

  return (
    <NodeViewWrapper as="span" className="named-control-wrapper" contentEditable={false} onMouseDown={stopMouseDown}>
      {!control ? (
        editing ? (
          <span className="named-control-popover" role="group" aria-label={t('controls.configure')} onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              cancelEdit();
            }
          }}>
            <label>{t('controls.name')}<input autoFocus maxLength={100} value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} /></label>
            <label>{t('controls.format')}<select value={formatDraft} onChange={(event) => { setFormatDraft(event.target.value as 'plain' | 'email'); setFormatChanged(true); }}>
              <option value="plain">{t('controls.plainText')}</option>
              <option value="email">{t('controls.email')}</option>
            </select></label>
            <label>{t('controls.defaultValue')}<input type={formatDraft === 'email' ? 'email' : 'text'} maxLength={20_000} value={defaultDraft} onChange={(event) => { setDefaultDraft(event.target.value); setDefaultChanged(true); }} /></label>
            {saveError && <span role="alert" className="named-control-error">{saveError}</span>}
            <div className="named-control-actions">
              <button type="button" onClick={save}>{t('controls.save')}</button>
              <button type="button" onClick={cancelEdit}>{t('controls.cancel')}</button>
            </div>
          </span>
        ) : (
          <span className="named-control-missing">
            {node.attrs.provisional === true ? `${label} …` : t('controls.missing', { name: label })}
            {editor.isEditable && controlsEditable && <button type="button" onClick={startEdit}>{t('controls.configure')}</button>}
          </span>
        )
      ) : editing ? (
        <span className="named-control-popover" role="group" aria-label={t('controls.configure')} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelEdit();
          }
        }}>
          <label>{t('controls.name')}<input autoFocus maxLength={100} value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} /></label>
          <label>{t('controls.format')}<select value={formatDraft} onChange={(event) => { setFormatDraft(event.target.value as 'plain' | 'email'); setFormatChanged(true); }}>
            <option value="plain">{t('controls.plainText')}</option>
            <option value="email">{t('controls.email')}</option>
          </select></label>
          <label>{t('controls.defaultValue')}<input type={formatDraft === 'email' ? 'email' : 'text'} maxLength={20_000} value={defaultDraft} onChange={(event) => { setDefaultDraft(event.target.value); setDefaultChanged(true); }} /></label>
          {saveError && <span role="alert" className="named-control-error">{saveError}</span>}
          <div className="named-control-actions">
            <button type="button" onClick={save}>{t('controls.save')}</button>
            <button type="button" onClick={cancelEdit}>{t('controls.cancel')}</button>
          </div>
        </span>
      ) : (
        <span className="named-control-line">
          <span className="named-control-name">{control.name}</span>
          <input
            className="named-control-value"
            disabled={!editor.isEditable || !controlsEditable}
            aria-label={control.name}
            type={control.textFormat === 'email' ? 'email' : 'text'}
            maxLength={20_000}
            value={control.value ?? ''}
            onChange={(event) => setValue(event.target.value)}
          />
          {editor.isEditable && controlsEditable && <>
            <button type="button" className="named-control-action" aria-label={t('controls.configure')} onClick={startEdit}>⚙</button>
            <button type="button" className="named-control-action named-control-history" onClick={() => setValue(null)}>{t('controls.clear')}</button>
            <button type="button" className="named-control-action named-control-history" onClick={resetValue}>{t('controls.reset')}</button>
          </>}
        </span>
      )}
    </NodeViewWrapper>
  );
}
