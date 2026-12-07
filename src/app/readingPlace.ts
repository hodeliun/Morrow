import type { PageId } from '../core/model';

// where each page was left, how far down it was scrolled and where the cursor was, so reopening a page or
// morrow itself carries on from there
export interface ReadingPlace {
  scroll: number;
  from: number;
  to: number;
}

/** A live tab slot; instanceId stays stable if its tab moves between pane IDs. */
export interface ReadingPlaceInstance {
  readonly sessionGeneration: number;
  readonly instanceId: string;
  readonly paneId: string;
}

export interface ReadingPlaceContext {
  side?: boolean;
  instance?: ReadingPlaceInstance;
}

const KEY = 'morrow.readingPlaces.v2';
const LEGACY_KEY = 'morrow.readingPlaces';
const MAX_PAGES = 300;

interface ReadingPlaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type StoreStatus = 'unloaded' | 'ready' | 'missing' | 'protected' | 'unavailable';

let places: Map<string, ReadingPlace> | null = null;
let storeStatus: StoreStatus = 'unloaded';
let writable = false;
let legacyPending = false;
let dirty = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let vaultKey: string | null = null;
let memoryScope = 'session:initial';
let pageIds = new Set<PageId>();
const sessionScopes = new WeakMap<object, string>();
const memoryPlaces = new Map<string, { pages: Map<PageId, ReadingPlace>; sides: Map<PageId, ReadingPlace> }>();
const instancePlaces = new Map<string, { instanceId: string; place: ReadingPlace }>();
const instanceFallbackOwners = new Map<string, { key: string; instanceId: string }>();
const instanceFallbackCandidates = new Map<string, Set<string>>();
const closedInstanceIds = new Set<string>();
let readingTargetsInitialized = false;
let currentPageByInstance = new Map<string, PageId | null>();
const legacySideKeys = new Set<string>();
let nextSessionScope = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function storage(): ReadingPlaceStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function pageKey(location: string, id: PageId): string {
  // persist the ID as supplied; PageView passes side context separately
  return JSON.stringify([location, id]);
}

function validPlace(value: unknown): value is ReadingPlace {
  if (!isRecord(value) || !hasExactKeys(value, ['scroll', 'from', 'to'])) return false;
  const { scroll, from, to } = value;
  return (
    typeof scroll === 'number' &&
    Number.isFinite(scroll) &&
    scroll >= 0 &&
    typeof from === 'number' &&
    Number.isSafeInteger(from) &&
    from >= 0 &&
    typeof to === 'number' &&
    Number.isSafeInteger(to) &&
    to >= 0
  );
}

function durableKeyParts(key: string): [string, string] | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[1].length > 0
    )
      return [parsed[0], parsed[1]];
  } catch {
    // malformed keys keep the complete store protected
  }
  return null;
}

function load(): Map<string, ReadingPlace> {
  if (places) return places;
  places = new Map();
  const source = storage();
  if (!source) {
    storeStatus = 'unavailable';
    return places;
  }

  let text: string | null;
  try {
    text = source.getItem(KEY);
  } catch {
    storeStatus = 'unavailable';
    return places;
  }
  if (text === null) {
    storeStatus = 'missing';
    writable = true;
    legacyPending = true;
    return places;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    storeStatus = 'protected';
    return places;
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ['version', 'entries']) ||
    raw.version !== 2 ||
    !Array.isArray(raw.entries)
  ) {
    storeStatus = 'protected';
    return places;
  }

  const decoded: Array<[string, ReadingPlace]> = [];
  const seen = new Set<string>();
  for (const entry of raw.entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !validPlace(entry[1])) {
      storeStatus = 'protected';
      places.clear();
      return places;
    }
    const parts = durableKeyParts(entry[0]);
    if (!parts) {
      storeStatus = 'protected';
      places.clear();
      return places;
    }
    const key = pageKey(parts[0], parts[1] as PageId);
    if (seen.has(key)) {
      storeStatus = 'protected';
      places.clear();
      return places;
    }
    seen.add(key);
    decoded.push([key, { ...entry[1] }]);
  }

  for (const [key, place] of decoded.slice(-MAX_PAGES)) places.set(key, place);
  storeStatus = 'ready';
  writable = true;
  return places;
}

function memoryMap(): Map<PageId, ReadingPlace> {
  let scoped = memoryPlaces.get(memoryScope);
  if (!scoped) {
    scoped = { pages: new Map(), sides: new Map() };
    memoryPlaces.set(memoryScope, scoped);
  }
  return scoped.pages;
}

function legacySideBase(id: PageId): PageId | null {
  if (!id.endsWith('@side') || pageIds.has(id)) return null;
  const base = id.slice(0, -'@side'.length);
  return base && pageIds.has(base) ? base : null;
}

function collectVersionedSidePlaces(location: string): void {
  legacySideKeys.clear();
  if (storeStatus !== 'ready') return;
  for (const [key, place] of load()) {
    const parts = durableKeyParts(key);
    if (!parts || parts[0] !== location) continue;
    const id = parts[1] as PageId;
    if (!id.endsWith('@side') || pageIds.has(id)) continue;
    legacySideKeys.add(key);
    const base = legacySideBase(id);
    if (base && !sideMemoryMap().has(base)) sideMemoryMap().set(base, { ...place });
  }
}

function sideMemoryMap(): Map<PageId, ReadingPlace> {
  let scoped = memoryPlaces.get(memoryScope);
  if (!scoped) {
    scoped = { pages: new Map(), sides: new Map() };
    memoryPlaces.set(memoryScope, scoped);
  }
  return scoped.sides;
}

function sessionScope(identity?: object): string {
  if (!identity) return `session:${nextSessionScope++}`;
  const existing = sessionScopes.get(identity);
  if (existing) return existing;
  const created = `session:${nextSessionScope++}`;
  sessionScopes.set(identity, created);
  return created;
}

function save(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!dirty || !writable) return;
  const all = load();
  const target = storage();
  if (!target) {
    storeStatus = 'unavailable';
    return;
  }
  try {
    target.setItem(KEY, JSON.stringify({ version: 2, entries: [...all] }));
    dirty = false;
    storeStatus = 'ready';
    legacyPending = false;
  } catch {
    // storage errors leave the current reading position usable in memory
  }
}

function migrateLegacy(location: string): void {
  if (!legacyPending || storeStatus !== 'missing' || !writable) return;
  legacyPending = false;
  const source = storage();
  if (!source) {
    storeStatus = 'unavailable';
    return;
  }

  let text: string | null;
  try {
    text = source.getItem(LEGACY_KEY);
  } catch {
    storeStatus = 'unavailable';
    writable = false;
    return;
  }

  if (text !== null) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      storeStatus = 'protected';
      writable = false;
      return;
    }
    if (!isRecord(raw)) {
      storeStatus = 'protected';
      writable = false;
      return;
    }
    for (const [id, place] of Object.entries(raw).slice(-MAX_PAGES)) {
      if (!id || !validPlace(place)) continue;
      const pageId = id as PageId;
      if (pageId.endsWith('@side')) {
        if (pageIds.has(pageId)) places!.set(pageKey(location, pageId), { ...place });
        else {
          const base = legacySideBase(pageId);
          if (base && !sideMemoryMap().has(base)) sideMemoryMap().set(base, { ...place });
        }
        continue;
      }
      places!.set(pageKey(location, pageId), { ...place });
    }
  }

  dirty = true;
  save();
}

// install the vault identity before PageView reads a place; unknown locations stay in this session's memory
export function setReadingVaultScope(
  location: string | null,
  identity?: object,
  knownPageIds: Iterable<PageId> = [],
): void {
  flushPlaces();
  vaultKey = typeof location === 'string' && location.length > 0 ? location : null;
  memoryScope = vaultKey === null ? sessionScope(identity) : JSON.stringify(['location', vaultKey]);
  pageIds = new Set(knownPageIds);
  legacySideKeys.clear();
  if (vaultKey === null) return;
  load();
  if (storeStatus === 'missing') migrateLegacy(vaultKey);
  else collectVersionedSidePlaces(vaultKey);
}

export function readingPlace(id: PageId, context: ReadingPlaceContext = {}): ReadingPlace | null {
  if (context.instance) return readingPlaceForInstance(id, context);
  const canonical = canonicalPlace(id);
  if (canonical) return canonical;
  return context.side ? sideMemoryMap().get(id) ?? null : null;
}

function instanceKey(id: PageId, context: ReadingPlaceContext): string | null {
  const instance = context.instance;
  if (
    !instance ||
    !instance.instanceId ||
    closedInstanceIds.has(instance.instanceId) ||
    !instance.paneId ||
    !Number.isSafeInteger(instance.sessionGeneration) ||
    instance.sessionGeneration < 0
  )
    return null;
  // paneId is a live-view fence, not part of the key, so a moved tab keeps its position.
  return JSON.stringify([memoryScope, instance.sessionGeneration, instance.instanceId, id]);
}

function instanceFallbackOwnerKey(id: PageId, context: ReadingPlaceContext): string | null {
  const instance = context.instance;
  if (
    !instance ||
    closedInstanceIds.has(instance.instanceId) ||
    !instance.paneId ||
    !Number.isSafeInteger(instance.sessionGeneration) ||
    instance.sessionGeneration < 0
  )
    return null;
  return JSON.stringify([memoryScope, instance.sessionGeneration, id]);
}

function fallbackPlace(id: PageId, context: ReadingPlaceContext): ReadingPlace | null {
  return canonicalPlace(id) ?? (context.side ? sideMemoryMap().get(id) ?? null : null);
}

function registerInstanceFallbackCandidate(ownerKey: string, instanceId: string): void {
  let candidates = instanceFallbackCandidates.get(ownerKey);
  if (!candidates) {
    candidates = new Set();
    instanceFallbackCandidates.set(ownerKey, candidates);
  }
  candidates.add(instanceId);
}

function ownerKeyPageId(ownerKey: string): PageId | null {
  try {
    const parts: unknown = JSON.parse(ownerKey);
    return Array.isArray(parts) && parts.length === 3 && typeof parts[2] === 'string'
      ? (parts[2] as PageId)
      : null;
  } catch {
    return null;
  }
}

function ownerInstanceKey(ownerKey: string, instanceId: string): string | null {
  try {
    const parts: unknown = JSON.parse(ownerKey);
    return Array.isArray(parts) && parts.length === 3
      ? JSON.stringify([parts[0], parts[1], instanceId, parts[2]])
      : null;
  } catch {
    return null;
  }
}

function promoteFallbackOwner(ownerKey: string, candidates: ReadonlySet<string>): void {
  const nextOwnerId = candidates.values().next().value as string | undefined;
  if (!nextOwnerId) {
    instanceFallbackOwners.delete(ownerKey);
    return;
  }
  const key = ownerInstanceKey(ownerKey, nextOwnerId);
  if (key) instanceFallbackOwners.set(ownerKey, { key, instanceId: nextOwnerId });
  else instanceFallbackOwners.delete(ownerKey);
}

/** Updates fallback eligibility from the current route held by each live tab/pane instance. */
export function setReadingPlaceInstanceTargets(
  targets: readonly { readonly instanceId: string; readonly pageId: PageId | null }[],
): void {
  currentPageByInstance = new Map(
    targets.filter((target) => target.instanceId && !closedInstanceIds.has(target.instanceId))
      .map((target) => [target.instanceId, target.pageId]),
  );
  readingTargetsInitialized = true;

  const ownerKeys = new Set([...instanceFallbackOwners.keys(), ...instanceFallbackCandidates.keys()]);
  for (const ownerKey of ownerKeys) {
    const pageId = ownerKeyPageId(ownerKey);
    if (pageId === null) {
      instanceFallbackOwners.delete(ownerKey);
      instanceFallbackCandidates.delete(ownerKey);
      continue;
    }
    const candidates = new Set(
      [...currentPageByInstance].flatMap(([instanceId, target]) =>
        target === pageId ? [instanceId] : [],
      ),
    );
    if (candidates.size > 0) instanceFallbackCandidates.set(ownerKey, candidates);
    else instanceFallbackCandidates.delete(ownerKey);

    const owner = instanceFallbackOwners.get(ownerKey);
    if (owner && !candidates.has(owner.instanceId)) promoteFallbackOwner(ownerKey, candidates);
  }
}

function instanceCurrentlyShowsPage(instanceId: string, pageId: PageId): boolean {
  return !readingTargetsInitialized || currentPageByInstance.get(instanceId) === pageId;
}

function readingPlaceForInstance(id: PageId, context: ReadingPlaceContext): ReadingPlace | null {
  const key = instanceKey(id, context);
  const ownerKey = instanceFallbackOwnerKey(id, context);
  if (!key || !ownerKey) return null;

  const instanceId = context.instance!.instanceId;
  const cached = instancePlaces.get(key)?.place;
  if (!instanceCurrentlyShowsPage(instanceId, id)) return cached ? { ...cached } : null;

  registerInstanceFallbackCandidate(ownerKey, instanceId);
  let owner = instanceFallbackOwners.get(ownerKey);
  if (!owner) {
    owner = { key, instanceId };
    instanceFallbackOwners.set(ownerKey, owner);
  }
  if (cached) return { ...cached };
  if (owner.key !== key) return null;

  const saved = fallbackPlace(id, context);
  if (!saved) return null;
  instancePlaces.set(key, {
    instanceId: context.instance!.instanceId,
    place: { ...saved },
  });
  return { ...saved };
}

function canonicalPlace(id: PageId): ReadingPlace | null {
  const cached = memoryMap().get(id);
  if (cached) return cached;
  if (vaultKey === null) return null;
  const key = pageKey(vaultKey, id);
  return legacySideKeys.has(key) ? null : load().get(key) ?? null;
}

export function rememberPlace(
  id: PageId,
  change: Partial<ReadingPlace>,
  context: ReadingPlaceContext = {},
): void {
  if (context.instance) {
    rememberInstancePlace(id, change, context);
    return;
  }

  // Legacy side aliases are read-only fallbacks; every new event updates the canonical page entry.
  const previous = canonicalPlace(id) ?? (context.side ? sideMemoryMap().get(id) : null);
  const next = { scroll: 0, from: 0, to: 0, ...previous, ...change };
  if (!validPlace(next)) return;

  persistCanonicalPlace(id, next);
}

function rememberInstancePlace(
  id: PageId,
  change: Partial<ReadingPlace>,
  context: ReadingPlaceContext,
): void {
  const key = instanceKey(id, context);
  const ownerKey = instanceFallbackOwnerKey(id, context);
  if (!key || !ownerKey) return;

  const instanceId = context.instance!.instanceId;
  const eligible = instanceCurrentlyShowsPage(instanceId, id);
  if (eligible) registerInstanceFallbackCandidate(ownerKey, instanceId);
  let owner = eligible ? instanceFallbackOwners.get(ownerKey) : undefined;
  if (eligible && !owner) {
    owner = { key, instanceId };
    instanceFallbackOwners.set(ownerKey, owner);
  }
  const ownsFallback = eligible && owner?.key === key;
  const previous = instancePlaces.get(key)?.place ?? (ownsFallback ? fallbackPlace(id, context) : null);
  const next = { scroll: 0, from: 0, to: 0, ...previous, ...change };
  if (!validPlace(next)) return;

  instancePlaces.set(key, { instanceId, place: next });
  if (ownsFallback) persistCanonicalPlace(id, next);
}

function persistCanonicalPlace(id: PageId, next: ReadingPlace): void {
  memoryMap().set(id, next);
  if (vaultKey === null) return;

  const all = load();
  if (!writable) return;
  const key = pageKey(vaultKey, id);
  legacySideKeys.delete(key);
  all.delete(key);
  all.set(key, next);
  while (all.size > MAX_PAGES) all.delete(all.keys().next().value!);
  dirty = true;
  timer ??= setTimeout(save, 400);
}

/** Clears removed instances and transfers fallback ownership only to live candidates for that page. */
export function clearReadingPlaceInstances(instanceIds: readonly string[]): void {
  if (instanceIds.length === 0) return;
  const removed = new Set(instanceIds);
  for (const instanceId of removed) closedInstanceIds.add(instanceId);
  for (const [key, entry] of instancePlaces) {
    if (removed.has(entry.instanceId)) instancePlaces.delete(key);
  }
  for (const [ownerKey, candidates] of instanceFallbackCandidates) {
    for (const instanceId of removed) candidates.delete(instanceId);
    if (candidates.size === 0) instanceFallbackCandidates.delete(ownerKey);

    const owner = instanceFallbackOwners.get(ownerKey);
    if (!owner || !removed.has(owner.instanceId)) continue;
    promoteFallbackOwner(ownerKey, candidates);
  }
}

// writes what is still waiting, morrow calls this as it closes
export function flushPlaces(): void {
  if (timer || dirty) save();
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', flushPlaces);
