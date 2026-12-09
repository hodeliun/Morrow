import { describe, expect, it } from 'vitest';
import { markdownToDoc } from '../core/markdown/parse';
import { splitFrontmatter } from '../core/vault/frontmatter';
import type { NoteStyle } from '../core/noteStyle';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import type { PageId } from '../core/model';
import { VaultRepository } from './vaultRepository';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';

let idCounter = 0;
const nextId = () => `note-style-${++idCounter}`;

const ORIGINAL = [
  '---',
  '# page comment stays',
  'title: Note',
  'morrowNoteStyle:',
  '  # saved font comment stays',
  '  font: sans # inline comment stays',
  '  fontSize: 16',
  '  lineHeight: 1.68',
  '  blockSpacing: 9',
  '  width: comfortable',
  '  futureSetting:',
  '    # future comment stays',
  '    mode: retained',
  'futureYaml:',
  '  # sibling comment stays',
  '  value: retained',
  '---',
  '# Exact body  ',
  '',
  '  spacing stays   ',
  '',
].join('\n');

const EDITED: NoteStyle = {
  font: 'serif',
  fontSize: 19.5,
  lineHeight: 1.84,
  blockSpacing: 17,
  width: 'wide',
  formulaResultBackground: false,
};

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const result = await WorkspaceSession.open(new VaultRepository(vault, nextId), { delayMs: 0 });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function pageIdAt(session: WorkspaceSession, path: string): PageId {
  const id = Object.keys(session.getState().pages).find((candidate) => session.pathOf(candidate) === path);
  if (!id) throw new Error(`No page at ${path}`);
  return id;
}

class ExternalConflictVault extends MemoryVault {
  conflict: { path: string; text: string } | null = null;

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    const conflict = this.conflict;
    if (conflict && ops.some((op) => (op.op === 'check' || op.op === 'write') && op.path === conflict.path)) {
      this.conflict = null;
      this.external({ [conflict.path]: conflict.text });
    }
    return super.apply(ops);
  }
}

class PausedWriteVault extends MemoryVault {
  private pauseNextNoteWrite = true;
  private markPaused!: () => void;
  private releasePaused!: () => void;
  private readonly paused = new Promise<void>((resolve) => {
    this.markPaused = resolve;
  });
  private readonly released = new Promise<void>((resolve) => {
    this.releasePaused = resolve;
  });

  async waitUntilPaused(): Promise<void> {
    await this.paused;
  }

  release(): void {
    this.releasePaused();
  }

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    if (
      this.pauseNextNoteWrite &&
      ops.some((op) => op.op === 'write' && op.path === 'Note.md')
    ) {
      this.pauseNextNoteWrite = false;
      this.markPaused();
      await this.released;
    }
    return super.apply(ops);
  }
}

describe('typed note style persistence', () => {
  it('updates only the style, preserves raw YAML and body, and reopens at the same page id', async () => {
    const vault = new MemoryVault({ 'Note.md': ORIGINAL, 'Untouched.md': 'Leave me alone.\n' });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const untouchedTime = vault.modifiedTime('Untouched.md');
    const initial = session.readNoteStyle(pageId);
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error(initial.message);
    expect(initial.value.style).toEqual({
      font: 'sans',
      fontSize: 16,
      lineHeight: 1.68,
      blockSpacing: 9,
      width: 'comfortable',
    });

    const saved = await session.setNoteStyle({
      pageId,
      style: EDITED,
      expectedRevision: initial.value.revision,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.value.pageId).toBe(pageId);
    expect(saved.value.style).toEqual(EDITED);

    const raw = vault.text('Note.md')!;
    const split = splitFrontmatter(raw);
    expect(split.body).toBe(splitFrontmatter(ORIGINAL).body);
    expect(split.data?.morrowNoteStyle).toEqual({
      ...EDITED,
      futureSetting: { mode: 'retained' },
    });
    expect(split.data?.futureYaml).toEqual({ value: 'retained' });
    for (const comment of [
      '# page comment stays',
      '# saved font comment stays',
      '# inline comment stays',
      '# future comment stays',
      '# sibling comment stays',
    ])
      expect(raw).toContain(comment);
    expect(vault.text('Untouched.md')).toBe('Leave me alone.\n');
    expect(vault.modifiedTime('Untouched.md')).toBe(untouchedTime);

    await session.close();
    const reopened = await open(vault);
    expect(pageIdAt(reopened, 'Note.md')).toBe(pageId);
    const afterReopen = reopened.readNoteStyle(pageId);
    expect(afterReopen.ok && afterReopen.value.style).toEqual(EDITED);
    await reopened.close();
  });

  it('rejects a stale dialog revision without changing the file', async () => {
    const vault = new MemoryVault({ 'Note.md': ORIGINAL });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const initial = session.readNoteStyle(pageId);
    if (!initial.ok) throw new Error(initial.message);
    const source = vault.text('Note.md');
    session.execute({
      type: 'page.rename',
      id: pageId,
      title: 'Updated while the dialog was open',
      now: Date.now(),
    });
    const result = await session.setNoteStyle({
      pageId,
      style: EDITED,
      expectedRevision: initial.value.revision,
    });
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' });
    expect(vault.text('Note.md')).toBe(source);
    await session.close();
  });

  it('refuses to rebase a style write over a source changed on disk', async () => {
    const vault = new ExternalConflictVault({ 'Note.md': ORIGINAL });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const initial = session.readNoteStyle(pageId);
    if (!initial.ok) throw new Error(initial.message);
    const external = '---\ntitle: External\nfutureYaml: keep\n---\nExternal body bytes stay.\n';
    vault.conflict = { path: 'Note.md', text: external };

    const result = await session.setNoteStyle({
      pageId,
      style: EDITED,
      expectedRevision: initial.value.revision,
    });
    expect(result).toMatchObject({ ok: false, code: 'save-conflict' });
    expect(vault.text('Note.md')).toBe(external);
    const current = session.readNoteStyle(pageId);
    expect(current.ok && current.value.style).not.toEqual(EDITED);
    await session.close();
  });

  it('checks the source even when the selected style is already saved', async () => {
    const vault = new ExternalConflictVault({ 'Note.md': ORIGINAL });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const initial = session.readNoteStyle(pageId);
    if (!initial.ok || !initial.value.style) throw new Error('Expected a saved style.');
    const external = '---\ntitle: External\n---\nDifferent body.\n';
    vault.conflict = { path: 'Note.md', text: external };

    const result = await session.setNoteStyle({
      pageId,
      style: initial.value.style,
      expectedRevision: initial.value.revision,
    });
    expect(result).toMatchObject({ ok: false, code: 'save-conflict' });
    expect(vault.text('Note.md')).toBe(external);
    await session.close();
  });

  it('captures queued document edits after a style write releases its exclusive slot', async () => {
    const vault = new PausedWriteVault({ 'Note.md': ORIGINAL });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const initial = session.readNoteStyle(pageId);
    if (!initial.ok) throw new Error(initial.message);

    const styleWrite = session.setNoteStyle({
      pageId,
      style: EDITED,
      expectedRevision: initial.value.revision,
    });
    await vault.waitUntilPaused();

    const body = markdownToDoc('Body edited while the style write is paused.\n');
    const bodyEdit = session.execute({ type: 'page.setDoc', id: pageId, doc: body, now: Date.now() });
    const bodyFlush = session.flush();
    vault.release();

    expect(bodyEdit.ok).toBe(true);
    expect(await styleWrite).toMatchObject({ ok: true });
    expect(await bodyFlush).toBe(true);
    expect(vault.text('Note.md')).toContain('Body edited while the style write is paused.');
    expect(splitFrontmatter(vault.text('Note.md')!).data?.morrowNoteStyle).toMatchObject(EDITED);

    await session.close();
    const reopened = await open(vault);
    expect(reopened.getState().docs[pageId]).toEqual(body);
    expect(reopened.readNoteStyle(pageId)).toMatchObject({ ok: true, value: { style: EDITED } });
    await reopened.close();
  });

  it('refuses a common retry if another session changed YAML, preserving that style bytes', async () => {
    const vault = new MemoryVault({ 'Note.md': ORIGINAL });
    const sessionA = await open(vault);
    await sessionA.markInitialized();
    const sessionB = await open(vault);
    const pageIdA = pageIdAt(sessionA, 'Note.md');
    const pageIdB = pageIdAt(sessionB, 'Note.md');
    const revisionA = sessionA.readNoteStyle(pageIdA);
    const revisionB = sessionB.readNoteStyle(pageIdB);
    if (!revisionA.ok || !revisionB.ok) throw new Error('Expected both sessions to read the note style.');

    expect(
      await sessionA.setNoteStyle({ pageId: pageIdA, style: EDITED, expectedRevision: revisionA.value.revision }),
    ).toMatchObject({ ok: true });
    const external = vault.text('Note.md')!;
    const blocked = await sessionB.setNoteStyle({
      pageId: pageIdB,
      style: EDITED,
      expectedRevision: revisionB.value.revision,
    });
    if (blocked.ok) throw new Error('The second session unexpectedly saved a stale style.');
    if (blocked.code !== 'save-conflict') throw new Error(`${blocked.code}: ${blocked.message}`);

    const body = markdownToDoc('B has a separate body edit.\n');
    expect(sessionB.execute({ type: 'page.setDoc', id: pageIdB, doc: body, now: Date.now() }).ok).toBe(true);
    expect(await sessionB.flush()).toBe(false);
    expect(sessionB.queue.status).toMatchObject({ state: 'error', errorCode: 'save-conflict' });
    expect(vault.text('Note.md')).toBe(external);
    expect(splitFrontmatter(external).data?.morrowNoteStyle).toMatchObject(EDITED);

    await sessionB.close();
    await sessionA.close();
  });

  it('preserves a YAML BOM, CRLF, and the exact Markdown body on a point style write', async () => {
    const body = '# Body with trailing spaces  \r\n\r\n  Keep these bytes.   \r\n';
    const source = `\uFEFF---\r\ntitle: Note\r\n---\r\n${body}`;
    const vault = new MemoryVault({ 'Note.md': source });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const revision = session.readNoteStyle(pageId);
    if (!revision.ok) throw new Error(revision.message);

    const saved = await session.setNoteStyle({ pageId, style: EDITED, expectedRevision: revision.value.revision });
    expect(saved).toMatchObject({ ok: true });
    const updated = vault.text('Note.md')!;
    expect(updated.startsWith('\uFEFF---\r\n')).toBe(true);
    expect(updated).toContain('morrowNoteStyle:\r\n');
    expect(splitFrontmatter(updated).body).toBe(body);
    await session.close();
    const reopened = await open(vault);
    expect(reopened.readNoteStyle(pageId)).toMatchObject({ ok: true, value: { style: EDITED } });
    await reopened.close();
  });

  it('adds style frontmatter to plain Markdown without rewriting its body', async () => {
    const body = '# Plain Markdown  \n\nText stays byte-for-byte.   \n';
    const vault = new MemoryVault({ 'Note.md': body });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');
    const revision = session.readNoteStyle(pageId);
    if (!revision.ok) throw new Error(revision.message);

    const saved = await session.setNoteStyle({ pageId, style: EDITED, expectedRevision: revision.value.revision });
    expect(saved).toMatchObject({ ok: true });
    const updated = vault.text('Note.md')!;
    expect(splitFrontmatter(updated).data?.morrowNoteStyle).toMatchObject(EDITED);
    expect(splitFrontmatter(updated).body).toBe(body);
    await session.close();
    const reopened = await open(vault);
    expect(reopened.readNoteStyle(pageId)).toMatchObject({ ok: true, value: { style: EDITED } });
    await reopened.close();
  });

  it('adds native icon and tag metadata to BOM-only Markdown without treating the BOM as invalid YAML', async () => {
    const body = '# Raw note\n\nPlain Markdown stays here.  \n';
    const vault = new MemoryVault({ 'Note.md': `\uFEFF${body}` });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');

    expect(session.execute({ type: 'page.setIcon', id: pageId, icon: '🌱', now: Date.now() }).ok).toBe(true);
    expect(session.execute({ type: 'page.setTags', id: pageId, tags: ['seedling'], now: Date.now() }).ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const saved = vault.text('Note.md')!;
    expect(saved.startsWith('\uFEFF---\n')).toBe(true);
    expect(splitFrontmatter(saved).data?.icon).toBe('🌱');
    expect(splitFrontmatter(saved).data?.tags).toEqual(['seedling']);
    expect(splitFrontmatter(saved).body).toBe(body);
    await session.close();

    const reopened = await open(vault);
    expect(reopened.getState().pages[pageId]).toMatchObject({ icon: '🌱', tags: ['seedling'] });
    expect(reopened.getState().docs[pageId]).toEqual(markdownToDoc(body));
    await reopened.close();
  });

  it('still refuses native metadata writes when a BOM-prefixed YAML block is invalid', async () => {
    const source = '\uFEFF---\ntitle: [broken\n---\nBody stays untouched.\n';
    const vault = new MemoryVault({ 'Note.md': source });
    const session = await open(vault);
    const pageId = pageIdAt(session, 'Note.md');

    const icon = session.execute({ type: 'page.setIcon', id: pageId, icon: '🌱', now: Date.now() });
    expect(icon.ok).toBe(false);
    expect(vault.text('Note.md')).toBe(source);
    await session.close();
  });
});
