import {
  Archive,
  Bot,
  CalendarCheck,
  Columns2,
  Copy,
  GraduationCap,
  Hash,
  Home,
  LayoutGrid,
  Network,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
  Paperclip,
  LayoutTemplate,
  BookOpen,
  FolderOpen,
  Image as ImageIcon,
  Music2,
  FileText,
  Video,
  Globe,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { displayTitle } from '../../core/model';
import type { WorkspaceState } from '../../core/model';
import { formatShortcut } from '../actions';
import { t } from '../i18n';
import { parseRoute, routeHash } from '../router';
import { internalViewerForExtension } from '../platform/fileOpening';
import { desktop } from '../platform/desktop';
import {
  activateTab,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  moveTab,
  openSide,
  openTab,
  PANE_TAB_DRAG_TYPE,
  reopenClosedTab,
  setPanePreset,
  setTabPinned,
  useTabs,
} from '../tabs';
import { panePresetOf } from '../paneLayout';
import type { PanePreset } from '../paneLayout';
import type { Tab } from '../tabs';
import { setUi } from '../ui';
import { useWorkspace } from '../workspace';
import { Menu } from './Menu';
import type { MenuEntry } from './Menu';
import { PageIcon } from './Sidebar';

const VIEW_ICONS: Record<string, LucideIcon> = {
  home: Home,
  tasks: CalendarCheck,
  trash: Trash2,
  archive: Archive,
  files: Paperclip,
  catalog: FolderOpen,
  image: ImageIcon,
  pdf: FileText,
  tags: Hash,
  review: GraduationCap,
  graph: Network,
  search: Search,
  templates: LayoutTemplate,
  journal: BookOpen,
  agent: Bot,
  web: Globe,
};

function getViewTitle(name: string): string {
  switch (name) {
    case 'home':
      return t('settings.general.startPages.home');
    case 'tasks':
      return t('sidebar.tasks');
    case 'trash':
      return t('sidebar.trash');
    case 'archive':
      return t('sidebar.archive');
    case 'files':
      return t('files.title');
    case 'catalog':
      return t('vaultCatalog.title');
    case 'tags':
      return t('sidebar.tags');
    case 'review':
      return t('sidebar.review');
    case 'graph':
      return t('sidebar.graph');
    case 'search':
      return t('common.search');
    case 'templates':
      return t('dialogs.templates');
    case 'journal':
      return t('journal.title');
    case 'agent':
      return t('acp.tabTitle');
    case 'web':
      return t('browserTab.tabTitle');
    default:
      return t('settings.general.startPages.home');
  }
}

export function describeTab(hash: string, state: WorkspaceState): { title: string; icon: React.ReactElement } {
  const route = parseRoute(hash);
  const page = route.name === 'page' ? state.pages[route.id] : undefined;
  if (page) return { title: displayTitle(page), icon: <PageIcon page={page} /> };
  if (route.name === 'page') return { title: t('tabs.missingPage'), icon: <Home size={14} /> };
  if (route.name === 'image')
    return { title: route.path.split('/').at(-1) || t('vaultImage.invalid'), icon: <ImageIcon size={14} /> };
  if (route.name === 'pdf')
    return { title: t('editor.pdfReader.title'), icon: <FileText size={14} /> };
  if (route.name === 'media') {
    const title = route.path.split('/').at(-1) || route.path;
    const Icon = internalViewerForExtension(route.path) === 'audio' ? Music2 : Video;
    return { title, icon: <Icon size={14} /> };
  }
  if (route.name === 'tag') return { title: `#${route.tag}`, icon: <Hash size={14} /> };
  if (route.name === 'search' && route.query)
    return { title: `“${route.query}”`, icon: <Search size={14} /> };
  const label = getViewTitle(route.name);
  const Icon = VIEW_ICONS[route.name] ?? Home;
  return { title: label, icon: <Icon size={14} /> };
}

// every open tab, in the row the window's own buttons sit in
export function TabBar() {
  const tabState = useTabs();
  const { tabs, active, closed, layoutMode } = tabState;
  // titles and icons catch up just after typing
  const state = useDeferredValue(useWorkspace());
  const [menu, setMenu] = useState<{ tab: Tab; at: DOMRect } | null>(null);
  const [layoutMenuAt, setLayoutMenuAt] = useState<DOMRect | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const selectedPreset = tabState.layoutTemplate
    ? panePresetOf(tabState.layoutTemplate)
    : tabs.find((tab) => tab.id === active)?.side
      ? 'two-columns'
      : 'single';
  const canOpenBrowserTabs =
    Boolean(desktop?.browserTabs) && ['win32', 'darwin', 'linux'].includes(desktop?.platform ?? '');
  // the tab being shown stays in view when there are more tabs than room
  useEffect(() => {
    strip.current
      ?.querySelector<HTMLElement>('.tab.is-active')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, tabs.length]);

  const entries = (tab: Tab): MenuEntry[] => {
    const index = tabs.findIndex((item) => item.id === tab.id);
    const includesWeb =
      parseRoute(tab.hash).name === 'web' || Boolean(tab.side && parseRoute(tab.side.hash).name === 'web');
    return [
      { label: t('tabs.newTab'), icon: Plus, shortcut: formatShortcut('Mod+T'), onSelect: () => openTab() },
      tab.pinned
        ? { label: t('tabs.unpinTab'), icon: PinOff, onSelect: () => setTabPinned(tab.id, false) }
        : { label: t('tabs.pinTab'), icon: Pin, onSelect: () => setTabPinned(tab.id, true) },
      ...(!includesWeb
        ? [
            { label: t('tabs.duplicateTab'), icon: Copy, onSelect: () => openTab(tab.hash) },
            {
              label: t('tabs.openSplit'),
              icon: Columns2,
              onSelect: () => {
                activateTab(tab.id);
                openSide(tab.hash);
              },
            },
          ]
        : []),
      { separator: true },
      {
        label: t('tabs.closeTab'),
        icon: X,
        shortcut: formatShortcut('Mod+W'),
        disabled: tabs.length < 2 || tab.pinned,
        onSelect: () => closeTab(tab.id),
      },
      { label: t('tabs.closeOtherTabs'), disabled: tabs.length < 2, onSelect: () => closeOtherTabs(tab.id) },
      {
        label: t('tabs.closeTabsToRight'),
        disabled: index === tabs.length - 1,
        onSelect: () => closeTabsToRight(tab.id),
      },
      {
        label: t('tabs.reopenClosedTab'),
        icon: RotateCcw,
        shortcut: formatShortcut('Mod+Shift+T'),
        disabled: closed.length === 0,
        onSelect: reopenClosedTab,
      },
    ];
  };

  return (
    // the bar keeps clear of the window's own buttons, the strip inside it scrolls when tabs run out of room
    <div
      className={`tab-bar${tabs.length < 2 && !layoutMode ? ' is-single' : ''}${layoutMode ? ' is-layout-mode' : ''}`}
    >
      <div ref={strip} className="tab-strip" role="tablist" aria-label={t('tabs.openTabsAria')}>
        {tabs.map((tab, index) => {
          const main = describeTab(tab.hash, state);
          const route = parseRoute(tab.hash);
          const resourceTab = route.name === 'image' || route.name === 'pdf';
          const side = tab.side ? describeTab(tab.side.hash, state) : null;
          const title = side ? `${main.title} | ${side.title}` : main.title;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={tab.id === active}
              aria-label={title}
              className={`tab${tab.id === active ? ' is-active' : ''}${tab.pinned ? ' is-pinned' : ''}`}
              title={title}
              draggable={
                !layoutMode ||
                Boolean(tabState.layoutTemplate?.tabs.some((instance) => instance.id === tab.id))
              }
              onDragStart={(event) => {
                if (
                  layoutMode &&
                  !tabState.layoutTemplate?.tabs.some((instance) => instance.id === tab.id)
                ) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(PANE_TAB_DRAG_TYPE, tab.id);
              }}
              onDragOver={(event) =>
                !layoutMode && event.dataTransfer.types.includes('text/x-morrow-tab') && event.preventDefault()
              }
              onDrop={(event) => {
                if (layoutMode) return;
                const id = event.dataTransfer.getData(PANE_TAB_DRAG_TYPE);
                if (id) moveTab(id, index);
              }}
              onClick={() => activateTab(tab.id)}
              onAuxClick={(event) => !layoutMode && event.button === 1 && !tab.pinned && closeTab(tab.id)}
              onContextMenu={(event) => {
                event.preventDefault();
                if (layoutMode) return;
                setMenu({ tab, at: new DOMRect(event.clientX, event.clientY, 0, 0) });
              }}
              onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && activateTab(tab.id)}
            >
              <span className="tab-icon">{main.icon}</span>
              {!tab.pinned && <span className="tab-title">{main.title}</span>}
              {side && !tab.pinned && (
                <span className="tab-split" title={t('tabs.splitWith', { title: side.title })}>
                  <Columns2 size={12} />
                </span>
              )}
              {((!layoutMode && tabs.length > 1) || (layoutMode && resourceTab)) && !tab.pinned && (
                <button
                  type="button"
                  className="tab-close"
                  aria-label={t('tabs.closeNamedTab', { title })}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="icon-button tab-layout"
        title={t('tabs.chooseLayout')}
        aria-label={t('tabs.chooseLayout')}
        onClick={(event) => setLayoutMenuAt(event.currentTarget.getBoundingClientRect())}
      >
        <LayoutGrid size={14} />
      </button>
      {!layoutMode && <button
        type="button"
        className="icon-button tab-web"
        title={t('browserTab.newTab')}
        aria-label={t('browserTab.newTab')}
        disabled={!canOpenBrowserTabs}
        onClick={() => {
          if (!canOpenBrowserTabs) return;
          openTab(routeHash({ name: 'web', id: crypto.randomUUID() }));
        }}
      >
        <Globe size={14} />
      </button>}
      {!layoutMode && <button
        type="button"
        className="icon-button tab-new"
        title={t('tabs.newTabTitle', { shortcut: formatShortcut('Mod+T') })}
        aria-label={t('tabs.newTab')}
        onClick={() => {
          // a new tab starts at search, to find a page or make one straight away
          openTab();
          setUi({ palette: true, paletteForSide: false, paletteTargetPane: null });
        }}
      >
        <Plus size={14} />
      </button>}
      {menu && !layoutMode && (
        <Menu
          anchor={menu.at}
          entries={entries(menu.tab)}
          onClose={() => setMenu(null)}
          label={t('tabs.tabOptions')}
        />
      )}
      {layoutMenuAt && (
        <Menu
          anchor={layoutMenuAt}
          entries={(
            [
              ['single', 'tabs.layoutSingle'],
              ['two-columns', 'tabs.layoutTwoColumns'],
              ['one-left-two-right', 'tabs.layoutLeftTwoRight'],
              ['two-by-two', 'tabs.layoutTwoByTwo'],
            ] as const
          ).map(([preset, label]) => ({
            label: t(label),
            checked: selectedPreset === preset,
            onSelect: () => setPanePreset(preset as PanePreset),
          }))}
          onClose={() => setLayoutMenuAt(null)}
          label={t('tabs.chooseLayout')}
        />
      )}
    </div>
  );
}
