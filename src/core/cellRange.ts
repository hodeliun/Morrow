import type { PropType } from './model';

export interface CellCoord {
  readonly rowIndex: number;
  readonly colIndex: number;
}

export interface CellRangeBounds {
  readonly rowStart: number;
  readonly rowEnd: number;
  readonly colStart: number;
  readonly colEnd: number;
}

export interface CellRangeSelection {
  readonly anchor: CellCoord;
  readonly focus: CellCoord;
}

export interface IdCellCoord {
  readonly rowId: string;
  readonly colId: string;
}

export interface IdCellRangeSelection {
  readonly anchor: IdCellCoord;
  readonly focus: IdCellCoord;
}

export type CellRangeDirection = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

/** Clamps a cell coordinate to a grid's row and column bounds, or returns null when the grid is empty. */
export function clampCellCoord(
  coord: CellCoord,
  rowCount: number,
  colCount: number,
): CellCoord | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  return {
    rowIndex: Math.max(0, Math.min(rowCount - 1, Math.trunc(coord.rowIndex))),
    colIndex: Math.max(0, Math.min(colCount - 1, Math.trunc(coord.colIndex))),
  };
}

/** Normalizes anchor and focus coordinates into an inclusive rectangular bounds object. */
export function normalizeCellRange(
  anchor: CellCoord,
  focus: CellCoord,
  rowCount?: number,
  colCount?: number,
): CellRangeBounds | null {
  const clampedAnchor =
    rowCount !== undefined && colCount !== undefined
      ? clampCellCoord(anchor, rowCount, colCount)
      : anchor;
  const clampedFocus =
    rowCount !== undefined && colCount !== undefined
      ? clampCellCoord(focus, rowCount, colCount)
      : focus;
  if (!clampedAnchor || !clampedFocus) return null;
  return {
    rowStart: Math.min(clampedAnchor.rowIndex, clampedFocus.rowIndex),
    rowEnd: Math.max(clampedAnchor.rowIndex, clampedFocus.rowIndex),
    colStart: Math.min(clampedAnchor.colIndex, clampedFocus.colIndex),
    colEnd: Math.max(clampedAnchor.colIndex, clampedFocus.colIndex),
  };
}

/** Checks whether a coordinate falls inside normalized rectangular bounds. */
export function isCellInRange(
  bounds: CellRangeBounds | null,
  rowIndex: number,
  colIndex: number,
): boolean {
  if (!bounds) return false;
  return (
    rowIndex >= bounds.rowStart &&
    rowIndex <= bounds.rowEnd &&
    colIndex >= bounds.colStart &&
    colIndex <= bounds.colEnd
  );
}

/** Counts total cells inside normalized rectangular bounds. */
export function cellRangeSize(bounds: CellRangeBounds | null): number {
  if (!bounds) return 0;
  return (bounds.rowEnd - bounds.rowStart + 1) * (bounds.colEnd - bounds.colStart + 1);
}

/** Steps one cell in an arrow direction, clamped to grid dimensions. */
export function stepCellCoord(
  coord: CellCoord,
  direction: CellRangeDirection,
  rowCount: number,
  colCount: number,
): CellCoord | null {
  const start = clampCellCoord(coord, rowCount, colCount);
  if (!start) return null;
  switch (direction) {
    case 'ArrowUp':
      return { rowIndex: Math.max(0, start.rowIndex - 1), colIndex: start.colIndex };
    case 'ArrowDown':
      return { rowIndex: Math.min(rowCount - 1, start.rowIndex + 1), colIndex: start.colIndex };
    case 'ArrowLeft':
      return { rowIndex: start.rowIndex, colIndex: Math.max(0, start.colIndex - 1) };
    case 'ArrowRight':
      return { rowIndex: start.rowIndex, colIndex: Math.min(colCount - 1, start.colIndex + 1) };
  }
}

/** Expands an active range (or starts from anchorFallback) in a Shift+Arrow direction. */
export function expandCellRange(
  current: CellRangeSelection | null,
  anchorFallback: CellCoord,
  direction: CellRangeDirection,
  rowCount: number,
  colCount: number,
): CellRangeSelection | null {
  const anchor = clampCellCoord(current?.anchor ?? anchorFallback, rowCount, colCount);
  if (!anchor) return null;
  const focusBase = clampCellCoord(current?.focus ?? anchor, rowCount, colCount) ?? anchor;
  const nextFocus = stepCellCoord(focusBase, direction, rowCount, colCount);
  if (!nextFocus) return null;
  return { anchor, focus: nextFocus };
}

/** Sets or updates the focus endpoint of a cell range for Shift+Click or pointer drag. */
export function setCellRangeFocus(
  current: CellRangeSelection | null,
  anchorFallback: CellCoord,
  focus: CellCoord,
  rowCount: number,
  colCount: number,
): CellRangeSelection | null {
  const anchor = clampCellCoord(current?.anchor ?? anchorFallback, rowCount, colCount);
  const clampedFocus = clampCellCoord(focus, rowCount, colCount);
  if (!anchor || !clampedFocus) return null;
  return { anchor, focus: clampedFocus };
}

/** Resolves an ID-based range selection against visible row and column ID lists. */
export function resolveIdCellRange(
  selection: IdCellRangeSelection | null,
  rowIds: readonly string[],
  colIds: readonly string[],
): {
  readonly anchor: CellCoord;
  readonly focus: CellCoord;
  readonly bounds: CellRangeBounds;
} | null {
  if (!selection) return null;
  const anchorRow = rowIds.indexOf(selection.anchor.rowId);
  const anchorCol = colIds.indexOf(selection.anchor.colId);
  const focusRow = rowIds.indexOf(selection.focus.rowId);
  const focusCol = colIds.indexOf(selection.focus.colId);
  if (anchorRow < 0 || anchorCol < 0 || focusRow < 0 || focusCol < 0) return null;
  const anchor: CellCoord = { rowIndex: anchorRow, colIndex: anchorCol };
  const focus: CellCoord = { rowIndex: focusRow, colIndex: focusCol };
  const bounds = normalizeCellRange(anchor, focus, rowIds.length, colIds.length);
  if (!bounds) return null;
  return { anchor, focus, bounds };
}

/** Returns true for cell property types that can be cleared via range Delete/Backspace. */
export function isEditableCellPropertyType(type: PropType | 'title' | 'row-title'): boolean {
  return (
    type !== 'title' &&
    type !== 'row-title' &&
    type !== 'formula' &&
    type !== 'createdTime' &&
    type !== 'updatedTime'
  );
}

/** Escapes a cell string for RFC-4180 TSV clipboard output when it contains tabs, newlines, or quotes. */
export function escapeTsvCell(value: string): string {
  if (value.includes('\t') || value.includes('\n') || value.includes('\r') || value.includes('"')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Serializes a rectangular cell range into TSV (\t between columns, \n between rows). */
export function serializeCellRangeTsv(
  bounds: CellRangeBounds,
  getCellText: (rowIndex: number, colIndex: number) => string,
): string {
  const lines: string[] = [];
  for (let r = bounds.rowStart; r <= bounds.rowEnd; r += 1) {
    const cells: string[] = [];
    for (let c = bounds.colStart; c <= bounds.colEnd; c += 1) {
      cells.push(escapeTsvCell(getCellText(r, c)));
    }
    lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}

/**
 * Copies plain TSV text to clipboardData (for native copy events), navigator.clipboard.writeText,
 * or a focus-preserving execCommand('copy') fallback for happy-dom / restricted WebViews.
 */
export async function copyPlainTextToClipboard(
  text: string,
  ownerDocument: Document,
  copyEvent?: ClipboardEvent,
): Promise<boolean> {
  if (copyEvent?.clipboardData) {
    copyEvent.preventDefault();
    copyEvent.clipboardData.setData('text/plain', text);
    return true;
  }

  const win = ownerDocument.defaultView;
  const clipboard = win?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback while preserving active focus.
    }
  }

  const previousFocus =
    win && ownerDocument.activeElement instanceof win.HTMLElement
      ? ownerDocument.activeElement
      : null;
  let copied = false;
  const textarea = ownerDocument.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  const host = ownerDocument.body ?? ownerDocument.documentElement;
  if (!host) return false;

  const onCopyFallback = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
    copied = true;
  };
  ownerDocument.addEventListener('copy', onCopyFallback, true);
  try {
    host.append(textarea);
    textarea.select();
    if (typeof ownerDocument.execCommand === 'function') {
      copied = ownerDocument.execCommand('copy') || copied;
    }
  } catch {
    copied = false;
  } finally {
    ownerDocument.removeEventListener('copy', onCopyFallback, true);
    textarea.remove();
    if (previousFocus && previousFocus.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // Ignore if previous focus target rejects focus options.
      }
    }
  }
  return copied;
}
