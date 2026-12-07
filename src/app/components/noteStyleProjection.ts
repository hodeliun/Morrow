import { noteStyleValue, projectNoteStyle } from '../../core/noteStyle';
import type { NoteStyle } from '../../core/noteStyle';

/** Reads saved style for display without changing the frontmatter value kept on the page. */
export function readSavedNoteStyle(extra: Readonly<Record<string, unknown>>): NoteStyle | null {
  return projectNoteStyle(noteStyleValue(extra));
}
