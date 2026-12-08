import { useSyncExternalStore } from 'react';
import type { HexColor, PageId } from '../core/model';
import type { StoredFile } from '../storage/repository';
import type { WorkspaceSession } from '../storage/session';
import type { InternalFileViewer } from './platform/fileOpening';

export type SettingsSection =
  'general' | 'language' | 'appearance' | 'assistant' | 'sync' | 'vault' | 'plugins' | 'about';

export type Dialog =
  | { kind: 'settings'; section?: SettingsSection }
  | { kind: 'shortcuts' }
  | { kind: 'welcome' }
  | { kind: 'move'; pageId: PageId }
  | { kind: 'history'; pageId: PageId }
  | { kind: 'icon'; pageId: PageId }
  | { kind: 'noteStyle'; pageId: PageId }
  | { kind: 'defaultNoteStyle' }
  | { kind: 'noteStyleBatch' }
  | {
      kind: 'hexColor';
      title: string;
      value: string;
      onSave: (color: HexColor) => void;
      onCancel?: () => void;
    }
  // an emoji for something other than a page, such as a callout
  | { kind: 'emoji'; title: string; current: string | null; onPick: (icon: string | null) => void }
  // edit a formula or markdown kept as written, with a live preview for formulas
  | {
      kind: 'source';
      title: string;
      value: string;
      language: 'latex' | 'markdown';
      displayMode?: boolean;
      onSave: (value: string) => void;
    }
  // edit a formula with a live preview
  | {
      kind: 'math';
      value: string;
      block: boolean;
      onSave: (latex: string) => void;
      onCancel?: () => void;
    }
  // pick a template for a new page
  | { kind: 'template'; parentId: PageId | null }
  | { kind: 'encrypt'; pageId: PageId }
  | { kind: 'pair' }
  | { kind: 'capture' }
  | { kind: 'sessionManager' }
  | {
      kind: 'filePreview';
      file: StoredFile;
      session: WorkspaceSession;
      workspaceGeneration: number;
      viewer: InternalFileViewer;
    };

// a question asked before something that can't be undone. it opens over whatever dialog is showing, such
// as settings, which is still there once it is answered
export interface Confirm {
  title: string;
  body: string;
  details?: string[];
  confirmLabel: string;
  danger?: boolean;
  /** Return false to keep this confirmation open and skip its action. */
  onAccept?: () => boolean;
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone: 'info' | 'error';
  action?: { label: string; run: () => void };
}

export interface UiState {
  palette: boolean;
  // the palette was opened to choose the page for the new side of a split
  paletteForSide: boolean;
  // the palette was opened to move an existing tab into this empty pane
  paletteTargetPane: string | null;
  dialog: Dialog | null;
  confirm: Confirm | null;
  toasts: Toast[];
  mobileSidebar: boolean;
  // the hidden sidebar shown over the page while the pointer is on it
  sidebarPeek: boolean;
  renaming: PageId | null;
  // page whose title should take focus once it opens
  focusTitle: PageId | null;
  // writing with nothing else on screen
  focusMode: boolean;
  // page shown as its markdown source instead of in the editor
  sourceMode: PageId | null;
}

let state: UiState = {
  palette: false,
  paletteForSide: false,
  paletteTargetPane: null,
  dialog: null,
  confirm: null,
  toasts: [],
  mobileSidebar: false,
  sidebarPeek: false,
  renaming: null,
  focusTitle: null,
  focusMode: false,
  sourceMode: null,
};
const listeners = new Set<() => void>();
let toastId = 0;

export function getUi(): UiState {
  return state;
}

export function subscribeUi(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setUi(patch: Partial<UiState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function useUi(): UiState {
  return useSyncExternalStore(subscribeUi, () => state);
}

export function openDialog(dialog: Dialog): void {
  setUi({ dialog, palette: false, paletteForSide: false, paletteTargetPane: null });
}

export function closeDialog(): void {
  setUi({ dialog: null });
}

export function confirmAction(options: Confirm): void {
  setUi({ confirm: options, palette: false, paletteForSide: false, paletteTargetPane: null });
}

export function closeConfirm(): void {
  setUi({ confirm: null });
}

export function toast(
  message: string,
  options: { tone?: Toast['tone']; action?: Toast['action']; durationMs?: number } = {},
): void {
  const id = ++toastId;
  const entry: Toast = {
    id,
    message,
    tone: options.tone ?? 'info',
    ...(options.action ? { action: options.action } : {}),
  };
  setUi({ toasts: [...state.toasts.slice(-3), entry] });
  const duration = options.durationMs ?? (options.tone === 'error' ? 8000 : 5000);
  setTimeout(() => dismissToast(id), duration);
}

export function dismissToast(id: number): void {
  if (state.toasts.some((entry) => entry.id === id))
    setUi({ toasts: state.toasts.filter((entry) => entry.id !== id) });
}
