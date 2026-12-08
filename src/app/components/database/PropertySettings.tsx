import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { ArrowDownAZ, ArrowUpAZ, Copy, Eye, EyeOff, Filter, Info, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { filterOpsFor, rowsOf, withViewHiddenColumns } from '../../../core/database';
import { inspectPropertyDeletionImpact } from '../../../core/databaseDependencies';
import {
  formatDateTimeForInput,
  formatDurationInput,
  isTimeZoneEligiblePropType,
  isValidCivilDate,
  parseDateTimeInput,
  parseDurationInput,
  validateDurationValue,
} from '../../../core/dateTimeDuration';
import {
  COLORS,
  displayTitle,
  DURATION_UNITS,
  isCalculatedProperty,
  isCalculatedScalarType,
  MAX_PROP_DESCRIPTION_LENGTH,
} from '../../../core/model';
import type {
  ColorName,
  DatabaseDef,
  DurationUnit,
  FilterOp,
  NumberDisplayMode,
  NumberNegativeStyle,
  PageId,
  PropDef,
  PropType,
  PropValue,
  RelationLimit,
  SelectOption,
  ViewDef,
} from '../../../core/model';
import { planPropertyConversion, previewPropertyConversion } from '../../../core/propertyConversion';
import { validateNumericConstraint } from '../../../core/numberFormatting';
import { inspectInverseRelation } from '../../../core/relations';
import { isEffectivelyTrashed, livePages } from '../../../core/tree';
import { isVaultFilePropType, isVaultImageFile, validateVaultFilePath, vaultFileLabel } from '../../../core/vaultFiles';
import { reservedPropertyName } from '../../../core/vault/pageFile';
import { newId } from '../../platform/files';
import { confirmAction, toast } from '../../ui';
import {
  getSession,
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  runAll,
  subscribeWorkspaceSession,
  useWorkspace,
} from '../../workspace';
import { Popover } from '../Popover';
import { Select } from '../Select';
import { Switch } from '../primitives';
import {
  duplicateProperty,
  deletePropertyWithCleanup,
  enableInverseRelation,
  setDisplayProperty,
  titleLabelConflicts,
  unlinkInverseRelation,
  updateProp,
  updateRelationSettings,
  updateView,
} from './data';
import {
  currencyCatalog,
  localeCatalog,
  propertyTypeOptions,
  timeZoneCatalog,
  withCurrentCatalogOption,
} from './formatCatalogs';
import { PropertyIconPicker } from './PropertyIconPicker';
import { DraftInput, VaultFilePicker } from './PropertyValue';
import { FooterCalculationSettings } from './FooterCalculationSettings';
import { FormulaEditor, MAX_FORMULA_LENGTH } from './FormulaEditor';
import { bindFormulaReferences } from '../../../core/formulaBindings';
import { adjustFormulaBindings } from './formulaEditorModel';
import { dateLocale, t } from '../../i18n';
import { colorLabel, filterLabel, propLabel } from '../../i18n/labels';

/** Keyboard-accessible info icon button that toggles a property's description tooltip/popover. */
export function ColumnDescription({
  propId,
  propName,
  description,
}: {
  propId: string;
  propName: string;
  description: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !tooltipRef.current) return;
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    const place = () => {
      void computePosition(trigger, tooltip, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8, crossAxis: true })],
      }).then(({ x, y }) => {
        tooltip.style.left = `${x}px`;
        tooltip.style.top = `${y}px`;
      });
    };
    place();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || tooltipRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-button tiny db-header-info${open ? ' is-active' : ''}`}
        data-action="col-description-trigger"
        data-prop-id={propId}
        aria-label={t('database.descriptionFor', { name: propName })}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            setOpen((prev) => !prev);
          } else if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <Info size={13} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            className="popover floating-layer db-header-description-popover"
            data-prop-description-popover={propId}
          >
            {description}
          </div>,
          document.querySelector('main') ?? document.body,
        )}
    </>
  );
}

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
  onRequestFormat,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  prop: PropDef;
  view?: ViewDef;
  anchor: HTMLElement;
  onInsertColumn?: (position: 'before' | 'after') => void;
  onRequestFormat?: (propId: string) => void;
  onClose: () => void;
}) {
  const state = useWorkspace();
  const session = getSession();
  // the panel stays open while the property changes, so it reads the latest version of it
  const prop = database.properties.find((item) => item.id === opened.id) ?? opened;
  const impact = useMemo(
    () => inspectPropertyDeletionImpact(state, dbId, prop.id),
    [state, dbId, prop.id],
  );
  const [pendingTargetType, setPendingTargetType] = useState<PropType | null>(null);
  const [ackLoss, setAckLoss] = useState(false);

  const locale = dateLocale();
  const typeOptions = useMemo(() => propertyTypeOptions(), []);
  const currencyOptions = useMemo(
    () => withCurrentCatalogOption(currencyCatalog(locale), prop.currency ?? ''),
    [locale, prop.currency],
  );
  const localeOptions = useMemo(
    () => withCurrentCatalogOption(localeCatalog(locale), prop.locale ?? ''),
    [locale, prop.locale],
  );
  const timeZoneOptions = useMemo(
    () => withCurrentCatalogOption(timeZoneCatalog(), prop.timezone ?? ''),
    [prop.timezone],
  );

  const protectedRowIds = useMemo(() => {
    const ids = new Set<PageId>(session.unreadable);
    for (const id of session.protectedReasons.keys()) ids.add(id);
    return ids;
  }, [session.unreadable, session.protectedReasons]);

  const conversionPreview = useMemo(() => {
    if (!pendingTargetType || pendingTargetType === prop.type) return null;
    return previewPropertyConversion({
      state,
      databaseId: dbId,
      sourceProp: prop,
      targetType: pendingTargetType,
      rows: rowsOf(state, dbId),
      newId,
      protectedDatabase: protectedRowIds.has(dbId),
      protectedRowIds,
    });
  }, [pendingTargetType, prop, state, dbId, protectedRowIds]);

  const applyConversion = () => {
    if (!pendingTargetType || pendingTargetType === prop.type) return;
    const plan = planPropertyConversion({
      state,
      databaseId: dbId,
      propertyId: prop.id,
      targetType: pendingTargetType,
      newId,
      now: Date.now(),
      confirmLoss: ackLoss,
      protectedDatabase: protectedRowIds.has(dbId),
      protectedRowIds,
    });
    if (!plan.ok) {
      toast(plan.reason, { tone: 'error' });
      return;
    }
    if (runAll(plan.commands).ok) {
      setPendingTargetType(null);
      setAckLoss(false);
    }
  };

  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.propertyAria', { name: prop.name })}
      className={`db-panel${prop.type === 'formula' || prop.fillMode === 'calculated' ? ' is-wide' : ''}`}
    >
      <label className="field">
        <span>{t('database.name')}</span>
        <DraftInput
          type="text"
          label={t('page.propertyNamePlaceholder')}
          className="text-input small"
          value={prop.name}
          editable
          historyContext={{ kind: 'database', databaseId: dbId }}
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
        <span>{t('database.icon')}</span>
        <PropertyIconPicker
          value={prop.icon}
          onChange={(icon) =>
            updateProp(dbId, prop.id, (current) => {
              const { icon: _old, ...rest } = current;
              return icon ? { ...rest, icon } : rest;
            })
          }
        />
      </div>
      <DescriptionField
        key={`desc:${prop.id}:${prop.description ?? ''}`}
        prop={prop}
        onCommit={(description) =>
          updateProp(dbId, prop.id, (current) => {
            const { description: _old, ...rest } = current;
            return description ? { ...rest, description } : rest;
          })
        }
      />
      <div className="field">
        <span>{t('database.type')}</span>
        <Select<PropType>
          label={t('database.type')}
          value={pendingTargetType ?? prop.type}
          options={typeOptions}
          searchable
          dataAction="prop-type-select"
          onChange={(nextType) => {
            if (nextType === prop.type) {
              setPendingTargetType(null);
              setAckLoss(false);
              return;
            }
            setPendingTargetType(nextType);
            setAckLoss(false);
          }}
        />
      </div>
      {conversionPreview && (
        <section
          className="db-conversion-preview"
          data-conversion-preview="true"
          aria-label={t('database.conversionPreviewTitle', {
            from: propLabel(prop.type),
            to: propLabel(conversionPreview.targetType),
          })}
        >
          <strong className="db-conversion-title">
            {t('database.conversionPreviewTitle', {
              from: propLabel(prop.type),
              to: propLabel(conversionPreview.targetType),
            })}
          </strong>
          <div className="db-conversion-counts">
            <span data-conversion-count="converted">
              {t('database.conversionConvertedCount', { count: conversionPreview.convertedCount })}
            </span>
            <span data-conversion-count="empty">
              {t('database.conversionEmptyCount', { count: conversionPreview.emptyCount })}
            </span>
            <span data-conversion-count="incompatible">
              {t('database.conversionIncompatibleCount', { count: conversionPreview.incompatibleCount })}
            </span>
          </div>
          {conversionPreview.samples.length > 0 && (
            <ul className="db-conversion-samples">
              {conversionPreview.samples.map((sample) => (
                <li key={sample.rowId} data-conversion-sample-status={sample.status}>
                  <span className="db-conversion-sample-row">{sample.rowTitle}:</span>{' '}
                  <code>{sample.beforeLabel}</code> →{' '}
                  <code>
                    {sample.status === 'incompatible' && !sample.afterLabel
                      ? t('database.conversionSampleLost')
                      : sample.afterLabel || t('database.conversionSampleLost')}
                  </code>
                </li>
              ))}
            </ul>
          )}
          {conversionPreview.impact?.hasDependencies && (
            <p className="db-conversion-impact" role="status" data-conversion-impact="true">
              {t('database.conversionImpactNote', {
                linked: conversionPreview.impact.linkedViews.length,
                views: conversionPreview.impact.sourceViews.length,
                formulas: conversionPreview.impact.formulas.length,
              })}
            </p>
          )}
          {!conversionPreview.canApply && (
            <p className="field-error" role="alert" data-conversion-blocker={conversionPreview.blocker ?? ''}>
              {conversionPreview.blocker === 'protected'
                ? t('database.conversionBlockedProtected')
                : t('database.conversionBlockedAllIncompatible')}
            </p>
          )}
          {conversionPreview.canApply && conversionPreview.requiresConfirmation && (
            <label className="db-conversion-ack">
              <input
                type="checkbox"
                data-action="prop-convert-ack-loss"
                checked={ackLoss}
                onChange={(event) => setAckLoss(event.target.checked)}
              />
              <span>
                {t('database.conversionAckLoss', { count: conversionPreview.incompatibleCount })}
              </span>
            </label>
          )}
          <div className="db-conversion-actions">
            <button
              type="button"
              className="button small"
              data-action="prop-convert-cancel"
              onClick={() => {
                setPendingTargetType(null);
                setAckLoss(false);
              }}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="button small primary"
              data-action="prop-convert-confirm"
              disabled={
                !conversionPreview.canApply || (conversionPreview.requiresConfirmation && !ackLoss)
              }
              onClick={applyConversion}
            >
              {t('database.conversionApply')}
            </button>
          </div>
        </section>
      )}
      <RowDefaultSettings dbId={dbId} prop={prop} />
      {(prop.type === 'number' || (prop.type === 'formula' && prop.formulaResultType !== 'date')) && (
        <>
          <div className="field">
            <span>{t('database.showAs')}</span>
            <div className="segmented" role="radiogroup" aria-label={t('database.showAs')}>
              {(
                [
                  [undefined, t('database.typeNumber')],
                  ['currency', t('database.currency')],
                  ['percent', t('database.percent')],
                  ['bar', t('database.progressBar')],
                  ['scale', t('database.scale')],
                ] as ReadonlyArray<readonly [undefined | NumberDisplayMode, string]>
              ).map(([display, label]) => (
                <button
                  key={label}
                  type="button"
                  role="radio"
                  aria-checked={prop.display === display}
                  className={prop.display === display ? 'is-active' : ''}
                  onClick={() =>
                    updateProp(dbId, prop.id, (current) => {
                      const { display: _old, currency: _curr, ...rest } = current;
                      if (display === 'currency') {
                        return {
                          ...rest,
                          display: 'currency',
                          currency: current.currency ?? 'USD',
                        };
                      }
                      if (display) {
                        return { ...rest, display };
                      }
                      return rest;
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {(prop.display === 'currency' || prop.currency) && (
            <div className="field">
              <span>{t('database.currencyCode')}</span>
              <Select<string>
                label={t('database.currencyCode')}
                value={prop.currency ?? 'USD'}
                options={currencyOptions}
                placeholder={t('database.selectCurrency')}
                searchable
                dataAction="prop-currency-select"
                footer={{
                  label: t('database.useDefaultCurrency'),
                  onSelect: () =>
                    updateProp(dbId, prop.id, (current) => {
                      const { display: _old, currency: _curr, ...rest } = current;
                      return rest;
                    }),
                }}
                onChange={(currency) =>
                  updateProp(dbId, prop.id, (current) => ({
                    ...current,
                    display: 'currency',
                    currency,
                  }))
                }
              />
            </div>
          )}
          <div className="db-number-grid">
            <label className="field">
              <span>{t('database.precision')}</span>
              <select
                className="text-input small"
                data-action="prop-precision-select"
                aria-label={t('database.precision')}
                value={prop.precision === undefined ? '' : String(prop.precision)}
                onChange={(event) => {
                  const raw = event.target.value;
                  updateProp(dbId, prop.id, (current) => {
                    const { precision: _old, ...rest } = current;
                    if (raw === '') return rest;
                    const parsed = Number(raw);
                    return Number.isInteger(parsed) && parsed >= 0 && parsed <= 20
                      ? { ...rest, precision: parsed }
                      : rest;
                  });
                }}
              >
                <option value="">{t('database.precisionAuto')}</option>
                {[
                  0,
                  1,
                  2,
                  3,
                  4,
                  5,
                  6,
                  8,
                  10,
                  ...(prop.precision !== undefined &&
                  ![0, 1, 2, 3, 4, 5, 6, 8, 10].includes(prop.precision)
                    ? [prop.precision]
                    : []),
                ].map((digits) => (
                  <option key={digits} value={String(digits)}>
                    {digits}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>{t('database.negativeFormat')}</span>
              <select
                className="text-input small"
                data-action="prop-negative-style"
                aria-label={t('database.negativeFormat')}
                value={prop.negativeStyle ?? 'minus'}
                onChange={(event) => {
                  const next = event.target.value as NumberNegativeStyle;
                  updateProp(dbId, prop.id, (current) => {
                    const { negativeStyle: _old, ...rest } = current;
                    return next === 'parentheses' ? { ...rest, negativeStyle: 'parentheses' } : rest;
                  });
                }}
              >
                <option value="minus">{t('database.minusSign')}</option>
                <option value="parentheses">{t('database.parentheses')}</option>
              </select>
            </label>
          </div>
          <div className="field">
            <span>{t('database.numberLocale')}</span>
            <Select<string>
              label={t('database.numberLocale')}
              value={prop.locale ?? null}
              options={localeOptions}
              placeholder={t('database.selectNumberLocale')}
              searchable
              dataAction="prop-locale-select"
              footer={
                prop.locale
                  ? {
                      label: t('database.useDefaultLocale'),
                      onSelect: () =>
                        updateProp(dbId, prop.id, (current) => {
                          const { locale: _old, ...rest } = current;
                          return rest;
                        }),
                    }
                  : undefined
              }
              onChange={(nextLocale) =>
                updateProp(dbId, prop.id, (current) => ({
                  ...current,
                  locale: nextLocale,
                }))
              }
            />
          </div>
          <div className="db-number-grid">
            <label className="field">
              <span>{t('database.minimum')}</span>
              <DraftInput
                key={`min:${prop.id}:${prop.min ?? ''}`}
                type="number"
                label={t('database.minimum')}
                dataAction="prop-min"
                className="text-input small"
                value={prop.min === undefined ? '' : String(prop.min)}
                placeholder={
                  prop.display === 'bar' ? '0' : prop.display === 'scale' ? '1' : t('database.none')
                }
                editable
                historyContext={{ kind: 'database', databaseId: dbId }}
                onCommit={(text) => {
                  const trimmed = text.trim();
                  if (!trimmed) {
                    updateProp(dbId, prop.id, (current) => {
                      const { min: _old, ...rest } = current;
                      return rest;
                    });
                    return;
                  }
                  const min = Number(trimmed);
                  if (!Number.isFinite(min)) return;
                  if (prop.max !== undefined && min > prop.max) {
                    toast(t('database.minExceedsMax'), { tone: 'error' });
                    return;
                  }
                  updateProp(dbId, prop.id, (current) => ({ ...current, min }));
                }}
              />
            </label>
            <label className="field">
              <span>{t('database.maximum')}</span>
              <DraftInput
                key={`max:${prop.id}:${prop.max ?? ''}`}
                type="number"
                label={t('database.maximum')}
                dataAction="prop-max"
                className="text-input small"
                value={prop.max === undefined ? '' : String(prop.max)}
                placeholder={
                  prop.display === 'bar' ? '100' : prop.display === 'scale' ? '5' : t('database.none')
                }
                editable
                historyContext={{ kind: 'database', databaseId: dbId }}
                onCommit={(text) => {
                  const trimmed = text.trim();
                  if (!trimmed) {
                    updateProp(dbId, prop.id, (current) => {
                      const { max: _old, ...rest } = current;
                      return rest;
                    });
                    return;
                  }
                  const max = Number(trimmed);
                  if (!Number.isFinite(max)) return;
                  if (prop.min !== undefined && max < prop.min) {
                    toast(t('database.minExceedsMax'), { tone: 'error' });
                    return;
                  }
                  if (prop.display === 'bar' && prop.min === undefined && max <= 0) {
                    toast(t('database.barMaxPositive'), { tone: 'error' });
                    return;
                  }
                  updateProp(dbId, prop.id, (current) => ({ ...current, max }));
                }}
              />
            </label>
            <label className="field">
              <span>{t('database.step')}</span>
              <DraftInput
                key={`step:${prop.id}:${prop.step ?? ''}`}
                type="number"
                label={t('database.step')}
                dataAction="prop-step"
                className="text-input small"
                value={prop.step === undefined ? '' : String(prop.step)}
                placeholder={prop.display === 'scale' ? '1' : t('database.none')}
                editable
                historyContext={{ kind: 'database', databaseId: dbId }}
                onCommit={(text) => {
                  const trimmed = text.trim();
                  if (!trimmed) {
                    updateProp(dbId, prop.id, (current) => {
                      const { step: _old, ...rest } = current;
                      return rest;
                    });
                    return;
                  }
                  const step = Number(trimmed);
                  if (!Number.isFinite(step) || step <= 0) {
                    toast(t('database.stepPositive'), { tone: 'error' });
                    return;
                  }
                  updateProp(dbId, prop.id, (current) => ({ ...current, step }));
                }}
              />
            </label>
          </div>
        </>
      )}
      {isTimeZoneEligiblePropType(prop.type) && (
        <div className="field">
          <span>{t('database.timeZone')}</span>
          <Select<string>
            label={t('database.timeZone')}
            value={prop.timezone ?? null}
            options={timeZoneOptions}
            placeholder={t('database.selectTimeZone')}
            searchable
            dataAction="prop-timezone-select"
            footer={
              prop.timezone
                ? {
                    label: t('database.useDefaultTimeZone'),
                    onSelect: () =>
                      updateProp(dbId, prop.id, (current) => {
                        const { timezone: _old, ...rest } = current;
                        return rest;
                      }),
                  }
                : undefined
            }
            onChange={(timezone) =>
              updateProp(dbId, prop.id, (current) => ({
                ...current,
                timezone,
              }))
            }
          />
        </div>
      )}
      {prop.type === 'duration' && (
        <label className="field">
          <span>{t('database.durationUnit')}</span>
          <select
            className="text-input small"
            aria-label={t('database.durationUnit')}
            data-action="prop-duration-unit-select"
            value={prop.durationUnit ?? ''}
            onChange={(event) => {
              const raw = event.target.value;
              updateProp(dbId, prop.id, (current) => {
                const { durationUnit: _old, ...rest } = current;
                return DURATION_UNITS.includes(raw as DurationUnit)
                  ? { ...rest, durationUnit: raw as DurationUnit }
                  : rest;
              });
            }}
          >
            <option value="">{t('database.durationAuto')}</option>
            <option value="seconds">{t('database.durationSeconds')}</option>
            <option value="minutes">{t('database.durationMinutes')}</option>
            <option value="hours">{t('database.durationHours')}</option>
            <option value="days">{t('database.durationDays')}</option>
          </select>
        </label>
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
      {(prop.type === 'formula' ||
        ((isCalculatedScalarType(prop.type) || prop.type === 'relation') && prop.fillMode === 'calculated')) && (
        <FormulaEditor dbId={dbId} prop={prop} database={database} />
      )}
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
                historyContext={{ kind: 'database', databaseId: dbId }}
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
                historyContext={{ kind: 'database', databaseId: dbId }}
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
      {view?.type === 'table' && (
        <FooterCalculationSettings
          dbId={dbId}
          view={view}
          columnId={prop.id}
          columnName={prop.name}
          columnType={prop.type}
          formulaResultType={prop.formulaResultType}
          calculated={prop.fillMode === 'calculated'}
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
            {view.type === 'table' && onRequestFormat && (
              <button
                type="button"
                className="button small"
                data-action="col-conditional-format"
                onClick={() => onRequestFormat(prop.id)}
              >
                {t('database.conditionalFormatting')}
              </button>
            )}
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
                updateView(dbId, view!.id, (current) =>
                  withViewHiddenColumns(current, [...current.hidden, prop.id], database.properties),
                );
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
        {!isCalculatedProperty(prop) && (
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
              if (deletePropertyWithCleanup(dbId, prop.id)) onClose();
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

const ROW_DEFAULT_TYPES = new Set<PropType>([
  'text',
  'richText',
  'url',
  'email',
  'phone',
  'number',
  'checkbox',
  'date',
  'datetime',
  'duration',
  'select',
  'multiSelect',
  'file',
  'image',
  'relation',
]);

function RowDefaultSettings({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const supportsDefault = ROW_DEFAULT_TYPES.has(prop.type);
  const supportsCalculated = isCalculatedScalarType(prop.type) || prop.type === 'relation';
  if (!supportsDefault && !supportsCalculated) return null;
  const mode = prop.fillMode === 'calculated' ? 'calculated' : prop.fillMode === 'default' ? 'default' : 'manual';
  const source = prop.defaultRelationRowIds !== undefined
    ? 'relation'
    : prop.defaultSequence ? 'sequence'
      : prop.defaultFormula !== undefined ? 'formula'
        : prop.type === 'relation' && prop.defaultValue === undefined ? 'relation' : 'literal';
  const defaultSources = prop.type === 'relation'
    ? [
        ...(prop.defaultValue !== undefined ? ['literal' as const] : []),
        ...(prop.defaultFormula !== undefined ? ['formula' as const] : []),
        'relation' as const,
      ]
    : [
        'literal' as const,
        ...(supportsCalculated ? ['formula' as const] : []),
        ...(prop.type === 'number' ? ['sequence' as const] : []),
      ];
  const modes = [
    'manual',
    ...(supportsDefault ? ['default'] : []),
    ...(supportsCalculated ? ['calculated'] : []),
  ] as const;
  return (
    <section className="field" data-row-default-settings={prop.id}>
      <span>{t('database.fillMode')}</span>
      <div className="segmented" role="radiogroup" aria-label={t('database.fillMode')}>
        {modes.map((next) => (
          <button
            key={next}
            type="button"
            role="radio"
            data-action={`prop-fill-mode-${next}`}
            disabled={next === 'calculated' && prop.type === 'relation' && Boolean(prop.inversePropertyId)}
            aria-checked={mode === next}
            className={mode === next ? 'is-active' : ''}
            onClick={() => {
              if (next === 'calculated' && prop.type === 'relation' && prop.inversePropertyId) return;
              updateProp(dbId, prop.id, (current) => {
                if (next === 'default') return { ...current, fillMode: 'default' };
                if (next === 'calculated') {
                  const { defaultRelationRowIds: _defaultRelationRowIds, ...rest } = current;
                  return {
                    ...rest,
                    fillMode: 'calculated',
                    formula: current.formula ?? '',
                    formulaBindings: current.formulaBindings ?? [],
                  };
                }
                const {
                  fillMode: _fillMode,
                  defaultValue: _defaultValue,
                  defaultFormula: _defaultFormula,
                  defaultFormulaBindings: _defaultFormulaBindings,
                  defaultSequence: _defaultSequence,
                  defaultRelationRowIds: _defaultRelationRowIds,
                  ...rest
                } = current;
                return rest;
              });
            }}
          >
            {t(next === 'default' ? 'database.defaultMode' : next === 'calculated' ? 'database.calculatedMode' : 'database.manual')}
          </button>
        ))}
      </div>
      {mode === 'default' && (
        <>
          <span>{t('database.defaultSource')}</span>
          <div className="segmented" role="radiogroup" aria-label={t('database.defaultSource')}>
            {defaultSources.map((next) => (
              <button
                key={next}
                type="button"
                role="radio"
                data-action={`prop-default-source-${next}`}
                aria-checked={source === next}
                className={source === next ? 'is-active' : ''}
                onClick={() =>
                  updateProp(dbId, prop.id, (current) => {
                    if (next === 'sequence') {
                      const { defaultValue: _defaultValue, defaultFormula: _defaultFormula,
                        defaultFormulaBindings: _defaultFormulaBindings,
                        defaultRelationRowIds: _defaultRelationRowIds, ...rest } = current;
                      return {
                        ...rest,
                        fillMode: 'default',
                        defaultSequence: current.defaultSequence ?? {
                          start: current.sequenceNext ?? 0,
                          increment: 1,
                        },
                      };
                    }
                    if (next === 'relation') {
                      const {
                        defaultValue: _defaultValue,
                        defaultFormula: _defaultFormula,
                        defaultFormulaBindings: _defaultFormulaBindings,
                        defaultSequence: _defaultSequence,
                        ...rest
                      } = current;
                      return {
                        ...rest,
                        fillMode: 'default',
                        defaultRelationRowIds: current.defaultRelationRowIds ?? [],
                      };
                    }
                    if (next === 'formula') {
                      const { defaultValue: _defaultValue, defaultSequence: _defaultSequence,
                        defaultRelationRowIds: _defaultRelationRowIds, ...rest } = current;
                      return {
                        ...rest,
                        fillMode: 'default',
                        defaultFormula: current.defaultFormula ?? '',
                        defaultFormulaBindings: current.defaultFormulaBindings ?? [],
                      };
                    }
                    const {
                      defaultFormula: _defaultFormula,
                      defaultFormulaBindings: _defaultFormulaBindings,
                      defaultSequence: _defaultSequence,
                      defaultRelationRowIds: _defaultRelationRowIds,
                      ...rest
                    } = current;
                    return { ...rest, fillMode: 'default' };
                  })
                }
              >
                {t(
                  next === 'formula'
                    ? 'database.typeFormula'
                    : next === 'sequence'
                      ? 'database.sequence'
                      : next === 'relation'
                        ? 'database.relation'
                        : 'database.literal',
                )}
              </button>
            ))}
          </div>
          {source === 'sequence' ? (
            <RowDefaultSequence dbId={dbId} prop={prop} />
          ) : source === 'relation' ? (
            <RowDefaultRelation dbId={dbId} prop={prop} />
          ) : source === 'literal' ? (
            <RowDefaultLiteral dbId={dbId} prop={prop} />
          ) : (
            <RowDefaultFormula key={`${prop.id}:${prop.defaultFormula ?? ''}`} dbId={dbId} prop={prop} />
          )}
        </>
      )}
    </section>
  );
}

function RowDefaultSequence({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const sequence = prop.defaultSequence ?? { start: prop.sequenceNext ?? 0, increment: 1 };
  const set = (key: 'start' | 'increment', text: string) => {
    const value = Number(text);
    if (!text.trim() || !Number.isFinite(value) || (key === 'increment' && value <= 0)) {
      toast(t('database.invalidSequence'), { tone: 'error' });
      return;
    }
    updateProp(dbId, prop.id, (current) => ({
      ...current,
      fillMode: 'default',
      defaultSequence: {
        ...(current.defaultSequence ?? { start: current.sequenceNext ?? 0, increment: 1 }),
        [key]: value,
      },
    }));
  };
  return (
    <div className="field-grid">
      <DraftInput
        label={t('database.sequenceStart')}
        type="number"
        dataAction="prop-sequence-start"
        className="text-input small"
        value={String(sequence.start)}
        editable
        historyContext={{ kind: 'database', databaseId: dbId }}
        onCommit={(text) => set('start', text)}
      />
      <DraftInput
        label={t('database.sequenceIncrement')}
        type="number"
        dataAction="prop-sequence-increment"
        className="text-input small"
        value={String(sequence.increment)}
        editable
        historyContext={{ kind: 'database', databaseId: dbId }}
        onCommit={(text) => set('increment', text)}
      />
      <small className="muted">{t('database.sequenceHelp')}</small>
    </div>
  );
}

function RowDefaultLiteral({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const value = prop.defaultValue;
  const setValue = (next: PropValue | undefined) =>
    updateProp(dbId, prop.id, (current) => {
      if (next === undefined) {
        const { defaultValue: _defaultValue, ...rest } = current;
        return rest;
      }
      return { ...current, defaultValue: next };
    });
  const label = t('database.defaultValue');

  if (isVaultFilePropType(prop.type)) {
    return <RowDefaultFile dbId={dbId} prop={prop} label={label} />;
  }

  if (prop.type === 'checkbox') {
    return (
      <label className="field">
        <span>{label}</span>
        <select
          className="text-input small"
          data-action="prop-default-value"
          aria-label={label}
          value={value === true ? 'true' : value === false ? 'false' : ''}
          onChange={(event) =>
            setValue(event.target.value === '' ? undefined : event.target.value === 'true')
          }
        >
          <option value="">{t('database.empty')}</option>
          <option value="true">{t('database.checked')}</option>
          <option value="false">{t('database.unchecked')}</option>
        </select>
      </label>
    );
  }
  if (prop.type === 'select') {
    const selected = typeof value === 'string'
      ? prop.options.find((option) => option.id === value || option.name.toLowerCase() === value.toLowerCase())?.id ?? ''
      : '';
    return (
      <label className="field">
        <span>{label}</span>
        <select
          className="text-input small"
          data-action="prop-default-value"
          aria-label={label}
          value={selected}
          onChange={(event) => setValue(event.target.value || undefined)}
        >
          <option value="">{t('database.empty')}</option>
          {prop.options.map((option) => (
            <option key={option.id} value={option.id}>{option.name}</option>
          ))}
        </select>
      </label>
    );
  }
  if (prop.type === 'multiSelect') {
    return (
      <label className="field">
        <span>{label}</span>
        <select
          className="text-input small"
          data-action="prop-default-value"
          aria-label={label}
          multiple
          value={Array.isArray(value) ? value : []}
          onChange={(event) => {
            const next = [...event.currentTarget.selectedOptions].map((option) => option.value);
            setValue(next.length ? next : undefined);
          }}
        >
          {prop.options.map((option) => (
            <option key={option.id} value={option.id}>{option.name}</option>
          ))}
        </select>
      </label>
    );
  }
  if (prop.type === 'date') {
    return (
      <label className="field">
        <span>{label}</span>
        <input
          className="text-input small"
          type="date"
          data-action="prop-default-value"
          aria-label={label}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => {
            const next = event.target.value;
            if (!next) setValue(undefined);
            else if (isValidCivilDate(next)) setValue(next);
            else toast(t('database.invalidDate', { name: prop.name }), { tone: 'error' });
          }}
        />
      </label>
    );
  }
  if (prop.type === 'datetime') {
    return (
      <label className="field">
        <span>{label}</span>
        <input
          className="text-input small"
          type="datetime-local"
          data-action="prop-default-value"
          aria-label={label}
          value={typeof value === 'string' ? formatDateTimeForInput(value, prop.timezone) : ''}
          onChange={(event) => {
            const next = event.target.value;
            if (!next) setValue(undefined);
            else {
              const parsed = parseDateTimeInput(next, prop.timezone);
              if (parsed.ok) setValue(parsed.value);
              else toast(t('database.invalidDateTime', { name: prop.name }), { tone: 'error' });
            }
          }}
        />
      </label>
    );
  }
  if (prop.type === 'duration') {
    return (
      <label className="field">
        <span>{label}</span>
        <DraftInput
          type="text"
          label={label}
          dataAction="prop-default-value"
          className="text-input small"
          value={typeof value === 'number' ? formatDurationInput(value, prop.durationUnit) : ''}
          editable
          historyContext={{ kind: 'database', databaseId: dbId }}
          rejectableCommit
          recordLocalHistory={false}
          placeholder={t('database.durationPlaceholder')}
          onCommit={(raw) => {
            const clean = raw.trim();
            if (!clean) {
              setValue(undefined);
              return;
            }
            const parsed = parseDurationInput(clean, prop.durationUnit);
            if (!parsed.ok) {
              const message =
                parsed.kind === 'max'
                  ? t('database.durationTooLarge', { name: prop.name })
                  : t('database.invalidDuration', { name: prop.name });
              toast(message, { tone: 'error' });
              return false;
            }
            if (parsed.value === null) {
              setValue(undefined);
              return;
            }
            const check = validateDurationValue(parsed.value, prop);
            if (!check.ok) {
              const message =
                check.kind === 'max'
                  ? t('database.durationTooLarge', { name: prop.name })
                  : t('database.invalidDuration', { name: prop.name });
              toast(message, { tone: 'error' });
              return false;
            }
            setValue(parsed.value);
          }}
        />
      </label>
    );
  }
  if (prop.type === 'number') {
    return (
      <label className="field">
        <span>{label}</span>
        <DraftInput
          type="number"
          label={label}
          dataAction="prop-default-value"
          className="text-input small"
          value={typeof value === 'number' ? String(value) : ''}
          editable
          historyContext={{ kind: 'database', databaseId: dbId }}
          onCommit={(raw) => {
            const clean = raw.trim();
            if (!clean) setValue(undefined);
            else {
              const parsed = Number(clean);
              if (!Number.isFinite(parsed)) return;
              const error = validateNumericConstraint(prop, parsed);
              if (error) toast(error.message, { tone: 'error' });
              else setValue(parsed);
            }
          }}
        />
      </label>
    );
  }

  return (
    <label className="field">
      <span>{label}</span>
      <DraftInput
        type="text"
        label={label}
        dataAction="prop-default-value"
        className="text-input small"
        value={typeof value === 'string' ? value : ''}
        editable
        historyContext={{ kind: 'database', databaseId: dbId }}
        onCommit={(raw) => setValue(raw === '' ? undefined : raw)}
      />
    </label>
  );
}

function RowDefaultRelation({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const state = useWorkspace();
  const session = getSession();
  const protectedIds = new Set<PageId>([
    ...session.unreadable,
    ...session.protectedReasons.keys(),
  ]);
  const selected = prop.defaultRelationRowIds ?? [];
  const isMultiple = prop.relationLimit !== 'single';
  const targetDatabase = prop.relation ? state.pages[prop.relation] : undefined;
  const targetAvailable = !prop.relation || (
    targetDatabase?.kind === 'database' && !targetDatabase.encrypted && !protectedIds.has(targetDatabase.id) &&
    !isEffectivelyTrashed(state.pages, targetDatabase.id)
  );
  const baseRows = prop.relation
    ? targetAvailable ? rowsOf(state, prop.relation) : []
    : livePages(state.pages);
  const selectable = baseRows.filter((row) => !row.encrypted && !protectedIds.has(row.id));
  const visibleById = new Map(selectable.map((row) => [row.id, row]));
  for (const id of selected) {
    if (visibleById.has(id)) continue;
    const existing = state.pages[id];
    if (existing) visibleById.set(id, existing);
  }
  const options = [...visibleById.values()].sort((a, b) =>
    displayTitle(a).localeCompare(displayTitle(b)) || a.id.localeCompare(b.id),
  );

  return (
    <label className="field">
      <span>{t('database.defaultRelationRows')}</span>
      <select
        className="text-input small"
        data-action="prop-default-relation-rows"
        aria-label={t('database.defaultRelationRows')}
        multiple={isMultiple}
        size={isMultiple ? 7 : undefined}
        value={isMultiple ? selected : selected[0] ?? ''}
        onChange={(event) => {
          const next = isMultiple
            ? [...event.currentTarget.selectedOptions].map((option) => option.value).filter(Boolean)
            : event.currentTarget.value ? [event.currentTarget.value] : [];
          if (next.length > 200) {
            toast(t('database.defaultRelationLimit'), { tone: 'error' });
            return;
          }
          updateProp(dbId, prop.id, (current) => ({
            ...current,
            defaultRelationRowIds: [...new Set(next)],
          }));
        }}
      >
        {!isMultiple && <option value="">{t('database.empty')}</option>}
        {selected.filter((id) => !visibleById.has(id)).map((id) => (
          <option key={id} value={id}>{t('database.unavailable')} · {id}</option>
        ))}
        {options.map((row) => {
          const unavailable = !targetAvailable || (prop.relation !== undefined && row.parentId !== prop.relation) ||
            row.encrypted || protectedIds.has(row.id) || isEffectivelyTrashed(state.pages, row.id);
          const context = row.parentId ? displayTitle(state.pages[row.parentId]) : t('database.page');
          return (
            <option key={row.id} value={row.id}>
              {unavailable ? `${t('database.unavailable')} · ` : ''}{displayTitle(row)} — {context} · {row.id}
            </option>
          );
        })}
      </select>
      <small className="muted">{t('database.defaultRelationHelp')}</small>
    </label>
  );
}

function RowDefaultFile({
  dbId,
  prop,
  label,
}: {
  dbId: PageId;
  prop: PropDef;
  label: string;
}) {
  const state = useWorkspace();
  const databasePage = state.pages[dbId];
  const path = typeof prop.defaultValue === 'string' && prop.defaultValue ? prop.defaultValue : null;
  const [picker, setPicker] = useState<{
    anchor: HTMLElement;
    session: ReturnType<typeof getSession>;
    generation: number;
    instance: number;
    databaseSnapshot: string;
  } | null>(null);
  const pickerInstance = useRef(0);
  const choiceAttempt = useRef(0);

  const closePicker = () => {
    pickerInstance.current += 1;
    choiceAttempt.current += 1;
    setPicker(null);
  };

  useEffect(() => () => {
    pickerInstance.current += 1;
    choiceAttempt.current += 1;
  }, []);

  useEffect(() => {
    if (!picker) return;
    const invalidateIfChanged = () => {
      const currentDatabase = picker.session.getState().pages[dbId]?.database ?? null;
      if (
        pickerInstance.current === picker.instance &&
        isCurrentWorkspaceSession(picker.session, picker.generation) && !picker.session.isClosed &&
        JSON.stringify(currentDatabase) === picker.databaseSnapshot
      ) return;
      pickerInstance.current += 1;
      choiceAttempt.current += 1;
      setPicker(null);
    };
    const unsubscribeSession = picker.session.subscribe(invalidateIfChanged);
    const unsubscribeClose = picker.session.onClose(invalidateIfChanged);
    const unsubscribeWorkspace = subscribeWorkspaceSession(invalidateIfChanged);
    invalidateIfChanged();
    return () => {
      unsubscribeSession();
      unsubscribeClose();
      unsubscribeWorkspace();
    };
  }, [dbId, picker]);

  const chooseDefault = async (nextPath: string | null): Promise<boolean> => {
    const openPicker = picker;
    if (!openPicker) return false;
    const attempt = ++choiceAttempt.current;
    const { session, generation } = openPicker;
    const isPickerCurrent = () =>
      pickerInstance.current === openPicker.instance && choiceAttempt.current === attempt &&
      isCurrentWorkspaceSession(session, generation) && !session.isClosed && openPicker.anchor.isConnected;
    const isCurrent = () => isCurrentWorkspaceSession(session, generation) && !session.isClosed;
    const databaseAvailable = () => {
      const currentState = session.getState();
      const currentPage = currentState.pages[dbId];
      return Boolean(
        currentPage && currentPage.kind === 'database' && currentPage.database &&
          !currentPage.encrypted && !session.unreadable.has(dbId) &&
          !session.protectedReasons.has(dbId) && !isEffectivelyTrashed(currentState.pages, dbId) &&
          JSON.stringify(currentPage.database) === openPicker.databaseSnapshot,
      );
    };

    if (!isPickerCurrent()) return false;
    if (!databaseAvailable()) {
      toast(t('database.defaultFileUnavailable'), { tone: 'error' });
      return false;
    }

    let checkedPath: string | null = null;
    if (nextPath !== null) {
      const checked = validateVaultFilePath(nextPath);
      if (!checked.ok || checked.value !== nextPath) {
        toast(t('database.invalidVaultFilePath', { name: prop.name }), { tone: 'error' });
        return false;
      }
      checkedPath = checked.value;
      const regularFiles = await session.listRegularVaultFiles([checked.value]);
      if (!isPickerCurrent()) return false;
      if (!isCurrent() || !databaseAvailable()) {
        toast(t('database.defaultFileChanged'), { tone: 'error' });
        return false;
      }
      if (!regularFiles.has(checked.value)) {
        toast(t('database.defaultFileMissing', { name: prop.name, path: checkedPath }), { tone: 'error' });
        return false;
      }
      if (prop.type === 'image' && !isVaultImageFile(checked.value)) {
        toast(t('database.invalidVaultImage', { name: prop.name }), { tone: 'error' });
        return false;
      }
    }

    if (!isPickerCurrent()) return false;
    const currentProperty = session.getState().pages[dbId]?.database?.properties.find(
      (candidate) => candidate.id === prop.id,
    );
    if (!currentProperty || currentProperty.type !== prop.type || !databaseAvailable()) {
      toast(t('database.defaultFileUnavailable'), { tone: 'error' });
      return false;
    }
    const saved = updateProp(dbId, prop.id, (current) => {
      if (checkedPath === null) {
        const { defaultValue: _defaultValue, ...rest } = current;
        return rest;
      }
      return { ...current, fillMode: 'default', defaultValue: checkedPath };
    });
    if (!saved) {
      toast(t('database.defaultFileUnavailable'), { tone: 'error' });
      return false;
    }
    return true;
  };

  return (
    <div className="field">
      <span>{label}</span>
      <button
        type="button"
        className="prop-select"
        data-action="prop-default-file"
        data-file-path={path ?? ''}
        aria-label={`${label}: ${path ?? t('database.empty')}`}
        title={path ?? label}
        onClick={(event) => {
          const session = getSession();
          const instance = ++pickerInstance.current;
          choiceAttempt.current += 1;
          setPicker({
            anchor: event.currentTarget,
            session,
            generation: getWorkspaceSessionGeneration(),
            instance,
            databaseSnapshot: JSON.stringify(session.getState().pages[dbId]?.database ?? null),
          });
        }}
      >
        {path ? vaultFileLabel(path) : t('database.empty')}
      </button>
      {picker && databasePage && (
        <VaultFilePicker
          prop={prop}
          row={databasePage}
          value={path}
          anchor={picker.anchor}
          targetSession={picker.session}
          targetGeneration={picker.generation}
          allowUpload={false}
          showThumbnails={false}
          onChoose={chooseDefault}
          onClose={closePicker}
        />
      )}
    </div>
  );
}

function RowDefaultFormula({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const state = useWorkspace();
  const formula = prop.defaultFormula ?? '';
  const [draft, setDraft] = useState(formula);
  const [bindings, setBindings] = useState(prop.defaultFormulaBindings ?? []);
  const save = () => {
    const formulaPages = Object.values(state.pages).map((page) => ({
      id: page.id,
      title: displayTitle(page),
      kind: page.kind,
      ...(page.database ? { database: page.database } : {}),
    }));
    const nextBindings = bindFormulaReferences(draft, dbId, formulaPages, bindings);
    if (
      draft === formula &&
      JSON.stringify(nextBindings) === JSON.stringify(prop.defaultFormulaBindings ?? [])
    ) return;
    updateProp(dbId, prop.id, (current) => ({
      ...current,
      defaultFormula: draft,
      defaultFormulaBindings: nextBindings,
    }));
  };
  return (
    <label className="field formula-field">
      <span>{t('database.defaultFormula')}</span>
      <textarea
        className="text-input small formula-input"
        data-action="prop-default-formula"
        maxLength={MAX_FORMULA_LENGTH}
        spellCheck={false}
        value={draft}
        placeholder="thisRow.Score + 1"
        aria-label={t('database.defaultFormula')}
        onChange={(event) => {
          setBindings((current) => adjustFormulaBindings(draft, event.target.value, current));
          setDraft(event.target.value);
        }}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            save();
          }
        }}
      />
      <small className="muted">{t('database.defaultFormulaHelp')}</small>
    </label>
  );
}

// target, cardinality and reciprocal settings all use the atomic relation planners
function RelationTarget({ dbId, prop }: { dbId: PageId; prop: PropDef }) {
  const state = useWorkspace();
  const databases = Object.values(state.pages)
    .filter((page) => page.kind === 'database' && page.trashedAt === null)
    .sort((a, b) => displayTitle(a).localeCompare(displayTitle(b)));
  const targetPage = prop.relation ? state.pages[prop.relation] : undefined;
  const targetDatabase = targetPage?.kind === 'database' ? targetPage.database : undefined;
  const inverse = inspectInverseRelation(state, dbId, prop.id);
  const candidates =
    targetDatabase?.properties.filter(
      (candidate) =>
        candidate.type === 'relation' &&
        !isCalculatedProperty(candidate) &&
        candidate.id !== prop.id &&
        (!candidate.relation || candidate.relation === dbId) &&
        (!candidate.inversePropertyId || candidate.inversePropertyId === prop.id),
    ) ?? [];
  const [inverseMode, setInverseMode] = useState<'create' | 'link'>('create');
  const [inverseName, setInverseName] = useState('');
  const [inverseLimit, setInverseLimit] = useState<RelationLimit>('multiple');
  const [candidateId, setCandidateId] = useState('');

  return (
    <div className="db-relation-settings">
      <label className="field">
        <span>{t('database.relationTo')}</span>
        <select
          className="text-input small"
          aria-label={t('database.relationTo')}
          data-action="relation-target-select"
          data-prop-id={prop.id}
          value={prop.relation ?? ''}
          onChange={(event) => {
            if (updateRelationSettings(dbId, prop.id, { nextRelation: event.target.value || undefined })) {
              setInverseMode('create');
              setInverseName('');
              setCandidateId('');
            }
          }}
        >
          <option value="">{t('database.relationAnyPage')}</option>
          {databases.map((page) => (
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
          data-action="relation-limit-select"
          data-prop-id={prop.id}
          value={prop.relationLimit ?? 'multiple'}
          onChange={(event) =>
            updateRelationSettings(dbId, prop.id, {
              nextLimit: event.target.value === 'single' ? 'single' : 'multiple',
            })
          }
        >
          <option value="multiple">{t('database.relationMultiple')}</option>
          <option value="single">{t('database.relationSingle')}</option>
        </select>
      </label>
      {inverse.status === 'valid' && inverse.targetDb && inverse.targetProp ? (
        <div className="field db-relation-inverse" data-inverse-status="linked">
          <span>{t('database.inverseRelation')}</span>
          <p>{t('database.inverseRelationLinked', {
            property: inverse.targetProp.name,
            database: displayTitle(inverse.targetDb),
          })}</p>
          <button
            type="button"
            className="button small"
            data-action="relation-inverse-unlink"
            onClick={() => unlinkInverseRelation(dbId, prop.id)}
          >
            {t('database.unlinkInverseRelation')}
          </button>
          <p className="muted small">{t('database.inverseUnlinkKeepsData')}</p>
        </div>
      ) : inverse.status === 'broken' ? (
        <div className="field db-relation-inverse" data-inverse-status="broken" role="alert">
          <span>{t('database.inverseRelation')}</span>
          <p>{t('database.inverseRelationBroken')}</p>
          <button
            type="button"
            className="button small"
            data-action="relation-inverse-unlink-broken"
            onClick={() => unlinkInverseRelation(dbId, prop.id)}
          >
            {t('database.removeBrokenInverseLink')}
          </button>
        </div>
      ) : prop.relation && targetDatabase ? (
        isCalculatedProperty(prop) ? null : (
          <div className="field db-relation-inverse" data-inverse-status="none">
          <span>{t('database.inverseRelation')}</span>
          <label>
            <span className="sr-only">{t('database.inverseRelationAction')}</span>
            <select
              className="text-input small"
              aria-label={t('database.inverseRelationAction')}
              data-action="relation-inverse-mode"
              value={inverseMode}
              onChange={(event) => setInverseMode(event.target.value === 'link' ? 'link' : 'create')}
            >
              <option value="create">{t('database.createInverseRelation')}</option>
              <option value="link" disabled={candidates.length === 0}>
                {t('database.linkExistingInverse')}
              </option>
            </select>
          </label>
          {inverseMode === 'create' ? (
            <>
              <input
                className="text-input small"
                aria-label={t('database.inversePropertyName')}
                data-action="relation-inverse-name"
                placeholder={t('database.inversePropertyName')}
                value={inverseName}
                onChange={(event) => setInverseName(event.target.value)}
              />
              <label>
                <span className="sr-only">{t('database.inverseRelationCardinality')}</span>
                <select
                  className="text-input small"
                  aria-label={t('database.inverseRelationCardinality')}
                  data-action="relation-inverse-limit"
                  value={inverseLimit}
                  onChange={(event) =>
                    setInverseLimit(event.target.value === 'single' ? 'single' : 'multiple')
                  }
                >
                  <option value="multiple">{t('database.relationMultiple')}</option>
                  <option value="single">{t('database.relationSingle')}</option>
                </select>
              </label>
              <button
                type="button"
                className="button small"
                data-action="relation-inverse-create"
                disabled={!inverseName.trim()}
                onClick={() =>
                  enableInverseRelation(dbId, prop.id, {
                    mode: 'create',
                    inverseName: inverseName.trim(),
                    inverseLimit,
                  })
                }
              >
                {t('database.createInverseRelation')}
              </button>
            </>
          ) : (
            <>
              <label>
                <span className="sr-only">{t('database.linkExistingInverse')}</span>
                <select
                  className="text-input small"
                  aria-label={t('database.linkExistingInverse')}
                  data-action="relation-inverse-property"
                  value={candidateId}
                  onChange={(event) => setCandidateId(event.target.value)}
                >
                  <option value="">{t('database.chooseInverseProperty')}</option>
                  {candidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="button small"
                data-action="relation-inverse-link"
                disabled={!candidateId || !candidates.some((candidate) => candidate.id === candidateId)}
                onClick={() =>
                  enableInverseRelation(dbId, prop.id, { mode: 'link', inversePropId: candidateId })
                }
              >
                {t('database.linkExistingInverse')}
              </button>
            </>
          )}
          </div>
        )
      ) : (
        <p className="muted small">{t('database.inverseNeedsTarget')}</p>
      )}
      {inverse.status === 'valid' && (
        <p className="muted small">{t('database.inverseTargetChangeNote')}</p>
      )}
    </div>
  );
}

function DescriptionField({
  prop,
  onCommit,
}: {
  prop: PropDef;
  onCommit: (description: string | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? prop.description ?? '';
  const commit = () => {
    if (draft === null) return;
    const clean = draft.trim().slice(0, MAX_PROP_DESCRIPTION_LENGTH);
    setDraft(null);
    if (clean !== (prop.description ?? '')) {
      onCommit(clean || undefined);
    }
  };
  return (
    <label className="field">
      <span>{t('database.description')}</span>
      <input
        type="text"
        className="text-input small"
        data-action="prop-description"
        aria-label={t('database.description')}
        placeholder={t('database.descriptionPlaceholder')}
        value={shown}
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
    </label>
  );
}
