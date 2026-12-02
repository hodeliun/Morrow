import { ArrowDownAZ, ArrowUpAZ, Copy, Eye, EyeOff, Filter, Plus, Trash2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { Command } from '../../../core/commands';
import {
  convertValue,
  filterOpsFor,
  formatValue,
  formulaResult,
  optionsFromValues,
  rowsOf,
} from '../../../core/database';
import { inspectPropertyDeletionImpact } from '../../../core/databaseDependencies';
import { COLORS, displayTitle, PROP_TYPES } from '../../../core/model';
import type {
  ColorName,
  DatabaseDef,
  FilterOp,
  PageId,
  PropDef,
  PropType,
  PropValue,
  SelectOption,
  ViewDef,
} from '../../../core/model';
import { reservedPropertyName } from '../../../core/vault/pageFile';
import { newId } from '../../platform/files';
import { confirmAction, toast } from '../../ui';
import { runAll, useWorkspace } from '../../workspace';
import { Popover } from '../Popover';
import { Select } from '../Select';
import { Switch } from '../primitives';
import {
  duplicateProperty,
  setDisplayProperty,
  titleLabelConflicts,
  updateDatabase,
  updateProp,
  updateView,
} from './data';
import { DraftInput } from './PropertyValue';
import { t } from '../../i18n';
import { tr } from '../../i18n/rich';
import { colorLabel, filterLabel, propLabel } from '../../i18n/labels';

export function ColumnFilterControl({
  dbId,
  view,
  propId,
  propType,
  options = [],
}: {
  dbId: PageId;
  view: ViewDef;
  propId: string;
  propType: PropType | 'title';
  options?: SelectOption[];
}) {
  const existing = view.filters.find((rule) => rule.prop === propId);
  const ops = filterOpsFor(propType === 'title' ? 'text' : propType);
  const [open, setOpen] = useState(Boolean(existing));
  const [draftOp, setDraftOp] = useState<FilterOp>(existing?.op ?? ops[0]!);
  const [draftValue, setDraftValue] = useState<string>(
    existing?.value === null || existing?.value === undefined ? '' : String(existing.value),
  );
  const activeOp = existing?.op ?? draftOp;
  const activeVal =
    existing !== undefined
      ? existing.value === null || existing.value === undefined
        ? ''
        : String(existing.value)
      : draftValue;
  const needsValue = !['empty', 'notEmpty', 'checked', 'unchecked'].includes(activeOp);

  const upsertFilter = (op: FilterOp, value: PropValue) => {
    updateView(dbId, view.id, (current) => {
      const idx = current.filters.findIndex((rule) => rule.prop === propId);
      const nextRule = { id: idx >= 0 ? current.filters[idx]!.id : newId(), prop: propId, op, value };
      const filters =
        idx >= 0
          ? current.filters.map((rule, i) => (i === idx ? nextRule : rule))
          : [...current.filters, nextRule];
      return { ...current, filters };
    });
  };

  const clearFilter = () => {
    setDraftValue('');
    updateView(dbId, view.id, (current) => ({
      ...current,
      filters: current.filters.filter((rule) => rule.prop !== propId),
    }));
  };

  return (
    <div className="db-col-filter-wrap">
      <button
        type="button"
        className={`button small${existing ? ' is-active' : ''}`}
        data-action="col-filter"
        aria-expanded={open}
        onClick={() => {
          const nextOpen = !open;
          setOpen(nextOpen);
          if (nextOpen && !existing && !needsValue) {
            upsertFilter(activeOp, null);
          }
        }}
      >
        <Filter size={13} /> {t('database.filter')}
      </button>
      {open && (
        <div className="db-col-filter" data-col-filter-panel="true">
          <select
            className="text-input small"
            data-action="col-filter-op"
            aria-label={t('database.condition')}
            value={activeOp}
            onChange={(event) => {
              const nextOp = event.target.value as FilterOp;
              setDraftOp(nextOp);
              const opNeedsValue = !['empty', 'notEmpty', 'checked', 'unchecked'].includes(nextOp);
              if (!opNeedsValue) {
                upsertFilter(nextOp, null);
              } else if (activeVal !== '') {
                const parsed = propType === 'number' ? Number(activeVal) : activeVal;
                upsertFilter(nextOp, parsed);
              } else if (existing) {
                upsertFilter(nextOp, existing.value);
              }
            }}
          >
            {ops.map((op) => (
              <option key={op} value={op}>
                {filterLabel(op)}
              </option>
            ))}
          </select>
          {needsValue &&
            (propType === 'select' || propType === 'multiSelect' ? (
              <select
                className="text-input small"
                data-action="col-filter-value"
                aria-label={t('database.value')}
                value={activeVal}
                onChange={(event) => {
                  const val = event.target.value;
                  setDraftValue(val);
                  if (val) upsertFilter(activeOp, val);
                  else clearFilter();
                }}
              >
                <option value="">{t('database.choose')}</option>
                {options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="text-input small"
                data-action="col-filter-value"
                aria-label={t('database.value')}
                type={propType === 'number' ? 'number' : propType === 'date' ? 'date' : 'text'}
                value={activeVal}
                onChange={(event) => {
                  const raw = event.target.value;
                  setDraftValue(raw);
                  if (raw === '') {
                    if (existing) clearFilter();
                    return;
                  }
                  const parsed = propType === 'number' ? Number(raw) : raw;
                  if (propType === 'number' && !Number.isFinite(parsed)) return;
                  upsertFilter(activeOp, parsed);
                }}
              />
            ))}
          {existing && (
            <button
              type="button"
              className="icon-button tiny"
              data-action="col-filter-clear"
              aria-label={t('database.removeFilter')}
              onClick={clearFilter}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// rename a property, change its type, options or how it shows. opened from a column, or from a page's
// properties, where there is no view to sort or hide in
export function PropertySettings({
  dbId,
  database,
  prop: opened,
  view,
  anchor,
  onInsertColumn,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  prop: PropDef;
  view?: ViewDef;
  anchor: HTMLElement;
  onInsertColumn?: (position: 'before' | 'after') => void;
  onClose: () => void;
}) {
  const state = useWorkspace();
  // the panel stays open while the property changes, so it reads the latest version of it
  const prop = database.properties.find((item) => item.id === opened.id) ?? opened;
  const impact = useMemo(
    () => inspectPropertyDeletionImpact(state, dbId, prop.id),
    [state, dbId, prop.id],
  );
  const changeType = (type: PropType) => {
    if (type === prop.type) return;
    const rows = rowsOf(state, dbId);
    const options =
      type === 'select' || type === 'multiSelect'
        ? prop.type === 'select' || prop.type === 'multiSelect'
          ? prop.options
          : optionsFromValues(
              prop,
              rows.map((row) => row.properties[prop.id] ?? null),
              newId,
            )
        : [];
    const next: PropDef = { ...prop, type, options };
    const commands: Command[] = [
      {
        type: 'database.set',
        id: dbId,
        now: Date.now(),
        database: {
          ...database,
          properties: database.properties.map((item) => (item.id === prop.id ? next : item)),
        },
      },
      ...rows.map<Command>((row) => ({
        type: 'page.setProperties',
        id: row.id,
        now: Date.now(),
        values: { [prop.id]: convertValue(prop, next, row.properties[prop.id] ?? null) },
      })),
    ];
    runAll(commands);
  };
  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.propertyAria', { name: prop.name })}
      className={`db-panel${prop.type === 'formula' ? ' is-wide' : ''}`}
    >
      <label className="field">
        <span>{t('database.name')}</span>
        <DraftInput
          type="text"
          label={t('page.propertyNamePlaceholder')}
          className="text-input small"
          value={prop.name}
          editable
          onCommit={(name) => {
            const clean = name.trim();
            if (
              !clean ||
              reservedPropertyName(clean) ||
              titleLabelConflicts(database, clean) ||
              database.properties.some(
                (item) => item.id !== prop.id && item.name.toLowerCase() === clean.toLowerCase(),
              )
            ) {
              toast(t('toasts.propNameEmptyOrUsed'), { tone: 'error' });
              return;
            }
            updateProp(dbId, prop.id, (current) => ({ ...current, name: clean }));
          }}
        />
      </label>
      <div className="field">
        <span>{t('database.type')}</span>
        <Select<PropType>
          label={t('database.type')}
          value={prop.type}
          options={PROP_TYPES.map((item) => ({ value: item, label: propLabel(item) }))}
          onChange={changeType}
        />
      </div>
      {(prop.type === 'number' || prop.type === 'formula') && (
        <div className="field">
          <span>{t('database.showAs')}</span>
          <div className="segmented" role="radiogroup" aria-label={t('database.showAs')}>
            {(
              [
                [undefined, t('database.typeNumber')],
                ['bar', t('database.progressBar')],
              ] as const
            ).map(([display, label]) => (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={prop.display === display}
                className={prop.display === display ? 'is-active' : ''}
                onClick={() =>
                  updateProp(dbId, prop.id, (current) => {
                    const { display: _old, ...rest } = current;
                    return display ? { ...rest, display } : rest;
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>
          {prop.display === 'bar' && (
            <label className="field-inline">
              <span>{t('database.outOf')}</span>
              <DraftInput
                type="number"
                label={t('database.outOf')}
                className="text-input small"
                value={String(prop.max ?? 100)}
                editable
                onCommit={(text) => {
                  const max = Number(text);
                  if (Number.isFinite(max) && max > 0)
                    updateProp(dbId, prop.id, (current) => ({ ...current, max }));
                }}
              />
            </label>
          )}
        </div>
      )}
      {prop.type === 'text' && (
        <label className="field-inline">
          <span>{t('database.wrapText')}</span>
          <Switch
            label={t('database.wrapText')}
            checked={prop.wrap === true}
            onChange={(wrap) =>
              updateProp(dbId, prop.id, (current) => {
                const { wrap: _old, ...rest } = current;
                return wrap ? { ...rest, wrap: true } : rest;
              })
            }
          />
        </label>
      )}
      {prop.type === 'formula' && <FormulaField dbId={dbId} prop={prop} database={database} />}
      {prop.type === 'formula' && (
        <>
          <label className="field-inline">
            <span>{t('database.notifyMe')}</span>
            <Switch
              label={t('database.notifyMe')}
              checked={prop.notify === true}
              onChange={(notify) =>
                updateProp(dbId, prop.id, (current) => {
                  const { notify: _old, notifyWhen: _when, ...rest } = current;
                  return notify
                    ? {
                        ...rest,
                        notify: true,
                        ...(current.notifyWhen ? { notifyWhen: current.notifyWhen } : {}),
                      }
                    : rest;
                })
              }
            />
          </label>
          {prop.notify && (
            <label className="field">
              <span>{t('database.notifyWhen')}</span>
              <DraftInput
                type="text"
                label={t('database.notifyWhen')}
                value={prop.notifyWhen ?? ''}
                editable
                placeholder={t('database.notifyWhenPlaceholder')}
                onCommit={(text) =>
                  updateProp(dbId, prop.id, (current) => {
                    const { notifyWhen: _old, ...rest } = current;
                    return text.trim() ? { ...rest, notifyWhen: text.trim() } : rest;
                  })
                }
              />
            </label>
          )}
        </>
      )}
      {prop.type === 'relation' && <RelationTarget dbId={dbId} prop={prop} />}
      {(prop.type === 'select' || prop.type === 'multiSelect') && (
        <ul className="db-prop-list">
          {prop.options.map((option) => (
            <li key={option.id}>
              <DraftInput
                type="text"
                label={t('database.optionName')}
                className="text-input small"
                value={option.name}
                editable
                onCommit={(name) =>
                  name.trim() &&
                  updateProp(dbId, prop.id, (current) => ({
                    ...current,
                    options: current.options.map((item) =>
                      item.id === option.id ? { ...item, name: name.trim() } : item,
                    ),
                  }))
                }
              />
              <Select<ColorName>
                label={t('editor.colour')}
                value={option.color}
                options={COLORS.map((color) => ({ value: color, label: colorLabel(color) }))}
                onChange={(color) =>
                  updateProp(dbId, prop.id, (current) => ({
                    ...current,
                    options: current.options.map((item) =>
                      item.id === option.id ? { ...item, color } : item,
                    ),
                  }))
                }
              />
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.deleteOptionAria', { name: option.name })}
                onClick={() =>
                  updateProp(dbId, prop.id, (current) => ({
                    ...current,
                    options: current.options.filter((item) => item.id !== option.id),
                  }))
                }
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {impact.hasDependencies && (
        <p className="db-dependency-alert" role="status" data-property-dependencies="true">
          {t('database.dependenciesPropertyWarning', {
            linked: impact.linkedViews.length,
            views: impact.sourceViews.length,
            formulas: impact.formulas.length,
          })}
        </p>
      )}
      {view && (
        <ColumnFilterControl
          dbId={dbId}
          view={view}
          propId={prop.id}
          propType={prop.type}
          options={prop.options}
        />
      )}
      <div className="popover-actions">
        {database.displayPropertyId === prop.id ? (
          <button
            type="button"
            className="button small is-active"
            data-action="col-display-property-restore"
            onClick={() => {
              setDisplayProperty(dbId, null);
            }}
          >
            <Eye size={13} /> {t('database.useTitleForDisplay')}
          </button>
        ) : (
          <button
            type="button"
            className="button small"
            data-action="col-set-display-property"
            onClick={() => {
              setDisplayProperty(dbId, prop.id);
            }}
          >
            <Eye size={13} /> {t('database.setDisplayColumn')}
          </button>
        )}
        {view && (
          <>
            <button
              type="button"
              className="button small"
              data-action="col-sort-asc"
              onClick={() => {
                updateView(dbId, view!.id, (current) => ({
                  ...current,
                  sorts: [{ prop: prop.id, dir: 'asc' }],
                }));
                onClose();
              }}
            >
              <ArrowUpAZ size={13} /> {t('database.sortAscending')}
            </button>
            <button
              type="button"
              className="button small"
              data-action="col-sort-desc"
              onClick={() => {
                updateView(dbId, view!.id, (current) => ({
                  ...current,
                  sorts: [{ prop: prop.id, dir: 'desc' }],
                }));
                onClose();
              }}
            >
              <ArrowDownAZ size={13} /> {t('database.sortDescending')}
            </button>
            {onInsertColumn && (
              <>
                <button
                  type="button"
                  className="button small"
                  data-action="col-insert-left"
                  onClick={() => onInsertColumn('before')}
                >
                  <Plus size={13} /> {t('database.insertColumnBefore')}
                </button>
                <button
                  type="button"
                  className="button small"
                  data-action="col-insert-right"
                  onClick={() => onInsertColumn('after')}
                >
                  <Plus size={13} /> {t('database.insertColumnAfter')}
                </button>
              </>
            )}
            <button
              type="button"
              className="button small"
              data-action="col-hide"
              onClick={() => {
                updateView(dbId, view!.id, (current) => ({
                  ...current,
                  hidden: [...current.hidden, prop.id],
                }));
                onClose();
              }}
            >
              <EyeOff size={13} /> {t('database.hide')}
            </button>
          </>
        )}
        <button
          type="button"
          className="button small"
          data-action="col-duplicate-empty"
          onClick={() => {
            if (duplicateProperty(dbId, prop.id, false, t('database.copySuffix'))) onClose();
          }}
        >
          <Copy size={13} /> {t('database.duplicateColumnEmpty')}
        </button>
        {prop.type !== 'formula' && (
          <button
            type="button"
            className="button small"
            data-action="col-duplicate-values"
            onClick={() => {
              if (duplicateProperty(dbId, prop.id, true, t('database.copySuffix'))) onClose();
            }}
          >
            <Copy size={13} /> {t('database.duplicateColumnValues')}
          </button>
        )}
        <button
          type="button"
          className="button small danger"
          onClick={() => {
            const performDelete = () => {
              updateDatabase(dbId, (current) => {
                const { displayPropertyId: currentDisplay, ...rest } = current;
                return {
                  ...rest,
                  ...(currentDisplay && currentDisplay !== prop.id
                    ? { displayPropertyId: currentDisplay }
                    : {}),
                  properties: current.properties.filter((item) => item.id !== prop.id),
                  views: current.views.map((item) => ({
                    ...item,
                    filters: item.filters.filter((rule) => rule.prop !== prop.id),
                    sorts: item.sorts.filter((sort) => sort.prop !== prop.id),
                    hidden: item.hidden.filter((id) => id !== prop.id),
                    columns: item.columns?.filter((id) => id !== prop.id),
                    groupBy: item.groupBy === prop.id ? null : item.groupBy,
                    dateProp: item.dateProp === prop.id ? null : item.dateProp,
                    endProp: item.endProp === prop.id ? null : item.endProp,
                  })),
                };
              });
              onClose();
            };
            if (!impact.hasDependencies) {
              performDelete();
              return;
            }
            const summary = [
              ...impact.linkedViews.map((item) => `${item.pageTitle} → ${item.title || item.viewId}`),
              ...impact.sourceViews.map((item) => item.viewName),
              ...impact.formulas.map((item) => item.propertyName),
            ].join(', ');
            confirmAction({
              title: t('database.dependenciesPropertyDeleteConfirmTitle', { name: prop.name }),
              body: t('database.dependenciesPropertyDeleteConfirmBody', { summary }),
              confirmLabel: t('common.delete'),
              danger: true,
              onConfirm: performDelete,
            });
          }}
        >
          <Trash2 size={13} /> {t('common.delete')}
        </button>
      </div>
    </Popover>
  );
}

// the formula language's functions, by their names in formulas, which stay the same in every language
const FORMULA_FUNCTIONS =
  'if, empty, round, floor, ceil, abs, min, max, sum, length, concat, join, upper, lower, contains, replace, slice, today, now, dateAdd, dateBetween, year, month, day, rollup';

// which pages a relation picks from: any page, or the rows of one database, this one or another
function RelationTarget({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const state = useWorkspace();
  const databases = Object.values(state.pages)
    .filter((page) => page.kind === 'database' && page.trashedAt === null)
    .sort((a, b) => displayTitle(a).localeCompare(displayTitle(b)));
  return (
    <label className="field">
      <span>{t('database.relationTo')}</span>
      <Select<string>
        label={t('database.relationTo')}
        value={prop.relation ?? ''}
        options={[
          { value: '', label: t('database.relationAnyPage') },
          ...databases.map((page) => ({
            value: page.id,
            label:
              page.id === dbId
                ? t('database.relationThisDatabase', { title: displayTitle(page) })
                : displayTitle(page),
          })),
        ]}
        onChange={(relation) =>
          updateProp(dbId, prop.id, (current) => {
            const { relation: _old, ...rest } = current;
            return relation ? { ...rest, relation } : rest;
          })
        }
      />
    </label>
  );
}

const FORMULA_EXAMPLES = [
  'prop("Price") * prop("Count")',
  'rollup("Tasks", "Done", "percentChecked")',
  'if(prop("Done"), "✅", "⏳")',
  'dateBetween(prop("Due"), today(), "days")',
  'concat(prop("Name"), " · ", prop("Status"))',
];

// the expression a formula property runs, checked against the first row as you type
function FormulaField({ dbId, prop, database }: { dbId: PageId; prop: PropDef; database: DatabaseDef }) {
  const [draft, setDraft] = useState(prop.formula ?? '');
  const state = useWorkspace();
  const sample = rowsOf(state, dbId)[0];
  const preview = sample ? formulaResult(sample, { ...prop, formula: draft }, database) : null;
  const save = () => {
    if (draft !== (prop.formula ?? ''))
      updateProp(dbId, prop.id, (current) => ({ ...current, formula: draft }));
  };
  return (
    <div className="field formula-field">
      <span>{t('slash.items.math.title')}</span>
      <textarea
        className="text-input small formula-input"
        spellCheck={false}
        value={draft}
        placeholder='prop("Price") * prop("Count")'
        aria-label={t('slash.items.math.title')}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            save();
          }
        }}
      />
      {preview?.error ? (
        <span className="formula-error">{preview.error}</span>
      ) : preview && draft.trim() ? (
        <span className="muted small">
          {tr('database.firstRow', {
            value: <strong>{formatValue(prop, preview.value) || t('database.emptyValue')}</strong>,
          })}
        </span>
      ) : null}
      <details className="formula-help">
        <summary>{t('database.howFormulasWork')}</summary>
        <p className="muted small">
          {tr('database.formulaHelp', {
            prop: <code>prop("Name")</code>,
            maths: <code>+ - * / ^</code>,
            compare: <code>&gt; == !=</code>,
            and: <code>and</code>,
            or: <code>or</code>,
            not: <code>not</code>,
            functions: FORMULA_FUNCTIONS,
          })}
        </p>
        <ul className="formula-examples">
          {FORMULA_EXAMPLES.map((example) => (
            <li key={example}>
              <button type="button" className="link-button" onClick={() => setDraft(example)}>
                <code>{example}</code>
              </button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
