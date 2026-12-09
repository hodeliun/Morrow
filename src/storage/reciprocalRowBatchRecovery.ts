import type { VaultOp, VaultOpGuard } from '../core/vault/plan';
import { isPageFile } from '../core/vault/paths';
import { fail, ok } from '../core/result';
import type { Result } from '../core/result';

export const RECIPROCAL_ROW_BATCH_JOURNAL_PATH = '.morrow/reciprocal-row-batch-recovery.json';
export const MAX_RECIPROCAL_ROW_BATCH_JOURNAL_BYTES = 8_000_000;
export const MAX_RECIPROCAL_ROW_BATCH_MUTATIONS = 1_000;
export const MAX_RECIPROCAL_ROW_BATCH_GUARDS = 1_000;

export type ReciprocalRowBatchPhase = 'duplicate' | 'undo' | 'restore';

export type ReciprocalRowBatchMutation =
  | {
      readonly kind: 'write';
      readonly path: string;
      readonly before: string | null;
      readonly after: string;
      readonly id?: string;
    }
  | { readonly kind: 'rename'; readonly from: string; readonly to: string; readonly before: string };

export interface ReciprocalRowBatchJournal {
  readonly version: 1;
  readonly id: string;
  readonly phase: ReciprocalRowBatchPhase;
  readonly initial: Readonly<Record<string, string | null>>;
  readonly mutations: readonly ReciprocalRowBatchMutation[];
  readonly guards: readonly { readonly path: string; readonly text: string | null }[];
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isSafePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0') || value.includes(':')) return false;
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (parts[0] === '.morrow') {
    return value === '.morrow/workspace.json' || value === '.morrow/recent.json' ||
      /^\.morrow\/history\/[A-Za-z0-9_-]{1,64}\.json$/i.test(value);
  }
  return true;
}

function allowedMutationPath(value: string): boolean {
  return value === '.morrow/workspace.json' || value === '.morrow/recent.json' ||
    /^\.morrow\/history\/[A-Za-z0-9_-]{1,64}\.json$/i.test(value) || isPageFile(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function serializeReciprocalRowBatchJournal(journal: ReciprocalRowBatchJournal): Result<string> {
  const text = JSON.stringify(journal);
  if (byteLength(text) > MAX_RECIPROCAL_ROW_BATCH_JOURNAL_BYTES)
    return fail('The reciprocal row operation is too large to recover safely as one batch.');
  return ok(text);
}

export function parseReciprocalRowBatchJournal(text: string): Result<ReciprocalRowBatchJournal> {
  if (byteLength(text) > MAX_RECIPROCAL_ROW_BATCH_JOURNAL_BYTES)
    return fail('The reciprocal row batch journal exceeds its supported size.');
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return fail('The reciprocal row batch journal is not valid JSON.');
  }
  if (
    !isRecord(raw) || !hasOnlyKeys(raw, ['version', 'id', 'phase', 'initial', 'mutations', 'guards']) ||
    raw.version !== 1 || typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ||
    !['duplicate', 'undo', 'restore'].includes(String(raw.phase)) ||
    !isRecord(raw.initial) || !Array.isArray(raw.mutations) || raw.mutations.length === 0 ||
    raw.mutations.length > MAX_RECIPROCAL_ROW_BATCH_MUTATIONS || !Array.isArray(raw.guards) ||
    raw.guards.length > MAX_RECIPROCAL_ROW_BATCH_GUARDS
  ) return fail('The reciprocal row batch journal has an unsupported shape.');

  const initial: Record<string, string | null> = {};
  for (const [path, value] of Object.entries(raw.initial)) {
    if (!isSafePath(path) || !allowedMutationPath(path) || !isTextOrNull(value))
      return fail('The reciprocal row batch journal has an unsafe initial file state.');
    initial[path] = value;
  }
  if (Object.keys(initial).length === 0 || Object.hasOwn(initial, RECIPROCAL_ROW_BATCH_JOURNAL_PATH))
    return fail('The reciprocal row batch journal has no safe files to recover.');

  const mutations: ReciprocalRowBatchMutation[] = [];
  const working = new Map(Object.entries(initial));
  for (const item of raw.mutations) {
    if (!isRecord(item) || typeof item.kind !== 'string')
      return fail('The reciprocal row batch journal contains an invalid file operation.');
    if (item.kind === 'write') {
      if (
        !hasOnlyKeys(item, ['kind', 'path', 'before', 'after', 'id']) || !isSafePath(item.path) ||
        !allowedMutationPath(item.path) || !isTextOrNull(item.before) || typeof item.after !== 'string' ||
        !working.has(item.path) || working.get(item.path) !== item.before || item.after === item.before ||
        (item.id !== undefined && (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)))
      ) return fail('The reciprocal row batch journal contains an invalid write transition.');
      mutations.push({
        kind: 'write',
        path: item.path,
        before: item.before,
        after: item.after,
        ...(item.id ? { id: item.id } : {}),
      });
      working.set(item.path, item.after);
      continue;
    }
    if (item.kind === 'rename') {
      if (
        !hasOnlyKeys(item, ['kind', 'from', 'to', 'before']) || !isSafePath(item.from) ||
        !isSafePath(item.to) || !isPageFile(item.from) || !isPageFile(item.to) ||
        item.from === item.to || typeof item.before !== 'string' || !working.has(item.from) ||
        !working.has(item.to) || working.get(item.from) !== item.before || working.get(item.to) !== null
      ) return fail('The reciprocal row batch journal contains an invalid rename transition.');
      mutations.push({ kind: 'rename', from: item.from, to: item.to, before: item.before });
      working.set(item.from, null);
      working.set(item.to, item.before);
      continue;
    }
    return fail('The reciprocal row batch journal contains an unsupported file operation.');
  }

  const guards: Array<{ path: string; text: string | null }> = [];
  const guardPaths = new Set<string>();
  for (const item of raw.guards) {
    if (
      !isRecord(item) || !hasOnlyKeys(item, ['path', 'text']) || !isSafePath(item.path) ||
      !isTextOrNull(item.text) || guardPaths.has(item.path)
    ) return fail('The reciprocal row batch journal contains an invalid file guard.');
    if (Object.hasOwn(initial, item.path)) {
      if (initial[item.path] !== item.text)
        return fail('The reciprocal row batch journal has a conflicting guard for a changed file.');
      continue;
    }
    guardPaths.add(item.path);
    guards.push({ path: item.path, text: item.text });
  }

  return ok({
    version: 1,
    id: raw.id,
    phase: raw.phase as ReciprocalRowBatchPhase,
    initial,
    mutations,
    guards,
  });
}

export function reciprocalRowBatchPrefix(
  journal: ReciprocalRowBatchJournal,
  current: ReadonlyMap<string, string | null>,
): number | null {
  const working = new Map(Object.entries(journal.initial));
  const matches = (state: ReadonlyMap<string, string | null>) =>
    [...state].every(([path, text]) => current.get(path) === text) && current.size === state.size;
  const prefixes = matches(working) ? [0] : [];
  for (const [index, mutation] of journal.mutations.entries()) {
    if (mutation.kind === 'write') {
      if (working.get(mutation.path) !== mutation.before) return null;
      working.set(mutation.path, mutation.after);
    } else {
      if (working.get(mutation.from) !== mutation.before || working.get(mutation.to) !== null) return null;
      working.set(mutation.from, null);
      working.set(mutation.to, mutation.before);
    }
    if (matches(working)) prefixes.push(index + 1);
  }
  return prefixes.length === 1 ? prefixes[0]! : null;
}

export function reciprocalRowBatchOperations(
  journal: ReciprocalRowBatchJournal,
  journalText: string,
  fromPrefix = 0,
): VaultOp[] {
  const current = new Map(Object.entries(journal.initial));
  for (const mutation of journal.mutations.slice(0, fromPrefix)) {
    if (mutation.kind === 'write') current.set(mutation.path, mutation.after);
    else {
      current.set(mutation.from, null);
      current.set(mutation.to, mutation.before);
    }
  }
  const operations: VaultOp[] = [];
  for (const mutation of journal.mutations.slice(fromPrefix)) {
    const guards: VaultOpGuard[] = [
      { path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: journalText },
      ...journal.guards.map((guard) => ({ path: guard.path, expect: guard.text })),
      ...[...current].map(([path, expect]) => ({ path, expect })),
    ];
    if (mutation.kind === 'write') {
      operations.push({
        op: 'write',
        path: mutation.path,
        text: mutation.after,
        expect: mutation.before,
        ...(mutation.id ? { id: mutation.id } : {}),
        guards,
      });
      current.set(mutation.path, mutation.after);
    } else {
      operations.push({ op: 'rename', from: mutation.from, to: mutation.to, guards });
      current.set(mutation.from, null);
      current.set(mutation.to, mutation.before);
    }
  }
  return operations;
}

export function reciprocalRowBatchJournalWriteGuards(
  journal: ReciprocalRowBatchJournal,
  journalText: string | null,
  expectedFiles: Readonly<Record<string, string | null>> = journal.initial,
): VaultOpGuard[] {
  return [
    { path: RECIPROCAL_ROW_BATCH_JOURNAL_PATH, expect: journalText },
    ...journal.guards.map((guard) => ({ path: guard.path, expect: guard.text })),
    ...Object.entries(expectedFiles).map(([path, expect]) => ({ path, expect })),
  ];
}

export function reciprocalRowBatchFinalFileState(
  journal: ReciprocalRowBatchJournal,
): Record<string, string | null> {
  const final = new Map(Object.entries(journal.initial));
  for (const mutation of journal.mutations) {
    if (mutation.kind === 'write') final.set(mutation.path, mutation.after);
    else {
      final.set(mutation.from, null);
      final.set(mutation.to, mutation.before);
    }
  }
  return Object.fromEntries(final);
}
