import {
  ArrowDown,
  ArrowDownAZ,
  ArrowDownUp,
  ArrowUp,
  ArrowUpAZ,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardList,
  Columns3,
  Download,
  Eye,
  EyeOff,
  Filter,
  GalleryVerticalEnd,
  GanttChart,
  GitFork,
  LayoutDashboard,
  LayoutList,
  Maximize2,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Table2,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { dateKey } from '../../../core/daily';
import { dateTimeCalendarDay, isValidCivilDate, parseDateTimeInput } from '../../../core/dateTimeDuration';
import { inspectDatabaseDependencies } from '../../../core/databaseDependencies';
import type { DatabaseDependencyMap } from '../../../core/databaseDependencies';
import {
  databaseRowLabel,
  filterOpsFor,
  arrangeGroups,
  groupKey,
  groupRows,
  moveGroup,
  propType,
  rowsOf,
  TITLE_PROP,
  titleColumnLabel,
  moveKey,
  viewColumns,
  VIEW_LABELS,
  visibleRows,
  newView,
  valueOf,
} from '../../../core/database';
import { displayTitle, VIEW_TYPES } from '../../../core/model';
import { unclaimedKeys } from '../../../core/properties';
import { MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH } from '../../../core/migrations';
import type {
  DocNode,
  DatabaseDef,
  FilterOp,
  PageId,
  PageMeta,
  PropDef,
  PropValue,
  ViewDef,
  ViewType,
} from '../../../core/model';
import { fileUrl } from '../../platform/attachments';
import { newId, pickFiles, saveFile } from '../../platform/files';
import { eventsToIcs, parseIcs } from '../../../core/ics';
import { toast } from '../../ui';
import { openPage } from '../../router';
import { getState, run, useWorkspace } from '../../workspace';
import { usePreferences } from '../../platform/preferences';
import { Menu } from '../Menu';
import { Popover } from '../Popover';
import { Switch } from '../primitives';
import { Emoji } from '../Emoji';
import { PageIcon } from '../Sidebar';
import {
  addColumnsFromPages,
  createRow,
  insertPropertyAt,
  setDisplayProperty,
  setTitleLabel,
  setValue,
  titleLabelConflicts,
  updateDatabase,
  updateView,
} from './data';
import { BulkEditBar, toggleRowSelection } from './BulkEdit';
import { Grouped, Limited } from './Grouped';
import { AutomationsPanel } from './AutomationsPanel';
import { DashboardView } from './DashboardView';
import { FormView } from './FormView';
import { TimelineView } from './TimelineView';
import {
  Chip,
  DraftInput,
  NewProperty,
  PropertyCreationForm,
  PropertyDisplay,
  PropertyInput,
} from './PropertyValue';
import { ColumnDescription, ColumnFilterControl, PropertySettings } from './PropertySettings';
import { dateLocale, t, tp, useTranslation } from '../../i18n';
import { filterLabel, propLabel, viewLabel, viewName } from '../../i18n/labels';

const VIEW_ICONS: Record<ViewType, LucideIcon> = {
  table: Table2,
  board: Columns3,
  calendar: Calendar,
  list: LayoutList,
  gallery: GalleryVerticalEnd,
  dashboard: LayoutDashboard,
  timeline: GanttChart,
  form: ClipboardList,
};

const viewKey = (id: PageId) => `morrow.view.${id}`;

function readViewChoice(id: PageId): string | null {
  try {
    return localStorage.getItem(viewKey(id));
  } catch {
    return null;
  }
}

export function DatabaseView({
  page,
  editable,
  onlyView = null,
}: {
  page: PageMeta;
  editable: boolean;
  // one view shown alone, without the tabs for the others, as a database embedded with #view does
  onlyView?: string | null;
}) {
  useTranslation();
  const state = useWorkspace();
  const database = useMemo(() => page.database ?? { properties: [], views: [] }, [page.database]);
  const [viewId, setViewId] = useState<string | null>(() => readViewChoice(page.id));
  const view =
    database.views.find((candidate) => candidate.id === (onlyView ?? viewId)) ?? database.views[0] ?? null;
  const [searchDraftByView, setSearchDraftByView] = useState<
    Record<string, { baseSearch: string; draft: string }>
  >({});
  const savedSearch = view?.search ?? '';
  const storedSearch = view ? searchDraftByView[view.id] : undefined;
  const searchDraft =
    view && storedSearch?.baseSearch === savedSearch ? storedSearch.draft : savedSearch;
  const searchView = useMemo(
    () => (view && (view.search ?? '') !== searchDraft ? { ...view, search: searchDraft } : view),
    [searchDraft, view],
  );
  const allRows = useMemo(() => rowsOf(state, page.id), [state, page.id]);
  const rows = useMemo(
    () => (searchView ? visibleRows(allRows, searchView, database) : allRows),
    [allRows, searchView, database],
  );
  const commitSearchDraft = (valueOverride?: string) => {
    if (!view) return;
    const nextValue = (valueOverride ?? searchDraft).slice(0, 500);
    if (!editable) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
    if (nextValue === (view.search ?? '')) return;
    updateView(page.id, view.id, (current) => {
      const { search: _old, ...rest } = current;
      return nextValue.trim() ? { ...rest, search: nextValue } : rest;
    });
  };
  const cancelSearchDraft = () => {
    if (!view) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
  };
  const clearViewFilters = () => {
    if (!view) return;
    setSearchDraftByView((current) => {
      const next = { ...current };
      delete next[view.id];
      return next;
    });
    if (!editable) return;
    if (view.filters.length === 0 && !(view.search ?? '').trim()) return;
    updateView(page.id, view.id, (current) => {
      const { search: _old, ...rest } = current;
      return { ...rest, filters: [] };
    });
  };
  const [tabMenu, setTabMenu] = useState<{ view: ViewDef; anchor: HTMLElement } | null>(null);
  const [movingView, setMovingView] = useState<string | null>(null);
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const selectionScope = `${page.id}:${view?.id ?? ''}`;
  const [selection, setSelection] = useState<{ scope: string; ids: Set<PageId> }>(() => ({
    scope: selectionScope,
    ids: new Set(),
  }));
  const selected = useMemo(
    () => (selection.scope === selectionScope ? selection.ids : new Set<PageId>()),
    [selection, selectionScope],
  );
  const lastSelectedRef = useRef<{ scope: string; id: PageId | null }>({ scope: selectionScope, id: null });

  const choose = (id: string) => {
    setViewId(id);
    try {
      localStorage.setItem(viewKey(page.id), id);
    } catch {
      // the choice is only remembered for convenience
    }
  };

  // a database always has at least one view
  useEffect(() => {
    if (editable && database.views.length === 0)
      updateDatabase(page.id, (current) => ({ ...current, views: [newView('table', current, newId)] }));
  }, [editable, database.views.length, page.id]);

  const selectedRows = useMemo(
    () => (view?.type === 'table' && editable ? rows.filter((row) => selected.has(row.id)) : []),
    [view?.type, editable, rows, selected],
  );

  if (!view) return null;
  // properties in the order of the view's columns, for cards and lists as well as the table
  const visible = viewColumns(view, database.properties).filter(
    (column): column is PropDef => column !== TITLE_PROP && !view.hidden.includes(column.id),
  );
  const clearSelection = () => {
    setSelection({ scope: selectionScope, ids: new Set() });
    lastSelectedRef.current = { scope: selectionScope, id: null };
  };
  const toggleRow = (id: PageId, shiftKey: boolean, visibleRowIds: PageId[]) => {
    const anchor = lastSelectedRef.current.scope === selectionScope ? lastSelectedRef.current.id : null;
    setSelection((current) => {
      const base = current.scope === selectionScope ? current.ids : new Set<PageId>();
      return {
        scope: selectionScope,
        ids: toggleRowSelection(base, visibleRowIds, id, anchor, shiftKey),
      };
    });
    lastSelectedRef.current = { scope: selectionScope, id };
  };
  const toggleAllRows = (ids: PageId[], checked: boolean) => {
    setSelection((current) => {
      const next = new Set(current.scope === selectionScope ? current.ids : []);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return { scope: selectionScope, ids: next };
    });
    lastSelectedRef.current = { scope: selectionScope, id: null };
  };

  return (
    <section
      className="database"
      aria-label={t('sidebar.database')}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          selectedRows.length > 0 &&
          !(event.target as HTMLElement).closest('input, textarea, select, [role="dialog"]')
        ) {
          clearSelection();
        }
      }}
    >
      <div className="db-bar">
        <div className="db-tabs" role="tablist" aria-label={t('database.views')}>
          {(onlyView ? database.views.filter((candidate) => candidate.id === view.id) : database.views).map(
            (candidate) => {
              const Icon = VIEW_ICONS[candidate.type];
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="tab"
                  aria-selected={candidate.id === view.id}
                  className={`db-tab${candidate.id === view.id ? ' is-active' : ''}${movingView === candidate.id ? ' is-moving' : ''}`}
                  onClick={() => choose(candidate.id)}
                  // a view is dragged along the tabs to another place
                  draggable={editable}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/x-morrow-view', candidate.id);
                    setMovingView(candidate.id);
                  }}
                  onDragEnd={() => setMovingView(null)}
                  onDragOver={(event) => movingView && event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    const moved = movingView;
                    setMovingView(null);
                    if (!moved || moved === candidate.id) return;
                    updateDatabase(page.id, (current) => {
                      const order = moveKey(
                        current.views.map((item) => item.id),
                        moved,
                        candidate.id,
                      );
                      return {
                        ...current,
                        views: order.map((id) => current.views.find((item) => item.id === id)!),
                      };
                    });
                  }}
                  onContextMenu={(event) => {
                    if (!editable) return;
                    event.preventDefault();
                    setTabMenu({ view: candidate, anchor: event.currentTarget });
                  }}
                  onDoubleClick={(event) =>
                    editable && setTabMenu({ view: candidate, anchor: event.currentTarget })
                  }
                >
                  <Icon size={14} /> {viewName(candidate)}
                </button>
              );
            },
          )}
          {editable && !onlyView && (
            <button
              type="button"
              className="icon-button small"
              aria-label={t('database.addAView')}
              onClick={(event) => setAddMenu(event.currentTarget)}
            >
              <Plus size={14} />
            </button>
          )}
        </div>
        <Toolbar
          dbId={page.id}
          database={database}
          view={searchView ?? view}
          rows={allRows}
          editable={editable}
          onlyView={onlyView}
          searchDraft={searchDraft}
          onSearchDraftChange={(value) => {
            setSearchDraftByView((current) => ({
              ...current,
              [view.id]: { baseSearch: savedSearch, draft: value.slice(0, 500) },
            }));
          }}
          onSearchCommit={commitSearchDraft}
          onSearchCancel={cancelSearchDraft}
          onClearFilters={clearViewFilters}
        />
      </div>
      {editable && <ColumnSuggestion dbId={page.id} database={database} rows={allRows} />}
      {selectedRows.length > 0 && (
        <BulkEditBar
          dbId={page.id}
          database={database}
          selectedRows={selectedRows}
          onClear={clearSelection}
        />
      )}

      {(view.type === 'table' || view.type === 'list' || view.type === 'gallery') &&
        (() => {
          // a table, list or gallery, split into groups when the view groups its rows
          const draw = (shown: PageMeta[]) =>
            view.type === 'table' ? (
              <TableView
                dbId={page.id}
                database={database}
                view={view}
                rows={shown}
                props={visible}
                editable={editable}
                selectedIds={selected}
                onToggleRow={(id, shiftKey) =>
                  toggleRow(
                    id,
                    shiftKey,
                    shown.map((item) => item.id),
                  )
                }
                onToggleAll={toggleAllRows}
              />
            ) : view.type === 'list' ? (
              <ListView rows={shown} props={visible} database={database} />
            ) : (
              <GalleryView rows={shown} props={visible} database={database} />
            );
          const grouped = !!view.groupBy && database.properties.some((prop) => prop.id === view.groupBy);
          return grouped ? (
            <Grouped dbId={page.id} database={database} view={view} rows={rows} editable={editable}>
              {draw}
            </Grouped>
          ) : (
            <Limited key={view.id} view={view} rows={rows}>
              {draw}
            </Limited>
          );
        })()}
      {view.type === 'board' && (
        <BoardView
          dbId={page.id}
          database={database}
          view={view}
          rows={rows}
          props={visible}
          editable={editable}
        />
      )}
      {view.type === 'dashboard' && (
        <DashboardView dbId={page.id} database={database} view={view} rows={rows} editable={editable} />
      )}
      {view.type === 'calendar' && (
        <CalendarView
          dbId={page.id}
          database={database}
          view={view}
          rows={rows}
          props={visible}
          editable={editable}
        />
      )}
      {view.type === 'timeline' && (
        <TimelineView database={database} view={view} rows={rows} editable={editable} />
      )}
      {view.type === 'form' && (
        <FormView dbId={page.id} database={database} hidden={view.hidden} editable={editable} />
      )}
      {view.type !== 'table' && view.type !== 'dashboard' && view.type !== 'form' && editable && (
        <button type="button" className="db-new-row" onClick={() => newRowAndOpen(page.id, {})}>
          <Plus size={14} /> {t('database.new')}
        </button>
      )}
      <p className="db-count muted small">
        {rows.length === allRows.length
          ? tp('database.rows', rows.length)
          : t('database.rowsOf', { count: rows.length, total: allRows.length })}
      </p>

      {addMenu && (
        <Menu
          anchor={addMenu}
          label={t('database.addAView')}
          onClose={() => setAddMenu(null)}
          entries={VIEW_TYPES.map((type) => ({
            label: viewLabel(type),
            icon: VIEW_ICONS[type],
            onSelect: () => {
              const created = newView(type, database, newId);
              if (updateDatabase(page.id, (current) => ({ ...current, views: [...current.views, created] })))
                choose(created.id);
            },
          }))}
        />
      )}
      {tabMenu && (
        <ViewSettings
          dbId={page.id}
          database={database}
          view={tabMenu.view}
          anchor={tabMenu.anchor}
          onClose={() => setTabMenu(null)}
        />
      )}
    </section>
  );
}

// the rows with a date go out as a calendar file, all day events on their dates
function exportIcs(dbId: PageId, propId: string, rows: PageMeta[]): void {
  const page = getState().pages[dbId];
  const events = rows.flatMap((row) => {
    const value = row.properties[propId];
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)
      ? [
          {
            uid: `${row.id}@morrow`,
            date: value.slice(0, 10),
            time: null,
            title: displayTitle(row),
            description: '',
          },
        ]
      : [];
  });
  const name = page ? displayTitle(page) : 'Calendar';
  saveFile(`${name}.ics`, eventsToIcs(name, events), 'text/calendar');
}

// each event in a calendar file becomes a row on its date, with its notes as the row's text
async function importIcs(dbId: PageId, propId: string): Promise<void> {
  const [file] = await pickFiles('.ics,text/calendar', false);
  if (!file) return;
  const events = parseIcs(await file.text());
  for (const event of events.slice(0, 2000)) {
    const id = createRow(dbId, { [propId]: event.date }, event.title || event.date);
    if (id && event.description)
      run({
        type: 'page.setDoc',
        id,
        now: Date.now(),
        doc: {
          type: 'doc',
          content: event.description
            .split('\n')
            .map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
        },
      });
  }
  toast(t('database.importedIcs', { count: events.length }));
}

function newRowAndOpen(dbId: PageId, values: Record<string, PropValue>): void {
  const id = createRow(dbId, values);
  if (id) openPage(id);
}

function withViewType(current: ViewDef, type: ViewType, database: DatabaseDef): ViewDef {
  const fresh = newView(type, database, () => current.id);
  return {
    ...current,
    type,
    groupBy: current.groupBy ?? fresh.groupBy,
    dateProp: current.dateProp ?? fresh.dateProp,
    ...(type === 'timeline'
      ? { endProp: current.endProp !== undefined ? current.endProp : fresh.endProp }
      : {}),
  };
}

function ViewSettings({
  dbId,
  database,
  view,
  anchor,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} label={t('database.viewSettings')}>
      <label className="field">
        <span>{t('database.name')}</span>
        <DraftInput
          type="text"
          label={t('database.viewName')}
          className="text-input small"
          value={view.name}
          editable
          onCommit={(name) =>
            updateView(dbId, view.id, (current) => ({
              ...current,
              name: name.trim() || VIEW_LABELS[current.type],
            }))
          }
        />
      </label>
      <label className="field">
        <span>{t('slash.sections.layout')}</span>
        <select
          className="text-input small"
          value={view.type}
          onChange={(event) =>
            updateView(dbId, view.id, (current) => withViewType(current, event.target.value as ViewType, database))
          }
        >
          {VIEW_TYPES.map((type) => (
            <option key={type} value={type}>
              {viewLabel(type)}
            </option>
          ))}
        </select>
      </label>
      <div className="popover-actions">
        <button
          type="button"
          className="button small"
          onClick={() => {
            updateDatabase(dbId, (current) => ({
              ...current,
              views: [...current.views, { ...view, id: newId(), name: `${view.name} copy` }],
            }));
            onClose();
          }}
        >
          {t('pageMenu.duplicate')}
        </button>
        <button
          type="button"
          className="button small danger"
          disabled={database.views.length <= 1}
          onClick={() => {
            updateDatabase(dbId, (current) => ({
              ...current,
              views: current.views.filter((candidate) => candidate.id !== view.id),
            }));
            onClose();
          }}
        >
          <Trash2 size={13} /> {t('database.deleteView')}
        </button>
      </div>
    </Popover>
  );
}

type ToolPanel = 'options' | 'filter' | 'sort' | 'properties' | 'layout' | 'automations' | 'dependencies';

// the frontmatter keys rows already have but no column shows yet, such as the properties of notes that
// came from obsidian, offered once until they are added or dismissed
function ColumnSuggestion({
  dbId,
  database,
  rows,
}: {
  dbId: PageId;
  database: DatabaseDef;
  rows: PageMeta[];
}) {
  const keys = useMemo(() => unclaimedKeys(database, rows), [database, rows]);
  const storageKey = `morrow.columns-dismissed.${dbId}`;
  const [dismissed, setDismissed] = useState<string>(() => {
    try {
      return localStorage.getItem(storageKey) ?? '';
    } catch {
      return '';
    }
  });
  const signature = keys.join('\n');
  if (keys.length === 0 || dismissed === signature) return null;
  const names = keys.slice(0, 4).join(', ');
  const shown = keys.length > 4 ? t('database.andMore', { names, count: keys.length - 4 }) : names;
  return (
    <div className="db-suggest" role="note">
      <Columns3 size={14} />
      <span>{tp('database.suggestColumns', keys.length, { names: shown })}</span>
      <button type="button" className="button small" onClick={() => addColumnsFromPages(dbId, keys)}>
        {t('database.addAsColumns')}
      </button>
      <button
        type="button"
        className="icon-button tiny"
        aria-label={t('common.dismiss')}
        onClick={() => {
          setDismissed(signature);
          try {
            localStorage.setItem(storageKey, signature);
          } catch {
            // only a convenience
          }
        }}
      >
        <X size={13} />
      </button>
    </div>
  );
}

function Toolbar({
  dbId,
  database,
  view,
  rows,
  editable,
  onlyView,
  searchDraft,
  onSearchDraftChange,
  onSearchCommit,
  onSearchCancel,
  onClearFilters,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
  editable: boolean;
  onlyView: string | null;
  searchDraft: string;
  onSearchDraftChange: (value: string) => void;
  onSearchCommit: (value?: string) => void;
  onSearchCancel: () => void;
  onClearFilters: () => void;
}) {
  const state = useWorkspace();
  const unclaimed = useMemo(() => unclaimedKeys(database, rows), [database, rows]);
  const dependencyMap = useMemo(() => inspectDatabaseDependencies(state, dbId), [state, dbId]);
  const [panel, setPanel] = useState<{ kind: ToolPanel; anchor: HTMLElement } | null>(null);
  const optionsAnchorRef = useRef<HTMLButtonElement>(null);
  const open = (kind: ToolPanel) => (event: React.MouseEvent<HTMLElement>) =>
    setPanel({ kind, anchor: event.currentTarget });
  const names = [
    { id: TITLE_PROP, name: titleColumnLabel(database, t('database.name')), type: 'text' as const },
    ...database.properties,
  ];
  const activeCount = view.filters.length + (searchDraft.trim() ? 1 : 0);
  const changeViewType = (type: ViewType) =>
    updateView(dbId, view.id, (current) => withViewType(current, type, database));

  return (
    <div className="db-tools">
      <select
        className="text-input small db-layout-select"
        aria-label={t('slash.sections.layout')}
        title={t('slash.sections.layout')}
        value={view.type}
        disabled={!editable || !!onlyView}
        onChange={(event) => changeViewType(event.target.value as ViewType)}
      >
        {VIEW_TYPES.map((type) => (
          <option key={type} value={type}>
            {viewLabel(type)}
          </option>
        ))}
      </select>
      {view.type !== 'form' && (
        <label className="db-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            className="text-input small"
            aria-label={t('database.searchRows')}
            placeholder={t('database.searchRows')}
            value={searchDraft}
            onChange={(event) => onSearchDraftChange(event.target.value)}
            onBlur={(event) => onSearchCommit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                onSearchCommit(event.currentTarget.value);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onSearchCancel();
              }
            }}
          />
        </label>
      )}
      <button
        ref={optionsAnchorRef}
        type="button"
        className={`text-tool db-options-button${panel !== null ? ' is-active' : ''}`}
        onClick={open('options')}
        title={t('database.tableOptions')}
        aria-label={t('database.tableOptionsState', {
          filters: view.filters.length,
          sorts: view.sorts.length,
          search: searchDraft.trim() ? t('database.searchActive') : t('database.searchInactive'),
        })}
        aria-haspopup="dialog"
        aria-expanded={panel?.kind === 'options'}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span>{t('database.options')}</span>
        {view.filters.length > 0 && (
          <span className="db-options-count" aria-hidden="true">
            <Filter size={10} /> {view.filters.length}
          </span>
        )}
        {view.sorts.length > 0 && (
          <span className="db-options-count" aria-hidden="true">
            <ArrowDownUp size={10} /> {view.sorts.length}
          </span>
        )}
      </button>
      {activeCount > 0 && (
        <div className="db-filter-state" role="status">
          <span>{t('database.activeFilters', { count: activeCount })}</span>
          <button
            type="button"
            className="link-button"
            disabled={!editable && !searchDraft.trim()}
            onClick={onClearFilters}
          >
            {t('database.clearFilters')}
          </button>
        </div>
      )}
      {panel?.kind === 'options' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.tableOptions')}
          className="db-panel"
        >
          <div className="db-options-menu">
            {view.type !== 'form' && (
              <>
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable}
                  onClick={() =>
                    setPanel({ kind: 'filter', anchor: optionsAnchorRef.current ?? panel.anchor })
                  }
                >
                  <Filter size={14} />
                  <span>{t('database.filter')}</span>
                  {view.filters.length > 0 && (
                    <span className="db-options-item-badge">{view.filters.length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable}
                  onClick={() =>
                    setPanel({ kind: 'sort', anchor: optionsAnchorRef.current ?? panel.anchor })
                  }
                >
                  <ArrowDownUp size={14} />
                  <span>{t('database.sort')}</span>
                  {view.sorts.length > 0 && (
                    <span className="db-options-item-badge">{view.sorts.length}</span>
                  )}
                </button>
              </>
            )}
            {view.type !== 'dashboard' && view.type !== 'form' && (
              <button
                type="button"
                className="db-options-item"
                disabled={!editable}
                onClick={() =>
                  setPanel({ kind: 'layout', anchor: optionsAnchorRef.current ?? panel.anchor })
                }
              >
                <Settings2 size={14} />
                <span>
                  {view.type === 'calendar' || view.type === 'timeline'
                    ? t('database.date')
                    : view.groupBy
                      ? t('database.group')
                      : t('slash.sections.layout')}
                </span>
              </button>
            )}
            <button
              type="button"
              className="db-options-item"
              onClick={() =>
                setPanel({ kind: 'properties', anchor: optionsAnchorRef.current ?? panel.anchor })
              }
            >
              <Eye size={14} />
              <span>{t('database.properties')}</span>
            </button>
            <button
              type="button"
              className="db-options-item"
              data-action="db-dependencies"
              onClick={() =>
                setPanel({ kind: 'dependencies', anchor: optionsAnchorRef.current ?? panel.anchor })
              }
            >
              <GitFork size={14} />
              <span>{t('database.dependencies')}</span>
              {dependencyMap.totalImpactCount > 0 && (
                <span className="db-options-item-badge">{dependencyMap.totalImpactCount}</span>
              )}
            </button>
            {editable && (
              <button
                type="button"
                className="db-options-item"
                onClick={() =>
                  setPanel({ kind: 'automations', anchor: optionsAnchorRef.current ?? panel.anchor })
                }
              >
                <Zap size={14} />
                <span>{t('database.automations')}</span>
                {!!database.automations?.length && (
                  <span className="db-options-item-badge">{database.automations.length}</span>
                )}
              </button>
            )}
            {activeCount > 0 && (
              <>
                <div className="db-options-separator" />
                <button
                  type="button"
                  className="db-options-item"
                  disabled={!editable && !searchDraft.trim()}
                  onClick={() => {
                    onClearFilters();
                    setPanel(null);
                  }}
                >
                  <X size={14} />
                  <span>{t('database.clearFilters')}</span>
                </button>
              </>
            )}
          </div>
        </Popover>
      )}
      {panel?.kind === 'automations' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.automations')}
          className="db-panel is-wide"
        >
          <AutomationsPanel dbId={dbId} database={database} />
        </Popover>
      )}
      {panel?.kind === 'dependencies' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.dependenciesTitle')}
          className="db-panel is-wide"
        >
          <DatabaseDependenciesPanel
            database={database}
            map={dependencyMap}
            onOpenPage={(pageId) => {
              setPanel(null);
              openPage(pageId);
            }}
          />
        </Popover>
      )}
      {panel?.kind === 'filter' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.filters')}
          className="db-panel"
        >
          {view.filters.length === 0 && <p className="muted small">{t('database.noFilters')}</p>}
          {view.filters.map((rule) => {
            const type = propType(database, rule.prop) ?? 'text';
            const prop = database.properties.find((candidate) => candidate.id === rule.prop);
            const ops = filterOpsFor(type === 'title' ? 'text' : type);
            const needsValue = !['empty', 'notEmpty', 'checked', 'unchecked'].includes(rule.op);
            const change = (patch: Partial<typeof rule>) =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                filters: current.filters.map((item) => (item.id === rule.id ? { ...item, ...patch } : item)),
              }));
            return (
              <div key={rule.id} className="db-rule">
                <select
                  className="text-input small"
                  aria-label={t('database.property')}
                  value={rule.prop}
                  onChange={(event) => {
                    const nextType = propType(database, event.target.value) ?? 'text';
                    change({
                      prop: event.target.value,
                      op: filterOpsFor(nextType === 'title' ? 'text' : nextType)[0]!,
                      value: null,
                    });
                  }}
                >
                  {names.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <select
                  className="text-input small"
                  aria-label={t('database.condition')}
                  value={rule.op}
                  onChange={(event) => change({ op: event.target.value as FilterOp })}
                >
                  {ops.map((op) => (
                    <option key={op} value={op}>
                      {filterLabel(op)}
                    </option>
                  ))}
                </select>
                {needsValue &&
                  (prop && (prop.type === 'select' || prop.type === 'multiSelect') ? (
                    <select
                      className="text-input small"
                      aria-label={t('database.value')}
                      value={String(rule.value ?? '')}
                      onChange={(event) => change({ value: event.target.value || null })}
                    >
                      <option value="">{t('database.choose')}</option>
                      {prop.options.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="text-input small"
                      aria-label={t('database.value')}
                      type={prop?.type === 'number' ? 'number' : prop?.type === 'date' ? 'date' : 'text'}
                      value={rule.value === null ? '' : String(rule.value)}
                      onChange={(event) =>
                        change({
                          value:
                            prop?.type === 'number' && event.target.value
                              ? Number(event.target.value)
                              : event.target.value,
                        })
                      }
                    />
                  ))}
                <button
                  type="button"
                  className="icon-button tiny"
                  aria-label={t('database.removeFilter')}
                  onClick={() =>
                    updateView(dbId, view.id, (current) => ({
                      ...current,
                      filters: current.filters.filter((item) => item.id !== rule.id),
                    }))
                  }
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="link-button"
            onClick={() =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                filters: [...current.filters, { id: newId(), prop: TITLE_PROP, op: 'contains', value: '' }],
              }))
            }
          >
            <Plus size={13} /> {t('database.addAFilter')}
          </button>
        </Popover>
      )}
      {panel?.kind === 'sort' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.sorting')}
          className="db-panel"
        >
          {view.sorts.length === 0 && <p className="muted small">{t('database.noSorts')}</p>}
          {view.sorts.map((sort, index) => (
            <div key={`${sort.prop}-${index}`} className="db-rule">
              <select
                className="text-input small"
                aria-label={t('database.sortBy')}
                value={sort.prop}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.map((item, i) =>
                      i === index ? { ...item, prop: event.target.value } : item,
                    ),
                  }))
                }
              >
                {[
                  ...names,
                  { id: 'created', name: t('database.created') },
                  { id: 'updated', name: t('database.edited') },
                ].map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <select
                className="text-input small"
                aria-label={t('database.direction')}
                value={sort.dir}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.map((item, i) =>
                      i === index ? { ...item, dir: event.target.value === 'desc' ? 'desc' : 'asc' } : item,
                    ),
                  }))
                }
              >
                <option value="asc">{t('database.ascending')}</option>
                <option value="desc">{t('database.descending')}</option>
              </select>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.removeSort')}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    sorts: current.sorts.filter((_item, i) => i !== index),
                  }))
                }
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link-button"
            onClick={() =>
              updateView(dbId, view.id, (current) => ({
                ...current,
                sorts: [...current.sorts, { prop: TITLE_PROP, dir: 'asc' }],
              }))
            }
          >
            <Plus size={13} /> {t('database.addASort')}
          </button>
        </Popover>
      )}
      {panel?.kind === 'layout' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('slash.sections.layout')}
          className="db-panel"
        >
          {!onlyView && (
            <label className="field">
              <span>{t('slash.sections.layout')}</span>
              <select
                className="text-input small"
                value={view.type}
                onChange={(event) => changeViewType(event.target.value as ViewType)}
              >
                {VIEW_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {viewLabel(type)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>
              {view.type === 'board'
                ? t('database.groupCardsBy')
                : view.type === 'calendar'
                  ? t('database.placeRowsBy')
                  : view.type === 'timeline'
                    ? t('database.timelineStart')
                    : t('database.groupRowsBy')}
            </span>
            <select
              className="text-input small"
              value={
                (view.type === 'calendar' || view.type === 'timeline' ? view.dateProp : view.groupBy) ?? ''
              }
              onChange={(event) =>
                updateView(dbId, view.id, (current) =>
                  current.type === 'calendar' || current.type === 'timeline'
                    ? { ...current, dateProp: event.target.value || null }
                    : { ...current, groupBy: event.target.value || null },
                )
              }
            >
              <option value="">{t('database.none')}</option>
              {database.properties
                .filter((prop) =>
                  view.type === 'calendar' || view.type === 'timeline'
                    ? prop.type === 'date' || prop.type === 'datetime'
                    : ['select', 'multiSelect', 'checkbox'].includes(prop.type),
                )
                .map((prop) => (
                  <option key={prop.id} value={prop.id}>
                    {prop.name}
                  </option>
                ))}
            </select>
          </label>
          {view.type === 'timeline' && (
            <label className="field">
              <span>{t('database.timelineEnd')}</span>
              <select
                className="text-input small"
                value={view.endProp ?? ''}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    endProp: event.target.value || null,
                  }))
                }
              >
                <option value="">{t('database.timelineOneDay')}</option>
                {database.properties
                  .filter((prop) => (prop.type === 'date' || prop.type === 'datetime') && prop.id !== view.dateProp)
                  .map((prop) => (
                    <option key={prop.id} value={prop.id}>
                      {prop.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {view.type !== 'calendar' && view.type !== 'timeline' && view.groupBy && (
            <GroupSettings dbId={dbId} database={database} view={view} rows={rows} />
          )}
          {view.type === 'table' && (
            <>
              <label className="field">
                <span>{t('database.frozenColumns')}</span>
                <select
                  className="text-input small"
                  data-action="db-frozen-columns"
                  disabled={!editable}
                  value={String(view.frozen ?? 0)}
                  onChange={(event) =>
                    updateView(dbId, view.id, (current) => {
                      const { frozen: _old, ...rest } = current;
                      const frozen = Number(event.target.value);
                      return frozen > 0 ? { ...rest, frozen } : rest;
                    })
                  }
                >
                  <option value="0">{t('database.frozenNone')}</option>
                  {[1, 2, 3, 4].map((count) => (
                    <option key={count} value={count}>
                      {count === 1 ? t('database.frozenFirst') : t('database.frozenCount', { count })}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{t('database.rowHeight')}</span>
                <select
                  className="text-input small"
                  data-action="db-row-height"
                  disabled={!editable}
                  value={view.rowHeight ?? 'normal'}
                  onChange={(event) =>
                    updateView(dbId, view.id, (current) => {
                      const { rowHeight: _old, ...rest } = current;
                      const rowHeight = event.target.value;
                      return rowHeight === 'compact' || rowHeight === 'tall'
                        ? { ...rest, rowHeight }
                        : rest;
                    })
                  }
                >
                  <option value="compact">{t('database.rowHeightCompact')}</option>
                  <option value="normal">{t('database.rowHeightNormal')}</option>
                  <option value="tall">{t('database.rowHeightTall')}</option>
                </select>
              </label>
            </>
          )}
          {view.type !== 'calendar' && view.type !== 'board' && view.type !== 'timeline' && (
            <label className="field">
              <span>{t('database.loadLimit')}</span>
              <select
                className="text-input small"
                value={view.limit === undefined ? 'default' : String(view.limit)}
                onChange={(event) =>
                  updateView(dbId, view.id, (current) => {
                    const { limit: _old, ...rest } = current;
                    return event.target.value === 'default'
                      ? rest
                      : { ...rest, limit: Number(event.target.value) };
                  })
                }
              >
                <option value="default">{t('database.limitDefault')}</option>
                {[10, 25, 50, 100, 200, 500].map((count) => (
                  <option key={count} value={count}>
                    {t('database.limitRows', { count })}
                  </option>
                ))}
                <option value="0">{t('database.limitAll')}</option>
              </select>
            </label>
          )}
        </Popover>
      )}
      {panel?.kind === 'properties' && (
        <Popover
          anchor={panel.anchor}
          onClose={() => setPanel(null)}
          label={t('database.properties')}
          className="db-panel"
        >
          <ul className="db-prop-list">
            {database.properties.map((prop) => {
              const hidden = view.hidden.includes(prop.id);
              return (
                <li key={prop.id}>
                  <span className="db-prop-name">
                    {prop.icon && (
                      <span className="db-header-icon" aria-hidden="true">
                        <Emoji emoji={prop.icon} />
                      </span>
                    )}
                    {prop.name}
                  </span>
                  <span className="muted small">{propLabel(prop.type)}</span>
                  <button
                    type="button"
                    className="icon-button tiny"
                    aria-label={
                      hidden
                        ? t('database.showProp', { name: prop.name })
                        : t('database.hideProp', { name: prop.name })
                    }
                    disabled={!editable}
                    onClick={() =>
                      updateView(dbId, view.id, (current) => ({
                        ...current,
                        hidden: hidden
                          ? current.hidden.filter((id) => id !== prop.id)
                          : [...current.hidden, prop.id],
                      }))
                    }
                  >
                    {hidden ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </li>
              );
            })}
          </ul>
          {editable && <NewProperty dbId={dbId} database={database} />}
          {editable && unclaimed.length > 0 && (
            <>
              <p className="db-panel-heading">{t('database.inYourPages')}</p>
              <ul className="db-prop-list">
                {unclaimed.map((key) => (
                  <li key={key}>
                    <span className="db-prop-name">{key}</span>
                    <button
                      type="button"
                      className="icon-button tiny"
                      aria-label={t('database.addColumnAria', { key })}
                      title={t('database.addAsAColumn')}
                      onClick={() => addColumnsFromPages(dbId, [key])}
                    >
                      <Plus size={13} />
                    </button>
                  </li>
                ))}
              </ul>
              {unclaimed.length > 1 && (
                <button
                  type="button"
                  className="button small"
                  onClick={() => addColumnsFromPages(dbId, unclaimed)}
                >
                  {t('database.addAllAsColumns')}
                </button>
              )}
            </>
          )}
        </Popover>
      )}
    </div>
  );
}

// the groups of a grouped view: each can be left out or moved up or down, and empty ones hidden
function GroupSettings({
  dbId,
  database,
  view,
  rows,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
}) {
  const groups = groupRows(rows, view.groupBy, database);
  const ordered = arrangeGroups(groups, { ...view, hiddenGroups: [], hideEmptyGroups: false });
  const hidden = view.hiddenGroups ?? [];
  return (
    <>
      <p className="db-panel-heading">{t('database.groups')}</p>
      <ul className="db-prop-list db-group-list">
        {ordered.map((group, index) => {
          const key = groupKey(group);
          const off = hidden.includes(key);
          return (
            <li key={key}>
              <span className={`chip color-${group.color}`}>{group.label}</span>
              <span className="muted small">{group.rows.length}</span>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.moveGroupUp', { name: group.label })}
                disabled={index === 0}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    groupOrder: moveGroup(groups, current, key, -1),
                  }))
                }
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={t('database.moveGroupDown', { name: group.label })}
                disabled={index === ordered.length - 1}
                onClick={() =>
                  updateView(dbId, view.id, (current) => ({
                    ...current,
                    groupOrder: moveGroup(groups, current, key, 1),
                  }))
                }
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="icon-button tiny"
                aria-label={
                  off
                    ? t('database.showGroup', { name: group.label })
                    : t('database.hideGroup', { name: group.label })
                }
                onClick={() =>
                  updateView(dbId, view.id, (current) => {
                    const list = current.hiddenGroups ?? [];
                    return {
                      ...current,
                      hiddenGroups: off ? list.filter((item) => item !== key) : [...list, key],
                    };
                  })
                }
              >
                {off ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </li>
          );
        })}
      </ul>
      <label className="field-inline">
        <span>{t('database.hideEmptyGroups')}</span>
        <Switch
          label={t('database.hideEmptyGroups')}
          checked={view.hideEmptyGroups === true}
          onChange={(hideEmptyGroups) =>
            updateView(dbId, view.id, (current) => {
              const { hideEmptyGroups: _old, ...rest } = current;
              return hideEmptyGroups ? { ...rest, hideEmptyGroups: true } : rest;
            })
          }
        />
      </label>
    </>
  );
}

// rename a property, change its type or options, or delete it
interface ViewProps {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  rows: PageMeta[];
  props: PropDef[];
  editable: boolean;
}

function RowTitle({
  row,
  titleLabel,
  editable,
  autoFocus,
  expanded,
  onToggleExpand,
}: {
  row: PageMeta;
  titleLabel?: string;
  editable: boolean;
  autoFocus?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
}) {
  return (
    <div className="db-title">
      <span className="tree-icon">
        <PageIcon page={row} />
      </span>
      <DraftInput
        type="text"
        label={titleLabel ?? t('database.name')}
        className="db-title-input"
        value={row.title}
        placeholder={t('page.untitled')}
        editable={editable}
        onCommit={(title) => run({ type: 'page.rename', id: row.id, title, now: Date.now() })}
      />
      {autoFocus && <FocusLast />}
      {onToggleExpand && (
        <button
          type="button"
          className="icon-button tiny db-row-expand"
          data-action="db-row-expand"
          aria-expanded={Boolean(expanded)}
          aria-label={
            expanded
              ? t('database.collapseRow', { title: displayTitle(row) })
              : t('database.expandRow', { title: displayTitle(row) })
          }
          title={
            expanded
              ? t('database.collapseRow', { title: displayTitle(row) })
              : t('database.expandRow', { title: displayTitle(row) })
          }
          onClick={onToggleExpand}
        >
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      )}
      <button
        type="button"
        className="icon-button tiny db-open"
        aria-label={t('database.openTitle', { title: displayTitle(row) })}
        title={t('common.open')}
        onClick={() => openPage(row.id)}
      >
        <Maximize2 size={13} />
      </button>
    </div>
  );
}

// moves focus into the title of a row just added to a table
function FocusLast() {
  useEffect(() => {
    const inputs = document.querySelectorAll<HTMLInputElement>('.db-table .db-title-input');
    inputs[inputs.length - 1]?.focus();
  }, []);
  return null;
}

const TITLE_WIDTH = 260;
const COLUMN_WIDTH = 180;
const SELECT_WIDTH = 34;

function SelectAllCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="prop-checkbox db-row-checkbox"
      aria-label={t('database.selectAllRows')}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

// drag a column's right edge to size it, a double click goes back to the usual width
function ColumnResizer({
  width,
  onResize,
  onDone,
  onReset,
}: {
  width: number;
  onResize: (width: number) => void;
  onDone: (width: number) => void;
  onReset: () => void;
}) {
  return (
    <span
      className="db-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('database.dragToResize')}
      onDoubleClick={onReset}
      onPointerDown={(event) => {
        event.preventDefault();
        const handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        const start = event.clientX;
        let next = width;
        const move = (moved: PointerEvent) => {
          next = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width + moved.clientX - start));
          onResize(next);
        };
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          onDone(next);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      }}
    />
  );
}

function TableView({
  dbId,
  database,
  view,
  rows,
  props,
  editable,
  selectedIds,
  onToggleRow,
  onToggleAll,
}: ViewProps & {
  selectedIds: Set<PageId>;
  onToggleRow: (id: PageId, shiftKey: boolean) => void;
  onToggleAll: (ids: PageId[], checked: boolean) => void;
}) {
  const [header, setHeader] = useState<{ prop: PropDef; anchor: HTMLElement } | null>(null);
  const [titleMenuAnchor, setTitleMenuAnchor] = useState<HTMLElement | null>(null);
  const [inserting, setInserting] = useState<{
    anchorKey: string;
    position: 'before' | 'after';
    anchor: HTMLElement;
  } | null>(null);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [focusNew, setFocusNew] = useState<string | null>(null);
  const [expandedByView, setExpandedByView] = useState<Record<string, boolean>>({});
  const titleLabel = titleColumnLabel(database, t('database.name'));
  const shiftKeyRef = useRef(false);
  // the width being dragged, saved to the view once the drag ends
  const [dragging, setDragging] = useState<{ key: string; width: number } | null>(null);
  // the column being dragged to another place
  const [moving, setMoving] = useState<string | null>(null);
  const toggleExpandedRow = (rowId: PageId) => {
    const key = `${view.id}:${rowId}`;
    setExpandedByView((current) => ({ ...current, [key]: !current[key] }));
  };
  const rowHeight = view.rowHeight ?? 'normal';
  const columns = viewColumns(view, props);
  const keyOf = (column: (typeof columns)[number]) => (column === TITLE_PROP ? TITLE_PROP : column.id);
  const moveColumn = (key: string, before: string) =>
    updateView(dbId, view.id, (current) => ({
      ...current,
      columns: moveKey(viewColumns(current, database.properties).map(keyOf), key, before),
    }));
  const widthOf = (key: string) =>
    dragging?.key === key
      ? dragging.width
      : (view.widths?.[key] ?? (key === TITLE_PROP ? TITLE_WIDTH : COLUMN_WIDTH));
  const saveWidth = (key: string, width: number | null) => {
    setDragging(null);
    updateView(dbId, view.id, (current) => {
      const widths = { ...current.widths };
      if (width === null) delete widths[key];
      else widths[key] = width;
      return { ...current, widths };
    });
  };
  const resizer = (key: string) =>
    editable && (
      <ColumnResizer
        width={widthOf(key)}
        onResize={(width) => setDragging({ key, width })}
        onDone={(width) => saveWidth(key, width)}
        onReset={() => saveWidth(key, null)}
      />
    );
  const total =
    (editable ? SELECT_WIDTH : 0) +
    widthOf(TITLE_PROP) +
    props.reduce((sum, prop) => sum + widthOf(prop.id), 0) +
    (editable ? 36 : 0);
  const selectedCount = rows.filter((row) => selectedIds.has(row.id)).length;
  const allChecked = rows.length > 0 && selectedCount === rows.length;
  const someChecked = selectedCount > 0 && selectedCount < rows.length;
  // the first columns the view keeps in place while the table scrolls sideways, each from where the ones
  // before it end. the row checkboxes stay in place with them
  const frozen = Math.min(view.frozen ?? 0, columns.length);
  const lead = editable ? SELECT_WIDTH : 0;
  const stuck = (index: number, headerCell = false): React.CSSProperties | undefined => {
    if (index >= frozen) return undefined;
    let left = lead;
    for (let at = 0; at < index; at++) left += widthOf(keyOf(columns[at]!));
    return { position: 'sticky', left, zIndex: headerCell ? 3 : 2 };
  };
  const stuckClass = (index: number) =>
    index < frozen ? ` is-frozen${index === frozen - 1 ? ' is-frozen-last' : ''}` : '';
  const selectStuck = (headerCell = false): React.CSSProperties | undefined =>
    frozen > 0 ? { position: 'sticky', left: 0, zIndex: headerCell ? 3 : 2 } : undefined;
  return (
    <div className="db-table-wrap">
      <table
        className={`db-table${editable ? ' is-filled' : ''} is-row-${rowHeight}`}
        data-frozen-columns={frozen}
        data-row-height={rowHeight}
        style={{ width: total }}
      >
        <colgroup>
          {editable && <col className="db-col-select" style={{ width: SELECT_WIDTH }} />}
          {columns.map((column) => (
            <col key={keyOf(column)} style={{ width: widthOf(keyOf(column)) }} />
          ))}
          {/* the add column takes whatever room is left, so the others keep the width they were given */}
          {editable && <col />}
        </colgroup>
        <thead>
          <tr>
            {editable && (
              <th
                scope="col"
                className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`}
                style={selectStuck(true)}
              >
                <SelectAllCheckbox
                  checked={allChecked}
                  indeterminate={someChecked}
                  disabled={rows.length === 0}
                  onChange={(checked) =>
                    onToggleAll(
                      rows.map((row) => row.id),
                      checked,
                    )
                  }
                />
              </th>
            )}
            {columns.map((column, index) => {
              const key = keyOf(column);
              // a column is dragged by its header to another place, the name column too
              const drag = editable
                ? {
                    draggable: true,
                    onDragStart: (event: React.DragEvent) => {
                      if ((event.target as HTMLElement).closest('.db-resize')) return event.preventDefault();
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/x-morrow-column', key);
                      setMoving(key);
                    },
                    onDragEnd: () => setMoving(null),
                    onDragOver: (event: React.DragEvent) => {
                      if (moving) event.preventDefault();
                    },
                    onDrop: (event: React.DragEvent) => {
                      event.preventDefault();
                      if (moving) moveColumn(moving, key);
                      setMoving(null);
                    },
                  }
                : {};
              if (column === TITLE_PROP)
                return (
                  <th
                    key={key}
                    scope="col"
                    data-col-id={TITLE_PROP}
                    data-display-property={!database.displayPropertyId ? 'true' : undefined}
                    className={`db-col-title${moving === key ? ' is-moving' : ''}${stuckClass(index)}`}
                    style={stuck(index, true)}
                    {...drag}
                  >
                    <div className="db-header-row">
                      <button
                        type="button"
                        className="db-header db-title-header"
                        disabled={!editable}
                        onClick={(event) => {
                          setHeader(null);
                          setInserting(null);
                          setTitleMenuAnchor(event.currentTarget);
                        }}
                      >
                        {titleLabel}
                      </button>
                      {!database.displayPropertyId && <DefaultDisplayIndicator />}
                    </div>
                    {resizer(TITLE_PROP)}
                  </th>
                );
              return (
                <th
                  key={key}
                  scope="col"
                  data-col-id={column.id}
                  data-display-property={database.displayPropertyId === column.id ? 'true' : undefined}
                  className={`${moving === key ? 'is-moving' : ''}${stuckClass(index)}` || undefined}
                  style={stuck(index, true)}
                  {...drag}
                >
                  <div className="db-header-row">
                    <button
                      type="button"
                      className="db-header"
                      disabled={!editable}
                      onClick={(event) => {
                        setTitleMenuAnchor(null);
                        setInserting(null);
                        setHeader({ prop: column, anchor: event.currentTarget });
                      }}
                    >
                      {column.icon && (
                        <span className="db-header-icon" aria-hidden="true">
                          <Emoji emoji={column.icon} />
                        </span>
                      )}
                      <span className="db-header-name">{column.name}</span>
                    </button>
                    {database.displayPropertyId === column.id && <DefaultDisplayIndicator />}
                    {column.description?.trim() && (
                      <ColumnDescription
                        propId={column.id}
                        propName={column.name}
                        description={column.description.trim()}
                      />
                    )}
                  </div>
                  {resizer(column.id)}
                </th>
              );
            })}
            {editable && (
              <th className="db-col-add">
                <button
                  type="button"
                  className="icon-button tiny"
                  aria-label={t('page.addAProperty')}
                  onClick={(event) => setAdding(event.currentTarget)}
                >
                  <Plus size={13} />
                </button>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const isSelected = editable && selectedIds.has(row.id);
            const isExpanded = Boolean(expandedByView[`${view.id}:${row.id}`]);
            const rowClass = `${isSelected ? 'is-selected' : ''}${isExpanded ? ' is-row-expanded' : ''}`.trim();
            return (
              <tr
                key={row.id}
                className={rowClass || undefined}
                data-row-id={row.id}
                data-expanded={isExpanded ? 'true' : undefined}
                onKeyDown={(event) => {
                  const target = event.target;
                  const inPlainTextInput =
                    target instanceof HTMLInputElement && target.closest('td')?.dataset.propType === 'text';
                  if (
                    !event.nativeEvent.isComposing &&
                    event.nativeEvent.keyCode !== 229 &&
                    event.shiftKey &&
                    event.key === 'Enter' &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    !(target instanceof HTMLTextAreaElement) &&
                    !inPlainTextInput
                  ) {
                    event.preventDefault();
                    toggleExpandedRow(row.id);
                  }
                }}
              >
                {editable && (
                  <td className={`db-col-select${frozen > 0 ? ' is-frozen' : ''}`} style={selectStuck(false)}>
                    <input
                      type="checkbox"
                      className="prop-checkbox db-row-checkbox"
                      aria-label={t('database.selectRow', { title: displayTitle(row) })}
                      checked={isSelected}
                      onClick={(event) => {
                        shiftKeyRef.current = event.shiftKey;
                      }}
                      onChange={() => {
                        const shift = shiftKeyRef.current;
                        shiftKeyRef.current = false;
                        onToggleRow(row.id, shift);
                      }}
                    />
                  </td>
                )}
                {columns.map((column, index) =>
                  column === TITLE_PROP ? (
                    <td key={TITLE_PROP} className={`db-col-title${stuckClass(index)}`} style={stuck(index, false)}>
                      <RowTitle
                        row={row}
                        titleLabel={titleLabel}
                        editable={editable}
                        autoFocus={focusNew === row.id}
                        expanded={isExpanded}
                        onToggleExpand={() => toggleExpandedRow(row.id)}
                      />
                    </td>
                  ) : (
                    <td
                      key={column.id}
                      data-prop-type={column.type}
                      className={
                        // a tick box sits in the middle of its column, against the left edge it looked cramped
                        `${column.type === 'checkbox' ? 'db-col-checkbox' : ''}${stuckClass(index)}`.trim() ||
                        undefined
                      }
                      style={stuck(index, false)}
                    >
                      <PropertyInput
                        dbId={dbId}
                        prop={column}
                        row={row}
                        editable={editable}
                        expanded={isExpanded}
                      />
                    </td>
                  ),
                )}
                {editable && <td />}
              </tr>
            );
          })}
        </tbody>
      </table>
      {editable && (
        <button
          type="button"
          className="db-new-row"
          onClick={() => {
            const id = createRow(dbId);
            if (id) setFocusNew(id);
          }}
        >
          <Plus size={14} /> {t('database.new')}
        </button>
      )}
      {titleMenuAnchor && (
        <TitleColumnSettings
          dbId={dbId}
          database={database}
          view={view}
          anchor={titleMenuAnchor}
          onInsertColumn={(position) => {
            const anchor = titleMenuAnchor;
            setTitleMenuAnchor(null);
            setInserting({ anchorKey: TITLE_PROP, position, anchor });
          }}
          onClose={() => setTitleMenuAnchor(null)}
        />
      )}
      {header && (
        <PropertySettings
          dbId={dbId}
          database={database}
          prop={header.prop}
          view={view}
          anchor={header.anchor}
          onInsertColumn={(position) => {
            const anchor = header.anchor;
            const anchorKey = header.prop.id;
            setHeader(null);
            setInserting({ anchorKey, position, anchor });
          }}
          onClose={() => setHeader(null)}
        />
      )}
      {inserting && (
        <InsertColumnPopover
          dbId={dbId}
          database={database}
          view={view}
          anchor={inserting.anchor}
          anchorKey={inserting.anchorKey}
          position={inserting.position}
          onClose={() => setInserting(null)}
        />
      )}
      {adding && (
        <Popover
          anchor={adding}
          onClose={() => setAdding(null)}
          label={t('database.newProperty')}
          className="db-panel"
        >
          <NewProperty dbId={dbId} database={database} onDone={() => setAdding(null)} />
        </Popover>
      )}
    </div>
  );
}

function firstDocImage(node: DocNode | undefined): string | null {
  if (!node) return null;
  if (node.type === 'image' && typeof node.attrs?.fileId === 'string') return node.attrs.fileId;
  for (const child of node.content ?? []) {
    const found = firstDocImage(child);
    if (found) return found;
  }
  return null;
}

function Card({
  row,
  props,
  database,
  cover,
}: {
  row: PageMeta;
  props: PropDef[];
  database: DatabaseDef;
  cover?: boolean;
}) {
  const state = useWorkspace();
  const doc = state.docs[row.id];
  const coverGradient = row.cover?.startsWith('gradient-') ? row.cover : null;
  const coverFileId = useMemo(() => {
    if (coverGradient) return null;
    if (row.cover) return row.cover;
    return firstDocImage(doc);
  }, [coverGradient, row.cover, doc]);
  const showCover = Boolean(cover || coverGradient || coverFileId);
  const [loadedImage, setLoadedImage] = useState<{ fileId: string; url: string | null } | null>(null);
  const progress = useMemo(() => taskProgress(doc), [doc]);
  useEffect(() => {
    if (!showCover || !coverFileId) return;
    let live = true;
    void fileUrl(coverFileId).then((url) => {
      if (live) setLoadedImage({ fileId: coverFileId, url });
    });
    return () => {
      live = false;
    };
  }, [showCover, coverFileId]);
  const image = coverFileId && loadedImage?.fileId === coverFileId ? loadedImage.url : null;
  return (
    <button type="button" className="db-card" onClick={() => openPage(row.id)}>
      {showCover &&
        (coverGradient ? (
          <span className={`db-cover cover-${coverGradient}`} data-cover={coverGradient} />
        ) : (
          <span className="db-cover" data-cover={coverFileId ?? undefined}>
            {image ? <img src={image} alt="" /> : <span className="db-cover-empty" />}
          </span>
        ))}
      <span className="db-card-title">
        {row.icon && <Emoji emoji={row.icon} className="db-card-icon" />}
        {databaseRowLabel(state, row)}
      </span>
      <span className="db-card-props">
        {props.map((prop) => (
          <PropertyDisplay key={prop.id} prop={prop} value={valueOf(row, prop.id, database)} />
        ))}
      </span>
      {progress.total > 0 && (
        <span
          className="db-progress"
          title={t('database.tasksDone', { done: progress.done, total: progress.total })}
        >
          <span className="db-progress-bar">
            <span style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} />
          </span>
          <span className="db-progress-label">
            {progress.done}/{progress.total}
          </span>
        </span>
      )}
    </button>
  );
}

// how many of the checklist items in a page are ticked
function taskProgress(doc: DocNode | undefined): { done: number; total: number } {
  let done = 0;
  let total = 0;
  const visit = (node: DocNode) => {
    if (node.type === 'taskItem') {
      total++;
      if (node.attrs?.checked === true) done++;
    }
    for (const child of node.content ?? []) visit(child);
  };
  if (doc) visit(doc);
  return { done, total };
}

const DRAG = 'application/x-morrow-row';

function BoardView({ dbId, database, view, rows, props, editable }: ViewProps) {
  const prop = database.properties.find((candidate) => candidate.id === view.groupBy);
  // an empty column for rows without a value only adds noise. the view's order and hidden groups count too
  const groups = arrangeGroups(groupRows(rows, view.groupBy, database), view).filter(
    (group) => group.key !== null || group.rows.length > 0,
  );
  const [over, setOver] = useState<string | null>(null);
  if (!prop) return <p className="muted db-hint">{t('database.boardHint')}</p>;
  const shown = props.filter((item) => item.id !== prop.id);
  const valueFor = (key: string | null): PropValue => {
    if (prop.type === 'checkbox') return key === 'true';
    if (key === null) return null;
    return prop.type === 'multiSelect' ? [key] : key;
  };
  return (
    <div className="db-board">
      {groups.map((group) => {
        const key = group.key ?? '__none';
        return (
          <section
            key={key}
            className={`db-column color-${group.color ?? 'gray'}${over === key ? ' is-over' : ''}`}
            aria-label={group.label}
            onDragOver={(event) => {
              if (!editable || !event.dataTransfer.types.includes(DRAG)) return;
              event.preventDefault();
              setOver(key);
            }}
            onDragLeave={() => setOver((current) => (current === key ? null : current))}
            onDrop={(event) => {
              setOver(null);
              const id = event.dataTransfer.getData(DRAG);
              if (id) setValue(id, prop.id, valueFor(group.key));
            }}
          >
            <header className="db-column-head">
              <span className="db-column-dot" aria-hidden="true" />
              <Chip option={{ name: group.label, color: group.color }} />
              <span className="muted small">{group.rows.length}</span>
            </header>
            {group.rows.map((row) => (
              <div
                key={row.id}
                draggable={editable}
                onDragStart={(event) => {
                  event.dataTransfer.setData(DRAG, row.id);
                  event.dataTransfer.effectAllowed = 'move';
                }}
              >
                <Card row={row} props={shown} database={database} />
              </div>
            ))}
            {editable && (
              <button
                type="button"
                className="db-new-row"
                onClick={() => newRowAndOpen(dbId, { [prop.id]: valueFor(group.key) })}
              >
                <Plus size={13} /> {t('database.new')}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

function CalendarView({ dbId, database, view, rows, props, editable }: ViewProps) {
  const state = useWorkspace();
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [over, setOver] = useState<string | null>(null);
  const { weekStart } = usePreferences();
  const prop = database.properties.find((candidate) => candidate.id === view.dateProp);
  if (!prop) return <p className="muted db-hint">{t('database.calendarHint')}</p>;
  const shown = props.filter((item) => item.id !== prop.id);
  const start = new Date(month);
  start.setDate(1 - ((month.getDay() - weekStart + 7) % 7));
  const days = Array.from(
    { length: 42 },
    (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i),
  );
  const byDay = new Map<string, PageMeta[]>();
  for (const row of rows) {
    const value = row.properties[prop.id];
    if (typeof value === 'string') {
      const dayKey =
        prop.type === 'datetime'
          ? dateTimeCalendarDay(value, prop.timezone)
          : isValidCivilDate(value)
            ? value
            : null;
      if (dayKey) byDay.set(dayKey, [...(byDay.get(dayKey) ?? []), row]);
    }
  }
  const calendarValueForDay = (dayKey: string): string => {
    if (prop.type === 'datetime') {
      const parsed = parseDateTimeInput(`${dayKey}T09:00`, prop.timezone);
      if (parsed.ok && parsed.value) return parsed.value;
    }
    return dayKey;
  };
  const today = dateKey(new Date());
  const shift = (delta: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + delta, 1));
  return (
    <div className="db-calendar">
      <header className="db-calendar-head">
        <h3>{month.toLocaleDateString(dateLocale(), { month: 'long', year: 'numeric' })}</h3>
        <button
          type="button"
          className="icon-button small"
          aria-label={t('database.previousMonth')}
          onClick={() => shift(-1)}
        >
          <ChevronLeft size={15} />
        </button>
        <button
          type="button"
          className="button small"
          onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
        >
          {t('sidebar.today')}
        </button>
        <button
          type="button"
          className="icon-button small"
          aria-label={t('database.nextMonth')}
          onClick={() => shift(1)}
        >
          <ChevronRight size={15} />
        </button>
        <span className="db-calendar-files">
          <button
            type="button"
            className="button small"
            title={t('database.exportIcsHint')}
            onClick={() => exportIcs(dbId, prop.id, rows)}
          >
            <Download size={14} /> .ics
          </button>
          {editable && (
            <button
              type="button"
              className="button small"
              title={t('database.importIcsHint')}
              onClick={() => void importIcs(dbId, prop.id)}
            >
              <Upload size={14} /> .ics
            </button>
          )}
        </span>
      </header>
      <div className="db-calendar-grid" role="grid">
        {days.slice(0, 7).map((day) => (
          <div key={day.toISOString()} className="db-weekday" role="columnheader">
            {day.toLocaleDateString(dateLocale(), { weekday: 'short' })}
          </div>
        ))}
        {days.map((day) => {
          const key = dateKey(day);
          const inMonth = day.getMonth() === month.getMonth();
          return (
            <div
              key={key}
              role="gridcell"
              className={`db-day${inMonth ? '' : ' is-outside'}${key === today ? ' is-today' : ''}${over === key ? ' is-over' : ''}`}
              onDragOver={(event) => {
                if (!editable || !event.dataTransfer.types.includes(DRAG)) return;
                event.preventDefault();
                setOver(key);
              }}
              onDragLeave={() => setOver((current) => (current === key ? null : current))}
              onDrop={(event) => {
                setOver(null);
                const id = event.dataTransfer.getData(DRAG);
                if (id) setValue(id, prop.id, calendarValueForDay(key));
              }}
            >
              <span className="db-day-number">{day.getDate()}</span>
              {(byDay.get(key) ?? []).map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="db-event"
                  draggable={editable}
                  onDragStart={(event) => event.dataTransfer.setData(DRAG, row.id)}
                  onClick={() => openPage(row.id)}
                >
                  <span className="db-event-title">
                    {row.icon && <Emoji emoji={row.icon} className="db-card-icon" />}
                    {databaseRowLabel(state, row)}
                  </span>
                  {shown.length > 0 && (
                    <span className="db-event-props">
                      {shown.map((item) => (
                        <PropertyDisplay key={item.id} prop={item} value={valueOf(row, item.id, database)} />
                      ))}
                    </span>
                  )}
                </button>
              ))}
              {editable && (
                <button
                  type="button"
                  className="db-day-add"
                  aria-label={t('database.newRowOn', { date: day.toLocaleDateString(dateLocale()) })}
                  onClick={() => newRowAndOpen(dbId, { [prop.id]: calendarValueForDay(key) })}
                >
                  <Plus size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ListView({ rows, props, database }: { rows: PageMeta[]; props: PropDef[]; database: DatabaseDef }) {
  const state = useWorkspace();
  return (
    <ul className="link-list db-list">
      {rows.map((row) => (
        <li key={row.id}>
          <button type="button" className="link-row" onClick={() => openPage(row.id)}>
            <span className="tree-icon">
              <PageIcon page={row} />
            </span>
            <span className="link-row-title">{databaseRowLabel(state, row)}</span>
            <span className="db-card-props">
              {props.map((prop) => (
                <PropertyDisplay key={prop.id} prop={prop} value={valueOf(row, prop.id, database)} />
              ))}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function GalleryView({
  rows,
  props,
  database,
}: {
  rows: PageMeta[];
  props: PropDef[];
  database: DatabaseDef;
}) {
  return (
    <div className="db-gallery">
      {rows.map((row) => (
        <Card key={row.id} row={row} props={props} database={database} cover />
      ))}
    </div>
  );
}

function DatabaseDependenciesPanel({
  database,
  map,
  onOpenPage,
}: {
  database: DatabaseDef;
  map: DatabaseDependencyMap;
  onOpenPage: (pageId: PageId) => void;
}) {
  const propNames = useMemo(
    () => new Map(database.properties.map((prop) => [prop.id, prop.name])),
    [database.properties],
  );
  const summaryParts = [
    map.linkedViews.length > 0 ? `${t('database.dependenciesLinkedViews')}: ${map.linkedViews.length}` : null,
    map.officialEmbeds.length > 0
      ? `${t('database.dependenciesOfficialEmbeds')}: ${map.officialEmbeds.length}`
      : null,
    map.incomingRelations.length > 0
      ? `${t('database.dependenciesIncomingRelations')}: ${map.incomingRelations.length}`
      : null,
    map.formulas.length > 0 ? `${t('database.dependenciesFormulas')}: ${map.formulas.length}` : null,
  ].filter(Boolean);

  return (
    <div className="db-dependencies-popover" data-db-dependencies-panel="true">
      <p className="db-dependency-title">
        <strong>{t('database.dependenciesTitle')}</strong>
      </p>
      {!map.hasDependencies ? (
        <p className="muted small">{t('database.dependenciesNone')}</p>
      ) : (
        <>
          {map.hasExternalImpact && (
            <p className="db-dependency-alert" role="status" data-db-dependencies-warning="true">
              {t('database.dependenciesDeleteWarning', {
                count: map.totalImpactCount,
                summary: summaryParts.join(' · '),
              })}
            </p>
          )}
          {map.linkedViews.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="linked-views">
              <strong className="db-dependency-heading">
                {t('database.dependenciesLinkedViews')} ({map.linkedViews.length})
              </strong>
              <ul className="db-dependency-list">
                {map.linkedViews.map((item) => {
                  const refs = item.referencedPropertyIds
                    .map((id) => propNames.get(id) ?? id)
                    .join(', ');
                  return (
                    <li key={`${item.pageId}:${item.viewId}`} className="db-dependency-row">
                      <span>
                        {item.pageTitle} → {item.title || item.viewId}
                        {refs ? ` [${refs}]` : ''}
                      </span>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenPage(item.pageId)}
                      >
                        {t('database.dependenciesOpenPage')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {map.officialEmbeds.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="official-embeds">
              <strong className="db-dependency-heading">
                {t('database.dependenciesOfficialEmbeds')} ({map.officialEmbeds.length})
              </strong>
              <ul className="db-dependency-list">
                {map.officialEmbeds.map((item, idx) => (
                  <li key={`${item.pageId}:${item.anchor ?? idx}`} className="db-dependency-row">
                    <span>
                      {item.pageTitle} → ![[{item.label}
                      {item.anchor ? `#${item.anchor}` : ''}]]
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenPage(item.pageId)}
                    >
                      {t('database.dependenciesOpenPage')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.incomingRelations.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="incoming-relations">
              <strong className="db-dependency-heading">
                {t('database.dependenciesIncomingRelations')} ({map.incomingRelations.length})
              </strong>
              <ul className="db-dependency-list">
                {map.incomingRelations.map((rel) => (
                  <li key={`${rel.databaseId}:${rel.propertyId}`} className="db-dependency-row">
                    <span>
                      {rel.databaseTitle}.{rel.propertyName} → {map.databaseTitle}
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenPage(rel.databaseId)}
                    >
                      {t('database.dependenciesOpenPage')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.outgoingRelations.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="outgoing-relations">
              <strong className="db-dependency-heading">
                {t('database.dependenciesOutgoingRelations')} ({map.outgoingRelations.length})
              </strong>
              <ul className="db-dependency-list">
                {map.outgoingRelations.map((rel) => (
                  <li key={`${rel.databaseId}:${rel.propertyId}`} className="db-dependency-row">
                    <span>
                      {rel.propertyName} → {rel.targetDatabaseId}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {map.formulas.length > 0 && (
            <div className="db-dependency-group" data-dependency-section="formulas">
              <strong className="db-dependency-heading">
                {t('database.dependenciesFormulas')} ({map.formulas.length})
              </strong>
              <ul className="db-dependency-list">
                {map.formulas.map((formula) => (
                  <li key={`${formula.databaseId}:${formula.propertyId}`} className="db-dependency-row">
                    <span>
                      {formula.scope === 'cross-database' ? `${formula.databaseTitle}.` : ''}
                      {formula.propertyName}: <code>{formula.formula}</code>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DefaultDisplayIndicator() {
  const label = t('database.defaultDisplayColumn');
  return (
    <span className="db-display-indicator" data-display-property="true" role="img" aria-label={label} title={label}>
      <Eye size={13} aria-hidden="true" />
    </span>
  );
}

function TitleColumnSettings({
  dbId,
  database,
  view,
  anchor,
  onInsertColumn,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  onInsertColumn: (position: 'before' | 'after') => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(database.titleLabel ?? '');
  const [conflict, setConflict] = useState(false);
  const errorId = useId();

  const saveLabel = () => {
    const clean = draft.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 200);
    if (!clean) return;
    if (titleLabelConflicts(database, clean)) {
      setConflict(true);
      return;
    }
    if (clean === database.titleLabel || setTitleLabel(dbId, clean)) onClose();
  };

  const restoreLabel = () => {
    if (setTitleLabel(dbId, null)) onClose();
  };

  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t('database.renameNameColumn')}
      className="db-panel"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          saveLabel();
        }}
      >
        <label className="field">
          <span>{t('database.nameColumnLabel')}</span>
          <input
            type="text"
            className="text-input small"
            data-action="db-title-label-input"
            data-autofocus
            maxLength={200}
            value={draft}
            placeholder={t('database.name')}
            aria-invalid={conflict || undefined}
            aria-describedby={conflict ? errorId : undefined}
            onChange={(event) => {
              setDraft(event.target.value);
              setConflict(false);
            }}
          />
        </label>
        {conflict && (
          <div className="field-error" id={errorId} role="alert">
            {t('database.titleLabelAlreadyUsed')}
          </div>
        )}
        <div className="popover-actions">
          <button
            type="submit"
            className="button small primary"
            data-action="db-title-label-save"
            disabled={!draft.trim()}
          >
            {t('common.save')}
          </button>
          <button
            type="button"
            className="button small"
            data-action="db-title-label-restore"
            disabled={!database.titleLabel}
            onClick={restoreLabel}
          >
            {t('database.restoreNameColumn')}
          </button>
        </div>
      </form>
      <ColumnFilterControl dbId={dbId} view={view} propId={TITLE_PROP} propType="title" />
      <div className="popover-actions">
        {database.displayPropertyId ? (
          <button
            type="button"
            className="button small"
            data-action="db-display-property-restore"
            onClick={() => setDisplayProperty(dbId, null)}
          >
            <Eye size={13} /> {t('database.useTitleForDisplay')}
          </button>
        ) : (
          <span className="muted small" data-display-property-active="true">
            <Eye size={13} /> {t('database.defaultDisplayColumn')}
          </span>
        )}
        <button
          type="button"
          className="button small"
          data-action="col-sort-asc"
          onClick={() => {
            updateView(dbId, view.id, (current) => ({
              ...current,
              sorts: [{ prop: TITLE_PROP, dir: 'asc' }],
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
            updateView(dbId, view.id, (current) => ({
              ...current,
              sorts: [{ prop: TITLE_PROP, dir: 'desc' }],
            }));
            onClose();
          }}
        >
          <ArrowDownAZ size={13} /> {t('database.sortDescending')}
        </button>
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
      </div>
    </Popover>
  );
}

function InsertColumnPopover({
  dbId,
  database,
  view,
  anchor,
  anchorKey,
  position,
  onClose,
}: {
  dbId: PageId;
  database: DatabaseDef;
  view: ViewDef;
  anchor: HTMLElement;
  anchorKey: string;
  position: 'before' | 'after';
  onClose: () => void;
}) {
  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      label={t(position === 'before' ? 'database.insertColumnBefore' : 'database.insertColumnAfter')}
      className="db-panel"
    >
      <PropertyCreationForm
        database={database}
        autoFocus
        actions={{
          form: 'col-insert-form',
          name: 'col-insert-name',
          type: 'col-insert-type-picker',
          legacyType: 'col-insert-type',
          submit: 'col-insert-submit',
        }}
        onCreate={(created) => {
          const ok = insertPropertyAt(dbId, anchorKey, position, created, view.id);
          if (ok) onClose();
          return ok;
        }}
      />
    </Popover>
  );
}
