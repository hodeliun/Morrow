import { useEffect } from 'react';
import { allActions, matchesShortcut, runAction } from './actions';
import { ownsUndo, undoRedo } from './editor/commits';
import { isMac } from './platform/desktop';
import { activateTabAt } from './tabs';
import { getUi, setUi } from './ui';

export function useGlobalShortcuts(): void {
  useEffect(() => {
    const onUndoKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (getUi().dialog) return;
      const redo = matchesShortcut(event, 'Mod+Shift+Z') || matchesShortcut(event, 'Mod+Y');
      const undo = matchesShortcut(event, 'Mod+Z');
      if ((redo || undo) && !ownsUndo(event.target, redo ? 'redo' : 'undo')) {
        event.preventDefault();
        event.stopPropagation();
        undoRedo(redo ? 'redo' : 'undo', event.target);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const ui = getUi();
      if (ui.dialog) return;
      if (event.key === 'Escape' && ui.focusMode && !ui.palette) {
        setUi({ focusMode: false });
        return;
      }
      // ctrl or cmd and a number picks a tab, nine is always the last one
      const digit = /^Digit([1-9])$/.exec(event.code);
      if (digit && (isMac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        activateTabAt(Number(digit[1]));
        return;
      }
      if (matchesShortcut(event, 'Mod+P')) {
        event.preventDefault();
        setUi({ palette: !ui.palette, paletteForSide: false, paletteTargetPane: null });
        return;
      }
      for (const action of allActions()) {
        if (action.shortcut && matchesShortcut(event, action.shortcut)) {
          event.preventDefault();
          if (ui.palette && action.id !== 'search')
            setUi({ palette: false, paletteForSide: false, paletteTargetPane: null });
          runAction(action.id);
          return;
        }
      }
    };
    window.addEventListener('keydown', onUndoKeyDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onUndoKeyDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
}
