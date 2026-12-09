// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Attachments from '../platform/attachments';
import { FileAttachment, Image } from './Media';

const mediaApi = vi.hoisted(() => ({ fileUrl: vi.fn(async () => 'morrow-file://localhost/vault/Media/Review.webm') }));
vi.mock('../platform/attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof Attachments>();
  return { ...actual, fileUrl: mediaApi.fileUrl };
});

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  mediaApi.fileUrl.mockReset();
  mediaApi.fileUrl.mockResolvedValue('morrow-file://localhost/vault/Media/Review.webm');
  vi.restoreAllMocks();
});

function mount(content: unknown): { editor: Editor; root: HTMLElement } {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const editor = new Editor({
    element: root,
    extensions: [StarterKit, Image, FileAttachment],
    content: content as never,
  });
  editors.push(editor);
  return { editor, root };
}

describe('local media embeds', () => {
  it('does not assign a vault attachment URL until the user starts playback', async () => {
    const { editor, root } = mount({
      type: 'doc',
      content: [{ type: 'fileAttachment', attrs: { fileId: 'Media/Review.webm', name: 'Review.webm', size: 12 } }],
    });
    const original = editor.getJSON();
    const button = root.querySelector<HTMLButtonElement>('.media-play');

    expect(button).not.toBeNull();
    expect(root.querySelector('video')).toBeNull();
    expect(mediaApi.fileUrl).not.toHaveBeenCalled();

    const play = vi.fn(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
    await button!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mediaApi.fileUrl).toHaveBeenCalledWith('Media/Review.webm');
    expect(root.querySelector<HTMLVideoElement>('video')?.getAttribute('src')).toBe(
      'morrow-file://localhost/vault/Media/Review.webm',
    );
    expect(play).toHaveBeenCalledOnce();
    expect(editor.getJSON()).toEqual(original);
  });

  it('keeps a local video embed inert while the note is opened for editing', async () => {
    const { editor, root } = mount({
      type: 'doc',
      content: [{ type: 'image', attrs: { src: 'file:///C:/Media/Review.webm', alt: '', fileId: null } }],
    });
    const original = editor.getJSON();

    expect(root.querySelector<HTMLVideoElement>('video')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('.media-play')?.textContent).toBeTruthy();
    expect(mediaApi.fileUrl).not.toHaveBeenCalled();
    expect(editor.getJSON()).toEqual(original);
  });

  it('does not create or play media when the URL resolves after the node view is destroyed', async () => {
    let resolveUrl!: (url: string) => void;
    mediaApi.fileUrl.mockReturnValue(new Promise<string>((resolve) => { resolveUrl = resolve; }));
    const { editor, root } = mount({
      type: 'doc',
      content: [{ type: 'fileAttachment', attrs: { fileId: 'Media/Review.webm', name: 'Review.webm' } }],
    });
    const button = root.querySelector<HTMLButtonElement>('.media-play');
    expect(button).not.toBeNull();
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();

    button!.click();
    expect(mediaApi.fileUrl).toHaveBeenCalledOnce();
    const index = editors.indexOf(editor);
    if (index >= 0) editors.splice(index, 1);
    editor.destroy();
    resolveUrl('morrow-file://localhost/vault/Media/Review.webm');
    for (let count = 0; count < 10; count++) await Promise.resolve();

    expect(root.querySelector('audio, video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
    root.remove();
  });
});
