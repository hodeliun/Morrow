import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { closeDialog } from '../ui';
import { useTranslation } from '../i18n';
import type { TranslationKey } from '../i18n';
import { noteStyleBatch } from '../noteStyleBatch';
import type {
  NoteStyleBatchConfirmationResult,
  NoteStyleBatchMode,
  NoteStyleBatchPreview,
  NoteStyleBatchUndoResult,
} from '../noteStyleBatch';
import { Dialog } from './primitives';
import { getWorkspaceSessionGeneration, subscribeWorkspaceSession } from '../workspace';

export function NoteStyleBatchDialog() {
  const { t } = useTranslation();
  const generation = useSyncExternalStore(
    subscribeWorkspaceSession,
    getWorkspaceSessionGeneration,
    getWorkspaceSessionGeneration,
  );
  const undoAvailable = useSyncExternalStore(
    noteStyleBatch.subscribe,
    noteStyleBatch.getUndoAvailable,
    noteStyleBatch.getUndoAvailable,
  );
  const [mode, setMode] = useState<NoteStyleBatchMode>('preserve');
  const [preview, setPreview] = useState<NoteStyleBatchPreview | null>(() =>
    noteStyleBatch.createPreview('preserve'),
  );
  const [confirmation, setConfirmation] = useState<NoteStyleBatchConfirmationResult | null>(null);
  const [undo, setUndo] = useState<NoteStyleBatchUndoResult | null>(null);
  const [stage, setStage] = useState<'preview' | 'confirm'>('preview');
  const [busy, setBusy] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(false);
  const requestRef = useRef(0);
  const lastGenerationRef = useRef(generation);
  const undoFocusPendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (lastGenerationRef.current === generation) return;
    lastGenerationRef.current = generation;
    requestRef.current += 1;
    undoFocusPendingRef.current = false;
    setBusy(false);
    setUndoing(false);
    setConfirmation(null);
    setUndo(null);
    setPreview(noteStyleBatch.createPreview(mode));
    setStage('preview');
  }, [generation, mode]);

  useEffect(() => {
    if (stage === 'confirm') confirmButtonRef.current?.focus();
  }, [stage]);

  useEffect(() => {
    if (!undoing || !undo) return;
    const request = requestRef.current;
    const requestGeneration = generation;
    if (undoFocusPendingRef.current) {
      const report = document.querySelector<HTMLElement>('.note-style-batch-undo-result');
      const dialog = report?.closest('.note-style-batch-dialog');
      const active = document.activeElement;
      if (report && dialog && document.hasFocus() && active instanceof HTMLElement && dialog.contains(active))
        report.focus({ preventScroll: true });
    }
    undoFocusPendingRef.current = false;
    const timeout = window.setTimeout(() => {
      if (isCurrentDialogRequest(mountedRef.current, requestRef.current, request, requestGeneration))
        setUndoing(false);
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [generation, undo, undoing]);

  const refresh = (nextMode = mode) => {
    setMode(nextMode);
    setPreview(noteStyleBatch.createPreview(nextMode));
    setConfirmation(null);
    setUndo(null);
    setStage('preview');
  };

  const review = () => {
    if (!preview || busy || stage !== 'preview' || preview.summary.candidateCount === 0) return;
    setConfirmation(null);
    setUndo(null);
    setStage('confirm');
  };

  const apply = async () => {
    if (!preview || busy || stage !== 'confirm') return;
    const request = ++requestRef.current;
    const requestGeneration = getWorkspaceSessionGeneration();
    setBusy(true);
    setUndoing(false);
    undoFocusPendingRef.current = false;
    try {
      const result = await noteStyleBatch.confirm(preview);
      if (!isCurrentDialogRequest(mountedRef.current, requestRef.current, request, requestGeneration)) return;
      setConfirmation(result);
      setPreview(noteStyleBatch.createPreview(mode));
      setStage('preview');
    } finally {
      if (mountedRef.current && requestRef.current === request) setBusy(false);
    }
  };

  const undoLast = async () => {
    if (busy) return;
    const active = document.activeElement;
    const dialog = active instanceof HTMLElement ? active.closest('.note-style-batch-dialog') : null;
    undoFocusPendingRef.current = Boolean(dialog && document.hasFocus() && dialog.contains(active));
    const request = ++requestRef.current;
    const requestGeneration = getWorkspaceSessionGeneration();
    setBusy(true);
    setUndoing(true);
    setConfirmation(null);
    setUndo(null);
    try {
      const result = await noteStyleBatch.undoLast();
      if (!isCurrentDialogRequest(mountedRef.current, requestRef.current, request, requestGeneration)) {
        undoFocusPendingRef.current = false;
        return;
      }
      if (result) setUndo(result);
      else {
        undoFocusPendingRef.current = false;
        setUndoing(false);
      }
    } finally {
      if (mountedRef.current && requestRef.current === request) setBusy(false);
    }
  };

  const onClose = () => {
    if (!busy) closeDialog();
  };
  const summary = preview?.summary;
  const canReview = Boolean(stage === 'preview' && summary && summary.candidateCount > 0 && !busy);
  const canConfirm = Boolean(stage === 'confirm' && summary && summary.candidateCount > 0 && !busy);

  return (
    <Dialog
      title={t('noteStyleBatch.title')}
      onClose={onClose}
      size="medium"
      className="note-style-batch-dialog"
      footer={
        <>
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          {(undoAvailable || undoing) && (
            <button type="button" className="button" onClick={() => void undoLast()} aria-disabled={busy}>
              {undoing ? t('noteStyleBatch.undoing') : t('noteStyleBatch.undo')}
            </button>
          )}
          {stage === 'preview' && (
            <button type="button" className="button" onClick={() => refresh()} disabled={busy}>
              {t('noteStyleBatch.refresh')}
            </button>
          )}
          {stage === 'confirm' && (
            <button type="button" className="button" onClick={() => setStage('preview')} disabled={busy}>
              {t('noteStyleBatch.backToPreview')}
            </button>
          )}
          {canReview && (
            <button type="button" className="button primary" data-autofocus onClick={review}>
              {t('noteStyleBatch.reviewCount', { count: summary!.candidateCount })}
            </button>
          )}
          {canConfirm && (
            <button
              ref={confirmButtonRef}
              type="button"
              className="button primary"
              onClick={() => void apply()}
            >
              {t('noteStyleBatch.confirmApplyCount', { count: summary!.candidateCount })}
            </button>
          )}
        </>
      }
    >
      <p>{t('noteStyleBatch.intro')}</p>
      {undoing && <p role="status">{t('noteStyleBatch.undoing')}</p>}

      <fieldset className="note-style-batch-modes" disabled={busy || stage === 'confirm'}>
        <legend>{t('noteStyleBatch.modeLabel')}</legend>
        <label>
          <input
            type="radio"
            name="note-style-batch-mode"
            checked={mode === 'preserve'}
            onChange={() => refresh('preserve')}
          />
          <span>
            <strong>{t('noteStyleBatch.preserve')}</strong>
            <small>{t('noteStyleBatch.preserveHelp')}</small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name="note-style-batch-mode"
            checked={mode === 'overwrite'}
            onChange={() => refresh('overwrite')}
          />
          <span>
            <strong>{t('noteStyleBatch.overwrite')}</strong>
            <small>{t('noteStyleBatch.overwriteHelp')}</small>
          </span>
        </label>
      </fieldset>

      {!preview && <p role="alert">{t('noteStyleBatch.previewUnavailable')}</p>}
      {preview && (
        <section className="note-style-batch-preview" aria-label={t('noteStyleBatch.preview')}>
          <h3>{t('noteStyleBatch.preview')}</h3>
          <ul>
            <li>{t('noteStyleBatch.candidates', { count: summary!.candidateCount })}</li>
            <li>{t('noteStyleBatch.preservedCount', { count: summary!.preservedCount })}</li>
            <li>{t('noteStyleBatch.noOpCount', { count: summary!.noOpCount })}</li>
            <li>{t('noteStyleBatch.protectedPageCount', { count: summary!.protectedPageCount })}</li>
            <li>{t('noteStyleBatch.protectedFormatCount', { count: summary!.protectedFormatCount })}</li>
            <li>{t('noteStyleBatch.unsupportedSourceCount', { count: summary!.unsupportedSourceCount })}</li>
            <li>
              {t('noteStyleBatch.unsupportedContainerCount', { count: summary!.unsupportedContainerCount })}
            </li>
          </ul>
          {summary!.titles.length > 0 && (
            <>
              <p>{t('noteStyleBatch.sample')}</p>
              <ul className="note-style-batch-titles">
                {summary!.titles.map((title, index) => (
                  <li key={`${index}-${title}`}>{title}</li>
                ))}
                {summary!.candidateCount > summary!.titles.length && (
                  <li>
                    {t('noteStyleBatch.more', { count: summary!.candidateCount - summary!.titles.length })}
                  </li>
                )}
              </ul>
            </>
          )}
        </section>
      )}

      {stage === 'confirm' && summary && (
        <section className="note-style-batch-confirm" aria-live="polite">
          <h3>{t('noteStyleBatch.confirmStep')}</h3>
          <p>
            {t(
              mode === 'preserve'
                ? 'noteStyleBatch.confirmPreserveCount'
                : 'noteStyleBatch.confirmOverwriteCount',
              { count: summary.candidateCount },
            )}
          </p>
        </section>
      )}

      {confirmation && <ConfirmationReport result={confirmation} />}
      {undo && <UndoReport result={undo} />}
    </Dialog>
  );
}

function ConfirmationReport({ result }: { result: NoteStyleBatchConfirmationResult }) {
  const { t } = useTranslation();
  return (
    <section className="note-style-batch-result" aria-live="polite">
      <h3>{t('noteStyleBatch.confirmationResult')}</h3>
      {result.stale && <p role="alert">{t('noteStyleBatch.stale')}</p>}
      {result.blocked && <p role="alert">{t('noteStyleBatch.blocked')}</p>}
      <ResultCounts
        confirmed={result.confirmedCount}
        refused={result.refusedCount}
        unattempted={result.unattemptedCount}
      />
      <OutcomeList outcomes={result.outcomes} />
    </section>
  );
}

function UndoReport({ result }: { result: NoteStyleBatchUndoResult }) {
  const { t } = useTranslation();
  return (
    <section
      className="note-style-batch-result note-style-batch-undo-result"
      aria-live="polite"
      tabIndex={-1}
    >
      <h3>{t('noteStyleBatch.undoResult')}</h3>
      {result.blocked && <p role="alert">{t('noteStyleBatch.blocked')}</p>}
      <ul>
        <li>{t('noteStyleBatch.restoredCount', { count: result.restoredCount })}</li>
        <li>{t('noteStyleBatch.undoSkippedCount', { count: result.skippedCount })}</li>
        <li>{t('noteStyleBatch.refusedCount', { count: result.refusedCount })}</li>
        <li>{t('noteStyleBatch.unattemptedCount', { count: result.unattemptedCount })}</li>
      </ul>
      <OutcomeList outcomes={result.outcomes} undo />
    </section>
  );
}

function isCurrentDialogRequest(
  mounted: boolean,
  currentRequest: number,
  request: number,
  generation: number,
): boolean {
  return mounted && currentRequest === request && getWorkspaceSessionGeneration() === generation;
}

function ResultCounts({
  confirmed,
  refused,
  unattempted,
}: {
  confirmed: number;
  refused: number;
  unattempted: number;
}) {
  const { t } = useTranslation();
  return (
    <ul>
      <li>{t('noteStyleBatch.confirmedCount', { count: confirmed })}</li>
      <li>{t('noteStyleBatch.refusedCount', { count: refused })}</li>
      <li>{t('noteStyleBatch.unattemptedCount', { count: unattempted })}</li>
    </ul>
  );
}

function OutcomeList({
  outcomes,
  undo = false,
}: {
  outcomes: readonly (
    NoteStyleBatchConfirmationResult['outcomes'][number] | NoteStyleBatchUndoResult['outcomes'][number]
  )[];
  undo?: boolean;
}) {
  const { t } = useTranslation();
  if (outcomes.length === 0) return null;
  return (
    <ul className="note-style-batch-outcomes">
      {outcomes.map((outcome) => {
        const status = outcome.status;
        const label = undo
          ? t(`noteStyleBatch.undoStatuses.${status}` as TranslationKey)
          : t(`noteStyleBatch.statuses.${status}` as TranslationKey);
        return (
          <li key={`${outcome.order}-${outcome.title}`}>
            {outcome.title}: {label}
          </li>
        );
      })}
    </ul>
  );
}
