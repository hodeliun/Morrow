import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';
import type { VaultChange } from './vaultBridge';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import type { WorkspaceState } from '../core/model';

let nextId = 0;

class RenameVault extends MemoryVault {
  byteReads = 0;
  failSourceWrite = false;
  failAfterWritePath: string | null = null;
  failAfterFirstNoteWrite = false;
  failJournalDelete = false;

  override async readBytes(path: string): Promise<ArrayBuffer | null> {
    this.byteReads++;
    return super.readBytes(path);
  }

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    if (this.failSourceWrite && ops.some((op) => op.op === 'write' && op.path === 'Notes/Source.md')) {
      this.failSourceWrite = false;
      const stopAt = ops.findIndex((op) => op.op === 'write' && op.path === 'Notes/Source.md');
      const prior = stopAt > 0 ? await super.apply(ops.slice(0, stopAt)) : [];
      return [...prior, { ok: false, code: 'error', message: 'synthetic write interruption' }];
    }
    if (this.failJournalDelete && ops.some((op) => op.op === 'delete' && op.path.includes('resource-rename-recovery'))) {
      this.failJournalDelete = false;
      return [{ ok: false, code: 'error', message: 'synthetic journal cleanup interruption' }];
    }
    const previousMidway = this.midway;
    this.midway = (done) => {
      const completed = ops[done - 1];
      if (completed?.op === 'write' && completed.id && this.failAfterFirstNoteWrite) {
        this.failAfterFirstNoteWrite = false;
        throw new Error('synthetic crash after first note write');
      }
      if (completed?.op === 'write' && completed.path === this.failAfterWritePath) {
        this.failAfterWritePath = null;
        throw new Error('synthetic crash after note write');
      }
      previousMidway?.(done);
    };
    try {
      return await super.apply(ops);
    } finally {
      this.midway = previousMidway;
    }
  }
}

class DelayedWatchRenameVault extends RenameVault {
  override onChange(_listener: (changes: VaultChange[]) => void): () => void {
    return () => undefined;
  }
}

class DestinationDuringJournalVault extends DelayedWatchRenameVault {
  destinationDuringJournal: { path: string; bytes: ArrayBuffer } | null = null;

  override async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    const result = await super.apply(ops);
    const journalWrite = ops.some(
      (op) => op.op === 'write' && op.path === '.morrow/resource-rename-recovery.json' && op.expect === null,
    );
    if (journalWrite && this.destinationDuringJournal) {
      const { path, bytes } = this.destinationDuringJournal;
      this.destinationDuringJournal = null;
      await this.createFile(path, bytes.slice(0));
    }
    return result;
  }
}

function binary(bytes: number[]): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function hash(bytes: ArrayBuffer): string {
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
}

async function open(vault: RenameVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(
    new VaultRepository(vault, () => `resource-rename-${++nextId}`),
    {
      delayMs: 0,
    },
  );
  if (!opened.ok) throw new Error(opened.error);
  if (!(await opened.value.flush())) throw new Error('The synthetic vault did not finish opening.');
  return opened.value;
}

async function addBinaryFile(vault: RenameVault, path: string, data: ArrayBuffer): Promise<void> {
  await vault.createFile(path, data.slice(0));
}

async function version(vault: RenameVault, path: string) {
  const result = await vault.fileVersion(path);
  if (!result) throw new Error(`The synthetic file ${path} is missing.`);
  return result;
}

async function loadedRepository(vault: RenameVault) {
  const repository = new VaultRepository(vault, () => `resource-rename-${++nextId}`);
  const loaded = await repository.load();
  if (!loaded.ok) throw new Error(loaded.error);
  const state: WorkspaceState = {
    pages: Object.fromEntries(loaded.value.pages.map((page) => [page.id, page])),
    docs: loaded.value.docs,
  };
  await repository.markInitialized();
  return { repository, state };
}

describe('catalog resource renaming', () => {
  it('renames an attachment and a regular file without reading bytes, keeping hashes and URL suffixes', async () => {
    const vault = new RenameVault({
      'Notes/Source.md':
        '![Cover](../attachments/scan%20one.png?download=1#crop)\n' +
        '[Manual](../Manual.pdf?view=full#Section%202)\n',
    });
    const image = binary([0, 1, 2, 253, 254, 255]);
    const manual = binary([37, 80, 68, 70, 45, 49, 46, 55, 10, 0, 255]);
    await addBinaryFile(vault, 'attachments/scan one.png', image);
    await addBinaryFile(vault, 'Manual.pdf', manual);
    const session = await open(vault);
    const imageVersion = await version(vault, 'attachments/scan one.png');
    const manualVersion = await version(vault, 'Manual.pdf');
    const imageHash = hash(image);
    const manualHash = hash(manual);

    try {
      vault.byteReads = 0;
      const renamedImage = await session.renameVaultFile(
        'attachments/scan one.png',
        'scan one renamed.png',
        17,
        imageVersion,
      );
      expect(renamedImage.ok).toBe(true);
      const renamedManual = await session.renameVaultFile('Manual.pdf', 'Manual final.pdf', 17, manualVersion);
      expect(renamedManual.ok).toBe(true);
      expect(vault.byteReads).toBe(0);
      expect(hash(vault.files.get('attachments/scan one renamed.png') as ArrayBuffer)).toBe(imageHash);
      expect(hash(vault.files.get('Manual final.pdf') as ArrayBuffer)).toBe(manualHash);
      expect(vault.text('Notes/Source.md')).toContain(
        '../attachments/scan%20one%20renamed.png?download=1#crop',
      );
      expect(vault.text('Notes/Source.md')).toContain('../Manual%20final.pdf?view=full#Section%202');
    } finally {
      await session.close();
    }
  });

  it('refuses a catalog rename after an external file change', async () => {
    const vault = new RenameVault({ 'Notes/Source.md': '[Manual](../Manual.pdf#page=2)\n' });
    await addBinaryFile(vault, 'Manual.pdf', binary([1, 2, 3, 4]));
    const session = await open(vault);
    const listedVersion = await version(vault, 'Manual.pdf');

    try {
      vault.external({ 'Manual.pdf': 'changed outside Morrow' });
      const result = await session.renameVaultFile('Manual.pdf', 'Renamed.pdf', 18, {
        ...listedVersion,
      });
      expect(result).toEqual({ ok: false, error: 'vault-file-rename-stale' });
      expect(vault.files.has('Manual.pdf')).toBe(true);
      expect(vault.files.has('Renamed.pdf')).toBe(false);
      expect(vault.text('Notes/Source.md')).toContain('../Manual.pdf#page=2');
    } finally {
      await session.close();
    }
  });

  it('resumes link retargeting after a partial rename while preserving the latest external link and file bytes', async () => {
    const vault = new RenameVault({
      'Notes/Source.md': '[Manual](../Manual.pdf?view=1#First)\n',
    });
    const data = binary([0, 37, 80, 68, 70, 0, 254, 255]);
    await addBinaryFile(vault, 'Manual.pdf', data);
    const session = await open(vault);
    const listedVersion = await version(vault, 'Manual.pdf');
    const beforeHash = hash(data);

    try {
      vault.byteReads = 0;
      vault.failSourceWrite = true;
      const firstAttempt = await session.renameVaultFile('Manual.pdf', 'Manual moved.pdf', 19, {
        ...listedVersion,
      });
      expect(firstAttempt).toEqual({ ok: false, error: 'vault-file-rename-refs-pending' });
      expect(vault.files.has('Manual.pdf')).toBe(false);
      expect(hash(vault.files.get('Manual moved.pdf') as ArrayBuffer)).toBe(beforeHash);

      const external = '[Updated outside Morrow](../Manual.pdf?download=2#Keep%20this)\n';
      vault.external({ 'Notes/Source.md': external });
      expect(await session.flush()).toBe(true);
      expect(vault.text('Notes/Source.md')).toBe(
        '[Updated outside Morrow](../Manual%20moved.pdf?download=2#Keep%20this)\n',
      );
      expect(vault.byteReads).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('recovers from cuts after rename, after one link note, and before journal cleanup', async () => {
    const runCut = async (cut: 'after-rename' | 'after-first-note' | 'before-cleanup') => {
      const vault = new RenameVault({
        'Notes/One.md':
          '[One](../Media/Guide.pdf?view=1#First)\n\n```md\n[Literal](../Media/Guide.pdf)\n```\n',
        'Notes/Two.md': '[Two](/Media/Guide.pdf?view=2#Second)\n',
        'Notes/Three.md': '[Three](Guide.pdf?view=3#Third)\n',
      });
      const data = binary([0, 37, 80, 68, 70, 0, 254, 255]);
      const originalHash = hash(data);
      await addBinaryFile(vault, 'Media/Guide.pdf', data);
      const first = await loadedRepository(vault);
      vault.byteReads = 0;
      const listed = await version(vault, 'Media/Guide.pdf');
      const renamed = await first.repository.renameVaultFile(
        'Media/Guide.pdf',
        'Guide final.pdf',
        21,
        listed,
        first.state,
      );
      expect(renamed.ok).toBe(true);
      if (!renamed.ok) throw new Error(renamed.error);

      if (cut === 'after-first-note') {
        vault.failAfterFirstNoteWrite = true;
        await expect(
          first.repository.write({
            pages: [],
            docs: [],
            removed: [],
            fileRetargets: renamed.value.affectedPages,
            state: first.state,
          }),
        ).rejects.toThrow('synthetic crash after first note write');
        expect(
          [vault.text('Notes/One.md'), vault.text('Notes/Two.md'), vault.text('Notes/Three.md')].filter((text) =>
            text?.includes('Guide%20final.pdf'),
          ),
        ).toHaveLength(1);
      }
      if (cut === 'before-cleanup') {
        vault.failJournalDelete = true;
        await expect(
          first.repository.write({
            pages: [],
            docs: [],
            removed: [],
            fileRetargets: renamed.value.affectedPages,
            state: first.state,
          }),
        ).rejects.toThrow();
        expect(vault.text('Notes/One.md')).toContain('../Media/Guide%20final.pdf?view=1#First');
        expect(vault.text('Notes/One.md')).toContain('[Literal](../Media/Guide.pdf)');
        expect(vault.text('Notes/Two.md')).toContain('/Media/Guide%20final.pdf?view=2#Second');
        expect(vault.text('Notes/Three.md')).toContain('../Media/Guide%20final.pdf?view=3#Third');
      }
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeTruthy();
      first.repository.close();

      const recovered = await loadedRepository(vault);
      try {
        expect(vault.text('Notes/One.md')).toContain('../Media/Guide%20final.pdf?view=1#First');
        expect(vault.text('Notes/Two.md')).toContain('/Media/Guide%20final.pdf?view=2#Second');
        expect(vault.text('Notes/Three.md')).toContain('../Media/Guide%20final.pdf?view=3#Third');
        expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
        expect(vault.files.has('Media/Guide.pdf')).toBe(false);
        expect(vault.files.has('Media/Guide final.pdf')).toBe(true);
        expect(hash(vault.files.get('Media/Guide final.pdf') as ArrayBuffer)).toBe(originalHash);
        expect(vault.byteReads).toBe(0);
      } finally {
        recovered.repository.close();
      }
    };

    await runCut('after-rename');
    await runCut('after-first-note');
    await runCut('before-cleanup');

    const ambiguous = new RenameVault({ 'Notes/Link.md': '[Guide](Guide.pdf)\n' });
    const original = binary([1, 3, 5, 7]);
    await addBinaryFile(ambiguous, 'A/Guide.pdf', original);
    await addBinaryFile(ambiguous, 'Z/Guide.pdf', binary([2, 4, 6, 8]));
    const setup = await loadedRepository(ambiguous);
    try {
      const rejected = await setup.repository.renameVaultFile(
        'A/Guide.pdf',
        'Guide new.pdf',
        22,
        await version(ambiguous, 'A/Guide.pdf'),
        setup.state,
      );
      expect(rejected).toEqual({ ok: false, error: 'vault-file-rename-ambiguous-reference' });
      expect(ambiguous.files.has('A/Guide.pdf')).toBe(true);
      expect(ambiguous.files.has('A/Guide new.pdf')).toBe(false);
      expect(hash(ambiguous.files.get('A/Guide.pdf') as ArrayBuffer)).toBe(hash(original));
      expect(ambiguous.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
    } finally {
      setup.repository.close();
    }

    const attachment = new RenameVault({
      'Notes/Attachment.md': '![Scan](../attachments/scan%20one.png?download=1#crop)\n',
    });
    const attachmentBytes = binary([8, 6, 7, 5, 3, 0, 9]);
    await addBinaryFile(attachment, 'attachments/scan one.png', attachmentBytes);
    const attachmentSetup = await loadedRepository(attachment);
    try {
      attachment.byteReads = 0;
      const renamed = await attachmentSetup.repository.renameVaultFile(
        'attachments/scan one.png',
        'scan one renamed.png',
        23,
        await version(attachment, 'attachments/scan one.png'),
        attachmentSetup.state,
      );
      expect(renamed.ok).toBe(true);
      if (!renamed.ok) throw new Error(renamed.error);
      await attachmentSetup.repository.write({
        pages: [],
        docs: [],
        removed: [],
        fileRetargets: renamed.value.affectedPages,
        state: attachmentSetup.state,
      });
      expect(attachment.text('Notes/Attachment.md')).toContain(
        '../attachments/scan%20one%20renamed.png?download=1#crop',
      );
      expect(hash(attachment.files.get('attachments/scan one renamed.png') as ArrayBuffer)).toBe(
        hash(attachmentBytes),
      );
      expect(attachment.byteReads).toBe(0);
    } finally {
      attachmentSetup.repository.close();
    }

    const externallyChanged = new RenameVault({
      'Notes/External.md': '[Manual](../Manual.pdf#page=2)\n',
    });
    await addBinaryFile(externallyChanged, 'Manual.pdf', binary([4, 2, 1]));
    const externalSetup = await loadedRepository(externallyChanged);
    try {
      const listed = await version(externallyChanged, 'Manual.pdf');
      externallyChanged.external({ 'Manual.pdf': 'changed by an external editor' });
      const rejected = await externalSetup.repository.renameVaultFile(
        'Manual.pdf',
        'Manual final.pdf',
        24,
        listed,
        externalSetup.state,
      );
      expect(rejected).toEqual({ ok: false, error: 'vault-file-rename-stale' });
      expect(externallyChanged.text('Manual.pdf')).toBe('changed by an external editor');
      expect(externallyChanged.files.has('Manual final.pdf')).toBe(false);
      expect(externallyChanged.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
    } finally {
      externalSetup.repository.close();
    }
  });

  it('recovers Markdown and wiki attachment embeds without touching code or note links', async () => {
    const vault = new DelayedWatchRenameVault({
      'Note.md':
        '![Scan](attachments/Scan.png?view=1#crop)\n\n' +
        '![[attachments/Scan.png?view=2#crop|180]]\n\n' +
        '[[Other Note#section|Note alias]]\n\n' +
        '```md\n![[attachments/Scan.png|260]]\n```\n',
    });
    const data = binary([0, 1, 2, 253, 254]);
    const originalHash = hash(data);
    await addBinaryFile(vault, 'attachments/Scan.png', data);
    const first = await loadedRepository(vault);
    expect(JSON.stringify(Object.values(first.state.docs)).match(/"fileId":"attachments\/Scan.png"/g)).toHaveLength(2);
    vault.byteReads = 0;

    const result = await first.repository.renameVaultFile(
      'attachments/Scan.png',
      'New scan.png',
      31,
      await version(vault, 'attachments/Scan.png'),
      first.state,
    );
    expect(result.ok).toBe(true);
    first.repository.close();

    const reopened = await loadedRepository(vault);
    try {
      expect(vault.text('Note.md')).toBe(
        '![Scan](attachments/New%20scan.png?view=1#crop)\n\n' +
          '![[attachments/New%20scan.png?view=2#crop|180]]\n\n' +
          '[[Other Note#section|Note alias]]\n\n' +
          '```md\n![[attachments/Scan.png|260]]\n```\n',
      );
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      const reopenedDoc = JSON.stringify(Object.values(reopened.state.docs));
      expect(reopenedDoc.match(/"fileId":"attachments\/New scan.png"/g)).toHaveLength(2);
      expect(reopenedDoc).toContain('"type":"pageLink"');
      expect(hash(vault.files.get('attachments/New scan.png') as ArrayBuffer)).toBe(originalHash);
      expect(vault.byteReads).toBe(0);
    } finally {
      reopened.repository.close();
    }
  });

  it('retargets mixed Markdown and wiki attachments during an uninterrupted rename', async () => {
    const vault = new RenameVault({
      'Note.md': '![Scan](attachments/Scan.png?view=1#crop)\n\n![[attachments/Scan.png?view=2#crop|180]]\n',
    });
    await addBinaryFile(vault, 'attachments/Scan.png', binary([0, 1, 2, 253]));
    const session = await open(vault);

    try {
      const result = await session.renameVaultFile(
        'attachments/Scan.png',
        'New scan.png',
        32,
        await version(vault, 'attachments/Scan.png'),
      );
      expect(result.ok).toBe(true);
      expect(vault.text('Note.md')).toBe(
        '![Scan](attachments/New%20scan.png?view=1#crop)\n\n' +
          '![[attachments/New%20scan.png?view=2#crop|180]]\n',
      );
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(vault.files.has('attachments/New scan.png')).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('renames and reopens a wiki-only attachment embed', async () => {
    const vault = new RenameVault({ 'Note.md': '![[attachments/Scan.png|180]]\n' });
    const data = binary([0, 1, 2, 253]);
    const originalHash = hash(data);
    await addBinaryFile(vault, 'attachments/Scan.png', data);
    const session = await open(vault);
    vault.byteReads = 0;

    try {
      const result = await session.renameVaultFile(
        'attachments/Scan.png',
        'New scan.png',
        33,
        await version(vault, 'attachments/Scan.png'),
      );
      expect(result.ok).toBe(true);
      expect(vault.files.has('attachments/Scan.png')).toBe(false);
      expect(vault.files.has('attachments/New scan.png')).toBe(true);
      expect(vault.text('Note.md')).toBe('![[attachments/New%20scan.png|180]]\n');
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(hash(vault.files.get('attachments/New scan.png') as ArrayBuffer)).toBe(originalHash);
      expect(vault.byteReads).toBe(0);
    } finally {
      await session.close();
    }

    const reopened = await loadedRepository(vault);
    try {
      expect(vault.text('Note.md')).toBe('![[attachments/New%20scan.png|180]]\n');
      expect(JSON.stringify(Object.values(reopened.state.docs))).toContain(
        '"fileId":"attachments/New scan.png"',
      );
      expect(hash(vault.files.get('attachments/New scan.png') as ArrayBuffer)).toBe(originalHash);
    } finally {
      reopened.repository.close();
    }
  });

  it('refuses ambiguous wiki attachment references before writing a journal', async () => {
    const vault = new RenameVault({ 'Link.md': '![[Guide.pdf]]\n' });
    const original = binary([2, 4, 6, 8]);
    await addBinaryFile(vault, 'A/Guide.pdf', original);
    await addBinaryFile(vault, 'Z/Guide.pdf', binary([1, 3, 5, 7]));
    const setup = await loadedRepository(vault);

    try {
      const result = await setup.repository.renameVaultFile(
        'A/Guide.pdf',
        'Guide final.pdf',
        34,
        await version(vault, 'A/Guide.pdf'),
        setup.state,
      );
      expect(result).toEqual({ ok: false, error: 'vault-file-rename-ambiguous-reference' });
      expect(vault.files.has('A/Guide.pdf')).toBe(true);
      expect(vault.files.has('A/Guide final.pdf')).toBe(false);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(hash(vault.files.get('A/Guide.pdf') as ArrayBuffer)).toBe(hash(original));
    } finally {
      setup.repository.close();
    }
  });

  it('refuses a rename when scan contains a note missing from the live workspace state', async () => {
    const vault = new DelayedWatchRenameVault({ 'Note.md': '[Known](Guide.pdf)\n' });
    const data = binary([0, 1, 2, 253]);
    const originalHash = hash(data);
    await addBinaryFile(vault, 'Guide.pdf', data);
    const setup = await loadedRepository(vault);
    const originalVersion = await version(vault, 'Guide.pdf');
    vault.external({ 'Created in another editor.md': '[Guide](Guide.pdf?view=1#target)\n' });
    expect((await vault.scan()).files.some((file) => file.path === 'Created in another editor.md')).toBe(true);

    try {
      const result = await setup.repository.renameVaultFile('Guide.pdf', 'New.pdf', 35, originalVersion, setup.state);
      expect(result).toEqual({ ok: false, error: 'vault-file-rename-stale' });
      expect(vault.text('Created in another editor.md')).toBe('[Guide](Guide.pdf?view=1#target)\n');
      expect(vault.files.has('Guide.pdf')).toBe(true);
      expect(vault.files.has('New.pdf')).toBe(false);
      expect(await version(vault, 'Guide.pdf')).toEqual(originalVersion);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(hash(vault.files.get('Guide.pdf') as ArrayBuffer)).toBe(originalHash);
    } finally {
      setup.repository.close();
    }
  });

  it('retargets a changed root alias to the renamed identity and leaves unrelated notes alone', async () => {
    const vault = new DelayedWatchRenameVault({
      'Notes/Note.md': '[Old label](../Guide.pdf?view=1#old)\n',
      'Notes/Unrelated.md': '[Manual](../Manual.pdf?download=1#top)\n[Missing](../Missing.pdf)\n',
    });
    const guide = binary([0, 1, 2, 3, 253]);
    const guideHash = hash(guide);
    await addBinaryFile(vault, 'Guide.pdf', guide);
    await addBinaryFile(vault, 'Manual.pdf', binary([4, 5, 6, 7]));
    const setup = await loadedRepository(vault);

    try {
      const result = await setup.repository.renameVaultFile(
        'Guide.pdf',
        'New.pdf',
        36,
        await version(vault, 'Guide.pdf'),
        setup.state,
      );
      expect(result.ok).toBe(true);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeTruthy();
      vault.external({ 'Notes/Note.md': '[New label](/Guide.pdf?view=2#edited)\n' });
    } finally {
      setup.repository.close();
    }

    const reopened = await loadedRepository(vault);
    try {
      expect(vault.text('Notes/Note.md')).toBe('[New label](/New.pdf?view=2#edited)\n');
      expect(vault.text('Notes/Unrelated.md')).toBe(
        '[Manual](../Manual.pdf?download=1#top)\n[Missing](../Missing.pdf)\n',
      );
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(vault.files.has('Guide.pdf')).toBe(false);
      expect(hash(vault.files.get('New.pdf') as ArrayBuffer)).toBe(guideHash);
    } finally {
      reopened.repository.close();
    }
  });

  it('preserves the journal and external edit when a changed basename becomes ambiguous', async () => {
    const vault = new DelayedWatchRenameVault({ 'Notes/Note.md': '[Old](../A/Guide.pdf?view=1#old)\n' });
    const source = binary([8, 6, 7, 5]);
    await addBinaryFile(vault, 'A/Guide.pdf', source);
    await addBinaryFile(vault, 'Z/Guide.pdf', binary([1, 3, 5, 7]));
    const setup = await loadedRepository(vault);
    const result = await setup.repository.renameVaultFile(
      'A/Guide.pdf',
      'New.pdf',
      37,
      await version(vault, 'A/Guide.pdf'),
      setup.state,
    );
    expect(result.ok).toBe(true);
    const journal = vault.text('.morrow/resource-rename-recovery.json');
    expect(journal).toBeTruthy();
    vault.external({ 'Notes/Note.md': '[Changed](Guide.pdf?view=2#edited)\n' });
    setup.repository.close();

    const recovery = new VaultRepository(vault, () => `resource-rename-${++nextId}`);
    try {
      const reopened = await recovery.load();
      expect(reopened.ok).toBe(false);
      expect(vault.text('Notes/Note.md')).toBe('[Changed](Guide.pdf?view=2#edited)\n');
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBe(journal);
      expect(vault.files.has('A/Guide.pdf')).toBe(false);
      expect(hash(vault.files.get('A/New.pdf') as ArrayBuffer)).toBe(hash(source));
    } finally {
      recovery.close();
    }
  });

  it('renames an unreferenced resource without rewriting unrelated or missing links', async () => {
    const note = '[Manual](../Manual.pdf?view=1#top)\n[Missing](../Missing.pdf)\n';
    const vault = new DelayedWatchRenameVault({ 'Notes/Note.md': note });
    await addBinaryFile(vault, 'Guide.pdf', binary([2, 4, 6, 8]));
    await addBinaryFile(vault, 'Manual.pdf', binary([1, 2, 3, 4]));
    const setup = await loadedRepository(vault);

    try {
      const result = await setup.repository.renameVaultFile(
        'Guide.pdf',
        'New.pdf',
        38,
        await version(vault, 'Guide.pdf'),
        setup.state,
      );
      expect(result).toMatchObject({ ok: true, value: { affectedPages: [] } });
      expect(vault.text('Notes/Note.md')).toBe(note);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      expect(vault.files.has('Guide.pdf')).toBe(false);
      expect(vault.files.has('New.pdf')).toBe(true);
    } finally {
      setup.repository.close();
    }
  });

  it('refuses a rename when case-distinct resources could resolve to the same reference', async () => {
    const note = '![Other](guide.png?view=1#crop)\n';
    const upperBytes = binary([12, 4]);
    const lowerBytes = binary([99, 4]);
    const vault = new RenameVault({ 'Note.md': note });
    await addBinaryFile(vault, 'Guide.png', upperBytes);
    await addBinaryFile(vault, 'guide.png', lowerBytes);
    const setup = await loadedRepository(vault);

    try {
      const result = await setup.repository.renameVaultFile(
        'Guide.png',
        'New.png',
        39,
        await version(vault, 'Guide.png'),
        setup.state,
      );
      expect(result).toEqual({ ok: false, error: 'vault-file-rename-ambiguous-reference' });
      expect(vault.files.has('Guide.png')).toBe(true);
      expect(vault.files.has('guide.png')).toBe(true);
      expect(vault.files.has('New.png')).toBe(false);
      expect(new Uint8Array(vault.files.get('Guide.png') as ArrayBuffer)).toEqual(new Uint8Array(upperBytes));
      expect(new Uint8Array(vault.files.get('guide.png') as ArrayBuffer)).toEqual(new Uint8Array(lowerBytes));
      expect(vault.text('Note.md')).toBe(note);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
    } finally {
      setup.repository.close();
    }
  });

  it.each([true, false])(
    'refuses a preexisting case-folded destination before journaling (hasRefs=%s)',
    async (hasRefs) => {
      const note = hasRefs ? '![Original](Guide.png?view=1#crop)\n' : 'No references\n';
      const source = binary([12, 4]);
      const existing = binary([99, 4]);
      const vault = new RenameVault({ 'Note.md': note });
      await addBinaryFile(vault, 'Guide.png', source);
      await addBinaryFile(vault, 'new.png', existing);
      const setup = await loadedRepository(vault);

      try {
        const result = await setup.repository.renameVaultFile(
          'Guide.png',
          'New.png',
          41,
          await version(vault, 'Guide.png'),
          setup.state,
        );
        expect(result).toEqual({ ok: false, error: 'vault-file-rename-exists' });
        expect(vault.files.has('Guide.png')).toBe(true);
        expect(vault.files.has('new.png')).toBe(true);
        expect(vault.files.has('New.png')).toBe(false);
        expect(new Uint8Array(vault.files.get('Guide.png') as ArrayBuffer)).toEqual(new Uint8Array(source));
        expect(new Uint8Array(vault.files.get('new.png') as ArrayBuffer)).toEqual(new Uint8Array(existing));
        expect(vault.text('Note.md')).toBe(note);
        expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
      } finally {
        setup.repository.close();
      }
    },
  );

  it('rechecks a case-folded destination after journaling and before renaming', async () => {
    const note = 'No references\n';
    const source = binary([12, 4]);
    const existing = binary([99, 4]);
    const vault = new DestinationDuringJournalVault({ 'Note.md': note });
    await addBinaryFile(vault, 'Guide.png', source);
    vault.destinationDuringJournal = { path: 'new.png', bytes: existing };
    const setup = await loadedRepository(vault);

    try {
      const result = await setup.repository.renameVaultFile(
        'Guide.png',
        'New.png',
        42,
        await version(vault, 'Guide.png'),
        setup.state,
      );
      expect(result).toEqual({ ok: false, error: 'vault-file-rename-exists' });
      expect(vault.files.has('Guide.png')).toBe(true);
      expect(vault.files.has('new.png')).toBe(true);
      expect(vault.files.has('New.png')).toBe(false);
      expect(new Uint8Array(vault.files.get('Guide.png') as ArrayBuffer)).toEqual(new Uint8Array(source));
      expect(new Uint8Array(vault.files.get('new.png') as ArrayBuffer)).toEqual(new Uint8Array(existing));
      expect(vault.text('Note.md')).toBe(note);
      expect(vault.text('.morrow/resource-rename-recovery.json')).toBeUndefined();
    } finally {
      setup.repository.close();
    }
  });

  it.each(['guide.pdf', 'new.pdf'])(
    'preserves a rename journal if a case-folded source or destination path appears before recovery (%s)',
    async (collisionPath) => {
      const note = '[Guide](../Guide.pdf?view=1#old)\n';
      const source = binary([1, 4, 1, 4]);
      const colliding = binary([2, 7, 1, 8]);
      const vault = new DelayedWatchRenameVault({ 'Notes/Note.md': note });
      await addBinaryFile(vault, 'Guide.pdf', source);
      const setup = await loadedRepository(vault);
      const result = await setup.repository.renameVaultFile(
        'Guide.pdf',
        'New.pdf',
        40,
        await version(vault, 'Guide.pdf'),
        setup.state,
      );
      expect(result.ok).toBe(true);
      const journal = vault.text('.morrow/resource-rename-recovery.json');
      expect(journal).toBeTruthy();
      await addBinaryFile(vault, collisionPath, colliding);
      setup.repository.close();

      const recovery = new VaultRepository(vault, () => `resource-rename-${++nextId}`);
      try {
        const reopened = await recovery.load();
        expect(reopened.ok).toBe(false);
        expect(vault.text('Notes/Note.md')).toBe(note);
        expect(vault.text('.morrow/resource-rename-recovery.json')).toBe(journal);
        expect(vault.files.has('Guide.pdf')).toBe(false);
        expect(hash(vault.files.get('New.pdf') as ArrayBuffer)).toBe(hash(source));
        expect(hash(vault.files.get(collisionPath) as ArrayBuffer)).toBe(hash(colliding));
      } finally {
        recovery.close();
      }
    },
  );
});
