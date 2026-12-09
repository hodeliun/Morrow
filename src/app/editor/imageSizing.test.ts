// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  imagePercentForDrag,
  imagePercentForKeyboard,
  imagePercentForWidth,
  parseImageWidthPercent,
} from './imageSizing';
import { createExtensions } from './extensions';

vi.mock('./bases', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onPagesChange: () => () => {},
}));

const p = (text = '') => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const editors: { editor: Editor; container: HTMLDivElement }[] = [];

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
      renderEmbed: () => {},
    } as never),
    content: content as never,
  });
  editors.push({ editor, container });
  return editor;
}

afterEach(() => {
  for (const { editor, container } of editors.splice(0)) {
    editor.destroy();
    container.remove();
  }
});

describe('percentage image sizing', () => {
  it('keeps percentages in the inclusive 1–100 range', () => {
    expect(imagePercentForWidth(2, 200)).toBe(1);
    expect(imagePercentForWidth(200, 200)).toBe(100);
    expect(imagePercentForWidth(0, 200)).toBe(100);
    expect(parseImageWidthPercent('1%')).toBe(1);
    expect(parseImageWidthPercent('100%')).toBe(100);
    expect(parseImageWidthPercent('240px')).toBeNull();
  });

  it('resizes one percentage point with arrows and ten with Shift', () => {
    expect(imagePercentForKeyboard(50, 'ArrowRight', false)).toBe(51);
    expect(imagePercentForKeyboard(50, 'ArrowLeft', true)).toBe(40);
    expect(imagePercentForKeyboard(1, 'ArrowLeft', false)).toBe(1);
    expect(imagePercentForKeyboard(100, 'ArrowRight', false)).toBe(100);
    expect(imagePercentForKeyboard(50, 'Home', false)).toBe(1);
    expect(imagePercentForKeyboard(50, 'End', false)).toBe(100);
    expect(imagePercentForKeyboard(50, 'Tab', false)).toBeNull();
  });

  it('maps pointer motion to percentages while keeping centered and aligned anchors', () => {
    expect(imagePercentForDrag(50, 'right', 40, 200, true)).toBe(90);
    expect(imagePercentForDrag(50, 'left', -40, 200, true)).toBe(90);
    expect(imagePercentForDrag(50, 'right', 40, 200, false)).toBe(70);
    expect(imagePercentForDrag(99, 'right', 200, 200, false)).toBe(100);
    expect(imagePercentForDrag(2, 'left', 200, 200, false)).toBe(1);
  });

  it('exposes keyboard resize handles inside a column and keeps image metadata', () => {
    const editor = make({
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'image',
                  attrs: {
                    fileId: null,
                    src: 'https://example.test/synthetic.png',
                    alt: 'Synthetic caption',
                    align: 'right',
                    width: 100,
                  },
                },
                p('Caption below the image'),
              ],
            },
            { type: 'column', content: [p('Other column')] },
          ],
        },
      ],
    });
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    const image = figure.querySelector<HTMLImageElement>('img')!;
    const frame = figure.querySelector<HTMLElement>('.image-frame')!;
    Object.defineProperty(figure, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 200, 160) });
    Object.defineProperty(image, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 100, 80) });
    expect(figure.closest('.column')).not.toBeNull();
    expect(image.style.width).toBe('100px');
    expect(frame.style.width).toBe('');
    const handle = figure.querySelector<HTMLElement>('.image-resize.is-right')!;
    expect(handle.getAttribute('role')).toBe('slider');
    expect(handle.getAttribute('aria-valuemin')).toBe('1');
    expect(handle.getAttribute('aria-valuemax')).toBe('100');
    handle.focus();
    handle.dispatchEvent(new FocusEvent('focus'));
    expect(handle.getAttribute('aria-valuenow')).toBe('50');
    expect(image.style.width).toBe('100px');

    handle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    const imageNode = editor.state.doc.firstChild?.firstChild?.firstChild;
    expect(imageNode?.attrs).toMatchObject({
      alt: 'Synthetic caption',
      align: 'right',
      width: 102,
      widthPercent: 51,
    });
    expect(editor.view.dom.querySelector('.image-resize.is-right')).toBe(handle);
    expect(document.activeElement).toBe(handle);
    handle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    expect(editor.state.doc.firstChild?.firstChild?.firstChild?.attrs).toMatchObject({
      width: 104,
      widthPercent: 52,
    });
    expect(editor.state.doc.textContent).toContain('Caption below the image');
  });

  it('drags from 1% to 100% inside a column and round trips the percentage style', () => {
    const content = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'image',
                  attrs: {
                    fileId: null,
                    src: 'https://example.test/synthetic.png',
                    alt: 'Synthetic caption',
                    align: 'left',
                    width: 40,
                    widthPercent: 1,
                  },
                },
              ],
            },
            { type: 'column', content: [p('Other column')] },
          ],
        },
      ],
    };
    const editor = make(content);
    const figure = editor.view.dom.querySelector<HTMLElement>('.image-block')!;
    const image = figure.querySelector<HTMLImageElement>('img')!;
    Object.defineProperty(figure, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 200, 160) });
    Object.defineProperty(image, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 2, 2) });
    const handle = figure.querySelector<HTMLElement>('.image-resize.is-right')!;
    handle.dispatchEvent(new MouseEvent('pointerdown', { clientX: 0, bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 200, bubbles: true, cancelable: true }));
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 200, bubbles: true, cancelable: true }));

    const imageNode = editor.state.doc.firstChild?.firstChild?.firstChild;
    expect(imageNode?.attrs.widthPercent).toBe(100);
    expect(imageNode?.attrs.width).toBe(200);
    expect(editor.getHTML()).toMatch(/style="width: 100%;?"/);

    const restored = make(editor.getHTML());
    const restoredImage = restored.state.doc.firstChild?.firstChild?.firstChild;
    expect(restoredImage?.attrs).toMatchObject({ alt: 'Synthetic caption', width: 200, widthPercent: 100 });
  });
});
