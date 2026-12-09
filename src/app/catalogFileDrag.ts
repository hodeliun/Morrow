import type { VaultFilePage } from './platform/desktop';

export const CATALOG_FILE_DRAG_TYPE = 'application/x-morrow-catalog-file';

export type CatalogPaneFile = {
  readonly vaultId: string;
  readonly generation: number;
  readonly path: string;
  readonly viewer: 'image' | 'pdf';
  readonly size?: number | null;
  readonly modified?: number | null;
};

export type CatalogFilePageLoader = (
  directory: string,
  cursor: string | null,
  limit: number,
) => Promise<VaultFilePage>;

const activeDrags = new Map<string, CatalogPaneFile>();
let dragSequence = 0;

/** Issues a short-lived token only for a file that was present in a ready catalog generation. */
export function beginCatalogFileDrag(file: CatalogPaneFile): string {
  const token = `${Date.now().toString(36)}-${(++dragSequence).toString(36)}`;
  activeDrags.set(token, { ...file });
  while (activeDrags.size > 8) activeDrags.delete(activeDrags.keys().next().value!);
  return token;
}

export function catalogFileForDragToken(token: string): CatalogPaneFile | null {
  const file = activeDrags.get(token);
  return file ? { ...file } : null;
}

export function endCatalogFileDrag(token: string): void {
  activeDrags.delete(token);
}

export function catalogFileGenerationIsCurrent(
  file: CatalogPaneFile,
  vaultId: string | null,
  generation: number | null,
): boolean {
  return Boolean(
    vaultId &&
      file.vaultId === vaultId &&
      Number.isSafeInteger(file.generation) &&
      file.generation >= 0 &&
      generation === file.generation,
  );
}

/** Rechecks listed metadata at the same generation without reading the file contents. */
export async function catalogFileIsListedAtGeneration(
  file: CatalogPaneFile,
  listFilesPage: CatalogFilePageLoader,
): Promise<boolean> {
  const slash = file.path.lastIndexOf('/');
  const directory = slash === -1 ? '' : file.path.slice(0, slash);
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const page = await listFilesPage(directory, cursor, 200);
    if (
      !catalogFileGenerationIsCurrent(file, file.vaultId, page.generation) ||
      (page.status !== 'ready' && page.status !== 'empty')
    ) return false;
    const entry = page.entries.find((item) => item.path === file.path);
    if (entry) {
      return entry.kind === 'file' &&
        (file.size === undefined || entry.size === file.size) &&
        (file.modified === undefined || entry.modified === file.modified);
    }
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) return false;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
