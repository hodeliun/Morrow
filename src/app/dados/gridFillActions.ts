import type { GridFillCellUpdate } from '../../core/gridFill';

export interface GridFillViewIdentity {
  readonly pageId: string;
  readonly viewId: string;
  readonly sourceDatabaseId: string;
  readonly revision: string;
}

/** Internal first-party session seam; this is intentionally not part of DataApi. */
export interface GridFillMountActions {
  readonly applyCells: (input: {
    readonly databaseId: string;
    readonly cells: readonly GridFillCellUpdate[];
    readonly sourceCells: readonly GridFillCellUpdate[];
    readonly expectedRevision: string;
    readonly expectedView: GridFillViewIdentity | null;
  }) =>
    | { readonly ok: true; readonly updatedCount: number }
    | { readonly ok: false; readonly message: string };
}
