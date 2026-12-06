import { displayTitle } from '../../core/model';
import type { PageMeta } from '../../core/model';
import { childrenOf, isEffectivelyTrashed } from '../../core/tree';
import type { WorkspaceSession } from '../../storage/session';
import type { DataApiRow } from '../plugins/dataApi';
import { MAX_FORMULA_PROJECTION_ROWS } from './formulaRelationProjection';
import type { FormulaProjectionSnapshotResult } from './formulaRelationProjection';

/** Read a bounded, protected-scope snapshot for first-party formula evaluation only. */
export function readFormulaDatabaseSnapshot(
  session: WorkspaceSession,
  databaseId: string,
): FormulaProjectionSnapshotResult {
  const unavailable = (message: string): FormulaProjectionSnapshotResult => ({ status: 'unavailable', message });
  if (session.isClosed) return unavailable('The workspace session is closed.');
  const state = session.getState();
  const database = state.pages[databaseId];
  if (!database || database.kind !== 'database' || !database.database) {
    return unavailable(`Table “${databaseId}” no longer exists.`);
  }
  if (isEffectivelyTrashed(state.pages, databaseId)) {
    return unavailable(`Table “${displayTitle(database)}” is in the trash.`);
  }
  const databaseProtection = session.protectedReasons.get(databaseId);
  if (database.encrypted || session.unreadable.has(databaseId) || databaseProtection) {
    return unavailable(databaseProtection ?? `Table “${displayTitle(database)}” is protected.`);
  }
  const liveRows: PageMeta[] = [];
  for (const row of childrenOf(state.pages, databaseId)) {
    if (isEffectivelyTrashed(state.pages, row.id)) continue;
    liveRows.push(row);
    if (liveRows.length > MAX_FORMULA_PROJECTION_ROWS) {
      return unavailable(`Table “${displayTitle(database)}” exceeds the ${MAX_FORMULA_PROJECTION_ROWS}-row formula scan limit.`);
    }
  }
  const protectedRow = liveRows.find(
    (row) => row.kind === 'canvas' || row.encrypted || session.unreadable.has(row.id) || session.protectedReasons.has(row.id),
  );
  if (protectedRow) {
    const reason = session.protectedReasons.get(protectedRow.id);
    return unavailable(
      reason ??
        (protectedRow.kind === 'canvas'
          ? `Canvas row “${displayTitle(protectedRow)}” cannot be projected.`
          : `Row “${displayTitle(protectedRow)}” is protected.`),
    );
  }
  try {
    const rows: DataApiRow[] = liveRows.map((row) => ({
      id: row.id,
      title: displayTitle(row),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      properties: structuredClone(row.properties),
    }));
    return {
      status: 'ready',
      snapshot: {
        databaseId,
        schema: structuredClone(database.database),
        rows,
      },
    };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}
