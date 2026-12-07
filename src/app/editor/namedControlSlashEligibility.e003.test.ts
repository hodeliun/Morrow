// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { registerPageEditorCoordinator } from './pageEditorCoordination';
import type { PageEditorCoordinator } from './pageEditorCoordination';
import { namedControlEligible, slashItems } from './SlashCommand';
import { setSession } from '../workspace';

let activeSession: WorkspaceSession | null = null;
let coordinator: PageEditorCoordinator | null = null;
const editors: Editor[] = [];

afterEach(async () => {
  coordinator?.dispose();
  coordinator = null;
  for (const editor of editors.splice(0)) editor.destroy();
  if (activeSession) await activeSession.close();
  activeSession = null;
  document.body.innerHTML = '';
});

describe('named text control slash eligibility', () => {
  it('offers creation only with a current writable page editor peer', async () => {
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    activeSession = opened.value;
    setSession(activeSession);
    const created = activeSession.execute({
      type: 'page.create',
      id: 'peer-note',
      parentId: null,
      title: 'Peer note',
      now: 1,
    });
    if (!created.ok) throw new Error(created.error);

    const initialDoc = activeSession.getState().docs['peer-note']!;
    coordinator = registerPageEditorCoordinator(activeSession, 'peer-note', initialDoc, true, () => {});
    const peerEditor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, coordinator.extension],
      content: initialDoc,
    });
    editors.push(peerEditor);
    coordinator.attach(peerEditor);
    coordinator.ready();

    expect(namedControlEligible(peerEditor, 'peer-note')).toBe(true);
    expect(slashItems('text control', namedControlEligible(peerEditor, 'peer-note')).some(
      (item) => item.id === 'namedControl',
    )).toBe(true);

    const preview = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit],
      content: initialDoc,
    });
    editors.push(preview);
    expect(namedControlEligible(preview, 'peer-note')).toBe(false);
    expect(slashItems('text control', namedControlEligible(preview, 'peer-note')).some(
      (item) => item.id === 'namedControl',
    )).toBe(false);

    peerEditor.setEditable(false, false);
    coordinator.setEditable(false);
    expect(namedControlEligible(peerEditor, 'peer-note')).toBe(false);
    expect(slashItems('text control', namedControlEligible(peerEditor, 'peer-note')).some(
      (item) => item.id === 'namedControl',
    )).toBe(false);
  });
});
