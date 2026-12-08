import { afterEach, describe, expect, it, vi } from 'vitest';
import { markdownToDoc } from '../core/markdown/parse';
import type { NoteStyle } from '../core/noteStyle';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { MemoryVault } from '../storage/memoryVault';
import { WorkspaceSession } from '../storage/session';
import { VaultRepository } from '../storage/vaultRepository';
import type { WorkspaceSession as Session } from '../storage/session';
import { NoteStyleBatchService } from './noteStyleBatch';
import type { NoteStyleBatchService as Service } from './noteStyleBatch';

let sequence = 0;
const nextId = () => `note-style-batch-${++sequence}`;

const DEFAULT: NoteStyle = {
  font: 'serif',
  fontSize: 20,
  lineHeight: 1.9,
  blockSpacing: 15,
  width: 'wide',
};

const OLD_STYLE = {
  font: 'sans',
  fontSize: 16,
  lineHeight: 1.68,
  blockSpacing: 9,
  width: 'comfortable',
} satisfies NoteStyle;

async function open(vault: MemoryVault): Promise<Session> {
  const result = await WorkspaceSession.open(new VaultRepository(vault, nextId), { delayMs: 0 });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function pageIdAt(session: Session, path: string): string {
  const id = Object.keys(session.getState().pages).find((candidate) => session.pathOf(candidate) === path);
  if (!id) throw new Error(`No page at ${path}`);
  return id;
}

function testService(initial: Session): {
  service: Service;
  setSession(session: Session): void;
} {
  let session = initial;
  let generation = 1;
  const workspaceListeners = new Set<() => void>();
  const preferenceListeners = new Set<() => void>();
  const service = new NoteStyleBatchService({
    getSession: () => session,
    getGeneration: () => generation,
    getDefaultStyle: () => DEFAULT,
    subscribeWorkspace: (listener) => {
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
    subscribePreferences: (listener) => {
      preferenceListeners.add(listener);
      return () => preferenceListeners.delete(listener);
    },
  });
  return {
    service,
    setSession(next) {
      session = next;
      generation += 1;
      for (const listener of [...workspaceListeners]) listener();
      for (const listener of [...preferenceListeners]) listener();
    },
  };
}

class HookVault extends MemoryVault {
  afterWrite: ((path: string) => void) | null = null;
  beforeApply: ((ops: VaultOp[]) => void) | null = null;

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    this.beforeApply?.(ops);
    const result = await super.apply(ops);
    for (const op of ops) {
      if (op.op === 'write' && op.path.toLowerCase().endsWith('.md')) this.afterWrite?.(op.path);
    }
    return result;
  }
}

const openSessions: Session[] = [];

async function opened(vault: MemoryVault): Promise<Session> {
  const session = await open(vault);
  openSessions.push(session);
  return session;
}

async function openedRepository(repository: VaultRepository): Promise<Session> {
  const result = await WorkspaceSession.open(repository, { delayMs: 0 });
  if (!result.ok) throw new Error(result.error);
  openSessions.push(result.value);
  return result.value;
}

class MarkHookRepository extends VaultRepository {
  afterMark: (() => void) | null = null;

  override async markInitialized(): Promise<void> {
    await super.markInitialized();
    this.afterMark?.();
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openSessions.length) await openSessions.pop()!.close();
});

describe('integrated note style batches', () => {
  it('previews without writing, separates existing styles, and preserves neighboring notes', async () => {
    const vault = new MemoryVault({
      'Eligible.md': '# Eligible\n',
      'Neighbor.md': [
        '---',
        'morrowNoteStyle:',
        '  font: sans',
        '  fontSize: 16',
        '  lineHeight: 1.68',
        '  blockSpacing: 9',
        '  width: comfortable',
        '---',
        '# Leave this style alone',
        '',
      ].join('\n'),
      'Unsupported.md': '---\nmorrowNoteStyle: legacy-format\n---\nKeep this format.\n',
    });
    const session = await opened(vault);
    const service = testService(session).service;
    const eligibleBefore = vault.text('Eligible.md');
    const neighborBefore = vault.text('Neighbor.md');
    const unsupportedBefore = vault.text('Unsupported.md');

    const preview = service.createPreview('preserve');
    expect(preview?.summary).toMatchObject({ candidateCount: 1, preservedCount: 2, titles: ['Eligible'] });
    expect(vault.text('Eligible.md')).toBe(eligibleBefore);
    expect(vault.text('Neighbor.md')).toBe(neighborBefore);

    const overwrite = service.createPreview('overwrite');
    expect(overwrite?.summary).toMatchObject({
      candidateCount: 2,
      preservedCount: 0,
      protectedFormatCount: 1,
    });
    expect(vault.text('Neighbor.md')).toBe(neighborBefore);
    expect(vault.text('Unsupported.md')).toBe(unsupportedBefore);
  });

  it('includes physical journal and template Markdown while excluding pseudo containers', async () => {
    const vault = new MemoryVault({
      'Journal.md': '---\nkind: journal\n---\n# Journal\n',
      'Templates.md': '---\nkind: templates\n---\n# Templates\n',
      'Regular.md': '# Regular\n',
    });
    const session = await opened(vault);
    const service = testService(session).service;

    expect(service.createPreview('preserve')?.summary).toMatchObject({
      candidateCount: 3,
      unsupportedContainerCount: 0,
    });

    const pseudo = session.execute({
      type: 'page.create',
      id: 'pseudo-journal',
      parentId: null,
      title: 'Journal without a file',
      kind: 'journal',
      now: Date.now(),
    });
    expect(pseudo.ok).toBe(true);
    expect(service.createPreview('preserve')?.summary).toMatchObject({
      candidateCount: 3,
      unsupportedContainerCount: 1,
    });
  });

  it('round-trips partial styles, absent and null values, YAML spellings, BOM, CRLF, and neighboring content', async () => {
    const partial = '\uFEFF---\r\nmorrowNoteStyle:\r\n  font: serif\r\n  width: null\r\n  futureTweak: retained\r\nsideSetting: "quoted"\r\n---\r\n# Partial body\r\n';
    const lexical = '\uFEFF---\r\nmorrowNoteStyle:\r\n  font: "sans"\r\n  fontSize: 0x10\r\n  lineHeight: 1.680\r\n  blockSpacing: 09\r\n  width: comfortable\r\n  futureTweak: "retained"\r\nsideSetting: 0x10\r\n---\r\n# Lexical body\r\n';
    const vault = new MemoryVault({ 'Partial.md': partial, 'Lexical.md': lexical });
    const session = await opened(vault);
    const service = testService(session).service;
    const preview = service.createPreview('overwrite')!;

    expect(preview.summary.candidateCount).toBe(2);
    const result = await service.confirm(preview);
    expect(result).toMatchObject({ confirmedCount: 2, refusedCount: 0, unattemptedCount: 0 });
    expect(vault.text('Partial.md')).toContain('fontSize: 20');
    expect(vault.text('Partial.md')).toContain('futureTweak: retained');
    expect(vault.text('Lexical.md')).toContain('futureTweak: "retained"');
    expect(vault.text('Lexical.md')).toContain('sideSetting: 0x10');

    const undo = await service.undoLast();
    expect(undo).toMatchObject({ restoredCount: 2, skippedCount: 0, refusedCount: 0 });
    expect(vault.text('Partial.md')).toBe(partial);
    expect(vault.text('Lexical.md')).toBe(lexical);
  });

  it('rejects a stale preview before writing any note', async () => {
    const vault = new MemoryVault({ 'One.md': '# One\n', 'Neighbor.md': '# Neighbor\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    const preview = service.createPreview('preserve')!;
    const firstId = pageIdAt(session, 'One.md');
    const changed = session.execute({
      type: 'page.rename',
      id: firstId,
      title: 'Renamed after preview',
      now: Date.now(),
    });
    expect(changed.ok).toBe(true);
    await session.flush();
    const beforeConfirm = vault.text('One.md');

    const result = await service.confirm(preview);
    expect(result).toMatchObject({ stale: true, confirmedCount: 0, unattemptedCount: 2 });
    expect(vault.text('One.md')).toBe(beforeConfirm);
    expect(vault.text('Neighbor.md')).toBe('# Neighbor\n');
  });

  it('undoes only notes whose style still matches and preserves later content and unknown settings', async () => {
    const vault = new MemoryVault({
      'Styled.md': [
        '---',
        'morrowNoteStyle:',
        '  # keep unknown settings and comments',
        '  font: sans',
        '  fontSize: 16',
        '  lineHeight: 1.68',
        '  blockSpacing: 9',
        '  width: comfortable',
        '  formulaResultBackground: false',
        '  futureTweak: retained',
        '---',
        '# Before',
        '',
      ].join('\n'),
      'Blank.md': '# Blank\n',
      'Changed.md': '# Changed\n',
    });
    const session = await opened(vault);
    const service = testService(session).service;
    const preview = service.createPreview('overwrite')!;
    const confirmation = await service.confirm(preview);
    expect(confirmation).toMatchObject({ confirmedCount: 3, refusedCount: 0, unattemptedCount: 0 });
    expect(vault.text('Styled.md')).toContain('futureTweak: retained');
    expect(vault.text('Styled.md')).toContain('formulaResultBackground: false');

    const styledId = pageIdAt(session, 'Styled.md');
    const changedId = pageIdAt(session, 'Changed.md');
    const bodyEdit = session.execute({
      type: 'page.setDoc',
      id: styledId,
      doc: markdownToDoc('# Edited after the batch\n\nKeep this paragraph.\n'),
      now: Date.now(),
    });
    expect(bodyEdit.ok).toBe(true);
    await session.flush();

    const changedStyle = session.readNoteStyle(changedId);
    if (!changedStyle.ok) throw new Error(changedStyle.message);
    const laterStyle: NoteStyle = { ...DEFAULT, font: 'mono', fontSize: 15 };
    const laterWrite = await session.setNoteStyle({
      pageId: changedId,
      style: laterStyle,
      expectedRevision: changedStyle.value.revision,
    });
    expect(laterWrite.ok).toBe(true);

    const undone = await service.undoLast();
    expect(undone).toMatchObject({ restoredCount: 2, skippedCount: 1, refusedCount: 0 });
    expect(undone?.outcomes.map(({ title, status }) => [title, status])).toContainEqual([
      'Changed',
      'skipped',
    ]);
    expect(vault.text('Styled.md')).toContain('# Edited after the batch');
    expect(vault.text('Styled.md')).toContain('Keep this paragraph.');
    expect(vault.text('Styled.md')).toContain('futureTweak: retained');
    expect(vault.text('Styled.md')).toContain('formulaResultBackground: false');
    expect(session.readNoteStyle(styledId)).toMatchObject({ ok: true, value: { style: OLD_STYLE } });
    expect(vault.text('Blank.md')).not.toContain('morrowNoteStyle');
    expect(session.readNoteStyle(changedId)).toMatchObject({ ok: true, value: { style: laterStyle } });
    expect(service.getUndoAvailable()).toBe(false);
  });

  it('stops after a note changes during confirmation and leaves the rest unattempted', async () => {
    const vault = new HookVault({ 'A.md': '# A\n', 'B.md': '# B\n', 'C.md': '# C\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    let externallyChanged = false;
    vault.afterWrite = (path) => {
      if (path === 'A.md' && !externallyChanged) {
        externallyChanged = true;
        vault.external({ 'B.md': '# Changed in another app while the batch was running.\n' });
      }
    };
    const preview = service.createPreview('preserve')!;

    const result = await service.confirm(preview);
    expect(result).toMatchObject({ confirmedCount: 1, refusedCount: 1, unattemptedCount: 1 });
    expect(result.outcomes.map(({ title, status }) => [title, status])).toContainEqual(['B', 'refused']);
    expect(result.outcomes.map(({ title, status }) => [title, status])).toContainEqual(['C', 'unattempted']);
    expect(vault.text('A.md')).toContain('morrowNoteStyle:');
    expect(vault.text('B.md')).toBe('# Changed in another app while the batch was running.\n');
    expect(vault.text('B.md')).not.toContain('morrowNoteStyle:');
    expect(vault.text('C.md')).toBe('# C\n');
  });

  it('rechecks workspace authorization after queue flush before applying', async () => {
    const vault = new HookVault({ 'One.md': '# One\n', 'Two.md': '# Two\n' });
    const session = await opened(vault);
    const replacement = await opened(new MemoryVault({ 'Other.md': '# Other\n' }));
    const { service, setSession } = testService(session);
    const preview = service.createPreview('preserve')!;
    const originalFlush = session.queue.flush.bind(session.queue);
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      const saved = await originalFlush();
      setSession(replacement);
      return saved;
    });

    const result = await service.confirm(preview);
    expect(result).toMatchObject({ confirmedCount: 0, refusedCount: 0, unattemptedCount: 2, blocked: true });
    expect(result.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['One', 'unattempted'],
      ['Two', 'unattempted'],
    ]);
    expect(vault.text('One.md')).toBe('# One\n');
    expect(vault.text('Two.md')).toBe('# Two\n');
  });

  it('rechecks authorization after repository initialization before applying', async () => {
    const vault = new HookVault({ 'One.md': '# One\n', 'Two.md': '# Two\n' });
    const repository = new MarkHookRepository(vault, nextId);
    const session = await openedRepository(repository);
    const service = testService(session).service;
    repository.afterMark = () => {
      session.setMutationFenced(true);
      session.setMutationFenced(false);
    };

    const result = await service.confirm(service.createPreview('preserve')!);
    expect(result).toMatchObject({ confirmedCount: 0, refusedCount: 0, unattemptedCount: 2, blocked: true });
    expect(result.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['One', 'unattempted'],
      ['Two', 'unattempted'],
    ]);
    expect(vault.text('One.md')).toBe('# One\n');
    expect(vault.text('Two.md')).toBe('# Two\n');
  });

  it('preserves an external CAS edit and stops the apply batch before the third note', async () => {
    const vault = new HookVault({ 'A.md': '# A\n', 'B.md': '# B\n', 'C.md': '# C\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    vault.beforeApply = (ops) => {
      if (!ops.some((op) => op.op === 'write' && op.path === 'B.md')) return;
      vault.beforeApply = null;
      vault.external({ 'B.md': '# External edit to B\n' });
    };

    const result = await service.confirm(service.createPreview('preserve')!);
    expect(result).toMatchObject({ confirmedCount: 1, refusedCount: 1, unattemptedCount: 1, blocked: true });
    expect(result.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['A', 'confirmed'],
      ['B', 'refused'],
      ['C', 'unattempted'],
    ]);
    expect(vault.text('B.md')).toBe('# External edit to B\n');
    expect(vault.text('C.md')).toBe('# C\n');
  });

  it('rechecks undo authorization after queue flush and leaves the applied style untouched', async () => {
    const vault = new HookVault({ 'One.md': '# One\n', 'Two.md': '# Two\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    await service.confirm(service.createPreview('preserve')!);
    const applied = { one: vault.text('One.md'), two: vault.text('Two.md') };
    const originalFlush = session.queue.flush.bind(session.queue);
    vi.spyOn(session.queue, 'flush').mockImplementation(async () => {
      const saved = await originalFlush();
      session.setMutationFenced(true);
      session.setMutationFenced(false);
      return saved;
    });

    const result = await service.undoLast();
    expect(result).toMatchObject({ restoredCount: 0, refusedCount: 0, unattemptedCount: 2, blocked: true });
    expect(result?.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['One', 'unattempted'],
      ['Two', 'unattempted'],
    ]);
    expect(vault.text('One.md')).toBe(applied.one);
    expect(vault.text('Two.md')).toBe(applied.two);
  });

  it('rechecks undo authorization after repository initialization before restoring', async () => {
    const vault = new HookVault({ 'One.md': '# One\n', 'Two.md': '# Two\n' });
    const repository = new MarkHookRepository(vault, nextId);
    const session = await openedRepository(repository);
    const service = testService(session).service;
    await service.confirm(service.createPreview('preserve')!);
    const applied = { one: vault.text('One.md'), two: vault.text('Two.md') };
    repository.afterMark = () => {
      session.setMutationFenced(true);
      session.setMutationFenced(false);
    };

    const result = await service.undoLast();
    expect(result).toMatchObject({ restoredCount: 0, refusedCount: 0, unattemptedCount: 2, blocked: true });
    expect(result?.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['One', 'unattempted'],
      ['Two', 'unattempted'],
    ]);
    expect(vault.text('One.md')).toBe(applied.one);
    expect(vault.text('Two.md')).toBe(applied.two);
  });

  it('stops Undo on a second-note CAS refusal and leaves the third note unattempted', async () => {
    const vault = new HookVault({ 'A.md': '# A\n', 'B.md': '# B\n', 'C.md': '# C\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    await service.confirm(service.createPreview('preserve')!);
    vault.beforeApply = (ops) => {
      if (!ops.some((op) => op.op === 'write' && op.path === 'B.md')) return;
      vault.beforeApply = null;
      vault.external({ 'B.md': '# External edit to B during undo\n' });
    };

    const result = await service.undoLast();
    expect(result).toMatchObject({ restoredCount: 1, refusedCount: 1, unattemptedCount: 1, blocked: true });
    expect(result?.outcomes.map(({ title, status }) => [title, status])).toEqual([
      ['A', 'restored'],
      ['B', 'refused'],
      ['C', 'unattempted'],
    ]);
    expect(vault.text('B.md')).toBe('# External edit to B during undo\n');
    expect(vault.text('C.md')).toContain('morrowNoteStyle:');
  });

  it('keeps the receipt when a vault observer throws after acknowledging the write', async () => {
    const original = '# One\n';
    const vault = new HookVault({ 'One.md': original });
    const session = await opened(vault);
    const service = testService(session).service;
    vault.afterWrite = (path) => {
      if (path === 'One.md') throw new Error('observer threw after the file write');
    };

    const applied = await service.confirm(service.createPreview('preserve')!);
    expect(applied).toMatchObject({ confirmedCount: 1, refusedCount: 0, unattemptedCount: 0 });
    expect(service.getUndoAvailable()).toBe(true);
    vault.afterWrite = null;
    const undone = await service.undoLast();
    expect(undone).toMatchObject({ restoredCount: 1, refusedCount: 0 });
    expect(vault.text('One.md')).toBe(original);
  });

  it('stops after a vault swap during the first write and reports remaining notes unattempted', async () => {
    const oldVault = new HookVault({ 'One.md': '# One\n', 'Neighbor.md': '# Neighbor\n' });
    const oldSession = await opened(oldVault);
    const newVault = new MemoryVault({ 'Neighbor.md': '# New vault neighbor\n' });
    const newSession = await opened(newVault);
    const { service, setSession } = testService(oldSession);
    let firstWrite = true;
    let firstPath = '';
    oldVault.afterWrite = (path) => {
      if (firstWrite) {
        firstWrite = false;
        firstPath = path;
        setSession(newSession);
      }
    };
    const preview = service.createPreview('preserve')!;

    const result = await service.confirm(preview);
    expect(result).toMatchObject({ confirmedCount: 1, blocked: true });
    expect(result.unattemptedCount).toBe(1);
    expect(oldVault.text(firstPath)).toContain('morrowNoteStyle:');
    expect(oldVault.text(firstPath === 'One.md' ? 'Neighbor.md' : 'One.md')).not.toContain(
      'morrowNoteStyle:',
    );
    expect(newVault.text('Neighbor.md')).toBe('# New vault neighbor\n');
    expect(service.getUndoAvailable()).toBe(false);
  });

  it('keeps interruption sticky across a temporary mutation fence', async () => {
    const vault = new HookVault({ 'One.md': '# One\n', 'Neighbor.md': '# Neighbor\n' });
    const session = await opened(vault);
    const service = testService(session).service;
    let interrupted = false;
    let firstPath = '';
    vault.afterWrite = (path) => {
      if (!interrupted) {
        interrupted = true;
        firstPath = path;
        session.setMutationFenced(true);
        session.setMutationFenced(false);
      }
    };
    const preview = service.createPreview('preserve')!;

    const result = await service.confirm(preview);
    expect(result).toMatchObject({ confirmedCount: 1, blocked: true });
    expect(result.unattemptedCount).toBe(1);
    expect(vault.text(firstPath)).toContain('morrowNoteStyle:');
    expect(vault.text(firstPath === 'One.md' ? 'Neighbor.md' : 'One.md')).not.toContain('morrowNoteStyle:');
  });
});
