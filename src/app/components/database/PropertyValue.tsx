import { DateField } from '../MonthPicker';
import { contactHref, formatContactStoredValue, parseContactValue } from '../../../core/contacts';
import type { ContactPropType } from '../../../core/contacts';
import { databaseRowLabel, rowsOf, titleLabelMatchesProperty } from '../../../core/database';
import { Check, ExternalLink, FileText, Image as ImageIcon, Mail, Paperclip, Pencil, Phone, Plus, Upload, X } from 'lucide-react';
import type { CompositionEvent as ReactCompositionEvent } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CELL_EDIT_START_EVENT,
  isImeComposingEvent,
  numberEditStartKey,
  parseDecimalNumberInput,
} from '../../dados/cellEditing';
import { formatFormulaResultValue, formatValue, formulaResult } from '../../../core/database';
import {
  formatCivilDate,
  formatDateTimeForInput,
  formatDuration,
  formatTimestampDisplay,
  isTimeZoneEligiblePropType,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from '../../../core/dateTimeDuration';
import { displayTitle, DURATION_UNITS, isCalculatedProperty } from '../../../core/model';
import {
  formatFormulaPropNumber,
  formatPropNumber,
  progressBarMetrics,
  scaleMetrics,
  validateNumericConstraint,
  type NumericConstraintError,
} from '../../../core/numberFormatting';
import { findPagesByTitle, resolveLinkTarget } from '../../../core/search';
import { resolveRelationTargetRow } from '../../../core/relations';
import { summarizeRichCell } from '../../../core/richCell';
import { isVaultImageFile, validateVaultFilePath, vaultFileLabel } from '../../../core/vaultFiles';
import { openPage } from '../../router';
import { fileUrl, openVaultFile, resolveVaultFileInfo, storeFiles, type VaultFileResolution } from '../../platform/attachments';
import { pickFiles } from '../../platform/files';
import {
  getSession,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  propertyChangeCount,
  stepProperties,
  useWorkspace,
} from '../../workspace';
import type { WorkspaceHistoryContext } from '../../workspace';
import { PageIcon } from '../Sidebar';
import { reservedPropertyName } from '../../../core/vault/pageFile';
import { newId } from '../../platform/files';
import { dateLocale, t } from '../../i18n';
import { toast } from '../../ui';
import type {
  DatabaseDef,
  DurationUnit,
  FileMeta,
  PageId,
  PageMeta,
  PropDef,
  PropType,
  PropValue,
  RelationLimit,
  SelectOption,
} from '../../../core/model';
import { openExternal } from '../../platform/desktop';
import { Popover } from '../Popover';
import { Select } from '../Select';
import { createRelationProperty, ensureOption, setValue, updateDatabase } from './data';
import { currencyCatalog, propertyTypeOptions, timeZoneCatalog } from './formatCatalogs';
import { PropertyIconPicker } from './PropertyIconPicker';
import { openRichCellModal, richCellLabelsFromI18n } from './richCellModal';

export function Chip({ option }: { option: Pick<SelectOption, 'name' | 'color'> }) {
  return <span className={`chip color-${option.color}`}>{option.name}</span>;
}

export function localizedNumericError(propName: string, error: NumericConstraintError): string {
  switch (error.kind) {
    case 'min':
      return t('database.numberBelowMin', { name: propName, min: error.limit });
    case 'max':
      return t('database.numberAboveMax', { name: propName, max: error.limit });
    case 'step':
      return t('database.numberInvalidStep', { name: propName, step: error.step });
    default:
      return t('database.invalidNumberValue', { name: propName });
  }
}

// a value shown on a card or in a list, never editable
// a number shown as how far along it is, out of the property's [min, max] range
export function ProgressBar({
  value,
  min,
  max,
  prop,
}: {
  value: number;
  min?: number | undefined;
  max?: number | undefined;
  prop?: PropDef;
}) {
  const locale = dateLocale();
  const metrics = progressBarMetrics(value, min ?? prop?.min, max ?? prop?.max);
  const labelFormat = prop ? { ...prop, display: undefined } : undefined;
  const formattedValue = formatPropNumber(value, labelFormat, locale);
  const formattedMin = formatPropNumber(metrics.min, labelFormat, locale);
  const formattedMax = formatPropNumber(metrics.max, labelFormat, locale);
  const range =
    metrics.min === 0 ? `${formattedValue} / ${formattedMax}` : `${formattedValue} (${formattedMin}–${formattedMax})`;
  return (
    <span
      className="prop-progress"
      title={range}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={metrics.percent}
      aria-valuetext={`${metrics.percent}% (${range})`}
      aria-label={prop?.name ?? range}
    >
      <span className="prop-progress-track">
        <span className="prop-progress-fill" style={{ width: `${metrics.fraction * 100}%` }} />
      </span>
      <span className="prop-progress-label">{metrics.percent}%</span>
    </span>
  );
}

export function ScaleDisplay({ value, prop }: { value: number; prop: PropDef }) {
  const locale = dateLocale();
  const metrics = scaleMetrics(value, prop.min, prop.max);
  const labelFormat = { ...prop, display: undefined };
  const formattedValue = formatPropNumber(value, labelFormat, locale);
  const formattedMax = formatPropNumber(metrics.max, labelFormat, locale);
  const summary = `${formattedValue} / ${formattedMax}`;
  return (
    <span
      className="prop-scale"
      data-display="scale"
      role="meter"
      aria-valuemin={metrics.min}
      aria-valuemax={metrics.max}
      aria-valuenow={value}
      aria-label={`${prop.name}: ${summary}`}
      title={summary}
    >
      {metrics.useStars ? (
        <span className="prop-scale-stars" aria-hidden="true">
          {'★'.repeat(metrics.filledStars)}
          <span className="prop-scale-stars-empty">{'☆'.repeat(metrics.starCount - metrics.filledStars)}</span>
        </span>
      ) : (
        <span className="prop-scale-track" aria-hidden="true">
          <span className="prop-scale-fill" style={{ width: `${metrics.fraction * 100}%` }} />
        </span>
      )}
      <span className="prop-scale-value">{summary}</span>
    </span>
  );
}

export function PropertyDisplay({ prop, value }: { prop: PropDef; value: PropValue }) {
  if (value === null || value === undefined || value === '' || value === false) return null;
  if ((prop.type === 'number' || prop.type === 'formula') && typeof value === 'number') {
    if (prop.display === 'bar') return <ProgressBar value={value} prop={prop} />;
    if (prop.display === 'scale') return <ScaleDisplay value={value} prop={prop} />;
    if (
      prop.type === 'number' ||
      prop.display ||
      prop.currency ||
      prop.precision !== undefined ||
      prop.locale ||
      prop.negativeStyle
    ) {
      return (
        <span className="prop-text" data-value-kind="number">
          {formatPropNumber(value, prop, dateLocale())}
        </span>
      );
    }
  }
  switch (prop.type) {
    case 'select': {
      const option = prop.options.find((candidate) => candidate.id === value);
      return option ? <Chip option={option} /> : null;
    }
    case 'multiSelect':
      return (
        <>
          {(Array.isArray(value) ? value : []).map((id) => {
            const option = prop.options.find((candidate) => candidate.id === id);
            return option ? <Chip key={id} option={option} /> : null;
          })}
        </>
      );
    case 'checkbox':
      return (
        <span className="prop-check">
          <Check size={12} /> {prop.name}
        </span>
      );
    case 'date':
      return <span className="prop-text">{formatDay(String(value), prop.timezone)}</span>;
    case 'datetime':
      return (
        <span className="prop-text" data-value-kind="datetime">
          {formatTimestampDisplay(String(value), dateLocale(), prop.timezone)}
        </span>
      );
    case 'duration':
      return (
        <span className="prop-text" data-value-kind="duration">
          {typeof value === 'number' ? formatDuration(value, prop.durationUnit) : String(value)}
        </span>
      );
    case 'createdTime':
    case 'updatedTime':
      return typeof value === 'number' && Number.isFinite(value) ? (
        <span className="prop-text" data-value-kind={prop.type}>
          {formatTimestampDisplay(value, dateLocale(), prop.timezone)}
        </span>
      ) : null;
    case 'url':
    case 'email':
    case 'phone': {
      const raw = String(value);
      const parsed = parseContactValue(prop.type, raw);
      const href = contactHref(prop.type, raw);
      const text = parsed.label ?? parsed.target;
      if (!href) return <span className="prop-text">{text}</span>;
      return (
        <a
          className="prop-link"
          href={href}
          title={parsed.target}
          aria-label={`${prop.name}: ${text}`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openExternal(href);
          }}
        >
          {text}
        </a>
      );
    }
    case 'relation':
      return (
        <RelationChips
          targets={Array.isArray(value) ? value : [String(value)]}
          targetDatabaseId={prop.relation}
        />
      );
    case 'file':
    case 'image':
      return typeof value === 'string' && value.trim() ? (
        <VaultFileChip prop={prop} value={value} interactiveInCard />
      ) : null;
    case 'richText':
      return typeof value === 'string' && value.trim() ? <RichTextSummaryDisplay value={value} /> : null;
    default:
      return <span className="prop-text">{formatValue(prop, value)}</span>;
  }
}

// related pages as small links, a name that no longer matches a page is shown faded
export function RelationChips({
  targets,
  targetDatabaseId,
  targetsById = false,
}: {
  targets: string[];
  targetDatabaseId?: string;
  targetsById?: boolean;
}) {
  const state = useWorkspace();
  return (
    <>
      {targets.map((target) => {
        const page = targetDatabaseId
          ? targetsById
            ? (() => {
                const candidate = state.pages[target];
                return candidate?.parentId === targetDatabaseId ? candidate : undefined;
              })()
            : resolveRelationTargetRow(state, targetDatabaseId, target)
          : (() => {
              const id = resolveLinkTarget(state, target);
              return id ? state.pages[id] : undefined;
            })();
        const label = page ? databaseRowLabel(state, page) : target;
        return (
          <span
            key={target}
            role="link"
            tabIndex={0}
            className={`relation-chip${page ? '' : ' is-missing'}`}
            data-page-id={page?.id}
            title={
              page
                ? t('database.openTitle', { title: label })
                : t('database.doesNotExist', { target })
            }
            onClick={(event) => {
              if (!page) return;
              event.stopPropagation();
              openPage(page.id);
            }}
            onKeyDown={(event) => event.key === 'Enter' && page && openPage(page.id)}
          >
            {page && <PageIcon page={page} />}
            {label}
          </span>
        );
      })}
    </>
  );
}

export function formatDay(key: string, _timezone?: string): string {
  return formatCivilDate(key, dateLocale());
}

// the editor for one value of one row, used in table cells and on row pages
export function PropertyInput({
  dbId,
  prop,
  row,
  editable,
  expanded = false,
}: {
  dbId: PageId;
  prop: PropDef;
  row: PageMeta;
  editable: boolean;
  expanded?: boolean;
}) {
  const value = row.properties[prop.id] ?? null;
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  const label = t('properties.valueOf', { key: prop.name, title: displayTitle(row) });

  if (isCalculatedProperty(prop)) return <FormulaCell dbId={dbId} prop={prop} row={row} />;

  switch (prop.type) {
    case 'formula':
      return <FormulaCell dbId={dbId} prop={prop} row={row} />;
    case 'relation': {
      const targets = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
      return (
        <>
          <button
            type="button"
            className="prop-select"
            aria-label={label}
            disabled={!editable}
            onClick={(event) => setPicker(event.currentTarget)}
          >
            {targets.length === 0 && editable && <span className="prop-empty">{t('database.empty')}</span>}
            <RelationChips targets={targets} targetDatabaseId={prop.relation} />
          </button>
          {picker && (
            <RelationPicker
              row={row}
              prop={prop}
              targets={targets}
              anchor={picker}
              onClose={() => setPicker(null)}
            />
          )}
        </>
      );
    }
    case 'checkbox':
      return (
        <CheckboxCell
          rowId={row.id}
          prop={prop}
          value={typeof value === 'boolean' ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'number':
      return (
        <NumberCell
          dbId={dbId}
          rowId={row.id}
          prop={prop}
          value={typeof value === 'number' ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'createdTime':
      return (
        <span className="prop-text" data-value-kind="createdTime" aria-label={label}>
          {formatTimestampDisplay(row.createdAt, dateLocale(), prop.timezone)}
        </span>
      );
    case 'updatedTime':
      return (
        <span className="prop-text" data-value-kind="updatedTime" aria-label={label}>
          {formatTimestampDisplay(row.updatedAt, dateLocale(), prop.timezone)}
        </span>
      );
    case 'date':
      return (
        <DateField
          label={label}
          value={typeof value === 'string' ? value : null}
          disabled={!editable}
          onChange={(next) => setValue(row.id, prop.id, next)}
        />
      );
    case 'datetime':
      return (
        <DateTimeCell
          rowId={row.id}
          prop={prop}
          value={typeof value === 'string' ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'duration':
      return (
        <DurationCell
          rowId={row.id}
          prop={prop}
          value={typeof value === 'number' ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'url':
    case 'email':
    case 'phone':
      return (
        <ContactCell
          dbId={dbId}
          row={row}
          prop={prop as PropDef & { type: ContactPropType }}
          value={typeof value === 'string' ? value : ''}
          label={label}
          editable={editable}
        />
      );
    case 'file':
    case 'image':
      return (
        <VaultFileCell
          row={row}
          prop={prop}
          value={typeof value === 'string' && value.trim() ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'richText':
      return (
        <RichTextCell
          row={row}
          prop={prop}
          value={typeof value === 'string' && value.trim() ? value : null}
          label={label}
          editable={editable}
        />
      );
    case 'select':
    case 'multiSelect': {
      const ids = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
      return (
        <>
          <button
            type="button"
            className="prop-select"
            aria-label={label}
            disabled={!editable}
            onClick={(event) => setPicker(event.currentTarget)}
          >
            {ids.length === 0 && editable && <span className="prop-empty">{t('database.empty')}</span>}
            {ids.map((id) => {
              const option = prop.options.find((candidate) => candidate.id === id);
              return option ? <Chip key={id} option={option} /> : null;
            })}
          </button>
          {picker && (
            <OptionPicker
              dbId={dbId}
              prop={prop}
              selected={ids}
              anchor={picker}
              onClose={() => setPicker(null)}
              row={row}
            />
          )}
        </>
      );
    }
    default: {
      const text = typeof value === 'string' ? value : value === null ? '' : String(value);
      if (prop.type === 'text' && (prop.wrap || expanded))
        return (
          <WrappedText
            label={label}
            value={text}
            editable={editable}
            onCommit={(next) => setValue(row.id, prop.id, next || null)}
          />
        );
      return (
        <DraftInput
          type="text"
          label={label}
          value={text}
          editable={editable}
          historyContext={{ kind: 'database', databaseId: dbId }}
          onCommit={(next) => setValue(row.id, prop.id, next || null)}
        />
      );
    }
  }
}

function useCellButtonFocus(editing: boolean) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(false);
  useLayoutEffect(() => {
    if (!editing && returnFocusRef.current) {
      returnFocusRef.current = false;
      buttonRef.current?.focus({ preventScroll: true });
    }
  }, [editing]);
  const requestFocusReturn = () => {
    returnFocusRef.current = true;
  };
  const cancelFocusReturn = () => {
    returnFocusRef.current = false;
  };
  return { buttonRef, requestFocusReturn, cancelFocusReturn };
}

function useImeComposition(onSync?: (value: string) => void) {
  const composingRef = useRef(false);
  return {
    isComposing: () => composingRef.current,
    compositionHandlers: {
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionUpdate: () => {
        composingRef.current = true;
      },
      onCompositionEnd: (event: ReactCompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        composingRef.current = false;
        onSync?.(event.currentTarget.value);
      },
    },
  };
}

function NumberCell({
  dbId,
  rowId,
  prop,
  value,
  label,
  editable,
}: {
  dbId: PageId;
  rowId: PageId;
  prop: PropDef;
  value: number | null;
  label: string;
  editable: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const settled = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const caretAtEndRef = useRef(false);
  const { buttonRef, requestFocusReturn, cancelFocusReturn } = useCellButtonFocus(editing);
  const { isComposing, compositionHandlers } = useImeComposition((next) => {
    setDraft(next);
    if (error) setError(null);
  });
  const initialRaw = value === null ? '' : String(value);

  const startEditing = (seedText?: string) => {
    if (!editable) return;
    settled.current = false;
    caretAtEndRef.current = seedText !== undefined;
    cancelFocusReturn();
    setDraft(seedText ?? initialRaw);
    setError(null);
    setEditing(true);
  };
  const startEditingRef = useRef(startEditing);
  useEffect(() => {
    startEditingRef.current = startEditing;
  });
  useEffect(() => {
    if (editing) return;
    const button = buttonRef.current;
    if (!button) return;
    const onStartEdit = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof text === 'string') startEditingRef.current(text);
    };
    button.addEventListener(CELL_EDIT_START_EVENT, onStartEdit);
    return () => button.removeEventListener(CELL_EDIT_START_EVENT, onStartEdit);
  }, [editing, buttonRef]);
  useLayoutEffect(() => {
    if (!editing || !caretAtEndRef.current) return;
    caretAtEndRef.current = false;
    const inputEl = inputRef.current;
    if (!inputEl) return;
    const caret = inputEl.value.length;
    try {
      inputEl.setSelectionRange(caret, caret);
    } catch {
      // Ignore when host input cannot expose selection range.
    }
  }, [editing]);

  const commit = (keepOpenOnError: boolean) => {
    const trimmed = draft.trim();
    if (!trimmed) {
      if (value !== null) setValue(rowId, prop.id, null);
      setError(null);
      setEditing(false);
      return true;
    }
    const parsedResult = parseDecimalNumberInput(trimmed);
    const err = validateNumericConstraint(prop, parsedResult.ok ? parsedResult.value : NaN);
    if (!parsedResult.ok || err) {
      const message = err
        ? localizedNumericError(prop.name, err)
        : t('database.invalidNumberValue', { name: prop.name });
      setError(message);
      toast(message, { tone: 'error' });
      if (!keepOpenOnError) setEditing(false);
      return false;
    }
    const parsed = parsedResult.value;
    if (parsed !== value) {
      setValue(rowId, prop.id, parsed);
    }
    setError(null);
    setEditing(false);
    return true;
  };

  if (!editing) {
    return (
      <span className="prop-number-cell">
        <button
          ref={buttonRef}
          type="button"
          className="prop-select prop-number-display"
          aria-label={label}
          data-prop-display={prop.display ?? 'number'}
          disabled={!editable}
          onClick={() => startEditing()}
          onKeyDown={(event) => {
            if (!editable || event.defaultPrevented || event.target !== event.currentTarget) return;
            const startKey = numberEditStartKey({
              key: event.key,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              altGraph: event.getModifierState('AltGraph'),
              isComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
            });
            if (startKey.kind !== 'text') return;
            event.preventDefault();
            event.stopPropagation();
            startEditing(startKey.text);
          }}
        >
          {value !== null ? (
            <PropertyDisplay prop={prop} value={value} />
          ) : (
            editable && <span className="prop-empty">{t('database.empty')}</span>
          )}
        </button>
        {error && (
          <span className="prop-number-error" role="alert">
            {error}
          </span>
        )}
      </span>
    );
  }

  const input = (
    <input
      ref={inputRef}
      type="text"
      inputMode="decimal"
      autoFocus
      className="prop-input"
      aria-label={label}
      value={draft}
      {...compositionHandlers}
      onChange={(event) => {
        setDraft(event.target.value);
        if (error) setError(null);
      }}
      onBlur={() => {
        if (settled.current) {
          settled.current = false;
          return;
        }
        if (isComposing()) return;
        if (draft === initialRaw) {
          setError(null);
          setEditing(false);
          return;
        }
        commit(false);
      }}
      onKeyDown={(event) => {
        if (isImeComposingEvent(event.nativeEvent, isComposing())) return;
        if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          const ok = commit(true);
          if (ok) {
            requestFocusReturn();
            settled.current = true;
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          setError(null);
          requestFocusReturn();
          settled.current = true;
          setEditing(false);
        } else {
          const key = event.key.toLowerCase();
          if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) {
            if (draft === initialRaw) {
              event.preventDefault();
              stepProperties(key === 'y' || event.shiftKey ? 'redo' : 'undo', { kind: 'database', databaseId: dbId });
              requestFocusReturn();
              settled.current = true;
              setEditing(false);
            }
          }
        }
      }}
    />
  );

  return (
    <span className="prop-number-cell">
      {prop.display === 'bar' || prop.display === 'scale' ? (
        <span className={prop.display === 'bar' ? 'prop-progress-edit' : 'prop-scale-edit'}>
          {value !== null && <PropertyDisplay prop={prop} value={value} />}
          {input}
        </span>
      ) : (
        input
      )}
      {error && (
        <span className="prop-number-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

function DateTimeCell({
  rowId,
  prop,
  value,
  label,
  editable,
}: {
  rowId: PageId;
  prop: PropDef;
  value: string | null;
  label: string;
  editable: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const settled = useRef(false);
  const { buttonRef, requestFocusReturn, cancelFocusReturn } = useCellButtonFocus(editing);
  const { isComposing, compositionHandlers } = useImeComposition((next) => {
    setDraft(next);
    if (error) setError(null);
  });
  const initialWall = value ? formatDateTimeForInput(value, prop.timezone) : '';

  const startEditing = () => {
    if (!editable) return;
    settled.current = false;
    cancelFocusReturn();
    setDraft(initialWall);
    setError(null);
    setEditing(true);
  };

  const commit = (keepOpenOnError: boolean) => {
    const parsed = parseDateTimeInput(draft, prop.timezone);
    if (!parsed.ok) {
      const message = t('database.invalidDateTime', { name: prop.name });
      setError(message);
      toast(message, { tone: 'error' });
      if (!keepOpenOnError) setEditing(false);
      return false;
    }
    if (parsed.value !== value) {
      setValue(rowId, prop.id, parsed.value);
    }
    setError(null);
    setEditing(false);
    return true;
  };

  if (!editing) {
    return (
      <span className="prop-number-cell">
        <button
          ref={buttonRef}
          type="button"
          className="prop-select prop-number-display"
          aria-label={label}
          data-prop-type="datetime"
          disabled={!editable}
          onClick={startEditing}
        >
          {value ? (
            <PropertyDisplay prop={prop} value={value} />
          ) : (
            editable && <span className="prop-empty">{t('database.empty')}</span>
          )}
        </button>
        {error && (
          <span className="prop-number-error" role="alert">
            {error}
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="prop-number-cell">
      <span className="prop-datetime-edit">
        <input
          type="text"
          autoFocus
          className="prop-input"
          aria-label={label}
          data-prop-input="datetime"
          placeholder="YYYY-MM-DD HH:mm"
          value={draft}
          {...compositionHandlers}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
          onBlur={() => {
            if (settled.current) {
              settled.current = false;
              return;
            }
            if (isComposing()) return;
            if (draft === initialWall) {
              setError(null);
              setEditing(false);
              return;
            }
            commit(false);
          }}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event.nativeEvent, isComposing())) return;
            if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              const ok = commit(true);
              if (ok) {
                requestFocusReturn();
                settled.current = true;
              }
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setError(null);
              requestFocusReturn();
              settled.current = true;
              setEditing(false);
            }
          }}
        />
        {value && (
          <button
            type="button"
            className="icon-button tiny"
            data-action="datetime-clear"
            aria-label={t('common.clear')}
            title={t('common.clear')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              settled.current = true;
              setError(null);
              setValue(rowId, prop.id, null);
              setEditing(false);
            }}
          >
            <X size={12} />
          </button>
        )}
      </span>
      {error && (
        <span className="prop-number-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

function DurationCell({
  rowId,
  prop,
  value,
  label,
  editable,
}: {
  rowId: PageId;
  prop: PropDef;
  value: number | null;
  label: string;
  editable: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const settled = useRef(false);
  const { buttonRef, requestFocusReturn, cancelFocusReturn } = useCellButtonFocus(editing);
  const { isComposing, compositionHandlers } = useImeComposition((next) => {
    setDraft(next);
    if (error) setError(null);
  });
  const initialDisplay = value !== null ? formatDuration(value, prop.durationUnit) : '';

  const startEditing = () => {
    if (!editable) return;
    settled.current = false;
    cancelFocusReturn();
    setDraft(initialDisplay);
    setError(null);
    setEditing(true);
  };

  const commit = (keepOpenOnError: boolean) => {
    const parsed = parseDurationInput(draft, prop.durationUnit);
    if (!parsed.ok) {
      const message =
        parsed.kind === 'max'
          ? t('database.durationTooLarge', { name: prop.name })
          : t('database.invalidDuration', { name: prop.name });
      setError(message);
      toast(message, { tone: 'error' });
      if (!keepOpenOnError) setEditing(false);
      return false;
    }
    if (parsed.value !== null) {
      const check = validateDurationValue(parsed.value, prop);
      if (!check.ok) {
        const message =
          check.kind === 'max'
            ? t('database.durationTooLarge', { name: prop.name })
            : t('database.invalidDuration', { name: prop.name });
        setError(message);
        toast(message, { tone: 'error' });
        if (!keepOpenOnError) setEditing(false);
        return false;
      }
    }
    if (parsed.value !== value) {
      setValue(rowId, prop.id, parsed.value);
    }
    setError(null);
    setEditing(false);
    return true;
  };

  if (!editing) {
    return (
      <span className="prop-number-cell">
        <button
          ref={buttonRef}
          type="button"
          className="prop-select prop-number-display"
          aria-label={label}
          data-prop-type="duration"
          disabled={!editable}
          onClick={startEditing}
        >
          {value !== null ? (
            <PropertyDisplay prop={prop} value={value} />
          ) : (
            editable && <span className="prop-empty">{t('database.empty')}</span>
          )}
        </button>
        {error && (
          <span className="prop-number-error" role="alert">
            {error}
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="prop-number-cell">
      <input
        type="text"
        autoFocus
        className="prop-input"
        aria-label={label}
        data-prop-input="duration"
        placeholder={t('database.durationPlaceholder')}
        value={draft}
        {...compositionHandlers}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onBlur={() => {
          if (settled.current) {
            settled.current = false;
            return;
          }
          if (isComposing()) return;
          if (draft === initialDisplay) {
            setError(null);
            setEditing(false);
            return;
          }
          commit(false);
        }}
        onKeyDown={(event) => {
          if (isImeComposingEvent(event.nativeEvent, isComposing())) return;
          if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            const ok = commit(true);
            if (ok) {
              requestFocusReturn();
              settled.current = true;
            }
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setError(null);
            requestFocusReturn();
            settled.current = true;
            setEditing(false);
          }
        }}
      />
      {error && (
        <span className="prop-number-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

function CheckboxCell({
  rowId,
  prop,
  value,
  label,
  editable,
}: {
  rowId: PageId;
  prop: PropDef;
  value: boolean | null;
  label: string;
  editable: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const state: 'true' | 'false' | 'empty' =
    value === true ? 'true' : value === false ? 'false' : 'empty';
  useLayoutEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = value === null;
  }, [value]);
  return (
    <span className="prop-checkbox-wrap" data-checkbox-state={state}>
      <input
        ref={inputRef}
        type="checkbox"
        className="prop-checkbox"
        aria-label={label}
        data-checkbox-state={state}
        checked={value === true}
        disabled={!editable}
        onChange={(event) => setValue(rowId, prop.id, event.target.checked)}
        onKeyDown={(event) => {
          if (editable && (event.key === 'Backspace' || event.key === 'Delete') && value !== null) {
            event.preventDefault();
            setValue(rowId, prop.id, null);
          }
        }}
      />
      {editable && value !== null && (
        <button
          type="button"
          className="icon-button tiny prop-checkbox-clear"
          data-action="checkbox-clear"
          aria-label={t('database.clearCheckbox', { name: prop.name })}
          title={t('database.clear')}
          onClick={(event) => {
            event.stopPropagation();
            setValue(rowId, prop.id, null);
          }}
        >
          <X size={11} />
        </button>
      )}
    </span>
  );
}

function ContactCell({
  dbId,
  row,
  prop,
  value,
  label,
  editable,
}: {
  dbId: PageId;
  row: PageMeta;
  prop: PropDef & { type: ContactPropType };
  value: string;
  label: string;
  editable: boolean;
}) {
  const [editorAnchor, setEditorAnchor] = useState<HTMLElement | null>(null);
  const parsed = useMemo(
    () => (value ? parseContactValue(prop.type, value) : { raw: '', label: null, target: '' }),
    [prop.type, value],
  );
  const href = useMemo(() => (value ? contactHref(prop.type, value) : null), [prop.type, value]);
  const [targetDraft, setTargetDraft] = useState(parsed.target);
  const [labelDraft, setLabelDraft] = useState(parsed.label ?? '');

  const openEditor = (anchor: HTMLElement) => {
    setTargetDraft(parsed.target);
    setLabelDraft(parsed.label ?? '');
    setEditorAnchor(anchor);
  };

  const commitEditor = () => {
    const next = formatContactStoredValue(prop.type, targetDraft, labelDraft);
    setValue(row.id, prop.id, next);
    setEditorAnchor(null);
  };

  const targetFieldLabel =
    prop.type === 'email'
      ? t('database.contactTargetEmail')
      : prop.type === 'phone'
        ? t('database.contactTargetPhone')
        : t('database.contactTargetUrl');

  const LinkIcon = prop.type === 'email' ? Mail : prop.type === 'phone' ? Phone : ExternalLink;

  return (
    <span className="prop-url prop-contact">
      {parsed.label ? (
        href ? (
          <a
            className="prop-link"
            href={href}
            title={parsed.target}
            aria-label={`${prop.name}: ${parsed.label}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openExternal(href);
            }}
          >
            {parsed.label}
          </a>
        ) : (
          <span className="prop-text">{parsed.label}</span>
        )
      ) : (
        <>
          <DraftInput
            type="text"
            label={label}
            value={value}
            editable={editable}
            historyContext={{ kind: 'database', databaseId: dbId }}
            onCommit={(text) =>
              setValue(row.id, prop.id, text.trim() ? (prop.type === 'phone' ? text : text.trim()) : null)
            }
          />
          {href && (
            <a
              className="icon-button tiny prop-contact-link"
              href={href}
              aria-label={t('editor.openLink')}
              title={parsed.target}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openExternal(href);
              }}
            >
              <LinkIcon size={13} />
            </a>
          )}
        </>
      )}
      {editable && (
        <button
          type="button"
          className="icon-button tiny"
          data-action="contact-edit"
          aria-label={t('database.contactEdit')}
          title={t('database.contactEdit')}
          onClick={(event) => {
            event.stopPropagation();
            openEditor(event.currentTarget);
          }}
        >
          <Pencil size={12} />
        </button>
      )}
      {editorAnchor && (
        <Popover
          anchor={editorAnchor}
          onClose={() => setEditorAnchor(null)}
          label={label}
          className="db-panel db-contact-popover"
        >
          <div className="field">
            <span>{targetFieldLabel}</span>
            <input
              type="text"
              className="text-input small"
              data-autofocus
              data-contact-target="true"
              aria-label={targetFieldLabel}
              value={targetDraft}
              onChange={(event) => setTargetDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitEditor();
                }
              }}
            />
          </div>
          <div className="field">
            <span>{t('database.contactLabel')}</span>
            <input
              type="text"
              className="text-input small"
              data-contact-label="true"
              aria-label={t('database.contactLabel')}
              placeholder={t('database.contactLabelPlaceholder')}
              value={labelDraft}
              onChange={(event) => setLabelDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitEditor();
                }
              }}
            />
          </div>
          <div className="db-contact-actions">
            <button
              type="button"
              className="button small primary"
              data-action="contact-save"
              onClick={commitEditor}
            >
              {t('database.apply')}
            </button>
            <button
              type="button"
              className="button small"
              data-action="contact-clear"
              onClick={() => {
                setValue(row.id, prop.id, null);
                setEditorAnchor(null);
              }}
            >
              {t('database.clear')}
            </button>
            <button
              type="button"
              className="button small"
              data-action="contact-cancel"
              onClick={() => setEditorAnchor(null)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </Popover>
      )}
    </span>
  );
}

function useVaultFileResolution(path: string | null): {
  status: 'empty' | 'loading' | 'ready' | 'missing';
  info: VaultFileResolution | null;
} {
  const [resolved, setResolved] = useState<{ path: string; info: VaultFileResolution | null } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    try {
      return getSession().onFilesChange(() => setRevision((value) => value + 1));
    } catch {
      return;
    }
  }, []);

  useEffect(() => {
    if (!path) return;
    const checked = validateVaultFilePath(path);
    if (!checked.ok) return;
    let live = true;
    void resolveVaultFileInfo(checked.value).then((info) => {
      if (live) setResolved({ path, info });
    });
    return () => {
      live = false;
    };
  }, [path, revision]);

  if (!path) return { status: 'empty', info: null };
  const checked = validateVaultFilePath(path);
  if (!checked.ok) return { status: 'missing', info: null };
  if (!resolved || resolved.path !== path) return { status: 'loading', info: null };
  if (!resolved.info || !resolved.info.exists) return { status: 'missing', info: resolved.info };
  return { status: 'ready', info: resolved.info };
}

function VaultFileChip({
  prop,
  value,
  interactiveInCard = false,
}: {
  prop: PropDef;
  value: string;
  interactiveInCard?: boolean;
}) {
  const { status, info } = useVaultFileResolution(value);
  const label = info?.label || vaultFileLabel(value);
  const missing = status === 'missing';
  const isImage = info?.isImage ?? (prop.type === 'image' || isVaultImageFile(value));
  const title = missing ? t('database.missingFileTitle', { path: value }) : info?.path ?? value;
  const ariaLabel = missing
    ? `${prop.name}: ${label} (${t('database.missingFile')})`
    : t('database.openVaultFile', { name: label });

  const open = (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.stopPropagation();
    if (missing) return;
    event.preventDefault();
    void openVaultFile(value);
  };

  const content = (
    <>
      {!missing && isImage && info?.url ? (
        <img className="prop-file-thumb" src={info.url} alt={label} loading="lazy" draggable={false} />
      ) : isImage && !missing ? (
        <ImageIcon size={13} aria-hidden="true" />
      ) : (
        <Paperclip size={13} aria-hidden="true" />
      )}
      <span className="prop-file-label">{label}</span>
      {missing && <span className="prop-file-missing-badge">{t('database.missingFile')}</span>}
    </>
  );

  if (interactiveInCard) {
    return (
      <span
        role="button"
        tabIndex={missing ? -1 : 0}
        aria-disabled={missing || undefined}
        className={`prop-file-chip${missing ? ' is-missing' : ' prop-file-open'}`}
        data-action="file-open"
        data-file-path={value}
        data-missing={missing ? 'true' : 'false'}
        data-file-kind={isImage ? 'image' : 'file'}
        title={title}
        aria-label={ariaLabel}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') open(event);
        }}
      >
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={`prop-file-chip${missing ? ' is-missing' : ' prop-file-open'}`}
      data-action="file-open"
      data-file-path={value}
      data-missing={missing ? 'true' : 'false'}
      data-file-kind={isImage ? 'image' : 'file'}
      disabled={missing}
      title={title}
      aria-label={ariaLabel}
      onClick={open}
    >
      {content}
    </button>
  );
}

function RichTextSummaryDisplay({ value }: { value: string }) {
  const summary = useMemo(() => summarizeRichCell(value), [value]);
  if (!summary.hasContent) return null;
  return (
    <span
      className="rich-cell-preview"
      data-rich-preview="true"
      data-rich-paragraphs={summary.paragraphCount}
      data-rich-lists={summary.listCount}
      data-rich-images={summary.imageCount}
      data-rich-links={summary.linkCount}
    >
      <span className="rich-cell-preview-text">{summary.preview}</span>
      {(summary.listCount > 0 || summary.imageCount > 0 || summary.linkCount > 0) && (
        <span className="rich-cell-preview-badges">
          {summary.listCount > 0 && (
            <span className="rich-cell-preview-badge" data-rich-badge="list">
              ☰{summary.listCount}
            </span>
          )}
          {summary.imageCount > 0 && (
            <span className="rich-cell-preview-badge" data-rich-badge="image">
              🖼{summary.imageCount}
            </span>
          )}
          {summary.linkCount > 0 && (
            <span className="rich-cell-preview-badge" data-rich-badge="link">
              🔗{summary.linkCount}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

function RichTextCell({
  row,
  prop,
  value,
  label,
  editable,
}: {
  row: PageMeta;
  prop: PropDef;
  value: string | null;
  label: string;
  editable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let session: ReturnType<typeof getSession> | null = null;
    try {
      session = getSession();
    } catch {
      return;
    }
    const controller = openRichCellModal({
      ownerDocument: document,
      title: t('database.richModalTitle', { property: prop.name, row: displayTitle(row) }),
      initialMarkdown: value ?? '',
      editable,
      labels: richCellLabelsFromI18n(),
      vaultFiles: {
        listVaultFiles: () => session!.listVaultFiles(),
        resolveVaultFile: (path) => resolveVaultFileInfo(path, session!),
        subscribeVaultFiles: (listener) => session!.onFilesChange(listener),
        uploadVaultImage: async () => {
          const picked = await pickFiles('image/*', false);
          const [stored] = await storeFiles(picked, row.id);
          return stored?.id ?? null;
        },
      },
      openExternal,
      returnFocusTo: triggerRef.current,
      onSave: (nextValue) => {
        if (nextValue === (value ?? null)) {
          setOpen(false);
          return;
        }
        const ok = setValue(row.id, prop.id, nextValue);
        if (!ok) return false;
        setOpen(false);
      },
      onCancel: () => setOpen(false),
    });
    return () => controller.close();
  }, [open, row, prop.id, prop.name, value, editable]);

  return (
    <button
      ref={triggerRef}
      type="button"
      className="prop-select prop-rich-trigger"
      data-action={editable ? 'rich-edit' : 'rich-view'}
      data-row-id={row.id}
      data-prop-id={prop.id}
      aria-label={editable ? `${label} (${t('database.richEdit')})` : `${label} (${t('database.richView')})`}
      onClick={(event) => {
        event.stopPropagation();
        setOpen(true);
      }}
    >
      {value ? (
        <RichTextSummaryDisplay value={value} />
      ) : (
        <span className="prop-empty">{editable ? t('database.empty') : t('database.richEmpty')}</span>
      )}
    </button>
  );
}

function VaultFileCell({
  row,
  prop,
  value,
  label,
  editable,
}: {
  row: PageMeta;
  prop: PropDef;
  value: string | null;
  label: string;
  editable: boolean;
}) {
  const [picker, setPicker] = useState<HTMLElement | null>(null);

  return (
    <span className="prop-file-cell" data-file-path={value ?? ''}>
      {value ? (
        <>
          <VaultFileChip prop={prop} value={value} />
          {editable && (
            <button
              type="button"
              className="icon-button tiny"
              data-action="file-edit"
              aria-label={t('database.changeFile')}
              title={t('database.changeFile')}
              onClick={(event) => {
                event.stopPropagation();
                setPicker(event.currentTarget);
              }}
            >
              <Pencil size={12} />
            </button>
          )}
        </>
      ) : (
        <button
          type="button"
          className="prop-select"
          aria-label={label}
          data-action="file-edit"
          disabled={!editable}
          onClick={(event) => setPicker(event.currentTarget)}
        >
          {editable && <span className="prop-empty">{t('database.empty')}</span>}
        </button>
      )}
      {picker && (
        <VaultFilePicker
          prop={prop}
          row={row}
          value={value}
          anchor={picker}
          onClose={() => setPicker(null)}
        />
      )}
    </span>
  );
}

function VaultPickerThumb({
  file,
  targetSession,
  loadPreview = true,
}: {
  file: FileMeta;
  targetSession?: ReturnType<typeof getSession>;
  loadPreview?: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const isImage = isVaultImageFile(file.id, file.type);
  useEffect(() => {
    if (!isImage || !loadPreview) return;
    let live = true;
    void fileUrl(file.id, targetSession).then((next) => {
      if (live) setUrl(next);
    });
    return () => {
      live = false;
    };
  }, [file.id, isImage, loadPreview, targetSession]);
  if (!loadPreview) return isImage ? <ImageIcon size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />;
  if (isImage && url) {
    return <img className="prop-file-thumb" src={url} alt="" loading="lazy" draggable={false} />;
  }
  return isImage ? <ImageIcon size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />;
}

export function VaultFilePicker({
  prop,
  row,
  value,
  anchor,
  onClose,
  onChoose,
  allowUpload = true,
  targetSession,
  targetGeneration,
  showThumbnails = true,
}: {
  prop: PropDef;
  row: PageMeta;
  value: string | null;
  anchor: HTMLElement;
  onClose: () => void;
  onChoose?: (path: string | null) => boolean | void | Promise<boolean | void>;
  allowUpload?: boolean;
  targetSession?: ReturnType<typeof getSession>;
  targetGeneration?: number;
  showThumbnails?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<FileMeta[]>([]);
  const session = targetSession ?? getSession();
  const generation = targetGeneration ?? getWorkspaceSessionGeneration();
  const choiceRevision = useRef(0);
  useEffect(() => () => {
    choiceRevision.current += 1;
  }, []);
  const isCurrent = useCallback(
    () => isCurrentWorkspaceSession(session, generation) && !session.isClosed,
    [session, generation],
  );

  useEffect(() => {
    let live = true;
    if (!isCurrent()) return () => { live = false; };
    const refresh = () => {
      void session
        .listVaultFiles()
        .catch(() => [])
        .then((list) => {
          if (live && isCurrent()) setFiles(list);
        });
    };
    refresh();
    const unsubscribe = session.onFilesChange(refresh);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [session, isCurrent]);

  const candidates = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return files
      .filter((file) => validateVaultFilePath(file.id).ok)
      .filter((file) => (prop.type === 'image' ? isVaultImageFile(file.id, file.type) : true))
      .filter(
        (file) =>
          !needle ||
          file.name.toLowerCase().includes(needle) ||
          file.id.toLowerCase().includes(needle),
      );
  }, [files, prop.type, query]);

  const close = () => {
    choiceRevision.current += 1;
    onClose();
  };

  const choose = async (path: string | null) => {
    const revision = ++choiceRevision.current;
    const anchorConnected = () => !(anchor instanceof HTMLElement) || anchor.isConnected;
    if (!isCurrent() || !anchorConnected()) {
      close();
      return;
    }
    if (path !== null) {
      const checked = validateVaultFilePath(path);
      if (!checked.ok) {
        toast(t('database.invalidVaultFilePath', { name: prop.name }), { tone: 'error' });
        return;
      }
      if (onChoose) {
        if ((await onChoose(checked.value)) === false) return;
        if (choiceRevision.current !== revision || !isCurrent() || !anchorConnected()) return;
      } else {
        setValue(row.id, prop.id, checked.value);
      }
    } else if (onChoose) {
      if ((await onChoose(null)) === false) return;
      if (choiceRevision.current !== revision || !isCurrent() || !anchorConnected()) return;
    } else {
      setValue(row.id, prop.id, null);
    }
    if (choiceRevision.current !== revision || !isCurrent() || !anchorConnected()) return;
    close();
  };

  return (
    <Popover
      anchor={anchor}
      onClose={close}
      label={prop.type === 'image' ? t('database.chooseImage') : t('database.chooseFile')}
      className="option-picker db-file-picker"
    >
      <input
        className="text-input small"
        data-autofocus
        data-file-search="true"
        placeholder={prop.type === 'image' ? t('database.searchVaultImages') : t('database.searchVaultFiles')}
        aria-label={prop.type === 'image' ? t('database.searchVaultImages') : t('database.searchVaultFiles')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (candidates[0]) void choose(candidates[0].id);
        }}
      />
      <ul className="option-list" role="listbox">
        {candidates.map((file) => (
          <li key={file.id}>
            <button
              type="button"
              role="option"
              aria-selected={value === file.id}
              data-file-option={file.id}
              className="option-row"
              onClick={() => void choose(file.id)}
            >
              <VaultPickerThumb file={file} targetSession={session} loadPreview={showThumbnails} />
              <span className="db-file-option-meta">
                <span>{file.name}</span>
                <span className="db-file-option-path">{file.id}</span>
              </span>
              {value === file.id && <Check size={14} className="option-check" />}
            </button>
          </li>
        ))}
        {candidates.length === 0 && <li className="muted small">{t('database.noVaultFilesMatch')}</li>}
      </ul>
      <div className="popover-actions">
        {allowUpload && (
          <button
            type="button"
            className="button small"
            data-action="file-upload"
            onClick={() =>
              void pickFiles(prop.type === 'image' ? 'image/*' : '*', false).then(async (picked) => {
                const [stored] = await storeFiles(picked, row.id);
                if (stored) void choose(stored.id);
              })
            }
          >
            <Upload size={13} /> {t('database.uploadVaultFile')}
          </button>
        )}
        {value && (
          <button
            type="button"
            className="button small"
            data-action="file-clear"
            onClick={() => void choose(null)}
          >
            <X size={13} /> {t('database.clear')}
          </button>
        )}
      </div>
    </Popover>
  );
}

// text shown in full, over as many lines as it needs. the box grows with what is typed, enter saves it and
// shift and enter starts a new line
function WrappedText({
  label,
  value,
  editable,
  onCommit,
}: {
  label: string;
  value: string;
  editable: boolean;
  onCommit: (text: string) => void;
}) {
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const updateDraft = (next: string | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const box = useRef<HTMLTextAreaElement>(null);
  const pendingSeedCaretRef = useRef<number | null>(null);
  const [seedSeq, setSeedSeq] = useState(0);
  const { isComposing, compositionHandlers } = useImeComposition((current) => {
    if (draftRef.current !== null || current !== value) updateDraft(current);
  });
  const shown = draft ?? value;
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const onStartEdit = (event: Event) => {
      if (!editable) return;
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof text !== 'string') return;
      pendingSeedCaretRef.current = text.length;
      updateDraft(text);
      setSeedSeq((seq) => seq + 1);
    };
    element.addEventListener(CELL_EDIT_START_EVENT, onStartEdit);
    return () => element.removeEventListener(CELL_EDIT_START_EVENT, onStartEdit);
  }, [editable]);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
    if (pendingSeedCaretRef.current !== null) {
      const caret = pendingSeedCaretRef.current;
      pendingSeedCaretRef.current = null;
      try {
        element.setSelectionRange(caret, caret);
      } catch {
        // Ignore when host textarea cannot expose selection range.
      }
    }
  }, [shown, seedSeq]);
  const commit = () => {
    const currentDraft = draftRef.current;
    if (currentDraft !== null && currentDraft !== value) onCommit(currentDraft);
    updateDraft(null);
  };
  return (
    <textarea
      ref={box}
      className="prop-input prop-wrap"
      aria-label={label}
      rows={1}
      value={shown}
      readOnly={!editable}
      {...compositionHandlers}
      onChange={(event) => updateDraft(event.target.value)}
      onBlur={() => {
        if (isComposing()) return;
        commit();
      }}
      onKeyDown={(event) => {
        if (isImeComposingEvent(event.nativeEvent, isComposing())) return;
        if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          updateDraft(null);
        }
      }}
    />
  );
}

// keeps typing local and saves on blur or enter, so every keystroke is not a separate change
export function DraftInput({
  type,
  label,
  value,
  editable,
  onCommit,
  historyContext,
  rejectableCommit,
  recordLocalHistory = true,
  placeholder,
  className,
  dataAction,
  autoFocus,
  onDone,
}: {
  type: 'text' | 'number' | 'url';
  label: string;
  value: string;
  editable: boolean;
  onCommit: (text: string) => unknown;
  historyContext?: WorkspaceHistoryContext;
  // When enabled, a false onCommit result rejects the draft instead of adding it to local undo history.
  rejectableCommit?: boolean;
  recordLocalHistory?: boolean;
  placeholder?: string;
  className?: string;
  dataAction?: string;
  autoFocus?: boolean;
  // called when the input loses focus, changed or not
  onDone?: () => void;
}) {
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const updateDraft = (next: string | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const input = useRef<HTMLInputElement>(null);
  const pendingSeedCaretRef = useRef<number | null>(null);
  const [seedSeq, setSeedSeq] = useState(0);
  const { isComposing, compositionHandlers } = useImeComposition((current) => {
    if (draftRef.current !== null || current !== value) updateDraft(current);
  });
  // the values this field saved, so undo inside it steps back through them. the browser's own undo knows
  // nothing of values set from outside the field and can empty it instead
  const undone = useRef<Array<{ before: string; after: string }>>([]);
  const redone = useRef<Array<{ before: string; after: string }>>([]);
  // enter and escape already dealt with the draft, the blur they cause still sees the old one
  const settled = useRef(false);
  const commit = (retainRejectedDraft = false): boolean => {
    const currentDraft = draftRef.current;
    if (currentDraft !== null && currentDraft !== value) {
      const count = propertyChangeCount();
      const result = onCommit(currentDraft);
      if (rejectableCommit && result === false) {
        if (!retainRejectedDraft) {
          updateDraft(null);
          onDone?.();
        }
        return false;
      }
      // property changes join the shared history, anything else, such as a row's title, is kept here
      if (recordLocalHistory && propertyChangeCount() === count) {
        undone.current.push({ before: value, after: currentDraft });
        redone.current = [];
      }
    }
    updateDraft(null);
    onDone?.();
    return true;
  };
  const step = (direction: 'undo' | 'redo') => {
    // typing that is not saved yet goes first
    if (direction === 'undo' && draftRef.current !== null && draftRef.current !== value) {
      updateDraft(null);
      return;
    }
    if (!editable) return;
    const [from, to] = direction === 'undo' ? [undone, redone] : [redone, undone];
    const change = from.current.pop();
    if (!change) {
      updateDraft(null);
      if (historyContext) stepProperties(direction, historyContext);
      return;
    }
    to.current.push(change);
    updateDraft(null);
    onCommit(direction === 'undo' ? change.before : change.after);
  };
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  });
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const onStartEdit = (event: Event) => {
      if (!editable) return;
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof text !== 'string') return;
      pendingSeedCaretRef.current = text.length;
      updateDraft(text);
      setSeedSeq((seq) => seq + 1);
    };
    element.addEventListener(CELL_EDIT_START_EVENT, onStartEdit);
    return () => element.removeEventListener(CELL_EDIT_START_EVENT, onStartEdit);
  }, [editable]);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element || pendingSeedCaretRef.current === null) return;
    const caret = pendingSeedCaretRef.current;
    pendingSeedCaretRef.current = null;
    try {
      element.setSelectionRange(caret, caret);
    } catch {
      // Ignore when host input cannot expose selection range.
    }
  }, [draft, value, seedSeq]);
  // undo and redo from the edit menu arrive as input events rather than keys
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
      event.preventDefault();
      stepRef.current(event.inputType === 'historyUndo' ? 'undo' : 'redo');
    };
    element.addEventListener('beforeinput', onBeforeInput);
    return () => element.removeEventListener('beforeinput', onBeforeInput);
  }, []);
  return (
    <input
      ref={input}
      type={type}
      autoFocus={autoFocus}
      data-action={dataAction}
      className={className ?? 'prop-input'}
      aria-label={label}
      placeholder={placeholder ?? (editable ? t('database.empty') : '')}
      value={draft ?? value}
      readOnly={!editable}
      {...compositionHandlers}
      onChange={(event) => updateDraft(event.target.value)}
      onBlur={() => {
        if (settled.current) {
          settled.current = false;
          return;
        }
        if (isComposing()) return;
        commit();
      }}
      onKeyDown={(event) => {
        if (isImeComposingEvent(event.nativeEvent, isComposing())) return;
        if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          const accepted = commit(true);
          if (accepted && onDone) {
            settled.current = true;
            event.currentTarget.blur();
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          updateDraft(null);
          onDone?.();
          if (onDone) {
            settled.current = true;
            event.currentTarget.blur();
          }
          return;
        }
        const key = event.key.toLowerCase();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'z' || key === 'y')) {
          event.preventDefault();
          step(key === 'y' || event.shiftKey ? 'redo' : 'undo');
        }
      }}
    />
  );
}

function OptionPicker({
  dbId,
  prop,
  row,
  selected,
  anchor,
  onClose,
}: {
  dbId: PageId;
  prop: PropDef;
  row: PageMeta;
  selected: string[];
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const multi = prop.type === 'multiSelect';
  const shown = prop.options.filter((option) =>
    option.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const exact = prop.options.some((option) => option.name.toLowerCase() === query.trim().toLowerCase());
  const choose = (id: string) => {
    if (multi) {
      const next = selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
      setValue(row.id, prop.id, next.length ? next : null);
    } else {
      setValue(row.id, prop.id, selected[0] === id ? null : id);
      onClose();
    }
  };
  const create = () => {
    const option = ensureOption(dbId, prop.id, query);
    if (!option) return;
    setQuery('');
    if (multi) setValue(row.id, prop.id, [...selected.filter((id) => id !== option.id), option.id]);
    else {
      setValue(row.id, prop.id, option.id);
      onClose();
    }
  };
  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.chooseAria', { name: prop.name })}
      className="option-picker"
    >
      <input
        className="text-input small"
        data-autofocus
        placeholder={prop.options.length ? t('database.findOrCreateOption') : t('database.createOption')}
        aria-label={t('database.option')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (query.trim() && !exact) create();
          else if (shown[0]) choose(shown[0].id);
        }}
      />
      <ul className="option-list" role="listbox" aria-multiselectable={multi}>
        {shown.map((option) => (
          <li key={option.id}>
            <button
              type="button"
              role="option"
              aria-selected={selected.includes(option.id)}
              className="option-row"
              onClick={() => choose(option.id)}
            >
              <Chip option={option} />
              {selected.includes(option.id) && <Check size={14} className="option-check" />}
            </button>
          </li>
        ))}
        {query.trim() && !exact && (
          <li>
            <button type="button" className="option-row" onClick={create}>
              <Plus size={14} /> {t('database.create')}
              <Chip option={{ name: query.trim(), color: 'gray' }} />
            </button>
          </li>
        )}
        {selected.length > 0 && (
          <li>
            <button
              type="button"
              className="option-row muted"
              onClick={() => {
                setValue(row.id, prop.id, null);
                onClose();
              }}
            >
              <X size={14} /> {t('database.clear')}
            </button>
          </li>
        )}
      </ul>
    </Popover>
  );
}

export function PropertyCreationForm({
  dbId,
  database,
  onCreate,
  autoFocus = false,
  actions,
}: {
  dbId: PageId;
  database: DatabaseDef;
  onCreate: (
    property: PropDef,
    inverse?: { create: true; inverseName: string; inverseLimit: RelationLimit },
  ) => boolean;
  autoFocus?: boolean;
  actions?: {
    form?: string;
    name?: string;
    type?: string;
    legacyType?: string;
    submit?: string;
  };
}) {
  const [name, setName] = useState('');
  const [type, setType] = useState<PropType>('text');
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [currency, setCurrency] = useState<string | undefined>(undefined);
  const [timezone, setTimezone] = useState<string | undefined>(undefined);
  const [durationUnit, setDurationUnit] = useState<DurationUnit | undefined>(undefined);
  const [relationTarget, setRelationTarget] = useState('');
  const [relationLimit, setRelationLimit] = useState<RelationLimit>('multiple');
  const [createInverse, setCreateInverse] = useState(false);
  const [inverseName, setInverseName] = useState('');
  const [inverseLimit, setInverseLimit] = useState<RelationLimit>('multiple');
  const state = useWorkspace();

  const locale = dateLocale();
  const typeOptions = useMemo(() => propertyTypeOptions(), []);
  const currencyOptions = useMemo(() => currencyCatalog(locale), [locale]);
  const timeZoneOptions = useMemo(() => timeZoneCatalog(), []);
  const targetDatabases = useMemo(
    () =>
      Object.values(state.pages)
        .filter((page) => page.kind === 'database' && page.trashedAt === null)
        .sort((a, b) => displayTitle(a).localeCompare(displayTitle(b))),
    [state.pages],
  );

  const add = () => {
    const clean = name.trim();
    if (!clean) return;
    if (
      reservedPropertyName(clean) ||
      titleLabelMatchesProperty(database, clean) ||
      database.properties.some((prop) => prop.name.toLowerCase() === clean.toLowerCase())
    ) {
      toast(t('toasts.propNameDuplicate', { name: clean }), { tone: 'error' });
      return;
    }
    const created: PropDef = {
      id: newId(),
      name: clean,
      type,
      options: [],
      ...(type === 'relation' && relationTarget ? { relation: relationTarget } : {}),
      ...(type === 'relation' && relationLimit === 'single' ? { relationLimit: 'single' as const } : {}),
      ...(icon ? { icon } : {}),
      ...(type === 'number' && currency ? { display: 'currency' as const, currency } : {}),
      ...(isTimeZoneEligiblePropType(type) && timezone ? { timezone } : {}),
      ...(type === 'duration' && durationUnit ? { durationUnit } : {}),
    };
    if (
      onCreate(
        created,
        type === 'relation' && createInverse && relationTarget && inverseName.trim()
          ? { create: true, inverseName: inverseName.trim(), inverseLimit }
          : undefined,
      )
    ) {
      setName('');
      setIcon(undefined);
      setCurrency(undefined);
      setTimezone(undefined);
      setDurationUnit(undefined);
      setRelationTarget('');
      setRelationLimit('multiple');
      setCreateInverse(false);
      setInverseName('');
      setInverseLimit('multiple');
    }
  };

  return (
    <form
      className="db-new-property"
      data-action={actions?.form}
      onSubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <div className="db-rule">
        <input
          className="text-input small"
          data-action={actions?.name ?? 'prop-create-name'}
          data-autofocus={autoFocus ? true : undefined}
          placeholder={t('database.newProperty')}
          aria-label={t('page.newPropertyNameAria')}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <button
          type="submit"
          className="button small"
          data-action={actions?.submit ?? 'prop-create-submit'}
          disabled={!name.trim() || (type === 'relation' && createInverse && (!relationTarget || !inverseName.trim()))}
        >
          {t('common.add')}
        </button>
      </div>
      <div className="db-new-property-meta">
        <Select<PropType>
          label={t('database.type')}
          value={type}
          options={typeOptions}
          searchable
          dataAction={actions?.type ?? 'prop-create-type'}
          onChange={(nextType) => {
            setType(nextType);
            if (nextType !== 'number') setCurrency(undefined);
            if (!isTimeZoneEligiblePropType(nextType)) setTimezone(undefined);
            if (nextType !== 'duration') setDurationUnit(undefined);
            if (nextType !== 'relation') {
              setRelationTarget('');
              setCreateInverse(false);
            }
          }}
        />
        {actions?.legacyType && (
          <select
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            data-action={actions.legacyType}
            value={type}
            onChange={(event) => {
              const nextType = event.target.value as PropType;
              setType(nextType);
              if (nextType !== 'number') setCurrency(undefined);
              if (!isTimeZoneEligiblePropType(nextType)) setTimezone(undefined);
              if (nextType !== 'duration') setDurationUnit(undefined);
              if (nextType !== 'relation') {
                setRelationTarget('');
                setCreateInverse(false);
              }
            }}
          >
            {typeOptions.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        )}
        <PropertyIconPicker value={icon} onChange={setIcon} />
      </div>
      {type === 'relation' && (
        <div className="db-new-property-extra" data-relation-create-settings>
          <label className="field">
            <span>{t('database.relationTo')}</span>
            <select
              className="text-input small"
              aria-label={t('database.relationTo')}
              data-action="prop-create-relation-target"
              value={relationTarget}
              onChange={(event) => {
                setRelationTarget(event.target.value);
                setCreateInverse(false);
              }}
            >
              <option value="">{t('database.relationAnyPage')}</option>
              {targetDatabases.map((page) => (
                <option key={page.id} value={page.id}>
                  {page.id === dbId
                    ? t('database.relationThisDatabase', { title: displayTitle(page) })
                    : displayTitle(page)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t('database.relationCardinality')}</span>
            <select
              className="text-input small"
              aria-label={t('database.relationCardinality')}
              data-action="prop-create-relation-limit"
              value={relationLimit}
              onChange={(event) =>
                setRelationLimit(event.target.value === 'single' ? 'single' : 'multiple')
              }
            >
              <option value="multiple">{t('database.relationMultiple')}</option>
              <option value="single">{t('database.relationSingle')}</option>
            </select>
          </label>
          {relationTarget && (
            <>
              <label className="field-inline">
                <span>{t('database.createInverseRelation')}</span>
                <input
                  type="checkbox"
                  data-action="prop-create-inverse-toggle"
                  checked={createInverse}
                  onChange={(event) => setCreateInverse(event.target.checked)}
                />
              </label>
              {createInverse && (
                <>
                  <label className="field">
                    <span>{t('database.inversePropertyName')}</span>
                    <input
                      className="text-input small"
                      aria-label={t('database.inversePropertyName')}
                      data-action="prop-create-inverse-name"
                      value={inverseName}
                      onChange={(event) => setInverseName(event.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span>{t('database.relationCardinality')}</span>
                    <select
                      className="text-input small"
                      aria-label={t('database.inverseRelationCardinality')}
                      data-action="prop-create-inverse-limit"
                      value={inverseLimit}
                      onChange={(event) =>
                        setInverseLimit(event.target.value === 'single' ? 'single' : 'multiple')
                      }
                    >
                      <option value="multiple">{t('database.relationMultiple')}</option>
                      <option value="single">{t('database.relationSingle')}</option>
                    </select>
                  </label>
                </>
              )}
            </>
          )}
        </div>
      )}
      {type === 'number' && (
        <div className="db-new-property-extra">
          <Select<string>
            label={t('database.currencyCode')}
            value={currency ?? null}
            options={currencyOptions}
            placeholder={t('database.selectCurrency')}
            searchable
            dataAction="prop-create-currency"
            footer={
              currency
                ? {
                    label: t('database.useDefaultCurrency'),
                    onSelect: () => setCurrency(undefined),
                  }
                : undefined
            }
            onChange={(code) => setCurrency(code)}
          />
        </div>
      )}
      {isTimeZoneEligiblePropType(type) && (
        <div className="db-new-property-extra">
          <Select<string>
            label={t('database.timeZone')}
            value={timezone ?? null}
            options={timeZoneOptions}
            placeholder={t('database.selectTimeZone')}
            searchable
            dataAction="prop-create-timezone"
            footer={
              timezone
                ? {
                    label: t('database.useDefaultTimeZone'),
                    onSelect: () => setTimezone(undefined),
                  }
                : undefined
            }
            onChange={(zone) => setTimezone(zone)}
          />
        </div>
      )}
      {type === 'duration' && (
        <div className="db-new-property-extra">
          <select
            className="text-input small"
            aria-label={t('database.durationUnit')}
            data-action="prop-create-duration-unit"
            value={durationUnit ?? ''}
            onChange={(event) =>
              setDurationUnit(
                DURATION_UNITS.includes(event.target.value as DurationUnit)
                  ? (event.target.value as DurationUnit)
                  : undefined,
              )
            }
          >
            <option value="">{t('database.durationAuto')}</option>
            <option value="seconds">{t('database.durationSeconds')}</option>
            <option value="minutes">{t('database.durationMinutes')}</option>
            <option value="hours">{t('database.durationHours')}</option>
            <option value="days">{t('database.durationDays')}</option>
          </select>
        </div>
      )}
    </form>
  );
}

export function NewProperty({
  dbId,
  database,
  onDone,
}: {
  dbId: PageId;
  database: DatabaseDef;
  onDone?: () => void;
}) {
  return (
    <PropertyCreationForm
      dbId={dbId}
      database={database}
      onCreate={(created, inverse) => {
        const ok =
          created.type === 'relation'
            ? createRelationProperty(dbId, created, inverse)
            : updateDatabase(dbId, (current) => ({
                ...current,
                properties: [...current.properties, created],
              }));
        if (ok) onDone?.();
        return ok;
      }}
    />
  );
}

function FormulaCell({ dbId, prop, row }: { dbId: PageId; prop: PropDef; row: PageMeta }) {
  const state = useWorkspace();
  const database = state.pages[dbId]?.database;
  if (!database) return null;
  const result = formulaResult(row, prop, database);
  if (result.error)
    return (
      <span className="formula-error" title={result.error}>
        {t('database.error')}
      </span>
    );
  if (prop.type === 'relation') {
    const targets = Array.isArray(result.value)
      ? result.value.filter((value): value is string => typeof value === 'string')
      : typeof result.value === 'string'
        ? [result.value]
        : [];
    return <RelationChips targets={targets} targetDatabaseId={prop.relation} targetsById />;
  }
  if (prop.type === 'number' && typeof result.value === 'number') {
    if (prop.display === 'bar') return <ProgressBar value={result.value} prop={prop} />;
    if (prop.display === 'scale') return <ScaleDisplay value={result.value} prop={prop} />;
    return (
      <span className="prop-text formula-value" data-value-kind="number">
        {formatPropNumber(result.value, prop, dateLocale())}
      </span>
    );
  }
  if (prop.type === 'duration' && typeof result.value === 'number')
    return <span className="prop-text formula-value">{formatDuration(result.value, prop.durationUnit)}</span>;
  if (prop.type === 'date' && typeof result.value === 'string')
    return <span className="prop-text formula-value">{formatCivilDate(result.value, dateLocale())}</span>;
  if (prop.type === 'datetime' && typeof result.value === 'string')
    return <span className="prop-text formula-value">{formatTimestampDisplay(result.value, dateLocale(), prop.timezone)}</span>;
  if (prop.type === 'select')
    return <span className="prop-text formula-value">{formatValue(prop, result.value as PropValue)}</span>;
  if (typeof result.value === 'number') {
    if (prop.display === 'bar') return <ProgressBar value={result.value} prop={prop} />;
    if (prop.display === 'scale') return <ScaleDisplay value={result.value} prop={prop} />;
    if (
      prop.formulaResultType ||
      prop.format ||
      prop.display ||
      prop.currency ||
      prop.precision !== undefined ||
      prop.locale ||
      prop.negativeStyle
    ) {
      return (
        <span className="prop-text formula-value" data-value-kind="number">
          {formatFormulaPropNumber(result.value, prop, dateLocale()) ??
            formatFormulaResultValue(prop, result.value, dateLocale())}
        </span>
      );
    }
  }
  return <span className="prop-text formula-value">{formatFormulaResultValue(prop, result.value, dateLocale())}</span>;
}

// pick pages to relate a row to, searching every page by title
function RelationPicker({
  row,
  prop,
  targets,
  anchor,
  onClose,
}: {
  row: PageMeta;
  prop: PropDef;
  targets: string[];
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const state = useWorkspace();
  const [query, setQuery] = useState('');
  const chosen = new Set(targets.map((target) => target.toLowerCase()));
  // a relation to one database offers its rows, a relation to any page searches them all
  const found = (
    prop.relation
      ? rowsOf(state, prop.relation)
          .filter(
            (page) =>
              !query.trim() ||
              displayTitle(page).toLowerCase().includes(query.trim().toLowerCase()) ||
              databaseRowLabel(state, page).toLowerCase().includes(query.trim().toLowerCase()),
          )
          .slice(0, 50)
      : findPagesByTitle(state, query, 12)
  ).filter((page) => page.id !== row.id);
  const toggle = (title: string) => {
    const next = chosen.has(title.toLowerCase())
      ? targets.filter((target) => target.toLowerCase() !== title.toLowerCase())
      : [...targets, title];
    setValue(row.id, prop.id, next.length ? next : null);
  };
  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.relate', { title: databaseRowLabel(state, row) })}
      className="db-panel relation-picker"
    >
      <input
        className="text-input small"
        data-autofocus
        placeholder={t('database.searchPages')}
        aria-label={t('database.searchPages')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <ul className="relation-list">
        {found.map((page) => {
          const title = displayTitle(page);
          const label = databaseRowLabel(state, page);
          const on = chosen.has(title.toLowerCase());
          return (
            <li key={page.id}>
              <button
                type="button"
                className={`relation-option${on ? ' is-on' : ''}`}
                onClick={() => toggle(title)}
              >
                <PageIcon page={page} />
                <span>{label}</span>
                {on && <Check size={13} />}
              </button>
            </li>
          );
        })}
        {found.length === 0 && <li className="muted small">{t('database.noPagesMatch')}</li>}
      </ul>
    </Popover>
  );
}
