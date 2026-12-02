import { DateField } from '../MonthPicker';
import { contactHref, formatContactStoredValue, parseContactValue } from '../../../core/contacts';
import type { ContactPropType } from '../../../core/contacts';
import { databaseRowLabel, rowsOf, titleLabelMatchesProperty } from '../../../core/database';
import { Check, ExternalLink, Mail, Pencil, Phone, Plus, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatValue, formulaResult } from '../../../core/database';
import { displayTitle } from '../../../core/model';
import { findPagesByTitle, resolveLinkTarget } from '../../../core/search';
import { openPage } from '../../router';
import { propertyChangeCount, stepProperties, useWorkspace } from '../../workspace';
import { PageIcon } from '../Sidebar';
import { reservedPropertyName } from '../../../core/vault/pageFile';
import { newId } from '../../platform/files';
import { dateLocale, t } from '../../i18n';
import { toast } from '../../ui';
import type {
  DatabaseDef,
  PageId,
  PageMeta,
  PropDef,
  PropType,
  PropValue,
  SelectOption,
} from '../../../core/model';
import { openExternal } from '../../platform/desktop';
import { Popover } from '../Popover';
import { Select } from '../Select';
import { ensureOption, setValue, updateDatabase } from './data';
import { currencyCatalog, propertyTypeOptions, timeZoneCatalog } from './formatCatalogs';
import { PropertyIconPicker } from './PropertyIconPicker';

export function Chip({ option }: { option: Pick<SelectOption, 'name' | 'color'> }) {
  return <span className={`chip color-${option.color}`}>{option.name}</span>;
}

// a value shown on a card or in a list, never editable
// a number shown as how far along it is, out of the property's maximum
export function ProgressBar({ value, max = 100 }: { value: number; max?: number | undefined }) {
  const share = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <span className="prop-progress" title={`${value.toLocaleString()} / ${max.toLocaleString()}`}>
      <span className="prop-progress-track">
        <span className="prop-progress-fill" style={{ width: `${share * 100}%` }} />
      </span>
      <span className="prop-progress-label">{Math.round(share * 100)}%</span>
    </span>
  );
}

function formatCurrencyValue(value: number, prop: PropDef): string {
  try {
    return new Intl.NumberFormat(dateLocale(), {
      style: 'currency',
      currency: prop.currency || 'USD',
    }).format(value);
  } catch {
    return formatValue(prop, value);
  }
}

export function PropertyDisplay({ prop, value }: { prop: PropDef; value: PropValue }) {
  if (value === null || value === undefined || value === '' || value === false) return null;
  if (prop.display === 'bar' && typeof value === 'number')
    return <ProgressBar value={value} max={prop.max} />;
  if (prop.type === 'number' && (prop.display === 'currency' || prop.currency) && typeof value === 'number') {
    return <span className="prop-text">{formatCurrencyValue(value, prop)}</span>;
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
      return <RelationChips targets={Array.isArray(value) ? value : [String(value)]} />;
    default:
      return <span className="prop-text">{formatValue(prop, value)}</span>;
  }
}

// related pages as small links, a name that no longer matches a page is shown faded
export function RelationChips({ targets }: { targets: string[] }) {
  const state = useWorkspace();
  return (
    <>
      {targets.map((target) => {
        const id = resolveLinkTarget(state, target);
        const page = id ? state.pages[id] : undefined;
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

export function formatDay(key: string, timezone?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return key;
  if (timezone) {
    try {
      const utcMidday = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0));
      return utcMidday.toLocaleDateString(dateLocale(), {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: timezone,
      });
    } catch {
      // Fallback to local date formatting if timezone is invalid.
    }
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short', year: 'numeric' });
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
            <RelationChips targets={targets} />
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
    case 'number': {
      const input = (
        <DraftInput
          type="number"
          label={label}
          value={typeof value === 'number' ? String(value) : ''}
          editable={editable}
          onCommit={(text) => {
            const number = Number(text);
            setValue(row.id, prop.id, text.trim() && Number.isFinite(number) ? number : null);
          }}
        />
      );
      if (prop.display !== 'bar') return input;
      return (
        <span className="prop-progress-edit">
          {typeof value === 'number' && <ProgressBar value={value} max={prop.max} />}
          {input}
        </span>
      );
    }
    case 'date':
      return (
        <DateField
          label={label}
          value={typeof value === 'string' ? value : null}
          disabled={!editable}
          onChange={(next) => setValue(row.id, prop.id, next)}
        />
      );
    case 'url':
    case 'email':
    case 'phone':
      return (
        <ContactCell
          row={row}
          prop={prop as PropDef & { type: ContactPropType }}
          value={typeof value === 'string' ? value : ''}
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
          onCommit={(next) => setValue(row.id, prop.id, next || null)}
        />
      );
    }
  }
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
  row,
  prop,
  value,
  label,
  editable,
}: {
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
  const [draft, setDraft] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const shown = draft ?? value;
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [shown]);
  const commit = () => {
    if (draft !== null && draft !== value) onCommit(draft);
    setDraft(null);
  };
  return (
    <textarea
      ref={box}
      className="prop-input prop-wrap"
      aria-label={label}
      rows={1}
      value={shown}
      readOnly={!editable}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          commit();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          setDraft(null);
          event.currentTarget.blur();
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
  placeholder,
  className,
  autoFocus,
  onDone,
}: {
  type: 'text' | 'number' | 'url';
  label: string;
  value: string;
  editable: boolean;
  onCommit: (text: string) => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  // called when the input loses focus, changed or not
  onDone?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // the values this field saved, so undo inside it steps back through them. the browser's own undo knows
  // nothing of values set from outside the field and can empty it instead
  const undone = useRef<Array<{ before: string; after: string }>>([]);
  const redone = useRef<Array<{ before: string; after: string }>>([]);
  // enter and escape already dealt with the draft, the blur they cause still sees the old one
  const settled = useRef(false);
  const commit = () => {
    if (draft !== null && draft !== value) {
      const count = propertyChangeCount();
      onCommit(draft);
      // property changes join the shared history, anything else, such as a row's title, is kept here
      if (propertyChangeCount() === count) {
        undone.current.push({ before: value, after: draft });
        redone.current = [];
      }
    }
    setDraft(null);
    onDone?.();
  };
  const step = (direction: 'undo' | 'redo') => {
    // typing that is not saved yet goes first
    if (direction === 'undo' && draft !== null && draft !== value) return setDraft(null);
    if (!editable) return;
    const [from, to] = direction === 'undo' ? [undone, redone] : [redone, undone];
    const change = from.current.pop();
    if (!change) {
      setDraft(null);
      stepProperties(direction);
      return;
    }
    to.current.push(change);
    setDraft(null);
    onCommit(direction === 'undo' ? change.before : change.after);
  };
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  });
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
      className={className ?? 'prop-input'}
      aria-label={label}
      placeholder={placeholder ?? (editable ? t('database.empty') : '')}
      value={draft ?? value}
      readOnly={!editable}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (!settled.current) return commit();
        settled.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          commit();
          settled.current = true;
          event.currentTarget.blur();
        }
        if (event.key === 'Escape') {
          setDraft(null);
          onDone?.();
          settled.current = true;
          event.currentTarget.blur();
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
  database,
  onCreate,
  autoFocus = false,
  actions,
}: {
  database: DatabaseDef;
  onCreate: (property: PropDef) => boolean;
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

  const locale = dateLocale();
  const typeOptions = useMemo(() => propertyTypeOptions(), []);
  const currencyOptions = useMemo(() => currencyCatalog(locale), [locale]);
  const timeZoneOptions = useMemo(() => timeZoneCatalog(), []);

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
      ...(icon ? { icon } : {}),
      ...(type === 'number' && currency ? { display: 'currency' as const, currency } : {}),
      ...(type === 'date' && timezone ? { timezone } : {}),
    };
    if (onCreate(created)) {
      setName('');
      setIcon(undefined);
      setCurrency(undefined);
      setTimezone(undefined);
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
          disabled={!name.trim()}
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
            if (nextType !== 'date') setTimezone(undefined);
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
              if (nextType !== 'date') setTimezone(undefined);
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
      {type === 'date' && (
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
      database={database}
      onCreate={(created) => {
        const ok = updateDatabase(dbId, (current) => ({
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
  if (prop.display === 'bar' && typeof result.value === 'number')
    return <ProgressBar value={result.value} max={prop.max} />;
  return <span className="prop-text formula-value">{formatValue(prop, result.value)}</span>;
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
