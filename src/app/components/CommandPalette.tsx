import { Columns2, CornerDownLeft, FilePlus, FileText, Search } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { createElement, isValidElement, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { dialogOpened } from '../platform/desktop';
import { displayTitle } from '../../core/model';
import { foldText, searchWorkspace } from '../../core/search';
import type { SearchSnippet } from '../../core/search';
import { ancestorsOf, livePages } from '../../core/tree';
import { allActions, currentContext, formatShortcut } from '../actions';
import { getBrowserTabState } from '../browserTabState';
import { useTranslation } from '../i18n';
import { createPage } from '../operations';
import { navigate, openPage, parseRoute, routeHash, routeIdentity } from '../router';
import { visiblePaneLeaves } from '../paneLayout';
import { moveTabToEmptyPane, useTabs } from '../tabs';
import { getUi, setUi, toast } from '../ui';
import { getSession, useWorkspace } from '../workspace';
import { pageIcon } from './Sidebar';
import { describeTab } from './TabBar';

interface Entry {
  key: string;
  group: string;
  title: string;
  icon: LucideIcon | React.ReactElement;
  detail?: string;
  state?: string;
  snippet?: SearchSnippet | null;
  shortcut?: string;
  run: () => void;
}

function pagePathOrTitle(pageId: string, pages: ReturnType<typeof useWorkspace>['pages']): string {
  try {
    const path = getSession().pathOf(pageId);
    if (path) return path;
  } catch {
    // The workspace may be between sessions while a palette is open.
  }
  const page = pages[pageId];
  return page ? displayTitle(page) : '';
}

export function CommandPalette() {
  const { t, tAction } = useTranslation();
  const state = useWorkspace();
  const tabState = useTabs();
  const targetPane = getUi().paletteTargetPane;
  const targetPaneLeaves = tabState.layoutTemplate ? visiblePaneLeaves(tabState.layoutTemplate) : [];
  const targetPaneLeaf = targetPane ? targetPaneLeaves.find((leaf) => leaf.id === targetPane) : null;
  const targetPaneIndex = targetPaneLeaf
    ? targetPaneLeaves.findIndex((leaf) => leaf.id === targetPaneLeaf.id) + 1
    : null;
  const targetPaneIsEmpty = Boolean(
    targetPane &&
      tabState.layoutMode &&
      targetPaneLeaf?.tabId === null &&
      !tabState.runtimePaneTargets[targetPane],
  );
  const [query, setQuery] = useState('');
  // results follow a moment behind the typing in a big vault, so every key press shows at once
  const searched = useDeferredValue(query);
  const [active, setActive] = useState(targetPane === null ? 0 : -1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocus.current = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const closed = dialogOpened();
    return () => {
      closed();
      if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    };
  }, []);

  const close = () => setUi({ palette: false, paletteForSide: false, paletteTargetPane: null });

  const entries = useMemo<Entry[]>(() => {
    if (targetPane !== null) {
      const layout = tabState.layoutMode ? tabState.layoutTemplate : null;
      if (!layout || !targetPaneIsEmpty) return [];
      const leaves = visiblePaneLeaves(layout);
      const query = foldText(searched.trim());
      return layout.tabs.flatMap((instance) => {
        const tab = tabState.tabs.find((item) => item.id === instance.id);
        if (!tab) return [];
        const descriptor = describeTab(instance.target, state);
        const route = parseRoute(instance.target);
        const title = route.name === 'web'
          ? getBrowserTabState(route.id).title || descriptor.title
          : descriptor.title;
        const identity = routeIdentity(route);
        const detail = route.name === 'page'
          ? pagePathOrTitle(route.id, state.pages)
          : route.name === 'image' || route.name === 'pdf' || route.name === 'media'
            ? route.path
            : route.name === 'web'
              ? getBrowserTabState(route.id).address
              : routeHash(route);
        const owner = leaves.find((leaf) => leaf.tabId === instance.id);
        const location = owner
          ? t('tabs.tabInPane', { index: leaves.findIndex((leaf) => leaf.id === owner.id) + 1 })
          : t('tabs.tabNotVisible', {
              index: layout.tabs.findIndex((item) => item.id === instance.id) + 1,
            });
        const searchable = [title, detail, location, identity, routeHash(route), instance.target, instance.id].join(' ');
        if (query && !foldText(searchable).includes(query)) return [];
        return [
          {
            key: `pane-tab:${instance.id}`,
            group: t('tabs.openTabsAria'),
            title,
            icon: descriptor.icon,
            detail,
            state: location,
            run: () => {
              if (!moveTabToEmptyPane(instance.id, targetPane)) toast(t('tabs.targetUnavailable'), { tone: 'error' });
            },
          },
        ];
      });
    }

    const context = currentContext();
    const actionQuery = foldText(searched.trim().replace(/^>/, ''));
    const actions = allActions()
      .filter((action) => action.id !== 'search' && (!action.enabled || action.enabled(context)))
      .map((action) => ({
        action,
        title: tAction(action.id, action.label),
      }))
      .filter(
        ({ action, title }) =>
          !actionQuery ||
          foldText(`${title} ${action.label} ${action.keywords ?? ''} ${action.group}`).includes(actionQuery),
      )
      .map<Entry>(({ action, title }) => ({
        key: `action:${action.id}`,
        group: t('common.actions'),
        title,
        icon: action.icon,
        ...(action.shortcut ? { shortcut: formatShortcut(action.shortcut) } : {}),
        run: () => action.run(context),
      }));

    // making a page is what the palette is most often opened for, so it comes first among the actions
    const newPage = actions.findIndex((entry) => entry.key === 'action:page.new');
    if (newPage > 0) actions.unshift(...actions.splice(newPage, 1));

    if (searched.trim().startsWith('>')) return actions;

    if (!searched.trim()) {
      const recent = livePages(state.pages)
        .filter((page) => page.lastOpenedAt !== null)
        .sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))
        .slice(0, 6)
        .map<Entry>((page) => ({
          key: `page:${page.id}`,
          group: t('actions.groups.recent'),
          title: displayTitle(page),
          icon: pageIcon(page),
          detail: ancestorsOf(state.pages, page.id).reverse().map(displayTitle).join(' / '),
          run: () => openPage(page.id),
        }));
      // and above the recent pages before anything is typed
      const [first, ...rest] = actions;
      return first?.key === 'action:page.new'
        ? [{ ...first, group: t('actions.groups.create') }, ...recent, ...rest]
        : [...recent, ...actions];
    }

    const pages = searchWorkspace(state, searched, 30).map<Entry>((result) => ({
      key: `page:${result.page.id}`,
      group: t('actions.groups.pages'),
      title: displayTitle(result.page),
      icon: result.page ? pageIcon(result.page) : FileText,
      detail: result.path.join(' / '),
      snippet: result.titleMatch ? null : result.snippet,
      run: () => openPage(result.page.id, result.titleMatch ? null : result.firstMatch),
    }));
    const everywhere: Entry = {
      key: 'search:all',
      group: t('actions.groups.pages'),
      title: t('actions.searchEverywhere', { query: searched.trim() }),
      icon: Search,
      shortcut: formatShortcut('Mod+Enter'),
      run: () => navigate({ name: 'search', query: searched.trim() }),
    };
    // a page that is not there yet is made from what was typed, so the palette finds or makes a page
    const title = searched.trim();
    const exists = pages.some((entry) => foldText(entry.title) === foldText(title));
    const create: Entry[] = exists
      ? []
      : [
          {
            key: 'page:create',
            group: t('actions.groups.pages'),
            title: t('actions.createNamed', { query: title }),
            icon: FilePlus,
            run: () => createPage({ title }),
          },
        ];
    return [...pages, ...create, everywhere, ...actions.slice(0, 5)];
  }, [searched, state, t, tAction, tabState, targetPane, targetPaneIsEmpty]);

  const [lastQuery, setLastQuery] = useState(query);
  if (query !== lastQuery) {
    setLastQuery(query);
    setActive(targetPane === null ? 0 : -1);
  }

  const displayedActive = active >= entries.length ? (targetPane === null && entries.length > 0 ? 0 : -1) : active;

  const focusOption = (index: number) => {
    const option = optionRefs.current[index];
    if (!option) return;
    setActive(index);
    option.focus();
  };

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${displayedActive}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [displayedActive]);

  const choose = (entry: Entry | undefined) => {
    if (!entry) return;
    close();
    entry.run();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => Math.min(entries.length - 1, Math.max(-1, index) + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) =>
        targetPane === null
          ? Math.max(0, Math.min(entries.length - 1, index) - 1)
          : Math.max(-1, Math.min(entries.length - 1, index) - 1),
      );
    } else if (
      targetPane === null &&
      event.key === 'Enter' &&
      (event.ctrlKey || event.metaKey) &&
      query.trim()
    ) {
      // every result, with every place it matched, in a view of its own
      event.preventDefault();
      close();
      navigate({ name: 'search', query: query.trim() });
    } else if (targetPane !== null && event.key === 'Tab' && entries.length > 0) {
      event.preventDefault();
      focusOption(event.shiftKey ? entries.length - 1 : 0);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(entries[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  const activeEntry = entries[displayedActive];

  return (
    <div
      className="dialog-backdrop palette-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label={
          targetPane === null
            ? t('actions.paletteAria')
            : targetPaneIndex === null
              ? t('tabs.targetUnavailable')
              : t('tabs.chooseTabForPane', { index: targetPaneIndex })
        }
        data-target-pane={targetPane ?? undefined}
      >
        <div className="palette-input-row">
          {targetPane !== null && (
            <span
              className="palette-target"
              aria-label={targetPaneIndex === null ? t('tabs.targetUnavailable') : t('tabs.paneTarget', { index: targetPaneIndex })}
            >
              <Columns2 size={15} strokeWidth={1.8} />
              <span>{targetPaneIndex === null ? t('tabs.targetUnavailable') : t('tabs.paneTarget', { index: targetPaneIndex })}</span>
            </span>
          )}
          <Search size={18} strokeWidth={1.75} className="palette-search-icon" />
          <input
            ref={inputRef}
            className="palette-input"
            placeholder={
              targetPane !== null
                ? targetPaneIndex === null
                  ? t('tabs.targetUnavailable')
                  : t('tabs.chooseTabPlaceholder', { index: targetPaneIndex })
                : t(getUi().paletteForSide ? 'actions.chooseSidePlaceholder' : 'actions.searchPlaceholder')
            }
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={activeEntry ? `palette-${active}` : undefined}
            aria-autocomplete="list"
            spellCheck={false}
          />
        </div>
        <div className="palette-results" id="palette-results" role="listbox" ref={listRef}>
        {entries.length === 0 && (
          <div className="palette-empty">
            {targetPane !== null && !targetPaneIsEmpty ? t('tabs.targetUnavailable') : t('actions.noResults')}
          </div>
        )}
          {entries.map((entry, index) => {
            const icon = isValidElement(entry.icon)
              ? entry.icon
              : createElement(entry.icon, { size: 16, strokeWidth: 1.75 });
            const showGroup = entry.group !== entries[index - 1]?.group;
            return (
              <div key={entry.key}>
                {showGroup && <div className="menu-section">{entry.group}</div>}
                <div
                  id={`palette-${index}`}
                  role="option"
                  aria-selected={index === displayedActive}
                  data-index={index}
                  className="palette-item"
                  tabIndex={targetPane === null ? undefined : displayedActive === index || (displayedActive === -1 && index === 0) ? 0 : -1}
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  onFocus={() => targetPane !== null && setActive(index)}
                  onKeyDown={(event) => {
                    if (targetPane === null) return;
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      focusOption((index + 1) % entries.length);
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      if (index === 0) inputRef.current?.focus();
                      else focusOption(index - 1);
                    } else if (event.key === 'Tab') {
                      event.preventDefault();
                      if (event.shiftKey) {
                        if (index === 0) inputRef.current?.focus();
                        else focusOption(index - 1);
                      } else if (index + 1 < entries.length) focusOption(index + 1);
                      else inputRef.current?.focus();
                    } else if (event.key === 'Enter') {
                      event.preventDefault();
                      choose(entry);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      close();
                    }
                  }}
                  onMouseMove={() => index !== displayedActive && setActive(index)}
                  onClick={() => choose(entry)}
                >
                  <span className="palette-item-icon">
                    {icon}
                  </span>
                  <div className="palette-item-text">
                    <div className="palette-item-title">
                      {entry.title}
                      {!entry.state && entry.detail && <span className="palette-item-detail">{entry.detail}</span>}
                    </div>
                    {entry.state && (
                      <div className="palette-item-meta">
                        {entry.detail && <span className="palette-item-detail">{entry.detail}</span>}
                        <span className="palette-item-state">{entry.state}</span>
                      </div>
                    )}
                    {entry.snippet && (
                      <div className="palette-snippet">
                        {entry.snippet.before}
                        <mark>{entry.snippet.match}</mark>
                        {entry.snippet.after}
                      </div>
                    )}
                  </div>
                  {entry.shortcut && <kbd className="kbd">{entry.shortcut}</kbd>}
                  {index === displayedActive && !entry.shortcut && (
                    <CornerDownLeft size={14} className="palette-enter" />
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="palette-footer">
          <span>
            <kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> {t('actions.footer.toMove')}
          </span>
          <span>
            <kbd className="kbd">Enter</kbd> {t('actions.footer.toOpen')}
          </span>
          {targetPaneIndex === null && (
            <span>
              <kbd className="kbd">{formatShortcut('Mod+Enter')}</kbd> {t('actions.footer.forEveryResult')}
            </span>
          )}
          <span>
            <kbd className="kbd">Esc</kbd> {t('actions.footer.toClose')}
          </span>
        </div>
      </div>
    </div>
  );
}
