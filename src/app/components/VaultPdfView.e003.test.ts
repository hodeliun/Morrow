// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import type { PdfReaderHandle, PdfReaderMountOptions, PdfReaderState } from '../editor/PdfView';
import { t } from '../i18n';
import { PaneContext } from '../tabs';
import { setSession } from '../workspace';
import type { VaultPdfViewBridge } from './VaultPdfView';
import { VaultPdfView } from './VaultPdfView';

const pdfService = vi.hoisted(() => ({ mountPdfBytes: vi.fn() }));
vi.mock('../editor/PdfView', () => ({ mountPdfBytes: pdfService.mountPdfBytes }));

const PDF_FIXTURE =
  '%PDF-1.7\n% synthetic fixture only\n/Type /Annot /Subtype /Highlight /Contents (existing synthetic highlight)\n';
const NOTE_FIXTURE = '# Official PDF\n\n![[Media/Official.pdf]]\n';

function changeInput(input: HTMLInputElement, value: string): void {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setValue?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    async render(
      vault: VaultPdfViewBridge,
      path = 'Media/Official.pdf',
      vaultId = 'pdf-vault-a',
      pane = 'pane-two',
    ) {
      await act(async () => {
        root.render(
          createElement(
            PaneContext.Provider,
            { value: pane },
            createElement(VaultPdfView, { path, vaultId, vault }),
          ),
        );
        for (let index = 0; index < 10; index++) await Promise.resolve();
      });
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const mounts: Array<ReturnType<typeof mount>> = [];
let session: WorkspaceSession | null = null;
let nextId = 0;

beforeEach(async () => {
  window.localStorage.clear();
  pdfService.mountPdfBytes.mockReset();
  const opened = await WorkspaceSession.open(
    new VaultRepository(
      new MemoryVault({
        'Media/Official.pdf': PDF_FIXTURE,
        'Official PDF.md': NOTE_FIXTURE,
      }),
      () => 'pdf-test-' + ++nextId,
    ),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  session = opened.value;
  setSession(session);
});

afterEach(async () => {
  while (mounts.length > 0) mounts.pop()?.unmount();
  await session?.close();
  session = null;
  vi.restoreAllMocks();
});

function bridge(identity = 'pdf-vault-a'): VaultPdfViewBridge {
  return {
    identity: async () => ({ id: identity, name: 'Synthetic PDF vault' }),
    currentGeneration: () => 9,
    subscribeGeneration: () => () => {},
    readCatalogPdf: async (path, generation) => {
      const stored = await session?.getFile(path);
      return {
        generation,
        status: stored ? 'ready' : 'notFound',
        data: stored ? new Uint8Array(stored.data) : null,
      };
    },
  };
}

function reader(): PdfReaderHandle {
  return {
    setPage: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    fitWidth: vi.fn(),
    rotateClockwise: vi.fn(),
    search: vi.fn(),
    destroy: vi.fn(async () => {}),
  };
}

const READY_STATE: PdfReaderState = {
  pageNumber: 1,
  pageCount: 2,
  scale: 1,
  rotation: 0,
  matches: { current: 0, total: 0, state: null },
};

describe('vault PDF resource tab', () => {
  it('uses the generation-bound read-only source, preserves the official note and supports reader controls', async () => {
    const destroy = vi.fn(async () => {});
    const pageReader = reader();
    let openedBytes: Uint8Array | null = null;
    pdfService.mountPdfBytes.mockImplementation(
      (shell: HTMLElement, data: Uint8Array, options: PdfReaderMountOptions) => {
        openedBytes = new Uint8Array(data);
        shell.dataset.mount = 'read-only-resource';
        options.onStateChange?.(READY_STATE);
        return { ready: Promise.resolve(pageReader), destroy };
      },
    );
    const replaceFile = vi.spyOn(session!, 'replaceFile');
    const before = await session!.getFile('Media/Official.pdf');
    const noteBefore = await session!.getFile('Official PDF.md');
    const view = mount();
    mounts.push(view);
    await view.render(bridge());

    const region = view.container.querySelector<HTMLElement>('[data-testid="vault-pdf-view"]');
    const shell = view.container.querySelector<HTMLElement>('[data-testid="vault-pdf-shell"]');
    expect(region?.getAttribute('data-status')).toBe('ready');
    expect(region?.getAttribute('data-pane')).toBe('pane-two');
    expect(region?.tabIndex).toBe(0);
    expect(shell?.dataset.mount).toBe('read-only-resource');
    expect(openedBytes && new TextDecoder().decode(openedBytes)).toContain('/Subtype /Highlight');
    expect(view.container.querySelector('[data-testid="vault-pdf-page-number"]')).not.toBeNull();

    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>(`[aria-label="${t('editor.pdfReader.nextPage')}"]`)
        ?.click();
      view.container
        .querySelector<HTMLButtonElement>(`[aria-label="${t('editor.pdfReader.zoomIn')}"]`)
        ?.click();
      view.container
        .querySelector<HTMLButtonElement>(`[aria-label="${t('editor.pdfReader.fitWidth')}"]`)
        ?.click();
      view.container
        .querySelector<HTMLButtonElement>(`[aria-label="${t('editor.pdfReader.rotateClockwise')}"]`)
        ?.click();
      const search = view.container.querySelector<HTMLInputElement>('[data-testid="vault-pdf-search"]')!;
      changeInput(search, 'synthetic');
    });
    expect(pageReader.setPage).toHaveBeenCalledWith(2);
    expect(pageReader.zoomIn).toHaveBeenCalledOnce();
    expect(pageReader.fitWidth).toHaveBeenCalledOnce();
    expect(pageReader.rotateClockwise).toHaveBeenCalledOnce();
    expect(pageReader.search).toHaveBeenCalledWith('synthetic');

    await act(async () => {
      region?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.activeElement).toBe(region);

    view.unmount();
    expect(destroy).toHaveBeenCalledOnce();
    expect(replaceFile).not.toHaveBeenCalled();
    const after = await session!.getFile('Media/Official.pdf');
    const noteAfter = await session!.getFile('Official PDF.md');
    expect(Array.from(new Uint8Array(after!.data))).toEqual(Array.from(new Uint8Array(before!.data)));
    expect(new TextDecoder().decode(after!.data)).toContain('/Subtype /Highlight');
    expect(Array.from(new Uint8Array(noteAfter!.data))).toEqual(Array.from(new Uint8Array(noteBefore!.data)));
    expect(new TextDecoder().decode(noteAfter!.data)).toContain('![[Media/Official.pdf]]');
  });

  it('rejects a stale vault identity before reading a same-named PDF', async () => {
    const readCatalogPdf = vi.fn();
    const view = mount();
    mounts.push(view);
    await view.render({ ...bridge('different-vault'), readCatalogPdf });

    expect(view.container.querySelector('[data-testid="vault-pdf-view"]')?.getAttribute('data-status')).toBe(
      'stale',
    );
    expect(view.container.textContent).toContain(t('vaultCatalog.actionStale'));
    expect(readCatalogPdf).not.toHaveBeenCalled();
    expect(pdfService.mountPdfBytes).not.toHaveBeenCalled();
  });

  it('shows a missing synthetic PDF explicitly without mounting the reader', async () => {
    const view = mount();
    mounts.push(view);
    await view.render(
      {
        ...bridge(),
        readCatalogPdf: async (_path, generation) => ({ generation, status: 'notFound', data: null }),
      },
      'Media/Missing.pdf',
    );

    expect(view.container.querySelector('[data-testid="vault-pdf-view"]')?.getAttribute('data-status')).toBe(
      'notFound',
    );
    expect(view.container.textContent).toContain(t('vaultCatalog.fileMissing'));
    expect(pdfService.mountPdfBytes).not.toHaveBeenCalled();
  });

  it('asks for a password in an accessible dialog and focuses the password field', async () => {
    const submitPassword = vi.fn();
    let resolveReady!: (handle: PdfReaderHandle) => void;
    const ready = new Promise<PdfReaderHandle>((resolve) => (resolveReady = resolve));
    const destroy = vi.fn(async () => {});
    pdfService.mountPdfBytes.mockImplementation(
      (_shell: HTMLElement, _data: Uint8Array, options: PdfReaderMountOptions) => {
        const request = { incorrect: false, submit: submitPassword };
        options.onPasswordRequest?.(request);
        return { ready, destroy };
      },
    );
    const view = mount();
    mounts.push(view);
    await view.render(bridge());

    const dialog = view.container.querySelector('[data-testid="vault-pdf-password-dialog"]');
    const input = view.container.querySelector<HTMLInputElement>('[data-testid="vault-pdf-password-input"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(input);
    const unlock = dialog?.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      unlock?.focus();
      unlock?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(input);

    await act(async () => {
      changeInput(input!, 'synthetic-password');
      input!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(submitPassword).toHaveBeenCalledWith('synthetic-password');

    view.unmount();
    await act(async () => resolveReady(reader()));
    expect(destroy).toHaveBeenCalledOnce();
  });
});
