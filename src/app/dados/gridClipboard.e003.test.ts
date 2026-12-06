// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeGridClipboard } from '../../core/gridClipboard';
import type { GridClipboardCell } from '../../core/gridClipboard';

const desktopMocks = vi.hoisted(() => ({ copyRich: vi.fn() }));
vi.mock('../platform/desktop', () => ({ desktop: { copyRich: desktopMocks.copyRich } }));

import { writeGridClipboard } from './gridClipboard';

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
});
