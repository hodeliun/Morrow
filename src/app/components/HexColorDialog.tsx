import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { validHexColor } from '../../core/model';
import type { HexColor } from '../../core/model';
import { closeDialog } from '../ui';
import { Dialog } from './primitives';
import { t } from '../i18n';

export function HexColorDialog({
  title,
  value,
  onSave,
  onCancel,
}: {
  title: string;
  value: string;
  onSave: (color: HexColor) => void;
  onCancel?: () => void;
}) {
  const formId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState(value);
  const [pickerValue, setPickerValue] = useState<string>(validHexColor(value) ?? '#fbf3db');
  const color = validHexColor(draft);

  const cancel = () => {
    closeDialog();
    onCancel?.();
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!color) return;
    closeDialog();
    onSave(color);
  };

  return (
    <Dialog
      title={title}
      size="small"
      onClose={cancel}
      footer={
        <>
          <button type="button" className="button" onClick={cancel}>
            {t('common.cancel')}
          </button>
          <button type="submit" form={formId} className="button primary" disabled={!color}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <form id={formId} className="hex-color-dialog" onSubmit={save}>
        <label className="hex-color-field">
          <span>{t('editor.hexColorFor', { target: title })}</span>
          <span className="hex-color-inputs">
            <input
              type="color"
              aria-label={title}
              value={pickerValue}
              onChange={(event) => {
                setPickerValue(event.target.value);
                setDraft(event.target.value);
              }}
            />
            <input
              className="text-input"
              type="text"
              data-autofocus
              aria-label={t('editor.hexColorFor', { target: title })}
              aria-invalid={!color}
              aria-describedby={errorId}
              value={draft}
              placeholder="#RRGGBB"
              maxLength={7}
              spellCheck={false}
              onChange={(event) => {
                setDraft(event.target.value);
                const next = validHexColor(event.target.value);
                if (next) setPickerValue(next);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
          </span>
        </label>
        <span className="field-error" id={errorId} role="status">
          {!color ? t('editor.invalidHexColor') : ''}
        </span>
      </form>
    </Dialog>
  );
}
