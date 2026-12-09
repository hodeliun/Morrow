// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfReaderHandle } from './PdfView';

const pdfMocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  options: null as Record<string, unknown> | null,
  events: [] as Array<{ type: string; detail: Record<string, unknown> }>,
  viewerDocuments: [] as unknown[],
  findDocuments: [] as unknown[],
  pageCalls: [] as Array<number | string>,
  zoomInCalls: 0,
  zoomOutCalls: 0,
  links: [] as Array<{ externalLinkEnabled: boolean }>,
  firstPagePromise: null as Promise<unknown> | null,
  loading: null as {
    promise: Promise<unknown>;
    destroy: ReturnType<typeof vi.fn>;
    onPassword?: (submit: (password: string) => void, reason: number) => void;
  } | null,
}));

vi.mock('pdfjs-dist', () => ({
  AnnotationEditorType: { DISABLE: 3, NONE: 0 },
  AnnotationMode: { ENABLE: 1, ENABLE_FORMS: 2 },
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
  GlobalWorkerOptions: {},
  getDocument: pdfMocks.getDocument,
}));

vi.mock('pdfjs-dist/web/pdf_viewer.mjs', () => {
  class EventBus {
    listeners = new Map<string, Set<(detail: Record<string, unknown>) => void>>();
    on(type: string, listener: (detail: Record<string, unknown>) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }
    off(type: string, listener: (detail: Record<string, unknown>) => void) {
      this.listeners.get(type)?.delete(listener);
    }
    dispatch(type: string, detail: Record<string, unknown>) {
      pdfMocks.events.push({ type, detail });
      for (const listener of this.listeners.get(type) ?? []) listener(detail);
    }
  }
  class PDFLinkService {
    externalLinkEnabled = true;
    setViewer(_viewer: unknown) {}
    setDocument(_pdf: unknown, _baseUrl?: null) {}
    goToPage(page: number | string) {
      pdfMocks.pageCalls.push(page);
    }
  }
  class PDFFindController {
    constructor(_options: unknown) {}
    setDocument(pdf: unknown) {
      pdfMocks.findDocuments.push(pdf);
    }
  }
  class PDFViewer {
    get firstPagePromise() {
      return pdfMocks.firstPagePromise ?? Promise.resolve();
    }
    pagesCount = 2;
    currentPageNumber = 1;
    currentScale = 1;
    currentScaleValue = '';
    pagesRotation = 0;
    constructor(options: Record<string, unknown>) {
      pdfMocks.options = options;
    }
    setDocument(pdf: unknown) {
      pdfMocks.viewerDocuments.push(pdf);
    }
    increaseScale() {
      pdfMocks.zoomInCalls += 1;
    }
    decreaseScale() {
      pdfMocks.zoomOutCalls += 1;
    }
  }
  return {
    EventBus,
    PDFLinkService,
    PDFFindController,
    PDFViewer,
    FindState: { PENDING: 3, FOUND: 0, WRAPPED: 1, NOT_FOUND: 2 },
  };
});

import { mountPdfBytes } from './PdfView';

const originalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  pdfMocks.getDocument.mockReset();
  pdfMocks.options = null;
  pdfMocks.events = [];
  pdfMocks.viewerDocuments = [];
  pdfMocks.findDocuments = [];
  pdfMocks.pageCalls = [];
  pdfMocks.zoomInCalls = 0;
  pdfMocks.zoomOutCalls = 0;
  pdfMocks.links = [];
  pdfMocks.firstPagePromise = null;
  pdfMocks.loading = {
    promise: Promise.resolve({
      id: 'synthetic-pdf-proxy',
      getPage: vi.fn(async () => ({ pageNumber: 1 })),
    }),
    destroy: vi.fn(async () => {}),
  };
  pdfMocks.getDocument.mockReturnValue(pdfMocks.loading);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  if (originalResizeObserver) vi.stubGlobal('ResizeObserver', originalResizeObserver);
  else vi.unstubAllGlobals();
});

describe('dedicated read-only PDF reader service', () => {
  it('reports the PDF.js required-password and incorrect-password states to the dialog', async () => {
    let resolvePdf!: (value: unknown) => void;
    pdfMocks.loading = {
      promise: new Promise((resolve) => (resolvePdf = resolve)),
      destroy: vi.fn(async () => resolvePdf({ id: 'destroyed-pdf-proxy' })),
    };
    pdfMocks.getDocument.mockReturnValue(pdfMocks.loading);
    const onPasswordRequest = vi.fn();
    const shell = document.createElement('div');
    const mount = mountPdfBytes(shell, new Uint8Array([1, 2, 3]), { onPasswordRequest });
    const submit = vi.fn();

    pdfMocks.loading.onPassword!(submit, 1);
    pdfMocks.loading.onPassword!(submit, 2);
    expect(onPasswordRequest).toHaveBeenNthCalledWith(1, { incorrect: false, submit });
    expect(onPasswordRequest).toHaveBeenNthCalledWith(2, { incorrect: true, submit });

    await mount.destroy();
    await expect(mount.ready).rejects.toThrow('stale');
    expect(pdfMocks.loading.destroy).toHaveBeenCalledOnce();
  });

  it('does not attach the reader when the first page preflight fails', async () => {
    pdfMocks.loading = {
      promise: Promise.resolve({
        getPage: vi.fn(async () => Promise.reject(new Error('first page failed'))),
      }),
      destroy: vi.fn(async () => {}),
    };
    pdfMocks.getDocument.mockReturnValue(pdfMocks.loading);
    const shell = document.createElement('div');
    const mount = mountPdfBytes(shell, new Uint8Array([1, 2, 3]));

    await expect(mount.ready).rejects.toThrow('first page failed');
    expect(shell.querySelector('.pdf-frame')).toBeNull();
    await mount.destroy();
    expect(pdfMocks.loading.destroy).toHaveBeenCalledOnce();
    expect(shell.childElementCount).toBe(0);
  });

  it('cancels a pending document load without waiting for its promise to settle', async () => {
    pdfMocks.loading = {
      promise: new Promise(() => {}),
      destroy: vi.fn(async () => {}),
    };
    pdfMocks.getDocument.mockReturnValue(pdfMocks.loading);
    const shell = document.createElement('div');
    const mount = mountPdfBytes(shell, new Uint8Array([1, 2, 3]));

    await mount.destroy();
    await expect(mount.ready).rejects.toThrow('stale');
    expect(pdfMocks.loading.destroy).toHaveBeenCalledOnce();
    expect(shell.childElementCount).toBe(0);
  });

  it('keeps markup annotations renderable while disabling form interaction and external links', async () => {
    const shell = document.createElement('div');
    const bytes = new Uint8Array([1, 2, 3]);
    const states: Array<{ matches: { current: number; total: number; state: string | null } }> = [];
    const mount = mountPdfBytes(shell, bytes, { onStateChange: (state) => states.push(state) });
    bytes[0] = 9;
    const handle: PdfReaderHandle = await mount.ready;
    const options = pdfMocks.options!;
    const linkService = options.linkService as { externalLinkEnabled: boolean };

    expect(pdfMocks.getDocument).toHaveBeenCalledWith({
      data: new Uint8Array([1, 2, 3]),
      enableXfa: false,
      cMapUrl: expect.stringMatching(/pdfjs\/cmaps\/$/),
      cMapPacked: true,
      standardFontDataUrl: expect.stringMatching(/pdfjs\/standard_fonts\/$/),
      wasmUrl: expect.stringMatching(/pdfjs\/wasm\/$/),
    });
    expect(options.annotationMode).toBe(1);
    expect(options.annotationEditorMode).toBe(3);
    expect(options.enablePermissions).toBe(false);
    expect(linkService.externalLinkEnabled).toBe(false);
    expect(shell.querySelector('.pdf-frame')).not.toBeNull();
    expect(shell.querySelector('.pdf-frame')?.classList.contains('pdf-reader')).toBe(true);
    expect(pdfMocks.viewerDocuments).toContainEqual(expect.objectContaining({ id: 'synthetic-pdf-proxy' }));

    const eventBus = options.eventBus as {
      dispatch(type: string, detail: Record<string, unknown>): void;
    };
    eventBus.dispatch('updatefindmatchescount', {
      source: options.findController,
      matchesCount: { current: 2, total: 4 },
    });
    expect(states.at(-1)?.matches).toEqual({ current: 2, total: 4, state: null });
    eventBus.dispatch('updatefindcontrolstate', {
      source: options.findController,
      state: 0,
      matchesCount: { current: 3, total: 4 },
    });
    expect(states.at(-1)?.matches).toEqual({ current: 3, total: 4, state: 'found' });

    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';
    const selectedMatch = document.createElement('span');
    selectedMatch.className = 'highlight selected appended';
    selectedMatch.textContent = 'needle';
    textLayer.append(selectedMatch);
    shell.querySelector('.pdfViewer')!.append(textLayer);
    expect(shell.querySelector('.pdfViewer .textLayer .highlight')).toBe(selectedMatch);
    expect(selectedMatch.style.display).not.toBe('none');

    handle.setPage(2);
    handle.setPage(3);
    handle.zoomIn();
    handle.zoomOut();
    handle.fitWidth();
    handle.rotateClockwise();
    handle.search('needle');
    handle.search('needle', 'previous');
    expect(pdfMocks.pageCalls).toEqual([2]);
    expect(pdfMocks.zoomInCalls).toBe(1);
    expect(pdfMocks.zoomOutCalls).toBe(1);
    expect(
      pdfMocks.events.filter((event) => event.type === 'find').map(({ detail }) => detail),
    ).toMatchObject([
      { query: 'needle', findPrevious: false },
      { query: 'needle', findPrevious: true },
    ]);
    expect(pdfMocks.events.some((event) => event.type === 'find' && event.detail.type === '')).toBe(true);

    pdfMocks.firstPagePromise = new Promise(() => {});
    await mount.destroy();
    await mount.destroy();
    expect(pdfMocks.loading!.destroy).toHaveBeenCalledOnce();
    expect(shell.childElementCount).toBe(0);
    expect(pdfMocks.viewerDocuments.at(-1)).toBeNull();
  });
});
