import { useMemo, useState } from 'react';
import type { RowMoveValueKind } from '../../../core/rowMovePreview';
import {
  isRecoverableRowMovePreview,
  isRowMovePreviewDatabaseAvailable,
  planRowMovePreview,
  PRESERVE_ROW_PROPERTY,
  rowMoveValueKind,
  suggestRowPropertyMappings,
} from '../../../core/rowMovePreview';
import type { RowPropertyMapping } from '../../../core/rowMovePreview';
import { displayTitle, type PageId, type WorkspaceState } from '../../../core/model';
import { Dialog } from '../primitives';
import { t } from '../../i18n';
import type { TranslationKey } from '../../i18n';
import { propLabel } from '../../i18n/labels';

const VALUE_KIND_LABELS: Record<RowMoveValueKind, TranslationKey> = {
  missing: 'database.rowMoveValueMissing',
  null: 'database.rowMoveValueNull',
  zero: 'database.rowMoveValueZero',
  false: 'database.rowMoveValueFalse',
  'empty-text': 'database.rowMoveValueEmptyText',
  'empty-list': 'database.rowMoveValueEmptyList',
  value: 'database.rowMoveValuePresent',
};

export function RowMovePreviewDialog({
  state,
  sourceDatabaseId,
  rowIds,
  protectedIds,
  stale,
  canConfirm,
  onConfirm,
  onClose,
}: {
  state: WorkspaceState;
  sourceDatabaseId: PageId;
  rowIds: readonly PageId[];
  protectedIds: ReadonlySet<PageId>;
  stale: boolean;
  canConfirm: boolean;
  onConfirm: (destinationDatabaseId: PageId, mappings: RowPropertyMapping) => Promise<boolean>;
  onClose: () => void;
}) {
  const source = state.pages[sourceDatabaseId];
  const destinations = useMemo(
    () =>
      Object.values(state.pages)
        .filter(
          (page) =>
            page.id !== sourceDatabaseId &&
            isRowMovePreviewDatabaseAvailable(state, page.id, protectedIds, new Set(rowIds)),
        )
        .sort((left, right) => displayTitle(left).localeCompare(displayTitle(right))),
    [state, sourceDatabaseId, protectedIds, rowIds],
  );
  const [destinationDatabaseId, setDestinationDatabaseId] = useState(() => destinations[0]?.id ?? '');
  const [manualMappings, setManualMappings] = useState<RowPropertyMapping>({});
  const [confirming, setConfirming] = useState(false);
  const suggestedMappings = useMemo(
    () =>
      destinationDatabaseId
        ? suggestRowPropertyMappings(state, sourceDatabaseId, destinationDatabaseId, rowIds)
        : {},
    [state, sourceDatabaseId, destinationDatabaseId, rowIds],
  );
  const mappings = useMemo(
    () => ({ ...suggestedMappings, ...manualMappings }),
    [suggestedMappings, manualMappings],
  );
  const planned =
    destinationDatabaseId && !stale
      ? planRowMovePreview(state, sourceDatabaseId, destinationDatabaseId, rowIds, mappings, protectedIds)
      : null;
  const plan = planned?.ok ? planned.value : null;
  const simpleMoveSupported = Boolean(!stale && canConfirm && plan && isRecoverableRowMovePreview(state, plan));
  const simpleMoveEnabled = simpleMoveSupported && !confirming;

  const confirmMove = async () => {
    if (!simpleMoveEnabled || !destinationDatabaseId) return;
    setConfirming(true);
    try {
      if (await onConfirm(destinationDatabaseId, mappings)) onClose();
    } finally {
      setConfirming(false);
    }
  };

  const updateMapping = (propertyId: PageId, value: string) => {
    setManualMappings((current) => ({ ...current, [propertyId]: value }));
  };

  return (
    <Dialog
      title={t('database.rowMovePreviewTitle')}
      onClose={onClose}
      size="large"
      className="row-move-preview-dialog"
      footer={
        <>
          <button type="button" className="button" onClick={onClose} disabled={confirming}>
            {t('common.close')}
          </button>
          <button
            type="button"
            className="button primary"
            data-testid="row-move-confirm"
            onClick={() => void confirmMove()}
            disabled={!simpleMoveEnabled}
          >
            {confirming ? t('database.rowMoveConfirming') : t('database.rowMoveConfirm')}
          </button>
        </>
      }
    >
      <p className="dialog-hint" data-testid="row-move-preview-only">
        {simpleMoveSupported ? t('database.rowMoveSimpleOnly') : t('database.rowMovePreviewOnly')}
      </p>
      <label className="field">
        <span>{t('database.rowMovePreviewDestination')}</span>
        <select
          className="text-input"
          aria-label={t('database.rowMovePreviewDestination')}
          data-testid="row-move-preview-destination"
          value={destinationDatabaseId}
          disabled={stale || destinations.length === 0}
          onChange={(event) => {
            const nextId = event.target.value;
            setDestinationDatabaseId(nextId);
            setManualMappings({});
          }}
        >
          {destinations.length === 0 && (
            <option value="">{t('database.rowMovePreviewNoDestinations')}</option>
          )}
          {destinations.map((destination) => (
            <option key={destination.id} value={destination.id}>
              {displayTitle(destination)}
            </option>
          ))}
        </select>
      </label>

      {stale ? (
        <p role="alert" className="row-move-preview-stale" data-testid="row-move-preview-stale">
          {t('database.rowMovePreviewStale')}
        </p>
      ) : !destinationDatabaseId ? (
        <p className="muted">{t('database.rowMovePreviewNoDestinations')}</p>
      ) : planned && !planned.ok ? (
        <p role="alert" className="row-move-preview-stale">
          {planned.error}
        </p>
      ) : plan ? (
        <>
          <div
            className={`row-move-preview-status${plan.compatible ? ' is-compatible' : ' is-incompatible'}`}
          >
            {plan.compatible
              ? t('database.rowMovePreviewCompatible')
              : t('database.rowMovePreviewNeedsAttention')}
          </div>
          {plan.issues.length > 0 && (
            <ul
              className="row-move-preview-issues"
              role="alert"
              aria-label={t('database.rowMovePreviewIssues')}
            >
              {plan.issues.map((issue, index) => (
                <li key={`${index}-${issue}`}>{issue}</li>
              ))}
            </ul>
          )}
          <div className="row-move-preview-properties">
            {plan.properties.map((propertyPreview) => (
              <section className="row-move-preview-property" key={propertyPreview.source.id}>
                <header>
                  <h3>{propertyPreview.source.name}</h3>
                  <span className="muted small">{propLabel(propertyPreview.source.type)}</span>
                </header>
                <label className="field">
                  <span>{t('database.rowMovePreviewMapTo', { name: propertyPreview.source.name })}</span>
                  <select
                    className="text-input small"
                    aria-label={t('database.rowMovePreviewMapTo', { name: propertyPreview.source.name })}
                    value={mappings[propertyPreview.source.id] ?? ''}
                    disabled={stale || propertyPreview.conversion === 'derived'}
                    onChange={(event) => updateMapping(propertyPreview.source.id, event.target.value)}
                  >
                    <option value="">{t('database.rowMovePreviewUnmapped')}</option>
                    <option value={PRESERVE_ROW_PROPERTY}>{t('database.rowMovePreviewPreserveYaml')}</option>
                    {(state.pages[destinationDatabaseId]?.database?.properties ?? []).map(
                      (property, index) => (
                        <option key={`${property.id}-${index}`} value={property.id}>
                          {property.name} ({propLabel(property.type)})
                        </option>
                      ),
                    )}
                  </select>
                </label>
                {propertyPreview.issue && <p className="muted small">{propertyPreview.issue}</p>}
                <div className="row-move-preview-values">
                  {propertyPreview.values.map((value) => {
                    const kindLabel = t(VALUE_KIND_LABELS[rowMoveValueKind(value.present, value.value)]);
                    return (
                      <div className="row-move-preview-value" key={value.rowId}>
                        <strong>{value.rowTitle}</strong>
                        <span className="row-move-preview-value-kind">{kindLabel}</span>
                        <code>{value.valueLabel}</code>
                        {value.convertedValue !== undefined &&
                          JSON.stringify(value.convertedValue) !== JSON.stringify(value.value) && (
                            <span className="row-move-preview-converted">
                              {t('database.rowMovePreviewConvertedTo')}{' '}
                              <code>{JSON.stringify(value.convertedValue)}</code>
                            </span>
                          )}
                        {value.issue && <span className="row-move-preview-value-issue">{value.issue}</span>}
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
          {plan.rows.some((row) => Object.keys(row.extra).length > 0) && (
            <section className="row-move-preview-property" aria-label={t('database.rowMovePreviewYaml')}>
              <header>
                <h3>{t('database.rowMovePreviewYaml')}</h3>
              </header>
              {plan.rows
                .filter((row) => Object.keys(row.extra).length > 0)
                .map((row) => (
                  <div className="row-move-preview-value" key={row.id}>
                    <strong>{row.title || t('database.rowMoveValueMissing')}</strong>
                    <span className="row-move-preview-value-kind">
                      {t('database.rowMovePreviewPreserveYaml')}
                    </span>
                    <code>
                      {Object.entries(row.extra)
                        .map(([key, value]) => `${key}: ${JSON.stringify(value) ?? String(value)}`)
                        .join(' · ')}
                    </code>
                  </div>
                ))}
            </section>
          )}
        </>
      ) : null}
      {!source && <p role="alert">{t('database.rowMovePreviewStale')}</p>}
    </Dialog>
  );
}
