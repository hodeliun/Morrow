export type CellEditStartKey =
  | { readonly kind: 'none' }
  | { readonly kind: 'composition' }
  | { readonly kind: 'text'; readonly text: string };

export interface CellStartKeyEvent {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly altGraph?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

export function isImeComposingEvent(
  event: {
    readonly key?: string;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  },
  localComposing = false,
): boolean {
  return (
    localComposing ||
    event.isComposing === true ||
    event.key === 'Dead' ||
    event.key === 'Process' ||
    event.keyCode === 229
  );
}

export function cellEditStartKey(event: CellStartKeyEvent): CellEditStartKey {
  if (isImeComposingEvent(event)) return { kind: 'composition' };

  const altGraph = event.altGraph === true;
  if (event.metaKey || (event.ctrlKey && !altGraph)) return { kind: 'none' };
  if (event.altKey && !altGraph) return { kind: 'none' };
  if (!event.key || /\p{C}/u.test(event.key)) return { kind: 'none' };
  if (
    /^(?:Arrow(?:Up|Down|Left|Right)|Enter|Tab|Escape|Backspace|Delete|F\d+|Home|End|PageUp|PageDown|Insert|ContextMenu|Shift|Control|Alt|Meta|CapsLock|NumLock|ScrollLock|Pause|PrintScreen|Unidentified)$/i.test(
      event.key,
    )
  )
    return { kind: 'none' };
  if (Array.from(event.key).length > 1 && /^[A-Za-z0-9]+$/.test(event.key)) return { kind: 'none' };

  return { kind: 'text', text: event.key };
}

export const CELL_EDIT_START_EVENT = 'morrow:cell-edit-start';

const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/;

export function numberEditStartKey(event: CellStartKeyEvent): CellEditStartKey {
  const start = cellEditStartKey(event);
  if (start.kind !== 'text') return start;
  return /^[0-9+\-.,]$/.test(start.text) ? start : { kind: 'none' };
}

export function parseDecimalNumberInput(
  rawValue: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false } {
  const trimmed = rawValue.trim();
  if (!trimmed || !DECIMAL_NUMBER_RE.test(trimmed)) return { ok: false };
  const value = Number(trimmed.replace(',', '.'));
  if (!Number.isFinite(value)) return { ok: false };
  return { ok: true, value: Object.is(value, -0) ? 0 : value };
}
