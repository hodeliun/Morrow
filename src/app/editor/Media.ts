import { Extension, mergeAttributes, Node } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseNode, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { FileMeta, PageId } from '../../core/model';
import { mimeType } from '../../core/importer';
import { imageWidthPercent } from '../../core/imageSizing';
import { removeLegacyImageCrop } from '../../core/markdown/imageMarker';
import { isImagePath } from '../../core/vault/paths';
import { validateVaultFilePath } from '../../core/vaultFiles';
import type { WorkspaceSession } from '../../storage/session';
import { downloadFile, fileUrl, formatBytes, storeFiles } from '../platform/attachments';
import { desktop, nativeFileUrl, openExternal } from '../platform/desktop';
import { activeRoute } from '../router';
import { selectedBlocks } from './BlockSelect';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession } from '../workspace';
import { canSerializeImageCaption } from './imageActionSafety';
import { t } from '../i18n';
import { toast } from '../ui';
import type { PdfViewHandle } from './PdfView';
import {
  clampImagePercent,
  imagePercentForDrag,
  imagePercentForKeyboard,
  imagePercentForWidth,
  parseImageWidthPercent,
} from './imageSizing';

interface ImageActionTarget {
  pageId: PageId | null;
  session: WorkspaceSession;
  generation: number;
  isCurrent?: () => boolean;
}

function captureImageActionTarget(event: Event): ImageActionTarget | null {
  const detail = (event as CustomEvent<Partial<ImageActionTarget>>).detail;
  try {
    const session = detail?.session ?? getSession();
    const route = activeRoute();
    const pageId =
      typeof detail?.pageId === 'string' ? detail.pageId : route.name === 'page' ? route.id : null;
    const generation =
      typeof detail?.generation === 'number' ? detail.generation : getWorkspaceSessionGeneration();
    return { pageId, session, generation, ...(detail?.isCurrent ? { isCurrent: detail.isCurrent } : {}) };
  } catch {
    return null;
  }
}

function isCurrentImageActionTarget(
  target: ImageActionTarget | null,
): target is ImageActionTarget & { pageId: PageId } {
  if (
    !target?.pageId ||
    target.session.isClosed ||
    target.session.isMutationFenced ||
    !isCurrentWorkspaceSession(target.session, target.generation)
  )
    return false;
  try {
    return Boolean(target.session.pathOf(target.pageId) && (target.isCurrent?.() ?? true));
  } catch {
    return false;
  }
}

export const Image = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      fileId: { default: null, parseHTML: (element) => element.getAttribute('data-file-id') },
      // an image on the web or at a path morrow could not find, kept as written
      src: { default: null, parseHTML: (element) => element.getAttribute('data-src') },
      alt: { default: '', parseHTML: (element) => element.getAttribute('alt') ?? '' },
      caption: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-caption') ?? '',
        renderHTML: (attributes) => (attributes.caption ? { 'data-caption': attributes.caption } : {}),
      },
      markerMetadata: { default: null, rendered: false },
      // where a picture narrower than the page sits, null for the middle
      align: {
        default: null,
        parseHTML: (element) => {
          const value = element.getAttribute('data-align');
          return value === 'left' || value === 'right' ? value : null;
        },
        renderHTML: (attributes) => (attributes.align ? { 'data-align': attributes.align } : {}),
      },
      // the width the picture was dragged to, null to fit the page
      width: {
        default: null,
        parseHTML: (element) => Number(element.getAttribute('width')) || null,
        renderHTML: (attributes) => (attributes.width ? { width: String(attributes.width) } : {}),
      },
      // percentages are standard CSS, with the pixel width above retained as a fallback for older readers
      widthPercent: {
        default: null,
        parseHTML: (element) => parseImageWidthPercent(element.style.width),
        renderHTML: (attributes) => {
          const percent = imageWidthPercent(attributes.widthPercent);
          return percent === null ? {} : { style: `width: ${percent}%` };
        },
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'img[data-file-id]' },
      { tag: 'img[data-src]' },
      // a picture pasted from the web or another app, such as notion, saved into the vault once it lands
      {
        tag: 'img[src]',
        getAttrs: (element) => {
          const src = pastedSrc(element.getAttribute('src') ?? '');
          return PASTED_IMAGE.test(src) ? { src, alt: element.getAttribute('alt') ?? '' } : false;
        },
      },
    ];
  },

  // a picture from the web keeps its address when copied, so other apps can show it too. the vault's own
  // pictures are put in the copy by copyWithImages
  renderHTML({ node, HTMLAttributes }) {
    const src = typeof node.attrs.src === 'string' ? node.attrs.src : '';
    return [
      'img',
      mergeAttributes(HTMLAttributes, {
        'data-file-id': node.attrs.fileId,
        'data-src': node.attrs.src,
        ...(!node.attrs.fileId && /^https?:\/\//i.test(src) ? { src } : {}),
        alt: node.attrs.alt,
        'data-caption': node.attrs.caption || undefined,
      }),
    ];
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('figure');
      dom.className = 'image-block is-loading';
      dom.contentEditable = 'false';
      const img = document.createElement('img');
      img.alt = String(node.attrs.alt ?? '');
      img.draggable = false;
      const frame = document.createElement('span');
      frame.className = 'image-frame';
      frame.appendChild(img);
      dom.appendChild(frame);
      const captionEl = document.createElement('figcaption');
      captionEl.className = 'image-caption';
      const captionText = document.createElement('span');
      captionText.className = 'image-caption-text';
      const captionInput = document.createElement('input');
      captionInput.className = 'image-caption-input';
      captionInput.type = 'text';
      captionInput.placeholder = t('editor.imageCaption');
      captionInput.setAttribute('aria-label', t('editor.imageCaption'));
      captionInput.style.display = 'none';
      captionEl.append(captionText, captionInput);
      dom.appendChild(captionEl);
      let isDestroyed = false;
      let replacementRequest = 0;
      let replacementInput: HTMLInputElement | null = null;
      let captionActionIsCurrent: () => boolean = () => false;
      let captionPagePath = '';
      let captionImagePath = '';
      const width = typeof node.attrs.width === 'number' ? node.attrs.width : null;
      const widthPercent = imageWidthPercent(node.attrs.widthPercent);
      if (widthPercent !== null) {
        frame.style.width = `${widthPercent}%`;
        img.style.width = '100%';
      } else if (width) img.style.width = `${width}px`;
      let align = node.attrs.align === 'left' || node.attrs.align === 'right' ? node.attrs.align : null;
      if (align) dom.classList.add(`is-align-${align}`);
      const resizeHandles: HTMLSpanElement[] = [];
      const imagePercent = () => {
        const pos = getPos();
        const live = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null;
        const stored = live?.type.name === 'image' ? imageWidthPercent(live.attrs.widthPercent) : null;
        if (stored !== null) return stored;
        const availableWidth = dom.getBoundingClientRect().width;
        const pixelWidth =
          live?.type.name === 'image' && typeof live.attrs.width === 'number' ? live.attrs.width : null;
        return imagePercentForWidth(pixelWidth ?? img.getBoundingClientRect().width, availableWidth);
      };
      const showValue = (value: number) => {
        const percent = clampImagePercent(value);
        for (const handle of resizeHandles) {
          handle.setAttribute('aria-valuenow', String(percent));
          handle.setAttribute('aria-valuetext', t('editor.imageWidthValueText', { value: percent }));
        }
      };
      const showPercent = (value: number) => {
        const percent = clampImagePercent(value);
        frame.style.width = `${percent}%`;
        img.style.width = '100%';
        showValue(percent);
      };
      const savePercent = (value: number) => {
        const pos = getPos();
        if (typeof pos !== 'number') return;
        const live = editor.state.doc.nodeAt(pos);
        if (live?.type.name !== 'image') return;
        const percent = clampImagePercent(value);
        const availableWidth = dom.getBoundingClientRect().width;
        const width =
          availableWidth > 0
            ? Math.min(4000, Math.max(40, Math.round((availableWidth * percent) / 100)))
            : live.attrs.width;
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...live.attrs, width, widthPercent: percent }),
        );
      };
      const liveImage = () => {
        const pos = getPos();
        const live = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null;
        return typeof pos === 'number' && live?.type.name === 'image' ? { pos, live } : null;
      };
      const renderCaption = (value: unknown) => {
        const caption = typeof value === 'string' ? value.trim() : '';
        captionText.textContent = caption;
        captionText.style.display = captionInput.style.display === 'none' ? '' : 'none';
        captionEl.style.display = caption || captionInput.style.display !== 'none' ? '' : 'none';
        if (captionInput.style.display === 'none') captionInput.value = caption;
      };
      const commitCaption = () => {
        const caption = captionInput.value.trim();
        const current = liveImage();
        if (
          !current ||
          !editor.isEditable ||
          !captionActionIsCurrent() ||
          !canSerializeImageCaption(
            captionPagePath,
            captionImagePath,
            current.live.attrs as Record<string, unknown>,
            caption,
          )
        ) {
          if (current) captionInput.value = String(current.live.attrs.caption ?? '');
          captionInput.style.display = 'none';
          renderCaption(captionInput.value);
          return;
        }
        captionInput.style.display = 'none';
        renderCaption(caption);
        if (current.live.attrs.caption === caption) return;
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(current.pos, undefined, { ...current.live.attrs, caption }),
        );
      };
      let ignoreCaptionBlur = false;
      const hideCaptionEditor = (cancel: boolean) => {
        if (cancel) {
          const current = liveImage();
          captionInput.value =
            typeof current?.live.attrs.caption === 'string' ? current.live.attrs.caption : '';
        }
        captionInput.style.display = 'none';
        renderCaption(captionInput.value);
        ignoreCaptionBlur = true;
        captionInput.blur();
      };
      const showCaptionEditor = async (target: ImageActionTarget | null) => {
        const initial = liveImage();
        if (!initial || !editor.isEditable || !isCurrentImageActionTarget(target)) return;
        const rawFileId = initial.live.attrs.fileId;
        if (typeof rawFileId !== 'string') return;
        const imagePath = validateVaultFilePath(target.session.currentFileId(rawFileId));
        const pagePath = target.session.pathOf(target.pageId);
        if (!imagePath.ok || !isImagePath(imagePath.value) || !pagePath || !pagePath.toLowerCase().endsWith('.md'))
          return;
        const isCurrent = () => {
          const current = liveImage();
          return (
            !isDestroyed &&
            !editor.isDestroyed &&
            editor.isEditable &&
            isCurrentImageActionTarget(target) &&
            current !== null &&
            current.live.attrs.fileId === rawFileId &&
            current.live.attrs.src === initial.live.attrs.src
          );
        };
        const exists = await target.session.hasVaultFile(imagePath.value).catch(() => false);
        if (!exists || !isCurrent()) return;
        if (
          !canSerializeImageCaption(
            pagePath,
            imagePath.value,
            initial.live.attrs as Record<string, unknown>,
          )
        )
          return;
        captionActionIsCurrent = isCurrent;
        captionPagePath = pagePath;
        captionImagePath = imagePath.value;
        const current = liveImage();
        if (!current) return;
        captionInput.value =
          typeof current.live.attrs.caption === 'string' ? current.live.attrs.caption : '';
        captionInput.style.display = '';
        renderCaption(captionInput.value);
        captionInput.focus();
        captionInput.select();
      };
      const onCaptionRequested = (event: Event) => {
        if (typeof liveImage()?.live.attrs.fileId !== 'string') return;
        void showCaptionEditor(captureImageActionTarget(event));
      };
      const isCurrentReplacement = (
        request: number,
        fileId: unknown,
        src: unknown,
        target: ImageActionTarget | null,
      ) => {
        if (
          isDestroyed ||
          editor.isDestroyed ||
          !editor.isEditable ||
          request !== replacementRequest ||
          !isCurrentImageActionTarget(target)
        )
          return false;
        const current = liveImage();
        return current !== null && current.live.attrs.fileId === fileId && current.live.attrs.src === src;
      };
      const triggerReplace = (target: ImageActionTarget | null) => {
        if (!isCurrentImageActionTarget(target)) return;
        const initial = liveImage();
        if (!initial || !editor.isEditable) return;
        replacementInput?.remove();
        const request = ++replacementRequest;
        const fileId = initial.live.attrs.fileId;
        const src = initial.live.attrs.src;
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.style.display = 'none';
        replacementInput = input;
        const removeInput = () => {
          input.removeEventListener('cancel', cancel);
          input.remove();
          if (replacementInput === input) replacementInput = null;
        };
        const cancel = () => {
          if (request === replacementRequest) replacementRequest += 1;
          removeInput();
        };
        input.addEventListener('cancel', cancel, { once: true });
        input.addEventListener('change', () => {
          const file = input.files?.[0] ?? null;
          removeInput();
          if (!file) {
            if (request === replacementRequest) replacementRequest += 1;
            return;
          }
          if (!isCurrentReplacement(request, fileId, src, target)) return;
          if (!file.type.startsWith('image/')) {
            toast(t('editor.imagesOnly'), { tone: 'error' });
            if (request === replacementRequest) replacementRequest += 1;
            return;
          }
          void storeFiles([file], target.pageId, {
            session: target.session,
            isCurrent: () => isCurrentReplacement(request, fileId, src, target),
          })
            .then(([meta]) => {
              if (!meta) throw new Error('missing');
              if (!isCurrentReplacement(request, fileId, src, target)) return;
              const current = liveImage();
              if (!current) return;
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(current.pos, undefined, {
                  ...current.live.attrs,
                  fileId: meta.id,
                  src: null,
                  markerMetadata: removeLegacyImageCrop(current.live.attrs.markerMetadata),
                }),
              );
            })
            .catch(() => {
              if (isCurrentReplacement(request, fileId, src, target))
                toast(t('editor.replaceImageFailed'), { tone: 'error' });
            })
            .finally(() => {
              if (request === replacementRequest) replacementRequest += 1;
            });
        });
        document.body.append(input);
        input.click();
      };
      const onReplaceRequested = (event: Event) => triggerReplace(captureImageActionTarget(event));
      captionInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          commitCaption();
          hideCaptionEditor(false);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          hideCaptionEditor(true);
        }
      });
      captionInput.addEventListener('blur', () => {
        if (ignoreCaptionBlur) {
          ignoreCaptionBlur = false;
          return;
        }
        commitCaption();
      });
      dom.addEventListener('morrow:image-caption', onCaptionRequested);
      dom.addEventListener('morrow:image-replace', onReplaceRequested);
      const stopCaptionInput = (event: Event) => event.target === captionInput;
      const destroy = () => {
        isDestroyed = true;
        replacementRequest += 1;
        replacementInput?.remove();
        replacementInput = null;
        dom.removeEventListener('morrow:image-caption', onCaptionRequested);
        dom.removeEventListener('morrow:image-replace', onReplaceRequested);
      };
      renderCaption(node.attrs.caption);
      // the picture's sides drag to make it smaller or larger. a centred one grows both ways, one set to a
      // side grows from that side
      if (editor.isEditable)
        for (const side of ['left', 'right'] as const) {
          const handle = document.createElement('span');
          handle.className = `image-resize is-${side}`;
          handle.tabIndex = 0;
          handle.setAttribute('role', 'slider');
          handle.setAttribute('aria-label', t('editor.imageWidth'));
          handle.setAttribute('aria-orientation', 'horizontal');
          handle.setAttribute('aria-valuemin', '1');
          handle.setAttribute('aria-valuemax', '100');
          handle.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowDown ArrowRight ArrowUp Home End');
          resizeHandles.push(handle);
          showValue(imagePercent());
          handle.addEventListener('focus', () => showValue(imagePercent()));
          handle.addEventListener('keydown', (event) => {
            const next = imagePercentForKeyboard(imagePercent(), event.key, event.shiftKey);
            if (next === null) return;
            event.preventDefault();
            event.stopPropagation();
            showPercent(next);
            savePercent(next);
          });
          handle.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
            showPercent(imagePercent());
            const startX = event.clientX;
            const most = dom.getBoundingClientRect().width;
            const start = imagePercent();
            let next = start;
            const onMove = (move: PointerEvent) => {
              next = imagePercentForDrag(start, side, move.clientX - startX, most, !align);
              showPercent(next);
            };
            const onUp = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onCancel);
              if (next !== start) savePercent(next);
            };
            const onCancel = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onCancel);
              const pos = getPos();
              const live = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null;
              const percent = live?.type.name === 'image' ? imageWidthPercent(live.attrs.widthPercent) : null;
              const pixelWidth = live?.type.name === 'image' ? live.attrs.width : null;
              if (percent !== null) showPercent(percent);
              else {
                frame.style.width = '';
                img.style.width = typeof pixelWidth === 'number' ? `${pixelWidth}px` : '';
                showValue(imagePercent());
              }
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onCancel);
          });
          frame.appendChild(handle);
        }
      const update = (nextNode: ProseNode) => {
        if (
          nextNode.type.name !== 'image' ||
          nextNode.attrs.fileId !== node.attrs.fileId ||
          nextNode.attrs.src !== node.attrs.src
        )
          return false;
        img.alt = String(nextNode.attrs.alt ?? '');
        dom.classList.remove('is-align-left', 'is-align-right');
        align =
          nextNode.attrs.align === 'left' || nextNode.attrs.align === 'right' ? nextNode.attrs.align : null;
        if (align) dom.classList.add(`is-align-${align}`);
        renderCaption(nextNode.attrs.caption);
        const percent = imageWidthPercent(nextNode.attrs.widthPercent);
        if (percent !== null) {
          frame.style.width = `${percent}%`;
          img.style.width = '100%';
          showValue(percent);
        } else {
          frame.style.width = '';
          img.style.width = typeof nextNode.attrs.width === 'number' ? `${nextNode.attrs.width}px` : '';
          showValue(imagePercent());
        }
        return true;
      };
      const src = typeof node.attrs.src === 'string' ? node.attrs.src : null;
      const video = src && !node.attrs.fileId ? youtubeId(src) : null;
      if (video) return { dom: youtubeEmbed(dom, video), stopEvent: () => true, ignoreMutation: () => true };
      const post = src && !node.attrs.fileId ? postId(src) : null;
      if (post) return { dom: postEmbed(dom, src!, post), stopEvent: () => true, ignoreMutation: () => true };
      const local = src && !node.attrs.fileId ? localMediaUrl(src) : null;
      if (local) {
        dom.classList.remove('is-loading');
        const kind = mediaKind(src!);
        if (kind === 'audio' || kind === 'video') {
          let player: HTMLMediaElement | null = null;
          const shell = document.createElement('div');
          shell.className = `media-block media-${kind}`;
          shell.contentEditable = 'false';
          const control = lazyMediaPlayButton(kind, async () => local, (created) => {
            player = created;
            const onError = () => shell.classList.add('is-missing');
            created.addEventListener('error', onError);
            return () => created.removeEventListener('error', onError);
          });
          shell.append(control.button);
          frame.replaceWith(shell);
          return {
            dom,
            stopEvent: (event) => event.target === player || event.target === control.button,
            ignoreMutation: () => true,
            destroy: () => {
              control.destroy();
              destroy();
            },
          };
        }
        img.src = local;
        img.addEventListener('error', () => {
          dom.classList.add('is-missing');
          dom.textContent = t('editor.imageNotFound', { src: src! });
        });
        return { dom, update, stopEvent: stopCaptionInput, destroy };
      }
      if (!node.attrs.fileId && src) {
        // pictures from the web are only fetched when asked, opening a page never contacts anyone
        dom.classList.remove('is-loading');
        const remote = /^https:\/\//i.test(src);
        const box = document.createElement('div');
        box.className = 'image-remote';
        const label = document.createElement('span');
        label.textContent = remote
          ? t('editor.imageFrom', { host: safeHost(src) })
          : t('editor.imageNotFound', { src });
        box.append(label);
        if (remote) {
          const load = document.createElement('button');
          load.type = 'button';
          load.className = 'button small';
          load.textContent = t('editor.loadImage');
          load.addEventListener('click', (event) => {
            event.preventDefault();
            img.src = src;
            box.remove();
          });
          box.append(load);
        }
        dom.prepend(box);
        return { dom, update, stopEvent: stopCaptionInput, destroy };
      }
      img.addEventListener('error', () => {
        dom.classList.add('is-missing');
        dom.textContent = t('editor.imageMissing');
      });
      void fileUrl(String(node.attrs.fileId ?? '')).then((url) => {
        dom.classList.remove('is-loading');
        if (url) img.src = url;
        else {
          dom.classList.add('is-missing');
          dom.textContent = t('editor.imageMissing');
        }
      });
      return { dom, update, stopEvent: stopCaptionInput, destroy };
    };
  },
});

export const FileAttachment = Node.create({
  name: 'fileAttachment',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      fileId: { default: null, parseHTML: (element) => element.getAttribute('data-file-id') },
      name: { default: 'file', parseHTML: (element) => element.textContent ?? 'file' },
      size: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-file-attachment]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-file-attachment': '', 'data-file-id': node.attrs.fileId }),
      String(node.attrs.name ?? 'file'),
    ];
  },

  addNodeView() {
    return ({ node, editor }) => {
      const dom = document.createElement('div');
      dom.className = 'file-block';
      dom.contentEditable = 'false';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = String(node.attrs.name ?? 'file');
      const meta = document.createElement('span');
      meta.className = 'file-meta';
      meta.textContent = typeof node.attrs.size === 'number' ? formatBytes(node.attrs.size) : '';
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'file-save';
      save.textContent = t('editor.saveACopy');
      save.addEventListener('click', (event) => {
        event.preventDefault();
        void downloadFile(String(node.attrs.fileId ?? ''));
      });
      dom.append(name, meta, save);
      // sound, video and pdfs play right on the page
      const kind = mediaKind(String(node.attrs.name ?? ''));
      if (!kind) return { dom };
      if (kind === 'pdf') return pdfView(dom, String(node.attrs.fileId ?? ''), editor.isEditable);
      const shell = document.createElement('div');
      shell.className = `media-block media-${kind}`;
      shell.contentEditable = 'false';
      let player: HTMLMediaElement | null = null;
      const control = lazyMediaPlayButton(kind, () => fileUrl(String(node.attrs.fileId ?? '')), (created) => {
        player = created;
        const onError = () => shell.classList.add('is-missing');
        created.addEventListener('error', onError);
        return () => created.removeEventListener('error', onError);
      });
      dom.classList.add('is-compact');
      shell.append(control.button, dom);
      return {
        dom: shell,
        stopEvent: (event) => event.target === player || event.target === control.button,
        ignoreMutation: () => true,
        destroy: () => control.destroy(),
      };
    };
  },
});

// a pdf shown by morrow, where its text can be highlighted. the viewer loads with pdf.js the first time a page
// shows a pdf, and anything it still has to save is saved when the block goes away
function pdfView(dom: HTMLElement, fileId: string, editable: boolean) {
  const shell = document.createElement('div');
  shell.className = 'media-block media-pdf is-loading';
  shell.contentEditable = 'false';
  dom.classList.add('is-compact');
  shell.append(dom);
  // the editor lets a block be dragged anywhere on it, which in a pdf would carry the block off rather than
  // select the text to highlight. pressed on the pdf it can't be dragged, from its name row it still can
  shell.addEventListener('pointerdown', (event) => {
    if (event.target instanceof globalThis.Node && dom.contains(event.target)) return;
    const draggable = shell.draggable;
    shell.draggable = false;
    const restore = () => {
      shell.draggable = draggable;
      window.removeEventListener('pointerup', restore, true);
      window.removeEventListener('pointercancel', restore, true);
    };
    window.addEventListener('pointerup', restore, true);
    window.addEventListener('pointercancel', restore, true);
  });
  let handle: PdfViewHandle | null = null;
  let gone = false;
  void import('./PdfView')
    .then(({ mountPdf }) => mountPdf(shell, fileId, editable))
    .then((mounted) => {
      shell.classList.remove('is-loading');
      if (gone) void mounted.destroy();
      else handle = mounted;
    })
    .catch(() => {
      shell.classList.remove('is-loading');
      shell.classList.add('is-missing');
    });
  return {
    dom: shell,
    // the viewer takes its own clicks, keys and selections, the name and save button stay the editor's
    stopEvent: (event: Event) => event.target instanceof globalThis.Node && !dom.contains(event.target),
    ignoreMutation: () => true,
    destroy: () => {
      gone = true;
      void handle?.destroy();
    },
  };
}

// a youtube video written as a picture, ![](https://www.youtube.com/watch?v=…), the way obsidian embeds one
const YOUTUBE =
  /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/i;

export function youtubeId(src: string): string | null {
  return YOUTUBE.exec(src)?.[1] ?? null;
}

// like pictures from the web, the video only loads once asked, so opening a page never contacts anyone
// a youtube video shows as its picture with a play button, and plays in the page when clicked. it is a
// real link to the video, so a page exported to pdf keeps it clickable
function youtubeEmbed(dom: HTMLElement, id: string): HTMLElement {
  dom.className = 'image-block media-block media-youtube';
  dom.replaceChildren();
  const card = document.createElement('a');
  card.className = 'youtube-card';
  card.href = `https://www.youtube.com/watch?v=${id}`;
  card.title = t('editor.playVideo');
  card.setAttribute('aria-label', t('editor.videoFrom', { host: 'YouTube' }));
  const thumb = document.createElement('img');
  thumb.src = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  thumb.alt = '';
  thumb.draggable = false;
  thumb.addEventListener('error', () => card.classList.add('no-thumbnail'));
  const play = document.createElement('span');
  play.className = 'youtube-play';
  play.innerHTML =
    '<svg viewBox="0 0 68 48" width="68" height="48" aria-hidden="true"><path d="M66.5 7.7a8.5 8.5 0 0 0-6-6C55.2.4 34 .4 34 .4s-21.2 0-26.5 1.3a8.5 8.5 0 0 0-6 6C.2 13 .2 24 .2 24s0 11 1.3 16.3a8.5 8.5 0 0 0 6 6c5.3 1.3 26.5 1.3 26.5 1.3s21.2 0 26.5-1.3a8.5 8.5 0 0 0 6-6c1.3-5.3 1.3-16.3 1.3-16.3s0-11-1.3-16.3z" fill="#f00"/><path d="M45 24 27 14v20" fill="#fff"/></svg>';
  card.append(thumb, play);
  card.addEventListener('click', (event) => {
    event.preventDefault();
    // ctrl or cmd click opens it on youtube instead
    if (event.ctrlKey || event.metaKey) {
      openExternal(card.href);
      return;
    }
    const player = document.createElement('iframe');
    player.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`;
    player.title = 'YouTube';
    player.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    player.allowFullscreen = true;
    player.referrerPolicy = 'strict-origin-when-cross-origin';
    dom.replaceChildren(player);
  });
  dom.append(card);
  return dom;
}

// a post on x, or twitter as it was, written as a picture, ![](https://x.com/name/status/…), the way obsidian
// embeds one
const POST =
  /^https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/(?:\w{1,15}|i\/web|i)\/status(?:es)?\/(\d{1,20})/i;

export function postId(src: string): string | null {
  return POST.exec(src)?.[1] ?? null;
}

// a post shows as a link to it, and is only loaded from x once asked, so opening a page never contacts anyone.
// x's own embed tells the page how tall the post is, so the frame fits it
function postEmbed(dom: HTMLElement, src: string, id: string): HTMLElement {
  dom.className = 'image-block media-block media-post';
  dom.replaceChildren();
  const card = document.createElement('a');
  card.className = 'post-card';
  card.href = src;
  card.setAttribute('aria-label', t('editor.postOnX'));
  const label = document.createElement('span');
  label.className = 'post-card-label';
  label.textContent = t('editor.postOnX');
  const link = document.createElement('span');
  link.className = 'post-card-link';
  link.textContent = src.replace(/^https?:\/\//i, '');
  const load = document.createElement('span');
  load.className = 'button small';
  load.textContent = t('editor.showPost');
  card.append(label, link, load);
  card.addEventListener('click', (event) => {
    event.preventDefault();
    // ctrl or cmd click opens it on x instead
    if (event.ctrlKey || event.metaKey) {
      openExternal(src);
      return;
    }
    const dark = document.documentElement.dataset.theme === 'dark';
    const frame = document.createElement('iframe');
    frame.className = 'post-frame';
    frame.src = `https://platform.twitter.com/embed/Tweet.html?id=${id}&dnt=true&theme=${dark ? 'dark' : 'light'}`;
    frame.title = t('editor.postOnX');
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    // the frame is made as tall as the post, as x's own widget does, so it never scrolls inside the page
    frame.setAttribute('scrolling', 'no');
    const resize = (message: MessageEvent) => {
      if (!frame.isConnected) {
        window.removeEventListener('message', resize);
        return;
      }
      if (message.source !== frame.contentWindow || message.origin !== 'https://platform.twitter.com') return;
      const data: unknown = typeof message.data === 'string' ? safeJson(message.data) : message.data;
      const embed = (
        data as { 'twttr.embed'?: { method?: string; params?: Array<{ height?: number }> } } | null
      )?.['twttr.embed'];
      const height = embed?.method === 'twttr.private.resize' ? embed.params?.[0]?.height : undefined;
      if (typeof height === 'number' && height > 0) frame.style.height = `${Math.ceil(height)}px`;
    };
    window.addEventListener('message', resize);
    dom.replaceChildren(frame);
  });
  dom.append(card);
  return dom;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// a picture, sound or video elsewhere on the computer, shown from where it is: a file:// address, a full path
// or one relative to the page, like ../Videos/talk.mp4
function localMediaUrl(src: string): string | null {
  const value = src.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^file:/i.test(value) && !/^[a-z]:[\\/]/i.test(value))
    return null;
  let absolute: string;
  if (/^file:/i.test(value)) {
    try {
      absolute = decodeURIComponent(new URL(value).pathname);
    } catch {
      return null;
    }
  } else if (value.startsWith('/') || /^[a-z]:[\\/]/i.test(value)) absolute = value;
  else if (/^\.{1,2}[\\/]/.test(value)) {
    const session = getSession();
    const route = activeRoute();
    const page = route.name === 'page' ? session.pathOf(route.id) : null;
    if (!session.location) return null;
    absolute = `${session.location}/${page ? page.split('/').slice(0, -1).join('/') : ''}/${value}`;
  } else return null;
  const parts: string[] = [];
  for (const part of absolute.replace(/\\/g, '/').split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  // a windows drive keeps its colon, C:/Videos/talk.mp4
  const path = parts
    .map(encodeURIComponent)
    .join('/')
    .replace(/^([a-z])%3A/i, '$1:');
  return nativeFileUrl('local', path);
}

export function mediaKind(name: string): 'audio' | 'video' | 'pdf' | null {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba'].includes(extension)) return 'audio';
  if (['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv'].includes(extension)) return 'video';
  if (extension === 'pdf') return 'pdf';
  return null;
}

function lazyMediaPlayButton(
  kind: 'audio' | 'video',
  source: () => Promise<string | null>,
  onPlayer: (player: HTMLMediaElement) => (() => void) | void,
): { button: HTMLButtonElement; destroy(): void } {
  let destroyed = false;
  let player: HTMLMediaElement | null = null;
  let removePlayerListeners: (() => void) | null = null;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button small media-play';
  button.textContent = t(kind === 'audio' ? 'editor.playAudio' : 'editor.playVideo');
  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    if (destroyed) return;
    button.disabled = true;
    let pendingSource: Promise<string | null>;
    try {
      pendingSource = source();
    } catch {
      pendingSource = Promise.reject(new Error('Media source lookup failed.'));
    }
    void pendingSource
      .then((url) => {
        if (destroyed) return;
        if (!url) {
          button.textContent = t('editor.mediaMissing');
          button.disabled = false;
          return;
        }
        const created = document.createElement(kind);
        created.controls = true;
        created.preload = 'metadata';
        if (kind === 'video') (created as HTMLVideoElement).playsInline = true;
        player = created;
        removePlayerListeners = onPlayer(created) ?? null;
        button.replaceWith(created);
        created.src = url;
        void created.play().catch(() => undefined);
      })
      .catch(() => {
        if (destroyed) return;
        button.textContent = t('editor.mediaMissing');
        button.disabled = false;
      });
  };
  button.addEventListener('click', onClick);
  return {
    button,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      button.removeEventListener('click', onClick);
      removePlayerListeners?.();
      removePlayerListeners = null;
      stopMediaPlayer(player);
      player = null;
    },
  };
}

function stopMediaPlayer(player: HTMLMediaElement | null): void {
  if (!player) return;
  try {
    player.pause();
    player.removeAttribute('src');
    player.load();
  } catch {
    // A web view can reject load() while the editor is removing the node view.
  }
}

function safeHost(src: string): string {
  try {
    return new URL(src).host;
  } catch {
    return 'the web';
  }
}

export function mediaNodes(files: FileMeta[]) {
  return files.map((file) =>
    file.type.startsWith('image/')
      ? { type: 'image', attrs: { fileId: file.id, alt: file.name.replace(/\.[^.]+$/, '') } }
      : { type: 'fileAttachment', attrs: { fileId: file.id, name: file.name, size: file.size } },
  );
}

// stores the files first and only then inserts blocks that point at them
export async function insertFiles(editor: Editor, files: File[], at?: number): Promise<void> {
  const stored = await storeFiles(files);
  if (stored.length === 0 || editor.isDestroyed) return;
  const position = at ?? editor.state.selection.to;
  // the empty line after the media takes the cursor, so typing never replaces the new block
  editor
    .chain()
    .focus()
    .insertContentAt(Math.min(position, editor.state.doc.content.size), [
      ...mediaNodes(stored),
      { type: 'paragraph' },
    ])
    .run();
}

function filesFrom(data: DataTransfer | null): File[] {
  return data ? Array.from(data.files) : [];
}

// pictures pasted by address: on the web, held in the address itself, or a file on this computer the way
// word and libreoffice put the pictures among the words they copy
const PASTED_IMAGE = /^(https?:\/\/|data:image\/|file:\/\/)/i;

// an address as pasted, made whole: //host/path, which a web page means as https, gets it written out
export function pastedSrc(src: string): string {
  const trimmed = src.trim();
  return trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
}

// notion shows pictures through an address of its own, notion.so/image/ with the picture's real address
// inside it. the real one is tried first, the outer one only answers people signed in to notion
export function innerImageUrl(src: string): string | null {
  const found = /^https:\/\/(?:www\.)?notion\.so\/image\/([^?#]+)/i.exec(src);
  if (!found) return null;
  try {
    const inner = decodeURIComponent(found[1]!);
    return /^https?:\/\//i.test(inner) ? inner : null;
  } catch {
    return null;
  }
}

// the bytes of a picture pasted by its address, or held in the address itself
async function pastedImage(src: string): Promise<File | null> {
  try {
    const inline = /^data:(image\/[\w.+-]+);base64,(.*)$/is.exec(src);
    if (inline) {
      const binary = atob(inline[2]!.replace(/\s+/g, ''));
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      const type = inline[1]!.toLowerCase();
      return new File([bytes], `image.${type.split('/')[1]!.replace('svg+xml', 'svg')}`, { type });
    }
    if (src.startsWith('data:')) return null;
    if (/^file:/i.test(src)) {
      const bytes = await desktop?.readPastedPicture?.(src);
      if (!bytes) return null;
      const name = decodeURIComponent(src.split(/[\\/]/).pop() ?? '') || 'image.png';
      return new File([bytes.slice().buffer as ArrayBuffer], name, { type: mimeType(name) });
    }
    const inner = innerImageUrl(src);
    for (const address of inner ? [inner, src] : [src]) {
      const fetched = desktop?.fetchImage ? await desktop.fetchImage(address).catch(() => null) : null;
      if (!fetched) continue;
      // named after the picture itself, not the address it came through
      const name = decodeURIComponent(new URL(inner ?? address).pathname.split('/').pop() ?? '') || 'image';
      return new File([fetched.data], name, { type: fetched.type });
    }
    return null;
  } catch {
    return null;
  }
}

// pictures that came in by address are saved into the vault and pointed at there. one that cannot be
// fetched stays as a link to the web, with its button to load it
async function adoptPastedImages(editor: Editor, sources: string[]): Promise<void> {
  for (const src of sources) {
    const file = await pastedImage(src);
    const stored = file ? await storeFiles([file]) : [];
    if (!stored[0] || editor.isDestroyed) continue;
    const { tr } = editor.state;
    tr.doc.descendants((node, pos) => {
      if (node.type.name === 'image' && !node.attrs.fileId && node.attrs.src === src)
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, fileId: stored[0]!.id, src: null });
    });
    if (tr.docChanged) editor.view.dispatch(tr);
  }
  // a picture that stayed as a data address would fill the page's markdown with it
  if (editor.isDestroyed) return;
  const { tr } = editor.state;
  tr.doc.descendants((node, pos) => {
    if (node.type.name === 'image' && !node.attrs.fileId && String(node.attrs.src ?? '').startsWith('data:'))
      tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize));
  });
  if (tr.docChanged) editor.view.dispatch(tr);
}

function pastedSources(slice: Slice): string[] {
  const sources = new Set<string>();
  slice.content.descendants((node) => {
    if (node.type.name === 'image' && !node.attrs.fileId && PASTED_IMAGE.test(String(node.attrs.src ?? '')))
      sources.add(String(node.attrs.src));
  });
  return [...sources];
}

function bytesToBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function pictureSize(blob: Blob): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size.width && size.height ? size : null;
  } catch {
    return null;
  }
}

// the browser copies pictures as references only morrow understands. once the copy is done the clipboard is
// written again with the pictures inside it, so pasting into another app brings them along with the words
async function copyWithImages(view: EditorView, slice: Slice): Promise<void> {
  const images: ProseNode[] = [];
  slice.content.descendants((node) => {
    if (node.type.name === 'image' && node.attrs.fileId) images.push(node);
  });
  const lone = slice.content.childCount === 1 && slice.content.firstChild?.type.name === 'image';
  if (images.length === 0 || lone) return;
  // the same html and text the browser was given, so pasting back into morrow still works as before
  const { dom: container, text } = view.serializeForClipboard(slice);
  for (const img of container.querySelectorAll<HTMLImageElement>('img[data-file-id]')) {
    const file = await getSession().getFile(img.dataset.fileId ?? '');
    if (!file) continue;
    img.src = `data:${file.meta.type};base64,${bytesToBase64(file.data)}`;
    // a size in the html of its own, apps that read only the width drew the picture as a thin line
    const size = await pictureSize(new Blob([file.data], { type: file.meta.type }));
    if (size) {
      const width = Math.min(Number(img.getAttribute('width')) || size.width, size.width, 720);
      const height = Math.round((size.height * width) / size.width);
      img.setAttribute('width', String(width));
      img.setAttribute('height', String(height));
      img.style.width = `${width}px`;
      img.style.height = `${height}px`;
    }
  }
  if (desktop?.copyRich) await desktop.copyRich(text, container.innerHTML);
  else
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([container.innerHTML], { type: 'text/html' }),
      }),
    ]);
}

// blocks picked in the margin are copied whole, pictures at either end included, which a text selection
// spread over them would leave out. pictures then go to other apps as part of the copied html
function copyBlocks(view: EditorView, event: ClipboardEvent, cut: boolean): boolean {
  const range = selectedBlocks(view.state);
  const slice = range ? view.state.doc.slice(range.from, range.to) : view.state.selection.content();
  if (!range && view.state.selection.empty) return false;
  let pictures = false;
  slice.content.descendants((node) => {
    if (node.type.name === 'image' && node.attrs.fileId) pictures = true;
    return !pictures;
  });
  // blocks picked in the margin, or words with pictures among them, are written here rather than left to
  // the web view, so the copy with the pictures inside it that follows is the only other write
  if ((range || pictures) && event.clipboardData) {
    const { dom, text } = view.serializeForClipboard(slice);
    event.clipboardData.clearData();
    event.clipboardData.setData('text/html', dom.innerHTML);
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    if (cut) {
      const from = range?.from ?? view.state.selection.from;
      const to = range?.to ?? view.state.selection.to;
      view.dispatch(view.state.tr.delete(from, to).scrollIntoView());
    }
  }
  if (pictures) setTimeout(() => void copyWithImages(view, slice).catch(() => {}), 0);
  return range !== null || pictures;
}

// a picture or video copied in the file manager reaches the page on windows as its name alone. its name is
// held back while morrow asks the system for the file, and goes in as text if there is none
const MEDIA_NAME =
  /^[^\\/:*?"<>|\n]+\.(png|jpe?g|gif|webp|bmp|svg|avif|mp3|wav|ogg|m4a|flac|mp4|webm|mov|m4v|pdf)$/i;
function pasteCopiedFiles(editor: Editor, event: ClipboardEvent): boolean {
  const data = event.clipboardData;
  const text = data?.getData('text/plain').trim() ?? '';
  const names = text.split(/\r?\n/).filter(Boolean);
  if (!desktop?.clipboardFiles || data?.getData('text/html') || !names.length) return false;
  if (!names.every((name) => MEDIA_NAME.test(name))) return false;
  event.preventDefault();
  const at = editor.state.selection.from;
  void desktop
    .clipboardFiles()
    .catch(() => [])
    .then((copied) => {
      if (editor.isDestroyed) return;
      if (copied.length) void insertFiles(editor, copied, at);
      else editor.chain().focus().insertContent(text).run();
    });
  return true;
}

export const FileDrop = Extension.create({
  name: 'fileDrop',
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('fileDrop'),
        props: {
          // pictures in what was pasted are saved once the paste is in
          transformPasted(slice: Slice) {
            const sources = pastedSources(slice);
            if (sources.length) setTimeout(() => void adoptPastedImages(editor, sources), 0);
            return slice;
          },
          handleDOMEvents: {
            copy: (view: EditorView, event: ClipboardEvent) => copyBlocks(view, event, false),
            cut: (view: EditorView, event: ClipboardEvent) => copyBlocks(view, event, true),
          },
          handlePaste(_view: EditorView, event: ClipboardEvent) {
            const files = filesFrom(event.clipboardData);
            if (files.length === 0) return pasteCopiedFiles(editor, event);
            // words and pictures copied together come as html, files alongside it are only copies of the pictures
            const html = event.clipboardData?.getData('text/html') ?? '';
            if (html && new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim())
              return false;
            event.preventDefault();
            void insertFiles(editor, files);
            return true;
          },
          handleDrop(view: EditorView, event: DragEvent, _slice, moved: boolean) {
            const files = filesFrom(event.dataTransfer);
            if (moved || files.length === 0) return false;
            event.preventDefault();
            const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
            void insertFiles(editor, files, position);
            return true;
          },
        },
      }),
    ];
  },
});
