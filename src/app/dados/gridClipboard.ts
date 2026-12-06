import { copyPlainTextToClipboard } from '../../core/cellRange';
import { gridClipboardHtml, parseGridClipboardData } from '../../core/gridClipboard';
import type { GridClipboardEnvelope, GridClipboardResult, ParsedGridClipboard } from '../../core/gridClipboard';
import { desktop } from '../platform/desktop';

export interface GridClipboardViewIdentity {
  readonly pageId: string;
  readonly viewId: string;
  readonly sourceDatabaseId: string;
  readonly revision: string;
}

export interface GridClipboardMountActions {
  applyCells(input: {
    readonly databaseId: string;
    readonly cells: readonly { readonly rowId: string; readonly propertyId: string; readonly value: unknown }[];
    readonly expectedRevision: string;
    readonly expectedView: GridClipboardViewIdentity | null;
  }):
    | { readonly ok: true; readonly updatedCount: number; readonly revision: string }
    | { readonly ok: false; readonly message: string };
}

/** Writes text/plain and typed HTML as one clipboard item on the native host. */
export async function writeGridClipboard(
  envelope: GridClipboardEnvelope,
  ownerDocument: Document,
  copyEvent?: ClipboardEvent,
): Promise<boolean> {
  const html = gridClipboardHtml(envelope);
  if (copyEvent?.clipboardData) {
    try {
      copyEvent.clipboardData.setData('text/plain', envelope.text);
      if (html) {
        try {
          copyEvent.clipboardData.setData('text/html', html);
        } catch {
          // The paired plain TSV remains usable when a WebView rejects rich clipboard data.
        }
      }
      copyEvent.preventDefault();
      return true;
    } catch {
      return false;
    }
  }

  if (desktop?.copyRich && html) {
    try {
      if (await desktop.copyRich(envelope.text, html)) return true;
    } catch {
      // Fall back to interoperable TSV below.
    }
  }
  return copyPlainTextToClipboard(envelope.text, ownerDocument);
}

/** Reads both representations from the same native paste event; it never consults a text-keyed cache. */
export function readGridClipboardEvent(event: ClipboardEvent): GridClipboardResult<ParsedGridClipboard> {
  const data = event.clipboardData;
  if (!data) return { ok: false, error: 'The clipboard did not provide a text snapshot.' };
  try {
    return parseGridClipboardData(data.getData('text/plain'), data.getData('text/html'));
  } catch {
    return { ok: false, error: 'The clipboard formats could not be read from one snapshot.' };
  }
}
