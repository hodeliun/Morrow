import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { anchorSlice, replaceAnchorSlice } from '../core/anchors';
import { docToMarkdown } from '../core/markdown/serialize';
import { markdownToDoc } from '../core/markdown/parse';
import {
  findUnrepresentablePageContent,
  findUnrepresentableVaultMetadata,
  hasUnrepresentableDatabaseSchema,
} from '../core/vault/compatibility';
import { encodeFileIcon } from '../core/icons';
import type { DocNode } from '../core/model';
import { splitFrontmatter } from '../core/vault/frontmatter';
import { readPageText } from '../core/vault/pageFile';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { run, setSession } from '../app/workspace';
import { McpVaultManager } from '../mcp/vault';
import {
  E003_ELECTRON_EDITABLE,
  E003_ELECTRON_EDITABLE_PATH,
  E003_FORMAT12_DATABASE,
  E003_FORMAT12_DATABASE_PATH,
  E003_FORMAT12_ROW,
  E003_FORMAT12_ROW_PATH,
  E003_FORMAT13_DATABASE,
  E003_FORMAT13_DATABASE_PATH,
  E003_FORMAT13_ROW,
  E003_FORMAT13_ROW_PATH,
  E003_FUTURE_DATABASE,
  E003_FUTURE_DATABASE_PATH,
  E003_FUTURE_MARKER,
  E003_FUTURE_MARKER_PATH,
  E003_FUTURE_ROW,
  E003_FUTURE_ROW_PATH,
  E003_NATIVE_23_DATABASE,
  E003_NATIVE_23_DATABASE_PATH,
  E003_NATIVE_23_REFERRER,
  E003_NATIVE_23_REFERRER_PATH,
  E003_NATIVE_23_ROW,
  E003_NATIVE_23_ROW_PATH,
  E003_NATIVE_23_SOURCE,
  E003_NATIVE_23_SOURCE_PATH,
  E003_PILOT_22_DATABASE,
  E003_PILOT_22_DATABASE_PATH,
  E003_PILOT_22_EDITABLE,
  E003_PILOT_22_EDITABLE_PATH,
  E003_PILOT_22_LINKED_VIEW,
  E003_PILOT_22_LINKED_VIEW_PATH,
  E003_PILOT_22_ROW,
  E003_PILOT_22_ROW_PATH,
  E003_PUBLISHED_NAMED_CONTROL,
  E003_PUBLISHED_NAMED_CONTROL_PATH,
} from './fixtures/e003-fork-compatibility';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let counter = 0;
const newId = () => `compat-id-${++counter}`;

class ObservedMemoryVault extends MemoryVault {
  readonly applyCalls: VaultOp[][] = [];

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    this.applyCalls.push(ops);
    return super.apply(ops);
  }
}

function registryFor(ids: Record<string, string>): string {
  return JSON.stringify(
    {
      version: 1,
      pages: Object.fromEntries(
        Object.entries(ids).map(([path, id], index) => [
          path,
          { id, created: 100 + index, order: index },
        ]),
      ),
    },
    null,
    1,
  );
}

function snapshotAllFiles(vault: MemoryVault) {
  return Object.fromEntries(
    [...vault.files.keys()]
      .sort()
      .map((path) => [path, { text: vault.text(path) ?? null, mtime: vault.modifiedTime(path) }]),
  );
}

async function openObservedVault(files: Record<string, string>) {
  const pageIds = Object.fromEntries(
    Object.keys(files).map((path, index) => [path, `compat-fixture-${index + 1}`]),
  );
  const vault = new ObservedMemoryVault({
    ...files,
    '.morrow/workspace.json': registryFor(pageIds),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }, null, 1),
  });
  const repository = new VaultRepository(vault, newId);
  const opened = await WorkspaceSession.open(repository, { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  return { vault, repository, session: opened.value, pageIds };
}

function pageIdAt(session: WorkspaceSession, path: string): string {
  const match = Object.keys(session.getState().pages).find(
    (id) => session.pathOf(id) === path,
  );
  if (!match) throw new Error(`No page at ${path}`);
  return match;
}

async function expectProtectedSample(options: {
  files: Record<string, string>;
  protectedPath: string;
  reason: RegExp;
  rowPath?: string;
}): Promise<void> {
  const { files, protectedPath, reason, rowPath } = options;
  const { vault, session } = await openObservedVault(files);
  const before = snapshotAllFiles(vault);
  try {
    expect(session.firstRun).toBe(false);
    expect(vault.applyCalls).toHaveLength(0);

    const id = pageIdAt(session, protectedPath);
    expect(session.unreadable.has(id)).toBe(true);
    expect(session.protectedReasons.get(id)).toMatch(reason);
    expect(session.getState().docs[id]).toEqual({
      type: 'doc',
      content: [{ type: 'rawBlock', attrs: { text: files[protectedPath]! } }],
    });

    expect(
      session.execute({
        type: 'page.setDoc',
        id,
        doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Overwrite' }] }] },
        now: 50,
      }).ok,
    ).toBe(false);
    expect(session.execute({ type: 'page.rename', id, title: 'Renamed', now: 51 }).ok).toBe(false);
    expect(session.execute({ type: 'page.setIcon', id, icon: '🔒', now: 52 }).ok).toBe(false);
    if (rowPath) {
      const rowId = pageIdAt(session, rowPath);
      expect(session.unreadable.has(rowId)).toBe(true);
      expect(session.protectedReasons.get(rowId)).toMatch(/parent database is protected/i);
      expect(session.execute({ type: 'page.setIcon', id: rowId, icon: '🔒', now: 53 }).ok).toBe(false);
      expect(
        session.execute({
          type: 'page.create',
          id: 'new-child',
          parentId: id,
          title: 'Blocked child',
          now: 54,
        }).ok,
      ).toBe(false);
    }

    await expect(session.deleteFiles(['attachments/evidence.png'])).rejects.toThrow(/protected/i);
    const snapshotAttempt = await session.restoreSnapshot({
      id: 'snap-1',
      pageId: id,
      title: 'Old',
      doc: { type: 'doc', content: [] },
      createdAt: 10,
    });
    expect(snapshotAttempt.ok).toBe(false);
    await expect(
      session.importSnapshots([
        {
          id: 'snap-2',
          pageId: id,
          title: 'Old',
          doc: { type: 'doc', content: [] },
          createdAt: 10,
        },
      ]),
    ).rejects.toThrow(/protected/i);

    await session.flush();
    expect(vault.applyCalls).toHaveLength(0);
    expect(snapshotAllFiles(vault)).toEqual(before);
  } finally {
    await session.close();
  }
}

describe('E003 legacy YAML, Pilot 2.2, native 2.3.0 codecs, and safe refusal', () => {
  it('accepts long encoded page file icons without widening database property icons', () => {
    const icon = encodeFileIcon(`attachments/${'a'.repeat(44)}`, '#3B82F6')!;
    expect(findUnrepresentablePageContent(`---\nicon: ${JSON.stringify(icon)}\n---\nBody\n`)).toBeNull();
    expect(
      findUnrepresentableVaultMetadata(
        { version: 1, pages: { 'Legacy.md': { id: 'legacy-page', icon } } },
        'workspace',
      ),
    ).toBeNull();
    expect(
      hasUnrepresentableDatabaseSchema(
        `---\nkind: database\ndatabase:\n  properties:\n    - id: title\n      name: Title\n      type: text\n      icon: ${JSON.stringify(icon)}\n  views: []\n---\n`,
      ),
    ).toBe(true);
  });

  it('opens an editable Electron fork note, edits a neighboring paragraph, saves, and reopens preserving YAML and IDs', async () => {
    const { vault, session, pageIds } = await openObservedVault({
      [E003_ELECTRON_EDITABLE_PATH]: E003_ELECTRON_EDITABLE,
    });
    const originalId = pageIds[E003_ELECTRON_EDITABLE_PATH]!;
    try {
      const id = pageIdAt(session, E003_ELECTRON_EDITABLE_PATH);
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.getState().pages[id]!.extra.okfId).toBe('okf-note-101');
      expect(session.getState().pages[id]!.extra.typed).toBe('003');

      const currentDoc = session.getState().docs[id]!;
      const updatedDoc = {
        ...currentDoc,
        content: (currentDoc.content ?? []).map((node) =>
          node.type === 'paragraph' && node.content?.[0]?.text === 'Neighbor paragraph before edit.'
            ? { ...node, content: [{ type: 'text' as const, text: 'Neighbor paragraph after edit.' }] }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: updatedDoc, now: 50 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(E003_ELECTRON_EDITABLE_PATH)!;
      expect(splitFrontmatter(saved).head).toBe(splitFrontmatter(E003_ELECTRON_EDITABLE).head);
      expect(saved).toContain('# Legacy fork metadata comment');
      expect(saved).toContain('okfId: okf-note-101 # preserve fork identifier');
      expect(saved).toContain('mirror: *evidence');
      expect(saved).toContain('typed: !!str 003');
      expect(saved).toContain('Neighbor paragraph after edit.');
      expect(saved).toContain('Preserved paragraph ^legacy-block-1');

      await session.close();
      const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedRes.ok) throw new Error(reopenedRes.error);
      const reopened = reopenedRes.value;
      try {
        const reopenedId = pageIdAt(reopened, E003_ELECTRON_EDITABLE_PATH);
        expect(reopenedId).toBe(originalId);
        expect(reopened.getState().pages[reopenedId]!.extra).toMatchObject({
          okfId: 'okf-note-101',
          typed: '003',
          nullable: null,
          disabled: false,
          zero: 0,
          mirror: { id: 'evidence-001', enabled: false },
        });
        expect(anchorSlice(reopened.getState().docs[reopenedId]!, '^legacy-block-1')).not.toBeNull();
      } finally {
        await reopened.close();
      }
    } finally {
      await session.close();
    }
  });

  it('opens an editable Pilot 2.2 note, edits a neighboring paragraph, saves, and reopens preserving pilot YAML', async () => {
    const { vault, session, pageIds } = await openObservedVault({
      [E003_PILOT_22_EDITABLE_PATH]: E003_PILOT_22_EDITABLE,
    });
    const originalId = pageIds[E003_PILOT_22_EDITABLE_PATH]!;
    try {
      const id = pageIdAt(session, E003_PILOT_22_EDITABLE_PATH);
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.getState().pages[id]!.extra.pilotRevision).toBe('r42');
      expect(session.getState().pages[id]!.extra.morrowNoteStyle).toEqual({
        font: 'serif',
        fontSize: 19,
        lineHeight: 1.8,
        blockSpacing: 12,
        width: 'wide',
      });

      const doc = session.getState().docs[id]!;
      const editedDoc = {
        ...doc,
        content: (doc.content ?? []).map((node) =>
          node.type === 'paragraph' && node.content?.[0]?.text === 'Neighbor paragraph in pilot note.'
            ? { ...node, content: [{ type: 'text' as const, text: 'Edited neighbor in pilot note.' }] }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: editedDoc, now: 60 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(E003_PILOT_22_EDITABLE_PATH)!;
      expect(splitFrontmatter(saved).head).toBe(splitFrontmatter(E003_PILOT_22_EDITABLE).head);
      expect(saved).toContain('Pilot paragraph to keep.');
      expect(saved).toContain('Edited neighbor in pilot note.');

      await session.close();
      const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedRes.ok) throw new Error(reopenedRes.error);
      const reopened = reopenedRes.value;
      try {
        const reopenedId = pageIdAt(reopened, E003_PILOT_22_EDITABLE_PATH);
        expect(reopenedId).toBe(originalId);
        expect(reopened.getState().pages[reopenedId]!.extra.pilotRevision).toBe('r42');
        expect(readPageText(vault.text(E003_PILOT_22_EDITABLE_PATH)!).extra.morrowNoteStyle).toEqual({
          font: 'serif',
          fontSize: 19,
          lineHeight: 1.8,
          blockSpacing: 12,
          width: 'wide',
        });
      } finally {
        await reopened.close();
      }
    } finally {
      await session.close();
    }
  });

  it('preserves native 2.3.0 synced blocks, anchors, toggle headings, RTL, and Timeline/Form/Automations across edit and reopen', async () => {
    const { vault, session } = await openObservedVault({
      [E003_NATIVE_23_SOURCE_PATH]: E003_NATIVE_23_SOURCE,
      [E003_NATIVE_23_REFERRER_PATH]: E003_NATIVE_23_REFERRER,
      [E003_NATIVE_23_DATABASE_PATH]: E003_NATIVE_23_DATABASE,
      [E003_NATIVE_23_ROW_PATH]: E003_NATIVE_23_ROW,
    });
    setSession(session);
    try {
      const sourceId = pageIdAt(session, E003_NATIVE_23_SOURCE_PATH);
      const referrerId = pageIdAt(session, E003_NATIVE_23_REFERRER_PATH);
      const dbId = pageIdAt(session, E003_NATIVE_23_DATABASE_PATH);
      const rowId = pageIdAt(session, E003_NATIVE_23_ROW_PATH);

      for (const id of [sourceId, referrerId, dbId, rowId]) {
        expect(session.unreadable.has(id)).toBe(false);
        expect(session.protectedReasons.has(id)).toBe(false);
      }

      // Edit neighboring paragraph on source note, keeping synced block, anchor section, toggle heading, and RTL
      const sourceDoc = session.getState().docs[sourceId]!;
      const neighborEdited = {
        ...sourceDoc,
        content: (sourceDoc.content ?? []).map((node) =>
          node.type === 'paragraph' && node.content?.[0]?.text === 'Neighboring paragraph to edit.'
            ? { ...node, content: [{ type: 'text' as const, text: 'Neighboring paragraph edited cleanly.' }] }
            : node,
        ),
      };
      expect(run({ type: 'page.setDoc', id: sourceId, doc: neighborEdited, now: 70 }).ok).toBe(true);

      // Edit synced block in-place via replaceAnchorSlice, preserving ^sync-1
      const syncedEdited = replaceAnchorSlice(session.getState().docs[sourceId]!, '^sync-1', [
        { type: 'paragraph', content: [{ type: 'text', text: 'Updated synced summary' }] },
      ])!;
      expect(syncedEdited).not.toBeNull();
      expect(run({ type: 'page.setDoc', id: sourceId, doc: syncedEdited, now: 71 }).ok).toBe(true);

      // Trigger 2.3.0 database automation via workspace.ts run()
      expect(
        run({
          type: 'page.setProperties',
          id: rowId,
          values: { status: 'done' },
          now: 72,
        }).ok,
      ).toBe(true);

      expect(await session.flush()).toBe(true);

      const savedSource = vault.text(E003_NATIVE_23_SOURCE_PATH)!;
      expect(savedSource).toContain('customNoteId: note-23-src');
      expect(savedSource).toContain('Neighboring paragraph edited cleanly.');
      expect(savedSource).toContain('Updated synced summary ^sync-1');
      expect(savedSource).toContain('## Anchored Section');
      expect(savedSource).toContain('<summary><h2>Toggle Heading 2.3</h2></summary>');
      expect(savedSource).toContain('مرحبا بالعالم');
      expect(findUnrepresentablePageContent(savedSource)).toBeNull();

      const savedRow = vault.text(E003_NATIVE_23_ROW_PATH)!;
      expect(savedRow).toContain('Status: Done');
      expect(savedRow).toMatch(/End: \d{4}-\d{2}-\d{2}/);

      await session.close();
      const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedRes.ok) throw new Error(reopenedRes.error);
      const reopened = reopenedRes.value;
      try {
        const reopenedSource = reopened.getState().docs[pageIdAt(reopened, E003_NATIVE_23_SOURCE_PATH)]!;
        expect(docToMarkdown(anchorSlice(reopenedSource, '^sync-1')!)).toContain('Updated synced summary ^sync-1');
        expect(anchorSlice(reopenedSource, 'Anchored Section')).not.toBeNull();

        const reopenedReferrer = reopened.getState().docs[pageIdAt(reopened, E003_NATIVE_23_REFERRER_PATH)]!;
        const refMd = docToMarkdown(reopenedReferrer, {
          linkTarget: () => 'Native 2.3 Source',
        });
        expect(refMd).toContain('![[Native 2.3 Source#^sync-1]]');
        expect(refMd).toContain('[[Native 2.3 Source#Anchored Section]]');

        const reopenedDb = reopened.getState().pages[pageIdAt(reopened, E003_NATIVE_23_DATABASE_PATH)]!.database!;
        expect(reopenedDb.views.map((v) => v.type)).toEqual(['table', 'timeline', 'form']);
        expect(reopenedDb.views[1]!.endProp).toBe('end');
        expect(reopenedDb.automations).toHaveLength(1);
      } finally {
        await reopened.close();
      }
    } finally {
      await session.close();
    }
  });

  it('opens a colored legacy toggle with a nested Markdown table without writing, then saves and reopens it with IDs', async () => {
    const path = 'Colored Toggle.md';
    const source = `<details open>
<summary data-block-background="#1A2B3C"><h3>Plan **bold**</h3></summary>

| Step | Status |
| --- | --- |
| Draft | Ready |
| Ship | Done |

Keep this anchor ^nested-table-anchor

</details>

Outside neighbor before edit.
`;
    const { vault, session, pageIds } = await openObservedVault({ [path]: source });
    const originalId = pageIds[path]!;
    const initialSnapshot = snapshotAllFiles(vault);
    try {
      expect(await session.flush()).toBe(true);
      const id = pageIdAt(session, path);
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.protectedReasons.has(id)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(initialSnapshot);

      const loaded = session.getState().docs[id]!;
      const toggle = loaded.content?.[0];
      expect(toggle).toMatchObject({ type: 'details', attrs: { open: true } });
      expect(toggle?.content?.[0]).toMatchObject({
        type: 'detailsSummary',
        attrs: { level: 3, backgroundColor: '#1a2b3c' },
      });
      expect(toggle?.content?.[1]?.content?.map((node) => node.type)).toEqual(['table', 'paragraph']);
      expect(toggle?.content?.[1]?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');

      const updated = {
        ...loaded,
        content: (loaded.content ?? []).map((node) =>
          node.type === 'paragraph' && node.content?.[0]?.text === 'Outside neighbor before edit.'
            ? { ...node, content: [{ type: 'text' as const, text: 'Outside neighbor after edit.' }] }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: updated, now: 80 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(path)!;
      expect(saved).toContain('<summary data-block-background="#1a2b3c"><h3>Plan **bold**</h3></summary>');
      expect(saved).toContain('| Draft | Ready |');
      expect(saved).toContain('Keep this anchor ^nested-table-anchor');
      expect(saved).toContain('Outside neighbor after edit.');
      expect(findUnrepresentablePageContent(saved)).toBeNull();

      await session.close();
      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      const reopened = reopenedResult.value;
      try {
        const reopenedId = pageIdAt(reopened, path);
        expect(reopenedId).toBe(originalId);
        expect(reopened.unreadable.has(reopenedId)).toBe(false);
        expect(reopened.getState().docs[reopenedId]?.content?.[0]).toMatchObject({
          type: 'details',
          attrs: { open: true },
          content: [
            { type: 'detailsSummary', attrs: { level: 3, backgroundColor: '#1a2b3c' } },
            { type: 'detailsContent' },
          ],
        });
        const reopenedBody = reopened.getState().docs[reopenedId]?.content?.[0]?.content?.[1];
        expect(reopenedBody?.content?.map((node) => node.type)).toEqual(['table', 'paragraph']);
        expect(reopenedBody?.content?.[1]?.attrs?.blockId).toBe('nested-table-anchor');
        expect(reopened.getState().docs[reopenedId]?.content?.[1]?.content?.[0]?.text).toBe(
          'Outside neighbor after edit.',
        );
      } finally {
        await reopened.close();
      }
    } finally {
      await session.close();
    }
  });

  it('opens the published Legacy Nested Table wire with its HEX and wiki link without writing, then saves and reopens it', async () => {
    const path = 'Legacy Nested Table.md';
    const source = `---
futureYaml: retained
---

<details open>
<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>

| Item | Quantity |
| :--- | ---: |
| Alpha | 3 |
| Beta | 7 |

Within the original details.

</details>

Outside the section.
`;
    const { vault, session, pageIds } = await openObservedVault({
      [path]: source,
      'Other.md': 'The linked page.\n',
    });
    const originalId = pageIds[path]!;
    const initialSnapshot = snapshotAllFiles(vault);
    try {
      expect(await session.flush()).toBe(true);
      const id = pageIdAt(session, path);
      const otherId = pageIdAt(session, 'Other.md');
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.protectedReasons.has(id)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(initialSnapshot);

      const originalDoc = session.getState().docs[id]!;
      const toggle = originalDoc.content?.[0];
      const summary = toggle?.content?.[0];
      const body = toggle?.content?.[1];
      expect(toggle).toMatchObject({ type: 'details', attrs: { open: true } });
      expect(summary).toMatchObject({
        type: 'detailsSummary',
        attrs: { level: 2, backgroundColor: '#c8eaf4' },
        content: [
          { type: 'text', text: 'Legacy ' },
          { type: 'text', text: 'Folded', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' ' },
          { type: 'pageLink', attrs: { id: otherId, alias: 'source note', label: 'source note' } },
        ],
      });
      expect(body?.content?.map((node) => node.type)).toEqual(['table', 'paragraph']);
      expect(body?.content?.[0]?.content).toHaveLength(3);
      expect(originalDoc.content?.[1]?.content?.[0]?.text).toBe('Outside the section.');

      const edited = {
        ...originalDoc,
        content: (originalDoc.content ?? []).map((node) =>
          node.type === 'paragraph' && node.content?.[0]?.text === 'Outside the section.'
            ? { ...node, content: [{ type: 'text' as const, text: 'Outside the edited section.' }] }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: edited, now: 90 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const saved = vault.text(path)!;
      expect(saved).toContain(
        '<summary data-block-background="#c8eaf4" data-morrow-summary-format="markdown"><h2>Legacy **Folded** [[Other|source note]]</h2></summary>',
      );
      expect(saved).toContain('| Beta | 7 |');
      expect(saved).toContain('Outside the edited section.');
      expect(findUnrepresentablePageContent(saved)).toBeNull();

      await session.close();
      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      const reopened = reopenedResult.value;
      try {
        const reopenedId = pageIdAt(reopened, path);
        expect(reopenedId).toBe(originalId);
        expect(reopened.unreadable.has(reopenedId)).toBe(false);
        const reopenedToggle = reopened.getState().docs[reopenedId]?.content?.[0];
        expect(reopenedToggle?.content?.[0]?.attrs).toMatchObject({
          level: 2,
          backgroundColor: '#c8eaf4',
        });
        expect(reopenedToggle?.content?.[0]?.content?.[3]?.attrs?.id).toBe(otherId);
        expect(reopenedToggle?.content?.[1]?.content?.map((node) => node.type)).toEqual([
          'table',
          'paragraph',
        ]);
        expect(reopened.getState().docs[reopenedId]?.content?.[1]?.content?.[0]?.text).toBe(
          'Outside the edited section.',
        );
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('saves and reopens an edited paragraph HEX background without losing anchors, links, or palette colors', async () => {
    const path = 'Custom Paragraph.md';
    const source = [
      'Before the edit.',
      '',
      'Editable target paragraph ^colored-paragraph',
      '',
      'A neighbor link to [[Other#^other-anchor|other]].',
      '',
      '<!-- background: blue -->',
      'Official palette block.',
      '',
      '<!-- morrow:block-background:#1a2b3c -->',
      '- [ ] Pending task <!-- background: #f0a5d2 -->',
      '- Simple item <!-- background: green -->',
      '- [x] Completed task <!-- background: #c8eaf4 -->',
      '',
      '<!-- morrow:block-background:#c8eaf4 -->',
      '3. Ordered first <!-- background: #124abc -->',
      '4. Ordered second',
      '',
      'Keep this neighbor ^after-color-anchor',
      '',
    ].join('\n');
    const { vault, session, pageIds } = await openObservedVault({
      [path]: source,
      'Other.md': 'Target anchor ^other-anchor\n',
    });
    const originalId = pageIds[path]!;
    const initialSnapshot = snapshotAllFiles(vault);
    try {
      expect(await session.flush()).toBe(true);
      const id = pageIdAt(session, path);
      const otherId = pageIdAt(session, 'Other.md');
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.protectedReasons.has(id)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(initialSnapshot);

      const original = session.getState().docs[id]!;
      const target = original.content?.find(
        (node) => node.type === 'paragraph' && node.attrs?.blockId === 'colored-paragraph',
      );
      expect(target?.content?.[0]?.text).toBe('Editable target paragraph');
      const edited = {
        ...original,
        content: (original.content ?? []).map((node) =>
          node === target
            ? { ...node, attrs: { ...node.attrs, backgroundColor: '#124abc' } }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: edited, now: 100 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(path)!;
      expect(saved).toContain('<!-- morrow:block-background:#124abc -->\nEditable target paragraph ^colored-paragraph');
      expect(saved).toContain('A neighbor link to [[Other#^other-anchor|other]].');
      expect(saved).toContain('<!-- background: blue -->\nOfficial palette block.');
      expect(saved).toContain('<!-- morrow:block-background:#1a2b3c -->\n- [ ] Pending task');
      expect(saved).toContain('<!-- background: #f0a5d2 -->');
      expect(saved).toContain('<!-- background: green -->');
      expect(saved).toContain('<!-- morrow:block-background:#c8eaf4 -->\n3. Ordered first');
      expect(saved).toContain('Keep this neighbor ^after-color-anchor');
      expect(findUnrepresentablePageContent(saved)).toBeNull();

      await session.close();
      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      const reopened = reopenedResult.value;
      try {
        const reopenedId = pageIdAt(reopened, path);
        expect(reopenedId).toBe(originalId);
        expect(reopened.unreadable.has(reopenedId)).toBe(false);
        expect(reopened.protectedReasons.has(reopenedId)).toBe(false);
        const reopenedDoc = reopened.getState().docs[reopenedId]!;
        const reopenedTarget = reopenedDoc.content?.find(
          (node) => node.type === 'paragraph' && node.attrs?.blockId === 'colored-paragraph',
        );
        expect(reopenedTarget?.attrs?.backgroundColor).toBe('#124abc');
        const reopenedLink = reopenedDoc.content?.[2]?.content?.find((node) => node.type === 'pageLink');
        expect(reopenedLink?.attrs).toMatchObject({
          id: otherId,
          anchor: '^other-anchor',
          alias: 'other',
        });
        expect(reopenedDoc.content?.[3]?.attrs?.backgroundColor).toBe('blue');
        expect(reopenedDoc.content?.slice(4, 7).map((node) => node.type)).toEqual([
          'taskList',
          'bulletList',
          'taskList',
        ]);
        expect(reopenedDoc.content?.slice(4, 7).map((node) => node.attrs?.backgroundColor)).toEqual([
          '#1a2b3c',
          '#1a2b3c',
          '#1a2b3c',
        ]);
        expect(reopenedDoc.content?.[4]?.content?.[0]?.attrs).toMatchObject({
          checked: false,
          backgroundColor: '#f0a5d2',
        });
        expect(reopenedDoc.content?.[5]?.content?.[0]?.attrs?.backgroundColor).toBe('green');
        expect(reopenedDoc.content?.[6]?.content?.[0]?.attrs).toMatchObject({
          checked: true,
          backgroundColor: '#c8eaf4',
        });
        const reopenedOrdered = reopenedDoc.content?.[7];
        expect(reopenedOrdered?.type).toBe('orderedList');
        expect(reopenedOrdered?.attrs).toMatchObject({ start: 3, backgroundColor: '#c8eaf4' });
        expect(reopenedOrdered?.content).toHaveLength(2);
        expect(reopenedOrdered?.content?.[0]?.attrs?.backgroundColor).toBe('#124abc');
        expect(reopenedDoc.content?.[8]?.attrs?.blockId).toBe('after-color-anchor');
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('saves and reopens legacy palette markers with separate paragraph and list item backgrounds', async () => {
    const path = 'Legacy Palette Backgrounds.md';
    const source = [
      'Before.',
      '',
      '<!-- morrow:block-background:blue -->',
      'Legacy named paragraph ^blue-background',
      '',
      '- Target <!-- morrow:block-background:#124abc --> <!-- background: green -->',
      '- Neighbor',
      '- Named target <!-- morrow:block-background:blue --> <!-- background: green -->',
      '- Named neighbor',
      '',
      '- [ ] Task <!-- background: red -->',
      '',
      '  <!-- morrow:block-background:#124abc -->',
      '',
      '  Later text  ',
      '  Another line',
      '',
      'Keep this neighbor ^after-color-anchor',
      '',
    ].join('\n');
    const { vault, session, pageIds } = await openObservedVault({ [path]: source });
    const originalId = pageIds[path]!;
    const initialSnapshot = snapshotAllFiles(vault);
    try {
      expect(await session.flush()).toBe(true);
      const id = pageIdAt(session, path);
      expect(id).toBe(originalId);
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.protectedReasons.has(id)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(initialSnapshot);

      const original = session.getState().docs[id]!;
      const legacy = original.content?.[1];
      const list = original.content?.[2];
      expect(legacy?.attrs).toMatchObject({ blockId: 'blue-background', backgroundColor: 'blue' });
      expect(list?.type).toBe('bulletList');
      expect(list?.content?.[0]?.attrs?.backgroundColor).toBe('green');
      expect(list?.content?.[0]?.content?.[0]?.attrs?.backgroundColor).toBe('#124abc');
      expect(list?.content?.[1]?.attrs?.backgroundColor).toBeUndefined();
      expect(list?.content?.[2]?.attrs?.backgroundColor).toBe('green');
      expect(list?.content?.[2]?.content?.[0]?.attrs?.backgroundColor).toBe('blue');
      expect(list?.content?.[3]?.attrs?.backgroundColor).toBeUndefined();
      const taskList = original.content?.[3];
      expect(taskList?.type).toBe('taskList');
      expect(taskList?.content?.[0]?.attrs?.backgroundColor).toBe('red');
      expect(taskList?.content?.[0]?.content?.[1]?.attrs?.backgroundColor).toBe('#124abc');
      expect(taskList?.content?.[0]?.content?.[1]?.content?.map((node) => node.type)).toEqual([
        'text',
        'hardBreak',
        'text',
      ]);

      const edited = {
        ...original,
        content: (original.content ?? []).map((node) =>
          node.attrs?.blockId === 'after-color-anchor'
            ? { ...node, content: [{ type: 'text' as const, text: 'Keep this edited neighbor' }] }
            : node,
        ),
      };
      expect(session.execute({ type: 'page.setDoc', id, doc: edited, now: 110 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(path)!;
      expect(saved).toContain('<!-- background: blue -->\nLegacy named paragraph ^blue-background');
      expect(saved).toContain(
        '- Target <!-- morrow:block-background:#124abc --> <!-- background: green -->\n- Neighbor',
      );
      expect(saved).toContain(
        '- Named target <!-- morrow:block-background:blue --> <!-- background: green -->\n- Named neighbor',
      );
      expect(saved).toContain(
        '- [ ] Task <!-- background: red -->\n\n  <!-- morrow:block-background:#124abc -->\n\n  Later text\\\n  Another line',
      );
      expect(saved).toContain('Keep this edited neighbor ^after-color-anchor');
      expect(findUnrepresentablePageContent(saved)).toBeNull();

      await session.close();
      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      const reopened = reopenedResult.value;
      try {
        const reopenedId = pageIdAt(reopened, path);
        expect(reopenedId).toBe(originalId);
        expect(reopened.unreadable.has(reopenedId)).toBe(false);
        expect(reopened.protectedReasons.has(reopenedId)).toBe(false);
        const reopenedDoc = reopened.getState().docs[reopenedId]!;
        expect(reopenedDoc.content?.[1]?.attrs).toMatchObject({
          blockId: 'blue-background',
          backgroundColor: 'blue',
        });
        expect(reopenedDoc.content?.[2]?.content?.[0]?.attrs?.backgroundColor).toBe('green');
        expect(reopenedDoc.content?.[2]?.content?.[0]?.content?.[0]?.attrs?.backgroundColor).toBe(
          '#124abc',
        );
        expect(reopenedDoc.content?.[2]?.content?.[1]?.attrs?.backgroundColor).toBeUndefined();
        expect(reopenedDoc.content?.[2]?.content?.[2]?.attrs?.backgroundColor).toBe('green');
        expect(reopenedDoc.content?.[2]?.content?.[2]?.content?.[0]?.attrs?.backgroundColor).toBe('blue');
        expect(reopenedDoc.content?.[2]?.content?.[3]?.attrs?.backgroundColor).toBeUndefined();
        expect(reopenedDoc.content?.[3]?.content?.[0]?.attrs?.backgroundColor).toBe('red');
        expect(reopenedDoc.content?.[3]?.content?.[0]?.content?.[1]?.attrs?.backgroundColor).toBe(
          '#124abc',
        );
        expect(reopenedDoc.content?.[4]?.attrs?.blockId).toBe('after-color-anchor');
        expect(reopenedDoc.content?.[4]?.content?.[0]?.text).toBe('Keep this edited neighbor');
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('keeps colored empty list paragraphs when neighboring items are edited and reopened twice', async () => {
    const path = 'Colored Empty List Items.md';
    const source = [
      'Before the lists.',
      '',
      '<br> ^standalone-empty <!-- align: center --> <!-- embed: no title --> <!-- morrow:block-background:#c8eaf4 -->',
      '',
      '- <br> ^bullet-empty <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:#124abc --> <!-- background: green -->',
      '- Keep bullet ^bullet-neighbor',
      '',
      '1. <br> ^ordered-empty <!-- embed: no title --> <!-- align: right --> <!-- morrow:block-background:#f0a5d2 --> <!-- background: yellow -->',
      '2. Keep ordered ^ordered-neighbor',
      '',
      '- [ ] <br> <!-- morrow:block-background:red --> <!-- background: orange -->',
      '- [x] Keep task ^task-neighbor',
      '',
    ].join('\n');
    const { vault, session: initial, pageIds } = await openObservedVault({ [path]: source });
    const originalId = pageIds[path]!;
    let active = initial;
    try {
      const before = snapshotAllFiles(vault);
      expect(await active.flush()).toBe(true);
      const id = pageIdAt(active, path);
      expect(id).toBe(originalId);
      expect(active.unreadable.has(id)).toBe(false);
      expect(active.protectedReasons.has(id)).toBe(false);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(before);

      const expectedParagraphColors = ['#c8eaf4', '#124abc', '#f0a5d2', 'red'];
      const expectedItemColors = ['green', 'yellow', 'orange'];
      const readColors = () => {
        const doc = active.getState().docs[id]!;
        const all: DocNode[] = [];
        const visit = (node: DocNode) => {
          all.push(node);
          node.content?.forEach(visit);
        };
        visit(doc);
        return {
          paragraphs: all
            .filter((node) => node.type === 'paragraph' && node.attrs?.backgroundColor != null)
            .map((node) => node.attrs?.backgroundColor),
          items: all
            .filter((node) => (node.type === 'listItem' || node.type === 'taskItem') && node.attrs?.backgroundColor != null)
            .map((node) => node.attrs?.backgroundColor),
        };
      };
      const readEmptyAttributes = () => {
        const doc = active.getState().docs[id]!;
        const all: DocNode[] = [];
        const visit = (node: DocNode) => {
          all.push(node);
          node.content?.forEach(visit);
        };
        visit(doc);
        return ['standalone-empty', 'bullet-empty', 'ordered-empty'].map((blockId) => {
          const paragraph = all.find((node) => node.type === 'paragraph' && node.attrs?.blockId === blockId);
          return {
            blockId: paragraph?.attrs?.blockId,
            backgroundColor: paragraph?.attrs?.backgroundColor,
            align: paragraph?.attrs?.align,
            embedTitle: paragraph?.attrs?.embedTitle,
          };
        });
      };
      const rewrite = (node: DocNode, replacements: Map<string, string>): DocNode => {
        if (node.type === 'text' && typeof node.text === 'string' && replacements.has(node.text)) {
          return { ...node, text: replacements.get(node.text)! };
        }
        return node.content
          ? { ...node, content: node.content.map((child) => rewrite(child, replacements)) }
          : node;
      };

      expect(readColors()).toEqual({ paragraphs: expectedParagraphColors, items: expectedItemColors });
      expect(readEmptyAttributes()).toEqual([
        { blockId: 'standalone-empty', backgroundColor: '#c8eaf4', align: 'center', embedTitle: false },
        { blockId: 'bullet-empty', backgroundColor: '#124abc', align: 'center', embedTitle: false },
        { blockId: 'ordered-empty', backgroundColor: '#f0a5d2', align: 'right', embedTitle: false },
      ]);
      for (let cycle = 1; cycle <= 2; cycle++) {
        const suffix = cycle === 1 ? ' edited' : ' edited again';
        const replacements = new Map([
          [`Keep bullet${cycle === 1 ? '' : ' edited'}`, `Keep bullet${suffix}`],
          [`Keep ordered${cycle === 1 ? '' : ' edited'}`, `Keep ordered${suffix}`],
          [`Keep task${cycle === 1 ? '' : ' edited'}`, `Keep task${suffix}`],
        ]);
        const doc = active.getState().docs[id]!;
        expect(active.execute({ type: 'page.setDoc', id, doc: rewrite(doc, replacements), now: 200 + cycle }).ok).toBe(true);
        expect(await active.flush()).toBe(true);
        const saved = vault.text(path)!;
        expect(saved).toContain(
          '<br> ^standalone-empty <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:#c8eaf4 -->',
        );
        expect(saved).toContain(
          '- <br> ^bullet-empty <!-- embed: no title --> <!-- align: center --> <!-- morrow:block-background:#124abc --> <!-- background: green -->',
        );
        expect(saved).toContain(
          '1. <br> ^ordered-empty <!-- embed: no title --> <!-- align: right --> <!-- morrow:block-background:#f0a5d2 --> <!-- background: yellow -->',
        );
        expect(saved).toContain('- [ ] <br> <!-- morrow:block-background:red --> <!-- background: orange -->');
        expect(saved).toContain(`Keep bullet${suffix} ^bullet-neighbor`);
        expect(saved).toContain(`Keep ordered${suffix} ^ordered-neighbor`);
        expect(saved).toContain(`Keep task${suffix} ^task-neighbor`);
        expect(findUnrepresentablePageContent(saved)).toBeNull();

        await active.close();
        const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
        if (!reopenedResult.ok) throw new Error(reopenedResult.error);
        active = reopenedResult.value;
        const reopenedId = pageIdAt(active, path);
        expect(reopenedId).toBe(originalId);
        expect(active.unreadable.has(reopenedId)).toBe(false);
        expect(active.protectedReasons.has(reopenedId)).toBe(false);
        expect(readColors()).toEqual({ paragraphs: expectedParagraphColors, items: expectedItemColors });
        expect(readEmptyAttributes()).toEqual([
          { blockId: 'standalone-empty', backgroundColor: '#c8eaf4', align: 'center', embedTitle: false },
          { blockId: 'bullet-empty', backgroundColor: '#124abc', align: 'center', embedTitle: false },
          { blockId: 'ordered-empty', backgroundColor: '#f0a5d2', align: 'right', embedTitle: false },
        ]);
      }
    } finally {
      if (!active.isClosed) await active.close();
    }
  });

  it('protects empty list placeholders with multiple breaks while neighboring notes remain writable', async () => {
    const path = 'Multiple break placeholders.md';
    const source = [
      'Before the lists.',
      '',
      '- <br> <br> <!-- morrow:block-background:#124abc --> <!-- background: green -->',
      '- Keep bullet ^bullet-neighbor',
      '',
      '1. <br> <br> <br> <!-- morrow:block-background:#f0a5d2 --> <!-- background: yellow -->',
      '2. Keep ordered ^ordered-neighbor',
      '',
      '- [ ] <br><br> <!-- morrow:block-background:#c8eaf4 --> <!-- background: orange -->',
      '- [x] Keep task ^task-neighbor',
      '',
    ].join('\n');
    const { vault, session } = await openObservedVault({ [path]: source, 'Neighbor.md': 'Before.\n' });
    const originalSnapshot = snapshotAllFiles(vault);
    let active = session;
    try {
      const protectedId = pageIdAt(active, path);
      const neighborId = pageIdAt(active, 'Neighbor.md');
      expect(active.unreadable.has(protectedId)).toBe(true);
      expect(active.protectedReasons.get(protectedId)).toMatch(/empty paragraph|block marker/i);
      expect(await active.flush()).toBe(true);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(originalSnapshot);

      const neighbor = active.getState().docs[neighborId]!;
      expect(
        active.execute({
          type: 'page.setDoc',
          id: neighborId,
          doc: { ...neighbor, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'After.' }] }] },
          now: 93,
        }).ok,
      ).toBe(true);
      expect(await active.flush()).toBe(true);
      expect(vault.text(path)).toBe(source);
      expect(vault.text('Neighbor.md')).toContain('After.');

      await active.close();
      const reopened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopened.ok) throw new Error(reopened.error);
      active = reopened.value;
      const reopenedId = pageIdAt(active, path);
      expect(active.unreadable.has(reopenedId)).toBe(true);
      expect(active.protectedReasons.get(reopenedId)).toMatch(/empty paragraph|block marker/i);
      expect(vault.text(path)).toBe(source);
    } finally {
      if (!active.isClosed) await active.close();
    }
  });

  it('protects invalid, stacked, and opaque custom background markers in the MemoryVault', async () => {
    const samples = [
      ['Invalid HEX.md', '<!-- morrow:block-background:#12GG33 -->\nParagraph\n'],
      ['Invalid palette.md', '<!-- morrow:block-background:beige -->\nParagraph\n'],
      ['Case-changed palette.md', '<!-- morrow:block-background:Blue -->\nParagraph\n'],
      ['Invalid empty HEX.md', '<br> <!-- morrow:block-background:#12GG33 -->\n'],
      ['Stacked empty palette.md', '<br> <!-- morrow:block-background:blue --> <!-- morrow:block-background:green -->\n'],
      [
        'Task empty metadata.md',
        '- [ ] <br> <!-- align: center --> <!-- embed: no title --> <!-- morrow:block-background:#124abc --> <!-- background: green -->\n- [x] Keep\n',
      ],
      [
        'Task empty anchor.md',
        '- [ ] <br> ^task-empty <!-- morrow:block-background:#124abc --> <!-- background: green -->\n- [x] Keep\n',
      ],
      [
        'Stacked HEX.md',
        '<!-- morrow:block-background:#112233 -->\n<!-- morrow:block-background:#445566 -->\n## Title\n',
      ],
      [
        'Stacked palette.md',
        '<!-- morrow:block-background:blue -->\n<!-- morrow:block-background:green -->\nParagraph\n',
      ],
      ['Inline HEX.md', 'Inline <!-- morrow:block-background:#112233 --> marker\n'],
      [
        'Opaque HEX.md',
        '<div>\n<!-- morrow:block-background:#112233 -->\n\nOpaque content\n</div>\n',
      ],
      [
        'Opaque palette.md',
        '<div>\n<!-- morrow:block-background:blue -->\n\nOpaque content\n</div>\n',
      ],
      [
        'Opaque empty placeholder.md',
        '<div>\n<br> <!-- morrow:block-background:blue -->\n</div>\n',
      ],
    ] as const;

    for (const [path, source] of samples) {
      await expectProtectedSample({
        files: { [path]: source },
        protectedPath: path,
        reason: /Morrow block marker/i,
      });
    }
  });

  it('keeps table-cell background markers protected when a neighboring page is edited', async () => {
    const path = 'Table cell backgrounds.md';
    const source = [
      '| Column | Neighbor |',
      '| --- | --- |',
      '| <br> <!-- morrow:block-background:#124abc --> | Keep |',
      '',
      '| <br> <!-- morrow:block-background:#124abc --> | H2 |',
      '| --- | --- |',
      '| Data | Keep |',
      '',
    ].join('\n');
    const { vault, session } = await openObservedVault({ [path]: source, 'Neighbor.md': 'Before.\n' });
    const originalSnapshot = snapshotAllFiles(vault);
    try {
      const protectedId = pageIdAt(session, path);
      const neighborId = pageIdAt(session, 'Neighbor.md');
      expect(session.unreadable.has(protectedId)).toBe(true);
      expect(session.protectedReasons.get(protectedId)).toMatch(/Morrow block marker/i);
      expect(await session.flush()).toBe(true);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(originalSnapshot);

      expect(
        session.execute({
          type: 'page.setDoc',
          id: neighborId,
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'After.' }] }] },
          now: 92,
        }).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(vault.text(path)).toBe(source);
      expect(vault.text('Neighbor.md')).toContain('After.');
    } finally {
      await session.close();
    }
  });

  it('protects indirect and unknown toggle markup without changing its source bytes', async () => {
    const wrapped = `<div>\n<details open>\n<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Wrapped</h2></summary>\n\nBody\n\n</details>\n</div>\n`;
    const prefixed = `<details open>\nText before summary\n<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h2>Prefixed</h2></summary>\n\nBody\n\n</details>\n`;
    const unknown = `<details open>\n<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown" data-custom="opaque"><h2>Unknown</h2></summary>\n\nBody\n\n</details>\n`;
    const nestedOpaque = `<details open>\n<summary><h2>Outer</h2></summary>\n\n<div>\n<details open>\n<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h3>Inner</h3></summary>\n\nNested body.\n\n</details>\n</div>\n\n</details>\n`;
    const incomplete = `<details open>\n<summary><h2>Incomplete</h2></summary>\n\nBody\n`;
    for (const [path, source, reason] of [
      ['Wrapped.md', wrapped, /direct details|toggle html|structure/i],
      ['Prefixed.md', prefixed, /summary|structure/i],
      ['Unknown.md', unknown, /summary uses attributes/i],
      ['Nested opaque.md', nestedOpaque, /toggle html|fully consumed|structure/i],
      ['Incomplete.md', incomplete, /incomplete|toggle html/i],
    ] as const) {
      await expectProtectedSample({
        files: { [path]: source },
        protectedPath: path,
        reason,
      });
    }
  });

  it('keeps an opaque nested toggle protected while a neighboring page still saves', async () => {
    const path = 'Opaque nested toggle.md';
    const source = `<details open>\r\n<summary><h2>Outer</h2></summary>\r\n\r\n<div>\r\n<details open>\r\n<summary data-block-background="#C8EAF4" data-morrow-summary-format="markdown"><h3>Inner</h3></summary>\r\n\r\nNested body.\r\n\r\n</details>\r\n</div>\r\n\r\n</details>\r\n`;
    const { vault, session } = await openObservedVault({ [path]: source, 'Neighbor.md': 'Before.\n' });
    const originalSnapshot = snapshotAllFiles(vault);
    try {
      const protectedId = pageIdAt(session, path);
      const neighborId = pageIdAt(session, 'Neighbor.md');
      expect(session.unreadable.has(protectedId)).toBe(true);
      expect(session.protectedReasons.get(protectedId)).toMatch(/toggle html|fully consumed|structure/i);
      expect(vault.applyCalls).toHaveLength(0);
      expect(snapshotAllFiles(vault)).toEqual(originalSnapshot);

      expect(
        session.execute({
          type: 'page.setDoc',
          id: neighborId,
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'After.' }] }] },
          now: 91,
        }).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(vault.text(path)).toBe(source);
      expect(vault.text('Neighbor.md')).toContain('After.');
      expect(snapshotAllFiles(vault)[path]?.text).toBe(source);
    } finally {
      await session.close();
    }
  });

  it('opens a schema-12 database carrying displayPropertyId as editable and preserves it across reopen (#369)', async () => {
    const { vault, session } = await openObservedVault({
      [E003_FORMAT12_DATABASE_PATH]: E003_FORMAT12_DATABASE,
      [E003_FORMAT12_ROW_PATH]: E003_FORMAT12_ROW,
    });
    try {
      const dbId = pageIdAt(session, E003_FORMAT12_DATABASE_PATH);
      expect(session.unreadable.has(dbId)).toBe(false);
      expect(session.getState().pages[dbId]?.database?.displayPropertyId).toBe('name');
      expect(
        session.execute({
          type: 'database.set',
          id: dbId,
          now: 65,
          database: {
            ...session.getState().pages[dbId]!.database!,
            titleLabel: 'Record',
          },
        }).ok,
      ).toBe(true);
      expect(await session.flush()).toBe(true);

      const saved = vault.text(E003_FORMAT12_DATABASE_PATH)!;
      expect(saved).toContain('titleLabel: Record');
      expect(saved).toContain('displayPropertyId: name');

      await session.close();
      const reopenedRes = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
      if (!reopenedRes.ok) throw new Error(reopenedRes.error);
      const reopened = reopenedRes.value;
      try {
        const reopenedDb = reopened.getState().pages[pageIdAt(reopened, E003_FORMAT12_DATABASE_PATH)]!.database!;
        expect(reopenedDb.titleLabel).toBe('Record');
        expect(reopenedDb.displayPropertyId).toBe('name');
      } finally {
        await reopened.close();
      }
    } finally {
      await session.close();
    }
  });

  it('safely refuses writes to incompatible Electron fork, Pilot 2.2, and future formats without mutating bytes on disk', async () => {
    await expectProtectedSample({
      files: {
        'Records 12 Unsupported.md': [
          '---',
          'kind: database',
          'database:',
          '  displayPropertyId: name',
          '  properties:',
          '    - id: name',
          '      name: Name',
          '      type: text',
          '      fillMode: default',
          '      defaultSequence: { start: 1, increment: 1 }',
          '      sequenceNext: 1',
          '  views: []',
          '---',
          '# Records 12 Unsupported',
          '',
        ].join('\n'),
        'Records 12 Unsupported/Widget.md': E003_FORMAT12_ROW,
      },
      protectedPath: 'Records 12 Unsupported.md',
      rowPath: 'Records 12 Unsupported/Widget.md',
      reason: /database numeric sequence uses a format this version cannot preserve/i,
    });

    await expectProtectedSample({
      files: {
        'Dangling Display.md': [
          '---',
          'kind: database',
          'database:',
          '  displayPropertyId: missing_prop',
          '  properties:',
          '    - id: name',
          '      name: Name',
          '      type: text',
          '  views: []',
          '---',
          '# Dangling Display',
          '',
        ].join('\n'),
      },
      protectedPath: 'Dangling Display.md',
      reason: /display property/i,
    });

    await expectProtectedSample({
      files: {
        [E003_FORMAT13_DATABASE_PATH]: E003_FORMAT13_DATABASE,
        [E003_FORMAT13_ROW_PATH]: E003_FORMAT13_ROW,
      },
      protectedPath: E003_FORMAT13_DATABASE_PATH,
      rowPath: E003_FORMAT13_ROW_PATH,
      reason: /database schema has unsupported fields/i,
    });

    await expectProtectedSample({
      files: { [E003_PUBLISHED_NAMED_CONTROL_PATH]: E003_PUBLISHED_NAMED_CONTROL },
      protectedPath: E003_PUBLISHED_NAMED_CONTROL_PATH,
      reason: /attribute this version cannot safely edit/i,
    });

    await expectProtectedSample({
      files: {
        [E003_PILOT_22_DATABASE_PATH]: E003_PILOT_22_DATABASE,
        [E003_PILOT_22_ROW_PATH]: E003_PILOT_22_ROW,
      },
      protectedPath: E003_PILOT_22_DATABASE_PATH,
      rowPath: E003_PILOT_22_ROW_PATH,
      reason: /Polaris Dados/i,
    });

    await expectProtectedSample({
      files: { [E003_PILOT_22_LINKED_VIEW_PATH]: E003_PILOT_22_LINKED_VIEW },
      protectedPath: E003_PILOT_22_LINKED_VIEW_PATH,
      reason: /Morrow block marker/i,
    });

    await expectProtectedSample({
      files: {
        [E003_FUTURE_DATABASE_PATH]: E003_FUTURE_DATABASE,
        [E003_FUTURE_ROW_PATH]: E003_FUTURE_ROW,
      },
      protectedPath: E003_FUTURE_DATABASE_PATH,
      rowPath: E003_FUTURE_ROW_PATH,
      reason: /database schema has unsupported fields/i,
    });

    await expectProtectedSample({
      files: { [E003_FUTURE_MARKER_PATH]: E003_FUTURE_MARKER },
      protectedPath: E003_FUTURE_MARKER_PATH,
      reason: /Morrow block marker/i,
    });
  });

  it('refuses to open vaults with incompatible workspace.json or recent.json metadata before touching disk', async () => {
    const vault = new ObservedMemoryVault({
      'Note.md': 'Safe note\n',
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { 'Note.md': { id: 'note-1', futureField: 'opaque' } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const before = snapshotAllFiles(vault);
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toMatch(/workspace registry/i);
    expect(vault.applyCalls).toHaveLength(0);
    expect(snapshotAllFiles(vault)).toEqual(before);
  });

  it('protects externally introduced incompatible notes and recovers cleanly if replaced with valid Markdown', async () => {
    const { vault, session } = await openObservedVault({
      'Editable.md': 'Initial safe body\n',
    });
    try {
      const id = pageIdAt(session, 'Editable.md');
      vault.external({ 'Editable.md': E003_FUTURE_MARKER });
      expect(session.unreadable.has(id)).toBe(true);
      expect(session.protectedReasons.get(id)).toMatch(/Morrow block marker/i);
      expect(
        session.execute({
          type: 'page.setDoc',
          id,
          doc: markdownToDoc('Attempt overwrite'),
          now: 80,
        }).ok,
      ).toBe(false);
      expect(vault.text('Editable.md')).toBe(E003_FUTURE_MARKER);

      vault.external({ 'Editable.md': 'Recovered safe body\n' });
      expect(session.unreadable.has(id)).toBe(false);
      expect(session.protectedReasons.has(id)).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('enforces YAML preservation and safe refusal on McpVaultManager with a disposable synthetic vault', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'morrow-e003-g58-mcp-'));
    try {
      mkdirSync(join(dir, '.morrow'), { recursive: true });
      writeFileSync(join(dir, E003_ELECTRON_EDITABLE_PATH), E003_ELECTRON_EDITABLE, 'utf8');
      writeFileSync(join(dir, E003_FUTURE_MARKER_PATH), E003_FUTURE_MARKER, 'utf8');
      writeFileSync(
        join(dir, '.morrow', 'workspace.json'),
        registryFor({
          [E003_ELECTRON_EDITABLE_PATH]: 'mcp-legacy-1',
          [E003_FUTURE_MARKER_PATH]: 'mcp-future-1',
        }),
        'utf8',
      );

      const manager = await McpVaultManager.open(dir);
      await expect(
        manager.editPage({
          page: E003_FUTURE_MARKER_PATH.replace('.md', ''),
          content: 'Attempted MCP overwrite\n',
        }),
      ).rejects.toThrow(/protected/i);
      expect(readFileSync(join(dir, E003_FUTURE_MARKER_PATH), 'utf8')).toBe(E003_FUTURE_MARKER);

      await manager.editPage({
        page: 'Legacy Electron Note',
        content: '# Legacy Electron Note\n\nEdited via MCP.\n\nPreserved paragraph ^legacy-block-1\n',
      });
      const updated = readFileSync(join(dir, E003_ELECTRON_EDITABLE_PATH), 'utf8');
      expect(splitFrontmatter(updated).head).toBe(splitFrontmatter(E003_ELECTRON_EDITABLE).head);
      expect(updated).toContain('Edited via MCP.');
      expect(updated).toContain('Preserved paragraph ^legacy-block-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses createPage, todaysNote, and trashPage before any I/O when .morrow/workspace.json has unsupported future fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'morrow-e003-g58-mcp-meta-'));
    try {
      mkdirSync(join(dir, '.morrow'), { recursive: true });
      const noteText = '# Existing Note\n\nSafe body.\n';
      const registryText = JSON.stringify({
        version: 1,
        pages: { 'Existing Note.md': { id: 'note-1', futureRegistryField: 'opaque' } },
      });
      writeFileSync(join(dir, 'Existing Note.md'), noteText, 'utf8');
      writeFileSync(join(dir, '.morrow', 'workspace.json'), registryText, 'utf8');

      const manager = await McpVaultManager.open(dir);
      const stateBefore = structuredClone(manager.getState());

      await expect(manager.createPage({ title: 'Orphan Attempt', content: 'Should not exist' })).rejects.toThrow(
        /metadata is protected/i,
      );
      await expect(manager.todaysNote()).rejects.toThrow(/metadata is protected/i);
      await expect(manager.trashPage('Existing Note')).rejects.toThrow(/metadata is protected/i);

      expect(manager.getState()).toEqual(stateBefore);
      expect(readdirSync(dir).sort()).toEqual(['.morrow', 'Existing Note.md']);
      expect(existsSync(join(dir, '.trash'))).toBe(false);
      expect(readFileSync(join(dir, 'Existing Note.md'), 'utf8')).toBe(noteText);
      expect(readFileSync(join(dir, '.morrow', 'workspace.json'), 'utf8')).toBe(registryText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves corrupted .morrow/workspace.json bytes on open and refuses mutating MCP operations without disk writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'morrow-e003-g58-mcp-corrupt-'));
    try {
      mkdirSync(join(dir, '.morrow'), { recursive: true });
      const noteText = '# Existing Note\n\nSafe body.\n';
      const corruptedRegistry = '{corrupted';
      writeFileSync(join(dir, 'Existing Note.md'), noteText, 'utf8');
      writeFileSync(join(dir, '.morrow', 'workspace.json'), corruptedRegistry, 'utf8');

      const manager = await McpVaultManager.open(dir);
      expect(readFileSync(join(dir, '.morrow', 'workspace.json'), 'utf8')).toBe(corruptedRegistry);
      const stateBefore = structuredClone(manager.getState());

      await expect(manager.createPage({ title: 'Should Fail' })).rejects.toThrow(/metadata is protected/i);
      await expect(manager.todaysNote()).rejects.toThrow(/metadata is protected/i);
      await expect(manager.trashPage('Existing Note')).rejects.toThrow(/metadata is protected/i);

      expect(manager.getState()).toEqual(stateBefore);
      expect(readdirSync(dir).sort()).toEqual(['.morrow', 'Existing Note.md']);
      expect(existsSync(join(dir, '.trash'))).toBe(false);
      expect(readFileSync(join(dir, 'Existing Note.md'), 'utf8')).toBe(noteText);
      expect(readFileSync(join(dir, '.morrow', 'workspace.json'), 'utf8')).toBe(corruptedRegistry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses trashPage on an editable parent when a descendant is protected/unreadable without moving files or mutating state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'morrow-e003-g58-mcp-desc-'));
    try {
      mkdirSync(join(dir, '.morrow'), { recursive: true });
      mkdirSync(join(dir, 'Parent'), { recursive: true });
      const parentText = '# Parent\n\nEditable parent note.\n';
      const childText = E003_FUTURE_MARKER;
      const registryText = `${JSON.stringify(
        {
          version: 1,
          pages: {
            'Parent.md': { id: 'parent-1', created: 1, order: 0 },
            'Parent/Child.md': { id: 'child-1', created: 2, order: 0 },
          },
        },
        null,
        2,
      )}\n`;
      writeFileSync(join(dir, 'Parent.md'), parentText, 'utf8');
      writeFileSync(join(dir, 'Parent', 'Child.md'), childText, 'utf8');
      writeFileSync(join(dir, '.morrow', 'workspace.json'), registryText, 'utf8');

      const manager = await McpVaultManager.open(dir);
      const stateBefore = structuredClone(manager.getState());

      await expect(manager.trashPage('parent-1')).rejects.toThrow(/protected/i);

      expect(manager.getState()).toEqual(stateBefore);
      expect(existsSync(join(dir, '.trash'))).toBe(false);
      expect(readFileSync(join(dir, 'Parent.md'), 'utf8')).toBe(parentText);
      expect(readFileSync(join(dir, 'Parent', 'Child.md'), 'utf8')).toBe(childText);
      expect(readFileSync(join(dir, '.morrow', 'workspace.json'), 'utf8')).toBe(registryText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
