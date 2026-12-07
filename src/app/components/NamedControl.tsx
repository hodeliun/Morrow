import { useCallback, useEffect, useRef, useState } from 'react';
import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import type { NamedControlDef, NamedControlType, NamedControlValue, PageId } from '../../core/model';
import { namedControlValueError } from '../../core/controls';
import {
  getSession,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  run,
  useWorkspace,
} from '../workspace';
import type { WorkspaceSession } from '../../storage/session';
import { t } from '../i18n';
import { newId } from '../platform/files';
import {
  cancelNamedControlConfigurationRequest,
  listenForNamedControlConfiguration,
} from '../editor/namedControlRequests';
import type { NamedControlConfigRequest } from '../editor/namedControlRequests';
import { recordNamedControlConfiguration } from '../editor/namedControlHistory';
import {
  capturePageEditorRevision,
  commitPageEditorRevision,
  isPageEditorRevisionCurrent,
} from '../editor/pageEditorCoordination';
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
    if (
      !page ||
      page.encrypted ||
      page.kind === 'canvas' ||
      page.kind === 'database' ||
      isEffectivelyTrashed(state.pages, page.id)
    )
      return null;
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
      marker &&
      marker.type.name === 'namedControl' &&
      marker.attrs.controlId === controlId &&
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

interface NamedControlExtensionOptions {
  hostPageId?: PageId;
  hostSession?: WorkspaceSession;
  hostSessionGeneration?: number;
}

interface ControlValueEditContext {
  editor: NodeViewProps['editor'];
  session: WorkspaceSession;
  generation: number;
  location: string | null;
  pageId: PageId;
  controlId: string;
  sourceControl: NamedControlDef;
  sourceValue: NamedControlValue;
  revision: PageEditorRevision;
}

interface ControlValueDraft extends ControlValueEditContext {
  value: string;
}

function configurationSignature(control: NamedControlDef): string {
  return JSON.stringify([
    control.id,
    control.name,
    control.type,
    control.options ?? null,
    control.textFormat ?? null,
    control.format ?? null,
    control.defaultValue,
  ]);
}

function typeDefaultName(type: NamedControlType): string {
  switch (type) {
    case 'text':
      return t('controls.defaultName');
    case 'number':
      return t('controls.numberName');
    case 'slider':
      return t('controls.sliderName');
    case 'checkbox':
      return t('controls.checkboxName');
    case 'date':
      return t('controls.dateName');
  }
}

function initialDefaultValue(type: NamedControlType): NamedControlValue {
  switch (type) {
    case 'text':
      return '';
    case 'number':
    case 'slider':
      return 0;
    case 'checkbox':
      return false;
    case 'date':
      return null;
  }
}

function valueDraft(value: NamedControlValue | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function parseNumberDraft(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function controlValueDraftError(control: NamedControlDef, raw: string): string | null {
  if (control.type === 'number') {
    const parsed = parseNumberDraft(raw);
    if (parsed === null) return t('controls.invalidNumber');
    if (namedControlValueError(control, parsed)) return t('controls.invalidValue');
    return null;
  }
  const error = namedControlValueError(control, raw);
  if (!error) return null;
  if (control.type === 'text' && control.textFormat === 'email') return t('controls.invalidEmail');
  return t('controls.invalidValue');
}

function isControlValueEditContextCurrent(
  context: ControlValueEditContext,
  input: {
    editor: NodeViewProps['editor'];
    getPos: NodeViewProps['getPos'];
    hostPageId: PageId;
    pageId: PageId;
    controlId: string;
    control: NamedControlDef | undefined;
    extensionOptions?: NamedControlExtensionOptions;
  },
): boolean {
  if (
    context.editor !== input.editor ||
    context.pageId !== input.pageId ||
    context.pageId !== input.hostPageId ||
    context.controlId !== input.controlId ||
    input.control !== context.sourceControl ||
    context.sourceControl.value !== context.sourceValue ||
    context.session.location !== context.location ||
    context.session.isClosed ||
    !isCurrentWorkspaceSession(context.session, context.generation)
  )
    return false;
  try {
    if (getSession() !== context.session || getWorkspaceSessionGeneration() !== context.generation)
      return false;
  } catch {
    return false;
  }
  const writable = currentWritablePage(
    input.editor,
    input.hostPageId,
    input.extensionOptions?.hostSession,
    input.extensionOptions?.hostSessionGeneration,
  );
  return Boolean(
    writable &&
    writable.session === context.session &&
    writable.generation === context.generation &&
    writable.page.id === context.pageId &&
    writable.page.controls?.find((candidate) => candidate.id === context.controlId) ===
      context.sourceControl &&
    markerIsCurrent(input.editor, input.getPos, input.hostPageId, context.controlId) &&
    isPageEditorRevisionCurrent(input.editor, context.revision),
  );
}

function stopMouseDown(event: React.MouseEvent): void {
  event.stopPropagation();
}

export function NamedControlNode({ node, editor, getPos }: NodeViewProps) {
  const state = useWorkspace();
  const extensionOptions = editor.extensionManager.extensions.find((item) => item.name === 'namedControl')
    ?.options as NamedControlExtensionOptions | undefined;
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
  const [defaultCheckedDraft, setDefaultCheckedDraft] = useState(false);
  const [defaultChanged, setDefaultChanged] = useState(false);
  const [typeDraft, setTypeDraft] = useState<NamedControlType>('text');
  const [formatDraft, setFormatDraft] = useState<'plain' | 'email'>('plain');
  const [formatChanged, setFormatChanged] = useState(false);
  const [numericFormatDraft, setNumericFormatDraft] = useState({ min: '', max: '', step: '' });
  const [numericFormatChanged, setNumericFormatChanged] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const editSession = useRef<EditSession | null>(null);
  const [currentValueDraft, setCurrentValueDraft] = useState<ControlValueDraft | null>(null);
  const valueEditContext = useRef<ControlValueEditContext | null>(null);

  const activeValueDraft =
    currentValueDraft &&
    control &&
    isControlValueEditContextCurrent(currentValueDraft, {
      editor,
      getPos,
      hostPageId,
      pageId,
      controlId,
      control,
      extensionOptions,
    })
      ? currentValueDraft
      : null;
  const activeValueDraftError =
    activeValueDraft && control ? controlValueDraftError(control, activeValueDraft.value) : null;

  useEffect(() => {
    if (!currentValueDraft) return;
    const discardIfStale = () => {
      if (
        isControlValueEditContextCurrent(currentValueDraft, {
          editor,
          getPos,
          hostPageId,
          pageId,
          controlId,
          control,
          extensionOptions,
        })
      )
        return;
      if (valueEditContext.current?.sourceControl === currentValueDraft.sourceControl)
        valueEditContext.current = null;
      setCurrentValueDraft(null);
    };
    editor.on('transaction', discardIfStale);
    return () => {
      editor.off('transaction', discardIfStale);
    };
  }, [control, controlId, currentValueDraft, editor, extensionOptions, getPos, hostPageId, pageId]);

  const startEdit = useCallback(
    (request?: NamedControlConfigRequest) => {
      if (!belongsToHost) return;
      const writable = currentWritablePage(
        editor,
        hostPageId,
        extensionOptions?.hostSession,
        extensionOptions?.hostSessionGeneration,
      );
      const revision = capturePageEditorRevision(editor, hostPageId);
      if (!writable || !revision || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return;
      const liveControl = (writable.page.controls ?? []).find((item) => item.id === controlId);
      const nextType = liveControl?.type ?? request?.type ?? 'text';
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
      setTypeDraft(nextType);
      setNameDraft(liveControl?.name ?? String(node.attrs.label || typeDefaultName(nextType)));
      setDefaultDraft(
        valueDraft(liveControl?.defaultValue ?? (liveControl ? null : initialDefaultValue(nextType))),
      );
      setDefaultCheckedDraft(
        liveControl?.defaultValue === true || (!liveControl && initialDefaultValue(nextType) === true),
      );
      setDefaultChanged(false);
      setFormatDraft(liveControl?.textFormat ?? 'plain');
      setFormatChanged(false);
      setNumericFormatDraft({
        min:
          liveControl?.format?.min === undefined
            ? nextType === 'slider'
              ? '0'
              : ''
            : String(liveControl.format.min),
        max:
          liveControl?.format?.max === undefined
            ? nextType === 'slider'
              ? '100'
              : ''
            : String(liveControl.format.max),
        step: liveControl?.format?.step === undefined ? '' : String(liveControl.format.step),
      });
      setNumericFormatChanged(false);
      setEditing(true);
    },
    [
      belongsToHost,
      controlId,
      editor,
      extensionOptions,
      getPos,
      hostPageId,
      node.attrs.label,
      pageId,
      setDefaultChanged,
      setDefaultCheckedDraft,
      setDefaultDraft,
      setEditing,
      setFormatChanged,
      setFormatDraft,
      setNameDraft,
      setNumericFormatChanged,
      setNumericFormatDraft,
      setSaveError,
      setTypeDraft,
    ],
  );

  useEffect(() => {
    if (!pageId || !controlId) return;
    const dispose = listenForNamedControlConfiguration(editor, pageId, controlId, (request) =>
      startEdit(request),
    );
    return () => {
      dispose();
      cancelNamedControlConfigurationRequest(editor, pageId, controlId);
    };
  }, [controlId, editor, pageId, startEdit]);

  const resolveValueEditContext = (sourceControl: NamedControlDef): ControlValueEditContext | null => {
    if (!belongsToHost || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return null;
    const input = {
      editor,
      getPos,
      hostPageId,
      pageId,
      controlId,
      control: sourceControl,
      extensionOptions,
    };
    const current = valueEditContext.current;
    if (current && isControlValueEditContextCurrent(current, input)) return current;
    valueEditContext.current = null;
    setCurrentValueDraft(null);

    const writable = currentWritablePage(
      editor,
      hostPageId,
      extensionOptions?.hostSession,
      extensionOptions?.hostSessionGeneration,
    );
    const liveControl = (writable?.page.controls ?? []).find((item) => item.id === controlId);
    const revision = writable ? capturePageEditorRevision(editor, hostPageId) : null;
    if (!writable || liveControl !== sourceControl || !revision) return null;
    const captured: ControlValueEditContext = {
      editor,
      session: writable.session,
      generation: writable.generation,
      location: writable.session.location,
      pageId: writable.page.id,
      controlId: liveControl.id,
      sourceControl: liveControl,
      sourceValue: liveControl.value,
      revision,
    };
    if (!isControlValueEditContextCurrent(captured, input)) return null;
    valueEditContext.current = captured;
    return captured;
  };

  const persistControlValue = (context: ControlValueEditContext, value: NamedControlValue): boolean => {
    if (
      namedControlValueError(context.sourceControl, value) ||
      !isControlValueEditContextCurrent(context, {
        editor,
        getPos,
        hostPageId,
        pageId,
        controlId,
        control: context.sourceControl,
        extensionOptions,
      })
    ) {
      valueEditContext.current = null;
      setCurrentValueDraft(null);
      return false;
    }
    const result = run({
      type: 'page.control.setValue',
      id: context.pageId,
      controlId: context.controlId,
      value,
      now: Date.now(),
    });
    if (!result.ok) return false;
    const saved = result.value.pages[context.pageId]?.controls?.find((item) => item.id === context.controlId);
    if (!saved) {
      valueEditContext.current = null;
      setCurrentValueDraft(null);
      return false;
    }
    valueEditContext.current = { ...context, sourceControl: saved, sourceValue: saved.value };
    setCurrentValueDraft(null);
    return true;
  };

  const updateValueInput = (raw: string) => {
    if (!control || (control.type !== 'text' && control.type !== 'number' && control.type !== 'date')) return;
    const context = resolveValueEditContext(control);
    if (!context) return;
    if (control.type === 'number') {
      if (raw === '') {
        persistControlValue(context, null);
        return;
      }
      const parsed = parseNumberDraft(raw);
      if (parsed === null || namedControlValueError(control, parsed)) {
        setCurrentValueDraft({ ...context, value: raw });
        return;
      }
      persistControlValue(context, parsed);
      return;
    }
    if (namedControlValueError(control, raw)) {
      setCurrentValueDraft({ ...context, value: raw });
      return;
    }
    persistControlValue(context, raw);
  };

  const setValue = (value: NamedControlValue) => {
    if (!belongsToHost) return;
    const writable = currentWritablePage(
      editor,
      hostPageId,
      extensionOptions?.hostSession,
      extensionOptions?.hostSessionGeneration,
    );
    const liveControl = (writable?.page.controls ?? []).find((item) => item.id === controlId);
    if (!writable || !liveControl) return;
    const context = resolveValueEditContext(liveControl);
    if (context) persistControlValue(context, value);
  };

  const resetValue = () => {
    if (!belongsToHost || !markerIsCurrent(editor, getPos, hostPageId, controlId)) return;
    const writable = currentWritablePage(
      editor,
      hostPageId,
      extensionOptions?.hostSession,
      extensionOptions?.hostSessionGeneration,
    );
    const liveControl = (writable?.page.controls ?? []).find((item) => item.id === controlId);
    if (!writable || !liveControl) return;
    const context = resolveValueEditContext(liveControl);
    if (context) persistControlValue(context, liveControl.defaultValue);
  };

  const save = () => {
    const captured = editSession.current;
    const writable = currentWritablePage(
      editor,
      hostPageId,
      extensionOptions?.hostSession,
      extensionOptions?.hostSessionGeneration,
    );
    if (
      !belongsToHost ||
      !writable ||
      !captured ||
      writable.session !== captured.session ||
      writable.generation !== captured.generation ||
      !isCurrentWorkspaceSession(captured.session, captured.generation) ||
      captured.session.location !== captured.location ||
      !markerIsCurrent(editor, getPos, hostPageId, controlId)
    ) {
      setSaveError(t('controls.stale'));
      return;
    }
    const livePage = writable.page;
    const controls = livePage.controls ?? [];
    const before = controls.find((item) => item.id === controlId) ?? null;
    if (
      captured.pageId !== pageId ||
      captured.controlId !== controlId ||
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
    if (
      controls.some(
        (item) => item.id !== controlId && item.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
      )
    ) {
      setSaveError(t('controls.duplicateName'));
      return;
    }
    const type = before?.type ?? typeDraft;
    let draftedDefaultValue: NamedControlValue;
    if (type === 'checkbox') draftedDefaultValue = defaultCheckedDraft;
    else if (type === 'number' || type === 'slider') {
      if (defaultDraft.trim() === '') draftedDefaultValue = null;
      else {
        const parsed = Number(defaultDraft);
        if (!Number.isFinite(parsed)) {
          setSaveError(t('controls.invalidNumber'));
          return;
        }
        draftedDefaultValue = parsed;
      }
    } else if (type === 'date') draftedDefaultValue = defaultDraft;
    else draftedDefaultValue = defaultDraft;
    const defaultValue = defaultChanged
      ? draftedDefaultValue
      : before
        ? before.defaultValue
        : initialDefaultValue(type);
    const textFormat =
      type === 'text' ? (formatChanged ? formatDraft : (before?.textFormat ?? formatDraft)) : undefined;
    let numericFormat = before?.format ?? (type === 'slider' ? { min: 0, max: 100 } : undefined);
    if (numericFormatChanged && (type === 'number' || type === 'slider')) {
      const parsed: { min?: number; max?: number; step?: number } = {};
      for (const key of ['min', 'max', 'step'] as const) {
        const raw = numericFormatDraft[key].trim();
        if (!raw) continue;
        const value = Number(raw);
        if (
          !Number.isFinite(value) ||
          (key === 'step' ? value < 1e-9 || value > 1e12 : value < -1e12 || value > 1e12)
        ) {
          setSaveError(t('controls.invalidFormat'));
          return;
        }
        parsed[key] = value;
      }
      if (parsed.min !== undefined && parsed.max !== undefined && parsed.min > parsed.max) {
        setSaveError(t('controls.invalidFormat'));
        return;
      }
      numericFormat = parsed;
    }
    const value = before ? before.value : defaultValue;
    const next: NamedControlDef = {
      id: controlId || newId(),
      name,
      type,
      ...(before?.options !== undefined ? { options: [] } : {}),
      ...(textFormat !== undefined && (textFormat !== 'plain' || before?.textFormat) ? { textFormat } : {}),
      ...(numericFormat !== undefined ? { format: numericFormat } : {}),
      value,
      defaultValue,
    };
    const invalidValue = namedControlValueError(next, next.value);
    const invalidDefault = namedControlValueError(next, next.defaultValue);
    if (invalidValue || invalidDefault) {
      setSaveError(
        type === 'text' && next.textFormat === 'email'
          ? t('controls.invalidEmail')
          : t('controls.invalidValue'),
      );
      return;
    }
    const position = getPos();
    const currentNode = position === undefined ? null : editor.state.doc.nodeAt(position);
    if (
      !currentNode ||
      currentNode.type.name !== 'namedControl' ||
      currentNode.attrs.controlId !== controlId
    ) {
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
    const result = commitPageEditorRevision(editor, captured.revision, transaction, {
      type: 'configure',
      control: next,
    });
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
          const markerPageId =
            typeof candidate.attrs.pageId === 'string' ? candidate.attrs.pageId : hostPageId;
          if (markerPageId === hostPageId)
            positions.push({ from: markerPosition, to: markerPosition + candidate.nodeSize });
        });
        let transaction = editor.state.tr;
        for (const position of positions.reverse())
          transaction = transaction.delete(position.from, position.to);
        if (positions.length > 0) commitPageEditorRevision(editor, revision, transaction, null);
      }
    }
    editor.commands.focus();
  };

  const label = String(node.attrs.label ?? t('controls.defaultName'));
  const settings = (
    <span
      className="named-control-popover"
      role="group"
      aria-label={t('controls.configure')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelEdit();
        }
      }}
    >
      <label>
        {t('controls.name')}
        <input
          autoFocus
          maxLength={100}
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
        />
      </label>
      {typeDraft === 'text' && (
        <label>
          {t('controls.format')}
          <select
            value={formatDraft}
            onChange={(event) => {
              setFormatDraft(event.target.value as 'plain' | 'email');
              setFormatChanged(true);
            }}
          >
            <option value="plain">{t('controls.plainText')}</option>
            <option value="email">{t('controls.email')}</option>
          </select>
        </label>
      )}
      {typeDraft === 'checkbox' ? (
        <label className="named-control-default-check">
          <input
            type="checkbox"
            checked={defaultCheckedDraft}
            onChange={(event) => {
              setDefaultCheckedDraft(event.target.checked);
              setDefaultChanged(true);
            }}
          />
          {t('controls.defaultValue')}
        </label>
      ) : (
        <label>
          {t('controls.defaultValue')}
          <input
            type={
              typeDraft === 'text'
                ? formatDraft === 'email'
                  ? 'email'
                  : 'text'
                : typeDraft === 'date'
                  ? 'date'
                  : 'number'
            }
            maxLength={typeDraft === 'text' ? 20_000 : undefined}
            step={typeDraft === 'number' || typeDraft === 'slider' ? 'any' : undefined}
            value={defaultDraft}
            onChange={(event) => {
              setDefaultDraft(event.target.value);
              setDefaultChanged(true);
            }}
          />
        </label>
      )}
      {(typeDraft === 'number' || typeDraft === 'slider') && (
        <div className="named-control-number-format">
          <label>
            {t('controls.minimum')}
            <input
              type="number"
              step="any"
              value={numericFormatDraft.min}
              onChange={(event) => {
                setNumericFormatDraft((current) => ({ ...current, min: event.target.value }));
                setNumericFormatChanged(true);
              }}
            />
          </label>
          <label>
            {t('controls.maximum')}
            <input
              type="number"
              step="any"
              value={numericFormatDraft.max}
              onChange={(event) => {
                setNumericFormatDraft((current) => ({ ...current, max: event.target.value }));
                setNumericFormatChanged(true);
              }}
            />
          </label>
          <label>
            {t('controls.step')}
            <input
              type="number"
              min="0"
              step="any"
              value={numericFormatDraft.step}
              onChange={(event) => {
                setNumericFormatDraft((current) => ({ ...current, step: event.target.value }));
                setNumericFormatChanged(true);
              }}
            />
          </label>
        </div>
      )}
      {saveError && (
        <span role="alert" className="named-control-error">
          {saveError}
        </span>
      )}
      <div className="named-control-actions">
        <button type="button" onClick={save}>
          {t('controls.save')}
        </button>
        <button type="button" onClick={cancelEdit}>
          {t('controls.cancel')}
        </button>
      </div>
    </span>
  );
  if (!belongsToHost || !page)
    return (
      <NodeViewWrapper
        as="span"
        className="named-control-wrapper"
        contentEditable={false}
        onMouseDown={stopMouseDown}
      >
        {label}
      </NodeViewWrapper>
    );

  return (
    <NodeViewWrapper
      as="span"
      className="named-control-wrapper"
      contentEditable={false}
      onMouseDown={stopMouseDown}
    >
      {!control ? (
        editing ? (
          settings
        ) : (
          <span className="named-control-missing">
            {node.attrs.provisional === true ? `${label} …` : t('controls.missing', { name: label })}
            {editor.isEditable && controlsEditable && (
              <button type="button" onClick={() => startEdit()}>
                {t('controls.configure')}
              </button>
            )}
          </span>
        )
      ) : editing ? (
        settings
      ) : (
        <span className="named-control-line">
          <span className="named-control-name">{control.name}</span>
          {control.type === 'text' && (
            <input
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              aria-invalid={Boolean(activeValueDraftError)}
              type={control.textFormat === 'email' ? 'email' : 'text'}
              maxLength={20_000}
              value={activeValueDraft?.value ?? (typeof control.value === 'string' ? control.value : '')}
              onChange={(event) => updateValueInput(event.target.value)}
            />
          )}
          {control.type === 'number' && (
            <input
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              aria-invalid={Boolean(activeValueDraftError)}
              type="text"
              inputMode="decimal"
              min={control.format?.min}
              max={control.format?.max}
              step={control.format?.step ?? 'any'}
              value={
                activeValueDraft?.value ?? (typeof control.value === 'number' ? String(control.value) : '')
              }
              onChange={(event) => updateValueInput(event.target.value)}
            />
          )}
          {control.type === 'slider' && (
            <input
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              type="range"
              min={control.format?.min ?? 0}
              max={control.format?.max ?? 100}
              step={control.format?.step ?? 'any'}
              value={typeof control.value === 'number' ? control.value : (control.format?.min ?? 0)}
              onChange={(event) => setValue(Number(event.target.value))}
            />
          )}
          {control.type === 'checkbox' && (
            <input
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              type="checkbox"
              checked={control.value === true}
              onChange={(event) => setValue(event.target.checked)}
            />
          )}
          {control.type === 'date' && (
            <input
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              aria-invalid={Boolean(activeValueDraftError)}
              type="date"
              value={activeValueDraft?.value ?? (typeof control.value === 'string' ? control.value : '')}
              onChange={(event) => updateValueInput(event.target.value)}
            />
          )}
          {editor.isEditable && controlsEditable && (
            <>
              <button
                type="button"
                className="named-control-action"
                aria-label={t('controls.configure')}
                onClick={() => startEdit()}
              >
                ⚙
              </button>
              <button
                type="button"
                className="named-control-action named-control-history"
                onClick={() => setValue(null)}
              >
                {t('controls.clear')}
              </button>
              <button
                type="button"
                className="named-control-action named-control-history"
                onClick={resetValue}
              >
                {t('controls.reset')}
              </button>
            </>
          )}
          {activeValueDraftError && (
            <span className="named-control-error" role="status">
              {activeValueDraftError}
            </span>
          )}
        </span>
      )}
    </NodeViewWrapper>
  );
}
