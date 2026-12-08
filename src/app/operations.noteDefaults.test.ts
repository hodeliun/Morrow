import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Command } from '../core/commands';
import { markdownToDoc } from '../core/markdown/parse';
import { legacyNoteStyle } from '../core/noteStyle';
import type { NoteStyle } from '../core/noteStyle';
import { readPageText } from '../core/vault/pageFile';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { MemoryVault } from '../storage/memoryVault';
import { WorkspaceSession } from '../storage/session';
import { VaultRepository } from '../storage/vaultRepository';
import { applyTemplateTo, createFromTemplate, createPage, ensureToday, saveAsTemplate } from './operations';
import { getPreferences, setPreferences } from './platform/preferences';
import { runRowCommands, setSession } from './workspace';

vi.mock('./router', () => ({ navigate: vi.fn(), openPage: vi.fn(), parseRoute: vi.fn() }));

class PausedTemplateVault extends MemoryVault {
  private armedPath: string | null = null;
  private markPaused: () => void = () => {};
  private releasePaused: () => void = () => {};
  private paused = Promise.resolve();
  private released = Promise.resolve();

  pauseNextWrite(path: string): void {
    this.armedPath = path;
    this.paused = new Promise<void>((resolve) => {
      this.markPaused = resolve;
    });
    this.released = new Promise<void>((resolve) => {
      this.releasePaused = resolve;
    });
  }

  waitUntilPaused(): Promise<void> {
    return this.paused;
  }

  release(): void {
    this.releasePaused();
  }

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    if (this.armedPath && ops.some((op) => op.op === 'write' && op.path === this.armedPath)) {
      this.armedPath = null;
      this.markPaused();
      await this.released;
    }
    return super.apply(ops);
  }
}

const TEMPLATE_STYLE: NoteStyle = {
  font: 'serif',
  fontSize: 20,
  lineHeight: 1.82,
  blockSpacing: 13,
  width: 'wide',
};

async function seedTemplateWorkspace(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-batch-seed-id'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  const workspace = opened.value;
  const execute = (command: Command) => {
    const result = workspace.execute(command);
    if (!result.ok) throw new Error(result.error);
  };
  execute({ type: 'page.create', id: 'target-note', parentId: null, title: 'Target note', now: 1 });
  execute({
    type: 'page.setDoc',
    id: 'target-note',
    doc: markdownToDoc('Original target body.\n'),
    now: 2,
  });
  execute({
    type: 'page.setFields',
    id: 'target-note',
    extra: {
      targetOnly: 'preserve',
      morrowNoteStyle: {
        font: 'sans',
        fontSize: 16,
        lineHeight: 1.68,
        blockSpacing: 9,
        width: 'comfortable',
        vendorExisting: { retained: true },
      },
    },
    now: 3,
  });
  execute({
    type: 'page.create',
    id: 'template-note',
    parentId: null,
    title: 'Template note',
    now: 4,
  });
  execute({
    type: 'page.setDoc',
    id: 'template-note',
    doc: markdownToDoc('Template body.\n'),
    now: 5,
  });
  execute({
    type: 'page.setFields',
    id: 'template-note',
    extra: {
      templateOnly: 'copy',
      morrowNoteStyle: {
        ...TEMPLATE_STYLE,
        vendorNew: { retained: true },
      },
    },
    now: 6,
  });
  if (!(await workspace.flush()))
    throw new Error(workspace.queue.status.error ?? 'Failed to seed template fixture.');
  return workspace;
}

describe('template note styles with profile defaults', () => {
  const preferencesBeforeTest = getPreferences();
  let session: WorkspaceSession | null = null;
  const extraSessions: WorkspaceSession[] = [];

  afterEach(async () => {
    const toClose = new Set(extraSessions);
    if (session) toClose.add(session);
    for (const candidate of toClose) await candidate.close();
    extraSessions.length = 0;
    session = null;
    setPreferences({
      font: preferencesBeforeTest.font,
      width: preferencesBeforeTest.width,
      defaultNoteStyle: preferencesBeforeTest.defaultNoteStyle,
      defaultCalculatedResultBackground: preferencesBeforeTest.defaultCalculatedResultBackground,
    });
  });

  it('persists an explicit default equal to the current appearance across reopen and appearance changes', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'matching-default-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const matchingDefault = legacyNoteStyle('mono', 'wide');
    setPreferences({ font: 'mono', width: 'wide', defaultNoteStyle: matchingDefault });
    const firstId = createPage({ title: 'Created with explicit matching default', open: false });
    if (!firstId) throw new Error('Expected the first note to be created.');
    expect(session.getState().pages[firstId]?.extra.morrowNoteStyle).toEqual(matchingDefault);
    await session.flush();

    await session.close();
    session = null;
    const reloaded = await WorkspaceSession.open(new VaultRepository(vault, () => 'unexpected-matching-id'), {
      delayMs: 0,
    });
    if (!reloaded.ok) throw new Error(reloaded.error);
    session = reloaded.value;
    setSession(session);

    setPreferences({ font: 'serif', width: 'full' });
    const secondId = createPage({ title: 'Created after appearance changed', open: false });
    if (!secondId) throw new Error('Expected the second note to be created.');
    expect(session.getState().pages[firstId]?.extra.morrowNoteStyle).toEqual(matchingDefault);
    expect(session.getState().pages[secondId]?.extra.morrowNoteStyle).toEqual(matchingDefault);
    await session.flush();

    const firstPath = session.pathOf(firstId);
    const secondPath = session.pathOf(secondId);
    if (!firstPath || !secondPath) throw new Error('Expected both notes to have saved paths.');
    expect(readPageText(vault.text(firstPath)!).extra.morrowNoteStyle).toEqual(matchingDefault);
    expect(readPageText(vault.text(secondPath)!).extra.morrowNoteStyle).toEqual(matchingDefault);
  });

  it('applies the profile only to newly created ordinary notes', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'ordinary-note-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    setPreferences({ defaultCalculatedResultBackground: true });
    const existingId = createPage({ title: 'Already here', open: false });
    if (!existingId) throw new Error('Expected the existing note to be created.');
    await session.flush();
    const existingPath = session.pathOf(existingId);
    if (!existingPath) throw new Error('Missing the existing note path.');
    const existingSource = vault.text(existingPath);

    const style: NoteStyle = {
      font: 'serif',
      fontSize: 20,
      lineHeight: 1.8,
      blockSpacing: 14,
      width: 'wide',
      formulaResultBackground: true,
    };
    setPreferences({ defaultNoteStyle: style, defaultCalculatedResultBackground: false });

    const noteId = createPage({ title: 'New note', open: false });
    const databaseId = createPage({ title: 'Database', kind: 'database', open: false });
    const canvasId = createPage({ title: 'Canvas', kind: 'canvas', open: false });
    if (!noteId || !databaseId || !canvasId) throw new Error('Expected the pages to be created.');
    const rowId = createPage({ title: 'Database row', parentId: databaseId, open: false });
    if (!rowId) throw new Error('Expected the database row to be created.');
    expect(runRowCommands([
      { type: 'page.create', id: 'batch-row', parentId: databaseId, title: 'Batch row', now: Date.now() },
    ]).ok).toBe(true);

    expect(session.getState().pages[existingId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(session.getState().pages[existingId]?.calculatedResultBackground).toBeUndefined();
    expect(session.getState().pages[noteId]?.extra.morrowNoteStyle).toEqual({
      font: 'serif',
      fontSize: 20,
      lineHeight: 1.8,
      blockSpacing: 14,
      width: 'wide',
    });
    expect(session.getState().pages[noteId]?.calculatedResultBackground).toBe(false);
    expect(session.getState().pages[databaseId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(session.getState().pages[databaseId]?.calculatedResultBackground).toBeUndefined();
    expect(session.getState().pages[canvasId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(session.getState().pages[canvasId]?.calculatedResultBackground).toBeUndefined();
    expect(session.getState().pages[rowId]?.extra.morrowNoteStyle).toBeUndefined();
    expect(session.getState().pages[rowId]?.calculatedResultBackground).toBe(false);
    expect(session.getState().pages['batch-row']?.calculatedResultBackground).toBe(false);

    await session.flush();
    const notePath = session.pathOf(noteId);
    if (!notePath) throw new Error('Missing the new note path.');
    expect(readPageText(vault.text(notePath)!).extra.morrowNoteStyle).toEqual({
      font: 'serif',
      fontSize: 20,
      lineHeight: 1.8,
      blockSpacing: 14,
      width: 'wide',
    });
    expect(readPageText(vault.text(notePath)!).calculatedResultBackground).toBe(false);
    const rowPath = session.pathOf(rowId);
    if (!rowPath) throw new Error('Missing the new row path.');
    expect(readPageText(vault.text(rowPath)!).calculatedResultBackground).toBe(false);
    const batchRowPath = session.pathOf('batch-row');
    if (!batchRowPath) throw new Error('Missing the batch-created row path.');
    expect(readPageText(vault.text(batchRowPath)!).calculatedResultBackground).toBe(false);
    expect(vault.text(existingPath)).toBe(existingSource);
  });

  it('keeps a new template page style over the profile default through save and reload', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-reload-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const templateStyle = {
      font: 'serif',
      fontSize: 19,
      lineHeight: 1.74,
      blockSpacing: 12,
      width: 'wide',
      futureStyle: { version: 7, token: '{{date}}' },
    };
    const profileStyle: NoteStyle = {
      font: 'mono',
      fontSize: 14.5,
      lineHeight: 1.75,
      blockSpacing: 8,
      width: 'comfortable',
    };
    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };

    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    execute({
      type: 'page.create',
      id: 'daily-template',
      parentId: 'templates-root',
      title: 'Daily note',
      now: 2,
    });
    execute({
      type: 'page.setFields',
      id: 'daily-template',
      extra: { morrowNoteStyle: templateStyle },
      now: 3,
    });
    execute({
      type: 'page.create',
      id: 'empty-template',
      parentId: 'templates-root',
      title: 'Plain template',
      now: 3,
    });
    execute({
      type: 'page.create',
      id: 'existing-note',
      parentId: null,
      title: 'Existing note',
      now: 4,
    });
    execute({
      type: 'page.create',
      id: 'unstyled-existing-note',
      parentId: null,
      title: 'Existing without style',
      now: 4,
    });
    const existingStyle: NoteStyle = {
      font: 'sans',
      fontSize: 18,
      lineHeight: 1.7,
      blockSpacing: 10,
      width: 'full',
    };
    execute({
      type: 'page.setFields',
      id: 'existing-note',
      extra: { morrowNoteStyle: existingStyle },
      now: 5,
    });
    expect(Object.keys(session.getState().pages['daily-template']!.extra)).toEqual(['morrowNoteStyle']);

    setPreferences({ defaultNoteStyle: profileStyle });
    const dailyId = ensureToday(new Date(2026, 3, 8, 12));
    const copiedId = createFromTemplate('daily-template', null);
    if (!dailyId || !copiedId) throw new Error('Expected both template-based pages to be created.');
    await expect(applyTemplateTo('existing-note', 'daily-template')).resolves.toBe(true);
    expect(session.getState().pages['existing-note']?.extra.morrowNoteStyle).toEqual(templateStyle);
    await expect(applyTemplateTo('existing-note', 'empty-template')).resolves.toBe(true);
    expect(session.getState().pages['existing-note']?.extra.morrowNoteStyle).toEqual(templateStyle);
    await expect(applyTemplateTo('unstyled-existing-note', 'empty-template')).resolves.toBe(true);
    expect(session.getState().pages['unstyled-existing-note']?.extra.morrowNoteStyle).toBeUndefined();
    expect(session.getState().pages[dailyId]?.extra.morrowNoteStyle).toEqual(templateStyle);
    expect(session.getState().pages[copiedId]?.extra.morrowNoteStyle).toEqual(templateStyle);

    await session.flush();
    for (const id of [dailyId, copiedId]) {
      const path = session.pathOf(id);
      if (!path) throw new Error(`Missing file path for created page ${id}.`);
      const source = vault.text(path);
      if (source === undefined) throw new Error(`Missing saved source for created page ${id}.`);
      expect(readPageText(source).extra.morrowNoteStyle).toEqual(templateStyle);
    }

    await session.close();
    session = null;
    const reloaded = await WorkspaceSession.open(new VaultRepository(vault, () => 'unexpected-new-id'), {
      delayMs: 0,
    });
    if (!reloaded.ok) throw new Error(reloaded.error);
    session = reloaded.value;
    for (const id of [dailyId, copiedId])
      expect(session.getState().pages[id]?.extra.morrowNoteStyle).toEqual(templateStyle);
  });

  it('keeps the new-page default when a template is saved from empty or metadata-only notes', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-copy-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const defaultAtSave: NoteStyle = {
      font: 'mono',
      fontSize: 14.5,
      lineHeight: 1.75,
      blockSpacing: 8,
      width: 'comfortable',
    };
    const changedDefault: NoteStyle = {
      font: 'sans',
      fontSize: 21,
      lineHeight: 1.82,
      blockSpacing: 13,
      width: 'full',
    };
    const explicitRawStyle = {
      font: 'serif',
      fontSize: 19,
      lineHeight: 1.74,
      blockSpacing: 12,
      width: 'wide',
      futureStyle: { mode: 'keep', token: '{{title}}' },
    };
    const metadata = { owner: 'original author', custom: { source: 'external' } };
    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };

    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    const sources = [
      { id: 'empty-source', title: 'Empty source', extra: {} },
      { id: 'metadata-source', title: 'Metadata source', extra: metadata },
      {
        id: 'explicit-style-source',
        title: 'Explicit style source',
        extra: { owner: 'style author', morrowNoteStyle: explicitRawStyle },
      },
    ] as const;
    sources.forEach((source, index) => {
      execute({
        type: 'page.create',
        id: source.id,
        parentId: null,
        title: source.title,
        now: index + 2,
      });
      if (Object.keys(source.extra).length)
        execute({ type: 'page.setFields', id: source.id, extra: source.extra, now: index + 5 });
    });

    setPreferences({ defaultNoteStyle: defaultAtSave });
    for (const source of sources) saveAsTemplate(source.id);
    const sourceTemplates = Object.fromEntries(
      sources.map((source) => {
        const template = Object.values(session!.getState().pages).find(
          (page) => page.parentId === 'templates-root' && page.title === source.title,
        );
        if (!template) throw new Error(`No template copy was saved for ${source.id}.`);
        return [source.id, template.id];
      }),
    ) as Record<(typeof sources)[number]['id'], string>;

    expect(session.getState().pages['empty-source']?.extra).toEqual({});
    expect(session.getState().pages['metadata-source']?.extra).toEqual(metadata);
    expect(session.getState().pages['explicit-style-source']?.extra).toEqual({
      owner: 'style author',
      morrowNoteStyle: explicitRawStyle,
    });
    expect(session.getState().pages[sourceTemplates['empty-source']]?.extra).toEqual({
      morrowNoteStyle: defaultAtSave,
    });
    expect(session.getState().pages[sourceTemplates['metadata-source']]?.extra).toEqual({
      morrowNoteStyle: defaultAtSave,
      ...metadata,
    });
    expect(session.getState().pages[sourceTemplates['explicit-style-source']]?.extra).toEqual({
      owner: 'style author',
      morrowNoteStyle: explicitRawStyle,
    });

    await session.flush();
    await session.close();
    session = null;
    const reloaded = await WorkspaceSession.open(new VaultRepository(vault, () => 'unexpected-copy-id'), {
      delayMs: 0,
    });
    if (!reloaded.ok) throw new Error(reloaded.error);
    session = reloaded.value;
    setSession(session);

    setPreferences({ defaultNoteStyle: changedDefault });
    const createdPages = Object.fromEntries(
      sources.map((source) => {
        const id = createFromTemplate(sourceTemplates[source.id]!, null);
        if (!id) throw new Error(`No page was created from ${source.id}'s template.`);
        return [source.id, id];
      }),
    ) as Record<(typeof sources)[number]['id'], string>;

    expect(session.getState().pages[createdPages['empty-source']]?.extra).toEqual({
      morrowNoteStyle: defaultAtSave,
    });
    expect(session.getState().pages[createdPages['metadata-source']]?.extra).toEqual({
      morrowNoteStyle: defaultAtSave,
      ...metadata,
    });
    expect(session.getState().pages[createdPages['explicit-style-source']]?.extra).toEqual({
      owner: 'style author',
      morrowNoteStyle: explicitRawStyle,
    });
  });

  it('keeps all 200 source extras when the default style cannot fit', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'max-extra-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const keys = Array.from({ length: 200 }, (_, index) => `sourceField${String(index).padStart(3, '0')}`);
    const originalExtra = Object.fromEntries(keys.map((key, index) => [key, `source value ${index}`]));
    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };
    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    execute({
      type: 'page.create',
      id: 'max-extra-source',
      parentId: null,
      title: 'Maximum metadata source',
      now: 2,
    });
    execute({
      type: 'page.setFields',
      id: 'max-extra-source',
      extra: originalExtra,
      now: 3,
    });

    setPreferences({
      defaultNoteStyle: {
        font: 'serif',
        fontSize: 18,
        lineHeight: 1.7,
        blockSpacing: 10,
        width: 'wide',
      },
    });
    saveAsTemplate('max-extra-source');
    const template = Object.values(session.getState().pages).find(
      (page) => page.parentId === 'templates-root' && page.title === 'Maximum metadata source',
    );
    if (!template) throw new Error('The maximum metadata template was not created.');

    expect(session.getState().pages['max-extra-source']?.extra).toEqual(originalExtra);
    expect(Object.keys(template.extra)).toEqual(keys);
    expect(template.extra).toEqual(originalExtra);
    expect(template.extra.morrowNoteStyle).toBeUndefined();
    await session.flush();

    const sourcePath = session.pathOf('max-extra-source');
    const templatePath = session.pathOf(template.id);
    if (!sourcePath || !templatePath) throw new Error('The source or template file was not saved.');
    expect(readPageText(vault.text(sourcePath)!).extra).toEqual(originalExtra);
    expect(readPageText(vault.text(templatePath)!).extra).toEqual(originalExtra);

    await session.close();
    session = null;
    const reloaded = await WorkspaceSession.open(
      new VaultRepository(vault, () => 'unexpected-max-extra-id'),
      {
        delayMs: 0,
      },
    );
    if (!reloaded.ok) throw new Error(reloaded.error);
    session = reloaded.value;
    expect(session.getState().pages['max-extra-source']?.extra).toEqual(originalExtra);
    expect(Object.keys(session.getState().pages[template.id]!.extra)).toEqual(keys);
    expect(session.getState().pages[template.id]?.extra).toEqual(originalExtra);
  });

  it('rejects an unsafe template style before changing the body and preserves compatible vendor fields', async () => {
    const rawTarget = [
      '---',
      'title: Raw style target',
      'morrowNoteStyle: future-format-v2',
      '---',
      'Original body stays byte-for-byte.  ',
      '',
    ].join('\n');
    const vault = new MemoryVault({ 'Raw target.md': rawTarget });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-style-safety-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };
    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    execute({
      type: 'page.create',
      id: 'vendor-template',
      parentId: 'templates-root',
      title: 'Vendor template',
      now: 2,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Template body' }] }],
      },
    });
    execute({
      type: 'page.setFields',
      id: 'vendor-template',
      extra: {
        templateOnly: 'kept',
        morrowNoteStyle: {
          font: 'serif',
          fontSize: 19,
          lineHeight: 1.74,
          blockSpacing: 12,
          width: 'wide',
          vendorShared: { key: 'same' },
          vendorNew: { retained: true },
        },
      },
      now: 3,
    });
    execute({
      type: 'page.create',
      id: 'compatible-target',
      parentId: null,
      title: 'Compatible target',
      now: 4,
    });
    const oldStyle = {
      font: 'sans',
      fontSize: 16,
      lineHeight: 1.68,
      blockSpacing: 9,
      width: 'comfortable',
      vendorShared: { key: 'same' },
      vendorExisting: { retained: true },
    };
    execute({
      type: 'page.setFields',
      id: 'compatible-target',
      extra: { morrowNoteStyle: oldStyle, targetOnly: 'kept' },
      now: 5,
    });

    const rawTargetId = Object.keys(session.getState().pages).find(
      (id) => session!.pathOf(id) === 'Raw target.md',
    );
    if (!rawTargetId) throw new Error('Expected the raw-format target note.');
    await session.flush();
    const rawTargetPath = session.pathOf(rawTargetId);
    if (!rawTargetPath) throw new Error('Expected a saved path for the raw-format target.');
    const rawTargetFile = vault.text(rawTargetPath);
    if (rawTargetFile === undefined) throw new Error('Expected the raw-format target file to be saved.');
    const rawTargetDoc = session.getState().docs[rawTargetId];
    expect(await applyTemplateTo(rawTargetId, 'vendor-template')).toBe(false);
    expect(session.getState().docs[rawTargetId]).toEqual(rawTargetDoc);
    expect(rawTargetFile).toContain('morrowNoteStyle: future-format-v2');
    expect(vault.text(rawTargetPath)).toBe(rawTargetFile);

    expect(await applyTemplateTo('compatible-target', 'vendor-template')).toBe(true);
    expect(session.getState().pages['compatible-target']?.extra).toEqual({
      morrowNoteStyle: {
        font: 'serif',
        fontSize: 19,
        lineHeight: 1.74,
        blockSpacing: 12,
        width: 'wide',
        vendorShared: { key: 'same' },
        vendorExisting: { retained: true },
        vendorNew: { retained: true },
      },
      targetOnly: 'kept',
      templateOnly: 'kept',
    });

    execute({
      type: 'page.create',
      id: 'conflicting-target',
      parentId: null,
      title: 'Conflicting target',
      now: 6,
    });
    execute({
      type: 'page.setFields',
      id: 'conflicting-target',
      extra: {
        morrowNoteStyle: {
          ...oldStyle,
          vendorShared: { key: 'different' },
        },
      },
      now: 7,
    });
    const conflictingDoc = session.getState().docs['conflicting-target'];
    const conflictingExtra = session.getState().pages['conflicting-target']?.extra;
    expect(await applyTemplateTo('conflicting-target', 'vendor-template')).toBe(false);
    expect(session.getState().docs['conflicting-target']).toEqual(conflictingDoc);
    expect(session.getState().pages['conflicting-target']?.extra).toEqual(conflictingExtra);
  });

  it('rejects a 201-field template composition without changing the target', async () => {
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-limit-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };
    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    execute({
      type: 'page.create',
      id: 'large-template',
      parentId: 'templates-root',
      title: 'Large template',
      now: 2,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Template body' }] }],
      },
    });
    const templateExtra: Record<string, unknown> = Object.fromEntries(
      Array.from({ length: 199 }, (_, index) => [`templateExtra${String(index).padStart(3, '0')}`, index]),
    );
    templateExtra.morrowNoteStyle = {
      font: 'serif',
      fontSize: 19,
      lineHeight: 1.74,
      blockSpacing: 12,
      width: 'wide',
    };
    execute({ type: 'page.setFields', id: 'large-template', extra: templateExtra, now: 3 });
    execute({ type: 'page.create', id: 'limit-target', parentId: null, title: 'Limit target', now: 4 });
    execute({
      type: 'page.setFields',
      id: 'limit-target',
      extra: { unrelatedTargetField: 'preserve me' },
      now: 5,
    });
    await session.flush();

    const originalDoc = session.getState().docs['limit-target'];
    const originalExtra = session.getState().pages['limit-target']?.extra;
    const originalPath = session.pathOf('limit-target');
    if (!originalPath) throw new Error('Expected the target file path.');
    const originalFile = vault.text(originalPath);
    expect(await applyTemplateTo('limit-target', 'large-template')).toBe(false);
    expect(session.getState().docs['limit-target']).toEqual(originalDoc);
    expect(session.getState().pages['limit-target']?.extra).toEqual(originalExtra);
    expect(vault.text(originalPath)).toBe(originalFile);
  });

  it('keeps a template action on its captured session when another session reuses the page ids', async () => {
    setPreferences({ defaultNoteStyle: undefined });
    const vaultA = new PausedTemplateVault();
    const workspaceA = await seedTemplateWorkspace(vaultA);
    extraSessions.push(workspaceA);
    session = workspaceA;
    setSession(workspaceA);
    const targetPath = workspaceA.pathOf('target-note');
    if (!targetPath) throw new Error('Expected the target path in session A.');

    vaultA.pauseNextWrite(targetPath);
    const queued = workspaceA.execute({
      type: 'page.setDoc',
      id: 'target-note',
      doc: markdownToDoc('Session A pending body.\n'),
      now: 10,
    });
    expect(queued.ok).toBe(true);
    const savingA = workspaceA.flush();
    await vaultA.waitUntilPaused();

    const applying = applyTemplateTo('target-note', 'template-note');
    const vaultB = new MemoryVault();
    const workspaceB = await seedTemplateWorkspace(vaultB);
    session = workspaceB;
    setSession(workspaceB);
    vaultA.release();

    expect(await savingA).toBe(true);
    expect(await applying).toBe(false);
    expect(workspaceB.getState().docs['target-note']).toEqual(markdownToDoc('Original target body.\n'));
    expect(workspaceB.getState().pages['target-note']?.extra.templateOnly).toBeUndefined();
    expect(workspaceB.getState().pages['target-note']?.extra.morrowNoteStyle).toMatchObject({ font: 'sans' });
  });

  it('rejects a pending template when the same target receives late body and metadata edits', async () => {
    setPreferences({ defaultNoteStyle: undefined });
    const vault = new PausedTemplateVault();
    session = await seedTemplateWorkspace(vault);
    setSession(session);
    const targetPath = session.pathOf('target-note');
    if (!targetPath) throw new Error('Expected the target path.');

    vault.pauseNextWrite(targetPath);
    const queued = session.execute({
      type: 'page.setDoc',
      id: 'target-note',
      doc: markdownToDoc('Earlier save.\n'),
      now: 10,
    });
    expect(queued.ok).toBe(true);
    const saving = session.flush();
    await vault.waitUntilPaused();

    const applying = applyTemplateTo('target-note', 'template-note');
    const userDoc = markdownToDoc('USER LATE EDIT.\n');
    const bodyEdit = session.execute({ type: 'page.setDoc', id: 'target-note', doc: userDoc, now: 11 });
    const lateExtra = { ...session.getState().pages['target-note']!.extra, userLateMetadata: 'keep' };
    const metadataEdit = session.execute({
      type: 'page.setFields',
      id: 'target-note',
      extra: lateExtra,
      now: 12,
    });

    vault.release();
    expect(bodyEdit.ok).toBe(true);
    expect(metadataEdit.ok).toBe(true);
    await saving;
    expect(await applying).toBe(false);
    expect(await session.flush()).toBe(true);
    expect(session.getState().docs['target-note']).toEqual(userDoc);
    expect(session.getState().pages['target-note']?.extra.userLateMetadata).toBe('keep');
    expect(session.getState().pages['target-note']?.extra.templateOnly).toBeUndefined();
    expect(session.getState().pages['target-note']?.extra.morrowNoteStyle).toMatchObject({ font: 'sans' });
    const saved = vault.text(targetPath);
    if (saved === undefined) throw new Error('Expected the target file to be saved.');
    expect(readPageText(saved).body).toContain('USER LATE EDIT.');
    expect(readPageText(saved).extra.userLateMetadata).toBe('keep');
  });

  it('keeps edits made after the atomic template batch while its file write is pending', async () => {
    setPreferences({ defaultNoteStyle: undefined });
    const vault = new PausedTemplateVault();
    session = await seedTemplateWorkspace(vault);
    setSession(session);
    const targetPath = session.pathOf('target-note');
    if (!targetPath) throw new Error('Expected the target path.');
    vault.pauseNextWrite(targetPath);

    const applying = applyTemplateTo('target-note', 'template-note');
    await vault.waitUntilPaused();
    const userDoc = markdownToDoc('USER LATE EDIT after template selection.\n');
    const bodyEdit = session.execute({ type: 'page.setDoc', id: 'target-note', doc: userDoc, now: 20 });
    const latestExtra = { ...session.getState().pages['target-note']!.extra, userLateMetadata: 'keep' };
    const metadataEdit = session.execute({
      type: 'page.setFields',
      id: 'target-note',
      extra: latestExtra,
      now: 21,
    });

    vault.release();
    expect(bodyEdit.ok).toBe(true);
    expect(metadataEdit.ok).toBe(true);
    expect(await applying).toBe(true);
    expect(await session.flush()).toBe(true);
    expect(session.getState().docs['target-note']).toEqual(userDoc);
    expect(session.getState().pages['target-note']?.extra.userLateMetadata).toBe('keep');
    expect(session.getState().pages['target-note']?.extra.templateOnly).toBe('copy');
    expect(session.getState().pages['target-note']?.extra.morrowNoteStyle).toMatchObject({
      font: 'serif',
      vendorExisting: { retained: true },
      vendorNew: { retained: true },
    });
    const saved = vault.text(targetPath);
    if (saved === undefined) throw new Error('Expected the target file to be saved.');
    expect(readPageText(saved).body).toContain('USER LATE EDIT after template selection.');
    expect(readPageText(saved).extra.userLateMetadata).toBe('keep');
    expect(readPageText(saved).extra.templateOnly).toBe('copy');
  });

  it('preflights opaque normal and raw or overflowing daily templates before creating pages', async () => {
    setPreferences({ defaultNoteStyle: undefined });
    const vault = new MemoryVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'template-create-guard-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);

    const execute = (command: Command) => {
      const result = session!.execute(command);
      if (!result.ok) throw new Error(result.error);
    };
    execute({
      type: 'page.create',
      id: 'templates-root',
      parentId: null,
      title: 'Templates',
      kind: 'templates',
      now: 1,
    });
    execute({
      type: 'page.create',
      id: 'opaque-template',
      parentId: 'templates-root',
      title: 'Opaque template',
      now: 2,
      doc: markdownToDoc('Opaque body.\n'),
    });
    execute({
      type: 'page.setFields',
      id: 'opaque-template',
      extra: { morrowNoteStyle: 'future-format-v2', vendorField: 'keep' },
      now: 3,
    });
    execute({
      type: 'page.create',
      id: 'daily-template',
      parentId: 'templates-root',
      title: 'Daily note',
      now: 4,
      doc: markdownToDoc('Daily body.\n'),
    });
    execute({
      type: 'page.setFields',
      id: 'daily-template',
      extra: { morrowNoteStyle: 'future-format-v2' },
      now: 5,
    });
    await session.flush();
    const initialIds = Object.keys(session.getState().pages).sort();

    expect(createFromTemplate('opaque-template', null)).toBeNull();
    expect(Object.keys(session.getState().pages).sort()).toEqual(initialIds);
    expect(ensureToday(new Date(2026, 4, 12, 12))).toBeNull();
    expect(Object.keys(session.getState().pages).sort()).toEqual(initialIds);

    const dailyOverflow = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`dailyExtra${String(index).padStart(3, '0')}`, index]),
    );
    execute({ type: 'page.setFields', id: 'daily-template', extra: dailyOverflow, now: 6 });
    setPreferences({ defaultNoteStyle: TEMPLATE_STYLE });
    expect(ensureToday(new Date(2026, 4, 13, 12))).toBeNull();
    expect(Object.keys(session.getState().pages).sort()).toEqual(initialIds);
    expect(session.getState().pages['daily-template']?.extra).toEqual(dailyOverflow);
  });
});
