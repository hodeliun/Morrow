import { useState } from 'react';
import { legacyNoteStyle, resolveDefaultNoteStyle, resolveFormulaResultBackground } from '../../core/noteStyle';
import type { NoteStyle, NoteStyleFont, NoteStyleWidth } from '../../core/noteStyle';
import type { PageId } from '../../core/model';
import type { NoteStyleFailureCode } from '../../storage/session';
import { setPreferences, usePreferences } from '../platform/preferences';
import { closeDialog } from '../ui';
import { getSession, useWorkspace } from '../workspace';
import { useTranslation } from '../i18n';
import type { TranslationKey } from '../i18n';
import { Dialog } from './primitives';

const FAILURE_KEYS: Record<NoteStyleFailureCode, TranslationKey> = {
  'session-closed': 'noteStyle.errors.sessionClosed',
  'page-not-found': 'noteStyle.errors.pageNotFound',
  unsupported: 'noteStyle.errors.unsupported',
  inaccessible: 'noteStyle.errors.unsupported',
  'read-only': 'noteStyle.errors.readOnly',
  trashed: 'noteStyle.errors.trashed',
  'stale-revision': 'noteStyle.errors.staleRevision',
  'invalid-style': 'noteStyle.errors.invalidStyle',
  'save-conflict': 'noteStyle.errors.saveConflict',
  'save-failed': 'noteStyle.errors.saveFailed',
};

export function NoteStyleDialog({ pageId }: { pageId?: PageId }) {
  const { t } = useTranslation();
  const state = useWorkspace();
  const prefs = usePreferences();
  const isDefault = pageId === undefined;
  const page = pageId ? state.pages[pageId] : undefined;
  const [snapshot] = useState(() => (pageId ? getSession().readNoteStyle(pageId) : null));
  const [resetDefault, setResetDefault] = useState(false);
  const [draft, setDraft] = useState<NoteStyle>(() => {
    if (isDefault)
      return {
        ...resolveDefaultNoteStyle(prefs.defaultNoteStyle, prefs.font, prefs.width),
        formulaResultBackground: prefs.defaultCalculatedResultBackground,
      };
    if (snapshot?.ok && snapshot.value.style)
      return {
        ...snapshot.value.style,
        formulaResultBackground: resolveFormulaResultBackground(
          snapshot.value.style.formulaResultBackground,
          page?.calculatedResultBackground,
        ),
      };
    return {
      ...legacyNoteStyle(prefs.font, pageId ? prefs.pageWidths[pageId] ?? prefs.width : prefs.width),
      formulaResultBackground: resolveFormulaResultBackground(undefined, page?.calculatedResultBackground),
    };
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const update = <K extends keyof NoteStyle>(field: K, value: NoteStyle[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setResetDefault(false);
  };

  const cancel = () => {
    if (!saving) closeDialog();
  };

  const save = async () => {
    if (saving) return;
    if (isDefault) {
      const { formulaResultBackground: _background, ...defaultStyle } = draft;
      setPreferences({ defaultNoteStyle: resetDefault ? undefined : defaultStyle });
      closeDialog();
      return;
    }
    if (!pageId || !snapshot?.ok) return;
    setSaving(true);
    setError('');
    try {
      const result = await getSession().setNoteStyle({
        pageId,
        style: draft,
        expectedRevision: snapshot.value.revision,
      });
      if (!result.ok) {
        setError(t(FAILURE_KEYS[result.code]));
        return;
      }
      closeDialog();
    } catch {
      setError(t('noteStyle.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const reset = () => {
    setDraft({
      ...legacyNoteStyle(prefs.font, pageId ? prefs.pageWidths[pageId] ?? prefs.width : prefs.width),
      formulaResultBackground: prefs.defaultCalculatedResultBackground,
    });
    setResetDefault(isDefault);
    setError('');
  };

  const unavailable = !isDefault && (!snapshot?.ok || !page || page.kind !== 'page');

  const root = `note-style-preview font-${draft.font} width-${draft.width}`;
  const previewFormulaResultBackground = isDefault
    ? prefs.defaultCalculatedResultBackground
    : resolveFormulaResultBackground(draft.formulaResultBackground, page?.calculatedResultBackground);
  const styleVars = {
    '--note-font-size': `${draft.fontSize}px`,
    '--note-line-height': String(draft.lineHeight),
    '--note-block-spacing': `${draft.blockSpacing}px`,
    width: draft.width === 'comfortable' ? '68%' : draft.width === 'wide' ? '84%' : '100%',
  } as React.CSSProperties;

  return (
    <Dialog
      title={isDefault ? t('settings.appearance.defaultNoteStyle') : t('noteStyle.title')}
      onClose={cancel}
      size="large"
      className="note-style-dialog"
      footer={
        <>
          <button type="button" className="link-button" onClick={reset} disabled={saving}>
            {t('noteStyle.reset')}
          </button>
          <span className="note-style-dialog-spacer" />
          <button type="button" className="button" onClick={cancel} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="button primary"
            data-autofocus
            onClick={() => void save()}
            disabled={saving || (!isDefault && (!snapshot?.ok || !page || page.kind !== 'page'))}
          >
            {saving ? t('noteStyle.saving') : t('common.save')}
          </button>
        </>
      }
    >
      {unavailable ? (
        <p className="banner is-error" role="alert">
          {snapshot && !snapshot.ok ? t(FAILURE_KEYS[snapshot.code]) : t('noteStyle.unsupported')}
        </p>
      ) : (
        <div className="note-style-layout">
          <section className="note-style-controls" aria-label={t('noteStyle.controls')}>
            <label className="note-style-select">
              <span>{t('noteStyle.font')}</span>
              <select
                className="text-input"
                value={draft.font}
                onChange={(event) => update('font', event.target.value as NoteStyleFont)}
              >
                <option value="serif">{t('noteStyle.fonts.serif')}</option>
                <option value="sans">{t('noteStyle.fonts.sans')}</option>
                <option value="mono">{t('noteStyle.fonts.mono')}</option>
              </select>
            </label>
            {!isDefault && (
              <label className="note-style-toggle">
                <input
                  type="checkbox"
                  checked={draft.formulaResultBackground ?? page?.calculatedResultBackground ?? true}
                  onChange={(event) => update('formulaResultBackground', event.target.checked)}
                />
                <span>{t('noteStyle.formulaResultBackground')}</span>
              </label>
            )}
            <RangeControl
              label={t('noteStyle.fontSize')}
              value={draft.fontSize}
              min={12}
              max={32}
              step={0.5}
              output={`${draft.fontSize}px`}
              onChange={(value) => update('fontSize', value)}
            />
            <RangeControl
              label={t('noteStyle.lineHeight')}
              value={draft.lineHeight}
              min={1.2}
              max={2.4}
              step={0.05}
              output={draft.lineHeight.toFixed(2)}
              onChange={(value) => update('lineHeight', value)}
            />
            <RangeControl
              label={t('noteStyle.blockSpacing')}
              value={draft.blockSpacing}
              min={0}
              max={40}
              step={1}
              output={`${draft.blockSpacing}px`}
              onChange={(value) => update('blockSpacing', value)}
            />
            <label className="note-style-select">
              <span>{t('noteStyle.width')}</span>
              <select
                className="text-input"
                value={draft.width}
                onChange={(event) => update('width', event.target.value as NoteStyleWidth)}
              >
                <option value="comfortable">{t('noteStyle.widths.comfortable')}</option>
                <option value="wide">{t('noteStyle.widths.wide')}</option>
                <option value="full">{t('noteStyle.widths.full')}</option>
              </select>
            </label>
          </section>
          <section className="note-style-preview-section" aria-label={t('noteStyle.preview')}>
            <article
              className={root}
              data-note-style="preview"
              data-formula-result-background={previewFormulaResultBackground ? 'true' : 'false'}
              style={styleVars}
            >
              <h2 className="note-style-preview-title">{t('noteStyle.previewTitle')}</h2>
              <div className="prose note-style-preview-body">
                <h3>{t('noteStyle.previewHeading')}</h3>
                <p>
                  {t('noteStyle.previewText')}{' '}
                  <a className="page-link" href="#preview" onClick={(event) => event.preventDefault()}>
                    {t('noteStyle.previewLink')}
                  </a>
                </p>
                <p>
                  <button type="button" className="relation-chip" tabIndex={-1}>
                    {t('noteStyle.previewRelation')}
                  </button>
                </p>
                <p>
                  <span className="calculated-result">
                    <span className="calculated-result-name">{t('formulaResult.defaultName')}</span>
                    <span className="calculated-result-value">12</span>
                  </span>
                </p>
              </div>
            </article>
          </section>
        </div>
      )}
      {error && <p className="note-style-error" role="alert">{error}</p>}
    </Dialog>
  );
}

function RangeControl({
  label,
  value,
  min,
  max,
  step,
  output,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  output: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="note-style-range">
      <span className="note-style-range-label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output>{output}</output>
    </label>
  );
}
