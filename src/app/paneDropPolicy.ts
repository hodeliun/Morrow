import type { PaneDropPosition } from './paneLayout';

export type PaneDropKind = 'tab' | 'page' | 'file';

export function paneDropEffect(kind: PaneDropKind, rejected: boolean): 'move' | 'copy' | 'none' {
  if (rejected) return 'none';
  return kind === 'file' ? 'copy' : 'move';
}

/** A page drop in an editor's center remains the existing wikilink gesture. */
export function pageDropBelongsToEditor(position: PaneDropPosition, overEditor: boolean): boolean {
  return position === 'center' && overEditor;
}
