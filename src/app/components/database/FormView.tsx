import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { titleColumnLabel } from '../../../core/database';
import {
  isReadOnlyTimestampPropType,
  isValidCivilDate,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from '../../../core/dateTimeDuration';
import type { DatabaseDef, FileMeta, PageId, PropDef, PropValue } from '../../../core/model';
import { isCalculatedProperty } from '../../../core/model';
import { validateNumericConstraint } from '../../../core/numberFormatting';
import { isVaultFilePropType, isVaultImageFile, validateVaultFilePath } from '../../../core/vaultFiles';
import { isRichTextPropType, validateRichCellMarkdown } from '../../../core/richCell';
import { t } from '../../i18n';
import { toast } from '../../ui';
import { rowCreationUndoAction } from '../../operations';
import {
  getSession,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
} from '../../workspace';
import { newId } from '../../platform/files';
import { DateField } from '../MonthPicker';
import { Switch } from '../primitives';
import { createRowAsync } from './data';
import { localizedNumericError } from './PropertyValue';

// the properties a form asks for: all but those worked out by themselves
export function formFields(database: DatabaseDef, hidden: string[]): PropDef[] {
  return database.properties.filter(
    (prop) => !isCalculatedProperty(prop) && !isReadOnlyTimestampPropType(prop.type) && !hidden.includes(prop.id),
  );
}

// a filled in form as a row's values, the empty answers left out
export function formValues(fields: PropDef[], answers: Record<string, PropValue>): Record<string, PropValue> {
  const values: Record<string, PropValue> = {};
  for (const prop of fields) {
    if (!Object.hasOwn(answers, prop.id)) continue;
    const value = answers[prop.id];
    if (value === undefined) continue;
    const preservesDefault = prop.fillMode === 'default';
    if (value === null) {
      if (!preservesDefault) continue;
      values[prop.id] = null;
      continue;
    }
    if (value === '') {
      if (!preservesDefault) continue;
      values[prop.id] = prop.type === 'text' || prop.type === 'richText' ? '' : null;
      continue;
    }
    if (Array.isArray(value) && value.length === 0) {
      if (!preservesDefault) continue;
      values[prop.id] = prop.type === 'multiSelect' || prop.type === 'relation' ? [] : null;
      continue;
    }
    if (prop.type === 'number') {
      const number = Number(value);
      if (Number.isFinite(number)) values[prop.id] = number;
      continue;
    }
    if (prop.type === 'datetime' && typeof value === 'string') {
      const parsed = parseDateTimeInput(value, prop.timezone);
      if (parsed.ok && parsed.value) values[prop.id] = parsed.value;
      continue;
    }
    if (prop.type === 'duration') {
      if (typeof value === 'number' && validateDurationValue(value, prop).ok) {
        values[prop.id] = value;
      } else if (typeof value === 'string') {
        const parsed = parseDurationInput(value, prop.durationUnit);
        if (parsed.ok && parsed.value !== null && validateDurationValue(parsed.value, prop).ok) {
          values[prop.id] = parsed.value;
        }
      }
      continue;
    }
    if (prop.type === 'relation' && typeof value === 'string') {
      const names = value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      if (names.length) values[prop.id] = names;
      continue;
    }
    if (isVaultFilePropType(prop.type) && typeof value === 'string') {
      const checked = validateVaultFilePath(value);
      if (checked.ok) values[prop.id] = checked.value;
      continue;
    }
    if (isRichTextPropType(prop.type) && typeof value === 'string') {
      const checked = validateRichCellMarkdown(value);
      if (checked.ok && value.trim()) values[prop.id] = checked.value;
      continue;
    }
    values[prop.id] = value;
  }
  return values;
}

// a new row asked for one question at a time, the way a form is filled in: its name and each property the
// view shows. sending it adds the row and leaves the form empty for the next one
export function FormView({
  dbId,
  database,
  hidden,
  editable,
}: {
  dbId: PageId;
  database: DatabaseDef;
  hidden: string[];
  editable: boolean;
}) {
  const fields = formFields(database, hidden);
  const [title, setTitle] = useState('');
  const [answers, setAnswers] = useState<Record<string, PropValue>>({});
  const [vaultFiles, setVaultFiles] = useState<FileMeta[]>([]);
  const pendingCreate = useRef<{
    id: PageId;
    databaseId: PageId;
    generation: number;
    signature: string;
  } | null>(null);
  useEffect(() => {
    let session: ReturnType<typeof getSession> | null = null;
    try {
      session = getSession();
    } catch {
      return;
    }
    let live = true;
    const refresh = () => {
      void session!
        .listVaultFiles()
        .catch(() => [])
        .then((list) => {
          if (live) setVaultFiles(list);
        });
    };
    refresh();
    const unsubscribe = session.onFilesChange(refresh);
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);
  const answer = (id: string, value: PropValue) => setAnswers((current) => ({ ...current, [id]: value }));
  const send = async () => {
    const requestSession = getSession();
    const generation = getWorkspaceSessionGeneration();
    if (!title.trim()) {
      toast(t('database.formNeedsName'), { tone: 'error' });
      return;
    }
    for (const prop of fields) {
      const raw = answers[prop.id];
      if (raw === undefined || raw === null || raw === '') continue;
      if (prop.type === 'number') {
        const parsed = Number(raw);
        const err = validateNumericConstraint(prop, Number.isFinite(parsed) ? parsed : NaN);
        if (err) {
          toast(localizedNumericError(prop.name, err), { tone: 'error' });
          return;
        }
      } else if (prop.type === 'date') {
        if (typeof raw !== 'string' || !isValidCivilDate(raw)) {
          toast(t('database.invalidDate', { name: prop.name }), { tone: 'error' });
          return;
        }
      } else if (prop.type === 'datetime') {
        const parsed = typeof raw === 'string' ? parseDateTimeInput(raw, prop.timezone) : { ok: false as const };
        if (!parsed.ok) {
          toast(t('database.invalidDateTime', { name: prop.name }), { tone: 'error' });
          return;
        }
      } else if (prop.type === 'duration') {
        const parsed =
          typeof raw === 'number'
            ? { ok: true as const, value: raw }
            : parseDurationInput(String(raw), prop.durationUnit);
        if (!parsed.ok || (parsed.value !== null && !validateDurationValue(parsed.value, prop).ok)) {
          toast(t('database.invalidDuration', { name: prop.name }), { tone: 'error' });
          return;
        }
      } else if (isVaultFilePropType(prop.type)) {
        if (typeof raw !== 'string' || !validateVaultFilePath(raw).ok) {
          toast(t('database.invalidVaultFilePath', { name: prop.name }), { tone: 'error' });
          return;
        }
      } else if (isRichTextPropType(prop.type)) {
        if (typeof raw !== 'string' || !validateRichCellMarkdown(raw).ok) {
          toast(t('database.richUnsupported'), { tone: 'error' });
          return;
        }
      }
    }
    const values = formValues(fields, answers);
    const signature = JSON.stringify([dbId, title.trim(), values]);
    if (
      !pendingCreate.current ||
      pendingCreate.current.databaseId !== dbId ||
      pendingCreate.current.generation !== generation ||
      pendingCreate.current.signature !== signature
    ) {
      pendingCreate.current = { id: newId(), databaseId: dbId, generation, signature };
    }
    const request = pendingCreate.current;
    const id = await createRowAsync(dbId, values, title.trim(), request.id);
    if (!isCurrentWorkspaceSession(requestSession, generation)) return;
    if (id) {
      const requestStillCurrent =
        pendingCreate.current?.id === request.id &&
        pendingCreate.current.databaseId === dbId &&
        pendingCreate.current.generation === generation &&
        pendingCreate.current.signature === signature;
      if (requestStillCurrent) {
        pendingCreate.current = null;
        setTitle('');
        setAnswers({});
      }
      const action = rowCreationUndoAction(dbId, id, Object.keys(values));
      toast(t('database.formSent'), action ? { action, durationMs: 5000 } : { durationMs: 2500 });
    }
  };
  return (
    <form
      className="db-form"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <label className="db-form-field">
        <span className="db-form-label">
          {titleColumnLabel(database, t('database.name'))} <span className="db-form-required">*</span>
        </span>
        <input
          className="text-input"
          value={title}
          disabled={!editable}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      {fields.map((prop) => (
        <div key={prop.id} className="db-form-field">
          <span className="db-form-label">{prop.name}</span>
          <FormInput
            prop={prop}
            value={answers[prop.id] ?? null}
            editable={editable}
            vaultFiles={vaultFiles}
            onChange={(value) => answer(prop.id, value)}
          />
        </div>
      ))}
      <button type="submit" className="button primary" disabled={!editable}>
        <Check size={14} /> {t('database.formSend')}
      </button>
    </form>
  );
}

function FormInput({
  prop,
  value,
  editable,
  vaultFiles,
  onChange,
}: {
  prop: PropDef;
  value: PropValue;
  editable: boolean;
  vaultFiles: readonly FileMeta[];
  onChange: (value: PropValue) => void;
}) {
  switch (prop.type) {
    case 'checkbox':
      return <Switch label={prop.name} checked={value === true} disabled={!editable} onChange={onChange} />;
    case 'date':
      return (
        <DateField
          label={prop.name}
          value={typeof value === 'string' ? value : null}
          disabled={!editable}
          placeholder={t('database.formPickDate')}
          onChange={onChange}
        />
      );
    case 'datetime':
      return (
        <input
          className="text-input"
          aria-label={prop.name}
          type="text"
          placeholder="YYYY-MM-DD HH:mm"
          value={typeof value === 'string' ? value : ''}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case 'duration':
      return (
        <input
          className="text-input"
          aria-label={prop.name}
          type="text"
          placeholder={t('database.durationPlaceholder')}
          value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case 'richText':
      return (
        <textarea
          className="text-input"
          aria-label={prop.name}
          rows={3}
          placeholder={t('database.richParagraphPlaceholder')}
          value={typeof value === 'string' ? value : ''}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value || null)}
        />
      );
    case 'file':
    case 'image': {
      const candidates = vaultFiles.filter((file) =>
        prop.type === 'image' ? isVaultImageFile(file.id, file.type) : true,
      );
      return (
        <select
          className="text-input"
          aria-label={prop.name}
          value={typeof value === 'string' ? value : ''}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value || null)}
        >
          <option value="">{t('database.choose')}</option>
          {candidates.map((file) => (
            <option key={file.id} value={file.id}>
              {file.name} ({file.id})
            </option>
          ))}
        </select>
      );
    }
    case 'select':
      return (
        <div className="db-form-options" role="radiogroup" aria-label={prop.name}>
          {prop.options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={value === option.id}
              disabled={!editable}
              className={`chip color-${option.color}${value === option.id ? ' is-on' : ''}`}
              onClick={() => onChange(value === option.id ? null : option.id)}
            >
              {option.name}
            </button>
          ))}
        </div>
      );
    case 'multiSelect': {
      const chosen = Array.isArray(value) ? value : [];
      return (
        <div className="db-form-options" role="group" aria-label={prop.name}>
          {prop.options.map((option) => {
            const on = chosen.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={on}
                disabled={!editable}
                className={`chip color-${option.color}${on ? ' is-on' : ''}`}
                onClick={() =>
                  onChange(on ? chosen.filter((id) => id !== option.id) : [...chosen, option.id])
                }
              >
                {option.name}
              </button>
            );
          })}
        </div>
      );
    }
    default:
      return (
        <input
          className="text-input"
          aria-label={prop.name}
          type={
            prop.type === 'number'
              ? 'number'
              : prop.type === 'url'
                ? 'url'
                : prop.type === 'email'
                  ? 'email'
                  : prop.type === 'phone'
                    ? 'tel'
                    : 'text'
          }
          placeholder={prop.type === 'relation' ? t('database.formRelationHint') : undefined}
          value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
          disabled={!editable}
          onChange={(event) => onChange(event.target.value)}
        />
      );
  }
}
