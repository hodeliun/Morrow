import { describe, expect, it } from 'vitest';
import type { Command } from '../core/commands';
import { walk } from '../core/doc';
import type { DocNode, PageId } from '../core/model';
import { resolveFile } from '../core/vault/load';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let generatedId = 0;
const newId = () => `e003-move-resume-${++generatedId}`;

class PartialFailureVault extends MemoryVault {
  readonly attempts: VaultOp[][] = [];
  failBefore: ((op: VaultOp) => boolean) | null = null;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const attempted: VaultOp[] = [];
    this.attempts.push(attempted);
    const results: VaultOpResult[] = [];
    for (const op of operations) {
      attempted.push(op);
      if (this.failBefore?.(op)) {
        this.failBefore = null;
        results.push({ ok: false, code: 'error', message: 'injected failure before operation' });
        break;
      }
      const [result] = await super.apply([op]);
      results.push(result!);
      if (!result!.ok) break;
    }
    return results;
  }
}

function registryFor(paths: string[]): string {
  return JSON.stringify({
    version: 1,
    pages: Object.fromEntries(
      paths
        .filter((path) => path.endsWith('.md') || path.endsWith('.canvas'))
        .map((path, index) => [path, { id: `e003-page-${index + 1}` }]),
    ),
  });
}

function makeFiles(files: Record<string, string>): Record<string, string> {
  return {
    ...files,
    '.morrow/workspace.json': registryFor(Object.keys(files)),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  };
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 60_000 });
  if (!opened.ok) throw new Error(opened.error);
  const saved = await opened.value.flush();
  if (!saved) throw new Error('The synthetic vault did not finish its initial save.');
  return opened.value;
}

function pageIdAt(session: WorkspaceSession, path: string): PageId {
  const id = Object.keys(session.getState().pages).find((candidate) => session.pathOf(candidate) === path);
  if (!id) throw new Error(`No page at ${path}`);
  return id;
}

function execute(session: WorkspaceSession, commands: Command[]): void {
  const result = session.executeAll(commands);
  if (!result.ok) throw new Error(result.error);
}

function allPageLinks(doc: DocNode): DocNode[] {
  const links: DocNode[] = [];
  walk(doc, (node) => {
    if (node.type === 'pageLink') links.push(node);
    return true;
  });
  return links;
}

describe('E003 #360 resumable move/rename with native 2.3 and legacy links', () => {
  it('resumes an interrupted multi-file move after the first write without duplication, preserving query, fragments, attachments, covers and legacy YAML', async () => {
    const sourceYamlHeader = [
      '---',
      '# legacy fork metadata preserved verbatim',
      'okfId: okf_source_01',
      'legacyFlag: !!str 007',
      'defaults: &shared_meta',
      '  owner: polaris',
      'inherited: *shared_meta',
      '---',
    ].join('\n');

    const sourceBody = [
      '',
      '[Native block](./Target.md?view=compact&amp;tab=2#^sync-1)',
      '',
      '[Legacy bare](Target.md?legacy=1#Overview)',
      '',
      '[Root link](/Notes/Target.md?root=yes#^block-9)',
      '',
      '[Spaced](<./Target.md?q=a\\ b#Section%2F>)',
      '',
      '[[Target#^sync-1|Synced Alias]]',
      '',
      '![[Target#^sync-1]]',
      '',
      '[[Notes/Target#Overview]]',
      '',
      '![diagram](../assets/diagram.png)',
      '',
      '[spec.pdf](../assets/spec.pdf)',
      '',
    ].join('\n');

    const targetText = [
      '---',
      'title: Target',
      'customField: keep-target-yaml',
      '---',
      '## Overview',
      '',
      'Synced summary ^sync-1',
      '',
    ].join('\n');

    const indexText = [
      '---',
      'cover: Notes/Target/attachments/pic.png',
      'customIndex: untouched-key',
      '---',
      'See ![](Notes/Target/attachments/pic.png)',
      '',
    ].join('\n');

    const canvasText = JSON.stringify({
      nodes: [
        { id: 'n1', type: 'file', file: 'Notes/Target.md', x: 0, y: 0, width: 200, height: 100 },
        {
          id: 'n2',
          type: 'file',
          file: 'Notes/Target/attachments/pic.png',
          x: 240,
          y: 0,
          width: 200,
          height: 100,
        },
      ],
      edges: [],
    });

    const vault = new PartialFailureVault(
      makeFiles({
        'Notes/Source.md': `${sourceYamlHeader}\n${sourceBody}`,
        'Notes/Target.md': targetText,
        'Notes/Target/Child.md': 'Child ![](attachments/pic.png)\n',
        'Notes/Target/attachments/pic.png': 'PNGDATA',
        'assets/diagram.png': 'DIAGRAM',
        'assets/spec.pdf': 'PDFDATA',
        'Index.md': indexText,
        'Board.canvas': canvasText,
        'Archive/Keep.md': '# Archive\n',
        'Unrelated.md': 'Do not touch.\n',
      }),
    );

    const unrelatedMtime = vault.modifiedTime('Unrelated.md');
    const session = await open(vault);
    const sourceId = pageIdAt(session, 'Notes/Source.md');
    const targetId = pageIdAt(session, 'Notes/Target.md');
    const childId = pageIdAt(session, 'Notes/Target/Child.md');
    const indexId = pageIdAt(session, 'Index.md');
    const boardId = pageIdAt(session, 'Board.canvas');
    const archiveId = pageIdAt(session, 'Archive');

    try {
      vault.attempts.length = 0;
      // Let the target move/rename and its first write (`Archive/Target Renamed.md`) land,
      // then fail right before rewriting `Notes/Source.md`.
      let pageWritesSucceeded = 0;
      vault.failBefore = (op) => {
        if (op.op !== 'write' || !op.id) return false;
        pageWritesSucceeded += 1;
        return op.path === 'Notes/Source.md' || pageWritesSucceeded >= 2;
      };

      execute(session, [
        { type: 'page.move', id: targetId, parentId: archiveId },
        { type: 'page.rename', id: targetId, title: 'Target Renamed', now: 10 },
      ]);

      expect(await session.flush()).toBe(false);
      expect(session.pathOf(targetId)).toBe('Archive/Target Renamed.md');
      expect(session.pathOf(childId)).toBe('Archive/Target Renamed/Child.md');
      expect(vault.text('Archive/Target Renamed.md')).toContain('customField: keep-target-yaml');
      expect(vault.text('Archive/Target Renamed/Child.md')).toBe('Child ![](attachments/pic.png)\n');
      expect(vault.text('Archive/Target Renamed/attachments/pic.png')).toBe('PNGDATA');
      expect(vault.text('Notes/Target.md')).toBeUndefined();
      expect(vault.text('Notes/Source.md')).toBe(`${sourceYamlHeader}\n${sourceBody}`);
      expect(vault.text('Index.md')).toBe(indexText);

      // No duplicate files after interruption
      const pathsAfterInterrupt = vault.paths();
      expect(new Set(pathsAfterInterrupt).size).toBe(pathsAfterInterrupt.length);
      expect(pathsAfterInterrupt.filter((p) => p.includes('Target Renamed'))).toEqual([
        'Archive/Target Renamed.md',
        'Archive/Target Renamed/Child.md',
        'Archive/Target Renamed/attachments/pic.png',
      ]);

      // Resume and converge completely
      const retryStart = vault.attempts.length;
      expect(await session.flush()).toBe(true);
      expect(session.saveStatus.state).toBe('saved');
      expect(session.saveStatus.errorCode).toBeNull();

      const retryOps = vault.attempts.slice(retryStart).flat();
      // Target was already renamed and written in attempt 1; retry must NOT repeat them
      expect(retryOps.some((op) => op.op === 'rename')).toBe(false);
      expect(retryOps.some((op) => op.op === 'write' && op.path === 'Archive/Target Renamed.md')).toBe(false);

      const updatedSource = vault.text('Notes/Source.md')!;
      expect(updatedSource).toContain('# legacy fork metadata preserved verbatim');
      expect(updatedSource).toContain('okfId: okf_source_01');
      expect(updatedSource).toContain('legacyFlag: !!str 007');
      expect(updatedSource).toContain('defaults: &shared_meta');
      expect(updatedSource).toContain('inherited: *shared_meta');

      expect(updatedSource).toContain(
        '[Native block](../Archive/Target%20Renamed.md?view=compact&amp;tab=2#^sync-1)',
      );
      expect(updatedSource).toContain('[Legacy bare](../Archive/Target%20Renamed.md?legacy=1#Overview)');
      expect(updatedSource).toContain('[Root link](/Archive/Target%20Renamed.md?root=yes#^block-9)');
      expect(updatedSource).toContain('[Spaced](<../Archive/Target%20Renamed.md?q=a\\ b#Section%2F>)');
      expect(updatedSource).toContain('[[Target Renamed#^sync-1|Synced Alias]]');
      expect(updatedSource).toContain('![[Target Renamed#^sync-1]]');
      expect(updatedSource).toContain('[[Target Renamed#Overview]]');
      expect(updatedSource).toContain('![diagram](../assets/diagram.png)');
      expect(updatedSource).toContain('[spec.pdf](../assets/spec.pdf)');

      const updatedIndex = vault.text('Index.md')!;
      expect(updatedIndex).toContain('customIndex: untouched-key');
      expect(updatedIndex).toContain('cover: Archive/Target Renamed/attachments/pic.png');
      expect(updatedIndex).toContain('![](Archive/Target%20Renamed/attachments/pic.png)');

      const updatedCanvas = JSON.parse(vault.text('Board.canvas')!) as {
        nodes: Array<{ id: string; file: string }>;
      };
      expect(updatedCanvas.nodes.find((n) => n.id === 'n1')?.file).toBe('Archive/Target Renamed.md');
      expect(updatedCanvas.nodes.find((n) => n.id === 'n2')?.file).toBe(
        'Archive/Target Renamed/attachments/pic.png',
      );

      expect(vault.text('Archive/Target Renamed/Child.md')).toBe('Child ![](attachments/pic.png)\n');
      expect(vault.modifiedTime('Unrelated.md')).toBe(unrelatedMtime);

      // Registry has no duplicate entries and exact IDs
      const registry = JSON.parse(vault.text('.morrow/workspace.json')!) as {
        pages: Record<string, { id: string }>;
      };
      const ids = Object.values(registry.pages).map((entry) => entry.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(registry.pages['Archive/Target Renamed.md']?.id).toBe(targetId);
      expect(registry.pages['Notes/Target.md']).toBeUndefined();
      expect(registry.pages['Notes/Source.md']?.id).toBe(sourceId);
      expect(registry.pages['Index.md']?.id).toBe(indexId);
      expect(registry.pages['Board.canvas']?.id).toBe(boardId);

      // Reopen from disk and confirm convergence
      await session.close();
      const reopened = await open(vault);
      try {
        expect(pageIdAt(reopened, 'Archive/Target Renamed.md')).toBe(targetId);
        expect(pageIdAt(reopened, 'Notes/Source.md')).toBe(sourceId);
        expect(reopened.getState().pages[sourceId]?.extra).toMatchObject({
          okfId: 'okf_source_01',
          legacyFlag: '007',
        });
        expect(reopened.getState().pages[indexId]?.cover).toBe('Archive/Target Renamed/attachments/pic.png');
        const reopenedLinks = allPageLinks(reopened.getState().docs[sourceId]!);
        expect(reopenedLinks.every((link) => link.attrs?.id === targetId)).toBe(true);
        expect(reopenedLinks.map((link) => link.attrs?.anchor)).toEqual([
          '^sync-1',
          'Overview',
          '^block-9',
          'Section/',
          '^sync-1',
          '^sync-1',
          'Overview',
        ]);
        expect(reopened.currentFileId('Archive/Target Renamed/attachments/pic.png')).toBe(
          'Archive/Target Renamed/attachments/pic.png',
        );
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('recovers attachment and cover updates on Index.md when interrupted after page-link referrer write', async () => {
    const vault = new PartialFailureVault(
      makeFiles({
        'Recipes.md': '# Recipes\n',
        'Recipes/attachments/x.png': 'PNG',
        'Notes/Source.md': '[See Recipes](../Recipes.md?tab=1#top)\n',
        'Index.md': '---\ncover: Recipes/attachments/x.png\n---\nPic ![](Recipes/attachments/x.png)\n',
      }),
    );
    const session = await open(vault);
    const recipesId = pageIdAt(session, 'Recipes.md');

    try {
      vault.attempts.length = 0;
      vault.failBefore = (op) => op.op === 'write' && op.path === 'Index.md';

      execute(session, [{ type: 'page.rename', id: recipesId, title: 'Cooking', now: 12 }]);
      expect(await session.flush()).toBe(false);

      // Folder rename and Source.md link retarget already succeeded; Index.md did not
      expect(vault.text('Cooking/attachments/x.png')).toBe('PNG');
      expect(vault.text('Notes/Source.md')).toBe('[See Recipes](../Cooking.md?tab=1#top)\n');
      expect(vault.text('Index.md')).toContain('Recipes/attachments/x.png');

      const retryStart = vault.attempts.length;
      expect(await session.flush()).toBe(true);
      const retryOps = vault.attempts.slice(retryStart).flat();
      expect(retryOps.some((op) => op.op === 'rename')).toBe(false);
      expect(retryOps.some((op) => op.op === 'write' && op.path === 'Notes/Source.md')).toBe(false);
      expect(vault.text('Index.md')).toContain('cover: Cooking/attachments/x.png');
      expect(vault.text('Index.md')).toContain('![](Cooking/attachments/x.png)');
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('recovers moved source note relative attachment and Markdown links after failure before source write', async () => {
    const sourceHeader = ['---', 'okfId: okf_moved_source', 'customTag: keep-me', '---'].join('\n');
    const sourceBody = [
      '',
      '[Target](./Target.md?mode=edit#^block-7)',
      '',
      '![local](attachments/local.png)',
      '[Manual](Manual.pdf?download=1#top)',
      '',
    ].join('\n');
    const vault = new PartialFailureVault(
      makeFiles({
        'Notes/Source.md': `${sourceHeader}\n${sourceBody}`,
        'Notes/Target.md': '# Target\n',
        'Notes/attachments/local.png': 'LOCALPNG',
        'Manual.pdf': 'PDF-BYTES',
        'Archive/Keep.md': '# Keep\n',
      }),
    );
    const session = await open(vault);
    const sourceId = pageIdAt(session, 'Notes/Source.md');
    const targetId = pageIdAt(session, 'Notes/Target.md');
    const archiveId = pageIdAt(session, 'Archive');
    expect(JSON.stringify(session.getState().docs[sourceId])).toContain('"fileId":"Notes/attachments/local.png"');

    try {
      vault.attempts.length = 0;
      vault.failBefore = (op) => op.op === 'write' && op.path === 'Archive/Source.md';

      execute(session, [{ type: 'page.move', id: sourceId, parentId: archiveId }]);
      expect(await session.flush()).toBe(false);
      expect(vault.text('Archive/Source.md')).toBe(`${sourceHeader}\n${sourceBody}`);

      const retryStart = vault.attempts.length;
      expect(await session.flush()).toBe(true);
      const retryOps = vault.attempts.slice(retryStart).flat();
      expect(retryOps.some((op) => op.op === 'rename')).toBe(false);

      const converged = vault.text('Archive/Source.md')!;
      expect(converged).toContain('okfId: okf_moved_source');
      expect(converged).toContain('customTag: keep-me');
      expect(converged).toContain('[Target](../Notes/Target.md?mode=edit#^block-7)');
      expect(converged).toContain('![local](../Notes/attachments/local.png)');
      expect(converged).toContain('[Manual](Manual.pdf?download=1#top)');
      expect(converged).not.toContain('../Notes/Manual.pdf');

      await session.close();
      const reopened = await open(vault);
      try {
        const reopenedSource = pageIdAt(reopened, 'Archive/Source.md');
        expect(reopenedSource).toBe(sourceId);
        expect(vault.text('Archive/Source.md')).toContain('[Manual](Manual.pdf?download=1#top)');
        const resourcePaths = (await vault.scan()).others;
        const resourceIndex = new Map(resourcePaths.map((path) => [path.toLowerCase(), path]));
        const resourceNames = new Map<string, string[]>();
        for (const path of resourcePaths) {
          const name = path.split('/').pop()!.toLowerCase();
          resourceNames.set(name, [...(resourceNames.get(name) ?? []), path]);
        }
        expect(
          resolveFile('Archive', 'Manual.pdf?download=1#top', resourceIndex, resourceNames)?.fileId,
        ).toBe('Manual.pdf');
        expect(allPageLinks(reopened.getState().docs[reopenedSource]!)[0]?.attrs).toMatchObject({
          id: targetId,
          markdownHref: '../Notes/Target.md?mode=edit#^block-7',
          anchor: '^block-7',
        });
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('leaves #357 protected notes untouched during interrupted moves and refuses moving a protected note', async () => {
    const protectedPilotNote = [
      '---',
      'title: Pilot',
      'morrowNoteStyle: { palette: ocean }',
      '---',
      '<!-- morrow:polaris-dados -->',
      'Mention [[Target]] and [Target](../Notes/Target.md?q=1#sec).',
      '',
    ].join('\n');
    const protectedLegacyNote = [
      '---',
      'title: Legacy',
      'displayPropertyId: prop_1',
      '---',
      '<span data-morrow-control="legacy">keep</span>',
      '',
    ].join('\n');
    const sourceText = [
      '---',
      'okfId: okf_safe_ref',
      '---',
      '[Target](./Target.md?q=1#^blk)',
      '[[Target#^blk]]',
      '',
    ].join('\n');

    const vault = new PartialFailureVault(
      makeFiles({
        'Notes/Source.md': sourceText,
        'Notes/Target.md': '# Target\n',
        'Protected/Pilot.md': protectedPilotNote,
        'Protected/Legacy.md': protectedLegacyNote,
        'Archive/Keep.md': '# Archive\n',
      }),
    );

    const pilotMtime = vault.modifiedTime('Protected/Pilot.md');
    const legacyMtime = vault.modifiedTime('Protected/Legacy.md');
    const session = await open(vault);
    const targetId = pageIdAt(session, 'Notes/Target.md');
    const pilotId = pageIdAt(session, 'Protected/Pilot.md');
    const protectedFolderId = pageIdAt(session, 'Protected');
    const archiveId = pageIdAt(session, 'Archive');

    try {
      expect(session.unreadable.has(pilotId)).toBe(true);

      // Refusal guard: moving a protected page or a folder containing one must fail synchronously before disk mutation
      const moveProtected = session.execute({ type: 'page.move', id: pilotId, parentId: archiveId });
      expect(moveProtected.ok).toBe(false);
      const moveProtectedFolder = session.execute({
        type: 'page.move',
        id: protectedFolderId,
        parentId: archiveId,
      });
      expect(moveProtectedFolder.ok).toBe(false);
      expect(vault.text('Protected/Pilot.md')).toBe(protectedPilotNote);
      expect(vault.text('Protected/Legacy.md')).toBe(protectedLegacyNote);

      // Moving a normal page with interruption and resume succeeds while protected notes stay byte-identical
      vault.failBefore = (op) => op.op === 'write' && op.path === 'Notes/Source.md';
      execute(session, [
        { type: 'page.move', id: targetId, parentId: archiveId },
        { type: 'page.rename', id: targetId, title: 'Target Safe', now: 20 },
      ]);
      expect(await session.flush()).toBe(false);
      expect(await session.flush()).toBe(true);

      expect(vault.text('Notes/Source.md')).toContain('okfId: okf_safe_ref');
      expect(vault.text('Notes/Source.md')).toContain('[Target](../Archive/Target%20Safe.md?q=1#^blk)');
      expect(vault.text('Notes/Source.md')).toContain('[[Target Safe#^blk]]');
      expect(vault.text('Protected/Pilot.md')).toBe(protectedPilotNote);
      expect(vault.text('Protected/Legacy.md')).toBe(protectedLegacyNote);
      expect(vault.modifiedTime('Protected/Pilot.md')).toBe(pilotMtime);
      expect(vault.modifiedTime('Protected/Legacy.md')).toBe(legacyMtime);
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('recovers cover-only attachment updates alongside Markdown link retargeting and unknown YAML on resume', async () => {
    const indexText = [
      '---',
      'cover: Recipes/attachments/cover.png',
      'customCoverNote: preserve-me',
      '---',
      'Check [Recipes](./Recipes.md?view=2#^intro) for details.',
      '',
    ].join('\n');
    const vault = new PartialFailureVault(
      makeFiles({
        'Recipes.md': '# Recipes\n\nIntro ^intro\n',
        'Recipes/attachments/cover.png': 'COVERPNG',
        'Index.md': indexText,
      }),
    );
    const session = await open(vault);
    const recipesId = pageIdAt(session, 'Recipes.md');
    const indexId = pageIdAt(session, 'Index.md');

    try {
      vault.attempts.length = 0;
      vault.failBefore = (op) => op.op === 'write' && op.path === 'Index.md';

      execute(session, [{ type: 'page.rename', id: recipesId, title: 'Cooking', now: 30 }]);
      expect(await session.flush()).toBe(false);

      expect(vault.text('Cooking/attachments/cover.png')).toBe('COVERPNG');
      expect(vault.text('Index.md')).toBe(indexText);

      const retryStart = vault.attempts.length;
      expect(await session.flush()).toBe(true);
      const retryOps = vault.attempts.slice(retryStart).flat();
      expect(retryOps.some((op) => op.op === 'rename')).toBe(false);

      const updatedIndex = vault.text('Index.md')!;
      expect(updatedIndex).toContain('cover: Cooking/attachments/cover.png');
      expect(updatedIndex).toContain('customCoverNote: preserve-me');
      expect(updatedIndex).toContain('Check [Recipes](./Cooking.md?view=2#^intro) for details.');

      await session.close();
      const reopened = await open(vault);
      try {
        expect(reopened.getState().pages[indexId]?.cover).toBe('Cooking/attachments/cover.png');
        expect(reopened.getState().pages[indexId]?.extra).toMatchObject({ customCoverNote: 'preserve-me' });
        expect(allPageLinks(reopened.getState().docs[indexId]!)[0]?.attrs).toMatchObject({
          id: recipesId,
          markdownHref: './Cooking.md?view=2#^intro',
          anchor: '^intro',
        });
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });
});
