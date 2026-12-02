import { ChevronsUpDown, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { foldText } from '../../../core/search';
import { t } from '../../i18n';
import { Emoji } from '../Emoji';
import { Popover } from '../Popover';
import { propertyIconCatalog } from './formatCatalogs';

/** Searchable icon selector for database properties, omitting default when cleared. */
export function PropertyIconPicker({
  value,
  onChange,
  disabled,
}: {
  value: string | undefined;
  onChange: (icon: string | undefined) => void;
  disabled?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState('');
  const catalog = useMemo(() => propertyIconCatalog(), []);
  const currentOption = value ? catalog.find((item) => item.value === value) : undefined;
  const shown = useMemo(() => {
    const folded = foldText(query.trim());
    if (!folded) return catalog.slice(0, 72);
    return catalog.filter((item) => foldText(item.keywords).includes(folded)).slice(0, 72);
  }, [catalog, query]);

  return (
    <>
      <button
        type="button"
        className="select-button db-icon-button"
        data-action="prop-icon-picker"
        aria-label={t('database.icon')}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        disabled={disabled}
        onClick={(event) => {
          setQuery('');
          setAnchor(anchor ? null : event.currentTarget);
        }}
      >
        <span className="db-icon-button-label">
          {value ? (
            <>
              <Emoji emoji={value} className="db-prop-icon-preview" />
              <span>{currentOption?.name ?? value}</span>
            </>
          ) : (
            <span className="select-placeholder">{t('database.defaultIcon')}</span>
          )}
        </span>
        <ChevronsUpDown size={14} />
      </button>
      {anchor && (
        <Popover
          anchor={anchor}
          onClose={() => setAnchor(null)}
          label={t('database.icon')}
          className="db-icon-popover"
        >
          <div className="db-icon-picker">
            <label className="select-search">
              <Search size={14} />
              <input
                data-autofocus
                data-action="prop-icon-search"
                placeholder={t('database.searchIcons')}
                aria-label={t('database.searchIcons')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <div className="db-icon-grid" role="listbox" aria-label={t('database.icon')}>
              {shown.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="option"
                  aria-selected={value === item.value}
                  data-action="prop-icon-option"
                  data-icon-value={item.value}
                  className={`db-icon-option${value === item.value ? ' is-selected' : ''}`}
                  title={item.name}
                  aria-label={item.name}
                  onClick={() => {
                    setAnchor(null);
                    anchor.focus();
                    onChange(item.value);
                  }}
                >
                  <Emoji emoji={item.value} />
                </button>
              ))}
              {shown.length === 0 && <p className="select-empty">{t('common.noMatches')}</p>}
            </div>
            {value && (
              <button
                type="button"
                className="select-footer"
                data-action="prop-icon-clear"
                onClick={() => {
                  setAnchor(null);
                  anchor.focus();
                  onChange(undefined);
                }}
              >
                <X size={13} /> {t('database.useDefaultIcon')}
              </button>
            )}
          </div>
        </Popover>
      )}
    </>
  );
}
