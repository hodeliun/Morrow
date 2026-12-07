// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EditorContent } from '@tiptap/react';
import { expect, it } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { setSession } from '../workspace';
import { namedControlEligible, slashItems, SlashCommand } from './SlashCommand';
import { registerPageEditorCoordinator } from './pageEditorCoordination';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const marker = Node.create({
  name: 'namedControl',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes: () => ({
    pageId: { default: null },
    controlId: { default: null },
    label: { default: null },
    provisional: { default: false },
  }),
  renderHTML: () => ['span'],
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const options = () => [...document.querySelectorAll('[role="listbox"] [role="option"]')];
const click = (target: Element) =>
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
const key = (e: Editor, k: string) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  const plugins = e.state.plugins.map((plugin) => ({
    key: String((plugin as unknown as { key?: string }).key),
    handler: (
      plugin as unknown as {
        props: { handleKeyDown?: (view: Editor['view'], event: KeyboardEvent) => boolean };
      }
    ).props.handleKeyDown,
  }));
  for (const prefix of ['namedControlSlashEscape$', 'slashCommand$']) {
    const handler = plugins.find((plugin) => plugin.key.startsWith(prefix))?.handler;
    if (handler?.(e.view, event)) return true;
  }
  return false;
};
async function session() {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw Error(opened.error);
  return opened.value;
}
async function setup(mode: 'note' | 'synced' | 'readonly' | 'footer') {
  const active = await session();
  setSession(active);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const id = 'note';
  const created = active.execute({
    type: 'page.create',
    id,
    title: 'Note',
    parentId: null,
    now: 1,
    ...(mode === 'footer' ? { kind: 'database' as const } : {}),
  });
  if (!created.ok) throw Error(created.error);
  const content = active.getState().docs[id]!;
  const peer =
    mode === 'synced'
      ? null
      : registerPageEditorCoordinator(active, id, content, mode !== 'readonly', () => {});
  const editor = new Editor({
    content,
    editable: mode !== 'readonly',
    extensions: [
      StarterKit,
      marker,
      ...(peer ? [peer.extension] : []),
      SlashCommand.configure({ hostPageId: mode === 'synced' ? undefined : id, createChild: () => null }),
    ],
    onUpdate: peer?.handleUpdate ?? (() => {}),
  });
  peer?.attach(editor);
  peer?.ready();
  await act(async () => {
    root.render(createElement(EditorContent, { editor }));
  });
  editor.view.focus();
  return {
    editor,
    peer,
    active,
    async close() {
      await act(async () => {
        peer?.dispose();
        root.unmount();
        editor.destroy();
      });
      await active.close();
      host.remove();
    },
  };
}
async function type(e: Editor, part: string) {
  await act(async () => {
    e.view.dispatch(e.state.tr.insertText(part));
    await tick();
  });
}

it('preserves all 40 existing actions in order and appends only named control for bare slash', () => {
  const old = slashItems('', false).map((i) => i.id);
  const neu = slashItems('', true).map((i) => i.id);
  expect(old).toHaveLength(40);
  expect(neu).toEqual([...old, 'namedControl']);
});

it('quick typing shows only current query and actual rendered menu executes', async () => {
  const h = await setup('note');
  try {
    await act(async () => {
      h.editor.view.dispatch(h.editor.state.tr.insertText('/'));
      h.editor.view.dispatch(h.editor.state.tr.insertText('text control'));
      await tick();
    });
    expect(options()).toHaveLength(1);
    expect(options()[0]!.textContent).toContain('Text control');
    await act(async () => {
      click(options()[0]!);
      await tick();
    });
    expect(h.editor.state.doc.firstChild?.firstChild?.type.name).toBe('namedControl');
    expect(options()).toHaveLength(0);
  } finally {
    await h.close();
  }
});

it.each(['synced', 'footer', 'readonly'] as const)(
  'never captures Enter for a named-only query in %s',
  async (mode) => {
    const h = await setup(mode);
    try {
      if (mode === 'readonly') {
        await act(async () => {
          h.editor.commands.setContent('<p>/text control</p>');
          await tick();
        });
      } else {
        await type(h.editor, '/text control');
      }
      expect(options()).toHaveLength(0);
      expect(key(h.editor, 'Enter')).toBe(false);
      if (mode === 'synced') {
        const popover = document.querySelector('[role="listbox"]');
        expect
          .soft(popover, 'unsupported SyncedBlock should not show empty popup for named-only query')
          .toBeNull();
        expect.soft(key(h.editor, 'Escape'), 'unsupported SyncedBlock should not capture Escape').toBe(false);
      }
      if (mode !== 'readonly') expect(h.editor.getText()).toBe('/text control');
    } finally {
      await h.close();
    }
  },
);

it('query closed before microtask resolution does not reopen', async () => {
  const h = await setup('note');
  try {
    await act(async () => {
      h.editor.view.dispatch(h.editor.state.tr.insertText('/text control'));
      h.editor.view.dispatch(h.editor.state.tr.delete(1, 14));
      await tick();
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  } finally {
    await h.close();
  }
});

it('does not leave a named-control popup when the session changes during item loading', async () => {
  const h = await setup('note');
  const next = await session();
  try {
    await act(async () => {
      h.editor.view.dispatch(h.editor.state.tr.insertText('/text control'));
      setSession(next);
      await tick();
    });
    expect(options()).toHaveLength(0);
    expect(key(h.editor, 'Escape')).toBe(false);
  } finally {
    await h.close();
    await next.close();
  }
});

it('Enter is not swallowed when a still-mounted stale peer declines the highlighted item', async () => {
  const h = await setup('note');
  const next = await session();
  try {
    await type(h.editor, '/text control');
    expect(options()).toHaveLength(1);
    expect(namedControlEligible(h.editor, 'note')).toBe(true);
    setSession(next);
    expect(namedControlEligible(h.editor, 'note')).toBe(false);
    expect(options(), 'stale named-control item unexpectedly stays visible').toHaveLength(0);
    expect(key(h.editor, 'Escape')).toBe(false);
    const before = h.editor.getJSON();
    let handled: boolean | undefined;
    await act(async () => {
      handled = key(h.editor, 'Enter');
      await tick();
    });
    expect(h.editor.getJSON()).toEqual(before);
    expect(handled).toBe(false);
  } finally {
    await h.close();
    await next.close();
  }
});

it('releases Escape and Enter when the page peer becomes readonly while the item is open', async () => {
  const escapeHarness = await setup('note');
  try {
    await type(escapeHarness.editor, '/text control');
    expect(options()).toHaveLength(1);
    escapeHarness.peer?.setEditable(false);
    expect(namedControlEligible(escapeHarness.editor, 'note')).toBe(false);
    expect(key(escapeHarness.editor, 'Escape')).toBe(false);
    expect(options()).toHaveLength(0);
  } finally {
    await escapeHarness.close();
  }

  const enterHarness = await setup('note');
  try {
    await type(enterHarness.editor, '/text control');
    expect(options()).toHaveLength(1);
    enterHarness.peer?.setEditable(false);
    expect(key(enterHarness.editor, 'Enter')).toBe(false);
    expect(options()).toHaveLength(0);
  } finally {
    await enterHarness.close();
  }
});

it.each(['Enter', 'Tab', 'Escape'] as const)(
  'keeps generic slash items and keyboard behavior for %s',
  async (pressed) => {
    const h = await setup('note');
    try {
      await type(h.editor, '/heading 1');
      expect(options()[0]?.textContent).toContain('Heading 1');
      let handled: boolean | undefined;
      await act(async () => {
        handled = key(h.editor, pressed);
        await tick();
      });
      expect(handled).toBe(true);
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      if (pressed === 'Escape') {
        expect(h.editor.getText()).toBe('/heading 1');
      } else {
        expect(h.editor.state.doc.firstChild?.type.name).toBe('heading');
        expect(h.editor.state.doc.firstChild?.attrs.level).toBe(1);
      }
    } finally {
      await h.close();
    }
  },
);

it('blocks execution when the same current workspace is fenced after its named item was offered', async () => {
  const h = await setup('note');
  try {
    await type(h.editor, '/text control');
    expect(options()).toHaveLength(1);
    expect(namedControlEligible(h.editor, 'note')).toBe(true);
    const staleOption = options()[0]!;
    const before = h.editor.getJSON();
    await act(async () => {
      h.active.setMutationFenced(true);
      click(staleOption);
      await tick();
    });
    expect(h.active.isMutationFenced).toBe(true);
    expect(namedControlEligible(h.editor, 'note')).toBe(false);
    expect(options()).toHaveLength(0);
    let handled: boolean | undefined;
    await act(async () => {
      handled = key(h.editor, 'Enter');
      await tick();
    });
    expect(handled).toBe(false);
    expect(h.editor.getJSON()).toEqual(before);
    await act(async () => {
      h.active.setMutationFenced(false);
      await tick();
    });
    expect(namedControlEligible(h.editor, 'note')).toBe(true);
    expect(options()).toHaveLength(1);
    await act(async () => {
      click(options()[0]!);
      await tick();
    });
    expect(h.editor.state.doc.firstChild?.firstChild?.type.name).toBe('namedControl');
  } finally {
    h.active.setMutationFenced(false);
    await h.close();
  }
});
