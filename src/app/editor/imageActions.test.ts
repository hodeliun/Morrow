// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileMeta } from '../../core/model';
import { parseLegacyImageMarker } from '../../core/markdown/imageMarker';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { fileUrl, storeFiles } from '../platform/attachments';
import { getWorkspaceSessionGeneration, setSession } from '../workspace';
import { createExtensions } from './extensions';
import { canSerializeImageCaption } from './imageActionSafety';

vi.mock('../platform/attachments', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fileUrl: vi.fn(async (fileId: string) => `blob:${fileId}`),
  storeFiles: vi.fn(),
}));

vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onPagesChange: () => () => {},
}));

const editors: { editor: Editor; container: HTMLDivElement }[] = [];
const sessions: WorkspaceSession[] = [];
let sessionId = 0;

async function openTestSession(): Promise<{ session: WorkspaceSession; pageId: string }> {
  const vault = new MemoryVault({
    'Image note.md': '# Image note\n',
    'attachments/synthetic.png': 'Synthetic image bytes',
  });
  const opened = await WorkspaceSession.open(
    new VaultRepository(vault, () => `image-action-test-${++sessionId}`),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  const session = opened.value;
  sessions.push(session);
  const page = Object.values(session.getState().pages).find((candidate) => candidate.title === 'Image note');
  if (!page) throw new Error('Test page did not load');
  setSession(session);
  return { session, pageId: page.id };
}

function imageActionDetail(session: WorkspaceSession, pageId: string) {
  return { pageId, session, generation: getWorkspaceSessionGeneration(), isCurrent: () => true };
}

function make(content: unknown): Editor {
  const container = document.createElement('div');
  document.body.append(container);
  const editor = new Editor({
    element: container,
    extensions: createExtensions({
      onBlockMenu: () => {},
      resolvePage: () => null,
      openTag: () => {},
      createChild: () => null,
      openDate: () => {},
      pages: () => [],
      findPages: () => [],
      createPage: () => null,
    } as never),
    content: content as never,
  });
  editors.push({ editor, container });
  return editor;
}

afterEach(async () => {
  for (const { editor, container } of editors.splice(0)) {
    editor.destroy();
    container.remove();
  }
  for (const session of sessions.splice(0)) if (!session.isClosed) await session.close();
  vi.clearAllMocks();
});

describe('native image actions', () => {
  it('edits a caption separately from alt text and undoes the attribute change', async () => {
    const { session, pageId } = await openTestSession();
    expect(await session.hasVaultFile('attachments/synthetic.png')).toBe(true);
    expect(canSerializeImageCaption('Image note.md', 'attachments/synthetic.png', {
      align: 'right',
      alt: 'Accessible description',
      width: 160,
      widthPercent: 50,
      markerMetadata: null,
    }, 'Synthetic caption')).toBe(true);
    const editor = make({
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: {
            fileId: 'attachments/synthetic.png',
            src: null,
            alt: 'Accessible description',
            align: 'right',
            width: 160,
            widthPercent: 50,
          },
        },
      ],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    figure.dispatchEvent(
      new CustomEvent('morrow:image-caption', { detail: imageActionDetail(session, pageId) }),
    );
    await vi.waitFor(() =>
      expect(figure.querySelector<HTMLInputElement>('.image-caption-input')?.style.display).not.toBe('none'),
    );
    const input = figure.querySelector<HTMLInputElement>('.image-caption-input');
    expect(input).not.toBeNull();
    input!.value = 'Synthetic caption';
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

    expect(editor.state.doc.firstChild?.attrs).toMatchObject({
      alt: 'Accessible description',
      caption: 'Synthetic caption',
      align: 'right',
      width: 160,
      widthPercent: 50,
    });
    expect(figure.querySelector('.image-caption')?.textContent).toContain('Synthetic caption');
    expect(editor.getHTML()).toContain('data-caption="Synthetic caption"');
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.firstChild?.attrs.caption).toBe('');
  });

  it('does not open caption editing for a remote image', () => {
    const editor = make({
      type: 'doc',
      content: [{ type: 'image', attrs: { fileId: null, src: 'https://example.test/synthetic.png', alt: 'alt' } }],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    figure.dispatchEvent(new CustomEvent('morrow:image-caption'));
    expect(figure.querySelector<HTMLInputElement>('.image-caption-input')?.style.display).toBe('none');
    expect(editor.state.doc.firstChild?.attrs.caption).toBe('');
  });

  it('replaces a vault image without changing its other attributes and supports undo', async () => {
    const { session, pageId } = await openTestSession();
    const replacement = new File([new Uint8Array([40, 50, 60])], 'replacement.png', { type: 'image/png' });
    vi.mocked(fileUrl).mockImplementation(async (fileId) => `blob:${fileId}`);
    vi.mocked(storeFiles).mockResolvedValue([{ id: 'replacement-id' } as FileMeta]);
    const editor = make({
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: {
            fileId: 'original-id',
            src: null,
            alt: 'Accessible description',
            caption: 'Separate caption',
            align: 'right',
            width: 160,
            widthPercent: 50,
            markerMetadata: parseLegacyImageMarker(
              '<!-- morrow:image align="right" caption="Separate caption" crop="0.1,0.2,0.5,0.6" custom="opaque" -->',
            )!.markerMetadata,
          },
        },
      ],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    figure.dispatchEvent(
      new CustomEvent('morrow:image-replace', { detail: imageActionDetail(session, pageId) }),
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input?.accept).toBe('image/*');
    Object.defineProperty(input, 'files', { configurable: true, value: [replacement] });
    input!.dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(editor.state.doc.firstChild?.attrs.fileId).toBe('replacement-id'));
    expect(storeFiles).toHaveBeenCalledWith(
      [replacement],
      pageId,
      expect.objectContaining({ session, isCurrent: expect.any(Function) }),
    );
    expect(editor.state.doc.firstChild?.attrs).toMatchObject({
      src: null,
      alt: 'Accessible description',
      caption: 'Separate caption',
      align: 'right',
      width: 160,
      widthPercent: 50,
    });
    expect(editor.state.doc.firstChild?.attrs.markerMetadata.raw).not.toContain('crop=');

    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.firstChild?.attrs).toMatchObject({
      fileId: 'original-id',
      alt: 'Accessible description',
      caption: 'Separate caption',
      align: 'right',
      width: 160,
      widthPercent: 50,
    });
  });

  it('does not store a selected file after the picker is canceled', async () => {
    const { session, pageId } = await openTestSession();
    vi.mocked(storeFiles).mockClear();
    const editor = make({
      type: 'doc',
      content: [{ type: 'image', attrs: { fileId: 'original-id', src: null, alt: 'alt' } }],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    figure.dispatchEvent(
      new CustomEvent('morrow:image-replace', { detail: imageActionDetail(session, pageId) }),
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    input.dispatchEvent(new Event('cancel'));
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([new Uint8Array([1])], 'cancelled.png', { type: 'image/png' })],
    });
    input.dispatchEvent(new Event('change'));

    expect(storeFiles).not.toHaveBeenCalled();
    expect(editor.state.doc.firstChild?.attrs.fileId).toBe('original-id');
  });

  it('ignores a pending replacement after its image source changes', async () => {
    const { session, pageId } = await openTestSession();
    const pending: { finish?: (files: FileMeta[]) => void } = {};
    vi.mocked(storeFiles).mockImplementation(() => new Promise((resolve) => (pending.finish = resolve)));
    const replacement = new File([new Uint8Array([9])], 'replacement.png', { type: 'image/png' });
    const editor = make({
      type: 'doc',
      content: [{ type: 'image', attrs: { fileId: 'original-id', src: null, alt: 'alt' } }],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    figure.dispatchEvent(
      new CustomEvent('morrow:image-replace', { detail: imageActionDetail(session, pageId) }),
    );
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [replacement] });
    input.dispatchEvent(new Event('change'));
    expect(storeFiles).toHaveBeenCalledWith(
      [replacement],
      pageId,
      expect.objectContaining({ session, isCurrent: expect.any(Function) }),
    );

    const original = editor.state.doc.firstChild!;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(0, undefined, { ...original.attrs, fileId: 'newer-image-id' }),
    );
    pending.finish?.([{ id: 'stale-replacement-id' } as FileMeta]);
    await vi.waitFor(() => expect(editor.state.doc.firstChild?.attrs.fileId).toBe('newer-image-id'));
    await Promise.resolve();
    expect(editor.state.doc.firstChild?.attrs.fileId).toBe('newer-image-id');
  });
});
