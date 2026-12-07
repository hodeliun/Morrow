import { Extension } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { t } from '../i18n';

// where the column a position is in sits: the columns block, its position and the column's place in it
export function columnAt(
  state: EditorState,
  pos: number,
): { columns: PMNode; at: number; index: number } | null {
  const $pos = state.doc.resolve(Math.min(pos + 1, state.doc.content.size));
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === 'column' && $pos.node(depth - 1).type.name === 'columns')
      return { columns: $pos.node(depth - 1), at: $pos.before(depth - 1), index: $pos.index(depth - 1) };
  }
  return null;
}

// a column taken out of its place and put back at another, the others keeping their order
export function moveColumn(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  pos: number,
  to: number,
): boolean {
  const found = columnAt(state, pos);
  if (!found) return false;
  const { columns, at, index } = found;
  const target = Math.max(0, Math.min(columns.childCount - 1, to));
  if (target === index) return false;
  const children: PMNode[] = [];
  columns.forEach((child) => children.push(child));
  const [moved] = children.splice(index, 1);
  children.splice(target, 0, moved!);
  const tr = state.tr.replaceWith(at, at + columns.nodeSize, columns.type.create(columns.attrs, children));
  // the cursor goes along with the column
  let start = at + 1;
  for (let i = 0; i < target; i++) start += children[i]!.nodeSize;
  const selection = TextSelection.findFrom(tr.doc.resolve(start + 1), 1);
  if (selection) tr.setSelection(selection);
  dispatch(tr.scrollIntoView());
  return true;
}

function columnDropPosition(
  columns: HTMLElement[],
  clientX: number,
): { target: number; before: boolean } | null {
  if (!columns.length) return null;
  let target = columns.length - 1;
  for (let index = 0; index < columns.length; index++) {
    const box = columns[index]!.getBoundingClientRect();
    if (clientX < box.left + box.width / 2) {
      target = index;
      break;
    }
  }
  const box = columns[target]!.getBoundingClientRect();
  return { target, before: clientX < box.left + box.width / 2 };
}

const GRIP = `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><g fill="currentColor"><circle cx="3" cy="5" r="1.2"/><circle cx="7" cy="5" r="1.2"/><circle cx="11" cy="5" r="1.2"/><circle cx="3" cy="9" r="1.2"/><circle cx="7" cy="9" r="1.2"/><circle cx="11" cy="9" r="1.2"/></g></svg>`;

// a grip on top of the column under the pointer. dragging it left or right puts the column in another
// place among the others, a line shows where
function gripPlugin() {
  return new Plugin({
    key: new PluginKey('columnGrip'),
    view(view: EditorView) {
      const host = view.dom.parentElement;
      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'column-grip';
      grip.tabIndex = -1;
      grip.setAttribute('aria-label', t('editor.dragColumn'));
      grip.title = t('editor.dragColumn');
      grip.innerHTML = GRIP;
      host?.appendChild(grip);
      const indicator = document.createElement('div');
      indicator.className = 'column-drop-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      indicator.style.pointerEvents = 'none';
      indicator.style.display = 'none';
      document.body.appendChild(indicator);
      let column: HTMLElement | null = null;
      let drag: {
        from: number;
        x: number;
        columns: HTMLElement[];
        grid: HTMLElement;
        source: HTMLElement;
        sourceDoc: EditorState['doc'];
        sourceSelection: EditorState['selection'];
        pointerId: number;
      } | null = null;

      const place = () => {
        if (!column || !host) return;
        const box = column.getBoundingClientRect();
        const hostBox = host.getBoundingClientRect();
        grip.style.left = `${box.left + box.width / 2 - hostBox.left - 11}px`;
        grip.style.top = `${box.top - hostBox.top - 16}px`;
        grip.classList.add('is-visible');
      };
      const hide = () => {
        if (drag) return;
        grip.classList.remove('is-visible');
        column = null;
      };
      const onMove = (event: MouseEvent) => {
        if (!view.editable || drag) return;
        if (event.target instanceof Node && grip.contains(event.target)) return;
        const found = (event.target as Element | null)?.closest?.('.column');
        if (found instanceof HTMLElement && view.dom.contains(found)) {
          column = found;
          place();
        } else hide();
      };
      const placeIndicator = (clientX: number) => {
        if (!drag) return;
        const position = columnDropPosition(drag.columns, clientX);
        if (!position) return;
        const box = drag.columns[position.target]!.getBoundingClientRect();
        indicator.dataset.side = position.before ? 'before' : 'after';
        indicator.dataset.target = String(position.target);
        indicator.style.left = `${position.before ? box.left - 1 : box.right - 2}px`;
        indicator.style.top = `${box.top}px`;
        indicator.style.height = `${box.height}px`;
        indicator.style.display = 'block';
      };
      const onPointerMove = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        drag.x = event.clientX;
        placeIndicator(drag.x);
      };
      const onViewportChange = () => {
        if (drag) placeIndicator(drag.x);
      };
      const currentDrag = (state: NonNullable<typeof drag>) => {
        const columns = Array.from(state.grid.children).filter(
          (item): item is HTMLElement => item instanceof HTMLElement && item.classList.contains('column'),
        );
        return (
          view.editable &&
          view.dom.isConnected &&
          view.dom.contains(state.grid) &&
          state.source.parentElement === state.grid &&
          state.source === state.columns[state.from] &&
          state.columns.every((item) => item.isConnected && item.parentElement === state.grid) &&
          columns.length === state.columns.length &&
          columns.every((item, index) => item === state.columns[index]) &&
          view.state.doc === state.sourceDoc &&
          view.state.selection.eq(state.sourceSelection)
        );
      };
      const clearDrag = () => {
        if (!drag) return;
        drag = null;
        indicator.style.display = 'none';
        delete indicator.dataset.side;
        delete indicator.dataset.target;
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('pointerup', finish, true);
        window.removeEventListener('pointercancel', onPointerCancel, true);
        window.removeEventListener('keydown', onDragKey, true);
        window.removeEventListener('scroll', onViewportChange, true);
        window.removeEventListener('resize', onViewportChange);
        document.documentElement.classList.remove('is-dragging-blocks');
      };
      const cancel = () => {
        clearDrag();
        hide();
      };
      const finish = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const state = drag;
        const valid = currentDrag(state);
        const position = valid ? columnDropPosition(state.columns, event.clientX) : null;
        clearDrag();
        if (!valid || !position) {
          hide();
          return;
        }
        // the place among the others once the column is taken out of its own
        let to = position.before ? position.target : position.target + 1;
        if (to > state.from) to -= 1;
        const first = view.posAtDOM(state.source, 0);
        if (first !== null && first > 0 && to !== state.from)
          moveColumn(view.state, view.dispatch, first - 1, to);
        hide();
      };
      const onPointerCancel = (event: PointerEvent) => {
        if (drag?.pointerId === event.pointerId) cancel();
      };
      const onDragKey = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || !drag) return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      };
      const onPointerDown = (event: PointerEvent) => {
        if (event.button !== 0 || !column || drag || !view.editable) return;
        event.preventDefault();
        const grid = column.parentElement;
        if (!(grid instanceof HTMLElement)) return;
        const columns = Array.from(grid.children).filter(
          (item): item is HTMLElement => item instanceof HTMLElement && item.classList.contains('column'),
        );
        const from = columns.indexOf(column);
        if (from < 0) return;
        drag = {
          from,
          x: event.clientX,
          columns,
          grid,
          source: column,
          sourceDoc: view.state.doc,
          sourceSelection: view.state.selection,
          pointerId: event.pointerId,
        };
        document.documentElement.classList.add('is-dragging-blocks');
        window.addEventListener('pointermove', onPointerMove, true);
        window.addEventListener('pointerup', finish, true);
        window.addEventListener('pointercancel', onPointerCancel, true);
        window.addEventListener('keydown', onDragKey, true);
        window.addEventListener('scroll', onViewportChange, true);
        window.addEventListener('resize', onViewportChange);
      };
      host?.addEventListener('mousemove', onMove);
      host?.addEventListener('mouseleave', hide);
      grip.addEventListener('pointerdown', onPointerDown);
      return {
        update() {
          if (drag && !currentDrag(drag)) cancel();
          if (column && !column.isConnected) hide();
        },
        destroy() {
          clearDrag();
          host?.removeEventListener('mousemove', onMove);
          host?.removeEventListener('mouseleave', hide);
          window.removeEventListener('pointermove', onPointerMove, true);
          window.removeEventListener('pointerup', finish, true);
          window.removeEventListener('scroll', onViewportChange, true);
          window.removeEventListener('resize', onViewportChange);
          grip.remove();
          indicator.remove();
        },
      };
    },
  });
}

export const ColumnGrip = Extension.create({
  name: 'columnGrip',
  addProseMirrorPlugins() {
    return [gripPlugin()];
  },
});
