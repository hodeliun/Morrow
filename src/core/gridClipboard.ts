import {
  cellRangeSize,
  isEditableCellPropertyType,
  resolveIdCellRange,
  type IdCellRangeSelection,
} from './cellRange';
import { isValidCivilDate, isValidIsoDateTime, validateDurationValue } from './dateTimeDuration';
import { isRichTextPropType, validateRichCellMarkdown } from './richCell';
import { isValidLocaleTag, PROP_TYPES } from './model';
import type { PropDef, PropType, PropValue } from './model';
import { validateNumericConstraint } from './numberFormatting';
import { isVaultFilePropType, validateVaultFilePath } from './vaultFiles';

export const MAX_GRID_CLIPBOARD_CELLS = 1_000;
export const MAX_GRID_CLIPBOARD_CHARS = 1_000_000;
const MAX_GRID_CLIPBOARD_HTML_CHARS = 5_000_000;

export type GridClipboardValueType = PropType | 'title';

export interface GridClipboardCell {
  readonly type: GridClipboardValueType;
  /** The stored value, except choice values which are copied by their visible option names. */
  readonly value: PropValue;
  /** The exact text shown for this cell in the paired TSV. */
  readonly display: string;
}

export interface GridClipboardPayload {
  readonly version: 1;
  readonly kind: 'morrow-grid-range';
  readonly rowCount: number;
  readonly colCount: number;
  readonly rows: readonly (readonly GridClipboardCell[])[];
}

export interface GridClipboardEnvelope {
  readonly version: 1;
  readonly kind: 'morrow-grid-clipboard';
  readonly text: string;
  readonly payload: GridClipboardPayload;
}

export type GridClipboardResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export type GridClipboardSerialization =
  | {
      readonly ok: true;
      readonly text: string;
      readonly payload: GridClipboardPayload;
      readonly envelope: GridClipboardEnvelope;
      readonly cellCount: number;
    }
  | { readonly ok: false; readonly text: string; readonly error: string; readonly cellCount: number };

export interface ParsedGridClipboard {
  readonly payload: GridClipboardPayload;
  readonly source: 'morrow' | 'text';
}

export interface GridPasteColumn {
  readonly id: string;
  readonly type: GridClipboardValueType;
  readonly property?: PropDef;
  readonly editable: boolean;
}

export interface GridPasteUpdate {
  readonly rowId: string;
  readonly propertyId: string;
  readonly value: PropValue;
}

export interface GridPastePlan {
  readonly updates: readonly GridPasteUpdate[];
  readonly affectedCells: number;
}

/** Serializes one captured grid snapshot to interoperable TSV and typed metadata. */
export function serializeGridClipboard(
  rows: readonly (readonly GridClipboardCell[])[],
): GridClipboardSerialization {
  const displayRows = rows.map((row) => row.map((cell) => normalizeLineEndings(cell.display)));
  const text = serializeGridClipboardText(displayRows);
  const cellCount = rows.reduce((total, row) => total + row.length, 0);
  if (rows.length === 0 || rows[0]?.length === 0) {
    return { ok: false, text, error: 'The copied grid range is empty.', cellCount };
  }
  if (cellCount > MAX_GRID_CLIPBOARD_CELLS || text.length > MAX_GRID_CLIPBOARD_CHARS) {
    return { ok: false, text, error: 'Clipboard action exceeds the 1,000-cell or 1 MB safety limit.', cellCount };
  }
  const colCount = rows[0]!.length;
  if (rows.some((row) => row.length !== colCount)) {
    return { ok: false, text, error: 'The copied grid range is not rectangular.', cellCount };
  }

  const payload: GridClipboardPayload = {
    version: 1,
    kind: 'morrow-grid-range',
    rowCount: rows.length,
    colCount,
    rows: rows.map((row, rowIndex) =>
      row.map((cell, colIndex) => ({
        type: cell.type,
        value: cell.value,
        display: displayRows[rowIndex]![colIndex]!,
      })),
    ),
  };
  const checked = validateGridClipboardPayload(payload);
  if (!checked.ok) return { ok: false, text, error: checked.error, cellCount };
  const envelope: GridClipboardEnvelope = {
    version: 1,
    kind: 'morrow-grid-clipboard',
    text,
    payload: checked.value,
  };
  return { ok: true, text, payload: checked.value, envelope, cellCount };
}

/** Builds TSV with explicit quoted empty cells so a final blank row/cell survives clipboard normalization. */
export function serializeGridClipboardText(rows: readonly (readonly string[])[]): string {
  const onlyCell = rows.length === 1 && rows[0]?.length === 1 ? normalizeLineEndings(rows[0][0]!) : null;
  if (onlyCell === '') return '';
  return rows
    .map((row) => row.map((value) => escapeTsvCell(normalizeLineEndings(value))).join('\t'))
    .join('\n');
}

/** Creates inert HTML with the typed envelope attached to the same clipboard item as text/plain. */
export function gridClipboardHtml(envelope: GridClipboardEnvelope): string | null {
  const token = encodeClipboardEnvelope(envelope);
  if (!token) return null;
  const tableRows = envelope.payload.rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell.display)}</td>`).join('')}</tr>`)
    .join('');
  const html = `<table data-morrow-grid-clipboard="${token}"><tbody>${tableRows}</tbody></table>`;
  return html.length <= MAX_GRID_CLIPBOARD_HTML_CHARS ? html : null;
}

/** Reads a native paste snapshot. Typed metadata is accepted only from its paired HTML and exact TSV. */
export function parseGridClipboardData(text: string, html = ''): GridClipboardResult<ParsedGridClipboard> {
  if (text.length > MAX_GRID_CLIPBOARD_CHARS) {
    return { ok: false, error: 'Clipboard content exceeds the 1 MB safety limit.' };
  }
  const marker = readClipboardMarker(html);
  if (marker.kind === 'invalid') return { ok: false, error: marker.error };
  if (marker.kind === 'present') {
    const envelope = validateGridClipboardEnvelope(marker.value, text);
    if (!envelope.ok) return envelope;
    return { ok: true, value: { payload: envelope.value, source: 'morrow' } };
  }
  const matrix = parseTsvMatrix(text);
  if (!matrix.ok) return matrix;
  return {
    ok: true,
    value: {
      source: 'text',
      payload: {
        version: 1,
        kind: 'morrow-grid-range',
        rowCount: matrix.value.length,
        colCount: matrix.value[0]!.length,
        rows: matrix.value.map((row) => row.map((display) => ({ type: 'text', value: display, display }))),
      },
    },
  };
}

/** Plans a whole paste without producing partial writes or creating rows, properties, or options. */
export function planGridClipboardPaste(input: {
  readonly payload: GridClipboardPayload;
  readonly rowIds: readonly string[];
  readonly columns: readonly GridPasteColumn[];
  readonly selection: IdCellRangeSelection;
  readonly locale?: string;
}): GridClipboardResult<GridPastePlan> {
  const validated = validateGridClipboardPayload(input.payload);
  if (!validated.ok) return validated;
  const payload = validated.value;
  const { rowIds, columns, selection } = input;
  const colIds = columns.map((column) => column.id);
  const resolved = resolveIdCellRange(selection, rowIds, colIds);
  if (!resolved) return { ok: false, error: 'The selected grid cell is no longer visible.' };

  const oneCell = payload.rowCount === 1 && payload.colCount === 1;
  let targetRowIndexes: number[];
  let targetColIndexes: number[];
  if (oneCell && cellRangeSize(resolved.bounds) > 1) {
    targetRowIndexes = Array.from(
      { length: resolved.bounds.rowEnd - resolved.bounds.rowStart + 1 },
      (_, index) => resolved.bounds.rowStart + index,
    );
    targetColIndexes = Array.from(
      { length: resolved.bounds.colEnd - resolved.bounds.colStart + 1 },
      (_, index) => resolved.bounds.colStart + index,
    );
  } else {
    const startRow = rowIds.indexOf(selection.anchor.rowId);
    const startCol = colIds.indexOf(selection.anchor.colId);
    if (startRow < 0 || startCol < 0) return { ok: false, error: 'The focused grid cell is no longer visible.' };
    if (startRow + payload.rowCount > rowIds.length || startCol + payload.colCount > columns.length) {
      return { ok: false, error: 'Paste extends beyond visible rows or columns.' };
    }
    targetRowIndexes = Array.from({ length: payload.rowCount }, (_, index) => startRow + index);
    targetColIndexes = Array.from({ length: payload.colCount }, (_, index) => startCol + index);
  }

  const total = targetRowIndexes.length * targetColIndexes.length;
  if (total < 1 || total > MAX_GRID_CLIPBOARD_CELLS) {
    return { ok: false, error: 'Paste exceeds the 1,000-cell safety limit.' };
  }
  const updates: GridPasteUpdate[] = [];
  for (let rowOffset = 0; rowOffset < targetRowIndexes.length; rowOffset += 1) {
    const targetRowIndex = targetRowIndexes[rowOffset]!;
    const rowId = rowIds[targetRowIndex];
    if (!rowId) return { ok: false, error: 'A destination row is no longer visible.' };
    for (let colOffset = 0; colOffset < targetColIndexes.length; colOffset += 1) {
      const targetColIndex = targetColIndexes[colOffset]!;
      const column = columns[targetColIndex];
      if (!column) return { ok: false, error: 'A destination column is no longer visible.' };
      if (
        !column.editable ||
        column.type === 'title' ||
        column.type === 'relation' ||
        !isEditableCellPropertyType(column.type) ||
        column.property?.fillMode === 'calculated' ||
        (!column.property || column.property.id !== column.id || column.property.type !== column.type)
      ) {
        return {
          ok: false,
          error: `Destination row ${targetRowIndex + 1}, column "${column.property?.name ?? column.id}" is read-only.`,
        };
      }
      const sourceRow = payload.rows[oneCell && cellRangeSize(resolved.bounds) > 1 ? 0 : rowOffset];
      const sourceCell = sourceRow?.[oneCell && cellRangeSize(resolved.bounds) > 1 ? 0 : colOffset];
      if (!sourceCell) return { ok: false, error: `Clipboard cell ${rowOffset + 1}, ${colOffset + 1} is missing.` };
      const converted = coerceGridClipboardCell(sourceCell, column.type, column.property, input.locale ?? 'en');
      if (!converted.ok) {
        return {
          ok: false,
          error: `Cell ${rowOffset + 1}, column "${column.property?.name ?? column.id}": ${converted.error}`,
        };
      }
      updates.push({ rowId, propertyId: column.id, value: converted.value });
    }
  }
  return { ok: true, value: { updates, affectedCells: updates.length } };
}

export function validateGridClipboardPayload(value: unknown): GridClipboardResult<GridClipboardPayload> {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ['version', 'kind', 'rowCount', 'colCount', 'rows']) ||
    value.version !== 1 ||
    value.kind !== 'morrow-grid-range'
  ) {
    return { ok: false, error: 'Clipboard data is not a supported Morrow grid payload.' };
  }
  const rowCount = value.rowCount;
  const colCount = value.colCount;
  const rows = value.rows;
  if (
    !Number.isInteger(rowCount) ||
    (rowCount as number) < 1 ||
    !Number.isInteger(colCount) ||
    (colCount as number) < 1 ||
    !Array.isArray(rows) ||
    rows.length !== rowCount ||
    (rowCount as number) * (colCount as number) > MAX_GRID_CLIPBOARD_CELLS
  ) {
    return { ok: false, error: 'Clipboard action exceeds the 1,000-cell limit or has invalid dimensions.' };
  }

  const acceptedTypes = new Set<GridClipboardValueType>(['title', ...PROP_TYPES]);
  const normalizedRows: GridClipboardCell[][] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!Array.isArray(row) || row.length !== colCount) {
      return { ok: false, error: `Clipboard row ${rowIndex + 1} does not match its declared width.` };
    }
    const normalizedRow: GridClipboardCell[] = [];
    for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
      const cell = row[colIndex];
      if (
        !isPlainObject(cell) ||
        !hasOnlyKeys(cell, ['type', 'value', 'display']) ||
        typeof cell.type !== 'string' ||
        !acceptedTypes.has(cell.type as GridClipboardValueType) ||
        typeof cell.display !== 'string' ||
        cell.display.length > MAX_GRID_CLIPBOARD_CHARS ||
        !isClipboardPropValue(cell.value)
      ) {
        return { ok: false, error: `Clipboard cell ${rowIndex + 1}, ${colIndex + 1} is invalid.` };
      }
      const type = cell.type as GridClipboardValueType;
      if (!clipboardValueMatchesType(type, cell.value)) {
        return { ok: false, error: `Clipboard cell ${rowIndex + 1}, ${colIndex + 1} does not match its type.` };
      }
      normalizedRow.push({ type, value: cell.value, display: normalizeLineEndings(cell.display) });
    }
    normalizedRows.push(normalizedRow);
  }
  return {
    ok: true,
    value: {
      version: 1,
      kind: 'morrow-grid-range',
      rowCount: rowCount as number,
      colCount: colCount as number,
      rows: normalizedRows,
    },
  };
}

function validateGridClipboardEnvelope(value: unknown, text: string): GridClipboardResult<GridClipboardPayload> {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ['version', 'kind', 'text', 'payload']) ||
    value.version !== 1 ||
    value.kind !== 'morrow-grid-clipboard' ||
    typeof value.text !== 'string' ||
    value.text.length > MAX_GRID_CLIPBOARD_CHARS ||
    normalizeLineEndings(value.text) !== normalizeLineEndings(text)
  ) {
    return { ok: false, error: 'Morrow clipboard data no longer matches the system clipboard text.' };
  }
  const payload = validateGridClipboardPayload(value.payload);
  if (!payload.ok) return payload;
  const singleEmptyCell =
    text === '' && payload.value.rowCount === 1 && payload.value.colCount === 1 && payload.value.rows[0]?.[0]?.display === '';
  const textRows = singleEmptyCell
    ? ({ ok: true, value: [['']] } as const)
    : parseTsvMatrix(normalizeLineEndings(text));
  if (!textRows.ok) return textRows;
  if (textRows.value.length !== payload.value.rowCount || textRows.value[0]?.length !== payload.value.colCount) {
    return { ok: false, error: 'Morrow clipboard data no longer matches the system clipboard matrix.' };
  }
  for (let rowIndex = 0; rowIndex < payload.value.rowCount; rowIndex += 1) {
    for (let colIndex = 0; colIndex < payload.value.colCount; colIndex += 1) {
      if (payload.value.rows[rowIndex]![colIndex]!.display !== textRows.value[rowIndex]![colIndex]) {
        return { ok: false, error: 'Morrow clipboard data no longer matches the system clipboard cells.' };
      }
    }
  }
  return payload;
}

function parseTsvMatrix(text: string): GridClipboardResult<string[][]> {
  if (text.length > MAX_GRID_CLIPBOARD_CHARS) {
    return { ok: false, error: 'Clipboard content exceeds the 1 MB safety limit.' };
  }
  if (text.length === 0) return { ok: false, error: 'The clipboard has no text to paste.' };
  const normalized = normalizeLineEndings(text);
  const matrix: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let closedQuote = false;
  let endedWithRecordSeparator = false;
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (normalized[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        field += char;
      }
      endedWithRecordSeparator = false;
      continue;
    }
    if (closedQuote && char !== '\t' && char !== '\n') {
      return { ok: false, error: 'Clipboard TSV has characters after a quoted cell.' };
    }
    if (char === '"' && field.length === 0 && !closedQuote) {
      inQuotes = true;
      endedWithRecordSeparator = false;
    } else if (char === '\t') {
      row.push(field);
      if (row.length > MAX_GRID_CLIPBOARD_CELLS) return { ok: false, error: 'Clipboard action exceeds the 1,000-cell limit.' };
      field = '';
      closedQuote = false;
      endedWithRecordSeparator = false;
    } else if (char === '\n') {
      row.push(field);
      if (row.length > MAX_GRID_CLIPBOARD_CELLS || matrix.length >= MAX_GRID_CLIPBOARD_CELLS) {
        return { ok: false, error: 'Clipboard action exceeds the 1,000-cell limit.' };
      }
      matrix.push(row);
      row = [];
      field = '';
      closedQuote = false;
      endedWithRecordSeparator = true;
    } else {
      field += char;
      endedWithRecordSeparator = false;
    }
  }
  if (inQuotes) return { ok: false, error: 'Clipboard TSV has an unclosed quoted cell.' };
  if (!endedWithRecordSeparator || row.length > 0 || field.length > 0) {
    row.push(field);
    if (row.length > MAX_GRID_CLIPBOARD_CELLS || matrix.length >= MAX_GRID_CLIPBOARD_CELLS) {
      return { ok: false, error: 'Clipboard action exceeds the 1,000-cell limit.' };
    }
    matrix.push(row);
  }
  const colCount = matrix[0]?.length ?? 0;
  if (colCount < 1 || matrix.some((cells) => cells.length !== colCount)) {
    return { ok: false, error: 'Clipboard TSV rows must have the same number of cells.' };
  }
  if (matrix.length * colCount > MAX_GRID_CLIPBOARD_CELLS) {
    return { ok: false, error: 'Clipboard action exceeds the 1,000-cell limit.' };
  }
  return { ok: true, value: matrix };
}

function coerceGridClipboardCell(
  cell: GridClipboardCell,
  destType: PropType | 'title',
  destProp: PropDef | undefined,
  locale: string,
): GridClipboardResult<PropValue> {
  if (destType === 'title') return { ok: false, error: 'Row titles cannot be changed by grid paste.' };
  const blank = cell.value === null || (cell.type === 'text' && cell.display === '');
  if (blank) return { ok: true, value: null };

  let converted: PropValue;
  if (destType === 'number') {
    if (cell.type === 'number' && typeof cell.value === 'number') converted = cell.value;
    else if (cell.type === 'text' && typeof cell.value === 'string') {
      const parsed = parseLocalizedNumber(cell.value, locale, destProp);
      if (parsed === null) return { ok: false, error: 'The value is not an unambiguous finite number.' };
      converted = parsed;
    } else return { ok: false, error: 'The clipboard value is not a number.' };
    const invalid = destProp ? validateNumericConstraint(destProp, converted as number) : null;
    if (invalid) return { ok: false, error: invalid.message };
  } else if (destType === 'duration') {
    if (cell.type === 'duration' && typeof cell.value === 'number') converted = cell.value;
    else if (cell.type === 'text' && typeof cell.value === 'string') {
      const number = parseLocalizedNumber(cell.value, locale);
      if (number === null) return { ok: false, error: 'Duration text must be a number of seconds.' };
      converted = number;
    } else return { ok: false, error: 'The clipboard value is not a duration.' };
    const valid = validateDurationValue(converted as number, destProp);
    if (!valid.ok) return { ok: false, error: valid.message };
  } else if (destType === 'checkbox') {
    if (cell.type === 'checkbox' && typeof cell.value === 'boolean') converted = cell.value;
    else if (cell.type === 'text' && typeof cell.value === 'string') {
      const parsed = parseCheckboxText(cell.value);
      if (parsed === null) return { ok: false, error: 'Use true/false, yes/no, or 1/0 for a checkbox.' };
      converted = parsed;
    } else return { ok: false, error: 'The clipboard value is not a checkbox.' };
  } else if (destType === 'select') {
    const optionName =
      cell.type === 'select' && typeof cell.value === 'string'
        ? cell.value
        : cell.type === 'text' && typeof cell.value === 'string'
          ? cell.value
          : null;
    if (optionName === null || !destProp) return { ok: false, error: 'The value does not match a configured option.' };
    const option = matchOption(optionName, destProp);
    if (!option) return { ok: false, error: 'Choose one unambiguous configured option; options are never created by paste.' };
    converted = option.id;
  } else if (destType === 'multiSelect') {
    if (!destProp) return { ok: false, error: 'The target choice property is unavailable.' };
    let optionNames: string[];
    if (cell.type === 'multiSelect' && Array.isArray(cell.value)) optionNames = [...cell.value];
    else if (cell.type === 'select' && typeof cell.value === 'string') optionNames = [cell.value];
    else if (cell.type === 'text' && typeof cell.value === 'string') {
      const parsed = parseOptionNameList(cell.value, destProp);
      if (!parsed) return { ok: false, error: 'The choice list is missing or ambiguous.' };
      optionNames = parsed;
    } else return { ok: false, error: 'The clipboard value is not a compatible choice list.' };
    const ids: string[] = [];
    for (const name of optionNames) {
      const option = matchOption(name, destProp);
      if (!option || ids.includes(option.id)) {
        return { ok: false, error: 'Each pasted choice must match one unique configured option.' };
      }
      ids.push(option.id);
    }
    converted = ids.length ? ids : null;
  } else if (destType === 'date') {
    const date = matchingString(cell, 'date');
    if (date === null || !isValidCivilDate(date)) return { ok: false, error: 'Use a valid date in YYYY-MM-DD format.' };
    converted = date;
  } else if (destType === 'datetime') {
    const datetime = matchingString(cell, 'datetime');
    if (datetime === null || !isValidIsoDateTime(datetime)) return { ok: false, error: 'Use an ISO date/time with a timezone.' };
    converted = datetime;
  } else if (destType === 'relation') {
    if (cell.type !== 'relation' || (typeof cell.value !== 'string' && !Array.isArray(cell.value))) {
      return { ok: false, error: 'Relation paste requires typed row references from Morrow.' };
    }
    const values = Array.isArray(cell.value) ? cell.value : [cell.value];
    if (!values.every((value) => typeof value === 'string')) return { ok: false, error: 'The relation value is invalid.' };
    if (destProp?.relationLimit === 'single' && values.length > 1) return { ok: false, error: 'This relation accepts only one row.' };
    converted = values.length ? [...values] : null;
  } else if (isVaultFilePropType(destType)) {
    if (cell.type !== destType || typeof cell.value !== 'string') {
      return { ok: false, error: 'File and image paste requires a typed path from Morrow.' };
    }
    const checked = validateVaultFilePath(cell.value);
    if (!checked.ok || checked.value !== cell.value) return { ok: false, error: 'The file path is not valid in this vault.' };
    converted = cell.value;
  } else if (isRichTextPropType(destType)) {
    const value = cell.type === 'richText' && typeof cell.value === 'string' ? cell.value : cell.display;
    const checked = validateRichCellMarkdown(value);
    if (!checked.ok) return { ok: false, error: `Rich text paste rejected (${checked.reason}).` };
    converted = value;
  } else {
    const stringLike =
      destType === 'text' || destType === 'email' || destType === 'phone' || destType === 'url';
    if (!stringLike) return { ok: false, error: 'This property type cannot be pasted safely.' };
    const value = cell.type === destType && typeof cell.value === 'string' ? cell.value : cell.display;
    if (value.length > 10_000) return { ok: false, error: 'Text cells can contain at most 10,000 characters.' };
    converted = value === '' ? null : value;
  }
  return { ok: true, value: converted };
}

function matchingString(cell: GridClipboardCell, type: 'date' | 'datetime'): string | null {
  if ((cell.type === type || cell.type === 'text') && typeof cell.value === 'string') return cell.value;
  return null;
}

function parseCheckboxText(value: string): boolean | null {
  switch (value.trim().toLowerCase()) {
    case 'true':
    case 'yes':
    case '1':
      return true;
    case 'false':
    case 'no':
    case '0':
      return false;
    default:
      return null;
  }
}

function parseLocalizedNumber(value: string, locale: string, prop?: PropDef): number | null {
  let text = value.trim();
  if (!text) return null;
  let multiplier = 1;
  const effectiveLocale = prop?.locale || locale;
  if (!isValidLocaleTag(effectiveLocale)) return null;
  if (text.startsWith('(') && text.endsWith(')')) {
    text = `-${text.slice(1, -1).trim()}`;
  }
  if (prop?.display === 'percent' && /%\s*$/.test(text)) {
    text = text.replace(/%\s*$/, '').trim();
    multiplier = 0.01;
  }
  if (prop?.display === 'currency' || prop?.currency) {
    try {
      const currency = prop.currency?.trim().toUpperCase() || 'USD';
      const currencyParts = new Intl.NumberFormat(effectiveLocale, { style: 'currency', currency }).formatToParts(12_345.6);
      const symbolIndex = currencyParts.findIndex((part) => part.type === 'currency');
      const integerIndex = currencyParts.findIndex((part) => part.type === 'integer');
      const symbol = currencyParts[symbolIndex]?.value;
      if (!symbol || integerIndex < 0) return null;
      const markerIndex = text.indexOf(symbol);
      if (markerIndex >= 0) {
        if (text.indexOf(symbol, markerIndex + 1) >= 0) return null;
        const currencyIsPrefix = symbolIndex < integerIndex;
        if (currencyIsPrefix) {
          const sign = /^[+-]/.exec(text)?.[0] ?? '';
          if (markerIndex !== sign.length) return null;
          const numberText = text.slice(markerIndex + symbol.length).trimStart();
          if (/^[+-]/.test(numberText)) return null;
          text = `${sign}${numberText}`;
        } else {
          if (markerIndex + symbol.length !== text.length) return null;
          text = text.slice(0, markerIndex).trimEnd();
        }
      }
    } catch {
      return null;
    }
  }
  const numberParts = new Intl.NumberFormat(effectiveLocale).formatToParts(12_345.6);
  const group = numberParts.find((part) => part.type === 'group')?.value ?? ',';
  const decimal = numberParts.find((part) => part.type === 'decimal')?.value ?? '.';
  const exponent = /([eE][+-]?\d+)$/.exec(text)?.[1] ?? '';
  let mantissa = exponent ? text.slice(0, -exponent.length) : text;
  if (group && mantissa.includes(group)) {
    const decimalIndex = mantissa.indexOf(decimal);
    const integer = decimalIndex >= 0 ? mantissa.slice(0, decimalIndex) : mantissa;
    const fraction = decimalIndex >= 0 ? mantissa.slice(decimalIndex + decimal.length) : '';
    if (fraction.includes(group)) return null;
    const groups = integer.replace(/^[+-]/, '').split(group);
    if (groups.length < 2 || !/^\d{1,3}$/.test(groups[0]!) || groups.slice(1).some((part) => !/^\d{3}$/.test(part))) {
      return null;
    }
    mantissa = mantissa.replaceAll(group, '');
  }
  if (decimal !== '.' && mantissa.split(decimal).length > 2) return null;
  if (decimal !== '.') mantissa = mantissa.replace(decimal, '.');
  const normalized = `${mantissa}${exponent}`;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized) * multiplier;
  return Number.isFinite(parsed) ? parsed : null;
}

function matchOption(value: string, property: PropDef): { readonly id: string } | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const matches = property.options.filter((option) => option.name.trim().toLowerCase() === normalized);
  return matches.length === 1 ? { id: matches[0]!.id } : null;
}

/** Parses comma-separated option labels only when they have one unique interpretation. */
function parseOptionNameList(value: string, property: PropDef): string[] | null {
  const input = value.trim();
  if (!input) return [];
  const memo = new Map<number, string[][]>();
  const visit = (offset: number): string[][] => {
    if (offset === input.length) return [[]];
    const cached = memo.get(offset);
    if (cached) return cached;
    const solutions: string[][] = [];
    for (const option of property.options) {
      const name = option.name.trim();
      if (!name || input.slice(offset, offset + name.length).toLowerCase() !== name.toLowerCase()) continue;
      const end = offset + name.length;
      if (end === input.length) {
        solutions.push([name]);
      } else if (input.slice(end, end + 2) === ', ') {
        for (const rest of visit(end + 2)) {
          solutions.push([name, ...rest]);
          if (solutions.length > 1) break;
        }
      }
      if (solutions.length > 1) break;
    }
    memo.set(offset, solutions);
    return solutions;
  };
  const solutions = visit(0);
  return solutions.length === 1 ? solutions[0]! : null;
}

function readClipboardMarker(html: string):
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly error: string }
  | { readonly kind: 'present'; readonly value: unknown } {
  if (!html || !html.includes('data-morrow-grid-clipboard')) return { kind: 'absent' };
  if (html.length > MAX_GRID_CLIPBOARD_HTML_CHARS) {
    return { kind: 'invalid', error: 'Morrow clipboard HTML exceeds the safety limit.' };
  }
  if (typeof document === 'undefined') {
    return { kind: 'invalid', error: 'Morrow clipboard metadata cannot be read in this environment.' };
  }
  try {
    const inertTemplate = document.createElement('template');
    inertTemplate.innerHTML = html;
    const markers = inertTemplate.content.querySelectorAll('[data-morrow-grid-clipboard]');
    if (markers.length === 0) return { kind: 'absent' };
    if (markers.length !== 1) return { kind: 'invalid', error: 'Clipboard has more than one Morrow grid payload.' };
    const marker = markers[0]!;
    if (marker.tagName !== 'TABLE') {
      return { kind: 'invalid', error: 'Morrow clipboard metadata must be attached to a table.' };
    }
    const encoded = marker.getAttribute('data-morrow-grid-clipboard');
    if (!encoded || encoded.length > MAX_GRID_CLIPBOARD_HTML_CHARS) {
      return { kind: 'invalid', error: 'Morrow clipboard metadata is empty or too large.' };
    }
    const json = decodeClipboardEnvelope(encoded);
    if (json === null) return { kind: 'invalid', error: 'Morrow clipboard metadata is malformed.' };
    return { kind: 'present', value: JSON.parse(json) as unknown };
  } catch {
    return { kind: 'invalid', error: 'Morrow clipboard metadata is malformed.' };
  }
}

function encodeClipboardEnvelope(envelope: GridClipboardEnvelope): string | null {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(envelope));
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch {
    return null;
  }
}

function decodeClipboardEnvelope(token: string): string | null {
  try {
    const base64 = token.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function escapeTsvCell(value: string): string {
  if (value.length === 0 || value.includes('\t') || value.includes('\n') || value.includes('\r') || value.includes('"')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function clipboardValueMatchesType(type: GridClipboardValueType, value: PropValue): boolean {
  if (value === null) return true;
  if (type === 'title' || type === 'text' || type === 'richText' || type === 'email' || type === 'phone' || type === 'url' || type === 'date' || type === 'datetime' || type === 'select') {
    return typeof value === 'string';
  }
  if (type === 'number' || type === 'duration') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'checkbox') return typeof value === 'boolean';
  if (type === 'multiSelect' || type === 'relation') {
    return typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
  }
  if (type === 'file' || type === 'image') return typeof value === 'string';
  if (type === 'createdTime' || type === 'updatedTime') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'formula') return true;
  return false;
}

function isClipboardPropValue(value: unknown): value is PropValue {
  return (
    value === null ||
    (typeof value === 'string' && value.length <= 10_000) ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) && value.length <= 200 && value.every((item) => typeof item === 'string' && item.length <= 200))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
