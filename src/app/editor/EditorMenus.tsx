import type { Editor } from '@tiptap/core';
import { findParentNode, getMarkRange } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Fragment } from '@tiptap/pm/model';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { Selection, Transaction } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import type { BubbleMenuProps } from '@tiptap/react/menus';
import {
  ArrowDown,
  AlignCenter,
  AlignLeft,
  Crop,
  AlignJustify,
  AlignRight,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bold,
  ChevronRight,
  Columns3,
  Code,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Ellipsis,
  Heading,
  Heading1,
  RemoveFormatting,
  Sigma,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  ImageIcon,
  Info,
  Italic,
  Link2,
  Link2Off,
  List,
  ListChecks,
  ListOrdered,
  MessageSquare,
  Palette,
  Pencil,
  Pilcrow,
  Quote,
  RefreshCw,
  Smile,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  CaseLower,
  CaseUpper,
  Sparkles,
} from 'lucide-react';
import { ListLettered } from './icons';
import { TEXT_ALIGNS } from './extensions';
import type { TextAlign } from './extensions';
import { columnAt, moveColumn } from './ColumnGrip';
import {
  columnRemovalTargetAt,
  createPreservingColumnRemovalTransaction,
  isDefaultEmptyColumn,
} from './columnRemoval';
import type { ColumnRemovalTarget } from './columnRemoval';
import { createParagraphInsertionTransaction, paragraphInsertionTargetAt } from './paragraphInsertion';
import type { ParagraphInsertionTarget } from './paragraphInsertion';
import { closeColumnWidthResizeHistory } from './columnResize';
import type { LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { pageIdFromHref } from '../../core/links';
import { BACKGROUND_HEX, COLORS, TEXT_HEX, validEditorColor, validHexColor } from '../../core/model';
import type { ColorName, DocNode, EditorColorValue, HexColor } from '../../core/model';
import { isToggleBoundary } from '../../core/markdown/toggleBoundary';
import { hasUnsupportedEmptyParagraphShape } from '../../core/markdown/emptyParagraphRepresentability';
import type { ToggleBoundary } from '../../core/markdown/toggleBoundary';
import { createToggleBoundary, matchesToggleBoundaryBlocks } from './toggleBoundary';
import { isImagePath } from '../../core/vault/paths';
import { validateVaultFilePath } from '../../core/vaultFiles';
import { formatShortcut } from '../actions';
import { Menu } from '../components/Menu';
import { colourSwatch } from '../components/TagColorMenu';
import { t } from '../i18n';
import type { MenuEntry } from '../components/Menu';
import { copyImageFile, downloadFile, openVaultFile } from '../platform/attachments';
import { copyText, desktop, openExternal } from '../platform/desktop';
import { attachSelection } from '../assistant/selection';
import { setPreferences, usePreferences } from '../platform/preferences';
import { activeRoute, openPage } from '../router';
import { moveBlock, selectedTextBlocks } from './BlockHandle';
import { editMathNear } from './Extras';
import type { BlockMenuRequest } from './BlockHandle';
import { clearBlockSelection, selectedBlocks } from './BlockSelect';
import type { BlockRange } from './BlockSelect';
import { turnListItem } from './turnInto';
import type { TurnTarget } from './turnInto';
import { closeConfirm, confirmAction, getUi, openDialog, subscribeUi, toast } from '../ui';
import type { Confirm } from '../ui';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession } from '../workspace';
import { colorLabel } from '../i18n/labels';
import { canSerializeImageCaption } from './imageActionSafety';
import type { WorkspaceSession } from '../../storage/session';
import { isPageEditorInsertionContextCurrent } from './pageEditorCoordination';
import type { PageEditorInsertionPeer } from './pageEditorCoordination';
import { tabIdForPane, targetPane } from '../tabs';

export interface BlockMenuOwner {
  readonly editor: Editor;
  readonly pageId: string;
  readonly paneId: string;
  readonly tabId: string | null;
  readonly session: WorkspaceSession;
  readonly generation: number;
  readonly mutationFenceGeneration: number;
  readonly peer: PageEditorInsertionPeer;
  readonly request: BlockMenuRequest;
  readonly doc: PmNode;
  readonly selection: Selection;
}

function ToolButton({
  label,
  icon: Icon,
  active,
  onClick,
  shortcut,
}: {
  label: string;
  icon: LucideIcon;
  active?: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      className={`tool-button${active ? ' is-active' : ''}`}
      aria-label={label}
      aria-pressed={active}
      title={shortcut ? `${label} (${formatShortcut(shortcut)})` : label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      <Icon size={16} strokeWidth={2} />
    </button>
  );
}

// a file or folder on the computer: ./ and ../ from the page's own folder, ~/ from the home folder, a full
// path or a file:// address. a path like Reading/paper.pdf, whose first folder has no dot in it the way a
// web address would, is one too
const LOCAL_HREF = /^(file:|\.{1,2}[/\\]|~[/\\]|\/|[a-z]:[/\\]|[^./\\:#?]+[/\\])/i;

export function normalizeHref(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (LOCAL_HREF.test(value)) return value;
  if (/^(https?:|mailto:|#\/page\/)/i.test(value)) return value;
  if (/^[\w.-]+@[\w.-]+\.\w+$/.test(value)) return `mailto:${value}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  return `https://${value}`;
}

export function openHref(href: string): void {
  const pageId = pageIdFromHref(href);
  if (pageId) openPage(pageId);
  else if (LOCAL_HREF.test(href)) void openLocal(href);
  else openExternal(href);
}

async function openLocal(href: string): Promise<void> {
  const route = activeRoute();
  const pagePath = route.name === 'page' ? getSession().pathOf(route.id) : null;
  const opened = await (desktop?.vault?.openLink?.(href, pagePath) ?? Promise.resolve(false)).catch(
    () => false,
  );
  if (!opened) toast(t('editor.fileNotFound', { path: href }), { tone: 'error' });
}

function LinkInput({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const [value, setValue] = useState(() => String(editor.getAttributes('link').href ?? ''));
  const [error, setError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const apply = () => {
    if (!value.trim()) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      onDone();
      return;
    }
    const href = normalizeHref(value);
    if (!href) {
      setError(true);
      return;
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    onDone();
  };
  return (
    <form
      className="link-form"
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      <input
        ref={inputRef}
        className={`link-input${error ? ' is-invalid' : ''}`}
        placeholder={t('editor.linkPlaceholder')}
        aria-label={t('editor.linkAddressAria')}
        aria-invalid={error}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          setError(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            editor.commands.focus();
            onDone();
          }
        }}
      />
      <button type="submit" className="link-apply">
        {t('editor.apply')}
      </button>
    </form>
  );
}

// a word picked by a right click belongs to the system's menu, with its spelling suggestions, so the
// formatting bar stays away until the next left click or key
const rightClicked = new WeakSet<Editor>();
export function noteMouseButton(editor: Editor, event: MouseEvent | KeyboardEvent): void {
  if (event instanceof MouseEvent && event.button === 2) rightClicked.add(editor);
  else rightClicked.delete(editor);
}

// bubble menu props must keep their identity, new objects make tiptap dispatch and rerender in a loop
// words whose bar was put away with escape keep it away until something else is picked
const dismissedFormatting = new WeakMap<Editor, string>();
const showFormatting: BubbleMenuProps['shouldShow'] = ({ editor, state, from, to }) => {
  if (!editor.isEditable || from === to || state.selection instanceof NodeSelection) return false;
  if (rightClicked.has(editor)) return false;
  const dismissed = dismissedFormatting.get(editor);
  if (dismissed === `${from}:${to}`) return false;
  if (dismissed !== undefined) dismissedFormatting.delete(editor);
  // whole blocks picked in the margin have the block menu instead
  return !editor.isActive('codeBlock') && !selectedBlocks(state);
};
// a link whose card was used, opened, copied or edited, keeps it closed until the cursor leaves the link
const dismissedLinks = new WeakMap<Editor, number>();
function linkStart(editor: Editor): number | null {
  const type = editor.schema.marks.link;
  if (!type) return null;
  return getMarkRange(editor.state.selection.$from, type)?.from ?? null;
}
function dismissLink(editor: Editor): void {
  const start = linkStart(editor);
  if (start === null) return;
  dismissedLinks.set(editor, start);
  // the menu only looks again when the page or the cursor changed, so it is told to hide
  editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false).setMeta('linkMenu', 'hide'));
}
// escape puts the bar over picked words or a link's card away, and leaves the words picked. true when
// there was one to put away, so escape does nothing else then
function dismissWithEscape(editor: Editor, formattingShown: boolean): boolean {
  const { from, to } = editor.state.selection;
  if (formattingShown && from !== to) {
    dismissedFormatting.set(editor, `${from}:${to}`);
    editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false).setMeta('formattingMenu', 'hide'));
    return true;
  }
  const start = from === to && editor.isActive('link') ? linkStart(editor) : null;
  if (start === null || dismissedLinks.get(editor) === start) return false;
  dismissLink(editor);
  return true;
}
const showLink: BubbleMenuProps['shouldShow'] = ({ editor, view, from, to }) => {
  const start = from === to && editor.isActive('link') ? linkStart(editor) : null;
  const dismissed = dismissedLinks.get(editor);
  if (dismissed !== undefined && dismissed !== start) dismissedLinks.delete(editor);
  return start !== null && dismissed !== start && view.hasFocus();
};
const showTable: BubbleMenuProps['shouldShow'] = ({ editor, from, to }) =>
  editor.isEditable && from === to && editor.isActive('table');
const TABLE_OPTIONS = { placement: 'top-start', offset: 8, flip: false, shift: { padding: 8 } } as const;

function useMarks(editor: Editor) {
  return useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      strike: current.isActive('strike'),
      code: current.isActive('code'),
      highlight: current.isActive('highlight'),
      colour: current.isActive('textColor') || current.isActive('highlight'),
      link: current.isActive('link'),
      heading: headingLevel(current) !== null,
      align: textAlignAt(current),
      // words in a list's items, a heading there would take the line out of its list
      inList: current.isActive('listItem') || current.isActive('taskItem'),
      href: String(current.getAttributes('link').href ?? ''),
    }),
  });
}

// the nine colours for text and for highlighting, the same set notion, affine and select options use
// escape in a panel of the bar goes back to the bar, a second one puts the bar away
function escapeTo(event: React.KeyboardEvent, back: () => void): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  back();
}

function CustomColorPicker({
  value,
  palette,
  fallback,
  label,
  disabled = false,
  onChange,
}: {
  value: EditorColorValue | null;
  palette: Record<ColorName, string>;
  fallback: string;
  label: string;
  disabled?: boolean;
  onChange: (color: HexColor) => void;
}) {
  const currentHex = value ? (validHexColor(value) ?? palette[value as ColorName]) : fallback;
  const [draft, setDraft] = useState(currentHex);
  const errorId = useId();
  const validDraft = validHexColor(draft);
  const selectedCustom = validHexColor(value) !== null;

  const apply = (raw: string) => {
    setDraft(raw);
    const color = validHexColor(raw);
    if (color) onChange(color);
  };

  return (
    <span
      className={`color-custom-control${selectedCustom ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}`}
    >
      <label className="color-custom-picker" title={label}>
        <Palette size={14} aria-hidden="true" />
        <input
          type="color"
          aria-label={label}
          disabled={disabled}
          value={validDraft ?? currentHex}
          onChange={(event) => apply(event.target.value)}
        />
      </label>
      <input
        className="color-hex-input"
        type="text"
        aria-label={t('editor.hexColorFor', { target: label })}
        aria-invalid={validDraft === null}
        aria-describedby={validDraft === null ? errorId : undefined}
        disabled={disabled}
        value={draft}
        placeholder="#RRGGBB"
        maxLength={7}
        spellCheck={false}
        onChange={(event) => apply(event.target.value)}
      />
      <span className="visually-hidden" id={errorId}>
        {t('editor.invalidHexColor')}
      </span>
    </span>
  );
}

function supportsCustomBlockBackground(doc: Editor['state']['doc'], pos: number): boolean {
  const node = doc.nodeAt(pos);
  if (!node || !Object.hasOwn(node.attrs, 'backgroundColor')) return false;
  if (hasUnsupportedEmptyParagraphShape(node)) return false;
  const $inside = doc.resolve(pos + 1);
  let targetDepth = $inside.depth;
  while (targetDepth > 0 && $inside.before(targetDepth) !== pos) targetDepth--;
  if (targetDepth === 0) return false;
  const ancestors = Array.from({ length: targetDepth - 1 }, (_, index) => $inside.node(index + 1).type.name);
  if (
    ancestors.some(
      (name) => name === 'tableCell' || name === 'tableHeader' || name === 'listItem' || name === 'taskItem',
    )
  )
    return false;
  return [
    'paragraph',
    'heading',
    'blockquote',
    'bulletList',
    'orderedList',
    'taskList',
    'listItem',
    'taskItem',
  ].includes(node.type.name);
}

function ColorPanel({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const current = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      text: validEditorColor(e.getAttributes('textColor').color),
      bg: e.isActive('highlight') ? (validEditorColor(e.getAttributes('highlight').color) ?? 'yellow') : null,
      blockBackground: validEditorColor(e.state.selection.$from.parent.attrs.backgroundColor),
      canSetBlockBackground:
        e.state.selection.$from.sameParent(e.state.selection.$to) &&
        supportsCustomBlockBackground(
          e.state.doc,
          e.state.selection.$from.before(e.state.selection.$from.depth),
        ),
    }),
  });
  // a colour is picked, then the menu goes back to bold, italic and the rest for the same words
  const pick = (kind: 'text' | 'bg', color: ColorName | null) => {
    if (color) setPreferences({ lastColor: { kind, color } });
    if (kind === 'text') editor.chain().focus().setTextColor(color).run();
    else editor.chain().focus().setHighlightColor(color).run();
    onDone();
  };
  const setCurrentBlockBackground = (color: HexColor) => {
    const { $from, $to } = editor.state.selection;
    if (!$from.sameParent($to) || !supportsCustomBlockBackground(editor.state.doc, $from.before($from.depth)))
      return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup($from.before($from.depth), undefined, {
        ...$from.parent.attrs,
        backgroundColor: color,
      }),
    );
  };
  const row = (kind: 'text' | 'bg') => {
    const value = kind === 'text' ? current.text : current.bg;
    const customLabel = t(kind === 'text' ? 'editor.customTextColor' : 'editor.customHighlightColor');
    return (
      <div
        className="color-row"
        role="group"
        aria-label={kind === 'text' ? t('editor.textColour') : t('editor.highlight')}
      >
        <button
          type="button"
          className={`color-dot default${value === null ? ' is-active' : ''}`}
          title={kind === 'text' ? t('editor.defaultTextColor') : t('editor.noHighlight')}
          aria-label={kind === 'text' ? t('editor.defaultTextColor') : t('editor.noHighlight')}
          aria-pressed={value === null}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => pick(kind, null)}
        >
          {kind === 'text' ? 'A' : ''}
        </button>
        {COLORS.map((color) => (
          <button
            key={color}
            type="button"
            className={`color-dot ${kind}-${color}${value === color ? ' is-active' : ''}`}
            title={
              kind === 'bg' ? t('editor.colourHighlight', { colour: colorLabel(color) }) : colorLabel(color)
            }
            aria-label={
              kind === 'bg'
                ? t('editor.colourHighlight', { colour: colorLabel(color) })
                : t('editor.colourText', { colour: colorLabel(color) })
            }
            aria-pressed={value === color}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(kind, color)}
          >
            {kind === 'text' ? 'A' : ''}
          </button>
        ))}
        <CustomColorPicker
          key={`${kind}-${value ?? 'default'}`}
          value={value}
          palette={kind === 'text' ? TEXT_HEX : BACKGROUND_HEX}
          fallback={kind === 'text' ? TEXT_HEX.gray : BACKGROUND_HEX.yellow}
          label={customLabel}
          onChange={(hex) =>
            kind === 'text'
              ? editor.chain().focus().setTextColor(hex).run()
              : editor.chain().focus().setHighlightColor(hex).run()
          }
        />
      </div>
    );
  };
  return (
    <div className="color-panel" onKeyDown={(event) => escapeTo(event, onDone)}>
      <span className="color-panel-label">{t('slash.items.text.title')}</span>
      {row('text')}
      <span className="color-panel-label">{t('editor.highlight')}</span>
      {row('bg')}
      <span className="color-panel-label">{t('editor.colour')}</span>
      <div className="color-row" role="group" aria-label={t('editor.colour')}>
        <CustomColorPicker
          key={`block-${current.blockBackground ?? 'default'}`}
          value={current.blockBackground}
          palette={BACKGROUND_HEX}
          fallback={BACKGROUND_HEX.yellow}
          label={t('editor.customBlockBackgroundColor')}
          disabled={!current.canSetBlockBackground}
          onChange={setCurrentBlockBackground}
        />
      </div>
    </div>
  );
}

// the picked words in capitals or small letters, keeping their formatting. each run of text is changed on
// its own so bold, links and colours stay where they were
// a heading from the toolbar. in a toggle's title the level goes on the title, which makes a toggle heading
export function setHeading(editor: Editor, level: 1 | 2 | 3 | 4 | 5 | 6): void {
  const { $from } = editor.state.selection;
  if ($from.parent.type.name === 'detailsSummary') {
    const same = $from.parent.attrs.level === level;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup($from.before(), undefined, {
        ...$from.parent.attrs,
        level: same ? null : level,
      }),
    );
    editor.commands.focus();
    return;
  }
  editor.chain().focus().toggleHeading({ level }).run();
}

const headingLevel = (editor: Editor): number | null => {
  const { $from } = editor.state.selection;
  if ($from.parent.type.name === 'detailsSummary') return Number($from.parent.attrs.level) || null;
  return $from.parent.type.name === 'heading' ? Number($from.parent.attrs.level) : null;
};

export function changeCase(editor: Editor, change: (text: string) => string): void {
  const { selection } = editor.state;
  const { tr } = editor.state;
  // cells picked across a table are a range each, all of them change, not only the first
  for (const range of selection.ranges) {
    const from = range.$from.pos;
    const to = range.$to.pos;
    editor.state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isText || !node.text) return;
      const start = Math.max(from, pos);
      const end = Math.min(to, pos + node.nodeSize);
      const text = node.text.slice(start - pos, end - pos);
      const changed = change(text);
      // a letter that grows into two, like ß into SS, would move what follows, so those keep their case
      if (changed !== text && changed.length === text.length) tr.insertText(changed, start, end);
    });
  }
  if (!tr.docChanged) return;
  // text keeps its length, so the same selection still fits, cells and all
  tr.setSelection(selection.map(tr.doc, tr.mapping));
  editor.view.dispatch(tr);
  editor.commands.focus();
}

export function FormattingMenu({
  editor,
  pageId,
  onBlockMenu,
}: {
  editor: Editor;
  pageId?: string;
  onBlockMenu?: (request: BlockMenuRequest) => void;
}) {
  const [editingLink, setEditingLink] = useState(false);
  const [coloring, setColoring] = useState(false);
  const [headings, setHeadings] = useState(false);
  const [aligning, setAligning] = useState(false);
  const marks = useMarks(editor);
  const { assistant } = usePreferences();
  const shown = useRef(false);
  const [options] = useState(
    () =>
      ({
        placement: 'top',
        offset: 8,
        flip: true,
        shift: { padding: 8 },
        onShow: () => {
          shown.current = true;
        },
        onHide: () => {
          shown.current = false;
          setEditingLink(false);
          setColoring(false);
          setHeadings(false);
          setAligning(false);
        },
      }) as const,
  );

  // words picked and then deleted or typed over leave nothing to format. the bar waits a moment before it
  // looks again after a change, and could stay over the empty space, so it is told to hide right away
  useEffect(() => {
    const hide = ({ transaction }: { transaction: Transaction }) => {
      if (!shown.current || !transaction.docChanged || !editor.state.selection.empty) return;
      queueMicrotask(() => {
        if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta('formattingMenu', 'hide'));
      });
    };
    editor.on('transaction', hide);
    return () => {
      editor.off('transaction', hide);
    };
  }, [editor]);

  // escape in the page puts the bar or a link's card away before it does anything else, such as picking
  // the block. it is caught before the editor's own keys, which skip a key already handled
  useEffect(() => {
    const dom = editor.view.dom;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (dismissWithEscape(editor, shown.current)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    dom.addEventListener('keydown', onKey, true);
    return () => dom.removeEventListener('keydown', onKey, true);
  }, [editor]);

  useEffect(() => {
    // capture the node now, the editor can be destroyed before this cleanup runs
    const dom = editor.view.dom;
    const open = () => setEditingLink(true);
    const colour = () => setColoring(true);
    dom.addEventListener('morrow:edit-link', open);
    dom.addEventListener('morrow:colour', colour);
    return () => {
      dom.removeEventListener('morrow:edit-link', open);
      dom.removeEventListener('morrow:colour', colour);
    };
  }, [editor]);

  // headings make no sense inside a table's cells, so the button is left out there
  const inTable = useEditorState({ editor, selector: ({ editor: e }) => e.isActive('table') });

  return (
    <BubbleMenu editor={editor} pluginKey="formattingMenu" options={options} shouldShow={showFormatting}>
      <div
        className="toolbar popover"
        role="toolbar"
        aria-label={t('editor.formattingAria')}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          dismissWithEscape(editor, true);
          editor.commands.focus();
        }}
      >
        {editingLink ? (
          <LinkInput editor={editor} onDone={() => setEditingLink(false)} />
        ) : coloring ? (
          <ColorPanel editor={editor} onDone={() => setColoring(false)} />
        ) : headings ? (
          <HeadingPanel editor={editor} onDone={() => setHeadings(false)} />
        ) : aligning ? (
          <AlignPanel editor={editor} onDone={() => setAligning(false)} />
        ) : (
          <>
            <ToolButton
              label={t('editor.colour')}
              icon={Palette}
              active={marks.colour}
              onClick={() => setColoring(true)}
            />
            <span className="toolbar-divider" />
            <ToolButton
              label={t('editor.bold')}
              icon={Bold}
              shortcut="Mod+B"
              active={marks.bold}
              onClick={() => editor.chain().focus().toggleBold().run()}
            />
            <ToolButton
              label={t('editor.italic')}
              icon={Italic}
              shortcut="Mod+I"
              active={marks.italic}
              onClick={() => editor.chain().focus().toggleItalic().run()}
            />
            <ToolButton
              label={t('editor.underline')}
              icon={Underline}
              shortcut="Mod+U"
              active={marks.underline}
              onClick={() => editor.chain().focus().toggleUnderline().run()}
            />
            <ToolButton
              label={t('editor.strikethrough')}
              icon={Strikethrough}
              shortcut="Mod+Shift+S"
              active={marks.strike}
              onClick={() => editor.chain().focus().toggleStrike().run()}
            />
            <ToolButton
              label={t('editor.uppercase')}
              icon={CaseUpper}
              onClick={() => changeCase(editor, (text) => text.toLocaleUpperCase())}
            />
            <ToolButton
              label={t('editor.lowercase')}
              icon={CaseLower}
              onClick={() => changeCase(editor, (text) => text.toLocaleLowerCase())}
            />
            <span className="toolbar-divider" />
            <ToolButton
              label={t('editor.link')}
              icon={Link2}
              shortcut="Mod+K"
              active={marks.link}
              onClick={() => setEditingLink(true)}
            />
            <ToolButton
              label={t('editor.code')}
              icon={Code}
              shortcut="Mod+E"
              active={marks.code}
              onClick={() => editor.chain().focus().toggleCode().run()}
            />
            <ToolButton label={t('editor.equation')} icon={Sigma} onClick={() => toEquation(editor)} />
            {!inTable && !marks.inList && (
              <ToolButton
                label={t('editor.heading')}
                icon={Heading}
                active={marks.heading}
                onClick={() => setHeadings(true)}
              />
            )}
            <ToolButton
              label={t('editor.alignText')}
              icon={ALIGN_ICONS[marks.align ?? 'left']}
              active={marks.align !== null && marks.align !== 'left'}
              onClick={() => setAligning(true)}
            />
            <ToolButton
              label={t('editor.clearFormatting')}
              icon={RemoveFormatting}
              onClick={() => editor.chain().focus().unsetAllMarks().run()}
            />
            {/* the assistant and more options sit together at the end, past one divider */}
            {((assistant && (desktop?.assistant || desktop?.acp) && pageId) || onBlockMenu) && (
              <span className="toolbar-divider" />
            )}
            {/* only while the assistant is turned on, a workspace without it shows no trace of it */}
            {assistant && (desktop?.assistant || desktop?.acp) && pageId && (
              <ToolButton
                label={t('editor.askAssistant')}
                icon={Sparkles}
                onClick={() => {
                  // the highlighted words go to the assistant, which changes only those
                  if (attachSelection(editor, pageId)) setPreferences({ assistantOpen: true });
                }}
              />
            )}
            {onBlockMenu && (
              <ToolButton
                label={t('editor.moreOptions')}
                icon={Ellipsis}
                onClick={(event) => {
                  const request = selectionBlocks(editor);
                  if (!request) return;
                  onBlockMenu({ ...request, rect: event.currentTarget.getBoundingClientRect() });
                  // the turn into menu takes the bar's place rather than opening on top of it
                  editor.view.dispatch(editor.state.tr.setMeta('formattingMenu', 'hide'));
                }}
              />
            )}
          </>
        )}
      </div>
    </BubbleMenu>
  );
}

// the six heading levels from the toolbar, with text to take a heading back to a line
function HeadingPanel({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const level = useEditorState({ editor, selector: ({ editor: e }) => headingLevel(e) });
  const icons = [Heading1, Heading2, Heading3, Heading4, Heading5, Heading6] as const;
  return (
    <div className="heading-panel" onKeyDown={(event) => escapeTo(event, onDone)}>
      <ToolButton
        label={t('slash.items.text.title')}
        icon={Pilcrow}
        active={level === null}
        onClick={() => {
          if (level !== null) setHeading(editor, level as 1 | 2 | 3 | 4 | 5 | 6);
          onDone();
        }}
      />
      {icons.map((icon, index) => {
        const value = (index + 1) as 1 | 2 | 3 | 4 | 5 | 6;
        return (
          <ToolButton
            key={value}
            label={t(`slash.items.h${value}.title`)}
            icon={icon}
            active={level === value}
            onClick={() => {
              if (level !== value) setHeading(editor, value);
              onDone();
            }}
          />
        );
      })}
    </div>
  );
}

// the picked words become an inline equation written in latex, then it opens for editing
function toEquation(editor: Editor): void {
  const { from, to, empty } = editor.state.selection;
  const math = editor.schema.nodes.inlineMath;
  if (!math) return;
  const latex = empty ? '' : editor.state.doc.textBetween(from, to, ' ').trim();
  editor.chain().focus().insertContentAt({ from, to }, { type: 'inlineMath', attrs: { latex } }).run();
  editMathNear(editor, from);
}

// the blocks the selected words are in, for the turn into menu the toolbar opens
function selectionBlocks(editor: Editor): Omit<BlockMenuRequest, 'rect'> | null {
  const { $from } = editor.state.selection;
  if ($from.depth < 1) return null;
  // words across several items or lines turn them all
  const range = selectedTextBlocks(editor.state);
  if (range) return { pos: range.from, range };
  // the innermost item of a list, or block directly in a column, a toggle or the page
  for (let depth = $from.depth; depth > 0; depth--) {
    if (['listItem', 'taskItem'].includes($from.node(depth).type.name)) return { pos: $from.before(depth) };
    if (['doc', 'column', 'detailsContent'].includes($from.node(depth - 1).type.name))
      return { pos: $from.before(depth) };
  }
  return { pos: $from.before(1) };
}

export function LinkMenu({ editor }: { editor: Editor }) {
  const [editing, setEditing] = useState(false);
  const { href } = useMarks(editor);
  const [options] = useState(
    () => ({ placement: 'bottom-start', offset: 6, flip: true, onHide: () => setEditing(false) }) as const,
  );
  return (
    <BubbleMenu editor={editor} pluginKey="linkMenu" options={options} shouldShow={showLink}>
      <div
        className="toolbar popover link-popover"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          dismissLink(editor);
          editor.commands.focus();
        }}
      >
        {editing ? (
          <LinkInput
            editor={editor}
            onDone={() => {
              setEditing(false);
              dismissLink(editor);
            }}
          />
        ) : (
          <>
            <button
              type="button"
              className="link-preview"
              title={href}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                dismissLink(editor);
                openHref(href);
              }}
            >
              {href.replace(/^https?:\/\//, '').replace(/^#\/page\/.*/, t('editor.morrowPage'))}
            </button>
            <ToolButton
              label={t('editor.openLink')}
              icon={ExternalLink}
              onClick={() => {
                dismissLink(editor);
                openHref(href);
              }}
            />
            <ToolButton
              label={t('editor.copyLink')}
              icon={Copy}
              onClick={() => {
                dismissLink(editor);
                void copyText(href).then((copied) =>
                  copied
                    ? toast(t('editor.linkCopied'), { durationMs: 2000 })
                    : toast(t('editor.couldNotCopy'), { tone: 'error' }),
                );
              }}
            />
            <ToolButton label={t('editor.editLink')} icon={Pencil} onClick={() => setEditing(true)} />
            <ToolButton
              label={t('editor.removeLink')}
              icon={Link2Off}
              onClick={() => editor.chain().focus().extendMarkRange('link').unsetLink().run()}
            />
          </>
        )}
      </div>
    </BubbleMenu>
  );
}

export function TableMenu({ editor }: { editor: Editor }) {
  const reference = useCallback(() => {
    const table = findParentNode((node) => node.type.name === 'table')(editor.state.selection);
    const dom = table ? (editor.view.nodeDOM(table.pos) as HTMLElement | null) : null;
    return dom ? { getBoundingClientRect: () => dom.getBoundingClientRect() } : null;
  }, [editor]);
  return (
    <BubbleMenu
      editor={editor}
      pluginKey="tableMenu"
      options={TABLE_OPTIONS}
      getReferencedVirtualElement={reference}
      shouldShow={showTable}
    >
      <div className="toolbar popover table-toolbar" role="toolbar" aria-label={t('slash.items.table.title')}>
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().addRowAfter().run()}
        >
          {t('editor.addRow')}
        </button>
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().addColumnAfter().run()}
        >
          {t('editor.addColumn')}
        </button>
        <span className="toolbar-divider" />
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().deleteRow().run()}
        >
          {t('editor.deleteRow')}
        </button>
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().deleteColumn().run()}
        >
          {t('editor.deleteColumn')}
        </button>
        <span className="toolbar-divider" />
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeaderRow().run()}
        >
          {t('editor.headerRow')}
        </button>
        <button
          type="button"
          className="text-tool"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeaderColumn().run()}
        >
          {t('editor.headerColumn')}
        </button>
        <button
          type="button"
          className="text-tool is-danger"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().deleteTable().run()}
        >
          {t('editor.deleteTable')}
        </button>
      </div>
    </BubbleMenu>
  );
}

// ids given to blocks this session by copying a link to them. they stay while the link is on its way to
// being pasted, ids nothing links to are dropped as the page is saved
const copiedBlockIds = new Set<string>();
export const isCopiedBlockId = (id: string) => copiedBlockIds.has(id);

// a block without its ^id, for a copy of it
export function withoutBlockIds(node: PmNode): PmNode {
  const strip = (current: PmNode): PmNode => {
    const children: PmNode[] = [];
    current.forEach((child) => children.push(strip(child)));
    const attrs = current.attrs.blockId ? { ...current.attrs, blockId: null } : current.attrs;
    return current.isText ? current : current.type.create(attrs, children, current.marks);
  };
  return strip(node);
}

// a short id for a block, only needs to be unique within its page
function newBlockId(): string {
  return Math.random().toString(36).slice(2, 8);
}

// copies a [[link]] to one block: a heading by its text, anything else by a ^id written after it,
// the same way obsidian links blocks, so the link works in both apps
function copyBlockLink(editor: Editor, pos: number, pageTitle: string, synced = false): void {
  const block = editor.state.doc.nodeAt(pos);
  if (!block) return;
  let anchor: string;
  if (block.type.name === 'heading') anchor = block.textContent.trim();
  else {
    // a list item's id belongs to its first paragraph
    const at = block.type.name === 'paragraph' ? pos : pos + 1;
    const paragraph = editor.state.doc.nodeAt(at);
    if (paragraph?.type.name !== 'paragraph' || !paragraph.textContent.trim()) return;
    let id = typeof paragraph.attrs.blockId === 'string' ? paragraph.attrs.blockId : '';
    if (!id) {
      id = newBlockId();
      copiedBlockIds.add(id);
      editor.view.dispatch(editor.state.tr.setNodeMarkup(at, undefined, { ...paragraph.attrs, blockId: id }));
    }
    anchor = `^${id}`;
  }
  // a synced block is the same link shown in full, ![[Page#^id]], which obsidian also shows
  const link = `${synced ? '!' : ''}[[${pageTitle.replace(/[[\]|#^]/g, ' ').trim()}#${anchor}]]`;
  void copyText(link).then((copied) =>
    copied
      ? toast(synced ? t('editor.synced.copied') : t('editor.blockLinkCopied'))
      : toast(t('editor.couldNotCopy'), { tone: 'error' }),
  );
}

// blocks that can be linked to on their own
function linkable(editor: Editor, pos: number): boolean {
  const block = editor.state.doc.nodeAt(pos);
  if (!block || !block.textContent.trim()) return false;
  if (block.type.name === 'heading' || block.type.name === 'paragraph') return true;
  return (
    (block.type.name === 'listItem' || block.type.name === 'taskItem') &&
    block.firstChild?.type.name === 'paragraph'
  );
}

// blocks the handle menu can turn into something else: lines of text, single list items, quotes and toggles
const TURNABLE = new Set(['listItem', 'taskItem', 'blockquote', 'details']);
function turnable(editor: Editor, pos: number): boolean {
  const node = editor.state.doc.nodeAt(pos);
  return !!node && (node.isTextblock || TURNABLE.has(node.type.name));
}

// the first place to type inside the block at pos
function firstTextPosition(editor: Editor, pos: number): number | null {
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return null;
  if (node.isTextblock) return pos + 1;
  let found: number | null = null;
  node.descendants((child, offset) => {
    if (found !== null) return false;
    if (child.isTextblock) found = pos + 1 + offset + 1;
    return found === null;
  });
  return found;
}

// turns one block into another the way notion does: the block is first taken out of its list or quote, so a
// single list item changes on its own and a line inside a toggle stays in the toggle
export function turnInto(editor: Editor, pos: number, target: TurnTarget): void {
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  // a whole block goes into the first column as it is, whatever it was
  if (target.kind === 'columns') {
    intoColumns(editor, pos, pos + node.nodeSize, target.count);
    return;
  }
  const summary = node.type.name === 'details' && node.firstChild?.type.name === 'detailsSummary' ? node.firstChild : null;
  const detailsContent =
    node.type.name === 'details' && node.lastChild?.type.name === 'detailsContent' ? node.lastChild : null;
  let restorationBoundary: ToggleBoundary | null = null;
  if (node.type.name === 'details' && target.kind === 'heading') {
    const bodyBlocks = detailsContent?.content.content.map((block) => block.toJSON() as DocNode) ?? [];
    restorationBoundary = createToggleBoundary(node.attrs.open === true, bodyBlocks);
    if (!restorationBoundary) {
      editor.commands.focus();
      return;
    }
  }
  if (node.type.name === 'heading' && target.kind === 'toggle' && node.attrs.toggleBoundary != null) {
    if (!isToggleBoundary(node.attrs.toggleBoundary)) {
      editor.commands.focus();
      return;
    }
    const $position = editor.state.doc.resolve(pos);
    const following = Array.from({ length: node.attrs.toggleBoundary.blockCount }, (_, offset) => {
      const index = $position.index() + offset + 1;
      return index < $position.parent.childCount ? ($position.parent.child(index).toJSON() as DocNode) : null;
    });
    if (
      following.some((block) => block === null) ||
      !matchesToggleBoundaryBlocks(node.attrs.toggleBoundary, following as DocNode[])
    ) {
      editor.commands.focus();
      return;
    }
    restorationBoundary = node.attrs.toggleBoundary;
  }
  const summaryBackground = summary?.attrs.backgroundColor;
  const summaryHex =
    typeof summaryBackground === 'string' && /^#[\da-f]{6}$/i.test(summaryBackground)
      ? summaryBackground.toLowerCase()
      : null;
  const headingBackground = node.type.name === 'heading' ? node.attrs.backgroundColor : null;
  const headingHex =
    typeof headingBackground === 'string' && /^#[\da-f]{6}$/i.test(headingBackground)
      ? headingBackground.toLowerCase()
      : null;
  if (
    summaryBackground != null &&
    (target.kind !== 'toggle' && !(target.kind === 'heading' && summaryHex))
  ) {
    // keep the legacy HEX title background unless the target heading can store it reversibly
    editor.commands.focus();
    return;
  }
  if (headingBackground != null && target.kind === 'toggle' && !headingHex) {
    // the toggle summary only has a reversible representation for a six-digit HEX color
    editor.commands.focus();
    return;
  }
  if (headingHex && target.kind !== 'toggle' && target.kind !== 'heading') {
    // this heading's HEX background has no representation on the requested block
    editor.commands.focus();
    return;
  }
  if (turnListItem(editor, pos, target)) return;
  if (node.type.name === 'details' && target.kind === 'toggle') {
    // a toggle stays a toggle with what it folds inside it, only its title's level changes
    const summary = node.firstChild;
    if (summary?.type.name !== 'detailsSummary') return;
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos + 1, undefined, { ...summary.attrs, level: target.level ?? null }),
    );
    editor.commands.focus();
    return;
  }
  if (node.type.name === 'details') {
    // a toggle opens up into its title as a line followed by what was folded inside it
    const summaryPosition = firstTextPosition(editor, pos);
    if (summaryPosition === null) return;
    const folded = node.lastChild;
    const empty =
      folded?.childCount === 1 && folded.firstChild!.isTextblock && !folded.firstChild!.content.size;
    if (!editor.chain().setTextSelection(summaryPosition).unsetDetails().run()) {
      editor.commands.focus();
      return;
    }
    // nothing was folded inside, so its empty line goes with it
    const title = editor.state.doc.nodeAt(pos);
    if (empty && title) {
      const after = pos + title.nodeSize;
      const line = editor.state.doc.nodeAt(after);
      if (line) editor.commands.deleteRange({ from: after, to: after + line.nodeSize });
    }
  }
  const at = firstTextPosition(editor, pos);
  if (at === null) return;
  const chain = editor.chain().focus().setTextSelection(at).clearNodes();
  switch (target.kind) {
    case 'paragraph':
      chain.run();
      return;
    case 'heading':
      if (summaryHex || restorationBoundary) {
        chain.setHeading({ level: target.level }).updateAttributes('heading', {
          ...(summaryHex ? { backgroundColor: summaryHex } : {}),
          ...(restorationBoundary ? { toggleBoundary: restorationBoundary } : {}),
        }).run();
      } else chain.setHeading({ level: target.level }).run();
      return;
    case 'bulletList':
      chain.toggleBulletList().run();
      return;
    case 'orderedList':
      chain.toggleOrderedList().run();
      return;
    case 'letteredList':
      chain.toggleOrderedList().updateAttributes('orderedList', { type: 'a' }).run();
      return;
    case 'callout':
      chain.setCallout().run();
      return;
    case 'equation': {
      // the line's words become the equation's latex, then it opens for editing
      chain
        .command(({ tr, state }) => {
          const { $from } = tr.selection;
          const math = state.schema.nodes.blockMath;
          if (!math || !$from.parent.isTextblock) return false;
          const latex = $from.parent.textContent.trim();
          tr.replaceWith($from.before(), $from.after(), math.create({ latex }));
          return true;
        })
        .run();
      editMathNear(editor, pos);
      return;
    }
    case 'taskList':
      chain.toggleTaskList().run();
      return;
    case 'blockquote':
      chain.setBlockquote().run();
      return;
    case 'codeBlock':
      chain.setCodeBlock().run();
      return;
    case 'toggle':
      // the line becomes the toggle's title, with an empty line folded under it
      chain
        .command(({ tr, state }) => {
          const { $from } = tr.selection;
          const line = $from.parent;
          if (!line.isTextblock || line.type.name === 'codeBlock') return false;
          const { details, detailsSummary, detailsContent, paragraph } = state.schema.nodes;
          if (!details || !detailsSummary || !detailsContent || !paragraph) return false;
          const start = $from.before();
          const parent = $from.node($from.depth - 1);
          const index = $from.index($from.depth - 1);
          const bodyBlocks: PmNode[] = [];
          let replaceEnd = start + line.nodeSize;
          if (restorationBoundary) {
            for (let offset = 0; offset < restorationBoundary.blockCount; offset++) {
              const childIndex = index + offset + 1;
              if (childIndex >= parent.childCount) return false;
              bodyBlocks.push(parent.child(childIndex));
            }
            if (
              !matchesToggleBoundaryBlocks(
                restorationBoundary,
                bodyBlocks.map((block) => block.toJSON() as DocNode),
              )
            ) {
              return false;
            }
            replaceEnd += bodyBlocks.reduce((sum, block) => sum + block.nodeSize, 0);
          }
          const backgroundColor = headingHex;
          const toggle = details.create({ open: restorationBoundary?.open ?? true }, [
            detailsSummary.create(
              target.level || backgroundColor ? { ...(target.level ? { level: target.level } : {}), ...(backgroundColor ? { backgroundColor } : {}) } : null,
              line.content,
            ),
            detailsContent.create(
              null,
              restorationBoundary && restorationBoundary.blockCount > 0
                ? Fragment.fromArray(bodyBlocks)
                : paragraph.create(),
            ),
          ]);
          tr.replaceWith(start, replaceEnd, toggle);
          tr.setSelection(TextSelection.create(tr.doc, start + 2 + line.content.size));
          return true;
        })
        .run();
      if (!restorationBoundary) foldSectionInto(editor);
      return;
  }
}

// a line turned into a toggle takes in the blocks under it, up to the next heading of any level or toggle
// heading, and folds them away. a smaller heading under a toggle heading starts its own part and stays out
function foldSectionInto(editor: Editor): void {
  const { state } = editor;
  const { $from } = state.selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== 'details') depth--;
  if (depth === 0) return;
  const toggle = $from.node(depth);
  const togglePos = $from.before(depth);
  const parent = $from.node(depth - 1);
  const index = $from.index(depth - 1);
  const isHeading = (node: PmNode): boolean =>
    node.type.name === 'heading' || (node.type.name === 'details' && !!node.firstChild?.attrs.level);
  const taken: PmNode[] = [];
  for (let next = index + 1; next < parent.childCount; next++) {
    const block = parent.child(next);
    if (isHeading(block)) break;
    taken.push(block);
  }
  // nothing under it but empty lines leaves the toggle as it was made
  if (!taken.some((block) => block.textContent.trim() || block.isAtom || !block.isTextblock)) return;
  const size = taken.reduce((sum, block) => sum + block.nodeSize, 0);
  const after = togglePos + toggle.nodeSize;
  const content = toggle.lastChild!;
  const contentStart = after - 1 - content.nodeSize;
  const tr = state.tr.delete(after, after + size);
  tr.replaceWith(contentStart + 1, contentStart + 1 + content.content.size, taken);
  tr.setNodeMarkup(togglePos, undefined, { ...toggle.attrs, open: false });
  editor.view.dispatch(tr.scrollIntoView());
}

// blocks laid out side by side. one block goes in the first column with the rest left empty to write in,
// several are shared out in order, as evenly as they go
function intoColumns(editor: Editor, from: number, to: number, count: number): boolean {
  const { schema, doc } = editor.state;
  const { columns, column, paragraph } = schema.nodes;
  if (!columns || !column || !paragraph || !Number.isInteger(count) || count < 2 || count > 7) return false;

  const $from = doc.resolve(from);
  const parent = $from.parent;
  const firstIndex = $from.index();
  let precedingSize = 0;
  for (let index = 0; index < firstIndex; index++) precedingSize += parent.child(index).nodeSize;
  if (precedingSize !== $from.parentOffset) return false;

  const blocks: PmNode[] = [];
  let cursor = from;
  let endIndex = firstIndex;
  while (cursor < to) {
    const block = parent.maybeChild(endIndex);
    if (!block || cursor + block.nodeSize > to) return false;
    blocks.push(block);
    cursor += block.nodeSize;
    endIndex++;
  }
  if (cursor !== to || blocks.length === 0) return false;

  const each = Math.max(1, Math.ceil(blocks.length / count));
  const filled = Array.from({ length: count }, (_, index) => {
    const part = blocks.slice(index * each, (index + 1) * each);
    return column.create(null, part.length ? part : paragraph.create());
  });

  const replacement = columns.create(null, filled);
  if (!parent.canReplace(firstIndex, endIndex, Fragment.from(replacement))) return false;

  const tr = editor.state.tr.replaceWith(from, to, replacement);
  const selection = TextSelection.findFrom(tr.doc.resolve(from + 2), 1);
  if (!selection) return false;
  tr.setSelection(selection);
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

// a background on the whole block, not only its words. an item of a list gets one of its own, the list
// around it keeps what it had. a whole list coloured takes the colour off its items so it shows evenly
// the lines and headings from one place to another take the same alignment, the cursor's own line when
// nothing is picked. a list's items, a quote's lines and the like each take it
export function setTextAlign(editor: Editor, align: TextAlign, from?: number, to?: number): void {
  const { tr, doc, selection } = editor.state;
  const start = from ?? selection.from;
  const end = to ?? selection.to;
  doc.nodesBetween(start, Math.max(start + 1, end), (node, pos) => {
    if (node.type.name !== 'paragraph' && node.type.name !== 'heading') return true;
    const value = align === 'left' ? null : align;
    if ((node.attrs.align ?? null) !== value)
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, align: value });
    return false;
  });
  if (tr.docChanged) editor.view.dispatch(tr);
  editor.commands.focus();
}

// where the words of the cursor's line sit, left when it says nothing
function textAlignAt(editor: Editor, pos?: number): TextAlign | null {
  const $pos = editor.state.doc.resolve(pos ?? editor.state.selection.from);
  for (let depth = $pos.depth; depth >= 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'paragraph' || node.type.name === 'heading')
      return (TEXT_ALIGNS as readonly string[]).includes(String(node.attrs.align))
        ? (node.attrs.align as TextAlign)
        : 'left';
  }
  const node = pos === undefined ? null : editor.state.doc.nodeAt(pos);
  if (node && (node.type.name === 'paragraph' || node.type.name === 'heading'))
    return (TEXT_ALIGNS as readonly string[]).includes(String(node.attrs.align))
      ? (node.attrs.align as TextAlign)
      : 'left';
  return null;
}

const ALIGN_ICONS: Record<TextAlign, LucideIcon> = {
  left: AlignLeft,
  center: AlignCenter,
  right: AlignRight,
  justify: AlignJustify,
};

// the four ways to set a line's words, from the bar over picked words
function AlignPanel({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const current = useEditorState({ editor, selector: ({ editor: e }) => textAlignAt(e) });
  return (
    <div className="heading-panel" onKeyDown={(event) => escapeTo(event, onDone)}>
      {TEXT_ALIGNS.map((align) => (
        <ToolButton
          key={align}
          label={t(`editor.align.${align}`)}
          icon={ALIGN_ICONS[align]}
          active={current === align}
          onClick={() => {
            setTextAlign(editor, align);
            onDone();
          }}
        />
      ))}
    </div>
  );
}

export function setBlockBackground(
  editor: Editor,
  positions: number[],
  color: EditorColorValue | null,
): void {
  const validatedColor = color === null ? null : validEditorColor(color);
  if (color !== null && !validatedColor) return;
  const { tr, doc } = editor.state;
  if (
    positions.some((pos) => {
      const node = doc.nodeAt(pos);
      return node !== null && 'backgroundColor' in node.attrs && hasUnsupportedEmptyParagraphShape(node);
    })
  ) {
    return;
  }
  const done = new Set<number>();
  for (const pos of positions) {
    const node = doc.nodeAt(pos);
    if (!node || node.type.name === 'detailsSummary' || done.has(pos) || !('backgroundColor' in node.attrs))
      continue;
    if (validatedColor?.startsWith('#') && node.type.name === 'details') continue;
    done.add(pos);
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, backgroundColor: validatedColor });
  }
  if (tr.docChanged) editor.view.dispatch(tr);
  clearBlockSelection(editor);
  editor.commands.focus();
}

// several blocks picked in the margin turn one by one from the last, so the ones before keep their place.
// a list stands for its items, each of them turns the way one item on its own would
export function turnBlocks(editor: Editor, range: BlockRange, target: TurnTarget): void {
  if (target.kind === 'columns') {
    intoColumns(editor, range.from, range.to, target.count);
    return;
  }
  if (target.kind === 'callout') {
    // the blocks go into one callout together
    const { $from, $to } = TextSelection.between(
      editor.state.doc.resolve(range.from),
      editor.state.doc.resolve(range.to),
    );
    editor.chain().focus().setTextSelection({ from: $from.pos, to: $to.pos }).setCallout().run();
    return;
  }
  // the blocks side by side in the range, wherever they sit: on the page, in a toggle, in a column or
  // items of one list. a whole list in it stands for its items
  const positions: number[] = [];
  const $start = editor.state.doc.resolve(range.from);
  const parent = $start.parent;
  let pos = range.from;
  for (let index = $start.index(); index < parent.childCount && pos < range.to; index++) {
    const node = parent.child(index);
    if (['bulletList', 'orderedList', 'taskList'].includes(node.type.name))
      node.forEach((_item, offset) => positions.push(pos + 1 + offset));
    else positions.push(pos);
    pos += node.nodeSize;
  }
  for (const at of positions.reverse()) turnInto(editor, at, target);
  // lines and items becoming a list join into one list rather than a list each
  const list = ['bulletList', 'orderedList', 'taskList', 'letteredList'].includes(target.kind);
  if (!list) return;
  // items of one list end up as lists beside each other where that list was
  const depth = ['bulletList', 'orderedList', 'taskList'].includes(parent.type.name)
    ? $start.depth - 1
    : $start.depth;
  const { state } = editor;
  const $parentAt = state.doc.resolve(Math.min(range.from, state.doc.content.size));
  if ($parentAt.depth < depth) return;
  const container = $parentAt.node(depth);
  const start = depth === 0 ? 0 : $parentAt.start(depth);
  const tr = state.tr;
  const joins: number[] = [];
  let offset = start;
  for (let index = 0; index < container.childCount - 1; index++) {
    const here = container.child(index);
    const next = container.child(index + 1);
    offset += here.nodeSize;
    const sameKind =
      here.type === next.type &&
      ['bulletList', 'orderedList', 'taskList'].includes(here.type.name) &&
      (here.attrs.type ?? null) === (next.attrs.type ?? null);
    if (sameKind) joins.push(offset);
  }
  for (const at of joins.reverse()) tr.join(at);
  if (tr.docChanged) editor.view.dispatch(tr);
}

// what a block is now, so the menu can tick it. a list item counts as its list
function currentKind(editor: Editor, pos: number): { kind: string; level: number | null } | null {
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return null;
  const name = node.type.name;
  if (name === 'heading') return { kind: 'heading', level: Number(node.attrs.level) || 1 };
  if (name === 'details') {
    const level = Number(node.firstChild?.attrs.level);
    return { kind: 'toggle', level: level >= 1 && level <= 6 ? level : null };
  }
  if (name === 'listItem' || name === 'taskItem') {
    const list = editor.state.doc.resolve(pos).parent;
    const lettered = list.type.name === 'orderedList' && list.attrs.type === 'a';
    return { kind: lettered ? 'letteredList' : list.type.name, level: null };
  }
  if (name === 'orderedList' && node.attrs.type === 'a') return { kind: 'letteredList', level: null };
  return { kind: name, level: null };
}

function columnBlockPreview(block: PmNode): string {
  const headings = [
    t('slash.items.h1.title'),
    t('slash.items.h2.title'),
    t('slash.items.h3.title'),
    t('slash.items.h4.title'),
    t('slash.items.h5.title'),
    t('slash.items.h6.title'),
  ];
  const name = block.type.name;
  const label =
    name === 'paragraph'
      ? block.content.size === 0
        ? t('editor.removeColumnEmptyParagraph')
        : t('slash.items.text.title')
      : name === 'heading'
        ? headings[Math.max(0, Math.min(5, Number(block.attrs.level) - 1))]!
        : name === 'bulletList'
          ? t('slash.items.bullet.title')
          : name === 'orderedList'
            ? block.attrs.type === 'a'
              ? t('slash.items.lettered.title')
              : t('slash.items.ordered.title')
            : name === 'taskList'
              ? t('slash.items.task.title')
              : name === 'blockquote'
                ? t('slash.items.quote.title')
                : name === 'codeBlock'
                  ? t('slash.items.code.title')
                  : name === 'blockMath'
                    ? t('slash.items.math.title')
                    : name === 'image'
                      ? t('slash.items.image.title')
                      : name === 'table'
                        ? t('slash.items.table.title')
                        : name === 'columns'
                          ? t('editor.columns')
                          : name;
  const text =
    block.textContent.trim() || (typeof block.attrs.alt === 'string' ? block.attrs.alt.trim() : '');
  const excerpt = text.replace(/\s+/g, ' ').slice(0, 72);
  const suffix = text.length > excerpt.length ? '…' : '';
  const blockId = typeof block.attrs.blockId === 'string' ? block.attrs.blockId : '';
  const hasOtherAttributes = Object.entries(block.attrs).some(
    ([key, value]) => key !== 'blockId' && value !== null && value !== undefined,
  );
  return [
    excerpt ? label + ': ' + excerpt + suffix : label,
    blockId ? '^' + blockId : '',
    hasOtherAttributes ? '(' + t('editor.removeColumnFormatted') + ')' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function columnRemovalPreview(column: PmNode): string {
  const blocks: PmNode[] = [];
  column.forEach((block) => blocks.push(block));
  const preview = blocks.slice(0, 3).map(columnBlockPreview);
  if (blocks.length > preview.length)
    preview.push(t('editor.removeColumnMore', { count: blocks.length - preview.length }));
  return preview.join('; ');
}

function insertParagraphFromMenu(
  editor: Editor,
  target: ParagraphInsertionTarget,
  isOwner: () => boolean,
  expectedDoc: PmNode,
  expectedSelection: Editor['state']['selection'],
): boolean {
  if (editor.isDestroyed || !editor.isEditable || !editor.view.dom.isConnected) return false;
  const isCurrentTarget = () => {
    if (
      editor.isDestroyed ||
      !editor.isEditable ||
      !editor.view.dom.isConnected ||
      !isOwner() ||
      selectedTextBlocks(editor.state) !== null ||
      editor.state.doc !== expectedDoc ||
      editor.state.selection !== expectedSelection
    ) {
      return false;
    }
    const current = paragraphInsertionTargetAt(editor.state, target.position, target.side);
    return Boolean(
      current &&
      current.node === target.node &&
      current.parent === target.parent &&
      current.index === target.index &&
      current.at === target.at,
    );
  };
  if (!isCurrentTarget()) return false;

  const transaction = createParagraphInsertionTransaction(editor.state, target);
  if (!transaction || !isCurrentTarget()) return false;
  editor.view.dispatch(transaction);
  if (editor.isDestroyed || !editor.view.dom.isConnected) return true;
  editor.view.dispatch(closeHistory(editor.state.tr));
  if (
    !editor.isDestroyed &&
    editor.view.dom.isConnected &&
    isOwner() &&
    !getUi().dialog &&
    !getUi().confirm &&
    !getUi().palette
  ) {
    editor.view.focus();
  }
  return true;
}

function removeColumnFromMenu(editor: Editor, position: number, target: ColumnRemovalTarget): void {
  if (editor.isDestroyed || !editor.isEditable) return;
  const expectedDoc = editor.state.doc;
  const expectedSelection = editor.state.selection;
  const isCurrentTarget = () => {
    if (
      editor.isDestroyed ||
      !editor.isEditable ||
      editor.state.doc !== expectedDoc ||
      editor.state.selection !== expectedSelection
    ) {
      return false;
    }
    const current = columnRemovalTargetAt(editor.state, position);
    return Boolean(
      current &&
      current.columnsPosition === target.columnsPosition &&
      current.index === target.index &&
      current.columns === target.columns &&
      current.column === target.column,
    );
  };
  if (!isCurrentTarget()) return;

  if (isDefaultEmptyColumn(target.column)) {
    const transaction = createPreservingColumnRemovalTransaction(editor.state, target);
    if (!transaction) return;
    editor.view.dispatch(transaction);
    editor.view.dispatch(closeColumnWidthResizeHistory(editor.state.tr));
    editor.view.focus();
    return;
  }

  // Refuse this action before opening a confirmation when Markdown cannot represent the projection.
  const transaction = createPreservingColumnRemovalTransaction(editor.state, target);
  if (!transaction) return;

  const destination =
    target.columns.childCount === 2
      ? t('editor.removeColumnAfterSurvivor')
      : t('editor.removeColumnAfterGroup');
  let invalidated = false;
  let accepted = false;
  let disposed = false;
  let observer: MutationObserver | null = null;
  let stopUi = () => {};
  const flushEditabilityChanges = () => {
    const records = observer?.takeRecords() ?? [];
    if (
      records.some(
        (record) => record.attributeName === 'contenteditable' && record.oldValue?.toLowerCase() === 'false',
      ) ||
      !editor.isEditable
    ) {
      invalidated = true;
    }
  };
  const cleanupConfirmation = () => {
    if (disposed) return;
    flushEditabilityChanges();
    disposed = true;
    observer?.disconnect();
    observer = null;
    stopUi();
    stopUi = () => {};
    editor.off('transaction', onEditorTransaction);
    editor.off('update', onEditorUpdate);
    editor.off('destroy', onEditorDestroy);
  };
  const invalidate = () => {
    invalidated = true;
    cleanupConfirmation();
    if (getUi().confirm === confirmation) closeConfirm();
  };
  const onEditorTransaction = () => {
    if (editor.state.doc !== expectedDoc || editor.state.selection !== expectedSelection) invalidate();
  };
  const onEditorUpdate = () => {
    if (!editor.isEditable) invalidate();
  };
  const onEditorDestroy = () => {
    invalidated = true;
    cleanupConfirmation();
    if (getUi().confirm === confirmation) closeConfirm();
  };
  const commit = (afterDialogClose = false) => {
    flushEditabilityChanges();
    if (!accepted || getUi().confirm !== null || invalidated || !isCurrentTarget()) {
      cleanupConfirmation();
      if (getUi().confirm === confirmation) closeConfirm();
      return;
    }
    cleanupConfirmation();
    if (getUi().confirm === confirmation) closeConfirm();
    editor.view.dispatch(transaction);
    editor.view.dispatch(closeColumnWidthResizeHistory(editor.state.tr));
    const restoreEditorFocus = () => {
      const ui = getUi();
      if (
        editor.isDestroyed ||
        !editor.isEditable ||
        !editor.view.dom.isConnected ||
        ui.dialog !== null ||
        ui.confirm !== null ||
        Boolean(document.activeElement?.closest('[role="dialog"]'))
      ) {
        return;
      }
      editor.view.focus();
    };
    if (afterDialogClose) requestAnimationFrame(restoreEditorFocus);
    else restoreEditorFocus();
  };
  const confirmation: Confirm = {
    title: t('editor.removeColumnConfirmTitle'),
    body: t('editor.removeColumnConfirmBody', {
      destination,
      preview: columnRemovalPreview(target.column),
    }),
    confirmLabel: t('editor.removeColumnConfirmButton'),
    danger: true,
    onAccept: () => {
      if (getUi().confirm !== confirmation) {
        invalidated = true;
        cleanupConfirmation();
        return false;
      }
      flushEditabilityChanges();
      if (invalidated || !isCurrentTarget()) {
        invalidate();
        return false;
      }
      accepted = true;
      return true;
    },
    onConfirm: () => commit(true),
    onCancel: () => {
      invalidated = true;
      cleanupConfirmation();
    },
  };
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((records) => {
      const wasRevoked = records.some(
        (record) => record.attributeName === 'contenteditable' && record.oldValue?.toLowerCase() === 'false',
      );
      if (wasRevoked || !editor.isEditable) invalidate();
    });
    observer.observe(editor.view.dom, {
      attributes: true,
      attributeFilter: ['contenteditable'],
      attributeOldValue: true,
    });
  }
  editor.on('transaction', onEditorTransaction);
  editor.on('update', onEditorUpdate);
  editor.on('destroy', onEditorDestroy);
  stopUi = subscribeUi(() => {
    if (getUi().confirm !== confirmation) {
      if (!accepted) invalidated = true;
      cleanupConfirmation();
    }
  });
  confirmAction(confirmation);
}

export function BlockMenu({
  editor,
  request,
  pageTitle,
  onClose,
  owner,
  isOwner = () => true,
  isOriginCurrent = isOwner,
}: {
  editor: Editor;
  request: BlockMenuRequest;
  pageTitle: string;
  onClose: () => void;
  owner?: BlockMenuOwner;
  isOwner?: () => boolean;
  // Unlike the mounted-menu owner, the editor origin remains valid after a menu action closes the menu.
  isOriginCurrent?: () => boolean;
}) {
  const expectedDoc = owner?.doc ?? editor.state.doc;
  const expectedSelection = owner?.selection ?? editor.state.selection;
  const picked = request.range ?? selectedBlocks(editor.state);
  const hasMultiBlockTextSelection = selectedTextBlocks(editor.state) !== null;
  const range = picked && request.pos >= picked.from && request.pos < picked.to ? picked : null;
  const turn = (target: TurnTarget) => () =>
    range ? turnBlocks(editor, range, target) : turnInto(editor, request.pos, target);
  const current = range ? null : currentKind(editor, request.pos);
  const is = (kind: string, level: number | null = null) =>
    current !== null && current.kind === kind && current.level === level;
  const block = editor.state.doc.nodeAt(request.pos);
  const imageFileId = block?.type.name === 'image' ? block.attrs.fileId : null;
  const imageSrc = block?.type.name === 'image' ? block.attrs.src : null;
  const route = activeRoute();
  const imagePageId = owner?.pageId ?? (route.name === 'page' ? route.id : null);
  const workspaceGeneration = owner?.generation ?? getWorkspaceSessionGeneration();
  const captionCandidateKey = JSON.stringify([
    imagePageId,
    request.pos,
    imageFileId,
    imageSrc,
    block?.type.name === 'image' ? block.attrs : null,
    workspaceGeneration,
  ]);
  const [captionCandidate, setCaptionCandidate] = useState<{ key: string; ready: boolean } | null>(null);
  const canEditImageCaption = captionCandidate?.key === captionCandidateKey && captionCandidate.ready;
  useEffect(() => {
    let cancelled = false;
    if (
      !editor.isEditable ||
      block?.type.name !== 'image' ||
      typeof imageFileId !== 'string' ||
      !imagePageId
    )
      return () => {
        cancelled = true;
      };

    let session: ReturnType<typeof getSession>;
    try {
      session = owner?.session ?? getSession();
    } catch {
      return () => {
        cancelled = true;
      };
    }
    const generation = owner?.generation ?? getWorkspaceSessionGeneration();
    const rawImagePath = session.currentFileId(imageFileId);
    const imagePath = validateVaultFilePath(rawImagePath);
    const pagePath = session.pathOf(imagePageId);
    if (!imagePath.ok || !isImagePath(imagePath.value) || !pagePath || !/\.md$/i.test(pagePath))
      return () => {
        cancelled = true;
      };

    const isCurrent = () => {
      const live = editor.state.doc.nodeAt(request.pos);
      return (
        !cancelled &&
        !editor.isDestroyed &&
        isOwner() &&
        !session.isClosed &&
        isCurrentWorkspaceSession(session, generation) &&
        live?.type.name === 'image' &&
        live.attrs.fileId === imageFileId &&
        live.attrs.src === imageSrc
      );
    };
    void session
      .hasVaultFile(imagePath.value)
      .then((exists) => {
        if (
          !exists ||
          !isCurrent() ||
          !canSerializeImageCaption(
            pagePath,
            imagePath.value,
            block.attrs as Record<string, unknown>,
          )
        )
          return;
        if (isCurrent()) setCaptionCandidate({ key: captionCandidateKey, ready: true });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    block,
    captionCandidateKey,
    editor,
    imageFileId,
    imagePageId,
    imageSrc,
    isOwner,
    owner,
    request.pos,
  ]);
  // pictures, dividers and other blocks without words have no colour to change
  const colourable = range !== null || (block !== null && block.textContent.trim() !== '');
  // words in lines and headings can be set left, in the middle, right or across the line, also in a list
  let alignable = range !== null;
  if (block && !range)
    block.descendants((node) => {
      if (node.type.name === 'paragraph' || node.type.name === 'heading') alignable = true;
      return !alignable;
    });
  if (block && (block.type.name === 'paragraph' || block.type.name === 'heading')) alignable = true;
  const alignment = range ? null : textAlignAt(editor, request.pos);
  const blockPositions = () => {
    if (!range) return [request.pos];
    // the picked blocks side by side, items of a list when only some of its items were picked
    const positions: number[] = [];
    const $start = editor.state.doc.resolve(range.from);
    const parent = $start.parent;
    let pos = range.from;
    for (let index = $start.index(); index < parent.childCount && pos < range.to; index++) {
      positions.push(pos);
      pos += parent.child(index).nodeSize;
    }
    return positions;
  };
  const canSetCustomBlockBackground = blockPositions().every((pos) =>
    supportsCustomBlockBackground(editor.state.doc, pos),
  );
  const background = range
    ? null
    : validEditorColor(editor.state.doc.nodeAt(request.pos)?.attrs.backgroundColor);
  const colorTargetIsCurrent = () => {
    if (
      editor.isDestroyed ||
      !editor.isEditable ||
      !editor.view.dom.isConnected ||
      editor.state.doc !== expectedDoc ||
      !editor.state.selection.eq(expectedSelection)
    )
      return false;
    if (!isOriginCurrent()) return false;
    if (!owner) return isOwner();
    const route = activeRoute();
    return Boolean(
      owner.editor === editor &&
      owner.doc === expectedDoc &&
      owner.selection.eq(expectedSelection) &&
      !owner.session.isClosed &&
      !owner.session.isMutationFenced &&
      getWorkspaceSessionGeneration() === owner.generation &&
      isCurrentWorkspaceSession(owner.session, owner.generation) &&
      isPageEditorInsertionContextCurrent(editor, owner.peer) &&
      targetPane() === owner.paneId &&
      tabIdForPane(owner.paneId) === owner.tabId &&
      route.name === 'page' &&
      route.id === owner.pageId,
    );
  };
  const columnRemoval = range ? null : columnRemovalTargetAt(editor.state, request.pos);
  const canRemoveColumn = Boolean(
    editor.isEditable &&
    columnRemoval &&
    createPreservingColumnRemovalTransaction(editor.state, columnRemoval),
  );
  const paragraphInsertions: MenuEntry[] =
    picked || hasMultiBlockTextSelection
      ? []
      : (['before', 'after'] as const).flatMap((side) => {
          const target = paragraphInsertionTargetAt(editor.state, request.pos, side);
          if (!editor.isEditable || !target) return [];
          return [
            {
              label: t(side === 'before' ? 'editor.insertParagraphBefore' : 'editor.insertParagraphAfter'),
              icon: Pilcrow,
              onSelect: () => {
                if (owner && (owner.editor !== editor || owner.request !== request)) return;
                insertParagraphFromMenu(editor, target, isOwner, expectedDoc, expectedSelection);
              },
            },
          ];
        });
  const entries: MenuEntry[] = [
    ...paragraphInsertions,
    ...(paragraphInsertions.length > 0 ? [{ separator: true as const }] : []),
    { heading: t('editor.turnInto') },
    {
      label: t('slash.items.text.title'),
      icon: Pilcrow,
      checked: is('paragraph'),
      onSelect: turn({ kind: 'paragraph' }),
    },
    ...([Heading1, Heading2, Heading3, Heading4, Heading5, Heading6] as const).map((icon, index) => {
      const level = (index + 1) as 1 | 2 | 3 | 4 | 5 | 6;
      return {
        label: t(`slash.items.h${level}.title`),
        icon,
        checked: is('heading', level),
        onSelect: turn({ kind: 'heading', level }),
      };
    }),
    {
      label: t('slash.items.bullet.title'),
      icon: List,
      checked: is('bulletList'),
      onSelect: turn({ kind: 'bulletList' }),
    },
    {
      label: t('slash.items.ordered.title'),
      icon: ListOrdered,
      checked: is('orderedList'),
      onSelect: turn({ kind: 'orderedList' }),
    },
    {
      label: t('slash.items.lettered.title'),
      icon: ListLettered,
      checked: is('letteredList'),
      onSelect: turn({ kind: 'letteredList' }),
    },
    {
      label: t('slash.items.task.title'),
      icon: ListChecks,
      checked: is('taskList'),
      onSelect: turn({ kind: 'taskList' }),
    },
    {
      label: t('slash.items.toggle.title'),
      icon: ChevronRight,
      checked: is('toggle'),
      onSelect: turn({ kind: 'toggle' }),
    },
    {
      label: t('editor.toggleHeadings'),
      icon: ChevronRight,
      checked: current?.kind === 'toggle' && current.level !== null,
      submenu: ([1, 2, 3, 4, 5, 6] as const).map((level) => ({
        label: t(`slash.items.toggleH${level}.title`),
        icon: ChevronRight,
        checked: is('toggle', level),
        onSelect: turn({ kind: 'toggle', level }),
      })),
    },
    {
      label: t('slash.items.quote.title'),
      icon: Quote,
      checked: is('blockquote'),
      onSelect: turn({ kind: 'blockquote' }),
    },
    {
      label: t('editor.callout'),
      icon: Info,
      checked: is('callout'),
      onSelect: turn({ kind: 'callout' }),
    },
    {
      label: t('slash.items.code.title'),
      icon: Code2,
      checked: is('codeBlock'),
      onSelect: turn({ kind: 'codeBlock' }),
    },
    {
      label: t('slash.items.math.title'),
      icon: Sigma,
      checked: is('blockMath'),
      onSelect: turn({ kind: 'equation' }),
    },
    {
      label: t('editor.columns'),
      icon: Columns3,
      submenu: ([2, 3, 4, 5, 6, 7] as const).map((count) => ({
        label: t(`slash.items.columns${count}.title`),
        icon: Columns3,
        onSelect: turn({ kind: 'columns', count }),
      })),
    },
    { separator: true },
    ...(alignable
      ? [
          {
            label: t('editor.alignText'),
            icon: ALIGN_ICONS[alignment ?? 'left'],
            submenu: TEXT_ALIGNS.map((align) => ({
              label: t(`editor.align.${align}`),
              icon: ALIGN_ICONS[align],
              checked: alignment === align,
              onSelect: () =>
                range
                  ? setTextAlign(editor, align, range.from, range.to)
                  : setTextAlign(
                      editor,
                      align,
                      request.pos,
                      request.pos + (editor.state.doc.nodeAt(request.pos)?.nodeSize ?? 1),
                    ),
            })),
          },
        ]
      : []),
    ...(colourable
      ? [
          {
            label: t('editor.colour'),
            icon: Palette,
            // the whole block takes the colour as its background, the words keep theirs
            submenu: [
              {
                label: t('editor.defaultBackground'),
                checked: !range && background === null,
                onSelect: () => setBlockBackground(editor, blockPositions(), null),
              },
              ...COLORS.map((color) => ({
                label: t('editor.colourBackground', { colour: colorLabel(color) }),
                icon: colourSwatch(color),
                checked: background === color,
                onSelect: () => setBlockBackground(editor, blockPositions(), color),
              })),
              ...(canSetCustomBlockBackground
                ? [
                    {
                      label: t('editor.customBlockBackgroundColor'),
                      icon: Palette,
                      checked: Boolean(background?.startsWith('#')),
                      onSelect: () => {
                        const positions = blockPositions();
                        const initialColor = background
                          ? background.startsWith('#')
                            ? background
                            : BACKGROUND_HEX[background as ColorName]
                          : BACKGROUND_HEX.yellow;
                        openDialog({
                          kind: 'hexColor',
                          title: t('editor.customBlockBackgroundColor'),
                          value: initialColor,
                          onSave: (color) => {
                            if (!colorTargetIsCurrent()) return;
                            setBlockBackground(editor, positions, color);
                          },
                          onCancel: () => {
                            requestAnimationFrame(() => {
                              if (!colorTargetIsCurrent() || document.querySelector('[role="dialog"]')) return;
                              editor.view.focus();
                            });
                          },
                        });
                      },
                    },
                  ]
                : []),
            ],
          },
          { separator: true as const },
        ]
      : []),
    // a block inside columns can move its whole column left or right among the others
    ...(() => {
      const column = range ? null : columnAt(editor.state, request.pos);
      if (!column) return [];
      return [
        ...(column.index > 0
          ? [
              {
                label: t('editor.moveColumnLeft'),
                icon: ArrowLeft,
                onSelect: () => moveColumn(editor.state, editor.view.dispatch, request.pos, column.index - 1),
              },
            ]
          : []),
        ...(column.index < column.columns.childCount - 1
          ? [
              {
                label: t('editor.moveColumnRight'),
                icon: ArrowRight,
                onSelect: () => moveColumn(editor.state, editor.view.dispatch, request.pos, column.index + 1),
              },
            ]
          : []),
        ...(canRemoveColumn && columnRemoval
          ? [
              {
                label: t('editor.removeColumn'),
                icon: Trash2,
                danger: true,
                onSelect: () => removeColumnFromMenu(editor, request.pos, columnRemoval),
              },
            ]
          : []),
      ];
    })(),
    {
      label: t('editor.moveUp'),
      icon: ArrowUp,
      shortcut: formatShortcut('Alt+Shift+↑'),
      onSelect: () => moveBlock(editor.state, editor.view.dispatch, -1),
    },
    {
      label: t('editor.moveDown'),
      icon: ArrowDown,
      shortcut: formatShortcut('Alt+Shift+↓'),
      onSelect: () => moveBlock(editor.state, editor.view.dispatch, 1),
    },
    ...(linkable(editor, request.pos)
      ? [
          {
            label: t('editor.copyLinkToBlock'),
            icon: Link2,
            onSelect: () => copyBlockLink(editor, request.pos, pageTitle),
          },
          {
            label: t('editor.synced.copy'),
            icon: RefreshCw,
            onSelect: () => copyBlockLink(editor, request.pos, pageTitle, true),
          },
        ]
      : []),
    {
      label: t('editor.duplicate'),
      icon: Copy,
      onSelect: () => {
        // the copy has no ^id, links to the block keep going to the original
        if (range) {
          const blocks: PmNode[] = [];
          editor.state.doc
            .slice(range.from, range.to)
            .content.forEach((block) => blocks.push(withoutBlockIds(block)));
          editor.view.dispatch(editor.state.tr.insert(range.to, blocks));
          clearBlockSelection(editor);
          return;
        }
        const node = editor.state.doc.nodeAt(request.pos);
        if (node)
          editor
            .chain()
            .focus()
            .insertContentAt(request.pos + node.nodeSize, withoutBlockIds(node).toJSON())
            .run();
      },
    },
    {
      label: t('editor.delete'),
      icon: Trash2,
      danger: true,
      onSelect: () => {
        if (range) {
          editor.chain().focus().deleteRange(range).run();
          return;
        }
        const node = editor.state.doc.nodeAt(request.pos);
        if (node)
          editor
            .chain()
            .focus()
            .deleteRange({ from: request.pos, to: request.pos + node.nodeSize })
            .run();
      },
    },
  ];
  const blockType = editor.state.doc.nodeAt(request.pos)?.type.name;
  const fileId = editor.state.doc.nodeAt(request.pos)?.attrs.fileId as string | null | undefined;
  const vault = desktop?.vault;
  // a line showing another page can leave out that page's title
  const line = editor.state.doc.nodeAt(request.pos);
  let embedsPage = false;
  if (line?.type.name === 'paragraph')
    line.forEach((child) => {
      if (child.type.name === 'pageLink' && child.attrs.embed === true) embedsPage = true;
    });
  if (line && embedsPage) {
    entries.unshift(
      {
        label: t('editor.showEmbedTitle'),
        icon: Heading,
        checked: line.attrs.embedTitle !== false,
        onSelect: () =>
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(request.pos, undefined, {
              ...line.attrs,
              embedTitle: line.attrs.embedTitle === false ? null : false,
            }),
          ),
      },
      { separator: true },
    );
  }
  // an html block can draw what it makes, beside or in place of its code
  if (line?.type.name === 'codeBlock' && line.attrs.language === 'html') {
    entries.unshift(
      {
        label: t('editor.showPreview'),
        icon: Eye,
        checked: line.attrs.preview === true,
        onSelect: () =>
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(request.pos, undefined, {
              ...line.attrs,
              preview: line.attrs.preview === true ? null : true,
            }),
          ),
      },
      { separator: true },
    );
  }
  if (blockType === 'image') {
    // a picture narrower than the page can sit at either side or in the middle
    const current = editor.state.doc.nodeAt(request.pos)?.attrs.align ?? null;
    const align = (value: 'left' | 'right' | null, label: string, icon: LucideIcon): MenuEntry => ({
      label,
      icon,
      checked: current === value,
      onSelect: () => {
        const node = editor.state.doc.nodeAt(request.pos);
        if (node)
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(request.pos, undefined, { ...node.attrs, align: value }),
          );
      },
    });
    const dispatchImageAction = (name: string) => {
      const dom = editor.view.nodeDOM(request.pos);
      const image = editor.state.doc.nodeAt(request.pos);
      if (!(dom instanceof HTMLElement) || !imagePageId || image?.type.name !== 'image') return;
      let session: ReturnType<typeof getSession>;
      try {
        session = owner?.session ?? getSession();
      } catch {
        return;
      }
      const generation = owner?.generation ?? getWorkspaceSessionGeneration();
      const fileId = image.attrs.fileId;
      const src = image.attrs.src;
      const isCurrent = () => {
        try {
          const live = editor.state.doc.nodeAt(request.pos);
          return (
            !editor.isDestroyed &&
            editor.isEditable &&
            isOriginCurrent() &&
            !session.isClosed &&
            !session.isMutationFenced &&
            isCurrentWorkspaceSession(session, generation) &&
            Boolean(session.pathOf(imagePageId)) &&
            live === image &&
            live?.type.name === 'image' &&
            live.attrs.fileId === fileId &&
            live.attrs.src === src
          );
        } catch {
          return false;
        }
      };
      if (!isCurrent()) return;
      dom.dispatchEvent(
        new CustomEvent(name, {
          detail: { pageId: imagePageId, session, generation, isCurrent },
        }),
      );
    };
    entries.unshift(
      { heading: t('slash.items.image.title') },
      ...(editor.isEditable
        ? [
            {
              label: t('editor.replaceImage'),
              icon: RefreshCw,
              onSelect: () => dispatchImageAction('morrow:image-replace'),
            },
            ...(canEditImageCaption
              ? [
                  {
                    label: t('editor.editCaption'),
                    icon: MessageSquare,
                    onSelect: () => dispatchImageAction('morrow:image-caption'),
                  },
                ]
              : []),
            ...(fileId
              ? [
                  {
                    label: t('editor.crop.title'),
                    icon: Crop,
                    // the page's editor shows the cropping over the page
                    onSelect: () =>
                      editor.view.dom.dispatchEvent(new CustomEvent('morrow:crop', { detail: request.pos })),
                  },
                ]
              : []),
          ]
        : []),
      ...(fileId
        ? [
            { separator: true as const },
            { label: t('editor.copyImage'), icon: ImageIcon, onSelect: () => void copyImageFile(fileId) },
            { label: t('editor.saveACopy'), icon: Download, onSelect: () => void downloadFile(fileId) },
            ...(vault
              ? [
                  {
                    label: t('editor.openFile'),
                    icon: ExternalLink,
                    onSelect: () => void openVaultFile(fileId),
                  },
                  {
                    label: t('pageMenu.showInFolder'),
                    icon: FolderOpen,
                    onSelect: () => void vault.reveal(fileId),
                  },
                ]
              : []),
          ]
        : []),
      { separator: true },
      { heading: t('editor.alignPicture') },
      align('left', t('editor.alignLeft'), AlignLeft),
      align(null, t('editor.alignCentre'), AlignCenter),
      align('right', t('editor.alignRight'), AlignRight),
      { separator: true },
    );
  }
  if (blockType === 'callout') {
    const tone = (value: string, label: string): MenuEntry => ({
      label,
      icon: Info,
      checked: editor.state.doc.nodeAt(request.pos)?.attrs.tone === value,
      onSelect: () => {
        // the obsidian type follows the colour, so the icon and the file agree with what is shown
        editor
          .chain()
          .focus()
          .setNodeSelection(request.pos)
          .updateAttributes('callout', { tone: value, kind: value })
          .run();
      },
    });
    const callout = editor.state.doc.nodeAt(request.pos);
    const setIcon = (icon: string | null) =>
      editor.chain().focus().setNodeSelection(request.pos).updateAttributes('callout', { icon }).run();
    const hidden = callout?.attrs.icon === 'none';
    entries.unshift(
      { heading: t('editor.callout') },
      tone('note', t('editor.note')),
      tone('tip', t('editor.tip')),
      tone('warning', t('editor.warning')),
      tone('danger', t('editor.danger')),
      { separator: true },
      {
        label: t('editor.changeIcon'),
        icon: Smile,
        onSelect: () =>
          openDialog({
            kind: 'emoji',
            title: t('editor.calloutIcon'),
            current: hidden ? null : ((callout?.attrs.icon as string | null) ?? null),
            onPick: (icon) => setIcon(icon ?? 'none'),
          }),
      },
      hidden
        ? { label: t('editor.showIcon'), icon: Eye, onSelect: () => setIcon(null) }
        : { label: t('editor.removeIcon'), icon: EyeOff, onSelect: () => setIcon('none') },
      ...(callout?.attrs.title
        ? []
        : [
            {
              label: t('editor.addATitle'),
              icon: Type,
              onSelect: () => {
                editor.chain().setNodeSelection(request.pos).updateAttributes('callout', { title: '' }).run();
                // the menu hands focus back to the editor as it closes, the new title row takes it after
                setTimeout(() => {
                  const dom = editor.view.nodeDOM(request.pos);
                  if (dom instanceof HTMLElement)
                    dom.querySelector<HTMLInputElement>('.callout-title')?.focus();
                }, 50);
              },
            },
          ]),
      {
        separator: true,
      },
    );
  }
  const textual = turnable(editor, request.pos);
  const firstTurnInto = entries.findIndex(
    (entry) => 'heading' in entry && entry.heading === t('editor.turnInto'),
  );
  const afterTurnInto = entries.findIndex((entry, index) => index > firstTurnInto && 'separator' in entry);
  const shown = textual
    ? entries
    : entries.filter((_entry, index) => index < firstTurnInto || index > afterTurnInto);
  const guardEntries = (items: MenuEntry[]): MenuEntry[] =>
    items.map((entry) => {
      if ('submenu' in entry) return { ...entry, submenu: guardEntries(entry.submenu) };
      if ('onSelect' in entry)
        return {
          ...entry,
          onSelect: () => {
            if (isOwner()) entry.onSelect();
          },
        };
      return entry;
    });
  return (
    <Menu
      anchor={request.rect}
      entries={guardEntries(shown)}
      onClose={onClose}
      placement="left-start"
      label={t('editor.blockOptions')}
    />
  );
}
