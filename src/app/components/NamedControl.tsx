import { useCallback, useEffect, useRef, useState } from 'react';
import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import { COLORS, displayTitle } from '../../core/model';
import type {
  NamedControlDef,
  NamedControlType,
  NamedControlValue,
  PageId,
  PageMeta,
  SelectOption,
  WorkspaceState,
} from '../../core/model';
import {
  namedControlConfigurationError,
  namedControlValueError,
  namedControlValueErrorInState,
} from '../../core/controls';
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
import { childrenOf, isEffectivelyTrashed } from '../../core/tree';
import { databaseRowLabel } from '../../core/database';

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
    control.relation ?? null,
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
    case 'select':
      return t('controls.selectName');
    case 'multiSelect':
      return t('controls.multiSelectName');
    case 'relation':
      return t('controls.relationName');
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
    case 'select':
    case 'relation':
      return null;
    case 'multiSelect':
      return [];
  }
}

function selectedIds(value: NamedControlValue): string[] | null {
  if (value === null) return null;
  if (Array.isArray(value)) return [...value];
  return typeof value === 'string' ? [value] : [];
}

function relationRows(state: WorkspaceState, databaseId: PageId | null | undefined) {
  const database = databaseId ? state.pages[databaseId] : undefined;
  if (!database || database.kind !== 'database' || !database.database || isEffectivelyTrashed(state.pages, database.id))
    return [];
  const rows = childrenOf(state.pages, database.id)
    .filter((row) => !isEffectivelyTrashed(state.pages, row.id))
    .map((row) => ({ id: row.id, name: databaseRowLabel(state, row) }));
  const nameCounts = new Map<string, number>();
  for (const row of rows) nameCounts.set(row.name, (nameCounts.get(row.name) ?? 0) + 1);
  return rows.map((row) => ({
    ...row,
    name: nameCounts.get(row.name)! > 1 ? `${row.name} · ${row.id}` : row.name,
  }));
}

function optionIdsUsedBy(values: Array<NamedControlValue | undefined>): Set<string> {
  const ids = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string') ids.add(value);
    else if (Array.isArray(value)) for (const id of value) ids.add(id);
  }
  return ids;
}

function resolveRemovedOptionValue(
  value: NamedControlValue,
  type: NamedControlType,
  options: SelectOption[],
  resolution: string,
): { value: NamedControlValue; missingIds: string[] } {
  if (type !== 'select' && type !== 'multiSelect') return { value, missingIds: [] };
  const availableIds = new Set(options.map((option) => option.id));
  const missingIds = [...optionIdsUsedBy([value])].filter((id) => !availableIds.has(id));
  if (missingIds.length === 0) return { value, missingIds };
  if (resolution === '$clear') return { value: null, missingIds: [] };
  if (!availableIds.has(resolution)) return { value, missingIds };
  if (type === 'select') return { value: resolution, missingIds: [] };
  if (!Array.isArray(value)) return { value, missingIds };
  const seen = new Set<string>();
  const remapped = value
    .map((id) => (missingIds.includes(id) ? resolution : id))
    .filter((id) => !seen.has(id) && Boolean(seen.add(id)));
  return { value: remapped, missingIds: [] };
}

function parseNumberDraft(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function controlValueDraftError(control: NamedControlDef, raw: string): string | null {
  if (control.type === 'select' || control.type === 'multiSelect' || control.type === 'relation')
    return t('controls.invalidValue');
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
  const [defaultSelectedIdsDraft, setDefaultSelectedIdsDraft] = useState<string[] | null>(null);
  const [defaultCheckedDraft, setDefaultCheckedDraft] = useState(false);
  const [defaultChanged, setDefaultChanged] = useState(false);
  const [optionsDraft, setOptionsDraft] = useState<SelectOption[]>([]);
  const [optionResolutions, setOptionResolutions] = useState({ current: '', defaultValue: '' });
  const [relationDraft, setRelationDraft] = useState<NamedControlDef['relation'] | null>(null);
  const [typeDraft, setTypeDraft] = useState<NamedControlType>('text');
  const [formatDraft, setFormatDraft] = useState<'plain' | 'email'>('plain');
  const [formatChanged, setFormatChanged] = useState(false);
  const [numericFormatDraft, setNumericFormatDraft] = useState({ min: '', max: '', step: '' });
  const [numericFormatChanged, setNumericFormatChanged] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [valueActionError, setValueActionError] = useState<string | null>(null);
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
      const initialDefault =
        liveControl?.defaultValue ?? (liveControl ? null : initialDefaultValue(nextType));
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
      setValueActionError(null);
      setOptionResolutions({ current: '', defaultValue: '' });
      setTypeDraft(nextType);
      setNameDraft(liveControl?.name ?? String(node.attrs.label || typeDefaultName(nextType)));
      setDefaultDraft(typeof initialDefault === 'string' || typeof initialDefault === 'number' ? String(initialDefault) : '');
      setDefaultSelectedIdsDraft(selectedIds(initialDefault));
      setDefaultCheckedDraft(
        initialDefault === true,
      );
      setDefaultChanged(false);
      setOptionsDraft((liveControl?.options ?? []).map((option) => ({ ...option })));
      setRelationDraft(
        liveControl?.type === 'relation'
          ? { ...liveControl.relation! }
          : nextType === 'relation'
            ? { targetDatabaseId: null, multiple: false }
            : null,
      );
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
      setDefaultSelectedIdsDraft,
      setEditing,
      setFormatChanged,
      setFormatDraft,
      setNameDraft,
      setOptionsDraft,
      setRelationDraft,
      setNumericFormatChanged,
      setNumericFormatDraft,
      setSaveError,
      setValueActionError,
      setOptionResolutions,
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
      namedControlValueErrorInState(context.sourceControl, value, context.session.getState()) ||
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
    setValueActionError(null);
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
    if (namedControlValueErrorInState(liveControl, liveControl.defaultValue, writable.state)) {
      setValueActionError(t('controls.resetUnavailable'));
      return;
    }
    setValueActionError(null);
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
    } else if (type === 'multiSelect' || (type === 'relation' && relationDraft?.multiple)) {
      draftedDefaultValue = defaultSelectedIdsDraft === null ? null : [...defaultSelectedIdsDraft];
    } else if (type === 'select' || type === 'relation') {
      draftedDefaultValue =
        type === 'relation' && (defaultSelectedIdsDraft?.length ?? 0) > 1
          ? [...defaultSelectedIdsDraft!]
          : type === 'relation' && defaultSelectedIdsDraft?.length === 1
            ? defaultSelectedIdsDraft[0]!
            : defaultDraft === ''
              ? null
              : defaultDraft;
    } else draftedDefaultValue = defaultDraft;
    const requestedDefaultValue = defaultChanged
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
    let defaultValue = requestedDefaultValue;
    let value = before ? before.value : defaultValue;
    const options =
      type === 'select' || type === 'multiSelect'
        ? optionsDraft.map((option) => ({ ...option }))
        : before?.options;
    if (type === 'select' || type === 'multiSelect') {
      const currentResolution = resolveRemovedOptionValue(value, type, options ?? [], optionResolutions.current);
      const defaultResolution = resolveRemovedOptionValue(
        defaultValue,
        type,
        options ?? [],
        optionResolutions.defaultValue,
      );
      const unresolvedId = currentResolution.missingIds[0] ?? defaultResolution.missingIds[0];
      if (unresolvedId) {
        const unresolvedName = before?.options?.find((option) => option.id === unresolvedId)?.name ?? unresolvedId;
        setSaveError(t('controls.optionResolutionRequired', { name: unresolvedName }));
        return;
      }
      value = currentResolution.value;
      defaultValue = defaultResolution.value;
    }
    const relation =
      type === 'relation'
        ? relationDraft ?? { targetDatabaseId: null, multiple: false }
        : undefined;
    const next: NamedControlDef = {
      id: controlId || newId(),
      name,
      type,
      ...(options !== undefined ? { options } : {}),
      ...(relation !== undefined ? { relation } : {}),
      ...(textFormat !== undefined && (textFormat !== 'plain' || before?.textFormat) ? { textFormat } : {}),
      ...(numericFormat !== undefined ? { format: numericFormat } : {}),
      value,
      defaultValue,
    };
    const configurationError = namedControlConfigurationError(next);
    if (configurationError) {
      setSaveError(
        type === 'select' || type === 'multiSelect'
          ? t('controls.invalidOptions')
          : t('controls.invalidValue'),
      );
      return;
    }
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
    if (type === 'relation') {
      const targetId = next.relation?.targetDatabaseId ?? null;
      const target = targetId ? writable.state.pages[targetId] : undefined;
      const targetAvailable = Boolean(
        target &&
        target.kind === 'database' &&
        target.database &&
        !isEffectivelyTrashed(writable.state.pages, target.id),
      );
      const sameTarget = before?.type === 'relation' && before.relation?.targetDatabaseId === targetId;
      if (!targetId) {
        setSaveError(t('controls.chooseTable'));
        return;
      }
      if (!targetAvailable && !sameTarget) {
        setSaveError(t('controls.relationUnavailable'));
        return;
      }
      if (!sameTarget) {
        const currentRelationError = namedControlValueErrorInState(next, next.value, writable.state);
        if (currentRelationError) {
          setSaveError(t('controls.relationValuesMustBelong'));
          return;
        }
      }
      if (defaultChanged || !before || !sameTarget) {
        const defaultRelationError = namedControlValueErrorInState(next, next.defaultValue, writable.state);
        if (defaultRelationError) {
          setSaveError(t('controls.relationValuesMustBelong'));
          return;
        }
      }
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
      includeValue: true,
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

  const relationTables = Object.values(state.pages)
    .filter(
      (candidate) =>
        candidate.kind === 'database' &&
        candidate.database &&
        !isEffectivelyTrashed(state.pages, candidate.id),
    )
    .sort((first, second) => displayTitle(first).localeCompare(displayTitle(second)));
  const relationTableTitleCounts = new Map<string, number>();
  for (const table of relationTables) {
    const title = displayTitle(table).toLocaleLowerCase();
    relationTableTitleCounts.set(title, (relationTableTitleCounts.get(title) ?? 0) + 1);
  }
  const relationTableLabel = (table: PageMeta) => {
    const title = displayTitle(table);
    return relationTableTitleCounts.get(title.toLocaleLowerCase())! > 1
      ? `${title} · ${table.id}`
      : title;
  };
  const defaultRelationRows = relationRows(state, relationDraft?.targetDatabaseId);
  const currentRelationRows = relationRows(state, control?.relation?.targetDatabaseId);
  const defaultRelationIds = defaultSelectedIdsDraft ?? [];
  const currentRelationIds = control ? (selectedIds(control.value) ?? []) : [];
  const defaultOptionValue: NamedControlValue = typeDraft === 'select'
    ? defaultDraft === '' ? null : defaultDraft
    : typeDraft === 'multiSelect'
      ? defaultSelectedIdsDraft
      : null;
  const currentOptionMissingIds = (typeDraft === 'select' || typeDraft === 'multiSelect') && control
    ? [...optionIdsUsedBy([control.value])].filter((id) => !optionsDraft.some((option) => option.id === id))
    : [];
  const defaultOptionMissingIds = (typeDraft === 'select' || typeDraft === 'multiSelect')
    ? [...optionIdsUsedBy([defaultOptionValue])].filter((id) => !optionsDraft.some((option) => option.id === id))
    : [];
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
      ) : typeDraft === 'select' ? (
        <label>
          {t('controls.defaultValue')}
          <select
            value={defaultDraft}
            onChange={(event) => {
              setDefaultDraft(event.target.value);
              setDefaultChanged(true);
            }}
          >
            <option value="">{t('controls.blank')}</option>
            {optionsDraft.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>
        </label>
      ) : typeDraft === 'multiSelect' ? (
        <fieldset className="named-control-choice-list">
          <legend>{t('controls.defaultValue')}</legend>
          {optionsDraft.map((option) => (
            <label key={option.id}>
              <input
                type="checkbox"
                checked={defaultSelectedIdsDraft?.includes(option.id) ?? false}
                onChange={(event) => {
                  setDefaultSelectedIdsDraft((current) => {
                    const ids = current === null ? [] : [...current];
                    return event.target.checked
                      ? [...ids, option.id]
                      : ids.filter((id) => id !== option.id);
                  });
                  setDefaultChanged(true);
                }}
              />
              <span className={`chip color-${option.color}`}>{option.name}</span>
            </label>
          ))}
          {defaultSelectedIdsDraft?.filter((id) => !optionsDraft.some((option) => option.id === id)).map((id) => (
            <label key={id}>
              <input
                type="checkbox"
                checked
                onChange={() => {
                  setDefaultSelectedIdsDraft((current) => current?.filter((item) => item !== id) ?? []);
                  setDefaultChanged(true);
                }}
              />
              {t('controls.unavailableOption', { id })}
            </label>
          ))}
        </fieldset>
      ) : typeDraft === 'relation' ? (
        <>
          <label>
            {t('controls.relationTable')}
            <select
              aria-label={t('controls.relationTable')}
              value={relationDraft?.targetDatabaseId ?? ''}
              onChange={(event) =>
                setRelationDraft((current) => ({
                  targetDatabaseId: event.target.value || null,
                  multiple: current?.multiple ?? false,
                }))
              }
            >
              <option value="">{t('controls.chooseTable')}</option>
              {relationDraft?.targetDatabaseId && !relationTables.some((table) => table.id === relationDraft.targetDatabaseId) && (
                <option value={relationDraft.targetDatabaseId}>
                  {t('controls.unavailableTable', { id: relationDraft.targetDatabaseId })}
                </option>
              )}
              {relationTables.map((table) => (
                <option key={table.id} value={table.id}>
                  {relationTableLabel(table)}
                </option>
              ))}
            </select>
          </label>
          <label className="named-control-default-check">
            <input
              type="checkbox"
              checked={relationDraft?.multiple ?? false}
              onChange={(event) =>
                setRelationDraft((current) => ({
                  targetDatabaseId: current?.targetDatabaseId ?? null,
                  multiple: event.target.checked,
                }))
              }
            />
            {t('controls.relationMultiple')}
          </label>
          {relationDraft?.multiple ? (
            <fieldset className="named-control-choice-list">
              <legend>{t('controls.defaultValue')}</legend>
              {defaultRelationRows.map((row) => (
                <label key={row.id}>
                  <input
                    type="checkbox"
                    checked={defaultRelationIds.includes(row.id)}
                    onChange={(event) => {
                      setDefaultSelectedIdsDraft((current) => {
                        const ids = current === null ? [] : [...current];
                        return event.target.checked
                          ? [...ids, row.id]
                          : ids.filter((id) => id !== row.id);
                      });
                      setDefaultChanged(true);
                    }}
                  />
                  {row.name}
                </label>
              ))}
              {defaultRelationIds.filter((id) => !defaultRelationRows.some((row) => row.id === id)).map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => {
                      setDefaultSelectedIdsDraft((current) => current?.filter((item) => item !== id) ?? []);
                      setDefaultChanged(true);
                    }}
                  />
                  {t('controls.unavailableRecord', { id })}
                </label>
              ))}
            </fieldset>
          ) : (
            <label>
              {t('controls.defaultValue')}
              <select
                value={defaultSelectedIdsDraft?.length === 1 ? defaultSelectedIdsDraft[0] : defaultDraft}
                onChange={(event) => {
                  setDefaultDraft(event.target.value);
                  setDefaultSelectedIdsDraft(event.target.value ? [event.target.value] : []);
                  setDefaultChanged(true);
                }}
              >
                <option value="">{t('controls.blank')}</option>
                {defaultSelectedIdsDraft?.filter((id) => !defaultRelationRows.some((row) => row.id === id)).map((id) => (
                  <option key={id} value={id}>
                    {t('controls.unavailableRecord', { id })}
                  </option>
                ))}
                {defaultRelationRows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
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
      {(typeDraft === 'select' || typeDraft === 'multiSelect') && (
        <fieldset className="named-control-option-editor">
          <legend>{t('controls.options')}</legend>
          {optionsDraft.map((option, index) => (
            <div className="named-control-option-row" key={option.id}>
              <label>
                {t('controls.optionName')}
                <input
                  maxLength={100}
                  value={option.name}
                  onChange={(event) =>
                    setOptionsDraft((current) =>
                      current.map((candidate, at) =>
                        at === index ? { ...candidate, name: event.target.value } : candidate,
                      ),
                    )
                  }
                />
              </label>
              <label>
                {t('controls.optionColor')}
                <select
                  value={option.color}
                  onChange={(event) =>
                    setOptionsDraft((current) =>
                      current.map((candidate, at) =>
                        at === index
                          ? { ...candidate, color: event.target.value as SelectOption['color'] }
                          : candidate,
                      ),
                    )
                  }
                >
                  {COLORS.map((color) => (
                    <option key={color} value={color}>
                      {color}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                aria-label={t('controls.removeOption', { name: option.name || option.id })}
                onClick={() => {
                  setOptionsDraft((current) => current.filter((candidate) => candidate.id !== option.id));
                  setOptionResolutions({ current: '', defaultValue: '' });
                  setSaveError(null);
                }}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setOptionsDraft((current) => [...current, { id: newId(), name: '', color: 'gray' }])}
          >
            {t('controls.addOption')}
          </button>
        </fieldset>
      )}
      {currentOptionMissingIds.length > 0 && (
        <label className="named-control-option-resolution">
          {t('controls.currentValue')}
          <select
            aria-label={t('controls.currentValue')}
            value={optionResolutions.current}
            onChange={(event) => {
              setOptionResolutions((current) => ({ ...current, current: event.target.value }));
              setSaveError(null);
            }}
          >
            <option value="">{t('controls.chooseResolution')}</option>
            <option value="$clear">{t('controls.clear')}</option>
            {optionsDraft.map((option) => (
              <option key={option.id} value={option.id}>
                {t('controls.remapTo', { name: option.name })}
              </option>
            ))}
          </select>
        </label>
      )}
      {defaultOptionMissingIds.length > 0 && (
        <label className="named-control-option-resolution">
          {t('controls.defaultValue')}
          <select
            aria-label={t('controls.defaultValue')}
            value={optionResolutions.defaultValue}
            onChange={(event) => {
              setOptionResolutions((current) => ({ ...current, defaultValue: event.target.value }));
              setSaveError(null);
            }}
          >
            <option value="">{t('controls.chooseResolution')}</option>
            <option value="$clear">{t('controls.clear')}</option>
            {optionsDraft.map((option) => (
              <option key={option.id} value={option.id}>
                {t('controls.remapTo', { name: option.name })}
              </option>
            ))}
          </select>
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
          {control.type === 'select' && (
            <select
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              value={typeof control.value === 'string' ? control.value : ''}
              onChange={(event) => setValue(event.target.value || null)}
            >
              <option value="">{t('controls.blank')}</option>
              {typeof control.value === 'string' &&
                !control.options?.some((option) => option.id === control.value) && (
                  <option value={control.value}>{t('controls.unavailableOption', { id: control.value })}</option>
                )}
              {(control.options ?? []).map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          )}
          {control.type === 'multiSelect' && (
            <span className="named-control-current-choices" role="group" aria-label={control.name}>
              {(control.options ?? []).map((option) => (
                <label key={option.id}>
                  <input
                    className="named-control-value"
                    type="checkbox"
                    disabled={!editor.isEditable || !controlsEditable}
                    checked={currentRelationIds.includes(option.id)}
                    onChange={(event) =>
                      setValue(
                        event.target.checked
                          ? [...currentRelationIds, option.id]
                          : currentRelationIds.filter((id) => id !== option.id),
                      )
                    }
                  />
                  <span className={`chip color-${option.color}`}>{option.name}</span>
                </label>
              ))}
              {currentRelationIds
                .filter((id) => !control.options?.some((option) => option.id === id))
                .map((id) => (
                  <label key={id}>
                    <input
                      className="named-control-value"
                      type="checkbox"
                      disabled={!editor.isEditable || !controlsEditable}
                      checked
                      onChange={() => setValue(currentRelationIds.filter((item) => item !== id))}
                    />
                    {t('controls.unavailableOption', { id })}
                  </label>
                ))}
            </span>
          )}
          {control.type === 'relation' && (control.relation?.multiple ?? false) && (
            <span className="named-control-current-choices" role="group" aria-label={control.name}>
              {currentRelationRows.map((row) => (
                <label key={row.id}>
                  <input
                    className="named-control-value"
                    type="checkbox"
                    disabled={!editor.isEditable || !controlsEditable}
                    checked={currentRelationIds.includes(row.id)}
                    onChange={(event) =>
                      setValue(
                        event.target.checked
                          ? [...currentRelationIds, row.id]
                          : currentRelationIds.filter((id) => id !== row.id),
                      )
                    }
                  />
                  {row.name}
                </label>
              ))}
              {currentRelationIds
                .filter((id) => !currentRelationRows.some((row) => row.id === id))
                .map((id) => (
                  <label key={id}>
                    <input
                      className="named-control-value"
                      type="checkbox"
                      disabled={!editor.isEditable || !controlsEditable}
                      checked
                      onChange={() => setValue(currentRelationIds.filter((item) => item !== id))}
                    />
                    {t('controls.unavailableRecord', { id })}
                  </label>
                ))}
            </span>
          )}
          {control.type === 'relation' && !(control.relation?.multiple ?? false) && (
            <select
              className="named-control-value"
              disabled={!editor.isEditable || !controlsEditable}
              aria-label={control.name}
              value={currentRelationIds.length === 1 ? currentRelationIds[0] : ''}
              onChange={(event) => setValue(event.target.value || null)}
            >
              <option value="">{t('controls.blank')}</option>
              {currentRelationIds
                .filter((id) => !currentRelationRows.some((row) => row.id === id))
                .map((id) => (
                  <option key={id} value={id}>
                    {t('controls.unavailableRecord', { id })}
                  </option>
                ))}
              {currentRelationRows.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </select>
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
          {valueActionError && (
            <span className="named-control-error" role="status">
              {valueActionError}
            </span>
          )}
        </span>
      )}
    </NodeViewWrapper>
  );
}
