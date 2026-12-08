import { Extension } from '@tiptap/core';
import type { Editor, Range } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import Suggestion, { exitSuggestion } from '@tiptap/suggestion';
import {
  CalendarDays,
  Columns2,
  Columns3,
  Columns4,
  ListTree,
  Workflow,
  ChevronRight,
  Highlighter,
  LayoutDashboard,
  Sigma,
  Table2,
  Code2,
  ImageIcon,
  Info,
  Paperclip,
  Heading1,
  Heading2,
  Heading,
  Heading3,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  Table,
  Clapperboard,
} from 'lucide-react';
import { ListLettered } from './icons';
import { foldText } from '../../core/search';
import { t } from '../i18n';
import type { TranslationKey } from '../i18n';
import { newId, pickFiles } from '../platform/files';
import { promptEmbed } from './PasteMenu';
import { editMathNear } from './Extras';
import { insertFiles } from './Media';
import type { MenuItem } from './SuggestionMenu';
import { renderSuggestion } from './SuggestionMenu';
import { listItemAtCursor, turnListItem } from './turnInto';
import type { TurnTarget } from './turnInto';
import { columnAnchorPlacement } from './Structure';
import type { NamedControlType, PageId } from '../../core/model';
import { requestNamedControlConfiguration } from './namedControlRequests';
import { subscribeWorkspaceSession } from '../workspace';
import {
  canInsertPageEditorTarget,
  canOfferPageEditorTarget,
  isPageEditorInsertionContextCurrent,
  pageEditorInsertionPeerFor,
} from './pageEditorCoordination';

interface BlockItem extends MenuItem {
  keywords: string;
  run: (editor: Editor, range: Range, options: SlashOptions) => void;
}

export interface SlashOptions {
  // makes a subpage of the open page and returns its id, used for databases and canvases
  createChild: (kind: 'database' | 'canvas') => string | null;
  hostPageId?: PageId;
  canCreateNamedControl?: (editor: Editor, pageId: PageId) => boolean;
}

const linkChild = (
  editor: Editor,
  range: Range,
  options: SlashOptions,
  kind: 'database' | 'canvas',
  embed = false,
) => {
  const id = options.createChild(kind);
  if (!id) return;
  const label = kind === 'database' ? 'Database' : 'Canvas';
  chain(editor, range)
    .insertContent([
      { type: 'pageLink', attrs: embed ? { id, label, embed: true } : { id, label } },
      { type: 'text', text: ' ' },
    ])
    .run();
};

import { pluginBlocks } from '../plugins/registry';
import { openBuiltinLinkedViewPicker } from '../dados/builtinDados';
import { SAMPLE_BASE } from './bases';

const SAMPLE_DIAGRAM = `flowchart LR
  Idea --> Draft --> Review
  Review -->|changes| Draft
  Review --> Done`;

const chain = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);

const NAMED_CONTROL_ITEM_IDS = new Set([
  'namedControl',
  'namedControlNumber',
  'namedControlSlider',
  'namedControlScale',
  'namedControlProgress',
  'namedControlCheckbox',
  'namedControlDate',
  'namedControlDateRange',
  'namedControlSelect',
  'namedControlMultiSelect',
  'namedControlRelation',
]);

const namedControlNameKeys = {
  text: 'controls.defaultName',
  number: 'controls.numberName',
  slider: 'controls.sliderName',
  scale: 'controls.scaleName',
  progress: 'controls.progressName',
  checkbox: 'controls.checkboxName',
  date: 'controls.dateName',
  dateRange: 'controls.dateRangeName',
  select: 'controls.selectName',
  multiSelect: 'controls.multiSelectName',
  relation: 'controls.relationName',
} as const satisfies Record<NamedControlType, TranslationKey>;

function isNamedControlItem(item: Pick<MenuItem, 'id'>): boolean {
  return NAMED_CONTROL_ITEM_IDS.has(item.id);
}

function isCalculatedResultItem(item: Pick<MenuItem, 'id'>): boolean {
  return item.id === 'calculatedResult';
}

function namedControlItem(
  id: string,
  type: NamedControlType,
  title: string,
  description: string,
  keywords: string,
): BlockItem {
  return {
    id,
    title,
    description,
    icon: Sigma,
    keywords,
    run: (editor, range, options) => {
      const pageId = options.hostPageId;
      if (!pageId || !options.canCreateNamedControl?.(editor, pageId)) return;
      const controlId = newId();
      requestNamedControlConfiguration(editor, pageId, controlId, { type });
      chain(editor, range)
        .insertContent({
          type: 'namedControl',
          attrs: { controlId, pageId, label: t(namedControlNameKeys[type]), provisional: true },
        })
        .run();
    },
  };
}

function calculatedResultItem(): BlockItem {
  return {
    id: 'calculatedResult',
    title: 'Formula result',
    description: 'Insert an inline formula and show its calculated value.',
    icon: Sigma,
    keywords: 'formula result calculation inline value expression',
    run: (editor, range, options) => {
      const pageId = options.hostPageId;
      if (
        !pageId ||
        !options.canCreateNamedControl?.(editor, pageId) ||
        !calculatedResultRangeEligible(editor, range)
      )
        return;
      chain(editor, range)
        .insertContent({
          type: 'calculatedResult',
          attrs: {
            resultId: newId(),
            pageId,
            name: '',
            formula: '',
            bindings: [],
            outputType: 'auto',
            format: {},
            provisional: true,
          },
        })
        .run();
    },
  };
}

const insertColumns = (editor: Editor, range: Range, count: number): void => {
  const $from = editor.state.doc.resolve(range.from);
  const $to = editor.state.doc.resolve(range.to);
  if ($from.parent !== $to.parent || !$from.parent.isTextblock) return;
  if (columnAnchorPlacement($from.parent, $from.parentOffset, $to.parentOffset) === 'reject') return;
  chain(editor, range).setColumns(count).run();
};

// in the first line of a list item a block command changes only that item, the rest of the list stays.
// asking a list item for the list it is already in is left to the usual toggle, which takes it out
const turnItem = (editor: Editor, range: Range, target: TurnTarget): boolean => {
  const item = listItemAtCursor(editor);
  if (item === null) return false;
  const list = editor.state.doc.resolve(item).parent.type.name;
  const kind =
    list === 'orderedList' && editor.state.doc.resolve(item).parent.attrs.type === 'a'
      ? 'letteredList'
      : list;
  if (kind === target.kind) return false;
  chain(editor, range).run();
  turnListItem(editor, item, target);
  return true;
};

export const BLOCK_ITEMS: BlockItem[] = [
  {
    id: 'text',
    title: 'Text',
    description: 'Plain paragraph',
    icon: Pilcrow,
    keywords: 'paragraph plain',
    run: (e, r) => turnItem(e, r, { kind: 'paragraph' }) || chain(e, r).setParagraph().run(),
  },
  {
    id: 'h1',
    title: 'Heading 1',
    description: 'Large section heading',
    icon: Heading1,
    hint: '#',
    keywords: 'title h1',
    run: (e, r) =>
      turnItem(e, r, { kind: 'heading', level: 1 }) || chain(e, r).setHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    title: 'Heading 2',
    description: 'Medium heading',
    icon: Heading2,
    hint: '##',
    keywords: 'subtitle h2',
    run: (e, r) =>
      turnItem(e, r, { kind: 'heading', level: 2 }) || chain(e, r).setHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    title: 'Heading 3',
    description: 'Small heading',
    icon: Heading3,
    hint: '###',
    keywords: 'h3',
    run: (e, r) =>
      turnItem(e, r, { kind: 'heading', level: 3 }) || chain(e, r).setHeading({ level: 3 }).run(),
  },
  ...([4, 5, 6] as const).map((level) => ({
    id: `h${level}`,
    title: `Heading ${level}`,
    description: 'A smaller heading, for deeper sections',
    icon: Heading,
    hint: '#'.repeat(level),
    keywords: `h${level} subheading`,
    run: (e: Editor, r: Range) =>
      turnItem(e, r, { kind: 'heading', level }) || chain(e, r).setHeading({ level }).run(),
  })),
  {
    id: 'bullet',
    title: 'Bulleted list',
    description: 'Simple list',
    icon: List,
    hint: '-',
    keywords: 'unordered ul bullet',
    run: (e, r) => turnItem(e, r, { kind: 'bulletList' }) || chain(e, r).toggleBulletList().run(),
  },
  {
    id: 'ordered',
    title: 'Numbered list',
    description: 'List with numbers',
    icon: ListOrdered,
    hint: '1.',
    keywords: 'ordered ol',
    run: (e, r) => turnItem(e, r, { kind: 'orderedList' }) || chain(e, r).toggleOrderedList().run(),
  },
  {
    id: 'lettered',
    title: 'Lettered list',
    description: 'List counted a, b, c',
    icon: ListLettered,
    hint: 'a.',
    keywords: 'alphabetical letters outline abc',
    run: (e, r) =>
      turnItem(e, r, { kind: 'letteredList' }) ||
      chain(e, r).toggleOrderedList().updateAttributes('orderedList', { type: 'a' }).run(),
  },
  {
    id: 'task',
    title: 'Checklist',
    description: 'Track tasks',
    icon: ListChecks,
    hint: '[ ]',
    keywords: 'todo task checkbox',
    run: (e, r) => turnItem(e, r, { kind: 'taskList' }) || chain(e, r).toggleTaskList().run(),
  },
  {
    id: 'quote',
    title: 'Quote',
    description: 'Quotation or callout',
    icon: Quote,
    hint: '"',
    keywords: 'blockquote citation',
    run: (e, r) => turnItem(e, r, { kind: 'blockquote' }) || chain(e, r).setBlockquote().run(),
  },
  {
    id: 'code',
    title: 'Code block',
    description: 'Monospaced code',
    icon: Code2,
    hint: '```',
    keywords: 'snippet pre',
    run: (e, r) => turnItem(e, r, { kind: 'codeBlock' }) || chain(e, r).setCodeBlock().run(),
  },
  {
    id: 'divider',
    title: 'Divider',
    description: 'Horizontal line',
    icon: Minus,
    hint: '---',
    keywords: 'hr rule separator line',
    run: (e, r) => chain(e, r).setHorizontalRule().run(),
  },
  {
    id: 'callout',
    title: 'Callout',
    description: 'Highlighted note',
    icon: Info,
    keywords: 'note tip warning aside alert',
    run: (e, r) => chain(e, r).setCallout().run(),
  },
  {
    id: 'toggle',
    title: 'Toggle',
    description: 'Content that folds away',
    icon: ChevronRight,
    hint: '>',
    keywords: 'details collapse fold accordion',
    run: (e, r) => turnItem(e, r, { kind: 'toggle' }) || chain(e, r).setDetails().run(),
  },
  ...([1, 2, 3, 4, 5, 6] as const).map((level) => ({
    id: `toggleH${level}`,
    title: `Toggle heading ${level}`,
    description: 'A heading that folds its section away',
    icon: ChevronRight,
    keywords: `toggle heading h${level} collapse fold section`,
    run: (e: Editor, r: Range) => {
      if (turnItem(e, r, { kind: 'toggle', level })) return;
      chain(e, r)
        .setDetails()
        .command(({ tr }) => {
          // the title is the line the cursor is now on
          const { $from } = tr.selection;
          if ($from.parent.type.name !== 'detailsSummary') return false;
          tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, level });
          // open, so enter after the title goes into the section
          const details = $from.node(-1);
          tr.setNodeMarkup($from.before(-1), undefined, { ...details.attrs, open: true });
          return true;
        })
        .run();
    },
  })),
  {
    id: 'image',
    title: 'Image',
    description: 'Picture from your computer',
    icon: ImageIcon,
    keywords: 'picture photo upload',
    run: (e, r) => {
      chain(e, r).run();
      void pickFiles('image/*', true).then((files) => insertFiles(e, files));
    },
  },
  {
    id: 'file',
    title: 'File',
    description: 'Attach any file',
    icon: Paperclip,
    keywords: 'attachment upload pdf document',
    run: (e, r) => {
      chain(e, r).run();
      void pickFiles('', true).then((files) => insertFiles(e, files));
    },
  },
  {
    id: 'table',
    title: 'Table',
    description: 'Rows and columns',
    icon: Table,
    keywords: 'grid spreadsheet',
    run: (e, r) => chain(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'math',
    title: 'Equation block',
    description: 'Display maths in LaTeX',
    icon: Sigma,
    hint: '$$',
    keywords: 'math equation latex katex tex formula',
    run: (e, r) => {
      chain(e, r)
        .insertContent({ type: 'blockMath', attrs: { latex: '' } })
        .run();
      // the formula opens for typing straight away
      editMathNear(e, r.from);
    },
  },
  {
    id: 'inlineMath',
    title: 'Equation inline',
    description: 'Maths inside a sentence',
    icon: Sigma,
    hint: '$…$',
    keywords: 'math equation latex inline',
    // inserted at the slash itself, then opened for typing like a block formula
    run: (e, r) => {
      chain(e, r)
        .insertContent({ type: 'inlineMath', attrs: { latex: '' } })
        .run();
      editMathNear(e, r.from);
    },
  },
  {
    id: 'highlight',
    title: 'Highlight',
    description: 'Mark text to find it again',
    icon: Highlighter,
    hint: '==',
    keywords: 'mark marker yellow',
    run: (e, r) => chain(e, r).toggleHighlight().run(),
  },
  {
    id: 'database',
    title: 'Database',
    description: 'Table, board and calendar of pages',
    icon: Table2,
    keywords: 'collection kanban board calendar gallery table',
    run: (e, r, options) => linkChild(e, r, options, 'database'),
  },
  {
    id: 'canvas',
    title: 'Canvas',
    description: 'Cards and arrows on a whiteboard',
    icon: LayoutDashboard,
    keywords: 'whiteboard board diagram mind map',
    run: (e, r, options) => linkChild(e, r, options, 'canvas'),
  },
  {
    id: 'inlineDatabase',
    title: 'Inline database',
    description: 'A database shown right on this page',
    icon: Table2,
    keywords: 'inline table board embedded view',
    run: (e, r, options) => linkChild(e, r, options, 'database', true),
  },
  {
    id: 'linkedView',
    title: 'Linked database view',
    description: 'Embed a view of an existing database',
    icon: Table2,
    keywords: 'linked view database embed polaris dados',
    run: (e, r) => {
      chain(e, r).run();
      openBuiltinLinkedViewPicker({ editor: e });
    },
  },
  {
    id: 'inlineCanvas',
    title: 'Inline canvas',
    description: 'A whiteboard shown right on this page',
    icon: LayoutDashboard,
    keywords: 'inline whiteboard drawing sketch embedded board',
    run: (e, r, options) => linkChild(e, r, options, 'canvas', true),
  },
  {
    id: 'columns2',
    title: '2 columns',
    description: 'Put blocks side by side',
    icon: Columns2,
    keywords: 'columns layout side by side split',
    run: (e, r) => chain(e, r).setColumns(2).run(),
  },
  {
    id: 'columns3',
    title: '3 columns',
    description: 'Three blocks side by side',
    icon: Columns3,
    keywords: 'columns layout side by side split',
    run: (e, r) => chain(e, r).setColumns(3).run(),
  },
  {
    id: 'columns4',
    title: '4 columns',
    description: 'Four blocks side by side',
    icon: Columns4,
    keywords: 'columns layout side by side split wide',
    run: (e, r) => chain(e, r).setColumns(4).run(),
  },
  {
    id: 'columns5',
    title: '5 columns',
    description: 'Five blocks side by side',
    icon: Columns4,
    keywords: 'columns layout side by side split wide',
    run: (e, r) => chain(e, r).setColumns(5).run(),
  },
  {
    id: 'columns6',
    title: '6 columns',
    description: 'Six blocks side by side',
    icon: Columns4,
    keywords: 'columns layout side by side split wide',
    run: (e, r) => insertColumns(e, r, 6),
  },
  {
    id: 'columns7',
    title: '7 columns',
    description: 'Seven blocks side by side',
    icon: Columns4,
    keywords: 'columns layout side by side split wide',
    run: (e, r) => insertColumns(e, r, 7),
  },
  {
    id: 'toc',
    title: 'Table of contents',
    description: 'Every heading on this page',
    icon: ListTree,
    keywords: 'toc outline contents headings index',
    run: (e, r) => chain(e, r).insertContent({ type: 'tableOfContents' }).run(),
  },
  {
    id: 'base',
    title: 'Base',
    description: 'A live table of pages, like Obsidian Bases',
    icon: Table2,
    keywords: 'base bases obsidian query dataview view filter pages table cards',
    run: (e, r) =>
      chain(e, r)
        .insertContent({
          type: 'codeBlock',
          attrs: { language: 'base' },
          content: [{ type: 'text', text: SAMPLE_BASE }],
        })
        .run(),
  },
  {
    id: 'diagram',
    title: 'Diagram',
    description: 'Flowcharts and more with Mermaid',
    icon: Workflow,
    keywords: 'mermaid flowchart sequence gantt chart graph uml',
    run: (e, r) =>
      chain(e, r)
        .insertContent({
          type: 'codeBlock',
          attrs: { language: 'mermaid' },
          content: [{ type: 'text', text: SAMPLE_DIAGRAM }],
        })
        .run(),
  },
  {
    id: 'date',
    title: 'Date',
    description: 'Mention a day, like @tomorrow',
    icon: CalendarDays,
    hint: '@',
    keywords: 'date day today tomorrow reminder mention due',
    run: (e, r) => chain(e, r).insertContent('@').run(),
  },
  {
    id: 'embedMedia',
    title: 'Embed',
    description: 'A website, a YouTube video, or a picture, sound, video or folder on this computer',
    icon: Clapperboard,
    keywords: 'youtube video audio sound music picture folder path local file embed website iframe web',
    run: (e, r) => {
      chain(e, r).run();
      promptEmbed(e);
    },
  },
  {
    id: 'embed',
    title: 'Embed a page',
    description: 'Show another page inside this one',
    icon: Link2,
    hint: '![[',
    keywords: 'transclude include synced block mirror',
    run: (e, r) => chain(e, r).insertContent('![[').run(),
  },
  {
    id: 'link',
    title: 'Link to page',
    description: 'Mention another page',
    icon: Link2,
    hint: '[[',
    keywords: 'mention reference wiki',
    run: (e, r) => chain(e, r).insertContent('[[').run(),
  },
  namedControlItem(
    'namedControl',
    'text',
    'Text control',
    'Insert a named text field',
    'control named input field text value email default clear reset',
  ),
  namedControlItem(
    'namedControlNumber',
    'number',
    'Number control',
    'Insert a named number field',
    'control number numeric amount min max step default clear reset',
  ),
  namedControlItem(
    'namedControlSlider',
    'slider',
    'Slider control',
    'Insert a named slider',
    'control slider range number min max step default clear reset',
  ),
  namedControlItem(
    'namedControlScale',
    'scale',
    'Scale control',
    'Insert a named numeric scale',
    'control scale rating stars number min max step default clear reset',
  ),
  namedControlItem(
    'namedControlProgress',
    'progress',
    'Progress control',
    'Insert a named numeric progress control',
    'control progress completion percent number min max step default clear reset',
  ),
  namedControlItem(
    'namedControlCheckbox',
    'checkbox',
    'Checkbox control',
    'Insert a named checkbox',
    'control checkbox boolean true false default clear reset',
  ),
  namedControlItem(
    'namedControlDate',
    'date',
    'Date control',
    'Insert a named date field',
    'control date calendar day default clear reset',
  ),
  namedControlItem(
    'namedControlDateRange',
    'dateRange',
    'Date range control',
    'Insert a named date range',
    'control date range dates interval today last seven days month next seven custom default reset clear',
  ),
  namedControlItem(
    'namedControlSelect',
    'select',
    'Select control',
    'Insert a named choice field',
    'control select choice option dropdown value default clear reset',
  ),
  namedControlItem(
    'namedControlMultiSelect',
    'multiSelect',
    'Multi-select control',
    'Insert a named multiple choice field',
    'control multiselect multiple choice options values default clear reset',
  ),
  namedControlItem(
    'namedControlRelation',
    'relation',
    'Relation control',
    'Insert a named related record field',
    'control relation database table record row reference link default clear reset',
  ),
  calculatedResultItem(),
];

export function getLocalizedBlocks(): BlockItem[] {
  return [...BLOCK_ITEMS.map(localized), ...pluginBlocks()];
}

function localized(item: BlockItem): BlockItem {
  const titleKey = `slash.items.${item.id}.title` as TranslationKey;
  const descKey = `slash.items.${item.id}.description` as TranslationKey;
  const kwKey = `slash.items.${item.id}.keywords` as TranslationKey;
  const title = t(titleKey);
  const description = t(descKey);
  const localizedKw = t(kwKey);
  const keywords =
    localizedKw && localizedKw !== kwKey ? `${item.keywords ?? ''} ${localizedKw}` : item.keywords;
  return {
    ...item,
    title: title && title !== titleKey ? title : item.title,
    description: description && description !== descKey ? description : item.description,
    keywords,
  };
}

// the groups the menu shows before you type, in this order
const SECTIONS: Array<[string, string[], TranslationKey]> = [
  [
    'basic',
    [
      'text',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'bullet',
      'ordered',
      'lettered',
      'task',
      'toggle',
      'toggleH1',
      'toggleH2',
      'toggleH3',
      'toggleH4',
      'toggleH5',
      'toggleH6',
      'quote',
      'callout',
      'divider',
      'code',
    ],
    'slash.sections.basic',
  ],
  ['media', ['image', 'file', 'embedMedia'], 'slash.sections.media'],
  [
    'layout',
    ['columns2', 'columns3', 'columns4', 'columns5', 'columns6', 'columns7', 'table', 'toc'],
    'slash.sections.layout',
  ],
  [
    'pagesAndData',
    [
      'link',
      'embed',
      'date',
      'database',
      'inlineDatabase',
      'linkedView',
      'canvas',
      'inlineCanvas',
      'namedControl',
      'calculatedResult',
    ],
    'slash.sections.pagesAndData',
  ],
  [
    'mathsAndDiagrams',
    ['math', 'inlineMath', 'diagram', 'base', 'highlight'],
    'slash.sections.mathsAndDiagrams',
  ],
];

function grouped(): BlockItem[] {
  const items = getLocalizedBlocks();
  const placed = new Set<string>();
  const out: BlockItem[] = [];
  for (const [, ids, sectionKey] of SECTIONS) {
    const sectionName = t(sectionKey);
    for (const id of ids) {
      const item = items.find((candidate) => candidate.id === id);
      if (item) {
        out.push({ ...item, section: sectionName });
        placed.add(id);
      }
    }
  }
  // anything not given a group still shows, at the end
  const moreName = t('slash.sections.more');
  for (const item of items) if (!placed.has(item.id)) out.push({ ...item, section: moreName });
  return out;
}

// blocks whose name matches come before blocks that only match a keyword, so /diagram finds the diagram
export function filterBlocks(query: string): BlockItem[] {
  const folded = foldText(query.trim());
  if (!folded) return grouped();
  const words = folded.split(/\s+/);
  const items = getLocalizedBlocks();
  const rank = (item: BlockItem): number => {
    const title = foldText(item.title);
    if (title.startsWith(folded)) return 0;
    if (title.includes(folded)) return 1;
    const haystack = `${title} ${foldText(item.keywords ?? '')}`;
    return words.every((word) => haystack.includes(word)) ? 2 : -1;
  };
  return items
    .map((item) => ({ item, score: rank(item) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score)
    .map((entry) => entry.item);
}

export const slashItems = (
  query: string,
  canCreateNamedControl = true,
  canCreateCalculatedResult = canCreateNamedControl,
): MenuItem[] => {
  if (query.length > 40 || /^\s|\s{2}/.test(query)) return [];
  const matches = filterBlocks(query).filter(
    (item) =>
      (isNamedControlItem(item) ? canCreateNamedControl : true) &&
      (isCalculatedResultItem(item) ? canCreateCalculatedResult : true),
  );
  const visible = matches.slice(0, 40);
  const namedControl = canCreateNamedControl ? matches.find(isNamedControlItem) : undefined;
  return namedControl && !visible.some(isNamedControlItem) ? [...visible, namedControl] : visible;
};

export function namedControlEligible(editor: Editor, pageId: PageId | undefined): boolean {
  if (!pageId || editor.isDestroyed || !editor.isEditable) return false;
  const peer = pageEditorInsertionPeerFor(editor);
  if (!peer || peer.pageId !== pageId) return false;
  if (!canOfferPageEditorTarget(editor, peer)) return false;
  if (!canInsertPageEditorTarget(editor, peer)) return false;
  const page = peer.session.getState().pages[pageId];
  return Boolean(page && page.kind !== 'database' && page.kind !== 'canvas');
}

export function calculatedResultRangeEligible(editor: Editor, range: Range): boolean {
  if (editor.isDestroyed) return false;
  const $from = editor.state.doc.resolve(range.from);
  const $to = editor.state.doc.resolve(range.to);
  return (
    $from.parent === $to.parent &&
    $from.parent.isTextblock &&
    !hasTableCellAncestor($from) &&
    !hasTableCellAncestor($to)
  );
}

function hasTableCellAncestor($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const name = $pos.node(depth).type.name;
    if (name === 'tableCell' || name === 'tableHeader') return true;
  }
  return false;
}

function namedControlHostContextEligible(editor: Editor, pageId: PageId | undefined): boolean {
  if (!pageId || editor.isDestroyed || !editor.isEditable) return false;
  const peer = pageEditorInsertionPeerFor(editor);
  if (!peer || peer.pageId !== pageId || !isPageEditorInsertionContextCurrent(editor, peer)) return false;
  const page = peer.session.getState().pages[pageId];
  return Boolean(page && page.kind !== 'database' && page.kind !== 'canvas');
}

function namedControlContextEligible(editor: Editor, pageId: PageId | undefined): boolean {
  if (!pageId || editor.isDestroyed || !editor.isEditable) return false;
  const peer = pageEditorInsertionPeerFor(editor);
  if (!peer || peer.pageId !== pageId || !canOfferPageEditorTarget(editor, peer)) return false;
  const page = peer.session.getState().pages[pageId];
  return Boolean(page && page.kind !== 'database' && page.kind !== 'canvas');
}

export const SlashCommand = Extension.create<SlashOptions>({
  name: 'slashCommand',
  addOptions() {
    return { createChild: () => null, hostPageId: undefined };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    const canCreateControl = () => namedControlEligible(this.editor, options.hostPageId);
    const canOfferControl = () => namedControlContextEligible(this.editor, options.hostPageId);
    const canCreateCalculatedResult = () =>
      canCreateControl() && calculatedResultRangeEligible(this.editor, this.editor.state.selection);
    const canOfferCalculatedResult = () =>
      canOfferControl() && calculatedResultRangeEligible(this.editor, this.editor.state.selection);
    const subscribeToContextChanges = (listener: () => void) => {
      const peer = pageEditorInsertionPeerFor(this.editor);
      const unsubscribeWorkspace = subscribeWorkspaceSession(listener);
      const unsubscribeFence = peer?.session.subscribeMutationFence(listener);
      return () => {
        unsubscribeWorkspace();
        unsubscribeFence?.();
      };
    };
    const pluginKey = new PluginKey('slashCommand');
    const staleEscapePluginKey = new PluginKey('namedControlSlashEscape');
    // Tiptap's Suggestion plugin always consumes Escape while active. Let an
    // otherwise stale named-control-only suggestion exit first so Escape remains
    // available to the editor's native handlers.
    const staleNamedControlEscape = new Plugin({
      key: staleEscapePluginKey,
      props: {
        handleKeyDown: (view, event) => {
          if (event.key !== 'Escape' && event.key !== 'Esc') return false;
          const state = pluginKey.getState(view.state) as
            { active?: boolean; range?: { from: number; to: number } } | undefined;
          if (!state?.active || !state.range || canCreateControl()) return false;
          const query = view.state.doc.textBetween(state.range.from + 1, state.range.to, ' ');
          const includesNamedControl = slashItems(query, true).some(isNamedControlItem);
          const hasOtherActions = slashItems(query, false, false).length > 0;
          if (!includesNamedControl || hasOtherActions) return false;
          exitSuggestion(view, pluginKey);
          return false;
        },
      },
    });
    return [
      staleNamedControlEscape,
      Suggestion<MenuItem, MenuItem>({
        editor: this.editor,
        pluginKey,
        char: '/',
        startOfLine: false,
        // names like "2 columns" have spaces, a sentence typed after a slash simply finds nothing
        allowSpaces: true,
        // a slash followed by a space or by words no block is called is just a slash in a sentence, so the
        // menu goes away and doesn't come back when the cursor returns there
        allow: ({ state, range }) => {
          const parent = state.selection.$from.parent;
          if (parent.type.name === 'codeBlock') return false;
          // Keep a matching query active while the page draft catches up, but
          // only expose page-only actions from the active editable page peer.
          return (
            slashItems(
              state.doc.textBetween(range.from + 1, range.to, ' '),
              canOfferControl(),
              canOfferCalculatedResult(),
            ).length > 0
          );
        },
        items: async ({ query, signal }) => {
          // Suggestion calls items() from view.updateState, before Tiptap emits update and advances
          // the page coordinator's draft. Yield one microtask, then evaluate the live peer/context.
          await Promise.resolve();
          if (signal.aborted) return [];
          return slashItems(query, canCreateControl(), canCreateCalculatedResult());
        },
        command: ({ editor, range, props }) => {
          if (isNamedControlItem(props) && !canCreateControl()) return;
          if (isCalculatedResultItem(props) && !canCreateCalculatedResult()) return;
          const item = BLOCK_ITEMS.find((candidate) => candidate.id === props.id);
          item?.run(editor, range, {
            ...options,
            canCreateNamedControl: (target, pageId) => namedControlEligible(target, pageId),
          });
        },
        render: renderSuggestion(
          () => t('slash.menu.insertBlock'),
          () => t('slash.menu.noMatchingBlocks'),
          'insert',
          {
            isItemCurrent: (item) =>
              (isNamedControlItem(item) ? canCreateControl() : true) &&
              (isCalculatedResultItem(item) ? canCreateCalculatedResult() : true),
            subscribeToContextChanges,
            dismissSuggestion: (editor) => exitSuggestion(editor.view, pluginKey),
            shouldDismiss: (suggestion) =>
              slashItems(suggestion.query, true).some(isNamedControlItem) &&
              slashItems(suggestion.query, false).length === 0 &&
              !namedControlHostContextEligible(this.editor, options.hostPageId),
            refreshItemsForContext: (suggestion) =>
              slashItems(suggestion.query, canCreateControl(), canCreateCalculatedResult()),
            hideEmpty: (suggestion) =>
              slashItems(suggestion.query, true).some(isNamedControlItem) &&
              slashItems(suggestion.query, false, false).length === 0 &&
              !canCreateControl(),
          },
        ),
      }),
    ];
  },
});
