import { MAX_ROW_CLIPBOARD_ROWS } from '../core/rowClipboard';
import type { PageId, WorkspaceState } from '../core/model';
import { MORROW_DIR } from '../core/vault/paths';

export const ROW_DUPLICATE_RECOVERY_META = 'row-duplicate-recovery.json';
export const ROW_DUPLICATE_RECOVERY_PATH = `${MORROW_DIR}/${ROW_DUPLICATE_RECOVERY_META}`;
export const MAX_ROW_DUPLICATE_RECOVERY_BYTES = 2_000_000;

export interface RowDuplicateRecoveryJournal {
  version: 1;
  databaseId: PageId;
  sourceRowIds: PageId[];
  rowIds: PageId[];
  copySuffix: string;
  now: number;
  sourceFingerprints: Record<PageId, string>;
  sourcePaths: Record<PageId, string | null>;
  targetPathsByRowId: Record<PageId, string | null>;
  orderByRowId: Record<PageId, number>;
  expectedFolder: string | null;
  databaseSchemaSnapshot?: string;
  sequenceDefinitions: string;
  sequenceValuesByRowId: Record<PageId, Record<string, number>>;
}

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isSafeRelativePagePath(path: string): boolean {
  return path.length <= 1000 && !path.startsWith('/') && !path.includes('\\') &&
    path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..') &&
    path.toLocaleLowerCase().endsWith('.md');
}

function parentFolder(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

export function duplicateSourceFingerprint(state: WorkspaceState, id: PageId): string | null {
  const page = state.pages[id];
  if (!page) return null;
  return JSON.stringify({
    id: page.id,
    parentId: page.parentId,
    title: page.title,
    icon: page.icon,
    kind: page.kind,
    tags: page.tags,
    hideTasks: page.hideTasks,
    properties: page.properties,
    extra: page.extra,
    cover: page.cover,
    coverPosition: page.coverPosition,
    calculatedResultBackground: page.calculatedResultBackground,
    doc: state.docs[id] ?? { type: 'doc' },
  });
}

export function parseRowDuplicateRecoveryJournal(text: string): RowDuplicateRecoveryJournal | null {
  if (!text || text.length > MAX_ROW_DUPLICATE_RECOVERY_BYTES) return null;
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const journal = raw as Partial<RowDuplicateRecoveryJournal>;
    if (
      journal.version !== 1 ||
      typeof journal.databaseId !== 'string' || !PAGE_ID.test(journal.databaseId) ||
      !Array.isArray(journal.sourceRowIds) || !Array.isArray(journal.rowIds) ||
      journal.sourceRowIds.length === 0 || journal.sourceRowIds.length > MAX_ROW_CLIPBOARD_ROWS ||
      journal.rowIds.length !== journal.sourceRowIds.length ||
      journal.sourceRowIds.some((id) => typeof id !== 'string' || !PAGE_ID.test(id)) ||
      journal.rowIds.some((id) => typeof id !== 'string' || !PAGE_ID.test(id)) ||
      new Set(journal.sourceRowIds).size !== journal.sourceRowIds.length ||
      new Set(journal.rowIds).size !== journal.rowIds.length ||
      journal.rowIds.some((id) => journal.sourceRowIds!.includes(id)) ||
      typeof journal.copySuffix !== 'string' || journal.copySuffix.length > 200 ||
      typeof journal.now !== 'number' || !Number.isFinite(journal.now) ||
      !journal.sourceFingerprints || typeof journal.sourceFingerprints !== 'object' ||
      !journal.sourcePaths || typeof journal.sourcePaths !== 'object' ||
      !(journal.expectedFolder === null || typeof journal.expectedFolder === 'string') ||
      !(journal.databaseSchemaSnapshot === undefined || typeof journal.databaseSchemaSnapshot === 'string') ||
      typeof journal.sequenceDefinitions !== 'string' ||
      !journal.sequenceValuesByRowId || typeof journal.sequenceValuesByRowId !== 'object'
    ) return null;

    const sourceRowIds = journal.sourceRowIds as PageId[];
    const rowIds = journal.rowIds as PageId[];
    const sourceFingerprints = journal.sourceFingerprints as Record<PageId, unknown>;
    const sourcePaths = journal.sourcePaths as Record<PageId, unknown>;
    const targetPathsByRowId = journal.targetPathsByRowId as Record<PageId, unknown>;
    const orderByRowId = journal.orderByRowId as Record<PageId, unknown>;
    const sequenceValuesByRowId = journal.sequenceValuesByRowId as Record<PageId, unknown>;
    if (
      sourceRowIds.some((id) => typeof sourceFingerprints[id] !== 'string') ||
      sourceRowIds.some((id) => !(sourcePaths[id] === null || (typeof sourcePaths[id] === 'string' && isSafeRelativePagePath(sourcePaths[id])))) ||
      !targetPathsByRowId || typeof targetPathsByRowId !== 'object' || Array.isArray(targetPathsByRowId) ||
      Object.keys(targetPathsByRowId).some((id) => !rowIds.includes(id)) ||
      rowIds.some((id) => {
        const path = targetPathsByRowId[id];
        return !(path === null || (
          typeof path === 'string' && isSafeRelativePagePath(path) &&
          journal.expectedFolder !== null && parentFolder(path) === journal.expectedFolder
        ));
      }) ||
      (journal.expectedFolder !== null && journal.expectedFolder !== '' &&
        (!isSafeRelativePagePath(`${journal.expectedFolder}/x.md`) || journal.expectedFolder.endsWith('/'))) ||
      !orderByRowId || typeof orderByRowId !== 'object' || Array.isArray(orderByRowId) ||
      Object.keys(orderByRowId).some((id) => !rowIds.includes(id)) ||
      rowIds.some((id) => !Number.isInteger(orderByRowId[id]) || (orderByRowId[id] as number) < 0) ||
      Object.keys(sequenceValuesByRowId).some((id) => !rowIds.includes(id))
    ) return null;
    const targetPaths = rowIds.map((id) => targetPathsByRowId[id]).filter((path): path is string => typeof path === 'string');
    if (new Set(targetPaths).size !== targetPaths.length) return null;
    const orders = rowIds.map((id) => orderByRowId[id] as number);
    if (new Set(orders).size !== orders.length) return null;
    const values: Record<PageId, Record<string, number>> = {};
    for (const [rowId, rawValues] of Object.entries(sequenceValuesByRowId)) {
      if (!rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) return null;
      const rowValues: Record<string, number> = {};
      for (const [propertyId, value] of Object.entries(rawValues as Record<string, unknown>)) {
        if (!propertyId || typeof value !== 'number' || !Number.isFinite(value)) return null;
        rowValues[propertyId] = value;
      }
      values[rowId] = rowValues;
    }
    return {
      version: 1,
      databaseId: journal.databaseId,
      sourceRowIds,
      rowIds,
      copySuffix: journal.copySuffix,
      now: journal.now,
      sourceFingerprints: sourceFingerprints as Record<PageId, string>,
      sourcePaths: sourcePaths as Record<PageId, string | null>,
      targetPathsByRowId: targetPathsByRowId as Record<PageId, string | null>,
      orderByRowId: orderByRowId as Record<PageId, number>,
      expectedFolder: journal.expectedFolder,
      ...(typeof journal.databaseSchemaSnapshot === 'string'
        ? { databaseSchemaSnapshot: journal.databaseSchemaSnapshot }
        : {}),
      sequenceDefinitions: journal.sequenceDefinitions,
      sequenceValuesByRowId: values,
    };
  } catch {
    return null;
  }
}

export function serializeRowDuplicateRecoveryJournal(
  journal: RowDuplicateRecoveryJournal,
): string | null {
  const text = JSON.stringify(journal);
  return text.length <= MAX_ROW_DUPLICATE_RECOVERY_BYTES ? text : null;
}
