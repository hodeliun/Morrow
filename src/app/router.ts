import { useMemo, useSyncExternalStore } from 'react';
import type { PageId } from '../core/model';
import {
  validateVaultCatalogImagePath,
  validateVaultCatalogMediaPath,
  validateVaultCatalogPdfPath,
} from '../core/vaultFiles';
import { internalViewerForExtension } from './platform/fileOpening';
import { activeHash, getTabs, showInMain, showInPane, showInSide, subscribeTabs, targetPane } from './tabs';
import type { PaneId } from './tabs';
import { WEB_TAB_ID, parseWebTabHash } from './routeIds';

export type Route =
  | { name: 'home' }
  // anchor is a heading or ^block id to scroll to once the page opens
  | { name: 'page'; id: PageId; find: string | null; anchor?: string | null }
  | { name: 'tasks' }
  | { name: 'templates' }
  | { name: 'journal' }
  | { name: 'trash' }
  | { name: 'archive' }
  | { name: 'files' }
  | { name: 'catalog' }
  | { name: 'image'; path: string; vaultId: string; originTabId?: string }
  | { name: 'pdf'; path: string; vaultId: string; originTabId?: string }
  | { name: 'media'; path: string; vaultId: string; originTabId?: string }
  | { name: 'tags' }
  | { name: 'tag'; tag: string }
  | { name: 'graph'; focus: PageId | null }
  // deck is a page whose cards, with those of the pages inside it, are studied on their own
  | { name: 'review'; deck?: PageId | null }
  | { name: 'search'; query: string }
  | { name: 'agent'; sessionId?: string | null }
  // the URL never goes in a persisted route; only this opaque identity does
  | { name: 'web'; id: string };

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function parseRoute(hash: string): Route {
  const web = parseWebTabHash(hash);
  if (web) return { name: 'web', id: web.id };
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'page' && parts[1]) {
    const params = new URLSearchParams(query);
    const find = params.get('find');
    const anchor = params.get('anchor');
    return { name: 'page', id: decodeURIComponent(parts[1]), find: find || null, anchor: anchor || null };
  }
  if (parts[0] === 'tasks') return { name: 'tasks' };
  if (parts[0] === 'templates') return { name: 'templates' };
  if (parts[0] === 'journal') return { name: 'journal' };
  if (parts[0] === 'trash') return { name: 'trash' };
  if (parts[0] === 'archive') return { name: 'archive' };
  if (parts[0] === 'files') return { name: 'files' };
  if (parts[0] === 'catalog') return { name: 'catalog' };
  if (parts[0] === 'image' && parts.length === 1) {
    const params = new URLSearchParams(query);
    const path = params.get('path') ?? '';
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    const checked = validateVaultCatalogImagePath(path);
    if (
      checked.ok &&
      internalViewerForExtension(checked.value) === 'image' &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      !hasControlCharacters(vaultId) &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          !hasControlCharacters(originTabId!))) &&
      [...params.keys()].length === (params.has('from') ? 3 : 2) &&
      params.has('path') &&
      params.has('vault')
    ) {
      return {
        name: 'image',
        path: checked.value,
        vaultId,
        ...(originTabId ? { originTabId } : {}),
      };
    }
  }
  if (parts[0] === 'pdf' && parts.length === 1) {
    const params = new URLSearchParams(query);
    const path = params.get('path') ?? '';
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    const checked = validateVaultCatalogPdfPath(path);
    if (
      checked.ok &&
      internalViewerForExtension(checked.value) === 'pdf' &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      !hasControlCharacters(vaultId) &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          !hasControlCharacters(originTabId!))) &&
      [...params.keys()].length === (params.has('from') ? 3 : 2) &&
      params.has('path') &&
      params.has('vault')
    ) {
      return {
        name: 'pdf',
        path: checked.value,
        vaultId,
        ...(originTabId ? { originTabId } : {}),
      };
    }
  }
  if (parts[0] === 'media' && parts.length === 1) {
    const params = new URLSearchParams(query);
    const path = params.get('path') ?? '';
    const vaultId = params.get('vault') ?? '';
    const originTabId = params.get('from');
    const checked = validateVaultCatalogMediaPath(path);
    const viewer = internalViewerForExtension(checked.ok ? checked.value : '');
    if (
      checked.ok &&
      (viewer === 'audio' || viewer === 'video') &&
      vaultId.trim().length > 0 &&
      vaultId.length <= 256 &&
      !hasControlCharacters(vaultId) &&
      (!params.has('from') ||
        (Boolean(originTabId) &&
          originTabId!.length <= 128 &&
          !hasControlCharacters(originTabId!))) &&
      [...params.keys()].length === (params.has('from') ? 3 : 2) &&
      params.has('path') &&
      params.has('vault')
    ) {
      return {
        name: 'media',
        path: checked.value,
        vaultId,
        ...(originTabId ? { originTabId } : {}),
      };
    }
  }
  if (parts[0] === 'tags' && parts[1])
    return { name: 'tag', tag: decodeURIComponent(parts.slice(1).join('/')) };
  if (parts[0] === 'tags') return { name: 'tags' };
  if (parts[0] === 'review') return { name: 'review', deck: parts[1] ? decodeURIComponent(parts[1]) : null };
  if (parts[0] === 'search') return { name: 'search', query: new URLSearchParams(query).get('q') ?? '' };
  if (parts[0] === 'graph') return { name: 'graph', focus: parts[1] ? decodeURIComponent(parts[1]) : null };
  if (parts[0] === 'agent')
    return { name: 'agent', sessionId: parts[1] ? decodeURIComponent(parts[1]) : null };
  return { name: 'home' };
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case 'page': {
      const params = new URLSearchParams();
      if (route.find) params.set('find', route.find);
      if (route.anchor) params.set('anchor', route.anchor);
      const query = params.toString();
      return `#/page/${encodeURIComponent(route.id)}${query ? `?${query}` : ''}`;
    }
    case 'tasks':
      return '#/tasks';
    case 'templates':
      return '#/templates';
    case 'journal':
      return '#/journal';
    case 'trash':
      return '#/trash';
    case 'archive':
      return '#/archive';
    case 'files':
      return '#/files';
    case 'catalog':
      return '#/catalog';
    case 'pdf': {
      const params = new URLSearchParams({ path: route.path, vault: route.vaultId });
      if (route.originTabId) params.set('from', route.originTabId);
      return '#/pdf?' + params.toString();
    }
    case 'image': {
      const params = new URLSearchParams({ path: route.path, vault: route.vaultId });
      if (route.originTabId) params.set('from', route.originTabId);
      return `#/image?${params.toString()}`;
    }
    case 'media': {
      const params = new URLSearchParams({ path: route.path, vault: route.vaultId });
      if (route.originTabId) params.set('from', route.originTabId);
      return `#/media?${params.toString()}`;
    }
    case 'tags':
      return '#/tags';
    case 'tag':
      return `#/tags/${route.tag.split('/').map(encodeURIComponent).join('/')}`;
    case 'review':
      return route.deck ? `#/review/${encodeURIComponent(route.deck)}` : '#/review';
    case 'search':
      return route.query ? `#/search?q=${encodeURIComponent(route.query)}` : '#/search';
    case 'graph':
      return route.focus ? `#/graph/${encodeURIComponent(route.focus)}` : '#/graph';
    case 'agent':
      return route.sessionId ? `#/agent/${encodeURIComponent(route.sessionId)}` : '#/agent';
    case 'web':
      return WEB_TAB_ID.test(route.id) ? `#/web/${route.id}` : '#/';
    default:
      return '#/';
  }
}

/** Stable content identity used when an open route is matched across pane instances. */
export function routeIdentity(route: Route): string {
  switch (route.name) {
    case 'page':
      return `page:${route.id}`;
    case 'image':
    case 'pdf':
      return `${route.name}:${JSON.stringify([route.vaultId, route.path])}`;
    case 'web':
      return `web:${route.id}`;
    default:
      return `${route.name}:${routeHash(route)}`;
  }
}

// goes to the side of a split tab that was used last, or the one named
export function navigate(route: Route, options: { replace?: boolean; pane?: PaneId } = {}): void {
  const hash = routeHash(route);
  const pane = options.pane ?? targetPane();
  if (getTabs().layoutMode) {
    showInPane(hash, pane, options.replace);
    return;
  }
  if (pane === 'side' && getTabs().tabs.find((tab) => tab.id === getTabs().active)?.side) {
    showInSide(hash, options.replace);
    return;
  }
  showInMain(hash, options.replace);
}

export function openPage(id: PageId, find: string | null = null, anchor: string | null = null): void {
  navigate({ name: 'page', id, find, anchor });
}

let cachedHash = '';
let cachedRoute: Route = { name: 'home' };

function snapshot(): Route {
  const hash = window.location.hash;
  if (hash !== cachedHash) {
    cachedHash = hash;
    cachedRoute = parseRoute(hash);
  }
  return cachedRoute;
}

export function useRoute(): Route {
  return useSyncExternalStore((listener) => {
    window.addEventListener('hashchange', listener);
    return () => window.removeEventListener('hashchange', listener);
  }, snapshot);
}

// the place shown where navigation goes, the side of a split tab when that side is in use
export function useActiveRoute(): Route {
  const hash = useSyncExternalStore((listener) => {
    window.addEventListener('hashchange', listener);
    const stop = subscribeTabs(listener);
    return () => {
      window.removeEventListener('hashchange', listener);
      stop();
    };
  }, activeHash);
  return useMemo(() => parseRoute(hash), [hash]);
}

export function activeRoute(): Route {
  return parseRoute(activeHash());
}
