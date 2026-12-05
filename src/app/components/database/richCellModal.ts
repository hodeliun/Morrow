import { docToPlainText, inlineText } from '../../../core/doc';
import type { DocMark, DocNode, FileMeta } from '../../../core/model';
import {
  formatRichLinkMarkdown,
  parseRichCellDoc,
  richCellBlocksFromMarkdown,
  serializeRichCellBlocks,
  summarizeRichCell,
  validateSafeRichLinkHref,
  type RichCellBlock,
  type RichCellValidationReason,
} from '../../../core/richCell';
import { isVaultImageFile, validateVaultFilePath, vaultFileLabel } from '../../../core/vaultFiles';
import type { ProviderMessages } from '../../dados/locale';
import { t } from '../../i18n';
import type { VaultFileResolution } from '../../platform/attachments';

export interface RichCellLabels {
  readonly save: string;
  readonly cancel: string;
  readonly close: string;
  readonly clear: string;
  readonly readonlyBadge: string;
  readonly empty: string;
  readonly addParagraph: string;
  readonly addBulletList: string;
  readonly addOrderedList: string;
  readonly addImage: string;
  readonly addLink: string;
  readonly paragraphPlaceholder: string;
  readonly listPlaceholder: string;
  readonly linkLabel: string;
  readonly linkUrl: string;
  readonly insertLink: string;
  readonly imagePath: string;
  readonly imageAlt: string;
  readonly preview: string;
  readonly removeBlock: string;
  readonly unsafeLink: string;
  readonly unsafeImage: string;
  readonly tooLong: string;
  readonly unsupported: string;
  readonly searchVaultImages: string;
  readonly noVaultFilesMatch: string;
  readonly uploadImage: string;
  readonly missingFile: string;
  readonly missingFileTitle: (path: string) => string;
}

export function richCellLabelsFromI18n(): RichCellLabels {
  return {
    save: t('common.save'),
    cancel: t('common.cancel'),
    close: t('common.close'),
    clear: t('database.clear'),
    readonlyBadge: t('database.richReadonlyBadge'),
    empty: t('database.richEmpty'),
    addParagraph: t('database.richAddParagraph'),
    addBulletList: t('database.richAddBulletList'),
    addOrderedList: t('database.richAddOrderedList'),
    addImage: t('database.richAddImage'),
    addLink: t('database.richAddLink'),
    paragraphPlaceholder: t('database.richParagraphPlaceholder'),
    listPlaceholder: t('database.richListPlaceholder'),
    linkLabel: t('database.richLinkLabel'),
    linkUrl: t('database.richLinkUrl'),
    insertLink: t('database.richInsertLink'),
    imagePath: t('database.richImagePath'),
    imageAlt: t('database.richImageAlt'),
    preview: t('database.richPreview'),
    removeBlock: t('database.richRemoveBlock'),
    unsafeLink: t('database.richUnsafeLink'),
    unsafeImage: t('database.richUnsafeImage'),
    tooLong: t('database.richTooLong'),
    unsupported: t('database.richUnsupported'),
    searchVaultImages: t('database.searchVaultImages'),
    noVaultFilesMatch: t('database.noVaultFilesMatch'),
    uploadImage: t('database.uploadVaultFile'),
    missingFile: t('database.missingFile'),
    missingFileTitle: (path: string) => t('database.missingFileTitle', { path }),
  };
}

export function richCellLabelsFromProvider(messages: ProviderMessages): RichCellLabels {
  return {
    save: messages.save,
    cancel: messages.cancel,
    close: messages.richClose,
    clear: messages.clearValue,
    readonlyBadge: messages.richReadonlyBadge,
    empty: messages.richEmpty,
    addParagraph: messages.richAddParagraph,
    addBulletList: messages.richAddBulletList,
    addOrderedList: messages.richAddOrderedList,
    addImage: messages.richAddImage,
    addLink: messages.richAddLink,
    paragraphPlaceholder: messages.richParagraphPlaceholder,
    listPlaceholder: messages.richListPlaceholder,
    linkLabel: messages.richLinkLabel,
    linkUrl: messages.richLinkUrl,
    insertLink: messages.richInsertLink,
    imagePath: messages.richImagePath,
    imageAlt: messages.richImageAlt,
    preview: messages.richPreview,
    removeBlock: messages.richRemoveBlock,
    unsafeLink: messages.richUnsafeLink,
    unsafeImage: messages.richUnsafeImage,
    tooLong: messages.richTooLong,
    unsupported: messages.richUnsupported,
    searchVaultImages: messages.imageSearchPlaceholder,
    noVaultFilesMatch: messages.fileNoMatches,
    uploadImage: messages.richUploadImage,
    missingFile: messages.missingFile,
    missingFileTitle: messages.missingFileTitle,
  };
}

function errorMessageForReason(reason: RichCellValidationReason, labels: RichCellLabels): string {
  switch (reason) {
    case 'unsafe-link':
      return labels.unsafeLink;
    case 'unsafe-image':
      return labels.unsafeImage;
    case 'too-long':
      return labels.tooLong;
    default:
      return labels.unsupported;
  }
}

export interface RichCellVaultFiles {
  listVaultFiles(): Promise<readonly FileMeta[]>;
  resolveVaultFile(path: string): Promise<VaultFileResolution | null>;
  subscribeVaultFiles?(listener: () => void): () => void;
  uploadVaultImage?(): Promise<string | null>;
}

function wrapWithMarks(docRef: Document, text: string, marks: readonly DocMark[], openExternal: (href: string) => void): Node {
  let node: Node = docRef.createTextNode(text);
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i]!;
    if (mark.type === 'code') {
      const code = docRef.createElement('code');
      code.append(node);
      node = code;
    } else if (mark.type === 'bold') {
      const strong = docRef.createElement('strong');
      strong.append(node);
      node = strong;
    } else if (mark.type === 'italic') {
      const em = docRef.createElement('em');
      em.append(node);
      node = em;
    } else if (mark.type === 'strike') {
      const del = docRef.createElement('del');
      del.append(node);
      node = del;
    } else if (mark.type === 'underline') {
      const u = docRef.createElement('u');
      u.append(node);
      node = u;
    } else if (mark.type === 'link') {
      const rawHref = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
      const checked = validateSafeRichLinkHref(rawHref);
      if (checked.ok) {
        const anchor = docRef.createElement('a');
        anchor.className = 'rich-cell-link prop-link';
        anchor.href = checked.value;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openExternal(checked.value);
        });
        anchor.append(node);
        node = anchor;
      }
    }
  }
  return node;
}

function appendInlineNodes(
  docRef: Document,
  target: HTMLElement,
  nodes: readonly DocNode[],
  openExternal: (href: string) => void,
): void {
  for (const child of nodes) {
    if (child.type === 'text') {
      target.append(wrapWithMarks(docRef, child.text ?? '', child.marks ?? [], openExternal));
    } else if (child.type === 'hardBreak') {
      target.append(docRef.createElement('br'));
    } else if (child.type === 'softBreak') {
      target.append(docRef.createTextNode(' '));
    } else if (child.type === 'linkMention' || child.type === 'bookmark') {
      const rawHref = typeof child.attrs?.href === 'string' ? child.attrs.href : '';
      const label = String(child.attrs?.title || rawHref);
      const checked = validateSafeRichLinkHref(rawHref);
      if (checked.ok) {
        const anchor = docRef.createElement('a');
        anchor.className = 'rich-cell-link prop-link';
        anchor.href = checked.value;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = label;
        anchor.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          openExternal(checked.value);
        });
        target.append(anchor);
      } else {
        target.append(docRef.createTextNode(label));
      }
    } else {
      const text = inlineText(child);
      if (text) target.append(docRef.createTextNode(text));
    }
  }
}

export function renderRichCellDocument(
  container: HTMLElement,
  doc: DocNode,
  options: {
    readonly document: Document;
    readonly labels: RichCellLabels;
    readonly resolveVaultFile: (path: string) => Promise<VaultFileResolution | null>;
    readonly openExternal: (href: string) => void;
    readonly signal?: AbortSignal;
  },
): void {
  const { document: docRef, labels, resolveVaultFile, openExternal, signal } = options;
  container.replaceChildren();
  const blocks = doc.content ?? [];
  let renderedCount = 0;

  for (const node of blocks) {
    if (node.type === 'paragraph') {
      const p = docRef.createElement('p');
      p.className = 'rich-cell-p';
      appendInlineNodes(docRef, p, node.content ?? [], openExternal);
      if (p.childNodes.length > 0) {
        container.append(p);
        renderedCount += 1;
      }
    } else if (node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') {
      let list: HTMLOListElement | HTMLUListElement;
      if (node.type === 'orderedList') {
        const ol = docRef.createElement('ol');
        ol.className = 'rich-cell-ol';
        if (typeof node.attrs?.start === 'number' && node.attrs.start !== 1) {
          ol.start = node.attrs.start;
        }
        list = ol;
      } else {
        const ul = docRef.createElement('ul');
        ul.className = 'rich-cell-ul';
        list = ul;
      }
      for (const item of node.content ?? []) {
        const li = docRef.createElement('li');
        for (const child of item.content ?? []) {
          if (child.type === 'paragraph') {
            appendInlineNodes(docRef, li, child.content ?? [], openExternal);
          } else {
            const text = docToPlainText({ type: 'doc', content: [child] }).trim();
            if (text) li.append(docRef.createTextNode(text));
          }
        }
        list.append(li);
      }
      if (list.childNodes.length > 0) {
        container.append(list);
        renderedCount += 1;
      }
    } else if (node.type === 'image') {
      const rawPath =
        typeof node.attrs?.fileId === 'string' && node.attrs.fileId
          ? node.attrs.fileId
          : typeof node.attrs?.src === 'string'
            ? node.attrs.src
            : '';
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
      const figure = docRef.createElement('figure');
      figure.className = 'rich-cell-figure';
      const checked = validateVaultFilePath(rawPath);
      if (!checked.ok || !isVaultImageFile(checked.value)) {
        const blocked = docRef.createElement('span');
        blocked.className = 'rich-cell-unsafe-image';
        blocked.textContent = labels.unsafeImage;
        figure.append(blocked);
      } else {
        figure.dataset.vaultImagePath = checked.value;
        const placeholder = docRef.createElement('span');
        placeholder.className = 'rich-cell-image-status';
        placeholder.textContent = alt || vaultFileLabel(checked.value);
        figure.append(placeholder);
        void resolveVaultFile(checked.value)
          .catch(() => null)
          .then((resolved) => {
            if (signal?.aborted || !figure.isConnected) return;
            if (!resolved || !resolved.exists || !resolved.url) {
              placeholder.className = 'prop-file-missing-badge';
              placeholder.textContent = labels.missingFileTitle(checked.value);
              return;
            }
            const img = docRef.createElement('img');
            img.className = 'rich-cell-image';
            img.src = resolved.url;
            img.alt = alt || resolved.label;
            img.loading = 'lazy';
            img.draggable = false;
            placeholder.replaceWith(img);
          });
      }
      if (alt) {
        const caption = docRef.createElement('figcaption');
        caption.className = 'rich-cell-caption';
        caption.textContent = alt;
        figure.append(caption);
      }
      container.append(figure);
      renderedCount += 1;
    } else {
      const fallbackText = docToPlainText({ type: 'doc', content: [node] }).trim();
      if (fallbackText) {
        const p = docRef.createElement('p');
        p.className = 'rich-cell-p';
        p.textContent = fallbackText;
        container.append(p);
        renderedCount += 1;
      }
    }
  }

  if (renderedCount === 0) {
    const empty = docRef.createElement('p');
    empty.className = 'muted small';
    empty.textContent = labels.empty;
    container.append(empty);
  }
}

export function renderRichCellPreviewElement(
  markdown: string,
  options: {
    readonly document: Document;
    readonly emptyLabel: string;
    readonly resolveVaultFile: (path: string) => Promise<VaultFileResolution | null>;
    readonly signal?: AbortSignal;
  },
): HTMLSpanElement {
  const { document: docRef, emptyLabel } = options;
  const wrap = docRef.createElement('span');
  wrap.className = 'rich-cell-preview';
  wrap.dataset.richPreview = 'true';

  const summary = summarizeRichCell(markdown);
  if (!summary.hasContent) {
    const empty = docRef.createElement('span');
    empty.className = 'prop-empty';
    empty.textContent = emptyLabel;
    wrap.append(empty);
    return wrap;
  }

  wrap.dataset.richParagraphs = String(summary.paragraphCount);
  wrap.dataset.richLists = String(summary.listCount);
  wrap.dataset.richImages = String(summary.imageCount);
  wrap.dataset.richLinks = String(summary.linkCount);

  if (summary.imageCount > 0) {
    const doc = parseRichCellDoc(markdown);
    const firstImage = (doc.content ?? []).find((node) => node.type === 'image');
    const rawPath =
      typeof firstImage?.attrs?.fileId === 'string' ? firstImage.attrs.fileId : '';
    const checked = rawPath ? validateVaultFilePath(rawPath) : null;
    if (checked?.ok && isVaultImageFile(checked.value)) {
      const icon = docRef.createElement('span');
      icon.className = 'rich-cell-preview-badge';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '🖼';
      wrap.append(icon);
      void options
        .resolveVaultFile(checked.value)
        .catch(() => null)
        .then((resolved) => {
          if (options.signal?.aborted || !wrap.isConnected) return;
          if (!resolved?.exists || !resolved.url) return;
          const thumb = docRef.createElement('img');
          thumb.className = 'prop-file-thumb';
          thumb.src = resolved.url;
          thumb.alt = '';
          thumb.loading = 'lazy';
          thumb.draggable = false;
          icon.replaceWith(thumb);
        });
    }
  }

  const text = docRef.createElement('span');
  text.className = 'rich-cell-preview-text';
  text.textContent = summary.preview;
  wrap.append(text);

  if (summary.listCount > 0 || summary.linkCount > 0) {
    const meta = docRef.createElement('span');
    meta.className = 'rich-cell-preview-badges';
    if (summary.listCount > 0) {
      const badge = docRef.createElement('span');
      badge.className = 'rich-cell-preview-badge';
      badge.dataset.richBadge = 'list';
      badge.textContent = `☰${summary.listCount}`;
      meta.append(badge);
    }
    if (summary.linkCount > 0) {
      const badge = docRef.createElement('span');
      badge.className = 'rich-cell-preview-badge';
      badge.dataset.richBadge = 'link';
      badge.textContent = `🔗${summary.linkCount}`;
      meta.append(badge);
    }
    wrap.append(meta);
  }

  return wrap;
}

export interface RichCellModalOptions {
  readonly ownerDocument: Document;
  readonly title: string;
  readonly initialMarkdown: string;
  readonly editable: boolean;
  readonly labels: RichCellLabels;
  readonly vaultFiles: RichCellVaultFiles;
  readonly openExternal: (href: string) => void;
  readonly returnFocusTo?: HTMLElement | null;
  readonly onSave: (nextMarkdown: string | null) => boolean | string | void | Promise<boolean | string | void>;
  readonly onCancel: () => void;
}

export interface RichCellModalController {
  readonly element: HTMLElement;
  setError(message: string | null): void;
  setBlocked(blocked: boolean): void;
  close(): void;
}

let richBlockSeq = 0;
const nextBlockId = () => `rcb-${++richBlockSeq}`;

export function openRichCellModal(options: RichCellModalOptions): RichCellModalController {
  const docRef = options.ownerDocument;
  const { labels } = options;
  const controller = new AbortController();
  const signal = controller.signal;
  const titleId = `rich-cell-title-${++richBlockSeq}`;

  let closed = false;
  let saving = false;
  let blocked = false;
  let errorMessage: string | null = null;
  let linkPanelOpen = false;
  let linkLabelDraft = '';
  let linkUrlDraft = '';
  let lastFocusedTextBlockId: string | null = null;
  let imageSearchQuery = '';
  let vaultFileList: readonly FileMeta[] = [];
  const imageOptionRefreshers: Array<() => void> = [];

  let blocks: RichCellBlock[] = options.editable
    ? richCellBlocksFromMarkdown(options.initialMarkdown, nextBlockId)
    : [];
  if (options.editable && blocks.length === 0) {
    blocks = [{ id: nextBlockId(), kind: 'paragraph', text: '' }];
  }
  lastFocusedTextBlockId =
    blocks.find((b) => b.kind === 'paragraph' || b.kind === 'bulletList' || b.kind === 'orderedList')?.id ??
    null;

  const backdrop = docRef.createElement('div');
  backdrop.className = 'dialog-backdrop';
  backdrop.dataset.richCellModal = 'true';

  const dialog = docRef.createElement('div');
  dialog.className = 'dialog dialog-large rich-cell-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.tabIndex = -1;

  const header = docRef.createElement('header');
  header.className = 'dialog-header';
  const h2 = docRef.createElement('h2');
  h2.id = titleId;
  h2.textContent = options.title;
  header.append(h2);

  if (!options.editable) {
    const badge = docRef.createElement('span');
    badge.className = 'rich-cell-readonly-badge';
    badge.dataset.richReadonly = 'true';
    badge.textContent = labels.readonlyBadge;
    header.append(badge);
  }

  const closeBtn = docRef.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-button dialog-close';
  closeBtn.dataset.action = 'rich-close';
  closeBtn.setAttribute('aria-label', labels.close);
  closeBtn.textContent = '×';
  header.append(closeBtn);

  const body = docRef.createElement('div');
  body.className = 'dialog-body rich-cell-modal-body';

  const footer = docRef.createElement('footer');
  footer.className = 'dialog-footer';

  dialog.append(header, body, footer);
  backdrop.append(dialog);
  docRef.body.append(backdrop);

  const errorEl = docRef.createElement('p');
  errorEl.className = 'field-error rich-cell-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.dataset.richError = 'true';
  errorEl.hidden = true;

  const blocksContainer = docRef.createElement('div');
  blocksContainer.className = 'rich-cell-blocks';
  blocksContainer.dataset.richBlocks = 'true';

  const previewSection = docRef.createElement('section');
  previewSection.className = 'rich-cell-preview-section';
  const previewTitle = docRef.createElement('div');
  previewTitle.className = 'rich-cell-section-label';
  previewTitle.textContent = labels.preview;
  const previewBody = docRef.createElement('div');
  previewBody.className = 'rich-cell-rendered';
  previewBody.dataset.richLivePreview = 'true';
  previewSection.append(previewTitle, previewBody);

  const linkPanel = docRef.createElement('div');
  linkPanel.className = 'rich-cell-link-panel';
  linkPanel.dataset.richLinkPanel = 'true';
  linkPanel.hidden = true;

  const linkLabelInput = docRef.createElement('input');
  linkLabelInput.type = 'text';
  linkLabelInput.className = 'text-input small';
  linkLabelInput.placeholder = labels.linkLabel;
  linkLabelInput.setAttribute('aria-label', labels.linkLabel);
  linkLabelInput.dataset.richLinkLabel = 'true';
  linkLabelInput.addEventListener('input', () => {
    linkLabelDraft = linkLabelInput.value;
  });

  const linkUrlInput = docRef.createElement('input');
  linkUrlInput.type = 'text';
  linkUrlInput.className = 'text-input small';
  linkUrlInput.placeholder = 'https://…';
  linkUrlInput.setAttribute('aria-label', labels.linkUrl);
  linkUrlInput.dataset.richLinkUrl = 'true';
  linkUrlInput.addEventListener('input', () => {
    linkUrlDraft = linkUrlInput.value;
    if (errorMessage) setError(null);
  });

  const insertLinkBtn = docRef.createElement('button');
  insertLinkBtn.type = 'button';
  insertLinkBtn.className = 'button small primary';
  insertLinkBtn.dataset.action = 'rich-insert-link';
  insertLinkBtn.textContent = labels.insertLink;

  linkPanel.append(linkLabelInput, linkUrlInput, insertLinkBtn);

  let saveBtn: HTMLButtonElement | null = null;
  let cancelBtn: HTMLButtonElement | null = null;
  let clearBtn: HTMLButtonElement | null = null;

  const refreshError = () => {
    if (errorMessage) {
      errorEl.textContent = errorMessage;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  const setError = (message: string | null) => {
    errorMessage = message;
    refreshError();
  };

  const updateFooterState = () => {
    if (saveBtn) saveBtn.disabled = saving || blocked;
    if (clearBtn) clearBtn.disabled = saving || blocked;
    if (cancelBtn) cancelBtn.disabled = saving;
  };

  const setBlocked = (nextBlocked: boolean) => {
    blocked = nextBlocked;
    updateFooterState();
  };

  const refreshLivePreview = () => {
    if (!options.editable) return;
    const serialized = serializeRichCellBlocks(blocks);
    if (!serialized.ok) {
      previewBody.replaceChildren();
      const notice = docRef.createElement('p');
      notice.className = 'muted small';
      notice.textContent = errorMessageForReason(serialized.reason, labels);
      previewBody.append(notice);
      return;
    }
    renderRichCellDocument(previewBody, serialized.doc, {
      document: docRef,
      labels,
      resolveVaultFile: options.vaultFiles.resolveVaultFile,
      openExternal: options.openExternal,
      signal,
    });
  };

  const rebuildBlocks = () => {
    if (!options.editable) return;
    imageOptionRefreshers.length = 0;
    const nodes: HTMLElement[] = [];
    for (const block of blocks) {
      const card = docRef.createElement('div');
      card.className = 'rich-cell-block-card';
      card.dataset.richBlockCard = block.kind;
      card.dataset.richBlockId = block.id;

      const cardHead = docRef.createElement('div');
      cardHead.className = 'rich-cell-block-head';
      const kindLabel = docRef.createElement('span');
      kindLabel.className = 'rich-cell-block-kind';
      kindLabel.textContent =
        block.kind === 'paragraph'
          ? labels.addParagraph
          : block.kind === 'bulletList'
            ? labels.addBulletList
            : block.kind === 'orderedList'
              ? labels.addOrderedList
              : labels.addImage;

      const removeBtn = docRef.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'icon-button tiny';
      removeBtn.dataset.action = 'rich-remove-block';
      removeBtn.dataset.richBlockId = block.id;
      removeBtn.setAttribute('aria-label', labels.removeBlock);
      removeBtn.title = labels.removeBlock;
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        blocks = blocks.filter((candidate) => candidate.id !== block.id);
        setError(null);
        rebuildBlocks();
        refreshLivePreview();
      });
      cardHead.append(kindLabel, removeBtn);
      card.append(cardHead);

      if (block.kind === 'paragraph') {
        const textarea = docRef.createElement('textarea');
        textarea.className = 'text-input rich-cell-textarea';
        textarea.rows = 3;
        textarea.value = block.text;
        textarea.placeholder = labels.paragraphPlaceholder;
        textarea.setAttribute('aria-label', labels.addParagraph);
        textarea.dataset.richBlockKind = 'paragraph';
        textarea.dataset.richBlockId = block.id;
        textarea.addEventListener('focus', () => {
          lastFocusedTextBlockId = block.id;
        });
        textarea.addEventListener('input', () => {
          blocks = blocks.map((candidate) =>
            candidate.id === block.id && candidate.kind === 'paragraph'
              ? { ...candidate, text: textarea.value }
              : candidate,
          );
          if (errorMessage) setError(null);
          refreshLivePreview();
        });
        card.append(textarea);
      } else if (block.kind === 'bulletList' || block.kind === 'orderedList') {
        const textarea = docRef.createElement('textarea');
        textarea.className = 'text-input rich-cell-textarea';
        textarea.rows = 3;
        textarea.value = block.items.join('\n');
        textarea.placeholder = labels.listPlaceholder;
        textarea.setAttribute(
          'aria-label',
          block.kind === 'bulletList' ? labels.addBulletList : labels.addOrderedList,
        );
        textarea.dataset.richBlockKind = block.kind;
        textarea.dataset.richBlockId = block.id;
        textarea.addEventListener('focus', () => {
          lastFocusedTextBlockId = block.id;
        });
        textarea.addEventListener('input', () => {
          const items = textarea.value.split('\n');
          blocks = blocks.map((candidate) =>
            candidate.id === block.id &&
            (candidate.kind === 'bulletList' || candidate.kind === 'orderedList')
              ? { ...candidate, items }
              : candidate,
          );
          if (errorMessage) setError(null);
          refreshLivePreview();
        });
        card.append(textarea);
      } else {
        const imageFields = docRef.createElement('div');
        imageFields.className = 'rich-cell-image-fields';

        const pathInput = docRef.createElement('input');
        pathInput.type = 'text';
        pathInput.className = 'text-input small';
        pathInput.value = block.path;
        pathInput.placeholder = labels.imagePath;
        pathInput.setAttribute('aria-label', labels.imagePath);
        pathInput.dataset.richImagePath = 'true';
        pathInput.dataset.richBlockId = block.id;

        const altInput = docRef.createElement('input');
        altInput.type = 'text';
        altInput.className = 'text-input small';
        altInput.value = block.alt;
        altInput.placeholder = labels.imageAlt;
        altInput.setAttribute('aria-label', labels.imageAlt);
        altInput.dataset.richImageAlt = 'true';
        altInput.dataset.richBlockId = block.id;

        const filterInput = docRef.createElement('input');
        filterInput.type = 'text';
        filterInput.className = 'text-input small';
        filterInput.value = imageSearchQuery;
        filterInput.placeholder = labels.searchVaultImages;
        filterInput.setAttribute('aria-label', labels.searchVaultImages);
        filterInput.dataset.richImageSearch = 'true';

        const optionsList = docRef.createElement('div');
        optionsList.className = 'polaris-dados-choice-list rich-cell-image-options';
        optionsList.setAttribute('role', 'listbox');
        optionsList.dataset.richImageOptions = 'true';

        const rebuildImageOptions = () => {
          const currentBlock = blocks.find((candidate) => candidate.id === block.id);
          const currentPath = currentBlock?.kind === 'image' ? currentBlock.path : '';
          const needle = imageSearchQuery.trim().toLowerCase();
          const candidates = vaultFileList
            .filter((file) => validateVaultFilePath(file.id).ok && isVaultImageFile(file.id, file.type))
            .filter(
              (file) =>
                !needle ||
                file.name.toLowerCase().includes(needle) ||
                file.id.toLowerCase().includes(needle),
            );
          if (candidates.length === 0) {
            const empty = docRef.createElement('span');
            empty.className = 'muted small';
            empty.textContent = labels.noVaultFilesMatch;
            optionsList.replaceChildren(empty);
            return;
          }
          const buttons = candidates.map((file) => {
            const btn = docRef.createElement('button');
            btn.type = 'button';
            btn.className = 'polaris-dados-choice-option';
            btn.setAttribute('role', 'option');
            btn.dataset.richImageOption = file.id;
            btn.setAttribute('aria-selected', currentPath === file.id ? 'true' : 'false');
            const nameSpan = docRef.createElement('span');
            nameSpan.textContent = `${file.name} (${file.id})`;
            btn.append(nameSpan);
            btn.addEventListener('click', () => {
              blocks = blocks.map((candidate) =>
                candidate.id === block.id && candidate.kind === 'image'
                  ? { ...candidate, path: file.id }
                  : candidate,
              );
              pathInput.value = file.id;
              setError(null);
              rebuildImageOptions();
              refreshLivePreview();
            });
            return btn;
          });
          optionsList.replaceChildren(...buttons);
        };

        pathInput.addEventListener('input', () => {
          blocks = blocks.map((candidate) =>
            candidate.id === block.id && candidate.kind === 'image'
              ? { ...candidate, path: pathInput.value }
              : candidate,
          );
          if (errorMessage) setError(null);
          rebuildImageOptions();
          refreshLivePreview();
        });

        altInput.addEventListener('input', () => {
          blocks = blocks.map((candidate) =>
            candidate.id === block.id && candidate.kind === 'image'
              ? { ...candidate, alt: altInput.value }
              : candidate,
          );
          refreshLivePreview();
        });

        filterInput.addEventListener('input', () => {
          imageSearchQuery = filterInput.value;
          rebuildImageOptions();
        });

        rebuildImageOptions();
        imageOptionRefreshers.push(rebuildImageOptions);
        imageFields.append(pathInput, altInput, filterInput, optionsList);

        if (options.vaultFiles.uploadVaultImage) {
          const uploadBtn = docRef.createElement('button');
          uploadBtn.type = 'button';
          uploadBtn.className = 'button small';
          uploadBtn.dataset.action = 'rich-upload-image';
          uploadBtn.textContent = labels.uploadImage;
          uploadBtn.addEventListener('click', () => {
            void options.vaultFiles.uploadVaultImage?.().then((uploadedPath) => {
              if (!uploadedPath || closed || signal.aborted) return;
              blocks = blocks.map((candidate) =>
                candidate.id === block.id && candidate.kind === 'image'
                  ? { ...candidate, path: uploadedPath }
                  : candidate,
              );
              pathInput.value = uploadedPath;
              setError(null);
              rebuildImageOptions();
              refreshLivePreview();
            });
          });
          imageFields.append(uploadBtn);
        }

        card.append(imageFields);
      }

      nodes.push(card);
    }

    if (nodes.length === 0) {
      const empty = docRef.createElement('p');
      empty.className = 'muted small';
      empty.textContent = labels.empty;
      blocksContainer.replaceChildren(empty);
    } else {
      blocksContainer.replaceChildren(...nodes);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    docRef.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    if (options.returnFocusTo?.isConnected) {
      options.returnFocusTo.focus({ preventScroll: true });
    }
  };

  const triggerCancel = () => {
    if (saving || closed) return;
    close();
    options.onCancel();
  };

  const triggerSave = async () => {
    if (saving || blocked || closed || !options.editable) return;
    const serialized = serializeRichCellBlocks(blocks);
    if (!serialized.ok) {
      setError(errorMessageForReason(serialized.reason, labels));
      return;
    }
    const nextValue = serialized.markdown.trim() ? serialized.markdown : null;
    saving = true;
    updateFooterState();
    setError(null);
    try {
      const outcome = await options.onSave(nextValue);
      if (closed || signal.aborted) return;
      if (outcome === false) {
        saving = false;
        updateFooterState();
        return;
      }
      if (typeof outcome === 'string') {
        saving = false;
        setError(outcome);
        updateFooterState();
        return;
      }
      close();
    } catch (error) {
      if (closed || signal.aborted) return;
      saving = false;
      setError(error instanceof Error ? error.message : String(error));
      updateFooterState();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      triggerCancel();
    }
  };
  docRef.addEventListener('keydown', onKeyDown, true);

  closeBtn.addEventListener('click', triggerCancel);
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) triggerCancel();
  });

  if (options.editable) {
    const toolbar = docRef.createElement('div');
    toolbar.className = 'rich-cell-toolbar';
    toolbar.dataset.richToolbar = 'true';

    const addButton = (action: string, label: string, onClick: () => void) => {
      const btn = docRef.createElement('button');
      btn.type = 'button';
      btn.className = 'button small';
      btn.dataset.action = action;
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      toolbar.append(btn);
    };

    addButton('rich-add-paragraph', `+ ${labels.addParagraph}`, () => {
      const id = nextBlockId();
      blocks = [...blocks, { id, kind: 'paragraph', text: '' }];
      lastFocusedTextBlockId = id;
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
      blocksContainer.querySelector<HTMLTextAreaElement>(`textarea[data-rich-block-id="${id}"]`)?.focus();
    });

    addButton('rich-add-bullet-list', `+ ${labels.addBulletList}`, () => {
      const id = nextBlockId();
      blocks = [...blocks, { id, kind: 'bulletList', items: [''] }];
      lastFocusedTextBlockId = id;
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
      blocksContainer.querySelector<HTMLTextAreaElement>(`textarea[data-rich-block-id="${id}"]`)?.focus();
    });

    addButton('rich-add-ordered-list', `+ ${labels.addOrderedList}`, () => {
      const id = nextBlockId();
      blocks = [...blocks, { id, kind: 'orderedList', items: [''] }];
      lastFocusedTextBlockId = id;
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
      blocksContainer.querySelector<HTMLTextAreaElement>(`textarea[data-rich-block-id="${id}"]`)?.focus();
    });

    addButton('rich-add-image', `+ ${labels.addImage}`, () => {
      const id = nextBlockId();
      blocks = [...blocks, { id, kind: 'image', path: '', alt: '' }];
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
      blocksContainer.querySelector<HTMLInputElement>(`input[data-rich-image-path][data-rich-block-id="${id}"]`)?.focus();
    });

    addButton('rich-toggle-link-composer', `+ ${labels.addLink}`, () => {
      linkPanelOpen = !linkPanelOpen;
      linkPanel.hidden = !linkPanelOpen;
      if (linkPanelOpen) linkLabelInput.focus();
    });

    insertLinkBtn.addEventListener('click', () => {
      const formatted = formatRichLinkMarkdown(linkLabelDraft, linkUrlDraft);
      if (!formatted.ok) {
        setError(labels.unsafeLink);
        return;
      }
      const targetBlock =
        blocks.find(
          (candidate) =>
            candidate.id === lastFocusedTextBlockId &&
            (candidate.kind === 'paragraph' ||
              candidate.kind === 'bulletList' ||
              candidate.kind === 'orderedList'),
        ) ??
        [...blocks]
          .reverse()
          .find(
            (candidate) =>
              candidate.kind === 'paragraph' ||
              candidate.kind === 'bulletList' ||
              candidate.kind === 'orderedList',
          );

      if (targetBlock?.kind === 'paragraph') {
        const sep = targetBlock.text && !/\s$/.test(targetBlock.text) ? ' ' : '';
        blocks = blocks.map((candidate) =>
          candidate.id === targetBlock.id && candidate.kind === 'paragraph'
            ? { ...candidate, text: `${candidate.text}${sep}${formatted.markdown}` }
            : candidate,
        );
      } else if (targetBlock && (targetBlock.kind === 'bulletList' || targetBlock.kind === 'orderedList')) {
        const nextItems = [...targetBlock.items];
        const lastIndex = Math.max(0, nextItems.length - 1);
        const existing = nextItems[lastIndex] ?? '';
        const sep = existing && !/\s$/.test(existing) ? ' ' : '';
        nextItems[lastIndex] = `${existing}${sep}${formatted.markdown}`;
        blocks = blocks.map((candidate) =>
          candidate.id === targetBlock.id &&
          (candidate.kind === 'bulletList' || candidate.kind === 'orderedList')
            ? { ...candidate, items: nextItems }
            : candidate,
        );
      } else {
        const id = nextBlockId();
        blocks = [...blocks, { id, kind: 'paragraph', text: formatted.markdown }];
        lastFocusedTextBlockId = id;
      }
      linkLabelDraft = '';
      linkUrlDraft = '';
      linkLabelInput.value = '';
      linkUrlInput.value = '';
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
    });

    const loadFiles = () => {
      void options.vaultFiles
        .listVaultFiles()
        .catch(() => [])
        .then((files) => {
          if (closed || signal.aborted) return;
          vaultFileList = files;
          for (const refresh of imageOptionRefreshers) refresh();
        });
    };
    loadFiles();
    if (options.vaultFiles.subscribeVaultFiles) {
      const unsubscribe = options.vaultFiles.subscribeVaultFiles(loadFiles);
      signal.addEventListener('abort', unsubscribe, { once: true });
    }

    body.append(toolbar, linkPanel, errorEl, blocksContainer, previewSection);
    rebuildBlocks();
    refreshLivePreview();

    cancelBtn = docRef.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'button';
    cancelBtn.dataset.action = 'rich-cancel';
    cancelBtn.textContent = labels.cancel;
    cancelBtn.addEventListener('click', triggerCancel);

    clearBtn = docRef.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'button';
    clearBtn.dataset.action = 'rich-clear';
    clearBtn.textContent = labels.clear;
    clearBtn.addEventListener('click', () => {
      blocks = [];
      setError(null);
      rebuildBlocks();
      refreshLivePreview();
    });

    saveBtn = docRef.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'button primary';
    saveBtn.dataset.action = 'rich-save';
    saveBtn.textContent = labels.save;
    saveBtn.addEventListener('click', () => void triggerSave());

    footer.append(cancelBtn, clearBtn, saveBtn);
    dialog.focus({ preventScroll: true });
  } else {
    const readonlyView = docRef.createElement('div');
    readonlyView.className = 'rich-cell-rendered rich-cell-readonly-view';
    readonlyView.dataset.richReadonlyView = 'true';
    renderRichCellDocument(readonlyView, parseRichCellDoc(options.initialMarkdown), {
      document: docRef,
      labels,
      resolveVaultFile: options.vaultFiles.resolveVaultFile,
      openExternal: options.openExternal,
      signal,
    });
    body.append(readonlyView);

    const footerClose = docRef.createElement('button');
    footerClose.type = 'button';
    footerClose.className = 'button';
    footerClose.dataset.action = 'rich-close';
    footerClose.textContent = labels.close;
    footerClose.addEventListener('click', triggerCancel);
    footer.append(footerClose);
    dialog.focus({ preventScroll: true });
  }

  return {
    element: backdrop,
    setError,
    setBlocked,
    close,
  };
}
