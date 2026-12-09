// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gridClipboardHtml, planGridClipboardPaste, serializeGridClipboard } from '../../core/gridClipboard';
import type { GridClipboardCell } from '../../core/gridClipboard';
import type { PropDef } from '../../core/model';

const desktopMocks = vi.hoisted(() => ({ copyRich: vi.fn() }));
vi.mock('../platform/desktop', () => ({ desktop: { copyRich: desktopMocks.copyRich } }));

import { readGridClipboardEvent, writeGridClipboard } from './gridClipboard';

let originalClipboard: PropertyDescriptor | undefined;
let writeText: ReturnType<typeof vi.fn>;

function clipboardEnvelope() {
  const rows: GridClipboardCell[][] = [[
    { type: 'number', value: 0, display: '0' },
    { type: 'checkbox', value: false, display: 'false' },
    { type: 'text', value: null, display: '' },
  ]];
  const serialized = serializeGridClipboard(rows);
  if (!serialized.ok) throw new Error(serialized.error);
  return serialized.envelope;
}

beforeEach(() => {
  desktopMocks.copyRich.mockReset();
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

describe('first-party grid clipboard bridge (#386 · Tauri)', () => {
  it('writes the matching TSV and typed HTML in one desktop bridge call', async () => {
    desktopMocks.copyRich.mockResolvedValue(true);
    const envelope = clipboardEnvelope();

    expect(await writeGridClipboard(envelope, document)).toBe(true);
    expect(desktopMocks.copyRich).toHaveBeenCalledTimes(1);
    expect(desktopMocks.copyRich).toHaveBeenCalledWith(envelope.text, expect.stringContaining('data-morrow-grid-clipboard='));
    expect(writeText).not.toHaveBeenCalled();
  });

  it('uses one synchronous native copy event for both formats when available', async () => {
    const envelope = clipboardEnvelope();
    const data = new Map<string, string>();
    const event = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: { setData: (format: string, text: string) => data.set(format, text) },
    });

    expect(await writeGridClipboard(envelope, document, event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(data.get('text/plain')).toBe(envelope.text);
    expect(data.get('text/html')).toContain('data-morrow-grid-clipboard=');
    expect(desktopMocks.copyRich).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('falls back to plain text only when the native rich format is unavailable', async () => {
    desktopMocks.copyRich.mockResolvedValue(false);
    const envelope = clipboardEnvelope();

    expect(await writeGridClipboard(envelope, document)).toBe(true);
    expect(desktopMocks.copyRich).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(envelope.text);
  });

  it('round trips a single empty plain-text fallback only when text/plain is explicitly present', async () => {
    const serialized = serializeGridClipboard([[{ type: 'number', value: null, display: '' }]]);
    if (!serialized.ok) throw new Error(serialized.error);
    const formats = new Map<string, string>();
    const copyData = {
      setData: (format: string, value: string) => {
        if (format === 'text/html') throw new Error('rich serialization is unavailable');
        formats.set(format, value);
      },
    };
    const copy = new Event('copy', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(copy, 'clipboardData', { value: copyData });

    expect(await writeGridClipboard(serialized.envelope, document, copy)).toBe(true);
    expect(copy.defaultPrevented).toBe(true);
    expect([...formats]).toEqual([['text/plain', '']]);

    const paste = new Event('paste') as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        get types() {
          return [...formats.keys()];
        },
        getData: (format: string) => formats.get(format) ?? '',
      },
    });
    const blank = readGridClipboardEvent(paste);
    expect(blank).toMatchObject({
      ok: true,
      value: { source: 'text', payload: { rowCount: 1, colCount: 1 } },
    });
    if (!blank.ok) throw new Error(blank.error);

    const plan = planGridClipboardPaste({
      payload: blank.value.payload,
      rowIds: ['row-1'],
      columns: [
        {
          id: 'score',
          type: 'number',
          property: { id: 'score', name: 'Score', type: 'number', options: [] } as PropDef,
          editable: true,
        },
      ],
      selection: { anchor: { rowId: 'row-1', colId: 'score' }, focus: { rowId: 'row-1', colId: 'score' } },
    });
    expect(plan).toMatchObject({
      ok: true,
      value: { updates: [{ rowId: 'row-1', propertyId: 'score', value: null }] },
    });

    const richHtml = gridClipboardHtml(serialized.envelope)!;
    const richPaste = new Event('paste') as ClipboardEvent;
    Object.defineProperty(richPaste, 'clipboardData', {
      value: {
        types: ['text/plain', 'text/html'],
        getData: (format: string) => (format === 'text/html' ? richHtml : ''),
      },
    });
    expect(readGridClipboardEvent(richPaste)).toMatchObject({
      ok: true,
      value: {
        source: 'morrow',
        payload: { rows: [[{ type: 'number', value: null, display: '' }]] },
      },
    });
  });

  it('refuses empty clipboard data without a declared text format or with invalid rich HTML', () => {
    const emptyData = { types: [], getData: () => '' };
    const noFormats = new Event('paste') as ClipboardEvent;
    Object.defineProperty(noFormats, 'clipboardData', { value: emptyData });
    expect(readGridClipboardEvent(noFormats).ok).toBe(false);

    const extraFormat = new Event('paste') as ClipboardEvent;
    Object.defineProperty(extraFormat, 'clipboardData', {
      value: { types: ['text/plain', 'image/png'], getData: () => '' },
    });
    expect(readGridClipboardEvent(extraFormat).ok).toBe(false);

    const invalidRichData = {
      types: ['text/plain', 'text/html'],
      getData: (format: string) =>
        format === 'text/html' ? '<table data-morrow-grid-clipboard="not-base64"></table>' : '',
    };
    const invalidRich = new Event('paste') as ClipboardEvent;
    Object.defineProperty(invalidRich, 'clipboardData', { value: invalidRichData });
    expect(readGridClipboardEvent(invalidRich).ok).toBe(false);
  });
});
